/**
 * ADMIN MONEY ROUTES: withdrawals, balance adjustments, dashboard figures, lists
 *
 * - Rejecting a withdrawal works (it always failed: 'rejected' was not an
 *   allowed status), refunds the player once, and records who did it and why.
 * - Notifications about a withdrawal or an adjustment go out only once the
 *   change is saved.
 * - Adjustments refuse zero, absurd amounts and a blank reason, and keep kobo.
 * - The dashboard counts "today" from midnight in Lagos even on a UTC server
 *   (this test runs its server with TZ=UTC, as Render does), counts bonus cash
 *   and admin adjustments, and serves a few-second copy that an admin action
 *   refreshes at once.
 * - The players list takes any search text, newest players first, at most 100.
 *
 * Starts a throwaway copy of the server on port 3113 against colorpool_test,
 * with notifications going to colorpool_test.test_notifications
 * (tests/notifications-stub.preload.cjs). Signs in as admin with TEST_TOKEN_1,
 * marking TEST_UID_1 as an admin for the run and putting it back afterwards.
 * Automatic payouts (Config auto_payout_enabled) are off for the run, so an
 * approval marks a withdrawal as paid at once; tests/auto-payout.test.js
 * covers them. The setting is put back afterwards.
 * Every document it made is deleted at the end; the database is not dropped.
 *
 *     node tests/admin-money.test.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const { startOfLagosDay } = require('../utils/lagosTime');

const BACKEND = path.join(__dirname, '..');
const PORT = 3113;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_admin-money.server.log');
const ADMIN_TOKEN = process.env.TEST_TOKEN_1;
const ADMIN_UID = process.env.TEST_UID_1;

const stamp = String(Date.now());
const tag = 'ADM' + stamp;
const tagRe = new RegExp('^' + tag);
const p1 = tag + 'p1', p2 = tag + 'p2';

let server = null;
let logFd = null;
let targetConfirmed = false;
let adminBefore; // undefined: not read yet; null: no such user before the run
let payoutSettingBefore; // the same, for Config auto_payout_enabled
let failures = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function check(label, cond, detail) {
    if (cond) console.log('  PASS  ' + label);
    else { failures++; console.log('  FAIL  ' + label + (detail !== undefined ? '   got: ' + detail : '')); }
}

async function call(method, token, urlPath, body) {
    const r = await fetch(BASE + urlPath, {
        method,
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
        body: body ? JSON.stringify(body) : undefined
    });
    let json = {};
    try { json = await r.json(); } catch (e) { /* not JSON */ }
    return { status: r.status, body: json };
}
const asAdmin = (method, urlPath, body) => call(method, ADMIN_TOKEN, urlPath, body);

async function waitForServer() {
    for (let i = 0; i < 90; i++) {
        try {
            const r = await fetch(BASE + '/ready');
            if (r.status === 200) return;
        } catch (e) { /* not listening yet */ }
        await sleep(1000);
    }
    throw new Error('the test server did not start within 90s (see ' + LOG + ')');
}

async function waitFor(fn, ms = 6000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        const v = await fn();
        if (v) return v;
        await sleep(200);
    }
    return null;
}

const near = (d, t, slackMs = 120000) => !!d && Math.abs(new Date(d).getTime() - t) < slackMs;
const close = (a, b) => Math.abs(a - b) < 0.001;
const lagosDate = d => new Date(d.getTime() + 3600000).toISOString().slice(0, 10);

