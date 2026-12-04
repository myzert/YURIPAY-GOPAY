const axios = require('axios');
const path = require('path');
const fs = require('fs');
const { generateDynamicQRIS } = require('./qrisHelper');

let sessionManager = null;
try {
    sessionManager = require('./sessionManager');
} catch (e) {
    console.warn('[GoPayClient] sessionManager not loaded:', e.message);
}

const GOJEK_TRANSACTIONS_URL = 'https://api.gojekapi.com/merchant-analytics/v2/merchants/transactions';
const claimedTransactions = new Map();

// Tolerated clock skew between this server and GoPay when matching transactions
// that happened right before the invoice was created.
const MATCH_CLOCK_SKEW_MS = 30 * 1000;

// Mutation list paging (the page size is the one the merchant API is known to accept).
const MUTATION_PAGE_SIZE = 25;
const MUTATION_MAX_PAGES = 8;

// In-memory claims only bridge the moment between a match and its database
// write (the persistent guard is the UNIQUE gopay_tx_id column), so old entries
// are dropped instead of growing forever.
const CLAIM_TTL_MS = 24 * 3600 * 1000;
const CLAIM_PRUNE_THRESHOLD = 2000;

function rememberClaim(txId, trxId) {
    if (claimedTransactions.size >= CLAIM_PRUNE_THRESHOLD) {
        const cutoff = Date.now() - CLAIM_TTL_MS;
        for (const [id, claim] of claimedTransactions) {
            if (claim.claimedAt < cutoff) claimedTransactions.delete(id);
        }
    }
    claimedTransactions.set(txId, { trxId: trxId || 'claim', claimedAt: Date.now() });
}

/**
 * Unit used by the GoBiz merchant-analytics API for transaction amounts.
 *  - 'cents'  : 1.099 rupiah is reported as 109900 (default)
 *  - 'rupiah' : 1.099 rupiah is reported as 1099
 * Exactly one unit is accepted, so an invoice can never be settled by a
 * payment 100x smaller, nor steal a payment 100x larger meant for another invoice.
 */
function getAmountUnit() {
    return String(process.env.GOPAY_AMOUNT_UNIT || 'cents').toLowerCase() === 'rupiah' ? 'rupiah' : 'cents';
}

function amountMatches(rawAmount, targetRupiah) {
    if (!Number.isFinite(rawAmount) || rawAmount <= 0) return false;
    return getAmountUnit() === 'rupiah'
        ? rawAmount === targetRupiah
        : rawAmount === targetRupiah * 100;
}

class GoPayClient {
    constructor() {
        this.staticQris = process.env.QRIS_STATIC || '';
    }

    /**
     * Merchant ID: explicit env override, otherwise the merchant bound to the
     * logged-in GoBiz session. Never fall back to a hardcoded third-party ID.
     */
    get merchantId() {
        if (process.env.GOPAY_MERCHANT_ID) return process.env.GOPAY_MERCHANT_ID;
        const session = this.getSessionInfo();
        return session?.merchant_id || null;
    }

    getSessionInfo() {
        if (!sessionManager) return null;
        try {
            return sessionManager.loadSession();
        } catch (e) {
            return null;
        }
    }

    async checkHealth() {
        if (!sessionManager) return false;
        try {
            const headers = await sessionManager.getValidHeaders();
            return Boolean(headers);
        } catch (e) {
            return false;
        }
    }

    async createDynamicQRIS(amount) {
        const trxId = 'TRX-' + Math.random().toString(36).substring(2, 9).toUpperCase();
        const staticTemplate = this.staticQris;

        if (!staticTemplate) {
            throw new Error('QRIS_STATIC belum dikonfigurasi di file .env');
        }

        const dynamicCode = generateDynamicQRIS(staticTemplate, amount);
        if (!dynamicCode) {
            throw new Error('Gagal menghasilkan string QRIS Dinamis dari QRIS Statis.');
        }

        return {
            trx_id: trxId,
            qris_code: dynamicCode,
            amount: parseInt(amount, 10)
        };
    }

