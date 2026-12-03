const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const ROOT_DIR = path.resolve(__dirname, '..');
const SETTINGS_PATH = path.join(ROOT_DIR, 'src/database/settings.json');
const AUDIT_PATH = path.join(ROOT_DIR, 'src/database/audit_logs.json');

function buildValidEnv(overrides = {}) {
    return {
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
        ...overrides,
    };
}

// Seed process.env before loading app modules
const VALID_ENV = buildValidEnv();
for (const [k, v] of Object.entries(VALID_ENV)) {
    process.env[k] = v;
}

const adminAuth = require('../src/gateway/adminAuth');
const apiKeyManager = require('../src/gateway/apiKeyManager');
const webhookEngine = require('../src/gateway/webhookEngine');
const paymentStore = require('../src/gateway/paymentStore');
const gopayClient = require('../src/gateway/gopayClient');
const { dashboardApp, paymentApp, getPaymentBaseUrl, getDashboardBaseUrl } = require('../server');
const { createWebServer } = require('../src/web/server');

let settingsBackup = null;
let auditBackup = null;
let dashboardServer;
let paymentServer;
let dashboardUrl;
let paymentUrl;

function requestJson(baseUrl, method, reqPath, { headers = {}, body = null } = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(reqPath, baseUrl);
        const payload = body !== null && typeof body !== 'string' ? JSON.stringify(body) : body;
        const reqHeaders = { ...headers };
        if (payload && !reqHeaders['Content-Type']) {
            reqHeaders['Content-Type'] = 'application/json';
        }
        if (payload) {
            reqHeaders['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = http.request(url, { method, headers: reqHeaders }, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(data); } catch {}
                resolve({ status: res.statusCode, headers: res.headers, text: data, json });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

describe('YURIPAY Security Regression Suite', () => {
    before(async () => {
        if (fs.existsSync(SETTINGS_PATH)) {
            settingsBackup = fs.readFileSync(SETTINGS_PATH, 'utf8');
        }
        if (fs.existsSync(AUDIT_PATH)) {
            auditBackup = fs.readFileSync(AUDIT_PATH, 'utf8');
        }

        await new Promise((resolve) => {
            dashboardServer = dashboardApp.listen(0, '127.0.0.1', () => {
                const { port } = dashboardServer.address();
                dashboardUrl = `http://127.0.0.1:${port}`;
                resolve();
            });
        });
        await new Promise((resolve) => {
            paymentServer = paymentApp.listen(0, '127.0.0.1', () => {
                const { port } = paymentServer.address();
                paymentUrl = `http://127.0.0.1:${port}`;
                resolve();
            });
        });
    });

    after(async () => {
        if (dashboardServer) await new Promise((r) => dashboardServer.close(r));
        if (paymentServer) await new Promise((r) => paymentServer.close(r));

        if (settingsBackup !== null) {
            fs.writeFileSync(SETTINGS_PATH, settingsBackup, 'utf8');
        } else if (fs.existsSync(SETTINGS_PATH)) {
            fs.unlinkSync(SETTINGS_PATH);
        }

        if (auditBackup !== null) {
            fs.writeFileSync(AUDIT_PATH, auditBackup, 'utf8');
        }
    });

    it('F-01 / R-1 / F-04: env-loader rejects template, historic, and weak secrets', () => {
        const runLoader = (envOverrides) => {
            return spawnSync(process.execPath, [path.join(ROOT_DIR, 'env-loader.js')], {
                cwd: ROOT_DIR,
                env: { PATH: process.env.PATH, ...buildValidEnv(envOverrides) },
                encoding: 'utf8',
            });
        };

        assert.equal(runLoader({}).status, 0, 'valid env should pass');
        assert.notEqual(runLoader({ ADMIN_PASSWORD: 'admin#yuripay2026' }).status, 0, 'historic default ADMIN_PASSWORD must fail');
        assert.notEqual(runLoader({ ADMIN_PASSWORD: 'adminstore123' }).status, 0, 'legacy ADMIN_PASSWORD must fail');
        assert.notEqual(runLoader({ ADMIN_PASSWORD: 'short' }).status, 0, 'short ADMIN_PASSWORD must fail');
        assert.notEqual(runLoader({ SESSION_SECRET: 'x' }).status, 0, '1-char SESSION_SECRET must fail');
        assert.notEqual(runLoader({ SESSION_SECRET: 'yuripay_session_secret_2026' }).status, 0, 'historic SESSION_SECRET must fail');
        assert.notEqual(runLoader({ API_SECRET_KEY: 'sk_live_change_me_or_generate_in_dashboard' }).status, 0, 'example API_SECRET_KEY must fail');
        assert.notEqual(runLoader({ API_KEY: 'sk_live_change_me_or_generate_in_dashboard' }).status, 0, 'example API_KEY must fail');
        assert.notEqual(runLoader({ API_KEY: 'yuripay_live_key_9981248712' }).status, 0, 'fallback API_KEY must fail');
    });

    it('F-01 migration: migrated PBKDF2 hash of old default password is rejected and replaced by env password', () => {
        const salt = crypto.randomBytes(16).toString('hex');
        const oldDefaultHash = crypto.pbkdf2Sync('admin#yuripay2026', salt, 100000, 64, 'sha512').toString('hex');
        fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
        fs.writeFileSync(SETTINGS_PATH, JSON.stringify({
            admin_email: VALID_ENV.ADMIN_EMAIL,
            admin_password_salt: salt,
            admin_password_hash: oldDefaultHash,
        }, null, 2));

        const badRes = adminAuth.verifyLogin(VALID_ENV.ADMIN_EMAIL, 'admin#yuripay2026');
        assert.equal(badRes.success, false, 'migrated old default password hash must be rejected');

        const goodRes = adminAuth.verifyLogin(VALID_ENV.ADMIN_EMAIL, VALID_ENV.ADMIN_PASSWORD);
        assert.equal(goodRes.success, true, 'configured env password must succeed and re-migrate hash');
    });

    it('F-04 / R-4: apiKeyManager and webhookEngine reject example/hardcoded keys and expose sendNotification', () => {
        assert.equal(apiKeyManager.isSecretKeyValid('sk_live_change_me_or_generate_in_dashboard'), false);
        assert.equal(apiKeyManager.isSecretKeyValid('yuripay_live_key_9981248712'), false);
        assert.equal(apiKeyManager.isPublicKeyValid('pk_live_change_me_or_generate_in_dashboard'), false);
        assert.equal(apiKeyManager.isSecretKeyValid(VALID_ENV.API_SECRET_KEY), true);
        assert.equal(typeof webhookEngine.sendNotification, 'function');

        const payload = webhookEngine.buildMidtransPayload({
            id: 'pay-1',
            orderId: 'ORD-1',
            totalAmount: 10000,
            createdAt: new Date(),
        });
        const expectedSig = crypto
            .createHash('sha512')
            .update(`ORD-120010000.00${apiKeyManager.getApiKeys().secretKey}`)
            .digest('hex');
        assert.equal(payload.signature_key, expectedSig);
    });

    it('F-02 / F-03: EJS templates escape inline script data and innerHTML sinks, and API rejects XSS URLs', async () => {
        const indexEjs = fs.readFileSync(path.join(ROOT_DIR, 'views/index.ejs'), 'utf8');
        assert.ok(indexEjs.includes('\\u003c'), 'INITIAL_PAYMENTS must escape < in script context');
        assert.ok(indexEjs.includes('function escapeHtml('), 'escapeHtml helper must exist');
        assert.ok(indexEjs.includes('escapeHtml(l.message)'), 'log message must be escaped before innerHTML');

        const res = await requestJson(dashboardUrl, 'POST', '/api/create-payment', {
            headers: { 'x-api-key': VALID_ENV.API_SECRET_KEY },
            body: {
                nominal: 5000,
                order_id: 'XSS-TEST-1',
                redirect_url: 'http://127.0.0.1:4011/landing</script><script>alert(1)</script>',
            },
        });
        assert.equal(res.status, 400);
        assert.equal(res.json.success, false);

        const resWebhook = await requestJson(dashboardUrl, 'POST', '/api/create-payment', {
            headers: { 'x-api-key': VALID_ENV.API_SECRET_KEY },
            body: {
                nominal: 5000,
                order_id: 'XSS-TEST-2',
                webhook_url: 'http://127.0.0.1:9/<img src=x onerror=alert(1)>',
            },
        });
        assert.equal(resWebhook.status, 400);
        assert.equal(resWebhook.json.success, false);
    });

    it('F-05: gopayClient.checkPayment never settles REFUND or PARTIAL_REFUND as PAID', async () => {
        const axios = require('axios');
        const sessionManager = require('../src/gateway/sessionManager');
        const origGetHeaders = sessionManager.getValidHeaders;
        const origAxiosGet = axios.get;

        sessionManager.getValidHeaders = async () => ({ Authorization: 'Bearer fake' });
        axios.get = async (_url, config) => {
            assert.equal(config.params.statuses, 'SETTLEMENT,CAPTURE');
            return {
                data: {
                    transactions: [
                        {
                            id: 'tx-refund-1',
                            gross_amount: 12345,
                            transaction_status: 'REFUND',
                            transaction_time: new Date().toISOString(),
                        },
                    ],
                },
            };
        };

        try {
            const res = await gopayClient.checkPayment(12345, new Date(Date.now() - 60000));
            assert.equal(res.paid, false);
        } finally {
            sessionManager.getValidHeaders = origGetHeaders;
            axios.get = origAxiosGet;
        }
    });

    it('F-06: getPaymentBaseUrl and getDashboardBaseUrl ignore Host and X-Forwarded-Host headers', () => {
        const fakeReq = {
            headers: { host: 'evil.attacker.test', 'x-forwarded-host': 'evil.attacker.test' },
            get(name) { return this.headers[name.toLowerCase()]; },
        };
        assert.equal(getPaymentBaseUrl(fakeReq), 'https://pay.example.test');
        assert.equal(getDashboardBaseUrl(fakeReq), 'https://admin.example.test');
    });

    it('F-08: existing admin session cookie is invalidated after credential rotation over HTTP', async () => {
        const loginRes = await requestJson(dashboardUrl, 'POST', '/login', {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `email=${encodeURIComponent(VALID_ENV.ADMIN_EMAIL)}&password=${encodeURIComponent(VALID_ENV.ADMIN_PASSWORD)}`,
        });
        assert.equal(loginRes.status, 302);
        const setCookie = loginRes.headers['set-cookie'];
        assert.ok(setCookie && setCookie.length > 0, 'login must set session cookie');
        const cookieHeader = setCookie[0].split(';')[0];

        const beforeRes = await requestJson(dashboardUrl, 'GET', '/api/keys', {
            headers: { Cookie: cookieHeader },
        });
        assert.equal(beforeRes.status, 200);

        const newPassword = 'NewStrongPassword!2026';
        const changeRes = await requestJson(dashboardUrl, 'POST', '/api/admin/change-credentials', {
            headers: { Cookie: cookieHeader },
            body: {
                current_password: VALID_ENV.ADMIN_PASSWORD,
                new_password: newPassword,
                confirm_password: newPassword,
            },
        });
        assert.equal(changeRes.status, 200);
        assert.equal(changeRes.json.success, true);

        const afterRes = await requestJson(dashboardUrl, 'GET', '/api/keys', {
            headers: { Cookie: cookieHeader },
        });
        assert.equal(afterRes.status, 401, 'old session cookie must be rejected after password change');

        // Restore original password for subsequent tests
        const restored = adminAuth.updateCredentials({
            currentPassword: newPassword,
            newPassword: VALID_ENV.ADMIN_PASSWORD,
            confirmPassword: VALID_ENV.ADMIN_PASSWORD,
        });
        assert.equal(restored.success, true);
    });

    it('F-07: rotating X-Forwarded-For does not bypass loginRateLimiter', async () => {
        let saw429 = false;
        for (let i = 0; i < 12; i++) {
            const res = await requestJson(dashboardUrl, 'POST', '/login', {
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'X-Forwarded-For': `203.0.113.${i + 1}`,
                },
                body: `email=${encodeURIComponent(VALID_ENV.ADMIN_EMAIL)}&password=wrongpassword123`,
            });
            if (res.status === 429) {
                saw429 = true;
                break;
            }
        }
        assert.equal(saw429, true, 'rate limiter must trigger 429 despite rotating X-Forwarded-For');
    });

    it('F-10 & F-11: order_id conflicts return 409, webhook_url is not leaked publicly, and concurrent creates deduplicate', async () => {
        const orderId = `CONC-${Date.now()}`;
        const results = await Promise.all(
            Array.from({ length: 8 }, () =>
                requestJson(dashboardUrl, 'POST', '/api/create-payment', {
                    headers: { 'x-api-key': VALID_ENV.API_SECRET_KEY },
                    body: {
                        nominal: 1500,
                        order_id: orderId,
                        custom_name: 'pemilik-asli',
                        webhook_url: 'https://merchant.example.test/hook',
                    },
                })
            )
        );

        for (const r of results) {
            assert.equal(r.status, 200);
            assert.equal(r.json.data.webhook_url, undefined, 'webhook_url must not be exposed in public payload');
        }
        const uniqueIds = new Set(results.map((r) => r.json.data.payment_id));
        assert.equal(uniqueIds.size, 1, '8 concurrent requests with same order_id must create exactly 1 payment');

        // Public invoice endpoint must not leak webhook_url
        const paymentId = [...uniqueIds][0];
        const invRes = await requestJson(paymentUrl, 'GET', `/api/invoice/${paymentId}`);
        assert.equal(invRes.status, 200);
        assert.equal(invRes.json.invoice.webhook_url, undefined);

        // Collision with different nominal must return 409
        const conflictRes = await requestJson(dashboardUrl, 'POST', '/api/create-payment', {
            headers: { 'x-api-key': VALID_ENV.API_SECRET_KEY },
            body: {
                nominal: 555000,
                order_id: orderId,
                custom_name: 'penyerang',
            },
        });
        assert.equal(conflictRes.status, 409);

        // Collision with different auth_scope (public_key vs secret_key) must return 409
        const scopeConflictRes = await requestJson(dashboardUrl, 'POST', '/api/create-payment', {
            headers: { 'x-api-key': VALID_ENV.API_PUBLIC_KEY },
            body: {
                nominal: 1500,
                order_id: orderId,
            },
        });
        assert.equal(scopeConflictRes.status, 409);
    });

    it('A-01 & R-2: gopayClient.checkHealth exists and legacy web server refuses insecure SESSION_SECRET', async () => {
        assert.equal(typeof gopayClient.checkHealth, 'function');
        const health = await gopayClient.checkHealth();
        assert.equal(typeof health, 'boolean');

        const origSecret = process.env.SESSION_SECRET;
        try {
            process.env.SESSION_SECRET = 'super_secret_gopay_merchant_key_892374';
            assert.throws(() => createWebServer(), /SESSION_SECRET/);
            delete process.env.SESSION_SECRET;
            assert.throws(() => createWebServer(), /SESSION_SECRET/);
        } finally {
            process.env.SESSION_SECRET = origSecret;
        }
    });
});
