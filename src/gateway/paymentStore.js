const crypto = require('crypto');
const db = require('../database/db');
const gopayClient = require('./gopayClient');
const { generateQRBuffer, generateUniqueAmount } = require('./qrisHelper');
const webhookEngine = require('./webhookEngine');
const systemLogger = require('./systemLogger');

function safeJsonParse(str) {
    if (!str || typeof str !== 'string') return null;
    try {
        return JSON.parse(str);
    } catch {
        return null;
    }
}

// In-memory cache for ultra-fast polling
const activePayments = new Map();
// In-flight lock for concurrent order_id creation (prevents race-condition duplicates)
const pendingOrderCreations = new Map();

/**
 * Minimum invoice amount in rupiah (MIN_NOMINAL).
 */
function getMinNominal() {
    const n = parseInt(process.env.MIN_NOMINAL || '50', 10);
    return Number.isFinite(n) && n > 0 ? n : 50;
}

/**
 * How long the total of an EXPIRED invoice stays reserved (AMOUNT_REUSE_COOLDOWN_MINUTES).
 * The QR of an expired invoice can still be paid, and such a late payment cannot be
 * told apart from a payment for a newer invoice with the same total. Handing the
 * amount out again right away would let the late payment settle somebody else's
 * invoice. 0 disables the cooldown.
 */
function getAmountReuseCooldownMs() {
    const minutes = parseFloat(process.env.AMOUNT_REUSE_COOLDOWN_MINUTES || '10');
    return Number.isFinite(minutes) && minutes > 0 ? minutes * 60 * 1000 : 0;
}

// Delays between webhook delivery rounds after the first one failed. Each round
// is one webhookEngine.sendWebhook call (which itself makes 3 quick attempts).
const WEBHOOK_RETRY_DELAYS_MS = [
    60 * 1000,
    5 * 60 * 1000,
    15 * 60 * 1000,
    60 * 60 * 1000,
    3 * 60 * 60 * 1000,
    6 * 60 * 60 * 1000,
    12 * 60 * 60 * 1000
];

// Initialize SQLite table for YuriPay transactions
function initPaymentTable() {
    try {
        db.db.exec(`
            CREATE TABLE IF NOT EXISTS yuripay_payments (
                id TEXT PRIMARY KEY,
                order_id TEXT,
                trx_id TEXT,
                base_amount INTEGER NOT NULL,
                unique_code INTEGER DEFAULT 0,
                total_amount INTEGER NOT NULL,
                custom_name TEXT,
                redirect_url TEXT,
                webhook_url TEXT,
                qris_code TEXT,
                qr_image TEXT,
                status TEXT DEFAULT 'PENDING',
                webhook_sent INTEGER DEFAULT 0,
                transaction_data TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                expires_at DATETIME,
                paid_at DATETIME
            );
        `);

        // Migration: ensure columns order_id, webhook_url, webhook_sent, success_theme exist
        const columns = db.db.prepare("PRAGMA table_info(yuripay_payments)").all().map(c => c.name);
        if (!columns.includes('order_id')) {
            db.db.exec("ALTER TABLE yuripay_payments ADD COLUMN order_id TEXT;");
        }
        if (!columns.includes('webhook_url')) {
            db.db.exec("ALTER TABLE yuripay_payments ADD COLUMN webhook_url TEXT;");
        }
        if (!columns.includes('webhook_sent')) {
            db.db.exec("ALTER TABLE yuripay_payments ADD COLUMN webhook_sent INTEGER DEFAULT 0;");
        }
        if (!columns.includes('success_theme')) {
            db.db.exec("ALTER TABLE yuripay_payments ADD COLUMN success_theme TEXT DEFAULT 'anime';");
        }
        if (!columns.includes('auth_scope')) {
            db.db.exec("ALTER TABLE yuripay_payments ADD COLUMN auth_scope TEXT;");
        }
        // Pre-auth_scope rows: a webhook_url could only be set by the merchant backend,
        // everything else has no verifiable owner and is locked as legacy:unknown
        // (only the merchant — Secret Key / admin session — may claim it).
        try {
            db.db.exec("UPDATE yuripay_payments SET auth_scope = 'legacy:merchant' WHERE auth_scope IS NULL AND webhook_url IS NOT NULL AND webhook_url != '';");
            db.db.exec("UPDATE yuripay_payments SET auth_scope = 'legacy:unknown' WHERE auth_scope IS NULL;");
        } catch (backfillErr) {}
        if (!columns.includes('gopay_tx_id')) {
            db.db.exec("ALTER TABLE yuripay_payments ADD COLUMN gopay_tx_id TEXT;");
        }
        // Durable webhook delivery state: the event still owed to the merchant,
        // how many delivery rounds failed, and when the next round is due.
        if (!columns.includes('webhook_event')) {
            db.db.exec("ALTER TABLE yuripay_payments ADD COLUMN webhook_event TEXT;");
        }
        if (!columns.includes('webhook_attempts')) {
            db.db.exec("ALTER TABLE yuripay_payments ADD COLUMN webhook_attempts INTEGER DEFAULT 0;");
        }
        if (!columns.includes('webhook_next_at')) {
            db.db.exec("ALTER TABLE yuripay_payments ADD COLUMN webhook_next_at DATETIME;");
        }

        // Lookup indexes for the hot paths (poller, order_id idempotency, dashboard lists)
        for (const ddl of [
            "CREATE INDEX IF NOT EXISTS idx_payments_created_at ON yuripay_payments(created_at);",
            "CREATE INDEX IF NOT EXISTS idx_payments_order_id ON yuripay_payments(order_id, created_at);",
            "CREATE INDEX IF NOT EXISTS idx_payments_pending ON yuripay_payments(created_at) WHERE status = 'PENDING';",
            "CREATE INDEX IF NOT EXISTS idx_payments_expired_at ON yuripay_payments(expires_at) WHERE status = 'EXPIRED';",
            "CREATE INDEX IF NOT EXISTS idx_payments_webhook_due ON yuripay_payments(webhook_next_at) WHERE webhook_sent = 0 AND webhook_event IS NOT NULL;"
        ]) {
            try {
                db.db.exec(ddl);
            } catch (idxErr) {
                console.warn('[PaymentStore] Index notice:', idxErr.message);
            }
        }

        // A single GoPay mutation can settle at most one invoice (survives restarts)
        try {
            db.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_gopay_tx_id ON yuripay_payments(gopay_tx_id) WHERE gopay_tx_id IS NOT NULL;");
        } catch (idxErr) {
            console.warn('[PaymentStore] gopay_tx_id index notice:', idxErr.message);
        }

        // Enforce uniqueness for active (PENDING / PAID) order_id at DB level
        try {
            db.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_active_order_id ON yuripay_payments(order_id) WHERE order_id IS NOT NULL AND status IN ('PENDING', 'PAID');");
        } catch (idxErr) {
            console.warn('[PaymentStore] Unique index notice:', idxErr.message);
        }

        // Load active pending payments into memory
        const stmt = db.db.prepare(`
            SELECT * FROM yuripay_payments 
            WHERE status = 'PENDING' AND datetime(expires_at) > datetime('now')
            ORDER BY created_at DESC
        `);
        const rows = stmt.all();
        for (const row of rows) {
            activePayments.set(row.id, mapRowToPayment(row));
        }
        console.log(`[PaymentStore] Initialized. Loaded ${activePayments.size} pending payments.`);
    } catch (err) {
        console.error('[PaymentStore] Init table error:', err.message);
    }
}