    /**
     * Fetch the settled GoBiz mutations since `sinceMs` in one round trip
     * (plus pagination). The result can be matched against any number of
     * invoices, so callers that check many invoices should fetch once and reuse it.
     *
     * @param {number} sinceMs - epoch ms of the earliest transaction of interest
     * @returns {Promise<{ok: boolean, transactions: object[], sinceMs: number, fetchedAt: number, message?: string}>}
     *          `fetchedAt` is the time the request was started: the list is at least that fresh.
     */
    async fetchSettledTransactions(sinceMs) {
        const fetchedAt = Date.now();
        const windowStartMs = Math.max(0, Number(sinceMs) || 0);
        const failure = (message) => ({ ok: false, transactions: [], sinceMs: windowStartMs, fetchedAt, message });

        if (!sessionManager) {
            return failure('Sesi GoPay belum tersedia');
        }

        const merchantId = this.merchantId;
        if (!merchantId) {
            return failure('Merchant ID GoBiz belum diketahui (login ulang atau set GOPAY_MERCHANT_ID)');
        }

        try {
            let headers = await sessionManager.getValidHeaders();
            if (!headers) {
                return failure('Token GoPay tidak valid atau belum login');
            }

            const startTimeISO = new Date(windowStartMs).toISOString();
            const endTimeISO = new Date(fetchedAt + 60 * 1000).toISOString();

            const fetchPage = (activeHeaders, from) => axios.get(GOJEK_TRANSACTIONS_URL, {
                headers: activeHeaders,
                params: {
                    from,
                    page_size: MUTATION_PAGE_SIZE,
                    statuses: 'SETTLEMENT,CAPTURE',
                    payment_types: 'QRIS,GOPAY,OFFLINE_CREDIT_CARD,OFFLINE_DEBIT_CARD,CREDIT_CARD',
                    start_time: startTimeISO,
                    end_time: endTimeISO,
                    merchant_ids: merchantId
                },
                timeout: 8000
            });
            const extract = (response) => {
                const data = response && response.data;
                const list = data?.transactions || data?.data?.transactions || data?.data || [];
                return Array.isArray(list) ? list : [];
            };

            let response;
            try {
                response = await fetchPage(headers, 0);
            } catch (err) {
                if (err.response && err.response.status === 401) {
                    console.log('[GoPayClient] Token 401, merefresh sesi GoPay...');
                    const refreshed = await sessionManager.refreshSession();
                    if (!refreshed) throw err;
                    headers = await sessionManager.getValidHeaders();
                    response = await fetchPage(headers, 0);
                } else {
                    throw err;
                }
            }

            const transactions = [];
            const seen = new Set();
            const addPage = (page) => {
                let added = 0;
                for (const tx of page) {
                    const id = tx && (tx.id || tx.order_id || tx.wallstreet_transaction_id);
                    const key = id ? String(id) : null;
                    if (key && seen.has(key)) continue;
                    if (key) seen.add(key);
                    transactions.push(tx);
                    added++;
                }
                return added;
            };

            let page = extract(response);
            addPage(page);

            // Follow further pages so a burst of more than one page of payments
            // cannot hide an older one. A failing page keeps what was already read.
            let from = page.length;
            for (let i = 1; i < MUTATION_MAX_PAGES && page.length >= MUTATION_PAGE_SIZE; i++) {
                try {
                    page = extract(await fetchPage(headers, from));
                } catch (pageErr) {
                    console.warn('[GoPayClient] Gagal mengambil halaman mutasi berikutnya:', pageErr.message);
                    break;
                }
                if (addPage(page) === 0) break;
                from += page.length;
            }

            return { ok: true, transactions, sinceMs: windowStartMs, fetchedAt };
        } catch (err) {
            console.error('[GoPayClient] Mutation fetch error:', err.response?.data || err.message);
            return failure('Gagal mengecek mutasi GoPay');
        }
    }

