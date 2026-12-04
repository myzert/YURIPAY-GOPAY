const axios = require('axios');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const db = require('../database/db');
const systemLogger = require('./systemLogger');
const apiKeyManager = require('./apiKeyManager');

// Initialize SQLite table for webhook delivery logs
function initWebhookTable() {
    try {
        db.db.exec(`
            CREATE TABLE IF NOT EXISTS webhook_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                payment_id TEXT NOT NULL,
                order_id TEXT NOT NULL,
                webhook_url TEXT NOT NULL,
                status_code INTEGER,
                response_body TEXT,
                payload TEXT,
                status TEXT, -- 'SUCCESS' | 'FAILED'
                attempts INTEGER DEFAULT 1,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
        `);
        db.db.exec('CREATE INDEX IF NOT EXISTS idx_webhook_logs_created_at ON webhook_logs(created_at);');
    } catch (err) {
        console.error('[WebhookEngine] Init table error:', err.message);
    }
}

initWebhookTable();

/**
 * Format date to standard Midtrans format: 'YYYY-MM-DD HH:mm:ss'
 */
function formatMidtransDate(dateObj) {
    const d = dateObj ? new Date(dateObj) : new Date();
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Resolve the server key used to sign webhook notifications
 */
function getSigningKey() {
    const { secretKey } = apiKeyManager.getApiKeys();
    const serverKey = [secretKey, process.env.API_SECRET_KEY, process.env.API_KEY]
        .find(k => k && typeof k === 'string' && k.trim().length >= 16 && k !== 'sk_live_change_me_or_generate_in_dashboard' && k !== 'yuripay_live_key_9981248712');
    if (!serverKey) {
        throw new Error('Webhook signing key (API_SECRET_KEY / API_KEY) is not configured');
    }
    return serverKey;
}

/**
 * HMAC-SHA512 over the exact raw JSON body that is sent.
 * Unlike the Midtrans-compatible signature_key, this covers every field
 * (including transaction_status) and has no field-concatenation ambiguity.
 */
function signRawBody(rawBody) {
    return crypto.createHmac('sha512', getSigningKey()).update(rawBody).digest('hex');
}

// ----------------------------------------------------
// SSRF GUARD: block webhook delivery to loopback / private / link-local hosts
// ----------------------------------------------------
function isPrivateAddress(address) {
    const ip = String(address || '').toLowerCase().replace(/^::ffff:/, '');
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return (
            a === 0 || a === 10 || a === 127 ||
            (a === 100 && b >= 64 && b <= 127) ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 198 && (b === 18 || b === 19)) ||
            a >= 224
        );
    }
    if (net.isIPv6(ip)) {
        return (
            ip === '::' || ip === '::1' ||
            ip.startsWith('fc') || ip.startsWith('fd') ||
            ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb') ||
            ip.startsWith('ff')
        );
    }
    return true;
}

async function assertPublicWebhookTarget(targetUrl) {
    if (process.env.ALLOW_PRIVATE_WEBHOOKS === 'true') return;
    const { hostname } = new URL(targetUrl);
    const host = hostname.replace(/^\[|\]$/g, '');
    const addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
    if (!addresses.length || addresses.some(a => isPrivateAddress(a.address))) {
        const err = new Error(`Webhook target ${hostname} resolves to a private/internal address`);
        err.code = 'WEBHOOK_TARGET_BLOCKED';
        throw err;
    }
}

/**
 * Build 100% Midtrans-Compatible HTTP Notification Payload
 */
function buildMidtransPayload(payment, transaction, statusCode = '200', transactionStatus = 'settlement') {
    const serverKey = getSigningKey();
    const merchantId = process.env.GOPAY_MERCHANT_ID || 'YURIPAY';
    const orderId = payment.orderId || payment.customName || payment.id;
    const grossAmount = Number(payment.totalAmount || payment.total_amount || 0).toFixed(2);

    // Midtrans Signature Key: SHA512(order_id + status_code + gross_amount + ServerKey)
    const signatureRaw = `${orderId}${statusCode}${grossAmount}${serverKey}`;
    const signatureKey = crypto.createHash('sha512').update(signatureRaw).digest('hex');

    const txTime = formatMidtransDate(payment.createdAt || payment.created_at);
    const settleTime = formatMidtransDate(payment.paidAt || payment.paid_at || new Date());

    return {
        transaction_time: txTime,
        transaction_status: transactionStatus, // 'settlement' | 'pending' | 'expire' | 'cancel'
        transaction_id: transaction?.transaction_id || payment.trxId || `TX-${Date.now()}`,
        status_message: 'midtrans payment notification',
        status_code: statusCode,
        signature_key: signatureKey,
        payment_type: 'qris',
        order_id: orderId,
        merchant_id: merchantId,
        gross_amount: grossAmount,
        currency: 'IDR',
        settlement_time: settleTime,
        issuer: (transaction?.payer_issuer || 'gopay').toLowerCase(),
        acquirer: 'gopay',
        fraud_status: 'accept',
        expiry_time: formatMidtransDate(payment.expiresAt || payment.expires_at)
    };
}