initPaymentTable();

/**
 * Find payment by external orderId
 */
function findByOrderId(orderId) {
    if (!orderId) return null;
    // Check in-memory first
    for (const p of activePayments.values()) {
        if (p.orderId === orderId) {
            return p;
        }
    }
    // Check DB
    try {
        const row = db.db.prepare('SELECT * FROM yuripay_payments WHERE order_id = ? ORDER BY created_at DESC LIMIT 1').get(orderId);
        if (row) {
            return mapRowToPayment(row);
        }
    } catch (e) {
        console.error('[PaymentStore] findByOrderId error:', e.message);
    }
    return null;
}

function mapRowToPayment(row) {
    return {
        id: row.id,
        orderId: row.order_id,
        trxId: row.trx_id,
        baseAmount: row.base_amount,
        uniqueCode: row.unique_code,
        totalAmount: row.total_amount,
        customName: row.custom_name,
        redirectUrl: row.redirect_url,
        webhookUrl: row.webhook_url,
        webhookSent: !!row.webhook_sent,
        webhookEvent: row.webhook_event || null,
        webhookAttempts: row.webhook_attempts || 0,
        successTheme: row.success_theme || process.env.DEFAULT_SUCCESS_THEME || 'anime',
        qrisCode: row.qris_code,
        qrImage: row.qr_image,
        status: row.status,
        authScope: row.auth_scope || null,
        gopayTxId: row.gopay_tx_id || null,
        createdAt: new Date(row.created_at),
        expiresAt: new Date(row.expires_at),
        paidAt: row.paid_at ? new Date(row.paid_at) : null,
        transaction: safeJsonParse(row.transaction_data)
    };
}

/**
 * Validate idempotent reuse vs conflict for an existing orderId
 */
function checkIdempotencyConflict(existing, { baseAmount, authScope, webhookUrl }) {
    const incomingIsPublic = String(authScope || '').startsWith('public_key');
    // Unverifiable legacy owner: never hand it to anyone but the merchant.
    if (isUnverifiedOwner(existing.authScope) && ownerClass(authScope) !== 'merchant') {
        throw orderConflictError();
    }
    // F-10 access boundary: the Public Key is published in frontends, so "same
    // Public Key" is not proof of identity. A Public Key replay may only get back
    // a still-payable PENDING invoice it created itself; settled or expired invoices
    // (PAID/EXPIRED) are never disclosed or re-issued via Public Key replay.
    if (incomingIsPublic && existing.status !== 'PENDING') {
        throw orderConflictError();
    }
    const existingOwner = ownerClass(existing.authScope);
    const incomingOwner = ownerClass(authScope);
    const scopeMismatch = existingOwner && incomingOwner && existingOwner !== incomingOwner;
    const amountMismatch = existing.baseAmount !== baseAmount;
    const webhookMismatch = webhookUrl && existing.webhookUrl && existing.webhookUrl !== webhookUrl;

    if (scopeMismatch || amountMismatch || webhookMismatch) {
        const err = new Error('order_id sudah digunakan dengan nominal, parameter, atau otorisasi yang berbeda');
        err.statusCode = 409;
        err.code = 'ORDER_ID_CONFLICT';
        throw err;
    }
}

/**
 * Resolve idempotent replay or conflict for an existing order_id.
 * Returns the existing payment when replay is permitted, throws 409 on conflict
 * (including any Public Key replay of PAID or EXPIRED orders), or returns null
 * when the caller is allowed to issue a new invoice (e.g. merchant re-issuing EXPIRED).
 */
