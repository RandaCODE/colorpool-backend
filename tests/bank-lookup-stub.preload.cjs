/**
 * Preloaded into the throwaway servers that test withdrawals:
 *
 *     node -r ./tests/notifications-stub.preload.cjs -r ./tests/kyc-store-stub.preload.cjs -r ./tests/bank-lookup-stub.preload.cjs index.js
 *
 * utils/bankLookup.js asks Paystack who owns a bank account. This puts a
 * stand-in in its place that answers from the local test database instead,
 * collection test_bank_accounts, one document per account:
 *
 *     { _id: '<bankCode>:<accountNumber>', accountName: 'ADA OBI' }   found
 *     { _id: '<bankCode>:<accountNumber>', unavailable: true }        Paystack down
 *     (no document)                                                   no such account
 *
 * Every lookup is logged in test_bank_lookups as { key, at }, so a test can
 * count how often the bank was asked.
 *
 * It refuses to load unless the server was started in test mode, and reads and
 * writes nothing unless the connected database is colorpool_test.
 */
if (process.env.NODE_ENV !== 'test' || process.env.ALLOW_TEST_HOOKS !== 'true') {
    throw new Error('bank-lookup-stub.preload.cjs is only for test servers (NODE_ENV=test, ALLOW_TEST_HOOKS=true)');
}

const path = require('path');
const mongoose = require('mongoose');

const lookupPath = require.resolve(path.join(__dirname, '..', 'utils', 'bankLookup'));

function db() {
    const d = mongoose.connection.db;
    if (!d || d.databaseName !== 'colorpool_test') throw new Error('test bank lookup: not connected to colorpool_test');
    return d;
}

async function resolveAccount(accountNumber, bankCode) {
    const key = bankCode + ':' + accountNumber;
    await db().collection('test_bank_lookups').insertOne({ key, at: new Date() });
    const doc = await db().collection('test_bank_accounts').findOne({ _id: key });
    if (!doc) return { status: 'not_found' };
    if (doc.unavailable) return { status: 'unavailable', reason: 'test: Paystack unavailable' };
    return { status: 'found', accountName: doc.accountName };
}

// The bank list: a short fixed one, with a code that has letters in it.
async function listBanks() {
    return [{ name: 'ALAT by WEMA', code: '035A' }, { name: 'Guaranty Trust Bank', code: '058' }];
}

require.cache[lookupPath] = { id: lookupPath, filename: lookupPath, loaded: true, exports: { resolveAccount, listBanks } };
console.log('[test bank] bank account names come from colorpool_test.test_bank_accounts, not Paystack');