/**
 * Send Webhook Notification to Merchant's Webhook URL
 */
async function sendWebhook(payment, transaction, event = 'settlement', options = {}) {
    const targetUrl = payment.webhookUrl || payment.webhook_url;
    if (!targetUrl) {
        return { skipped: true, message: 'No webhook_url provided for this transaction' };
    }

    if (!options.allowPrivateTarget) {
        await assertPublicWebhookTarget(targetUrl);
    }

    const statusCode = event === 'settlement' ? '200' : (event === 'expire' ? '202' : '201');
    const transactionStatus = event === 'settlement' ? 'settlement' : (event === 'expire' ? 'expire' : 'pending');
    const payload = buildMidtransPayload(payment, transaction, statusCode, transactionStatus);
    const rawBody = JSON.stringify(payload);
    const bodySignature = signRawBody(rawBody);
    const orderId = payment.orderId || payment.customName || payment.id;

    console.log(`[WebhookEngine] Dispatching Midtrans notification for ${payment.id} to ${targetUrl}...`);

    let responseCode = null;
    let responseData = '';
    let success = false;
    let attempts = 0;
    const maxAttempts = 3;

    while (attempts < maxAttempts && !success) {
        attempts++;
        try {
            const res = await axios.post(targetUrl, rawBody, {
                headers: {
                    'Content-Type': 'application/json',
                    'User-Agent': 'YuriPay-Webhook-Engine/1.0 (Midtrans Compatible)',
                    // HMAC-SHA512(rawBody, serverKey): verify this header against the raw request body
                    'X-YuriPay-Signature': bodySignature
                },
                timeout: 7000,
                maxRedirects: 0,
                transformRequest: [data => data]
            });
            responseCode = res.status;
            responseData = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
            if (responseCode >= 200 && responseCode < 300) {
                success = true;
                console.log(`[WebhookEngine] Webhook delivered successfully to ${targetUrl} (HTTP ${responseCode})`);
            }
        } catch (err) {
            responseCode = err.response ? err.response.status : 500;
            responseData = err.response ? (typeof err.response.data === 'string' ? err.response.data : JSON.stringify(err.response.data)) : err.message;
            console.warn(`[WebhookEngine] Attempt ${attempts} failed (${responseCode}): ${err.message}`);
            if (attempts < maxAttempts) {
                await new Promise(r => setTimeout(r, 1500 * attempts));
            }
        }
    }

    // Save Delivery Log in SQLite
    try {
        const stmt = db.db.prepare(`
            INSERT INTO webhook_logs 
            (payment_id, order_id, webhook_url, status_code, response_body, payload, status, attempts)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        stmt.run(
            payment.id,
            orderId,
            targetUrl,
            responseCode,
            responseData.substring(0, 1000),
            JSON.stringify(payload),
            success ? 'SUCCESS' : 'FAILED',
            attempts
        );
    } catch (e) {
        console.error('[WebhookEngine] Save log error:', e.message);
    }

    try {
        systemLogger.logWebhook(
            success ? 'WEBHOOK_SUCCESS' : 'WEBHOOK_FAILED',
            `Webhook ${success ? 'berhasil' : 'gagal'} dikirim ke ${targetUrl} (HTTP ${responseCode})`,
            success ? 'SUCCESS' : 'ERROR',
            {
                paymentId: payment.id,
                orderId,
                targetUrl,
                statusCode: responseCode,
                attempts,
                success
            }
        );
    } catch (e) {}

    return {
        success,
        attempts,
        responseCode,
        payload
    };
}

/**
 * Retrieve recent webhook logs for dashboard
 */
function getWebhookLogs(limit = 15) {
    try {
        const rows = db.db.prepare(`
            SELECT * FROM webhook_logs 
            ORDER BY created_at DESC 
            LIMIT ?
        `).all(limit);
        return rows;
    } catch (e) {
        return [];
    }
}

module.exports = {
    buildMidtransPayload,
    signRawBody,
    isPrivateAddress,
    assertPublicWebhookTarget,
    sendWebhook,
    sendNotification: sendWebhook,
    getWebhookLogs
};
