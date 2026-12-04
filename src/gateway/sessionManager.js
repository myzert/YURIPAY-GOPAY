'use strict';

/**
 * GoBiz session manager.
 *
 * Readable implementation of the session handling that used to ship as a
 * single minified/obfuscated file. The public API is unchanged:
 *   SESSION_FILE, loadSession, saveSession, isExpired, refreshSession, getValidHeaders
 *
 * Behaviour differences compared to the previous build (all intentional):
 *  - the session is also read from the project root, which is the path mounted
 *    by docker-compose.yml, and refreshed tokens are written to both locations;
 *  - when both copies exist, the most recently written file wins;
 *  - concurrent refreshes share one request (a rotated refresh token must not
 *    be redeemed twice);
 *  - every field of the stored session (e.g. unique_id) survives a refresh.
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const crypto = require('crypto');

const SESSION_FILENAME = '.GOPAY_SESI_JANGAN_DIHAPUS.json';
const SESSION_FILE = path.join(__dirname, SESSION_FILENAME);

// Overridable in tests so they never touch a real merchant session.
const paths = {
    primary: SESSION_FILE,
    root: path.join(__dirname, '../../', SESSION_FILENAME),
    cache: path.join(__dirname, '.gopay_cache.json')
};

const GOBIZ_TOKEN_URL = 'https://api.gobiz.co.id/goid/token';
const PORTAL_ORIGIN = 'https://portal.gofoodmerchant.co.id';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
const APP_VERSION = 'platform-v3.111.0-1708bc9a';

// A token is treated as expired this long before its real expiry.
const EXPIRY_BUFFER_MS = 5 * 60 * 1000;
// Lifetime assumed for a refreshed token (upper bound when GoBiz reports one).
const REFRESHED_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
// After a failed refresh the same refresh token is not retried for this long.
const REFRESH_FAILURE_BACKOFF_MS = 30 * 1000;
const MISSING_SESSION_WARN_INTERVAL_MS = 60 * 1000;

let refreshInFlight = null;
let lastRefreshFailure = { token: null, at: 0 };
let lastMissingSessionWarnAt = 0;

function readSessionFile(file) {
    try {
        if (!fs.existsSync(file)) return null;
        const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
        return data && typeof data === 'object' ? data : null;
    } catch (e) {
        console.error('[SessionManager] Gagal membaca file sesi:', e.message);
        return null;
    }
}

function modifiedAtMs(file) {
    try {
        const ms = fs.statSync(file).mtimeMs;
        return Number.isFinite(ms) ? ms : 0;
    } catch (e) {
        return 0;
    }
}

function sessionFromCookie(cookie) {
    if (!cookie || typeof cookie !== 'string') return null;
    const access = /access_token=([^;]+)/.exec(cookie);
    if (!access) return null;
    const refresh = /refresh_token=([^;]+)/.exec(cookie);
    return {
        access_token: access[1],
        refresh_token: refresh ? refresh[1] : null,
        cookie,
        updated_at: new Date().toISOString(),
        expires_at: null
    };
}

/**
 * Load the stored GoBiz session.
 * Sources, in order: session file (gateway folder / project root, newest wins),
 * legacy .gopay_cache.json (gopay_cookie), GOPAY_COOKIE environment variable.
 */
function loadSession() {
    const primary = readSessionFile(paths.primary);
    const root = readSessionFile(paths.root);
    if (primary || root) {
        if (!primary) return root;
        if (!root) return primary;
        return modifiedAtMs(paths.root) > modifiedAtMs(paths.primary) ? root : primary;
    }

    const cache = readSessionFile(paths.cache);
    const fromCache = cache ? sessionFromCookie(cache.gopay_cookie) : null;
    if (fromCache) return fromCache;

    return sessionFromCookie(process.env.GOPAY_COOKIE);
}