function resolveExistingOrderReplay(existing, { baseAmount, authScope, webhookUrl }) {
    if (!existing) return null;
    const isStillPending = existing.status === 'PENDING' && new Date() < existing.expiresAt;
    if (isStillPending || existing.status === 'PAID') {
        checkIdempotencyConflict(existing, { baseAmount, authScope, webhookUrl });
        return existing;
    }
    if (existing.status === 'EXPIRED' && String(authScope || '').startsWith('public_key')) {
        checkIdempotencyConflict(existing, { baseAmount, authScope, webhookUrl });
    }
    return null;
}

/**
 * Ownership class of an auth scope. Secret Key / admin session are the merchant
 * itself (stable across key rotation); each Public Key is a separate, untrusted owner.
 */
const LEGACY_UNKNOWN_SCOPE = 'legacy:unknown';

function ownerClass(scope) {
    if (!scope) return null;
    if (scope === LEGACY_UNKNOWN_SCOPE) return LEGACY_UNKNOWN_SCOPE;
    return String(scope).startsWith('public_key') ? String(scope) : 'merchant';
}

/**
 * An order with no verifiable owner (NULL auth_scope from before scoping existed,
 * or legacy:unknown after migration) must never be claimed by a Public Key:
 * the first claimant cannot be proven to be the order's real owner.
 */
function isUnverifiedOwner(scope) {
    return !scope || scope === LEGACY_UNKNOWN_SCOPE;
}

function orderConflictError() {
    const err = new Error('order_id sudah digunakan oleh pemilik/otorisasi lain');
    err.statusCode = 409;
    err.code = 'ORDER_ID_CONFLICT';
    return err;
}

/**
 * An order_id stays bound to its first owner forever, even after it expires,
 * so a Public Key holder cannot re-issue a merchant order_id.
 */
function checkOrderOwnership(existing, authScope) {
    const a = ownerClass(existing.authScope);
    const b = ownerClass(authScope);
    if (a && b && a !== b) throw orderConflictError();
}

/**
 * Totals that must not be handed out to a new invoice: every invoice that can
 * still be settled (PENDING, including one that is past its deadline but has
 * not had its final mutation check yet) plus invoices that expired within the
 * reuse cooldown. Read from the database so it also holds after a restart.
 */
function getReservedTotals() {
    const cutoff = new Date(Date.now() - getAmountReuseCooldownMs()).toISOString();
    try {
        return db.db.prepare(
            "SELECT total_amount FROM yuripay_payments WHERE status = 'PENDING' OR (status = 'EXPIRED' AND expires_at > ?)"
        ).all(cutoff).map(r => r.total_amount);
    } catch (e) {
        console.error('[PaymentStore] getReservedTotals error:', e.message);
        // Fall back to what is known in memory rather than reserving nothing
        return Array.from(activePayments.values())
            .filter(p => p.status === 'PENDING')
            .map(p => p.totalAmount);
    }
}

/**
 * Create dynamic payment transaction with IDEMPOTENCY check & concurrency lock
 * Prevents creating a new payment on page refresh / network retry / parallel race!
 */
