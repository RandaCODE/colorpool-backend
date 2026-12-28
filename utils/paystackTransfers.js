// Paying money out of the Paystack balance into a Nigerian bank account
// (Paystack Transfers). utils/payouts.js decides when; this file only talks to
// Paystack, with the secret key, and turns its answers into a few plain cases.
//
//   POST /transferrecipient            the bank account. Paystack hands back a
//                                      recipient code for it.
//   POST /transfer                     the money, from the balance, under our
//                                      own reference. Paystack refuses a
//                                      reference it has already seen, so
//                                      sending the same one again can never
//                                      pay twice.
//   POST /transfer/finalize_transfer   the OTP, if the business has OTP on
//   GET  /transfer/verify/:reference   what became of a transfer
//   GET  /balance                      what is in the balance (owner withdrawals)
//
// Kept in its own module so the tests can put a stand-in in its place
// (tests/paystack-transfers-stub.preload.cjs) and never call Paystack.
const axios = require('axios');

const paystack = axios.create({ baseURL: 'https://api.paystack.co', timeout: 30000 });

// A test server never calls Paystack, even with a key in its settings.
function secretKey() {
    if (process.env.NODE_ENV === 'test') return null;
    return process.env.PAYSTACK_SECRET_KEY || null;
}

function isConfigured() { return !!secretKey(); }

function notConfiguredMessage() {
    return process.env.NODE_ENV === 'test' ? 'Paystack is off on test servers' : 'PAYSTACK_SECRET_KEY is not set on the server';
}

const auth = key => ({ headers: { Authorization: `Bearer ${key}` } });
const short = (s, n = 200) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

// Paystack's status for a transfer that exists and is on its way, or done.
const MOVING = new Set(['pending', 'queued', 'received', 'processing', 'success']);
// ... and for one that will never arrive.
const DEAD = new Set(['failed', 'reversed', 'abandoned', 'rejected', 'blocked']);

// What an answer to POST /transfer (or /transfer/finalize_transfer) means.
//   accepted  Paystack has the transfer (status: pending, queued, success...)
//   otp       Paystack has it, and wants the OTP it sent to the business phone
//   failed    Paystack has it, and it failed
//   refused   Paystack turned the request down: no transfer was made
//   unknown   no clear answer: the transfer may or may not exist
// "Already seen this reference" is unknown, never refused: a transfer with that
// reference exists.
function classifyTransferAnswer({ httpStatus, body, networkError }) {
    if (networkError || !httpStatus) return { result: 'unknown', message: short(networkError) || 'Paystack did not answer' };
    const msg = short(body && body.message);
    if (httpStatus >= 500) return { result: 'unknown', message: `Paystack HTTP ${httpStatus}${msg ? ': ' + msg : ''}` };
    if (httpStatus >= 400) {
        if (/duplicate|already|exist/i.test(msg)) return { result: 'unknown', message: msg };
        return { result: 'refused', message: msg || `Paystack HTTP ${httpStatus}` };
    }
    const d = body && body.data;
    if (!body || body.status !== true || !d || typeof d !== 'object') {
        return { result: 'unknown', message: msg || 'Paystack answered without the transfer' };
    }
    const status = String(d.status || '').toLowerCase();
    const out = { status, transferCode: typeof d.transfer_code === 'string' ? d.transfer_code : undefined, message: msg };
    if (status === 'otp') return { result: 'otp', ...out };
    if (MOVING.has(status)) return { result: 'accepted', ...out };
    if (DEAD.has(status)) return { result: 'failed', ...out };
    return { result: 'unknown', ...out };
}

function answerOf(e) {
    return {
        httpStatus: e.response && e.response.status,
        body: e.response && e.response.data,
        networkError: e.response ? null : (e.code || e.message || 'no answer')
    };
}

// The bank account, as a Paystack transfer recipient.
// Resolves to { ok: true, recipientCode } or { ok: false, message }.
async function createRecipient({ name, accountNumber, bankCode }) {
    const key = secretKey();
    if (!key) return { ok: false, message: notConfiguredMessage() };
    try {
        const r = await paystack.post('/transferrecipient', {
            type: 'nuban', name, account_number: accountNumber, bank_code: bankCode, currency: 'NGN'
        }, auth(key));
        const code = r.data && r.data.data && r.data.data.recipient_code;
        if (r.data && r.data.status === true && typeof code === 'string' && code) return { ok: true, recipientCode: code };
        return { ok: false, message: short(r.data && r.data.message) || 'Paystack answered without a recipient code' };
    } catch (e) {
        const a = answerOf(e);
        return { ok: false, message: a.httpStatus ? `Paystack HTTP ${a.httpStatus}${short(a.body && a.body.message) ? ': ' + short(a.body.message) : ''}` : short(a.networkError) };
    }
}