function writeSessionFile(file, json) {
    try {
        fs.writeFileSync(file, json, { encoding: 'utf-8', mode: 0o600 });
        try { fs.chmodSync(file, 0o600); } catch (e) {}
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * Persist the session to both known locations (the same two that login.js
 * writes). Returns true when at least one copy was written.
 */
function saveSession(data) {
    if (!data || typeof data !== 'object') return false;
    const payload = {
        phone_number: null,
        merchant_id: null,
        outlet_name: null,
        ...data,
        cookie: data.cookie || null,
        updated_at: new Date().toISOString(),
        expires_at: data.expires_at || null
    };
    const json = JSON.stringify(payload, null, 2);

    const wrotePrimary = writeSessionFile(paths.primary, json);
    const wroteRoot = writeSessionFile(paths.root, json);
    if (!wrotePrimary && !wroteRoot) {
        console.error('[SessionManager] Gagal menyimpan sesi ke disk.');
        return false;
    }
    console.log(`[SessionManager] Sesi berhasil diperbarui dan disimpan ke ${wrotePrimary ? paths.primary : paths.root}`);
    return true;
}

function isExpired(session) {
    if (!session || !session.access_token) return true;
    if (!session.expires_at) return false;
    const expiresAt = new Date(session.expires_at).getTime();
    return Date.now() >= expiresAt - EXPIRY_BUFFER_MS;
}

function normalizePhone(phone) {
    let digits = String(phone || '').replace(/[^0-9]/g, '');
    if (digits.startsWith('62')) {
        digits = digits.substring(2);
    } else if (digits.startsWith('0')) {
        digits = digits.substring(1);
    }
    return digits;
}

function buildCookie(accessToken, refreshToken) {
    return `access_token=${accessToken}; refresh_token=${refreshToken}; auth_method=goid`;
}

async function performRefresh() {
    const session = loadSession();
    if (!session || !session.refresh_token) {
        console.log('[SessionManager] Refresh token tidak ditemukan. Diperlukan login ulang via CLI (node login.js).');
        return null;
    }

    if (
        lastRefreshFailure.token === session.refresh_token &&
        Date.now() - lastRefreshFailure.at < REFRESH_FAILURE_BACKOFF_MS
    ) {
        return null;
    }

    const uniqueId = session.unique_id || crypto.randomUUID();
    console.log('[SessionManager] Mengirimkan request auto-refresh token ke GoBiz...');

    try {
        const response = await axios.post(GOBIZ_TOKEN_URL, {
            client_id: 'go-biz-web-new',
            grant_type: 'refresh_token',
            data: {
                refresh_token: session.refresh_token,
                phone_number: normalizePhone(session.phone_number),
                country_code: '62'
            }
        }, {
            headers: {
                'accept': 'application/json, text/plain, */*',
                'accept-language': 'id',
                'authentication-type': 'go-id',
                'content-type': 'application/json',
                'gojek-country-code': 'ID',
                'gojek-timezone': 'Asia/Jakarta',
                'origin': PORTAL_ORIGIN,
                'referer': `${PORTAL_ORIGIN}/`,
                'user-agent': USER_AGENT,
                'x-appid': 'go-biz-web-dashboard',
                'x-appversion': APP_VERSION,
                'x-deviceos': 'Web',
                'x-phonemake': 'Windows 10 64-bit',
                'x-phonemodel': 'Chrome 150.0.0.0 on Windows 10 64-bit',
                'x-platform': 'Web',
                'x-uniqueid': uniqueId,
                'x-user-locale': 'en-GB',
                'x-user-type': 'merchant'
            },
            timeout: 10000
        });

        const body = (response && response.data) || {};
        const nested = body.data || {};
        const accessToken = body.access_token || nested.access_token;
        if (!accessToken) {
            console.error('[SessionManager] Respon refresh token tidak berisi access_token valid.');
            lastRefreshFailure = { token: session.refresh_token, at: Date.now() };
            return null;
        }
        const refreshToken = body.refresh_token || nested.refresh_token || session.refresh_token;

        const reportedTtlMs = Number(body.expires_in || nested.expires_in) * 1000;
        const ttlMs = Number.isFinite(reportedTtlMs) && reportedTtlMs > 0
            ? Math.min(reportedTtlMs, REFRESHED_TOKEN_TTL_MS)
            : REFRESHED_TOKEN_TTL_MS;

        const refreshed = {
            ...session,
            access_token: accessToken,
            refresh_token: refreshToken,
            unique_id: uniqueId,
            expires_at: new Date(Date.now() + ttlMs).toISOString(),
            cookie: buildCookie(accessToken, refreshToken),
            updated_at: new Date().toISOString()
        };

        saveSession(refreshed);
        lastRefreshFailure = { token: null, at: 0 };
        console.log(`[SessionManager] Auto-refresh token BERHASIL! Token baru telah ditulis ke ${SESSION_FILENAME}`);
        return refreshed;
    } catch (err) {
        const detail = err && err.response && err.response.data !== undefined
            ? JSON.stringify(err.response.data)
            : (err && err.message);
        console.error(`[SessionManager] Auto-refresh token GAGAL: ${detail}`);
        lastRefreshFailure = { token: session.refresh_token, at: Date.now() };
        return null;
    }
}

/**
 * Exchange the stored refresh token for a new access token.
 * Callers that arrive while a refresh is running share its result.
 * Resolves to the refreshed session, or null when it could not be refreshed.
 */
function refreshSession() {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = performRefresh().finally(() => { refreshInFlight = null; });
    return refreshInFlight;
}

/**
 * Request headers for the GoBiz merchant API, refreshing the token first when
 * it is (about to be) expired. Resolves to null when no session is available.
 */
async function getValidHeaders() {
    let session = loadSession();
    if (!session || !session.access_token) {
        const now = Date.now();
        if (now - lastMissingSessionWarnAt >= MISSING_SESSION_WARN_INTERVAL_MS) {
            lastMissingSessionWarnAt = now;
            console.warn('[SessionManager] PERINGATAN: Sesi GoPay belum tersedia. Silakan jalankan `node login.js` di terminal.');
        }
        return null;
    }

    if (isExpired(session)) {
        console.log('[SessionManager] Token terdeteksi kadaluwarsa, mencoba refresh otomatis...');
        const refreshed = await refreshSession();
        if (refreshed) session = refreshed;
    }

    return {
        'Authorization': `Bearer ${session.access_token}`,
        'Cookie': session.cookie || buildCookie(session.access_token, session.refresh_token),
        'authentication-type': 'go-id',
        'Accept': 'application/json, text/plain, */*',
        'Origin': PORTAL_ORIGIN,
        'Referer': `${PORTAL_ORIGIN}/`,
        'User-Agent': USER_AGENT
    };
}

module.exports = {
    SESSION_FILE,
    loadSession,
    saveSession,
    isExpired,
    refreshSession,
    getValidHeaders,
    // Test hooks
    _paths: paths,
    _resetState() {
        refreshInFlight = null;
        lastRefreshFailure = { token: null, at: 0 };
        lastMissingSessionWarnAt = 0;
    }
};