async function createPayment({ nominal, orderId = null, customName, redirectUrl, webhookUrl, successTheme = null, useUniqueCode = true, authScope = null }) {
    const baseAmount = parseInt(nominal, 10);
    const minNominal = getMinNominal();
    if (isNaN(baseAmount) || baseAmount < minNominal) {
        throw new Error(`Nominal tidak valid (Minimal Rp ${minNominal})`);
    }

    const runCreation = async () => {
        // 1. IDEMPOTENCY CHECK:
        // If orderId is supplied and exists, reuse it ONLY if parameters & authScope match!
        if (orderId) {
            let existing = findByOrderId(orderId);
            if (existing) {
                if (isUnverifiedOwner(existing.authScope)) {
                    // Legacy order without a verifiable owner: only the merchant may claim it.
                    if (ownerClass(authScope) !== 'merchant') throw orderConflictError();
                    let claimInfo = db.db.prepare('UPDATE yuripay_payments SET auth_scope = ? WHERE id = ? AND auth_scope IS NULL').run(authScope, existing.id);
                    if (!claimInfo || claimInfo.changes === 0) {
                        claimInfo = db.db.prepare("UPDATE yuripay_payments SET auth_scope = ? WHERE id = ? AND auth_scope = 'legacy:unknown'").run(authScope, existing.id);
                    }
                    if (claimInfo && claimInfo.changes === 0) {
                        existing = getPayment(existing.id) || findByOrderId(orderId) || existing;
                        checkOrderOwnership(existing, authScope);
                    } else {
                        existing.authScope = authScope;
                        if (activePayments.has(existing.id)) {
                            activePayments.get(existing.id).authScope = authScope;
                        }
                    }
                }
                checkOrderOwnership(existing, authScope);
                if (existing.status === 'PENDING' && new Date() >= existing.expiresAt) {
                    // Settle the stale invoice first (final mutation check, then EXPIRED or PAID)
                    await checkPaymentStatus(existing.id);
                    existing = getPayment(existing.id) || existing;
                }
                const replayed = resolveExistingOrderReplay(existing, { baseAmount, authScope, webhookUrl });
                if (replayed) {
                    console.log(`[PaymentStore] Idempotency Hit: Returning existing ${replayed.status} payment ${replayed.id} for order ${orderId}`);
                    return replayed;
                }
            }
        }

        let uniqueCode = 0;
        let totalAmount = baseAmount;
        const reservedAmounts = getReservedTotals();

        if (useUniqueCode) {
            const gen = generateUniqueAmount(baseAmount, reservedAmounts);
            uniqueCode = gen.uniqueCode;
            totalAmount = gen.totalAmount;
        } else if (reservedAmounts.includes(baseAmount)) {
            const err = new Error('Nominal yang sama persis masih dipakai tagihan aktif atau tagihan yang baru saja kedaluwarsa. Gunakan kode unik atau coba lagi beberapa menit lagi.');
            err.statusCode = 409;
            err.code = 'AMOUNT_IN_USE';
            throw err;
        }

        // Generate dynamic QRIS
        const qrisResult = await gopayClient.createDynamicQRIS(totalAmount);
        // Standard Enterprise UUID (e.g. 68fe4f26-dda7-11f1-9ba3-cee239a73494)
        const paymentId = crypto.randomUUID();
        const finalOrderId = orderId || paymentId;

        // Generate Base64 QR Image
        const qrBuffer = await generateQRBuffer(qrisResult.qris_code);
        const qrImage = `data:image/png;base64,${qrBuffer.toString('base64')}`;

        const timeoutMinutes = parseInt(process.env.TRANSACTION_TIMEOUT_MINUTES || '10', 10);
        const now = new Date();
        const expiresAt = new Date(now.getTime() + timeoutMinutes * 60 * 1000);

        const payment = {
            id: paymentId,
            orderId: finalOrderId,
            trxId: qrisResult.trx_id,
            baseAmount,
            uniqueCode,
            totalAmount,
            customName: customName || `Pembayaran ${process.env.STORE_NAME || 'YuriDev'}`,
            redirectUrl: redirectUrl || null,
            webhookUrl: webhookUrl || null,
            webhookSent: false,
            successTheme: successTheme || process.env.DEFAULT_SUCCESS_THEME || 'anime',
            authScope: authScope || null,
            qrisCode: qrisResult.qris_code,
            qrImage,
            status: 'PENDING',
            createdAt: now,
            expiresAt,
            paidAt: null,
            transaction: null
        };

        // Persist in SQLite first: an invoice that only lives in memory would be lost
        // on restart while the customer may already have paid it.
        try {
            const insertStmt = db.db.prepare(`
                INSERT INTO yuripay_payments 
                (id, order_id, trx_id, base_amount, unique_code, total_amount, custom_name, redirect_url, webhook_url, success_theme, auth_scope, qris_code, qr_image, status, webhook_sent, created_at, expires_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
            `);
            insertStmt.run(
                paymentId,
                finalOrderId,
                payment.trxId,
                baseAmount,
                uniqueCode,
                totalAmount,
                payment.customName,
                payment.redirectUrl,
                payment.webhookUrl,
                payment.successTheme,
                payment.authScope,
                payment.qrisCode,
                payment.qrImage,
                'PENDING',
                now.toISOString(),
                expiresAt.toISOString()
            );
        } catch (e) {
            console.error('[PaymentStore] Save DB error:', e.message);
            if (/UNIQUE constraint failed/i.test(e.message)) {
                const err = new Error('order_id sudah memiliki tagihan aktif');
                err.statusCode = 409;
                err.code = 'ORDER_ID_CONFLICT';
                throw err;
            }
            throw new Error('Gagal menyimpan tagihan ke database');
        }

        // Save in memory
        activePayments.set(paymentId, payment);

        try {
            systemLogger.logPayment('PAYMENT_CREATED', `Tagihan pembayaran dibuat sebesar Rp ${totalAmount.toLocaleString('id-ID')} (${finalOrderId})`, 'INFO', {
                id: paymentId,
                orderId: finalOrderId,
                baseAmount,
                uniqueCode,
                totalAmount,
                customName: payment.customName
            });
        } catch (e) {}

        return payment;
    };

    if (!orderId) {
        return runCreation();
    }

    // Serialize concurrent requests for the same order_id
    const inFlight = pendingOrderCreations.get(orderId);
    if (inFlight) {
        await inFlight.catch(() => {});
        const replayed = resolveExistingOrderReplay(findByOrderId(orderId), { baseAmount, authScope, webhookUrl });
        if (replayed) {
            return replayed;
        }
    }

    const creationPromise = runCreation();
    pendingOrderCreations.set(orderId, creationPromise);
    try {
        return await creationPromise;
    } finally {
        pendingOrderCreations.delete(orderId);
    }
}

/**
 * Retrieve payment by its payment ID (UUID) only.
 * Public routes must not accept guessable merchant order_ids.
 */
function getPayment(paymentId) {
    if (!paymentId) return null;
    const cleanId = String(paymentId).trim();
    if (activePayments.has(cleanId)) return activePayments.get(cleanId);

    try {
        const row = db.db.prepare('SELECT * FROM yuripay_payments WHERE id = ?').get(cleanId);
        if (row) {
            const payment = mapRowToPayment(row);
            if (payment.status === 'PENDING') {
                activePayments.set(row.id, payment);
            }
            return payment;
        }
    } catch (e) {
        console.error('[PaymentStore] Get DB error:', e.message);
    }

    return null;
}

/**
 * Is this GoPay transaction already bound to another invoice (persisted)?
 */
