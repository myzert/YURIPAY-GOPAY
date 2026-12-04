const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');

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
    QRIS_STATIC: '00020101021126610014COM.GO-JEK.WWW011893600914300000000002152000000000000000303UME51440014ID.CO.QRIS.WWW0215ID10200000000000303UME5204549953033605802ID5908TESTSHOP6007JAKARTA61051234062070703A016304ABCD',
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
const adminAuth = require('../src/gateway/adminAuth');
const gopayClient = require('../src/gateway/gopayClient');
const paymentStore = require('../src/gateway/paymentStore');
const sessionManager = require('../src/gateway/sessionManager');
const webhookEngine = require('../src/gateway/webhookEngine');
const { dashboardApp, paymentApp } = require('../server');

const uid = () => crypto.randomBytes(4).toString('hex').toUpperCase();
// Random amounts keep these tests independent from invoices left by other runs
const randomBase = () => 200000 + crypto.randomInt(0, 700000) * 1000;
// The HTTP API caps an invoice at Rp 100.000.000
const randomHttpAmount = () => 1000000 + crypto.randomInt(0, 90000) * 1000;

function request(baseUrl, method, reqPath, { headers = {}, body = null, form = null } = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(reqPath, baseUrl);
        const reqHeaders = { ...headers };
        let payload = null;
        if (body !== null) {
            payload = JSON.stringify(body);
            reqHeaders['Content-Type'] = 'application/json';
        } else if (form !== null) {
            payload = new URLSearchParams(form).toString();
            reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
        }
        if (payload) reqHeaders['Content-Length'] = Buffer.byteLength(payload);

        const req = http.request(url, { method, headers: reqHeaders }, (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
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

/**
 * Replace the GoBiz session + mutation API with an in-memory list and count the calls.
 */
function mockGoPay(initialTransactions = []) {
    const origHeaders = sessionManager.getValidHeaders;
    const origGet = axios.get;
    const state = { transactions: initialTransactions, calls: 0 };
    sessionManager.getValidHeaders = async () => ({ Authorization: 'Bearer fake' });
    axios.get = async () => {
        state.calls++;
        return { data: { transactions: state.transactions } };
    };
    state.restore = () => {
        sessionManager.getValidHeaders = origHeaders;
        axios.get = origGet;
    };
    return state;
}

const settledTx = (rupiah) => ({
    id: `tx-${uid()}`,
    transaction_status: 'SETTLEMENT',
    gross_amount: rupiah * 100,
    transaction_time: new Date().toISOString(),
});

function forceExpire(payment) {
    const past = new Date(Date.now() - 1000);
    payment.expiresAt = past;
    db.db.prepare('UPDATE yuripay_payments SET expires_at = ? WHERE id = ?').run(past.toISOString(), payment.id);
}

const rowOf = (id) => db.db.prepare('SELECT * FROM yuripay_payments WHERE id = ?').get(id);

describe('YURIPAY Core Integrity', () => {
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

    // ------------------------------------------------------------------
    // GoBiz session manager
    // ------------------------------------------------------------------
    describe('session manager', () => {
        const originalPaths = { ...sessionManager._paths };
        const originalPost = axios.post;
        let dir;

        const futureSession = (extra = {}) => ({
            phone_number: '+6281200000000',
            merchant_id: 'G000000TEST',
            access_token: 'access-token-current',
            refresh_token: 'refresh-token-current',
            unique_id: 'device-unique-id-1',
            expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
            ...extra,
        });
        const expiredSession = (extra = {}) => futureSession({
            expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
            ...extra,
        });
        const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
        const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

        before(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuripay-session-'));
        });

        after(() => {
            Object.assign(sessionManager._paths, originalPaths);
            axios.post = originalPost;
            sessionManager._resetState();
            fs.rmSync(dir, { recursive: true, force: true });
        });

        function useFreshPaths() {
            const sub = fs.mkdtempSync(path.join(dir, 'case-'));
            Object.assign(sessionManager._paths, {
                primary: path.join(sub, 'gateway-session.json'),
                root: path.join(sub, 'root-session.json'),
                cache: path.join(sub, 'cache.json'),
            });
            sessionManager._resetState();
            return sessionManager._paths;
        }

        it('S-01: is shipped as readable source', () => {
            const source = fs.readFileSync(path.join(ROOT_DIR, 'src/gateway/sessionManager.js'), 'utf8');
            assert.ok(source.split('\n').length > 100, 'sessionManager.js must not be a minified single-line bundle');
            assert.ok(!/_0x[0-9a-f]{4,}/.test(source), 'sessionManager.js must not contain obfuscated identifiers');
        });

        it('S-02: reads the session mounted at the project root (docker-compose path)', async () => {
            const paths = useFreshPaths();
            assert.equal(sessionManager.loadSession(), null);

            write(paths.root, futureSession({ access_token: 'root-access-token' }));
            assert.equal(sessionManager.loadSession().access_token, 'root-access-token');

            const headers = await sessionManager.getValidHeaders();
            assert.equal(headers.Authorization, 'Bearer root-access-token');
        });

        it('S-03: the most recently written copy wins and a corrupt copy is skipped', () => {
            const paths = useFreshPaths();
            write(paths.primary, futureSession({ access_token: 'gateway-copy' }));
            write(paths.root, futureSession({ access_token: 'root-copy' }));

            const older = new Date(Date.now() - 60 * 1000);
            fs.utimesSync(paths.root, older, older);
            assert.equal(sessionManager.loadSession().access_token, 'gateway-copy');

            fs.utimesSync(paths.primary, older, older);
            fs.utimesSync(paths.root, new Date(), new Date());
            assert.equal(sessionManager.loadSession().access_token, 'root-copy');

            fs.writeFileSync(paths.root, '{ not json');
            assert.equal(sessionManager.loadSession().access_token, 'gateway-copy');
        });

        it('S-04: concurrent refreshes share one request, keep unique_id, and update both copies', async () => {
            const paths = useFreshPaths();
            write(paths.primary, expiredSession());
            write(paths.root, expiredSession());

            const posts = [];
            axios.post = async (url, body, config) => {
                posts.push({ url, body, config });
                await new Promise((r) => setTimeout(r, 20));
                return { data: { access_token: 'access-token-new', refresh_token: 'refresh-token-new' } };
            };

            const results = await Promise.all(Array.from({ length: 5 }, () => sessionManager.getValidHeaders()));
            assert.equal(posts.length, 1, 'a refresh token must be redeemed once, not once per caller');
            for (const headers of results) {
                assert.equal(headers.Authorization, 'Bearer access-token-new');
            }

            const { url, body, config } = posts[0];
            assert.equal(url, 'https://api.gobiz.co.id/goid/token');
            assert.deepEqual(body, {
                client_id: 'go-biz-web-new',
                grant_type: 'refresh_token',
                data: { refresh_token: 'refresh-token-current', phone_number: '81200000000', country_code: '62' },
            });
            assert.equal(config.headers['x-uniqueid'], 'device-unique-id-1');

            for (const file of [paths.primary, paths.root]) {
                const saved = read(file);
                assert.equal(saved.access_token, 'access-token-new');
                assert.equal(saved.refresh_token, 'refresh-token-new');
                assert.equal(saved.unique_id, 'device-unique-id-1', 'unique_id must survive a refresh');
                assert.equal(saved.merchant_id, 'G000000TEST');
                assert.equal(sessionManager.isExpired(saved), false);
            }
        });

        it('S-05: a failed refresh is not hammered and the old token is still returned', async () => {
            const paths = useFreshPaths();
            write(paths.primary, expiredSession());

            let posts = 0;
            axios.post = async () => {
                posts++;
                const err = new Error('Request failed with status code 401');
                err.response = { status: 401, data: { errors: [{ message: 'unauthorized' }] } };
                throw err;
            };

            const first = await sessionManager.getValidHeaders();
            const second = await sessionManager.getValidHeaders();
            assert.equal(posts, 1, 'the same refresh token must not be retried immediately');
            assert.equal(first.Authorization, 'Bearer access-token-current');
            assert.equal(second.Authorization, 'Bearer access-token-current');
        });

        it('S-06: isExpired applies a 5 minute safety margin', () => {
            const at = (ms) => ({ access_token: 'x', expires_at: new Date(Date.now() + ms).toISOString() });
            assert.equal(sessionManager.isExpired(null), true);
            assert.equal(sessionManager.isExpired({ expires_at: at(3600000).expires_at }), true, 'no access_token');
            assert.equal(sessionManager.isExpired({ access_token: 'x' }), false, 'no expiry recorded');
            assert.equal(sessionManager.isExpired(at(-1000)), true);
            assert.equal(sessionManager.isExpired(at(4 * 60 * 1000)), true);
            assert.equal(sessionManager.isExpired(at(6 * 60 * 1000)), false);
        });
    });

    // ------------------------------------------------------------------
    // Amount reuse
    // ------------------------------------------------------------------
    it('C-01: the total of an expired invoice is not handed out again during the cooldown', async () => {
        const gopay = mockGoPay([]);
        const prevCooldown = process.env.AMOUNT_REUSE_COOLDOWN_MINUTES;
        try {
            delete process.env.AMOUNT_REUSE_COOLDOWN_MINUTES;
            const amount = randomBase();
            const a = await paymentStore.createPayment({ nominal: amount, authScope: 'secret_key:test', useUniqueCode: false });
            forceExpire(a);
            const expired = await paymentStore.checkPaymentStatus(a.id);
            assert.equal(expired.status, 'EXPIRED');

            // The QR of invoice A can still be paid; a new invoice with the same total
            // could not be told apart from that late payment.
            assert.ok(paymentStore.getReservedTotals().includes(amount));
            await assert.rejects(
                paymentStore.createPayment({ nominal: amount, authScope: 'secret_key:test', useUniqueCode: false }),
                (err) => err.code === 'AMOUNT_IN_USE' && err.statusCode === 409
            );

            // A late payment for A therefore settles nothing
            gopay.transactions = [settledTx(amount)];
            await paymentStore.pollPendingPayments();
            assert.equal(rowOf(a.id).status, 'EXPIRED');
            const claimed = db.db.prepare('SELECT COUNT(*) AS c FROM yuripay_payments WHERE gopay_tx_id = ?').get(gopay.transactions[0].id);
            assert.equal(claimed.c, 0);

            // With the cooldown disabled the amount is released right away
            process.env.AMOUNT_REUSE_COOLDOWN_MINUTES = '0';
            assert.ok(!paymentStore.getReservedTotals().includes(amount));
        } finally {
            if (prevCooldown === undefined) delete process.env.AMOUNT_REUSE_COOLDOWN_MINUTES;
            else process.env.AMOUNT_REUSE_COOLDOWN_MINUTES = prevCooldown;
            gopay.restore();
        }
    });

    it('C-02: an invoice that is past its deadline but not yet verified keeps its total reserved', async () => {
        const amount = randomBase();
        const a = await paymentStore.createPayment({ nominal: amount, authScope: 'secret_key:test', useUniqueCode: false });
        forceExpire(a);
        // Still PENDING in the database: its final mutation check has not happened yet
        assert.equal(rowOf(a.id).status, 'PENDING');
        await assert.rejects(
            paymentStore.createPayment({ nominal: amount, authScope: 'secret_key:test', useUniqueCode: false }),
            (err) => err.code === 'AMOUNT_IN_USE'
        );
    });

    // ------------------------------------------------------------------
    // Mutation polling
    // ------------------------------------------------------------------
    it('P-01: one poll cycle calls GoBiz once for all pending invoices', async () => {
        const originalSend = webhookEngine.sendWebhook;
        webhookEngine.sendWebhook = async () => ({ success: true });
        const gopay = mockGoPay([]);
        try {
            const invoices = [];
            for (let i = 0; i < 6; i++) {
                invoices.push(await paymentStore.createPayment({ nominal: randomBase(), authScope: 'secret_key:test' }));
            }
            const paid = invoices[3];
            gopay.transactions = [settledTx(paid.totalAmount)];
            gopay.calls = 0;

            await paymentStore.pollPendingPayments();

            assert.equal(gopay.calls, 1, 'the mutation list must be fetched once per cycle, not once per invoice');
            assert.equal(rowOf(paid.id).status, 'PAID');
            assert.equal(rowOf(paid.id).gopay_tx_id, gopay.transactions[0].id);
            for (const other of invoices.filter((p) => p.id !== paid.id)) {
                assert.equal(rowOf(other.id).status, 'PENDING');
            }
        } finally {
            gopay.restore();
            webhookEngine.sendWebhook = originalSend;
        }
    });

    it('P-02: public status polls share a recent mutation list and do not expose gateway errors', async () => {
        const gopay = mockGoPay([]);
        try {
            const a = await paymentStore.createPayment({ nominal: randomBase(), authScope: 'secret_key:test' });
            const b = await paymentStore.createPayment({ nominal: randomBase(), authScope: 'secret_key:test' });
            // A direct check (no cache window) always asks GoBiz
            gopay.calls = 0;
            await paymentStore.checkPaymentStatus(a.id);
            assert.equal(gopay.calls, 1);

            // Public polls right after it reuse that mutation list
            const statuses = [];
            for (const id of [a.id, b.id, a.id, b.id]) {
                const res = await request(paymentUrl, 'GET', `/api/payment-status/${id}`);
                statuses.push(res.json.status);
            }
            assert.deepEqual(statuses, ['PENDING', 'PENDING', 'PENDING', 'PENDING']);
            assert.equal(gopay.calls, 1, 'status polls within the cache window must reuse one mutation list');

            await paymentStore.checkPaymentStatus(b.id);
            assert.equal(gopay.calls, 2);
        } finally {
            gopay.restore();
        }

        // Without a GoBiz session the public answer must not describe the gateway's own state
        const origHeaders = sessionManager.getValidHeaders;
        sessionManager.getValidHeaders = async () => null;
        try {
            const c = await paymentStore.createPayment({ nominal: randomBase(), authScope: 'secret_key:test' });
            const res = await request(paymentUrl, 'GET', `/api/payment-status/${c.id}`);
            assert.equal(res.json.status, 'PENDING');
            assert.ok(!/token|gopay|gobiz|login/i.test(res.json.message), `unexpected public message: ${res.json.message}`);
        } finally {
            sessionManager.getValidHeaders = origHeaders;
        }
    });

    it('P-03: more than one page of mutations is followed and a failing page keeps the earlier ones', async () => {
        const origHeaders = sessionManager.getValidHeaders;
        const origGet = axios.get;
        sessionManager.getValidHeaders = async () => ({ Authorization: 'Bearer fake' });
        try {
            const target = settledTx(54321);
            const filler = (n) => Array.from({ length: n }, () => settledTx(999999));
            const pages = [filler(25), [...filler(10), target]];
            const offsets = [];
            axios.get = async (_url, config) => {
                offsets.push(config.params.from);
                return { data: { transactions: pages[offsets.length - 1] || [] } };
            };

            const res = await gopayClient.checkPayment(54321, new Date(Date.now() - 5000));
            assert.equal(res.paid, true, 'a payment on the second page must be found');
            assert.deepEqual(offsets, [0, 25]);

            // Second page fails: the first page is still used
            let calls = 0;
            const firstPageTarget = settledTx(65432);
            axios.get = async () => {
                calls++;
                if (calls === 1) return { data: { transactions: [...filler(24), firstPageTarget] } };
                throw new Error('socket hang up');
            };
            const res2 = await gopayClient.checkPayment(65432, new Date(Date.now() - 5000));
            assert.equal(res2.paid, true);
            assert.equal(calls, 2);
        } finally {
            sessionManager.getValidHeaders = origHeaders;
            axios.get = origGet;
        }
    });

    // ------------------------------------------------------------------
    // Webhook delivery
    // ------------------------------------------------------------------
    it('W-01: a settlement webhook that fails stays queued and is delivered by a later round', async () => {
        const originalSend = webhookEngine.sendWebhook;
        const sent = [];
        let succeed = false;
        webhookEngine.sendWebhook = async (payment, transaction, event) => {
            sent.push({ id: payment.id, event, txId: transaction && transaction.transaction_id });
            return { success: succeed };
        };
        const gopay = mockGoPay([]);
        try {
            const p = await paymentStore.createPayment({
                nominal: randomBase(),
                orderId: `WH-${uid()}`,
                webhookUrl: 'https://merchant.example.test/hook',
                authScope: 'secret_key:test',
            });
            const tx = settledTx(p.totalAmount);
            gopay.transactions = [tx];

            const res = await paymentStore.checkPaymentStatus(p.id);
            assert.equal(res.status, 'PAID');
            await paymentStore.whenWebhooksIdle();

            let row = rowOf(p.id);
            assert.equal(row.webhook_sent, 0, 'a failed delivery must not be recorded as sent');
            assert.equal(row.webhook_event, 'settlement');
            assert.equal(row.webhook_attempts, 1);
            assert.ok(new Date(row.webhook_next_at).getTime() > Date.now(), 'the next round must be scheduled');
            assert.deepEqual(sent, [{ id: p.id, event: 'settlement', txId: tx.id }]);

            // Not due yet: nothing happens
            assert.equal(paymentStore.retryDueWebhooks().length, 0);

            // Due, and the merchant is back
            db.db.prepare('UPDATE yuripay_payments SET webhook_next_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), p.id);
            succeed = true;
            await paymentStore.pollPendingPayments();
            await paymentStore.whenWebhooksIdle();

            row = rowOf(p.id);
            assert.equal(row.webhook_sent, 1);
            assert.equal(row.webhook_event, null);
            assert.equal(sent.length, 2);
            assert.equal(sent[1].txId, tx.id, 'the retried notification carries the stored transaction');

            // Delivered: later rounds leave it alone
            await Promise.all(paymentStore.retryDueWebhooks());
            assert.equal(sent.length, 2);
        } finally {
            gopay.restore();
            webhookEngine.sendWebhook = originalSend;
        }
    });

    it('W-02: an expire webhook is queued with the expiry, and delivery stops after the last retry', async () => {
        const originalSend = webhookEngine.sendWebhook;
        const events = [];
        webhookEngine.sendWebhook = async (payment, _transaction, event) => {
            events.push(event);
            return { success: false };
        };
        const gopay = mockGoPay([]);
        try {
            const p = await paymentStore.createPayment({
                nominal: randomBase(),
                orderId: `WHX-${uid()}`,
                webhookUrl: 'https://merchant.example.test/hook',
                authScope: 'secret_key:test',
            });
            forceExpire(p);
            const res = await paymentStore.checkPaymentStatus(p.id);
            assert.equal(res.status, 'EXPIRED');
            await paymentStore.whenWebhooksIdle();

            let row = rowOf(p.id);
            assert.equal(row.webhook_event, 'expire');
            assert.equal(row.webhook_attempts, 1);
            assert.deepEqual(events, ['expire']);

            // Last scheduled round fails as well: no further round is planned
            db.db.prepare('UPDATE yuripay_payments SET webhook_attempts = ?, webhook_next_at = ? WHERE id = ?')
                .run(paymentStore.WEBHOOK_RETRY_DELAYS_MS.length, new Date(Date.now() - 1000).toISOString(), p.id);
            await Promise.all(paymentStore.retryDueWebhooks());
            row = rowOf(p.id);
            assert.equal(row.webhook_sent, 0);
            assert.equal(row.webhook_next_at, null);
            assert.equal(paymentStore.retryDueWebhooks().length, 0);
        } finally {
            gopay.restore();
            webhookEngine.sendWebhook = originalSend;
        }
    });

    // ------------------------------------------------------------------
    // Admin session / login
    // ------------------------------------------------------------------
    it('A-01: an admin session from before a credential change cannot create payments', async () => {
        const login = await request(dashboardUrl, 'POST', '/login', {
            form: { email: VALID_ENV.ADMIN_EMAIL, password: VALID_ENV.ADMIN_PASSWORD },
        });
        assert.equal(login.status, 302);
        const cookie = login.headers['set-cookie'][0].split(';')[0];

        const whileValid = await request(dashboardUrl, 'POST', '/api/create-payment', {
            headers: { Cookie: cookie },
            body: { nominal: randomHttpAmount() },
        });
        assert.equal(whileValid.status, 200);
        assert.equal(whileValid.json.data.auth_type, 'session_admin');

        const newPassword = 'RotatedStrongPassword!2027';
        const rotated = adminAuth.updateCredentials({
            currentPassword: VALID_ENV.ADMIN_PASSWORD,
            newPassword,
            confirmPassword: newPassword,
        });
        assert.equal(rotated.success, true);
        try {
            // Straight to create-payment, without touching any route guarded by requireAdminAuth
            const stale = await request(dashboardUrl, 'POST', '/api/create-payment', {
                headers: { Cookie: cookie },
                body: { nominal: randomHttpAmount(), webhook_url: 'https://merchant.example.test/hook', use_unique_code: false },
            });
            assert.equal(stale.status, 401, 'a stale admin session must not be accepted as admin');
        } finally {
            const restored = adminAuth.updateCredentials({
                currentPassword: newPassword,
                newPassword: VALID_ENV.ADMIN_PASSWORD,
                confirmPassword: VALID_ENV.ADMIN_PASSWORD,
            });
            assert.equal(restored.success, true);
        }
    });

    it('A-02: a login attempt hashes once instead of once per known default password', () => {
        // Make sure a stored hash exists
        assert.equal(adminAuth.verifyLogin(VALID_ENV.ADMIN_EMAIL, VALID_ENV.ADMIN_PASSWORD).success, true);
        adminAuth.verifyLogin(VALID_ENV.ADMIN_EMAIL, 'warm-up-wrong-password');

        const original = crypto.pbkdf2Sync;
        let runs = 0;
        crypto.pbkdf2Sync = (...args) => {
            runs++;
            return original(...args);
        };
        try {
            const res = adminAuth.verifyLogin(VALID_ENV.ADMIN_EMAIL, 'another-wrong-password');
            assert.equal(res.success, false);
            assert.equal(runs, 1);
        } finally {
            crypto.pbkdf2Sync = original;
        }
    });

    it('A-03: a stored hash of a known default password is still rejected', () => {
        const settingsPath = path.join(ROOT_DIR, 'database/settings.json');
        const backup = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf8') : null;
        try {
            const settings = backup ? JSON.parse(backup) : {};
            const salt = crypto.randomBytes(16).toString('hex');
            settings.admin_email = VALID_ENV.ADMIN_EMAIL;
            settings.admin_password_salt = salt;
            settings.admin_password_hash = crypto.pbkdf2Sync('admin#yuripay2026', salt, 100000, 64, 'sha512').toString('hex');
            fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
            fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

            // Asked twice: the cached verdict must be the same as the computed one
            assert.equal(adminAuth.verifyLogin(VALID_ENV.ADMIN_EMAIL, 'admin#yuripay2026').success, false);
            assert.equal(adminAuth.verifyLogin(VALID_ENV.ADMIN_EMAIL, 'admin#yuripay2026').success, false);
            // The configured password replaces the insecure hash
            assert.equal(adminAuth.verifyLogin(VALID_ENV.ADMIN_EMAIL, VALID_ENV.ADMIN_PASSWORD).success, true);
            assert.equal(adminAuth.verifyLogin(VALID_ENV.ADMIN_EMAIL, 'admin#yuripay2026').success, false);
        } finally {
            if (backup !== null) fs.writeFileSync(settingsPath, backup);
            else fs.rmSync(settingsPath, { force: true });
        }
    });

    // ------------------------------------------------------------------
    // Smaller fixes
    // ------------------------------------------------------------------
    it('M-01: MIN_NOMINAL is honoured', async () => {
        const prev = process.env.MIN_NOMINAL;
        process.env.MIN_NOMINAL = '1000';
        try {
            const tooSmall = await request(paymentUrl, 'POST', '/api/create-payment', {
                headers: { 'x-api-key': VALID_ENV.API_SECRET_KEY },
                body: { nominal: 500 },
            });
            assert.equal(tooSmall.status, 400);
            await assert.rejects(paymentStore.createPayment({ nominal: 500, authScope: 'secret_key:test' }), /Minimal Rp 1000/);

            const ok = await request(paymentUrl, 'POST', '/api/create-payment', {
                headers: { 'x-api-key': VALID_ENV.API_SECRET_KEY },
                body: { nominal: randomHttpAmount() },
            });
            assert.equal(ok.status, 200);
        } finally {
            process.env.MIN_NOMINAL = prev;
        }
    });

    it('M-02: the checkout page keeps every query parameter of redirect_url', async () => {
        const origHeaders = sessionManager.getValidHeaders;
        sessionManager.getValidHeaders = async () => null;
        try {
            const created = await request(dashboardUrl, 'POST', '/api/create-payment', {
                headers: { 'x-api-key': VALID_ENV.API_SECRET_KEY },
                body: { nominal: randomHttpAmount(), redirect_url: 'https://shop.example.test/done?order=1&ref=abc' },
            });
            assert.equal(created.status, 200);

            const page = await request(paymentUrl, 'GET', `/payment/${created.json.data.payment_id}`);
            assert.equal(page.status, 200);
            const line = page.text.split('\n').find((l) => l.includes('const redirectUrl ='));
            assert.ok(line, 'checkout page must define redirectUrl');
            const literal = line.slice(line.indexOf('=') + 1).trim().replace(/;$/, '');
            assert.equal(JSON.parse(literal), 'https://shop.example.test/done?order=1&ref=abc');
        } finally {
            sessionManager.getValidHeaders = origHeaders;
        }
    });

    it('M-03: the contributors workflow never interpolates event data into a script', () => {
        const workflow = fs.readFileSync(path.join(ROOT_DIR, '.github/workflows/auto-contributors.yml'), 'utf8');
        assert.ok(workflow.includes('github.event.comment.author_association'), 'comment commands must be limited to trusted authors');

        // Inside a `run: |` / `script: |` block every ${{ ... }} is pasted into the
        // script text before it runs, so none may appear there.
        const lines = workflow.split(/\r?\n/);
        let blockIndent = -1;
        const offenders = [];
        for (const line of lines) {
            const indent = line.length - line.trimStart().length;
            if (blockIndent >= 0) {
                if (line.trim() === '' || indent > blockIndent) {
                    if (line.includes('${{')) offenders.push(line.trim());
                    continue;
                }
                blockIndent = -1;
            }
            if (/^\s*(run|script):\s*[|>]/.test(line)) blockIndent = indent;
        }
        assert.deepEqual(offenders, []);
    });

    it('D-01: the JSON compatibility engine keeps the payment guarantees of SQLite', () => {
        const child = spawnSync(process.execPath, [path.join(__dirname, 'helpers/fallback-scenario.js')], {
            cwd: ROOT_DIR,
            env: { ...process.env },
            encoding: 'utf8',
        });
        const line = (child.stdout || '').split('\n').find((l) => l.startsWith('RESULT:'));
        assert.ok(line, `fallback scenario produced no result: ${child.stderr}`);
        const out = JSON.parse(line.slice('RESULT:'.length));
        assert.equal(out.error, undefined, out.error);

        assert.equal(out.isFallback, true);
        assert.equal(out.firstStatus, 'EXPIRED');
        assert.equal(out.expiredTotalReserved, true);
        assert.equal(out.secondIsNewInvoice, true);
        assert.equal(out.secondStatus, 'PAID');
        assert.equal(out.paidOrderReturnedAgain, true, 'an order that is already PAID must not get a new invoice');
        assert.equal(out.findByOrderIdStatus, 'PAID');
        assert.equal(out.guardedUpdateChanges, 0);
        assert.equal(out.statusAfterGuardedUpdate, 'PAID');
        assert.equal(out.sameTxSecondInvoiceStatus, 'PENDING');
        assert.equal(out.duplicateActiveOrderRejected, true);
        assert.deepEqual(out.webhookAfterFailure, { sent: 0, event: 'settlement', attempts: 1, hasNextAt: true });
        assert.deepEqual(out.webhookAfterRetry, { sent: 1, event: null });
        assert.equal(db.isFallback, false, 'the test process itself runs on SQLite');
    });
});
