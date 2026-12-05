const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const VALID_ENV = {
    DASHBOARD_PORT: '0',
    PAYMENT_PORT: '0',
    PAYMENT_BASE_URL: 'https://pay.example.test',
    DASHBOARD_BASE_URL: 'https://admin.example.test',
    PAYMENT_ROOT_REDIRECT_URL: 'https://example.test',
    STORE_NAME: 'TestStore',
    APP_NAME: 'YURIPAY TEST',
    STORE_WEBSITE_URL: 'https://example.test',
    DEFAULT_SUCCESS_THEME: 'anime',
    API_PUBLIC_KEY: 'pk_live_test_99887766554433221100',
    API_SECRET_KEY: 'sk_live_test_99887766554433221100',
    API_KEY: 'sk_live_test_99887766554433221100',
    ADMIN_EMAIL: 'admin@example.test',
    ADMIN_PASSWORD: 'SuperStrongTestPassword!2026',
    SESSION_SECRET: 'super_long_random_test_session_secret_at_least_32_chars',
    QRIS_STATIC: '00020101021126610014COM.GO-JEK.WWW011893600914300000000002152000000000000000303UME51440014ID.CO.QRIS.WWW0215ID10200000000000303UME5204549953033605802ID5909TestStore6007Jakarta61051234062070703A016304ABCD',
    MIN_NOMINAL: '50',
    TRANSACTION_TIMEOUT_MINUTES: '10',
    GOPAY_MERCHANT_ID: 'G000000TEST',
    GOPAY_AMOUNT_UNIT: 'cents',
};
for (const [k, v] of Object.entries(VALID_ENV)) {
    process.env[k] = v;
}

const axios = require('axios');
const db = require('../src/database/db');
const apiKeyManager = require('../src/gateway/apiKeyManager');
const webhookEngine = require('../src/gateway/webhookEngine');
const paymentStore = require('../src/gateway/paymentStore');
const gopayClient = require('../src/gateway/gopayClient');
const sessionManager = require('../src/gateway/sessionManager');
const { generateUniqueAmount } = require('../src/gateway/qrisHelper');
const { dashboardApp, paymentApp } = require('../server');

const uid = () => crypto.randomBytes(4).toString('hex').toUpperCase();
// Random base amounts keep these tests independent from pending invoices left by other runs
const randomBase = () => 200000 + crypto.randomInt(0, 700000) * 1000;