function isGoPayTxClaimedByOther(txId, paymentId) {
    try {
        const row = db.db.prepare('SELECT id FROM yuripay_payments WHERE gopay_tx_id = ? AND id != ? LIMIT 1').get(String(txId), paymentId);
        return !!row;
    } catch (e) {
        console.error('[PaymentStore] isGoPayTxClaimedByOther error:', e.message);
        return true; // fail closed
    }
}

// Grace window during which an expired invoice is NOT marked EXPIRED while
// GoPay cannot be reached, so a late-detected payment is not reported as expired.
const EXPIRE_VERIFY_GRACE_MS = 30 * 60 * 1000;

/**
 * Values for the webhook queue columns when an invoice reaches a final state:
 * the event owed to the merchant (if any) and when its first delivery is due.
 */
function webhookQueueFields(payment, event) {
    const owed = !!payment.webhookUrl && !payment.webhookSent;
    return owed ? [event, new Date().toISOString()] : [null, null];
}

function markExpired(payment) {
    const [webhookEvent, webhookNextAt] = webhookQueueFields(payment, 'expire');
    try {
        const info = db.db.prepare(`
            UPDATE yuripay_payments
            SET status = 'EXPIRED', webhook_event = ?, webhook_attempts = 0, webhook_next_at = ?
            WHERE id = ? AND status = 'PENDING'
        `).run(webhookEvent, webhookNextAt, payment.id);
        if (info && info.changes === 0) {
            // Already settled or expired elsewhere: keep the persisted state
            const fresh = db.db.prepare('SELECT * FROM yuripay_payments WHERE id = ?').get(payment.id);
            if (fresh) Object.assign(payment, mapRowToPayment(fresh));
            activePayments.delete(payment.id);
            return;
        }
    } catch (e) {
        console.error('[PaymentStore] Expire DB error:', e.message);
        return;
    }

    payment.status = 'EXPIRED';
    payment.webhookEvent = webhookEvent;
    activePayments.delete(payment.id);

    try {
        systemLogger.logPayment('PAYMENT_EXPIRED', `Tagihan pembayaran kedaluwarsa (${payment.orderId})`, 'WARNING', {
            id: payment.id,
            orderId: payment.orderId,
            amount: payment.totalAmount
        });
    } catch (e) {}

    if (webhookEvent) {
        deliverWebhook(payment.id).catch(() => {});
    }
}

function paidResponse(payment) {
    return {
        success: true,
        paid: true,
        status: 'PAID',
        transaction: payment.transaction,
        redirectUrl: payment.redirectUrl
    };
}

const statusChecksInFlight = new Map();

// ----------------------------------------------------
// Shared GoBiz mutation snapshot
// ----------------------------------------------------
// One mutation list answers "is it paid?" for every pending invoice, so it is
// fetched once and reused instead of calling GoBiz once per invoice.
let mutationSnapshot = null;
let mutationFetchInFlight = null;
// Start of the window needed to cover every pending invoice (kept by the poller)
let oldestPendingSinceMs = null;

/**
 * @param {object} opts
 * @param {number} opts.sinceMs - earliest transaction time the caller needs
 * @param {number} [opts.maxAgeMs=0] - accept a snapshot fetched at most this long ago (0 = always fetch)
 * @param {number} [opts.notBeforeMs=0] - the snapshot must have been fetched at or after this time
 */
function getMutationSnapshot({ sinceMs, maxAgeMs = 0, notBeforeMs = 0 }) {
    const now = Date.now();
    const minFetchedAt = Math.max(now - maxAgeMs, notBeforeMs);

    if (maxAgeMs > 0) {
        if (mutationSnapshot && mutationSnapshot.sinceMs <= sinceMs && mutationSnapshot.fetchedAt >= minFetchedAt) {
            return Promise.resolve(mutationSnapshot);
        }
        if (mutationFetchInFlight && mutationFetchInFlight.sinceMs <= sinceMs && mutationFetchInFlight.startedAt >= minFetchedAt) {
            return mutationFetchInFlight.promise;
        }
    }

    const windowStartMs = oldestPendingSinceMs === null ? sinceMs : Math.min(sinceMs, oldestPendingSinceMs);
    const flight = { sinceMs: windowStartMs, startedAt: now, promise: null };
    flight.promise = gopayClient.fetchSettledTransactions(windowStartMs)
        .then((snapshot) => {
            mutationSnapshot = snapshot;
            return snapshot;
        })
        .finally(() => {
            if (mutationFetchInFlight === flight) mutationFetchInFlight = null;
        });
    mutationFetchInFlight = flight;
    return flight.promise;
}

/**
 * Check payment status and verify with GoPay settlement
 * Auto-triggers Midtrans-compatible Webhook if PAID
 *
 * @param {string} paymentId
 * @param {object} [opts]
 * @param {object} [opts.snapshot] - mutation list already fetched by the caller
 * @param {number} [opts.maxAgeMs] - accept a shared mutation list fetched at most this
 *        long ago instead of calling GoBiz again (used by the public status endpoints)
 */
function checkPaymentStatus(paymentId, opts = {}) {
    const key = String(paymentId || '').trim();
    if (statusChecksInFlight.has(key)) return statusChecksInFlight.get(key);
    const p = runStatusCheck(key, opts).finally(() => statusChecksInFlight.delete(key));
    statusChecksInFlight.set(key, p);
    return p;
}

