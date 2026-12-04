/**
 * Runs the payment store against the JSON compatibility engine (the one used
 * when better-sqlite3 cannot be loaded) and prints the observations as JSON.
 * Spawned by tests/integrity.test.js; not a test file itself.
 */
const Module = require('node:module');
const crypto = require('node:crypto');

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
    if (request === 'better-sqlite3') {
        throw new Error('simulated: native module unavailable');
    }
    return originalLoad.call(this, request, ...rest);
};

const print = console.log;
console.log = () => {};
console.warn = () => {};
console.error = () => {};

const axios = require('axios');
const db = require('../../src/database/db');
const sessionManager = require('../../src/gateway/sessionManager');
const webhookEngine = require('../../src/gateway/webhookEngine');
const paymentStore = require('../../src/gateway/paymentStore');

let transactions = [];
sessionManager.getValidHeaders = async () => ({ Authorization: 'Bearer fake' });
axios.get = async () => ({ data: { transactions } });

const uid = () => crypto.randomBytes(4).toString('hex').toUpperCase();
const randomBase = () => 200000 + crypto.randomInt(0, 700000) * 1000;
const settledTx = (rupiah) => ({
    id: `tx-fb-${uid()}`,
    transaction_status: 'SETTLEMENT',
    gross_amount: rupiah * 100,
    transaction_time: new Date().toISOString(),
});
const forceExpire = (payment) => {
    const past = new Date(Date.now() - 1000);
    payment.expiresAt = past;
    db.db.prepare('UPDATE yuripay_payments SET expires_at = ? WHERE id = ?').run(past.toISOString(), payment.id);
};
const rowOf = (id) => db.db.prepare('SELECT * FROM yuripay_payments WHERE id = ?').get(id);

(async () => {
    const out = { isFallback: db.isFallback };
    const orderId = `FB-${uid()}`;
    const scope = 'secret_key:fallback';

    // 1. First invoice of the order expires unpaid
    const first = await paymentStore.createPayment({ nominal: randomBase(), orderId, authScope: scope });
    forceExpire(first);
    transactions = [];
    out.firstStatus = (await paymentStore.checkPaymentStatus(first.id)).status;
    out.expiredTotalReserved = paymentStore.getReservedTotals().includes(first.totalAmount);

    // 2. Second invoice of the same order is paid
    const second = await paymentStore.createPayment({ nominal: first.baseAmount, orderId, authScope: scope });
    out.secondIsNewInvoice = second.id !== first.id;
    const tx = settledTx(second.totalAmount);
    transactions = [tx];
    out.secondStatus = (await paymentStore.checkPaymentStatus(second.id)).status;

    // 3. Asking for the order again must return the PAID invoice, not bill it again
    const third = await paymentStore.createPayment({ nominal: first.baseAmount, orderId, authScope: scope });
    out.paidOrderReturnedAgain = third.id === second.id;
    out.findByOrderIdStatus = paymentStore.findByOrderId(orderId).status;

    // 4. A guarded UPDATE must not overwrite a PAID invoice
    const guarded = db.db.prepare("UPDATE yuripay_payments SET status = 'EXPIRED' WHERE id = ? AND status = 'PENDING'").run(second.id);
    out.guardedUpdateChanges = guarded.changes;
    out.statusAfterGuardedUpdate = rowOf(second.id).status;

    // 5. The same GoPay transaction cannot settle a second invoice
    const sameAmount = await paymentStore.createPayment({ nominal: second.totalAmount, authScope: scope, useUniqueCode: false });
    out.sameTxSecondInvoiceStatus = (await paymentStore.checkPaymentStatus(sameAmount.id)).status;

    // 6. Two active invoices for one order_id are rejected by the engine itself
    try {
        db.db.prepare(`
            INSERT INTO yuripay_payments
            (id, order_id, trx_id, base_amount, unique_code, total_amount, custom_name, redirect_url, webhook_url, success_theme, auth_scope, qris_code, qr_image, status, webhook_sent, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        `).run(
            crypto.randomUUID(), orderId, `TRX-${uid()}`, 1000, 1, 1001, 'dup', null, null, 'default', scope,
            '000201', 'data:image/png;base64,AA==', 'PENDING', new Date().toISOString(), new Date(Date.now() + 600000).toISOString()
        );
        out.duplicateActiveOrderRejected = false;
    } catch (e) {
        out.duplicateActiveOrderRejected = /UNIQUE constraint failed/.test(e.message);
    }

    // 7. A failed webhook stays queued and is delivered by a later round
    const originalSend = webhookEngine.sendWebhook;
    let webhookShouldSucceed = false;
    webhookEngine.sendWebhook = async () => ({ success: webhookShouldSucceed });
    try {
        const withHook = await paymentStore.createPayment({
            nominal: randomBase(),
            orderId: `FB-WH-${uid()}`,
            webhookUrl: 'https://merchant.example.test/hook',
            authScope: scope,
        });
        transactions = [settledTx(withHook.totalAmount)];
        await paymentStore.checkPaymentStatus(withHook.id);
        await paymentStore.whenWebhooksIdle();
        const afterFailure = rowOf(withHook.id);
        out.webhookAfterFailure = {
            sent: afterFailure.webhook_sent,
            event: afterFailure.webhook_event,
            attempts: afterFailure.webhook_attempts,
            hasNextAt: !!afterFailure.webhook_next_at,
        };

        db.db.prepare('UPDATE yuripay_payments SET webhook_next_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), withHook.id);
        webhookShouldSucceed = true;
        await Promise.all(paymentStore.retryDueWebhooks());
        await paymentStore.whenWebhooksIdle();
        const afterRetry = rowOf(withHook.id);
        out.webhookAfterRetry = { sent: afterRetry.webhook_sent, event: afterRetry.webhook_event };
    } finally {
        webhookEngine.sendWebhook = originalSend;
    }

    print(`RESULT:${JSON.stringify(out)}`);
    process.exit(0);
})().catch((err) => {
    print(`RESULT:${JSON.stringify({ error: String(err && err.stack || err) })}`);
    process.exit(1);
});