async function main() {
    if (!ADMIN_TOKEN || !ADMIN_UID) throw new Error('TEST_TOKEN_1 and TEST_UID_1 must be set in .env');
    await mongoose.connect(process.env.MONGO_URI);
    const db = mongoose.connection.db;
    const host = mongoose.connection.host;
    if (db.databaseName !== 'colorpool_test' || !['127.0.0.1', 'localhost'].includes(host)) {
        throw new Error('Refusing to run: this test writes players and must target colorpool_test on localhost, not ' + db.databaseName + ' on ' + host);
    }
    targetConfirmed = true;
    console.log('\n  Target: ' + db.databaseName + ' on ' + host + ', players ' + tag + '*');
    const { User, Transaction } = require('../models');
    const notes = db.collection('test_notifications');

    adminBefore = await User.findOne({ userId: ADMIN_UID }).select('isAdmin').lean();
    await User.updateOne({ userId: ADMIN_UID }, { $set: { isAdmin: true } }, { upsert: true });
    payoutSettingBefore = await db.collection('configs').findOne({ key: 'auto_payout_enabled' });
    await db.collection('configs').updateOne({ key: 'auto_payout_enabled' }, { $set: { value: false } }, { upsert: true });

    logFd = fs.openSync(LOG, 'w');
    server = spawn(process.execPath, ['-r', path.join(__dirname, 'notifications-stub.preload.cjs'), 'index.js'], {
        cwd: BACKEND,
        env: { ...process.env, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', PORT: String(PORT), TZ: 'UTC' },
        stdio: ['ignore', logFd, logFd]
    });
    await waitForServer();

    for (const uid of [p1, p2]) {
        const r = await call('GET', 'SYNTH_TOKEN_' + uid, '/game-state');
        if (r.status !== 200) throw new Error('could not create ' + uid + ': HTTP ' + r.status + ' ' + JSON.stringify(r.body));
        await sleep(20); // distinct creation times, for the newest-first check
    }
    const bank = { accountNumber: '0123456789', bankName: 'Test Bank', bankCode: '999', accountName: 'Test Player' };
    const pendingWithdrawal = (userId, kobo) => Transaction.create({ userId, type: 'withdrawal', amount: -kobo, status: 'pending', bankDetails: bank, description: 'Withdrawal' });

    console.log('\n  [1] Reject a withdrawal');
    await User.updateOne({ userId: p1 }, { $set: { balance: 300000 } }); // N2,000 already taken out
    const w1 = await pendingWithdrawal(p1, 200000);
    const r1 = await asAdmin('POST', '/admin/withdrawal-action', { transactionId: String(w1._id), action: 'reject', notes: 'Name does not match' });
    const t1 = Date.now();
    check('accepted', r1.status === 200 && r1.body.success === true, r1.status + ' ' + JSON.stringify(r1.body));
    const w1a = await Transaction.findById(w1._id).lean();
    check('marked rejected', w1a.status === 'rejected', w1a.status);
    check('note, admin and time recorded', w1a.adminNotes === 'Name does not match' && w1a.processedBy === ADMIN_UID && near(w1a.processedAt, t1),
        JSON.stringify({ adminNotes: w1a.adminNotes, processedBy: w1a.processedBy === ADMIN_UID ? 'admin' : w1a.processedBy, processedAt: w1a.processedAt }));
    const u1 = await User.findOne({ userId: p1 }).lean();
    check('money back in the wallet', u1.balance === 500000, u1.balance);
    const refunds1 = await Transaction.find({ userId: p1, type: 'refund' }).lean();
    check('one refund record', refunds1.length === 1 && refunds1[0].amount === 200000 && refunds1[0].balanceAfter === 500000,
        JSON.stringify(refunds1.map(t => ({ amount: t.amount, balanceAfter: t.balanceAfter }))));
    const n1 = await waitFor(() => notes.findOne({ uid: p1, title: /Withdrawal Rejected/ }));
    check('player told, with the reason', n1 && /Name does not match/.test(n1.body), n1 ? n1.body : 'none');
    const r1b = await asAdmin('POST', '/admin/withdrawal-action', { transactionId: String(w1._id), action: 'reject', notes: 'again' });
    check('rejecting it again is refused', r1b.status === 400 && r1b.body.error === 'This withdrawal has already been dealt with.', r1b.status + ' ' + JSON.stringify(r1b.body));
    check('still refunded once', (await User.findOne({ userId: p1 }).lean()).balance === 500000 && (await Transaction.countDocuments({ userId: p1, type: 'refund' })) === 1);

    console.log('\n  [2] Approve a withdrawal');
    const before2 = await User.findOne({ userId: p2 }).lean();
    const w2 = await pendingWithdrawal(p2, 100000);
    const r2 = await asAdmin('POST', '/admin/withdrawal-action', { transactionId: String(w2._id), action: 'approve', notes: 'Paid by transfer' });
    check('accepted', r2.status === 200 && r2.body.success === true, r2.status + ' ' + JSON.stringify(r2.body));
    const w2a = await Transaction.findById(w2._id).lean();
    check('marked paid, admin recorded', w2a.status === 'success' && w2a.processedBy === ADMIN_UID && w2a.adminNotes === 'Paid by transfer', w2a.status);
    const u2 = await User.findOne({ userId: p2 }).lean();
    check('counted as withdrawn', u2.totalWithdrawn === (before2.totalWithdrawn || 0) + 100000, u2.totalWithdrawn);
    const n2 = await waitFor(() => notes.findOne({ uid: p2, title: /Withdrawal Approved/ }));
    check('player told', !!n2, 'none');

    console.log('\n  [3] A withdrawal id that is not one');
    const r3a = await asAdmin('POST', '/admin/withdrawal-action', { transactionId: 'not-an-id', action: 'approve' });
    check('malformed id refused', r3a.status === 400 && r3a.body.error === 'Invalid transaction', r3a.status + ' ' + JSON.stringify(r3a.body));
    const r3b = await asAdmin('POST', '/admin/withdrawal-action', { transactionId: String(new mongoose.Types.ObjectId()), action: 'reject' });
    check('unknown id refused', r3b.status === 400 && r3b.body.error === 'Invalid transaction', r3b.status + ' ' + JSON.stringify(r3b.body));

    console.log('\n  [4] Balance adjustments');
    const adj = body => asAdmin('POST', '/admin/user/adjust-balance', { userId: p2, reason: 'Test', ...body });
    const bal = async () => (await User.findOne({ userId: p2 }).lean()).balance;
    const b4 = await bal();
    const r4a = await adj({ amount: 0 });
    check('zero refused', r4a.status === 400, r4a.status + ' ' + JSON.stringify(r4a.body));
    const r4b = await adj({ amount: 1000001 });
    check('over N1,000,000 refused', r4b.status === 400, r4b.status + ' ' + JSON.stringify(r4b.body));
    const r4c = await adj({ amount: 5, reason: '   ' });
    check('blank reason refused', r4c.status === 400, r4c.status + ' ' + JSON.stringify(r4c.body));
    const r4d = await adj({ amount: 0.004 });
    check('less than a kobo refused', r4d.status === 400, r4d.status + ' ' + JSON.stringify(r4d.body));
    check('balance untouched by refusals', (await bal()) === b4, await bal());
    const r4e = await adj({ amount: 0.29, reason: 'Kobo check' });
    check('N0.29 credited as 29 kobo', r4e.status === 200 && (await bal()) === b4 + 29, r4e.status + ' ' + ((await bal()) - b4));
    const tx4 = await Transaction.findOne({ userId: p2, description: 'Admin Adjustment: Kobo check' }).lean();
    check('admin recorded on it', tx4 && tx4.amount === 29 && tx4.processedBy === ADMIN_UID && !!tx4.processedAt, tx4 && JSON.stringify({ amount: tx4.amount, processedAt: tx4.processedAt }));
    const n4 = await waitFor(() => notes.findOne({ uid: p2, idempotencyKey: 'adj_' + (tx4 && tx4._id) }));
    check('player told', n4 && /credited by ₦0\.29/.test(n4.body), n4 ? n4.body : 'none');
    const txCount = await Transaction.countDocuments({ userId: p2 });
    const r4f = await adj({ amount: -1000000, reason: 'Too much' });
    check('debit beyond the balance refused, nothing written', r4f.status === 400 && (await Transaction.countDocuments({ userId: p2 })) === txCount && (await bal()) === b4 + 29,
        r4f.status + ' ' + JSON.stringify(r4f.body));

    console.log('\n  [5] Dashboard figures');
    const stats = async () => { const r = await asAdmin('GET', '/admin/stats'); return r.status === 200 && r.body.success ? r.body.data : (() => { throw new Error('stats: ' + r.status + ' ' + JSON.stringify(r.body)); })(); };
    const trends = async () => { const r = await asAdmin('GET', '/admin/analytics'); return r.body.data.financeTrends; };
    const s0 = await stats();
    const a0 = await trends();
    check('new figures present', ['bonusCashPaid', 'netProfit', 'adminCredits', 'adminDebits', 'houseProfit', 'onlineUsers'].every(k => typeof s0[k] === 'number'),
        JSON.stringify(Object.keys(s0)));
    check('net profit is house profit less bonus cash', close(s0.netProfit, s0.houseProfit - s0.bonusCashPaid), JSON.stringify({ netProfit: s0.netProfit, houseProfit: s0.houseProfit, bonusCashPaid: s0.bonusCashPaid }));

    const dayStart = startOfLagosDay();
    const enoughOfToday = Date.now() - dayStart.getTime() > 5 * 60000;
    const at = ms => new Date(dayStart.getTime() + ms);
    await Transaction.create([
        { userId: p2, type: 'deposit', amount: 70000, status: 'success', createdAt: at(60000) },            // 00:01 Lagos today
        { userId: p2, type: 'deposit', amount: 30000, status: 'success', createdAt: at(-60000) },           // 23:59 Lagos yesterday
        { userId: p2, type: 'deposit', amount: 99900, status: 'failed' },                                  // not money in
        { userId: p2, type: 'bonus_conversion', amount: 5000, status: 'success' },
        { userId: p2, type: 'bonus', amount: 10000, status: 'success', description: 'Daily bonus' },       // the old cash daily bonus
        { userId: p2, type: 'referral_reward', amount: 2000, status: 'success' },                          // the old cash referral reward
        { userId: p2, type: 'free_bet', amount: 10000, isFreeBet: true, status: 'success' },               // not cash
        { userId: p2, type: 'bet', amount: 123400, status: 'success' }                                     // in the rounds, not here
    ]);
    const s0b = await stats();
    check('a copy a few seconds old is served', s0b.totalDeposits === s0.totalDeposits, s0.totalDeposits + ' -> ' + s0b.totalDeposits);
    // An admin action refreshes the figures straight away.
    const r5a = await adj({ amount: 1, reason: 'Fig credit' });
    const r5b = await adj({ amount: -0.5, reason: 'Fig debit' });
    check('two adjustments made', r5a.status === 200 && r5b.status === 200, r5a.status + ' ' + r5b.status);
    const s1 = await stats();
    check('deposits +N1,000 (the failed one left out)', close(s1.totalDeposits - s0.totalDeposits, 1000), s1.totalDeposits - s0.totalDeposits);
    if (enoughOfToday) check("today's deposits +N700: 00:01 Lagos counts, 23:59 the night before does not", close(s1.todayDeposits - s0.todayDeposits, 700), s1.todayDeposits - s0.todayDeposits);
    else console.log('  SKIP  today\'s deposits (run in the first minutes of the Lagos day)');
    check('bonus cash +N170 (conversion, old daily, old referral; free bet not cash)', close(s1.bonusCashPaid - s0.bonusCashPaid, 170), s1.bonusCashPaid - s0.bonusCashPaid);
    check('admin credits +N1, not counted as bonus', close(s1.adminCredits - s0.adminCredits, 1), s1.adminCredits - s0.adminCredits);
    check('admin debits +N0.50', close(s1.adminDebits - s0.adminDebits, 0.5), s1.adminDebits - s0.adminDebits);
    check('net profit down by the bonus cash', close(s1.netProfit, s1.houseProfit - s1.bonusCashPaid) && close((s0.houseProfit - s1.houseProfit) + (s1.bonusCashPaid - s0.bonusCashPaid), s0.netProfit - s1.netProfit),
        JSON.stringify({ before: s0.netProfit, after: s1.netProfit }));

    console.log('\n  [6] 7-day chart in Lagos days');
    const a1 = await trends();
    const dep = (list, day) => (list.find(t => t.date === day) || { deposits: 0 }).deposits;
    const todayStr = lagosDate(dayStart);
    const yesterdayStr = lagosDate(new Date(dayStart.getTime() - 86400000));
    check('N700 on today (' + todayStr + ')', close(dep(a1, todayStr) - dep(a0, todayStr), 700), dep(a1, todayStr) - dep(a0, todayStr));
    check('N300 on yesterday (' + yesterdayStr + ')', close(dep(a1, yesterdayStr) - dep(a0, yesterdayStr), 300), dep(a1, yesterdayStr) - dep(a0, yesterdayStr));

    console.log('\n  [7] Players list');
    const r7a = await asAdmin('GET', '/admin/users?search=' + encodeURIComponent('('));
    check('search text with "(" works', r7a.status === 200 && r7a.body.success === true, r7a.status + ' ' + JSON.stringify(r7a.body).slice(0, 120));
    const r7b = await asAdmin('GET', '/admin/users?search=' + encodeURIComponent(tag));
    const ids = ((r7b.body.data || {}).users || []).map(u => u.userId);
    check('finds both test players, newest first', ids.length === 2 && ids[0] === p2 && ids[1] === p1, JSON.stringify(ids));
    const r7c = await asAdmin('GET', '/admin/users?limit=1000&page=abc');
    const d7 = r7c.body.data || {};
    check('at most 100 a page, bad page number read as 1', r7c.status === 200 && d7.users.length <= 100 && d7.currentPage === 1 && d7.totalPages === Math.ceil(d7.totalUsers / 100),
        JSON.stringify({ n: (d7.users || []).length, currentPage: d7.currentPage, totalPages: d7.totalPages, totalUsers: d7.totalUsers }));
    const r7d = await asAdmin('GET', '/admin/users?search=' + encodeURIComponent('.*'));
    check('".*" matches only players whose id or email holds ".*"', r7d.status === 200 && (r7d.body.data.users || []).every(u => (u.userId + ' ' + (u.email || '')).includes('.*')),
        r7d.status);

    console.log('\n  [8] Only admins');
    const r8 = await call('GET', 'SYNTH_TOKEN_' + p1, '/admin/stats');
    check('a player is refused', r8.status === 401 || r8.status === 403, r8.status);
}

async function stopServer() {
    if (!server || server.exitCode !== null) return;
    const exited = new Promise(r => server.once('exit', r));
    server.kill();
    await Promise.race([exited, sleep(8000)]);
}

async function cleanup() {
    const db = mongoose.connection.db;
    const names = (await db.listCollections().toArray()).map(c => c.name).filter(n => !n.startsWith('system.'));
    for (const name of names) {
        await db.collection(name).deleteMany({ $or: [{ userId: tagRe }, { uid: tagRe }, { referrerId: tagRe }, { referredUserId: tagRe }] });
    }
    if (payoutSettingBefore !== undefined) {
        const configs = db.collection('configs');
        if (payoutSettingBefore === null) await configs.deleteOne({ key: 'auto_payout_enabled' });
        else await configs.updateOne({ key: 'auto_payout_enabled' }, { $set: { value: payoutSettingBefore.value } });
    }
    if (adminBefore !== undefined) {
        const users = db.collection('users');
        if (adminBefore === null) await users.deleteOne({ userId: ADMIN_UID });
        else await users.updateOne({ userId: ADMIN_UID }, { $set: { isAdmin: adminBefore.isAdmin === true } });
    }
}

main()
    .catch(e => { failures++; console.log('  ERROR  ' + e.message); })
    .finally(async () => {
        await stopServer();
        if (logFd !== null) { try { fs.closeSync(logFd); } catch (e) { /* already closed */ } }
        if (targetConfirmed) {
            try { await cleanup(); console.log('\n  Stopped the test server, deleted every ' + tag + ' document and restored the admin test user'); }
            catch (e) { console.log('\n  Cleanup failed: ' + e.message); }
        }
        if (mongoose.connection.readyState) await mongoose.disconnect();
        if (failures === 0) { try { fs.unlinkSync(LOG); } catch (e) { /* nothing to remove */ } }
        else if (fs.existsSync(LOG)) console.log('  Server log kept at ' + LOG);
        console.log(failures === 0 ? '\n  ALL PASSED\n' : '\n  ' + failures + ' FAILED\n');
        process.exit(failures === 0 ? 0 : 1);
    });