async function runStatusCheck(paymentId, opts = {}) {
    const payment = getPayment(paymentId);
    if (!payment) {
        return { success: false, notFound: true, message: 'Tagihan tidak ditemukan' };
    }

    if (payment.status === 'PAID') {
        return paidResponse(payment);
    }

    if (payment.status !== 'PENDING') {
        return { success: false, paid: false, status: payment.status, message: 'QRIS sudah kedaluwarsa' };
    }

    const now = new Date();
    const isExpired = now > payment.expiresAt;

    // Always run a final mutation check before declaring an invoice expired:
    // for an expired invoice the mutation list must be newer than its deadline.
    const expiresAtMs = payment.expiresAt.getTime();
    const sinceMs = Math.max(0, payment.createdAt.getTime() - gopayClient.MATCH_CLOCK_SKEW_MS);
    const snapshot = opts.snapshot || await getMutationSnapshot({
        sinceMs,
        maxAgeMs: opts.maxAgeMs || 0,
        notBeforeMs: isExpired ? expiresAtMs : 0
    });
    const result = await gopayClient.checkPayment(payment.totalAmount, payment.createdAt, payment.trxId, {
        isClaimed: (txId) => isGoPayTxClaimedByOther(txId, payment.id),
        snapshot
    });

    if (result.paid) {
        const txId = result.transaction?.transaction_id ? String(result.transaction.transaction_id) : null;
        const paidAt = new Date();
        const [webhookEvent, webhookNextAt] = webhookQueueFields(payment, 'settlement');
        try {
            // The owed webhook is queued in the same statement that settles the
            // invoice, so a crash in between cannot lose the notification.
            const info = db.db.prepare(`
                UPDATE yuripay_payments
                SET status = 'PAID', transaction_data = ?, paid_at = ?, gopay_tx_id = ?, webhook_event = ?, webhook_attempts = 0, webhook_next_at = ?
                WHERE id = ? AND status = 'PENDING'
            `).run(JSON.stringify(result.transaction), paidAt.toISOString(), txId, webhookEvent, webhookNextAt, payment.id);
            if (info.changes === 0) {
                // Another worker already settled it; reload persisted state
                const fresh = db.db.prepare('SELECT * FROM yuripay_payments WHERE id = ?').get(payment.id);
                const mapped = fresh ? mapRowToPayment(fresh) : payment;
                Object.assign(payment, mapped);
                return payment.status === 'PAID' ? paidResponse(payment) : { success: false, paid: false, status: payment.status };
            }
        } catch (e) {
            // UNIQUE(gopay_tx_id) violation: this mutation already settled another invoice
            console.error('[PaymentStore] Settle DB error:', e.message);
            return { success: true, paid: false, status: 'PENDING', message: 'Menunggu pembayaran transfer' };
        }

        payment.status = 'PAID';
        payment.paidAt = paidAt;
        payment.transaction = result.transaction;
        payment.gopayTxId = txId;
        activePayments.delete(payment.id);

        try {
            systemLogger.logPayment('PAYMENT_SETTLED', `Pembayaran BERHASIL diterima sebesar Rp ${payment.totalAmount.toLocaleString('id-ID')} (${payment.orderId})`, 'SUCCESS', {
                id: payment.id,
                orderId: payment.orderId,
                amount: payment.totalAmount,
                paidAt: payment.paidAt
            });
        } catch (e) {}

        if (webhookEvent) {
            payment.webhookEvent = webhookEvent;
            deliverWebhook(payment.id).catch(() => {});
        }

        return paidResponse(payment);
    }

    if (isExpired) {
        const verificationFailed = !!result.error;
        // A list fetched before the deadline cannot rule out a last-second payment
        const snapshotPredatesDeadline = !verificationFailed && snapshot.fetchedAt < expiresAtMs;
        if (snapshotPredatesDeadline || (verificationFailed && now - payment.expiresAt < EXPIRE_VERIFY_GRACE_MS)) {
            return {
                success: true,
                paid: false,
                status: 'PENDING',
                message: 'Memverifikasi pembayaran terakhir...'
            };
        }
        markExpired(payment);
        return {
            success: false,
            paid: false,
            status: 'EXPIRED',
            message: 'QRIS sudah kedaluwarsa'
        };
    }

    return {
        success: true,
        paid: false,
        status: 'PENDING',
        // Verification errors describe the gateway's own GoBiz session; they are
        // not shown to whoever polls this (public) status.
        message: result.error ? 'Menunggu pembayaran transfer' : (result.message || 'Menunggu pembayaran transfer')
    };
}

/**
 * Background verifier: checks every pending invoice so payments are detected
 * (and webhooks delivered) even when the customer closes the checkout page.
 */
let pollerTimer = null;
let pollerRunning = false;

async function pollPendingPayments() {
    if (pollerRunning) return;
    pollerRunning = true;
    try {
        const rows = db.db.prepare("SELECT id, created_at FROM yuripay_payments WHERE status = 'PENDING' ORDER BY created_at ASC").all();
        if (rows.length > 0) {
            // One mutation fetch per cycle covers every pending invoice
            let oldestMs = Infinity;
            for (const row of rows) {
                const createdMs = new Date(row.created_at).getTime();
                if (Number.isFinite(createdMs) && createdMs < oldestMs) oldestMs = createdMs;
            }
            if (!Number.isFinite(oldestMs)) oldestMs = Date.now() - 24 * 3600 * 1000;
            oldestPendingSinceMs = Math.max(0, oldestMs - gopayClient.MATCH_CLOCK_SKEW_MS);

            const snapshot = await getMutationSnapshot({ sinceMs: oldestPendingSinceMs, maxAgeMs: 0 });
            for (const { id } of rows) {
                try {
                    await checkPaymentStatus(id, { snapshot });
                } catch (e) {
                    console.warn('[PaymentStore] Poller check error:', e.message);
                }
            }
        } else {
            oldestPendingSinceMs = null;
        }
        // Drop settled entries from the in-memory cache
        for (const [id, p] of activePayments.entries()) {
            if (p.status !== 'PENDING') activePayments.delete(id);
        }
        // Webhooks whose retry time has come (delivered in the background)
        retryDueWebhooks();
    } catch (e) {
        console.error('[PaymentStore] Poller error:', e.message);
    } finally {
        pollerRunning = false;
    }
}