function requestJson(baseUrl, method, reqPath, { headers = {}, body = null } = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(reqPath, baseUrl);
        const payload = body !== null ? JSON.stringify(body) : null;
        const reqHeaders = { ...headers };
        if (payload) {
            reqHeaders['Content-Type'] = 'application/json';
            reqHeaders['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = http.request(url, { method, headers: reqHeaders }, (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(data); } catch {}
                resolve({ status: res.statusCode, headers: res.headers, json });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

function mockGoPayMutations(transactions) {
    const origHeaders = sessionManager.getValidHeaders;
    const origGet = axios.get;
    sessionManager.getValidHeaders = async () => ({ Authorization: 'Bearer fake' });
    axios.get = async () => ({ data: { transactions } });
    return () => {
        sessionManager.getValidHeaders = origHeaders;
        axios.get = origGet;
    };
}

describe('YURIPAY Payment Integrity Hardening', () => {
    let dashboardServer;
    let paymentServer;
    let dashboardUrl;
    let paymentUrl;

    before(async () => {
        await new Promise((r) => { dashboardServer = dashboardApp.listen(0, '127.0.0.1', r); });
        await new Promise((r) => { paymentServer = paymentApp.listen(0, '127.0.0.1', r); });
        dashboardUrl = `http://127.0.0.1:${dashboardServer.address().port}`;
        paymentUrl = `http://127.0.0.1:${paymentServer.address().port}`;
    });

    after(async () => {
        await new Promise((r) => dashboardServer.close(r));
        await new Promise((r) => paymentServer.close(r));
    });

    it('H-01: Public Key cannot set webhook_url or disable the unique code', async () => {
        const withWebhook = await requestJson(paymentUrl, 'POST', '/api/create-payment', {
            headers: { 'x-api-key': VALID_ENV.API_PUBLIC_KEY },
            body: { nominal: 5000, webhook_url: 'https://attacker.example.test/hook' },
        });
        assert.equal(withWebhook.status, 403);
        assert.equal(withWebhook.json.error, 'WEBHOOK_REQUIRES_SECRET_KEY');

        const noUnique = await requestJson(paymentUrl, 'POST', '/api/create-payment', {
            headers: { 'x-api-key': VALID_ENV.API_PUBLIC_KEY },
            body: { nominal: 5000, use_unique_code: false },
        });
        assert.equal(noUnique.status, 403);
        assert.equal(noUnique.json.error, 'UNIQUE_CODE_REQUIRED');
    });

    it('H-02: a merchant order_id cannot be re-issued by a Public Key after it expires', async () => {
        const orderId = `OWN-${uid()}`;
        const created = await requestJson(dashboardUrl, 'POST', '/api/create-payment', {
            headers: { 'x-api-key': VALID_ENV.API_SECRET_KEY },
            body: { nominal: 12000, order_id: orderId },
        });
        assert.equal(created.status, 200);

        const paymentId = created.json.data.payment_id;
        db.db.prepare("UPDATE yuripay_payments SET status = 'EXPIRED' WHERE id = ?").run(paymentId);
        const cached = paymentStore.getPayment(paymentId);
        if (cached) cached.status = 'EXPIRED';

        const hijack = await requestJson(paymentUrl, 'POST', '/api/create-payment', {
            headers: { 'x-api-key': VALID_ENV.API_PUBLIC_KEY },
            body: { nominal: 50, order_id: orderId },
        });
        assert.equal(hijack.status, 409);
        assert.equal(hijack.json.error, 'ORDER_ID_CONFLICT');
    });

    it('H-03: webhook carries an HMAC-SHA512 of the exact raw body', async () => {
        let received = null;
        const receiver = http.createServer((req, res) => {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                received = { body, signature: req.headers['x-yuripay-signature'] };
                res.end('{"status":"OK"}');
            });
        });
        await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
        try {
            const result = await webhookEngine.sendWebhook({
                id: 'pay-hmac-1',
                orderId: 'ORD-HMAC-1',
                totalAmount: 15000,
                webhookUrl: `http://127.0.0.1:${receiver.address().port}/hook`,
                createdAt: new Date(),
                paidAt: new Date(),
            }, null, 'expire', { allowPrivateTarget: true });
            assert.equal(result.success, true);
        } finally {
            await new Promise((r) => receiver.close(r));
        }

        const expected = crypto.createHmac('sha512', apiKeyManager.getApiKeys().secretKey).update(received.body).digest('hex');
        assert.equal(received.signature, expected);

        // Flipping transaction_status invalidates the body signature
        const tampered = received.body.replace('"transaction_status":"expire"', '"transaction_status":"settlement"');
        assert.notEqual(tampered, received.body);
        const tamperedSig = crypto.createHmac('sha512', apiKeyManager.getApiKeys().secretKey).update(tampered).digest('hex');
        assert.notEqual(tamperedSig, received.signature);
    });

    it('H-04: webhook delivery to private/internal addresses is blocked', async () => {
        assert.equal(webhookEngine.isPrivateAddress('127.0.0.1'), true);
        assert.equal(webhookEngine.isPrivateAddress('169.254.169.254'), true);
        assert.equal(webhookEngine.isPrivateAddress('10.1.2.3'), true);
        assert.equal(webhookEngine.isPrivateAddress('::1'), true);
        assert.equal(webhookEngine.isPrivateAddress('8.8.8.8'), false);

        await assert.rejects(
            webhookEngine.sendWebhook({ id: 'x', orderId: 'x', totalAmount: 1000, webhookUrl: 'http://169.254.169.254/latest' }, null, 'settlement'),
            /private\/internal/
        );

        const res = await requestJson(dashboardUrl, 'POST', '/api/create-payment', {
            headers: { 'x-api-key': VALID_ENV.API_SECRET_KEY },
            body: { nominal: 5000, webhook_url: 'http://127.0.0.1:8080/hook' },
        });
        assert.equal(res.status, 400);
    });

    it('H-05: amounts match in exactly one unit (no 100x cross-matching)', () => {
        process.env.GOPAY_AMOUNT_UNIT = 'cents';
        assert.equal(gopayClient.amountMatches(109900, 1099), true);
        assert.equal(gopayClient.amountMatches(1099, 1099), false, 'Rp 10,99 must not settle a Rp 1.099 invoice');
        assert.equal(gopayClient.amountMatches(10990000, 1099), false, 'payment for Rp 109.900 must not settle a Rp 1.099 invoice');

        process.env.GOPAY_AMOUNT_UNIT = 'rupiah';
        assert.equal(gopayClient.amountMatches(1099, 1099), true);
        assert.equal(gopayClient.amountMatches(109900, 1099), false);
        process.env.GOPAY_AMOUNT_UNIT = 'cents';
    });

    it('H-06: unique amount generator never returns an amount that is already pending', () => {
        const base = 500;
        const taken = [501, 502, 503, 504, 505];
        assert.throws(() => generateUniqueAmount(base, taken), (err) => err.code === 'UNIQUE_AMOUNT_EXHAUSTED');

        const gen = generateUniqueAmount(10000, [10001, 10002]);
        assert.ok(gen.totalAmount > 10000 && gen.totalAmount < 10200);
        assert.ok(![10001, 10002].includes(gen.totalAmount));
    });

    it('H-07: expired invoice gets a final mutation check and one GoPay mutation settles only one invoice', async () => {
        const a = await paymentStore.createPayment({ nominal: randomBase(), authScope: 'secret_key:test', useUniqueCode: true });
        // Expire it locally: the payment arrived just before the deadline
        const past = new Date(Date.now() - 1000);
        a.expiresAt = past;
        db.db.prepare('UPDATE yuripay_payments SET expires_at = ? WHERE id = ?').run(past.toISOString(), a.id);

        const txId = `tx-${uid()}`;
        const restore = mockGoPayMutations([{
            id: txId,
            gross_amount: a.totalAmount * 100,
            transaction_status: 'SETTLEMENT',
            transaction_time: new Date(a.createdAt.getTime() + 1000).toISOString(),
        }]);
        try {
            const resA = await paymentStore.checkPaymentStatus(a.id);
            assert.equal(resA.status, 'PAID', 'payment made before expiry must not be reported as EXPIRED');
            assert.equal(resA.webhookUrl, undefined, 'status response must not leak webhook_url');

            const row = db.db.prepare('SELECT gopay_tx_id FROM yuripay_payments WHERE id = ?').get(a.id);
            assert.equal(row.gopay_tx_id, txId);

            // A second invoice with the exact same amount must not be settled by the same mutation
            const b = await paymentStore.createPayment({ nominal: a.totalAmount, authScope: 'secret_key:test', useUniqueCode: false });
            assert.equal(b.totalAmount, a.totalAmount);
            const resB = await paymentStore.checkPaymentStatus(b.id);
            assert.equal(resB.status, 'PENDING');
        } finally {
            restore();
        }
    });

    it('H-08: duplicate exact amount without unique code is rejected while pending', async () => {
        const base = randomBase();
        const first = await paymentStore.createPayment({ nominal: base, authScope: 'secret_key:test', useUniqueCode: false });
        assert.equal(first.totalAmount, base);
        await assert.rejects(
            paymentStore.createPayment({ nominal: base, authScope: 'secret_key:test', useUniqueCode: false }),
            (err) => err.code === 'AMOUNT_IN_USE'
        );
    });

    it('H-09: public endpoints do not resolve guessable order_ids', async () => {
        const orderId = `ENUM-${uid()}`;
        const created = await requestJson(dashboardUrl, 'POST', '/api/create-payment', {
            headers: { 'x-api-key': VALID_ENV.API_SECRET_KEY },
            body: { nominal: 8000, order_id: orderId },
        });
        assert.equal(created.status, 200);

        const byOrder = await requestJson(paymentUrl, 'GET', `/api/invoice/${orderId}`);
        assert.equal(byOrder.status, 404);

        const byId = await requestJson(paymentUrl, 'GET', `/api/invoice/${created.json.data.payment_id}`);
        assert.equal(byId.status, 200);
    });

    it('H-10: no hardcoded third-party merchant ID is used', () => {
        const prev = process.env.GOPAY_MERCHANT_ID;
        delete process.env.GOPAY_MERCHANT_ID;
        try {
            assert.notEqual(gopayClient.merchantId, 'G538138242');
            const payload = webhookEngine.buildMidtransPayload({ id: 'p', orderId: 'o', totalAmount: 1000, createdAt: new Date() });
            assert.notEqual(payload.merchant_id, 'G538138242');
        } finally {
            process.env.GOPAY_MERCHANT_ID = prev;
        }
    });

    it('F-05: gopayClient.checkPayment rejects empty, missing, null, and unknown transaction statuses', async () => {
        const baseTime = new Date();
        for (const badTx of [
            { id: `tx-empty-${uid()}`, gross_amount: 1500000, transaction_status: '', transaction_time: baseTime.toISOString() },
            { id: `tx-null-${uid()}`, gross_amount: 1500000, transaction_status: null, status: null, transaction_time: baseTime.toISOString() },
            { id: `tx-missing-${uid()}`, gross_amount: 1500000, transaction_time: baseTime.toISOString() },
            { id: `tx-foo-${uid()}`, gross_amount: 1500000, transaction_status: 'FOO', transaction_time: baseTime.toISOString() },
            { id: `tx-deny-${uid()}`, gross_amount: 1500000, transaction_status: 'DENY', transaction_time: baseTime.toISOString() },
        ]) {
            const restore = mockGoPayMutations([badTx]);
            try {
                const res = await gopayClient.checkPayment(15000, new Date(baseTime.getTime() - 5000));
                assert.equal(res.paid, false, `status ${String(badTx.transaction_status)} must not settle as PAID`);
            } finally {
                restore();
            }
        }

        for (const goodStatus of ['SETTLEMENT', 'CAPTURE']) {
            const restore = mockGoPayMutations([{
                id: `tx-ok-${uid()}`,
                gross_amount: 1500000,
                transaction_status: goodStatus,
                transaction_time: baseTime.toISOString(),
            }]);
            try {
                const res = await gopayClient.checkPayment(15000, new Date(baseTime.getTime() - 5000));
                assert.equal(res.paid, true, `status ${goodStatus} must settle as PAID`);
            } finally {
                restore();
            }
        }
    });

    it('R-F10: legacy orders without a verifiable owner cannot be claimed by a Public Key', async () => {
        const insertLegacy = (status, { webhookUrl = null, authScope = null } = {}) => {
            const id = crypto.randomUUID();
            const orderId = `LEG-${status}-${uid()}`;
            const now = new Date();
            const expiresAt = status === 'EXPIRED'
                ? new Date(now.getTime() - 60000)
                : new Date(now.getTime() + 600000);
            db.db.prepare(`
                INSERT INTO yuripay_payments
                (id, order_id, trx_id, base_amount, unique_code, total_amount, custom_name, redirect_url, webhook_url, success_theme, auth_scope, qris_code, qr_image, status, webhook_sent, created_at, expires_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
            `).run(
                id, orderId, `TRX-${uid()}`, 10000, 11, 10011,
                'Legacy Order', null, webhookUrl, 'anime', authScope, '000201', 'data:image/png;base64,AA==',
                status, now.toISOString(), expiresAt.toISOString()
            );
            return { id, orderId };
        };
        const isConflict = (err) => err.statusCode === 409 && err.code === 'ORDER_ID_CONFLICT';

        for (const legacyScope of [null, 'legacy:unknown']) {
            for (const status of ['PENDING', 'PAID', 'EXPIRED']) {
                const { id, orderId } = insertLegacy(status, { authScope: legacyScope });

                // Public Key must never be the first claimant of an unverifiable order
                for (const pk of ['public_key:pub111111111', 'public_key:pub222222222']) {
                    await assert.rejects(
                        paymentStore.createPayment({ nominal: 10000, orderId, authScope: pk }),
                        isConflict,
                        `${pk} must get 409 on legacy(${legacyScope}) ${status} order`
                    );
                }
                const row = db.db.prepare('SELECT auth_scope FROM yuripay_payments WHERE id = ?').get(id);
                assert.equal(row.auth_scope || null, legacyScope, 'rejected public claim must not bind the order');

                // The real merchant can still access it afterwards
                if (status !== 'EXPIRED') {
                    const merchant = await paymentStore.createPayment({ nominal: 10000, orderId, authScope: 'secret_key:merchant111' });
                    assert.equal(merchant.id, id, `merchant must still reach legacy ${status} order`);
                    await assert.rejects(
                        paymentStore.createPayment({ nominal: 10000, orderId, authScope: 'public_key:pub111111111' }),
                        isConflict
                    );
                }
            }
        }

        const withWebhook = insertLegacy('PENDING', { webhookUrl: 'https://merchant.example.test/hook' });
        await assert.rejects(
            paymentStore.createPayment({ nominal: 10000, orderId: withWebhook.orderId, authScope: 'public_key:pub111111111' }),
            isConflict
        );
        const merchantClaim = await paymentStore.createPayment({
            nominal: 10000,
            orderId: withWebhook.orderId,
            authScope: 'secret_key:merchant111',
        });
        assert.equal(merchantClaim.id, withWebhook.id);
    });

    it('F-10: Public Key replay only returns its own still-PENDING invoice', async () => {
        const isConflict = (err) => err.statusCode === 409 && err.code === 'ORDER_ID_CONFLICT';
        const orderId = `PK-${uid()}`;
        const pk = 'public_key:pubAAAAAAAAAA';
        const base = randomBase();
        const first = await paymentStore.createPayment({ nominal: base, orderId, authScope: pk });

        const replay = await paymentStore.createPayment({ nominal: base, orderId, authScope: pk });
        assert.equal(replay.id, first.id, 'same Public Key + same params while PENDING is idempotent');

        await assert.rejects(paymentStore.createPayment({ nominal: base + 1, orderId, authScope: pk }), isConflict);
        await assert.rejects(paymentStore.createPayment({ nominal: base, orderId, authScope: 'public_key:pubBBBBBBBBBB' }), isConflict);
        await assert.rejects(paymentStore.createPayment({ nominal: base, orderId, authScope: 'secret_key:merchant111' }), isConflict);

        db.db.prepare("UPDATE yuripay_payments SET status = 'PAID' WHERE id = ?").run(first.id);
        const mem = paymentStore.getPayment(first.id);
        if (mem) mem.status = 'PAID';
        await assert.rejects(
            paymentStore.createPayment({ nominal: base, orderId, authScope: pk }),
            isConflict,
            'settled invoice must not be disclosed through Public Key replay'
        );
    });

    it('F-10: same Public Key replaying an EXPIRED order is rejected with 409 ORDER_ID_CONFLICT', async () => {
        const isConflict = (err) => err.statusCode === 409 && err.code === 'ORDER_ID_CONFLICT';
        const orderId = `PK-EXP-${uid()}`;
        const base = 15000 + crypto.randomInt(0, 50000);

        const created = await requestJson(paymentUrl, 'POST', '/api/create-payment', {
            headers: { 'x-api-key': VALID_ENV.API_PUBLIC_KEY },
            body: { nominal: base, order_id: orderId },
        });
        assert.equal(created.status, 200);
        const firstId = created.json.data.payment_id;

        const past = new Date(Date.now() - 60000).toISOString();
        db.db.prepare("UPDATE yuripay_payments SET status = 'EXPIRED', expires_at = ? WHERE id = ?").run(past, firstId);
        const mem = paymentStore.getPayment(firstId);
        if (mem) {
            mem.status = 'EXPIRED';
            mem.expiresAt = new Date(past);
        }

        // Same Public Key + same parameters on EXPIRED order must return 409, never 200 or a new invoice
        const replayHttp = await requestJson(paymentUrl, 'POST', '/api/create-payment', {
            headers: { 'x-api-key': VALID_ENV.API_PUBLIC_KEY },
            body: { nominal: base, order_id: orderId },
        });
        assert.equal(replayHttp.status, 409);
        assert.equal(replayHttp.json.error, 'ORDER_ID_CONFLICT');

        const secondReplayHttp = await requestJson(paymentUrl, 'POST', '/api/create-payment', {
            headers: { 'x-api-key': VALID_ENV.API_PUBLIC_KEY },
            body: { nominal: base, order_id: orderId },
        });
        assert.equal(secondReplayHttp.status, 409);
        assert.equal(secondReplayHttp.json.error, 'ORDER_ID_CONFLICT');

        const rows = db.db.prepare('SELECT id, order_id FROM yuripay_payments').all().filter((r) => r.order_id === orderId);
        assert.equal(rows.length, 1, 'EXPIRED replay must not insert a new invoice');

        // Also cover a stale PENDING invoice that settles to EXPIRED during the replay itself
        const staleOrderId = `PK-STALE-${uid()}`;
        const pk = 'public_key:pubSTALE1111';
        const stale = await paymentStore.createPayment({ nominal: base + 100, orderId: staleOrderId, authScope: pk });
        const stalePast = new Date(Date.now() - 60000);
        db.db.prepare('UPDATE yuripay_payments SET expires_at = ? WHERE id = ?').run(stalePast.toISOString(), stale.id);
        const staleMem = paymentStore.getPayment(stale.id);
        if (staleMem) staleMem.expiresAt = stalePast;

        const origGetMutations = gopayClient.getMutations;
        gopayClient.getMutations = async () => [];
        try {
            await assert.rejects(
                paymentStore.createPayment({ nominal: base + 100, orderId: staleOrderId, authScope: pk }),
                isConflict,
                'stale PENDING settled to EXPIRED must also reject Public Key replay with 409'
            );
        } finally {
            gopayClient.getMutations = origGetMutations;
        }
        const staleRows = db.db.prepare('SELECT id, order_id FROM yuripay_payments').all().filter((r) => r.order_id === staleOrderId);
        assert.equal(staleRows.length, 1, 'stale-to-EXPIRED replay must not insert a new invoice');
    });

    it('R-F04: rotating API keys revokes old env secret, API_KEY, and env public keys', async () => {
        const prevKeys = apiKeyManager.getApiKeys();
        try {
            const rotated = apiKeyManager.regenerateApiKeys();
            assert.notEqual(rotated.secretKey, VALID_ENV.API_SECRET_KEY);
            assert.notEqual(rotated.publicKey, VALID_ENV.API_PUBLIC_KEY);

            assert.equal(apiKeyManager.isSecretKeyValid(VALID_ENV.API_SECRET_KEY), false);
            assert.equal(apiKeyManager.isSecretKeyValid(VALID_ENV.API_KEY), false);
            assert.equal(apiKeyManager.isPublicKeyValid(VALID_ENV.API_PUBLIC_KEY), false);
            assert.equal(apiKeyManager.isSecretKeyValid(rotated.secretKey), true);
            assert.equal(apiKeyManager.isPublicKeyValid(rotated.publicKey), true);

            const oldEnvSecRes = await requestJson(dashboardUrl, 'POST', '/api/create-payment', {
                headers: { 'x-api-key': VALID_ENV.API_SECRET_KEY },
                body: { nominal: 15000 },
            });
            assert.equal(oldEnvSecRes.status, 403);

            const oldEnvPubRes = await requestJson(paymentUrl, 'POST', '/api/create-payment', {
                headers: { 'x-api-key': VALID_ENV.API_PUBLIC_KEY },
                body: { nominal: 15000 },
            });
            assert.equal(oldEnvPubRes.status, 403);

            const newSecRes = await requestJson(dashboardUrl, 'POST', '/api/create-payment', {
                headers: { 'x-api-key': rotated.secretKey },
                body: { nominal: 15000 },
            });
            assert.equal(newSecRes.status, 200);

            const newPubRes = await requestJson(paymentUrl, 'POST', '/api/create-payment', {
                headers: { 'x-api-key': rotated.publicKey },
                body: { nominal: 15000 },
            });
            assert.equal(newPubRes.status, 200);

            const payload = webhookEngine.buildMidtransPayload({
                id: 'pay-rot-1',
                orderId: 'ORD-ROT-1',
                totalAmount: 10000,
                createdAt: new Date(),
            });
            const expectedSig = crypto
                .createHash('sha512')
                .update(`ORD-ROT-120010000.00${rotated.secretKey}`)
                .digest('hex');
            assert.equal(payload.signature_key, expectedSig);
        } finally {
            db.setSetting('api_public_key', prevKeys.publicKey);
            db.setSetting('api_secret_key', prevKeys.secretKey);
            const settingsPath = path.join(__dirname, '../database/settings.json');
            if (fs.existsSync(settingsPath)) {
                const json = JSON.parse(fs.readFileSync(settingsPath, 'utf8') || '{}');
                json.api_public_key = prevKeys.publicKey;
                json.api_secret_key = prevKeys.secretKey;
                fs.writeFileSync(settingsPath, JSON.stringify(json, null, 2), 'utf8');
            }
        }
    });
});
