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
const MATCH_CLOCK_SKEW_MS = 2 * 60 * 1000;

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
     * @param {number} amount - invoice total in rupiah
     * @param {Date|string} startTime - invoice creation time
     * @param {string|null} trxId - internal invoice trx id
     * @param {object} [options]
     * @param {(txId: string) => boolean} [options.isClaimed] - returns true when the GoPay
     *        transaction is already bound (persistently) to another invoice
     */
    async checkPayment(amount, startTime, trxId = null, options = {}) {
        const targetAmount = parseInt(amount, 10);
        if (isNaN(targetAmount) || targetAmount <= 0) {
            return { paid: false, message: 'Nominal tidak valid' };
        }

        if (!sessionManager) {
            return { paid: false, error: true, message: 'Sesi GoPay belum tersedia' };
        }

        const merchantId = this.merchantId;
        if (!merchantId) {
            return { paid: false, error: true, message: 'Merchant ID GoBiz belum diketahui (login ulang atau set GOPAY_MERCHANT_ID)' };
        }

        try {
            let headers = await sessionManager.getValidHeaders();
            if (!headers) {
                return { paid: false, error: true, message: 'Token GoPay tidak valid atau belum login' };
            }

            const now = new Date();
            let startTimeMs = startTime ? new Date(startTime).getTime() : (now.getTime() - 24 * 3600 * 1000);
            startTimeMs = Math.max(0, startTimeMs - MATCH_CLOCK_SKEW_MS);
            const startTimeISO = new Date(startTimeMs).toISOString();
            const endTimeISO = new Date(now.getTime() + 60 * 1000).toISOString();

            const fetchTx = async (activeHeaders) => {
                return await axios.get(GOJEK_TRANSACTIONS_URL, {
                    headers: activeHeaders,
                    params: {
                        from: 0,
                        page_size: 25,
                        statuses: 'SETTLEMENT,CAPTURE',
                        payment_types: 'QRIS,GOPAY,OFFLINE_CREDIT_CARD,OFFLINE_DEBIT_CARD,CREDIT_CARD',
                        start_time: startTimeISO,
                        end_time: endTimeISO,
                        merchant_ids: merchantId
                    },
                    timeout: 8000
                });
            };

            let response;
            try {
                response = await fetchTx(headers);
            } catch (err) {
                if (err.response && err.response.status === 401) {
                    console.log('[GoPayClient] Token 401, merefresh sesi GoPay...');
                    const refreshed = await sessionManager.refreshSession();
                    if (refreshed) {
                        const newHeaders = await sessionManager.getValidHeaders();
                        response = await fetchTx(newHeaders);
                    } else {
                        throw err;
                    }
                } else {
                    throw err;
                }
            }

            const rawTransactions = response.data?.transactions || response.data?.data?.transactions || response.data?.data || [];

            for (const tx of rawTransactions) {
                const txStatus = String(tx.transaction_status || tx.status || '').toUpperCase();
                if (txStatus && txStatus !== 'SETTLEMENT' && txStatus !== 'CAPTURE') {
                    continue;
                }

                const rawAmount = parseInt(tx.gross_amount || tx.real_gross_amount || tx.amount?.value || tx.amount || 0, 10);
                const txTimestamp = new Date(tx.transaction_time || tx.settlement_time || tx.created_at || 0).getTime();
                const txId = tx.id || tx.order_id || tx.wallstreet_transaction_id;
                if (!txId) continue;

                const isMatch = amountMatches(rawAmount, targetAmount);

                if (isMatch && txTimestamp >= startTimeMs) {
                    if (typeof options.isClaimed === 'function' && options.isClaimed(String(txId))) {
                        continue;
                    }
                    const existingClaim = claimedTransactions.get(txId);

                    if (!existingClaim || (trxId && existingClaim.trxId === trxId)) {
                        claimedTransactions.set(txId, { trxId: trxId || 'claim', claimedAt: Date.now() });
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
                }
            }

            return { paid: false, message: 'Menunggu pembayaran masuk' };
        } catch (err) {
            console.error('[GoPayClient] Mutation fetch error:', err.response?.data || err.message);
            return { paid: false, error: true, message: 'Gagal mengecek mutasi GoPay' };
        }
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