function startPaymentPoller(intervalMs = parseInt(process.env.PAYMENT_POLL_INTERVAL_MS || '5000', 10)) {
    if (pollerTimer) return pollerTimer;
    pollerTimer = setInterval(pollPendingPayments, Math.max(2000, intervalMs || 5000));
    pollerTimer.unref?.();
    return pollerTimer;
}

function stopPaymentPoller() {
    if (pollerTimer) clearInterval(pollerTimer);
    pollerTimer = null;
}

// ----------------------------------------------------
// Durable webhook delivery
// ----------------------------------------------------
// An invoice that reaches PAID / EXPIRED with a webhook_url gets webhook_event
// set in the same UPDATE. The event stays queued until a delivery succeeds
// (webhook_sent = 1), so a merchant outage or a restart of this process does
// not lose the notification. Delivery is at-least-once: merchants must treat a
// repeated notification for the same order_id as a no-op.
const webhookDeliveriesInFlight = new Map();

function deliverWebhook(paymentId) {
    if (webhookDeliveriesInFlight.has(paymentId)) return webhookDeliveriesInFlight.get(paymentId);
    const p = runWebhookDelivery(paymentId).finally(() => webhookDeliveriesInFlight.delete(paymentId));
    webhookDeliveriesInFlight.set(paymentId, p);
    return p;
}

async function runWebhookDelivery(paymentId) {
    let row;
    try {
        row = db.db.prepare('SELECT * FROM yuripay_payments WHERE id = ?').get(paymentId);
    } catch (e) {
        console.error('[PaymentStore] Webhook load error:', e.message);
        return { delivered: false };
    }
    if (!row || row.webhook_sent || !row.webhook_event || !row.webhook_url) {
        return { delivered: false, skipped: true };
    }

    const payment = mapRowToPayment(row);
    let delivered = false;
    try {
        const result = await webhookEngine.sendWebhook(payment, payment.transaction, row.webhook_event);
        delivered = !!(result && result.success);
    } catch (err) {
        console.warn(`[PaymentStore] Webhook ${row.webhook_event} error (${paymentId}):`, err.message);
    }

    try {
        if (delivered) {
            db.db.prepare('UPDATE yuripay_payments SET webhook_sent = 1, webhook_event = NULL, webhook_next_at = NULL WHERE id = ?').run(paymentId);
            return { delivered: true };
        }

        const attempts = (row.webhook_attempts || 0) + 1;
        const delay = WEBHOOK_RETRY_DELAYS_MS[attempts - 1];
        const nextAt = delay === undefined ? null : new Date(Date.now() + delay).toISOString();
        db.db.prepare('UPDATE yuripay_payments SET webhook_attempts = ?, webhook_next_at = ? WHERE id = ?').run(attempts, nextAt, paymentId);

        if (!nextAt) {
            try {
                systemLogger.logWebhook('WEBHOOK_GAVE_UP', `Webhook ${row.webhook_event} untuk ${payment.orderId} tidak terkirim setelah ${attempts} putaran; tidak dicoba lagi`, 'ERROR', {
                    paymentId,
                    orderId: payment.orderId,
                    event: row.webhook_event,
                    attempts
                });
            } catch (e) {}
        }
        return { delivered: false, attempts, nextAt };
    } catch (e) {
        console.error('[PaymentStore] Webhook state error:', e.message);
        return { delivered };
    }
}

/**
 * Start a delivery round for every queued webhook whose retry time has come.
 * Returns the delivery promises; the poller does not wait for them.
 */
function retryDueWebhooks() {
    let rows = [];
    try {
        rows = db.db.prepare(
            'SELECT id FROM yuripay_payments WHERE webhook_sent = 0 AND webhook_event IS NOT NULL AND webhook_next_at IS NOT NULL AND webhook_next_at <= ? ORDER BY webhook_next_at ASC LIMIT 20'
        ).all(new Date().toISOString());
    } catch (e) {
        console.error('[PaymentStore] retryDueWebhooks error:', e.message);
    }
    return rows.map(({ id }) => deliverWebhook(id).catch(() => ({ delivered: false })));
}

/**
 * Resolves once no webhook delivery is running (used by tests and shutdown).
 */
function whenWebhooksIdle() {
    return Promise.allSettled(Array.from(webhookDeliveriesInFlight.values()));
}

/**
 * List recent payments for dashboard & archiving
 */
function getRecentPayments(limit = 100) {
    try {
        const rows = db.db.prepare(`
            SELECT id, order_id, trx_id, base_amount, unique_code, total_amount, custom_name, redirect_url, webhook_url, qris_code, status, webhook_sent, created_at, expires_at, paid_at
            FROM yuripay_payments 
            ORDER BY created_at DESC 
            LIMIT ?
        `).all(limit);
        return rows;
    } catch (e) {
        console.error('[PaymentStore] Get recent error:', e.message);
        return [];
    }
}

