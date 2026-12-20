/**
 * REFERRAL FREE BET: behavioural test
 *
 * The referral reward is credited as a free bet, and /referral/redeem no longer
 * moves money. Run from the Backend directory:
 *
 *     node tests/referral-free-bet.test.js
 *
 * Writes to colorpool_test on localhost only, and refuses to start against any
 * other database. Unlike some older tests here it does not drop the database:
 * every document it creates carries a unique tag and is deleted at the end.
 *
 * Case [6] is the one that matters most. It calls the processor the way the
 * settlement loop does, inside the caller's transaction, which is where an
 * unordered multi-document create used to fail after both credits had been
 * written - so the referral payout had never once completed.
 *
 * Cases [7] to [9] cover the notification queue settlement now passes in, so
 * that nobody is told about a free bet until the round that granted it commits.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const mongoose = require('mongoose');
const express = require('express');

// Stub notifications: the test must never reach FCM, and it inspects what
// would have been sent.
const helperPath = require.resolve('../utils/notificationHelper');
const sent = [];
require.cache[helperPath] = {
    id: helperPath, filename: helperPath, loaded: true,
    exports: { createNotification: (io, n) => { sent.push(n); return Promise.resolve(); } }
};

const { User, ReferralHistory, ReferralTransaction, Config } = require('../models');
const { processReferralReward } = require('../utils/referralProcessor');

const tag = 'fbtest_' + Date.now();
let targetConfirmed = false;
let failures = 0;

function check(label, cond, detail) {
    if (cond) console.log('  PASS  ' + label);
    else { failures++; console.log('  FAIL  ' + label + (detail !== undefined ? '   got: ' + detail : '')); }
}

async function makeQualified(referrerId, referredId) {
    await ReferralHistory.create({
        referrerId, referredUserId: referredId, referredUsername: 'fbtest',
        status: 'QUALIFIED', qualified: true, rewardPending: true, rewardPaid: false,
        wagerVolume: 500000
    });
}

async function main() {
    await mongoose.connect(process.env.MONGO_URI);
    const db = mongoose.connection.db;
    const host = mongoose.connection.host;
    if (db.databaseName !== 'colorpool_test' || !['127.0.0.1', 'localhost'].includes(host)) {
        throw new Error('Refusing to run: this test writes data and must target colorpool_test on localhost, not ' + db.databaseName + ' on ' + host);
    }
    targetConfirmed = true;
    console.log('  Target: ' + db.databaseName + ' on ' + host + '\n');

    const rewardCfg = await Config.findOne({ key: 'referral_reward_amount' });
    const reward = rewardCfg ? rewardCfg.value : 100000;
    const expCfg = await Config.findOne({ key: 'free_bet_expiry_days' });
    const days = expCfg && Number(expCfg.value) > 0 ? Number(expCfg.value) : 7;
    console.log('  Reward per side: ' + reward + ' kobo, expiry: ' + days + ' days\n');

    // ---- 1. A fresh qualified referral pays both sides as a free bet
    console.log('  [1] Fresh qualified referral');
    const referrerId = tag + '_referrer', referredId = tag + '_referred';
    await User.create([
        { userId: referrerId, email: referrerId + '@test.local', balance: 0 },
        { userId: referredId, email: referredId + '@test.local', balance: 0 }
    ]);
    await makeQualified(referrerId, referredId);

    const before = Date.now();
    await processReferralReward(null, referredId);
    const after = Date.now();

    for (const [name, id] of [['referrer', referrerId], ['referred', referredId]]) {
        const u = await User.findOne({ userId: id }).lean();
        check(name + ': freeBetBalance credited', u.freeBetBalance === reward, u.freeBetBalance);
        check(name + ': totalFreeBetGranted credited', u.totalFreeBetGranted === reward, u.totalFreeBetGranted);
        check(name + ': referralWallet NOT credited', (u.referralWallet || 0) === 0, u.referralWallet);
        check(name + ': cash balance NOT credited', u.balance === 0, u.balance);
        const exp = u.freeBetExpiresAt ? new Date(u.freeBetExpiresAt).getTime() : 0;
        const lo = before + days * 86400000 - 5000, hi = after + days * 86400000 + 5000;
        check(name + ': expires ' + days + ' days out', exp >= lo && exp <= hi, u.freeBetExpiresAt);
    }
    const hist = await ReferralHistory.findOne({ referredUserId: referredId }).lean();
    check('history marked REWARD_PAID', hist.status === 'REWARD_PAID' && hist.rewardPaid && !hist.rewardPending, hist.status);
    const reasons = (await ReferralTransaction.find({ referredUserId: referredId }).lean()).map(t => t.reason).sort();
    check('history rows say free bet', JSON.stringify(reasons) === '["Referral Free Bet","Welcome Free Bet"]', JSON.stringify(reasons));
    check('two notifications queued', sent.length === 2, sent.length);
    check('notifications say the stake is not returned', sent.length === 2 && sent.every(n => n.body.includes('free stake is not returned')), sent.map(n => n.body).join(' || '));
    check('notifications state the expiry', sent.length === 2 && sent.every(n => n.body.includes(days + ' day')), '');

    // ---- 2. Running it again pays nothing more
    console.log('\n  [2] Same referral processed a second time');
    sent.length = 0;
    await processReferralReward(null, referredId);
    const r2 = await User.findOne({ userId: referrerId }).lean();
    const d2 = await User.findOne({ userId: referredId }).lean();
    check('referrer not paid twice', r2.freeBetBalance === reward, r2.freeBetBalance);
    check('referred not paid twice', d2.freeBetBalance === reward, d2.freeBetBalance);
    check('no second notification', sent.length === 0, sent.length);
    check('no second set of history rows', (await ReferralTransaction.countDocuments({ referredUserId: referredId })) === 2, '');

    // ---- 3. A later expiry the player already holds is kept, and balances stack
    console.log('\n  [3] Player already holds a free bet with a later expiry');
    const later = new Date(Date.now() + 30 * 86400000);
    const heldId = tag + '_holder', heldRefId = tag + '_holder_ref';
    await User.create([
        { userId: heldId, email: heldId + '@test.local', balance: 0, freeBetBalance: 50000, freeBetExpiresAt: later },
        { userId: heldRefId, email: heldRefId + '@test.local', balance: 0 }
    ]);
    await makeQualified(heldId, heldRefId);
    await processReferralReward(null, heldRefId);
    const H = await User.findOne({ userId: heldId }).lean();
    check('balances stack (50000 + reward)', H.freeBetBalance === 50000 + reward, H.freeBetBalance);
    check('later expiry kept, not shortened', new Date(H.freeBetExpiresAt).getTime() === later.getTime(), H.freeBetExpiresAt);

    // ---- 5. A missing player must leave nothing half-paid
    console.log('\n  [5] Referred user does not exist');
    const loneId = tag + '_lone', ghostId = tag + '_ghost';
    await User.create({ userId: loneId, email: loneId + '@test.local', balance: 0 });
    await makeQualified(loneId, ghostId); // ghostId has no User document
    let refused = false;
    try { await processReferralReward(null, ghostId); } catch (e) { refused = /referred user not found/.test(e.message); }
    const lone = await User.findOne({ userId: loneId }).lean();
    const ghostHist = await ReferralHistory.findOne({ referredUserId: ghostId }).lean();
    check('refuses with a clear error', refused, '');
    check('referrer NOT half-paid', (lone.freeBetBalance || 0) === 0, lone.freeBetBalance);
    check('referral left unmarked, so it can be paid later', !ghostHist.rewardPaid && ghostHist.rewardPending, ghostHist.status);

    // ---- 6. Called the way settlement calls it: inside the caller's transaction
    console.log('\n  [6] Inside a caller transaction, as settlement and deposit call it');
    const sRefId = tag + '_s_referrer', sRedId = tag + '_s_referred';
    await User.create([
        { userId: sRefId, email: sRefId + '@test.local', balance: 0 },
        { userId: sRedId, email: sRedId + '@test.local', balance: 0 }
    ]);
    await makeQualified(sRefId, sRedId);
    sent.length = 0;
    const session = await mongoose.startSession();
    try {
        await session.withTransaction(async () => { await processReferralReward(null, sRedId, session); });
    } finally { session.endSession(); }
    const sR = await User.findOne({ userId: sRefId }).lean();
    const sD = await User.findOne({ userId: sRedId }).lean();
    const sH = await ReferralHistory.findOne({ referredUserId: sRedId }).lean();
    check('both credited', sR.freeBetBalance === reward && sD.freeBetBalance === reward, sR.freeBetBalance + ' / ' + sD.freeBetBalance);
    check('marked REWARD_PAID (the step that never ran before)', sH.status === 'REWARD_PAID' && sH.rewardPaid, sH.status);
    check('history rows written', (await ReferralTransaction.countDocuments({ referredUserId: sRedId })) === 2, '');
    check('both notifications queued', sent.length === 2, sent.length);

    // ---- 7. With the caller's queue, as settlement now calls it: nothing is
    //         sent from inside the transaction; the caller sends after its commit
    console.log('\n  [7] With a notification queue inside a caller transaction');
    const qRefId = tag + '_q_referrer', qRedId = tag + '_q_referred';
    await User.create([
        { userId: qRefId, email: qRefId + '@test.local', balance: 0 },
        { userId: qRedId, email: qRedId + '@test.local', balance: 0 }
    ]);
    await makeQualified(qRefId, qRedId);
    sent.length = 0;
    const queue = [];
    let granted;
    let sentInside = -1;
    const qSession = await mongoose.startSession();
    try {
        await qSession.withTransaction(async () => {
            granted = await processReferralReward(null, qRedId, qSession, queue);
            sentInside = sent.length;
        });
    } finally { qSession.endSession(); }
    check('reports the grant', granted === true, granted);
    check('nothing sent from inside the transaction', sentInside === 0 && sent.length === 0, sentInside + ' / ' + sent.length);
    check('both notifications handed to the caller',
        queue.length === 2 && queue.some(n => n.uid === qRefId && n.title === 'Free Bet Received') && queue.some(n => n.uid === qRedId && n.title === 'Free Bet Unlocked'),
        JSON.stringify(queue.map(n => [n.uid, n.title])));
    const qH = await ReferralHistory.findOne({ referredUserId: qRedId }).lean();
    check('marked REWARD_PAID', qH.status === 'REWARD_PAID' && qH.rewardPaid, qH.status);

    // ---- 8. Nothing left to pay: false, and nothing queued
    console.log('\n  [8] Same referral again, with a queue');
    const queue2 = [];
    let again;
    const s8 = await mongoose.startSession();
    try {
        await s8.withTransaction(async () => { again = await processReferralReward(null, qRedId, s8, queue2); });
    } finally { s8.endSession(); }
    check('reports no grant', again === false, again);
    check('queues nothing', queue2.length === 0, queue2.length);

    // ---- 9. A failure inside the caller's transaction: false, nothing queued,
    //         so settlement tells the referrer the reward is pending instead
    console.log('\n  [9] Failure inside a caller transaction');
    const lone2 = tag + '_lone2', ghost2 = tag + '_ghost2';
    await User.create({ userId: lone2, email: lone2 + '@test.local', balance: 0 });
    await makeQualified(lone2, ghost2); // ghost2 has no User document
    const queue3 = [];
    let failedGrant;
    const s9 = await mongoose.startSession();
    try {
        await s9.withTransaction(async () => { failedGrant = await processReferralReward(null, ghost2, s9, queue3); });
    } finally { s9.endSession(); }
    check('reports no grant, without throwing at the caller', failedGrant === false, failedGrant);
    check('queues nothing', queue3.length === 0, queue3.length);
    check('referrer not paid', ((await User.findOne({ userId: lone2 }).lean()).freeBetBalance || 0) === 0, '');

    // ---- 4. /referral/redeem no longer moves anything
    console.log('\n  [4] POST /referral/redeem');
    const app = express();
    app.use(express.json());
    app.use('/referral', require('../routes/referrals'));
    const server = app.listen(0);
    try {
        const port = server.address().port;
        const res = await fetch('http://127.0.0.1:' + port + '/referral/redeem', { method: 'POST' });
        const body = await res.json();
        check('answers 410 Gone', res.status === 410, res.status);
        check('reports failure, moves nothing', body.success === false && !('redeemed' in body) && !('data' in body), JSON.stringify(body));
        check('tells the player to update the app', /update the app/.test(body.error || ''), body.error);
    } finally {
        server.close();
    }
}

async function cleanup() {
    const re = new RegExp('^' + tag);
    await User.deleteMany({ userId: re });
    await ReferralHistory.deleteMany({ $or: [{ referrerId: re }, { referredUserId: re }] });
    await ReferralTransaction.deleteMany({ $or: [{ userId: re }, { referredUserId: re }] });
}

main()
    .catch(e => { failures++; console.log('  ERROR  ' + e.message); })
    .finally(async () => {
        if (targetConfirmed) {
            try { await cleanup(); console.log('\n  Cleaned up every ' + tag + ' document'); }
            catch (e) { console.log('\n  Cleanup failed: ' + e.message); }
        }
        await mongoose.disconnect();
        console.log(failures === 0 ? '\n  ALL PASSED\n' : '\n  ' + failures + ' FAILED\n');
        process.exit(failures === 0 ? 0 : 1);
    });