// amount in kobo. Resolves to classifyTransferAnswer's shape, or
// { result: 'unavailable', message } when Paystack is not set up here (nothing sent).
async function initiateTransfer({ amount, recipientCode, reference, reason }) {
    const key = secretKey();
    if (!key) return { result: 'unavailable', message: notConfiguredMessage() };
    try {
        const r = await paystack.post('/transfer', {
            source: 'balance', amount, recipient: recipientCode, reference, reason, currency: 'NGN'
        }, auth(key));
        return classifyTransferAnswer({ httpStatus: r.status, body: r.data });
    } catch (e) {
        return classifyTransferAnswer(answerOf(e));
    }
}

async function finalizeTransfer({ transferCode, otp }) {
    const key = secretKey();
    if (!key) return { result: 'unavailable', message: notConfiguredMessage() };
    try {
        const r = await paystack.post('/transfer/finalize_transfer', { transfer_code: transferCode, otp }, auth(key));
        return classifyTransferAnswer({ httpStatus: r.status, body: r.data });
    } catch (e) {
        return classifyTransferAnswer(answerOf(e));
    }
}

function unreachable(message) {
    const e = new Error(message);
    e.unreachable = true;
    return e;
}

// What Paystack has for a reference. Resolves to { found: false } or
// { found: true, status, amount, currency, transferCode, reason }. Throws (with
// e.unreachable) when Paystack could not be asked: never read that as "not found".
async function verifyTransfer(reference) {
    const key = secretKey();
    if (!key) throw unreachable(notConfiguredMessage());
    let r;
    try {
        r = await paystack.get(`/transfer/verify/${encodeURIComponent(reference)}`, auth(key));
    } catch (e) {
        const a = answerOf(e);
        const msg = short(a.body && a.body.message);
        if (a.httpStatus === 404 || ((a.httpStatus === 400 || a.httpStatus === 422) && /not found|no transfer|does not exist|invalid (transfer )?reference/i.test(msg))) {
            return { found: false };
        }
        throw unreachable(a.httpStatus ? `Paystack HTTP ${a.httpStatus}${msg ? ': ' + msg : ''}` : short(a.networkError));
    }
    const d = r.data && r.data.data;
    if (!r.data || r.data.status !== true || !d || typeof d !== 'object') throw unreachable('Paystack answered without the transfer');
    const amount = Number(d.amount);
    const failures = d.failures && typeof d.failures === 'object' ? (d.failures.reason || d.failures.message || '') : d.failures;
    return {
        found: true,
        status: String(d.status || '').toLowerCase(),
        amount: Number.isFinite(amount) ? amount : null,
        currency: d.currency,
        transferCode: typeof d.transfer_code === 'string' ? d.transfer_code : undefined,
        reason: short(failures || d.gateway_response || '')
    };
}

// What is in the Paystack balance now, in kobo (NGN). Resolves to
// { ok: true, balance } or { ok: false, message }.
async function getBalance() {
    const key = secretKey();
    if (!key) return { ok: false, message: notConfiguredMessage() };
    try {
        const r = await paystack.get('/balance', auth(key));
        const rows = r.data && Array.isArray(r.data.data) ? r.data.data : [];
        const ngn = rows.find(b => b && String(b.currency || '').toUpperCase() === 'NGN');
        const balance = ngn ? Number(ngn.balance) : NaN;
        if (r.data && r.data.status === true && Number.isSafeInteger(balance)) return { ok: true, balance };
        return { ok: false, message: short(r.data && r.data.message) || 'Paystack answered without a naira balance' };
    } catch (e) {
        const a = answerOf(e);
        return { ok: false, message: a.httpStatus ? `Paystack HTTP ${a.httpStatus}${short(a.body && a.body.message) ? ': ' + short(a.body.message) : ''}` : short(a.networkError) };
    }
}

module.exports = {
    isConfigured, createRecipient, initiateTransfer, finalizeTransfer, verifyTransfer, getBalance,
    classifyTransferAnswer, MOVING, DEAD
};