/**
 * Get dashboard traffic & archiving statistics
 */
function getStats() {
    try {
        const todayRow = db.db.prepare(`
            SELECT 
                COUNT(*) as total_count,
                SUM(CASE WHEN status = 'PAID' THEN total_amount ELSE 0 END) as total_volume,
                SUM(CASE WHEN status = 'PAID' THEN 1 ELSE 0 END) as paid_count,
                SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) as pending_count,
                SUM(CASE WHEN status = 'EXPIRED' THEN 1 ELSE 0 END) as expired_count
            FROM yuripay_payments
            WHERE created_at >= ? AND created_at < ?
        `).get(
            // Same UTC day as date('now'), written as a range so the created_at index applies
            new Date().toISOString().slice(0, 10),
            new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10)
        );

        const allTimeRow = db.db.prepare(`
            SELECT 
                COUNT(*) as total_all,
                SUM(CASE WHEN status = 'PAID' THEN total_amount ELSE 0 END) as volume_all,
                SUM(CASE WHEN status = 'PAID' THEN 1 ELSE 0 END) as paid_all,
                SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) as pending_all,
                SUM(CASE WHEN status = 'EXPIRED' THEN 1 ELSE 0 END) as expired_all
            FROM yuripay_payments
        `).get();

        const totalToday = todayRow?.total_count || 0;
        const paidToday = todayRow?.paid_count || 0;
        const pendingToday = todayRow?.pending_count || 0;
        const expiredToday = todayRow?.expired_count || 0;

        const totalAll = allTimeRow?.total_all || 0;
        const paidAll = allTimeRow?.paid_all || 0;
        const pendingAll = allTimeRow?.pending_all || 0;
        const expiredAll = allTimeRow?.expired_all || 0;

        const successRate = totalToday > 0 ? Math.round((paidToday / totalToday) * 100) : (totalAll > 0 ? Math.round((paidAll / totalAll) * 100) : 100);

        return {
            todayVolume: todayRow?.total_volume || 0,
            todaySuccess: paidToday,
            todayPending: pendingToday,
            todayExpired: expiredToday,
            todayTotal: totalToday,
            allVolume: allTimeRow?.volume_all || 0,
            allSuccess: paidAll,
            allPending: pendingAll,
            allExpired: expiredAll,
            allTotal: totalAll,
            successRate
        };
    } catch (e) {
        console.error('[PaymentStore] getStats error:', e.message);
        return { 
            todayVolume: 0, todaySuccess: 0, todayPending: 0, todayExpired: 0, todayTotal: 0,
            allVolume: 0, allSuccess: 0, allPending: 0, allExpired: 0, allTotal: 0,
            successRate: 100 
        };
    }
}

/**
 * Sanitize payment object for public response (No secrets exposed)
 */
function sanitizePublic(payment, baseUrl = '') {
    if (!payment) return null;
    const expiresDate = payment.expiresAt instanceof Date ? payment.expiresAt : (payment.expires_at ? new Date(payment.expires_at) : null);
    const createdDate = payment.createdAt instanceof Date ? payment.createdAt : (payment.created_at ? new Date(payment.created_at) : null);
    const paidDate = payment.paidAt instanceof Date ? payment.paidAt : (payment.paid_at ? new Date(payment.paid_at) : null);

    const baseAmt = payment.baseAmount || payment.base_amount || (payment.totalAmount || payment.total_amount);
    const uniqueCode = payment.uniqueCode || payment.unique_code || 0;
    const totalAmt = payment.totalAmount || payment.total_amount;

    return {
        payment_id: payment.id,
        order_id: payment.orderId || payment.order_id || payment.id,
        amount: totalAmt,
        base_amount: baseAmt,
        unique_code: uniqueCode,
        admin_fee: 0,
        custom_name: payment.customName || payment.custom_name,
        payment_url: `${baseUrl}/payment/${payment.id}`,
        invoice_url: `${baseUrl}/payment/${payment.id}`,
        checkout_url: `${baseUrl}/payment/${payment.id}`,
        qr_image: payment.qrImage || payment.qr_image,
        qris_code: payment.qrisCode || payment.qris_code || null,
        status: payment.status,
        success_theme: payment.successTheme || payment.success_theme || process.env.DEFAULT_SUCCESS_THEME || 'anime',
        redirect_url: payment.redirectUrl || payment.redirect_url || null,
        transparency: {
            subtotal: baseAmt,
            qris_fee: 0,
            qris_rate: '0%',
            verification_code: uniqueCode,
            total_charge: totalAmt,
            pricing_type: 'TRANSPARENT_ZERO_SURCHARGE'
        },
        created_at: createdDate ? createdDate.toISOString() : null,
        created_timestamp: createdDate ? createdDate.getTime() : 0,
        expires_at: expiresDate ? expiresDate.toISOString() : null,
        expires_timestamp: expiresDate ? expiresDate.getTime() : 0,
        paid_at: paidDate ? paidDate.toISOString() : null,
        paid_timestamp: paidDate ? paidDate.getTime() : 0
    };
}

module.exports = {
    createPayment,
    getPayment,
    pollPendingPayments,
    startPaymentPoller,
    stopPaymentPoller,
    findByOrderId,
    checkPaymentStatus,
    getRecentPayments,
    getStats,
    sanitizePublic,
    getMinNominal,
    getReservedTotals,
    deliverWebhook,
    retryDueWebhooks,
    whenWebhooksIdle,
    WEBHOOK_RETRY_DELAYS_MS
};
