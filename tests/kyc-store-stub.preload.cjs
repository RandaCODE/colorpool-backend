/**
 * Preloaded into the throwaway servers that test the admin KYC routes:
 *
 *     node -r ./tests/notifications-stub.preload.cjs -r ./tests/kyc-store-stub.preload.cjs index.js
 *
 * Players' KYC records live in the live Firestore (utils/kycStore.js), and a
 * local server holds the real Firebase credentials. This puts a stand-in in
 * place of utils/kycStore that keeps the records in the local test database
 * instead, collection test_kyc, one document per player:
 *
 *     { _id: uid, uid, firstName, ..., kyc: { status, submittedAt, ... }, kycStatus }
 *
 * A test writes a record there to stand for what the app submits. Setting
 * failWrites: true on a record makes the review write fail, as a Firestore
 * outage would. Records are shaped and sorted by the real module's own code;
 * only the storage differs.
 *
 * It refuses to load unless the server was started in test mode, and reads and
 * writes nothing unless the connected database is colorpool_test.
 */
if (process.env.NODE_ENV !== 'test' || process.env.ALLOW_TEST_HOOKS !== 'true') {
    throw new Error('kyc-store-stub.preload.cjs is only for test servers (NODE_ENV=test, ALLOW_TEST_HOOKS=true)');
}

const path = require('path');
const mongoose = require('mongoose');

const storePath = require.resolve(path.join(__dirname, '..', 'utils', 'kycStore'));
const { KYC_STATUSES, shapeKycRecord, sortKycRecords } = require(storePath);

function records() {
    const db = mongoose.connection.db;
    if (!db || db.databaseName !== 'colorpool_test') throw new Error('test KYC store: not connected to colorpool_test');
    return db.collection('test_kyc');
}

async function listKyc(status) {
    const docs = await records().find({ 'kyc.status': status }).limit(500).toArray();
    return sortKycRecords(docs.map(d => shapeKycRecord(d._id, d)), status);
}

async function getKyc(uid) {
    const d = await records().findOne({ _id: uid });
    return d ? shapeKycRecord(d._id, d) : null;
}

async function writeKycReview(uid, review) {
    const d = await records().findOne({ _id: uid });
    // Firestore's update() fails on a record that does not exist.
    if (!d) throw new Error('5 NOT_FOUND: no KYC record for ' + uid);
    if (d.failWrites) throw new Error('14 UNAVAILABLE: test KYC store write failure');
    const set = { 'kyc.status': review.status, kycStatus: review.status, 'kyc.reviewedAt': new Date(), 'kyc.reviewedBy': review.reviewedBy };
    const update = { $set: set };
    if (review.status === 'rejected') set['kyc.rejectionReason'] = review.rejectionReason;
    else update.$unset = { 'kyc.rejectionReason': '' };
    await records().updateOne({ _id: uid }, update);
}

// Personal details, which withdrawals are checked against. The same record
// holds them, as in Firestore; no record reads as empty.
async function getPayoutProfile(uid) {
    const d = await records().findOne({ _id: uid }) || {};
    const s = v => (typeof v === 'string' ? v : '');
    return { firstName: s(d.firstName), lastName: s(d.lastName), dob: s(d.dob) };
}

// Firestore's set(..., { merge: true }) creates the record if it is missing.
async function writePayoutLock(uid, identity) {
    const d = await records().findOne({ _id: uid });
    if (d && d.failWrites) throw new Error('14 UNAVAILABLE: test KYC store write failure');
    const set = identity
        ? { firstName: identity.firstName, lastName: identity.lastName, dob: identity.dob, nameLocked: true }
        : { nameLocked: false };
    await records().updateOne({ _id: uid }, { $set: { uid, ...set } }, { upsert: true });
}

require.cache[storePath] = {
    id: storePath, filename: storePath, loaded: true,
    exports: { KYC_STATUSES, listKyc, getKyc, writeKycReview, shapeKycRecord, sortKycRecords, getPayoutProfile, writePayoutLock }
};
console.log('[test kyc] KYC records come from colorpool_test.test_kyc, not Firestore');
