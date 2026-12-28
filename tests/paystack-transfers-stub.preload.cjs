/**
 * Preloaded into the throwaway servers that test payouts (and into the test
 * itself, to run a payout check in-process):
 *
 *     node -r ./tests/notifications-stub.preload.cjs -r ./tests/kyc-store-stub.preload.cjs \
 *          -r ./tests/bank-lookup-stub.preload.cjs -r ./tests/paystack-transfers-stub.preload.cjs index.js
 *
 * utils/paystackTransfers.js pays players through Paystack. This puts a
 * stand-in in its place that never calls Paystack: "Paystack's" transfers are
 * kept in colorpool_test.test_paystack_transfers, one document per reference:
 *
 *     { _id: reference, amount, recipient, status, transferCode, failure }
 *
 * and it behaves as colorpool_test.test_paystack_mode { _id: 'mode', ... } says:
 *
 *     recipient  'ok' (default) | 'refuse'
 *     initiate   'pending' (default) | 'success' | 'otp' | 'failed' | 'refuse'
 *                | 'timeout_made' (made, but no answer) | 'timeout_lost' (not made, no answer)
 *     verify     'ok' (default) | 'down'
 *     balance    kobo in the balance (default 0), or 'down'
 *
 * A reference it has seen is refused as a duplicate, as Paystack does. A test
 * plays Paystack finishing a transfer by changing its status in the
 * collection. The OTP that finalizes a transfer is 123456. Every call is logged
 * in test_paystack_calls as { op, reference, amount, at }.
 *
 * It refuses to load unless in test mode, and reads and writes nothing unless
 * the connected database is colorpool_test.
 */
if (process.env.NODE_ENV !== 'test' || process.env.ALLOW_TEST_HOOKS !== 'true') {
    throw new Error('paystack-transfers-stub.preload.cjs is only for test servers (NODE_ENV=test, ALLOW_TEST_HOOKS=true)');
}

const path = require('path');
const mongoose = require('mongoose');

const modulePath = require.resolve(path.join(__dirname, '..', 'utils', 'paystackTransfers'));
// The real module is only read for its answer rules (classifyTransferAnswer,
// DEAD); it makes no calls when loaded.
const real = require(modulePath);

function db() {
    const d = mongoose.connection.db;
    if (!d || d.databaseName !== 'colorpool_test') throw new Error('test Paystack: not connected to colorpool_test');
    return d;
}
const transfers = () => db().collection('test_paystack_transfers');
async function mode() { return (await db().collection('test_paystack_mode').findOne({ _id: 'mode' })) || {}; }
async function log(op, reference, amount) { await db().collection('test_paystack_calls').insertOne({ op, reference: reference || null, amount: amount == null ? null : amount, at: new Date() }); }
const answer = (httpStatus, body) => real.classifyTransferAnswer({ httpStatus, body });

async function createRecipient({ name, accountNumber, bankCode }) {
    await log('recipient', null, null);
    if ((await mode()).recipient === 'refuse') return { ok: false, message: 'Paystack HTTP 400: test: Account details are invalid' };
    return { ok: true, recipientCode: 'RCP_test' + bankCode + accountNumber };
}

async function initiateTransfer({ amount, recipientCode, reference, reason }) {
    await log('initiate', reference, amount);
    if (await transfers().findOne({ _id: reference })) return answer(400, { status: false, message: 'Duplicate Transfer Reference' });
    const how = (await mode()).initiate || 'pending';
    if (how === 'refuse') return answer(400, { status: false, message: 'Your balance is not enough to fulfil this request' });
    if (how === 'timeout_lost') return real.classifyTransferAnswer({ networkError: 'ECONNABORTED' });
    const status = how === 'timeout_made' ? 'pending' : how;
    const transferCode = 'TRF_test_' + reference.slice(4, 12) + reference.slice(-2);
    await transfers().insertOne({ _id: reference, amount, recipient: recipientCode, reason, status, transferCode, failure: status === 'failed' ? 'test: the bank declined it' : null });
    if (how === 'timeout_made') return real.classifyTransferAnswer({ networkError: 'ECONNABORTED' });
    return answer(200, { status: true, message: 'Transfer has been queued', data: { status, transfer_code: transferCode, reference, amount } });
}

async function finalizeTransfer({ transferCode, otp }) {
    await log('finalize', null, null);
    const t = await transfers().findOne({ transferCode });
    if (!t || t.status !== 'otp') return answer(400, { status: false, message: 'Transfer is not currently awaiting OTP' });
    if (otp !== '123456') return answer(400, { status: false, message: 'Invalid OTP' });
    await transfers().updateOne({ _id: t._id }, { $set: { status: 'pending' } });
    return answer(200, { status: true, message: 'Transfer has been queued', data: { status: 'pending', transfer_code: transferCode } });
}

async function verifyTransfer(reference) {
    await log('verify', reference, null);
    if ((await mode()).verify === 'down') {
        const e = new Error('test: Paystack could not be reached');
        e.unreachable = true;
        throw e;
    }
    const t = await transfers().findOne({ _id: reference });
    if (!t) return { found: false };
    return { found: true, status: t.status, amount: t.amount, currency: 'NGN', transferCode: t.transferCode, reason: t.failure || '' };
}

async function getBalance() {
    await log('balance', null, null);
    const b = (await mode()).balance;
    if (b === 'down') return { ok: false, message: 'test: Paystack could not be reached' };
    return { ok: true, balance: Number.isSafeInteger(b) ? b : 0 };
}

require.cache[modulePath].exports = {
    ...real,
    isConfigured: () => true,
    createRecipient, initiateTransfer, finalizeTransfer, verifyTransfer, getBalance
};
console.log('[test paystack] payouts go to colorpool_test.test_paystack_transfers, not Paystack');