    /**
     * Find the settled transaction that pays an invoice, and claim it.
     *
     * @param {object[]} transactions - list from fetchSettledTransactions
     * @param {number} targetAmount - invoice total in rupiah
     * @param {number} startTimeMs - earliest accepted transaction time (epoch ms)
     * @param {string|null} trxId - internal invoice trx id
     * @param {object} [options]
     * @param {(txId: string) => boolean} [options.isClaimed] - true when the GoPay
     *        transaction is already bound (persistently) to another invoice
     * @returns {{paid: true, transaction: object}|null}
     */
    matchSettledTransaction(transactions, targetAmount, startTimeMs, trxId = null, options = {}) {
        for (const tx of transactions || []) {
            if (!tx) continue;
            const txStatus = String(tx.transaction_status || tx.status || '').trim().toUpperCase();
            if (txStatus !== 'SETTLEMENT' && txStatus !== 'CAPTURE') {
                continue;
            }

            const rawAmount = parseInt(tx.gross_amount || tx.real_gross_amount || tx.amount?.value || tx.amount || 0, 10);
            const txTimestamp = new Date(tx.transaction_time || tx.settlement_time || tx.created_at || 0).getTime();
            const txId = tx.id || tx.order_id || tx.wallstreet_transaction_id;
            if (!txId) continue;

            if (!amountMatches(rawAmount, targetAmount) || !(txTimestamp >= startTimeMs)) {
                continue;
            }
            if (typeof options.isClaimed === 'function' && options.isClaimed(String(txId))) {
                continue;
            }

            const existingClaim = claimedTransactions.get(txId);
            if (existingClaim && !(trxId && existingClaim.trxId === trxId)) {
                continue;
            }

            rememberClaim(txId, trxId);
            console.log(`[GoPayClient] MATCH LUNAS! Target: Rp ${targetAmount} | TxID: ${txId}`);

            return {
                paid: true,
                transaction: {
                    transaction_id: txId,
                    order_id: tx.order_id,
                    amount: targetAmount,
                    payer_issuer: tx.qris_provider_aspi_issuer || 'GoPay / Bank',
                    payment_type: tx.payment_type || 'QRIS',
                    transaction_time: tx.transaction_time || tx.settlement_time || new Date().toISOString()
                }
            };
        }
        return null;
    }

    /**
     * @param {number} amount - invoice total in rupiah
     * @param {Date|string} startTime - invoice creation time
     * @param {string|null} trxId - internal invoice trx id
     * @param {object} [options]
     * @param {(txId: string) => boolean} [options.isClaimed] - returns true when the GoPay
     *        transaction is already bound (persistently) to another invoice
     * @param {object} [options.snapshot] - result of fetchSettledTransactions to match
     *        against instead of calling GoBiz again
     */
    async checkPayment(amount, startTime, trxId = null, options = {}) {
        const targetAmount = parseInt(amount, 10);
        if (isNaN(targetAmount) || targetAmount <= 0) {
            return { paid: false, message: 'Nominal tidak valid' };
        }

        let startTimeMs = startTime ? new Date(startTime).getTime() : (Date.now() - 24 * 3600 * 1000);
        startTimeMs = Math.max(0, startTimeMs - MATCH_CLOCK_SKEW_MS);

        const snapshot = options.snapshot || await this.fetchSettledTransactions(startTimeMs);
        if (!snapshot.ok) {
            return { paid: false, error: true, message: snapshot.message || 'Gagal mengecek mutasi GoPay' };
        }

        const match = this.matchSettledTransaction(snapshot.transactions, targetAmount, startTimeMs, trxId, options);
        return match || { paid: false, message: 'Menunggu pembayaran masuk' };
    }

    async getRecentTransactions(limit = 5) {
        if (!sessionManager) return [];
        try {
            const headers = await sessionManager.getValidHeaders();
            if (!headers || !this.merchantId) return [];

            const now = new Date();
            const oneDayAgo = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();

            const res = await axios.get(GOJEK_TRANSACTIONS_URL, {
                headers,
                params: {
                    from: 0,
                    page_size: limit,
                    statuses: 'SETTLEMENT,CAPTURE',
                    start_time: oneDayAgo,
                    end_time: now.toISOString(),
                    merchant_ids: this.merchantId
                },
                timeout: 6000
            });

            return res.data?.transactions || [];
        } catch (e) {
            return [];
        }
    }
}

/**
 * Convert a raw GoBiz amount to rupiah according to GOPAY_AMOUNT_UNIT
 */
GoPayClient.prototype.toRupiah = function toRupiah(rawAmount) {
    const n = parseInt(rawAmount, 10) || 0;
    return getAmountUnit() === 'rupiah' ? n : Math.round(n / 100);
};

module.exports = new GoPayClient();
module.exports.amountMatches = amountMatches;
module.exports.getAmountUnit = getAmountUnit;
module.exports.MATCH_CLOCK_SKEW_MS = MATCH_CLOCK_SKEW_MS;
