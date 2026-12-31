/**
 * RESPONSIBLE GAMING AND PAYING BY HAND
 *   utils/responsibleGaming.js: deposit limits, breaks, self-exclusion, the
 *   session reminder and the 18+ confirmation, and that bets, the daily free
 *   bet and deposits obey them.
 *   utils/payoutSettings.js: the payout-time notice and the Paystack Starter
 *   limit counter; the payout queue view of /admin/withdrawals.
 *
 * Part 1 checks the rules themselves, with no server. Part 2 starts a throwaway
 * copy of the server on port 3119 against colorpool_test, with notifications
 * going to colorpool_test.test_notifications, and a made-up Paystack key, so
 * no real key is ever used. Only refusals of /initialize-payment are tried,
 * and those answer before Paystack would be asked. Every document it made is
 * deleted, and the settings it changed are put back; the database is not
 * dropped.
 *
 *     node tests/responsible-gaming.test.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const mongoose = require('mongoose');

const BACKEND = path.join(__dirname, '..');
const PORT = 3119;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_responsible-gaming.server.log');
const ADMIN_TOKEN = process.env.TEST_TOKEN_1;
const ADMIN_UID = process.env.TEST_UID_1;
const HOUR = 3600000, DAY = 24 * HOUR;

const stamp = String(Date.now());
const tag = 'RGT' + stamp;
const tagRe = new RegExp('^' + tag);
const P = name => tag + name;

let server = null;
let logFd = null;
let targetConfirmed = false;
let adminBefore;
let settingsBefore = null;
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
const as = uid => (method, urlPath, body) => call(method, 'SYNTH_TOKEN_' + uid, urlPath, body);
const show = r => r.status + ' ' + JSON.stringify(r.body).slice(0, 260);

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

// A bet, tried again while the round is locked or changing, for up to 45s.
async function betWhenOpen(uid, body) {
    const deadline = Date.now() + 45000;
    let r;
    while (Date.now() < deadline) {
        r = await as(uid)('POST', '/bet', body);
        const err = (r.body && r.body.error) || '';
        if (!(r.status === 400 && /^(Locked|Game not ready)$/.test(err)) && r.status !== 503) return r;
        await sleep(700);
    }
    return r;
}

// ---------------------------------------------------------------------------
// Part 1: the rules, no server
// ---------------------------------------------------------------------------
function partOne(rg) {
    const now = new Date('2026-12-31T10:00:00Z');
    const later = ms => new Date(now.getTime() + ms);

    console.log('\n  [1] Limits: lower at once, raise after 24 hours');
    let s = {};
    let p = rg.planLimitChange(s, { daily: 500000 }, now);
    check('a first limit applies at once', p.limits.daily === 500000 && p.changes[0].when === 'now' && Object.keys(p.pending).length === 0, JSON.stringify(p));
    s = { limits: p.limits, pending: p.pending };
    p = rg.planLimitChange(s, { daily: 2000000 }, now);
    check('a raise waits 24 hours', p.limits.daily === 500000 && p.pending.daily.value === 2000000 && p.pending.daily.effectiveAt.getTime() === later(DAY).getTime() && p.changes[0].when === 'later', JSON.stringify(p));
    s = { limits: p.limits, pending: p.pending };
    check('before 24 hours the old limit holds', rg.effectiveLimits(s, later(DAY - 1000)).daily === 500000);
    check('after 24 hours the raise holds', rg.effectiveLimits(s, later(DAY)).daily === 2000000);
    check('the waiting raise is listed', rg.pendingChanges(s, now).length === 1 && rg.pendingChanges(s, later(DAY)).length === 0);
    p = rg.planLimitChange(s, { daily: 2000000 }, now);
    check('asking again for the waiting value changes nothing', p.changes.length === 0 && p.pending.daily.value === 2000000, JSON.stringify(p.changes));
    p = rg.planLimitChange(s, { daily: 500000 }, now);
    check('asking for the limit in force cancels the raise', p.changes[0].when === 'cancelled' && !p.pending.daily && p.limits.daily === 500000, JSON.stringify(p));
    p = rg.planLimitChange(s, { daily: 300000 }, now);
    check('lowering applies at once and drops the raise', p.limits.daily === 300000 && !p.pending.daily && p.changes[0].when === 'now', JSON.stringify(p));
    p = rg.planLimitChange(s, { daily: null }, now);
    check('removing a limit waits 24 hours', p.limits.daily === 500000 && p.pending.daily.value === null && p.changes[0].when === 'later', JSON.stringify(p));
    check('a removal in force means no limit', rg.effectiveLimits({ limits: p.limits, pending: p.pending }, later(DAY)).daily === null);
    p = rg.planLimitChange({}, { weekly: 1000000 }, now);
    check('a period left out is untouched', p.limits.daily === null && p.limits.monthly === null && p.limits.weekly === 1000000);

    console.log('\n  [2] Deposits against the limits');
    const lim = { daily: 500000, weekly: null, monthly: 3000000 };
    check('a deposit within every limit is allowed', rg.depositRefusal(lim, { daily: 100000, weekly: 0, monthly: 100000 }, 400000) === null);
    let r = rg.depositRefusal(lim, { daily: 400000, weekly: 0, monthly: 400000 }, 200000);
    check('over the daily limit: refused, with what is left', r && r.period === 'daily' && r.remaining === 100000 && /up to ₦1,000 now/.test(r.message), JSON.stringify(r));
    r = rg.depositRefusal(lim, { daily: 500000, weekly: 0, monthly: 500000 }, 10000);
    check('at the limit: refused as reached', r && r.remaining === 0 && /reached your deposit limit of ₦5,000 for 24 hours/.test(r.message), JSON.stringify(r));
    r = rg.depositRefusal(lim, { daily: 0, weekly: 0, monthly: 2950000 }, 100000);
    check('the monthly limit counts too', r && r.period === 'monthly', JSON.stringify(r));

    console.log('\n  [3] Breaks and self-exclusion');
    let e = rg.planExclusion({}, { kind: 'break', days: 7 }, now);
    check('a 7-day break', e.set && e.set['rg.excludedUntil'].getTime() === later(7 * DAY).getTime() && e.set['rg.exclusionKind'] === 'break', JSON.stringify(e));
    const onBreak = { excludedUntil: later(7 * DAY), exclusionKind: 'break', exclusionStartedAt: now };
    e = rg.planExclusion(onBreak, { kind: 'break', days: 1 }, now);
    check('a shorter break never shortens one running', e.set['rg.excludedUntil'].getTime() === later(7 * DAY).getTime(), JSON.stringify(e));
    e = rg.planExclusion(onBreak, { kind: 'break', days: 30 }, now);
    check('a longer one lengthens it', e.set['rg.excludedUntil'].getTime() === later(30 * DAY).getTime());
    const excluded = { excludedUntil: later(180 * DAY), exclusionKind: 'self_exclusion', exclusionStartedAt: now };
    e = rg.planExclusion(excluded, { kind: 'break', days: 7 }, now);
    check('a self-exclusion stays one under a break', e.set['rg.exclusionKind'] === 'self_exclusion' && e.set['rg.excludedUntil'].getTime() === later(180 * DAY).getTime());
    check('permanent self-exclusion', rg.planExclusion({}, { kind: 'self_exclusion', permanent: true }, now).set['rg.excludedPermanently'] === true);
    check('nothing after permanent', /already excluded yourself permanently/.test(rg.planExclusion({ excludedPermanently: true }, { kind: 'break', days: 7 }, now).error || ''));
    check('a break cannot be permanent', /Only self-exclusion/.test(rg.planExclusion({}, { kind: 'break', permanent: true }, now).error || ''));
    check('only the lengths offered', !!rg.planExclusion({}, { kind: 'break', days: 5 }, now).error && !!rg.planExclusion({}, { kind: 'self_exclusion', days: 7 }, now).error);
    const st = rg.exclusionState(onBreak, now);
    check('a running break is reported', st && st.kind === 'break' && !st.permanent);
    check('an ended break is not', rg.exclusionState(onBreak, later(8 * DAY)) === null);
    check('the message gives the end in Lagos time and says withdrawals work', /taking a break from playing until .*2027.*Lagos time.*still withdraw/.test(rg.exclusionMessage(st)), rg.exclusionMessage(st));
    check('no break: no message', rg.exclusionMessage(rg.exclusionState({}, now)) === null);
}

// ---------------------------------------------------------------------------
// Part 2: through the server
// ---------------------------------------------------------------------------
async function partTwo(rg) {
    const { User, Transaction, Bet, Config } = require('../models');
    const db = mongoose.connection.db;
    const A = P('a'), B = P('b'), C = P('c'), D = P('d');
    const credit = (uid, naira) => as(uid)('POST', '/test/credit-deposit', { userId: uid, amount: naira * 100, reference: P('dep_' + uid + '_' + Math.random().toString(36).slice(2)) });
    const userDoc = uid => User.findOne({ userId: uid }).lean();
    const deposit = (uid, naira) => as(uid)('POST', '/initialize-payment', { email: uid.toLowerCase() + '@example.com', amount: naira });

    for (const uid of [A, B, C, D]) {
        const r = await as(uid)('GET', '/game-state');
        if (r.status !== 200) throw new Error('could not create ' + uid + ': ' + show(r));
    }

    console.log('\n  [4] Settings start empty');
    let g = await as(A)('GET', '/responsible-gaming');
    const d0 = g.body.data || {};
    check('no limits, no break, reminder off, not confirmed', g.status === 200 && d0.limits && d0.limits.daily === null && d0.limits.weekly === null && d0.limits.monthly === null
        && d0.exclusion === null && d0.reminderMinutes === 0 && d0.adultConfirmed === false && Array.isArray(d0.pending) && d0.pending.length === 0, show(g));
    check('the choices offered', JSON.stringify(d0.options && d0.options.breakDays) === '[1,7,30]' && JSON.stringify(d0.options.exclusionDays) === '[180,365]', JSON.stringify(d0.options));

    console.log('\n  [5] A daily deposit limit');
    let r = await as(A)('POST', '/responsible-gaming/limits', { daily: 5000 });
    check('saved at once', r.status === 200 && r.body.data.state.limits.daily === 5000 && /daily limit is now ₦5,000/.test(r.body.data.messages[0]), show(r));
    check('stored in kobo', (await userDoc(A)).rg.limits.daily === 500000);
    r = await credit(A, 4000);
    check('a ₦4,000 deposit arrives (test hook, no Paystack)', r.status === 200, show(r));
    g = await as(A)('GET', '/responsible-gaming');
    check('used today: ₦4,000', g.body.data.used.daily === 4000 && g.body.data.used.monthly === 4000, JSON.stringify(g.body.data.used));
    r = await deposit(A, 2000);
    check('a ₦2,000 deposit is refused before Paystack', r.status === 400 && r.body.reason === 'deposit_limit' && r.body.period === 'daily' && r.body.remaining === 1000 && /up to ₦1,000 now/.test(r.body.error || ''), show(r));
    check('₦1,000 would be allowed (checked without Paystack)', (await rg.depositCheck(A, 100000)) === null);

    console.log('\n  [6] Raising it waits 24 hours');
    r = await as(A)('POST', '/responsible-gaming/limits', { daily: 20000 });
    const st = r.body.data && r.body.data.state;
    check('the old limit holds, the raise waits', r.status === 200 && st.limits.daily === 5000 && st.pending.length === 1 && st.pending[0].value === 20000
        && Math.abs(new Date(st.pending[0].effectiveAt).getTime() - (Date.now() + DAY)) < 120000 && /changes to ₦20,000 on/.test(r.body.data.messages[0]), show(r));
    r = await deposit(A, 2000);
    check('still refused meanwhile', r.status === 400 && r.body.reason === 'deposit_limit', show(r));
    await User.updateOne({ userId: A }, { $set: { 'rg.pending.daily.effectiveAt': new Date(Date.now() - 1000) } });
    g = await as(A)('GET', '/responsible-gaming');
    check('24 hours on, the new limit is in force', g.body.data.limits.daily === 20000 && g.body.data.pending.length === 0, JSON.stringify(g.body.data.limits));
    check('and ₦2,000 fits (checked without Paystack)', (await rg.depositCheck(A, 200000)) === null);

    console.log('\n  [7] Bad requests');
    for (const [label, body] of [['a number as text', { daily: '5000' }], ['below ₦100', { daily: 50 }], ['nothing', {}], ['an unknown period', { yearly: 5000 }]]) {
        r = await as(A)('POST', '/responsible-gaming/limits', body);
        check('refused: ' + label, r.status === 400, show(r));
    }
    r = await as(A)('POST', '/responsible-gaming/reminder', { minutes: 45 });
    check('refused: a reminder time not offered', r.status === 400, show(r));

    console.log('\n  [8] A 7-day break stops bets, the daily free bet and deposits');
    r = await as(A)('POST', '/responsible-gaming/break', { kind: 'break', days: 7 });
    check('refused without the confirmation', r.status === 400, show(r));
    r = await as(A)('POST', '/responsible-gaming/break', { kind: 'break', days: 7, confirm: true });
    check('started', r.status === 200 && /taking a break from playing until/.test(r.body.data.message) && r.body.data.state.exclusion.kind === 'break', show(r));
    const untilA = new Date((await userDoc(A)).rg.excludedUntil).getTime();
    check('ends in 7 days', Math.abs(untilA - (Date.now() + 7 * DAY)) < 120000, new Date(untilA).toISOString());
    const balBefore = (await userDoc(A)).balance;
    r = await betWhenOpen(A, { color: 'green', amount: 100 });
    check('a bet is refused, saying why', r.status === 400 && /taking a break/.test(r.body.error || ''), show(r));
    check('nothing was taken', (await userDoc(A)).balance === balBefore && (await Bet.countDocuments({ userId: A })) === 0);
    r = await as(A)('POST', '/claim-bonus', {});
    check('the daily free bet is refused, saying why', r.status === 400 && /taking a break/.test(r.body.error || ''), show(r));
    r = await deposit(A, 100);
    check('a deposit is refused before Paystack', r.status === 403 && r.body.reason === 'exclusion' && /still withdraw/.test(r.body.error || ''), show(r));
    r = await as(A)('POST', '/responsible-gaming/break', { kind: 'break', days: 1, confirm: true });
    check('asking for 1 day does not shorten it', r.status === 200 && new Date((await userDoc(A)).rg.excludedUntil).getTime() === untilA, show(r));
    r = await as(A)('POST', '/responsible-gaming/limits', { daily: 1000 });
    check('limits can still be lowered on a break', r.status === 200 && r.body.data.state.limits.daily === 1000, show(r));

    console.log('\n  [9] Permanent self-exclusion');
    r = await as(B)('POST', '/responsible-gaming/break', { kind: 'self_exclusion', permanent: true, confirm: true });
    check('started', r.status === 200 && /excluded yourself from playing ColorPool/.test(r.body.data.message) && r.body.data.state.exclusion.permanent === true, show(r));
    r = await as(B)('POST', '/responsible-gaming/break', { kind: 'break', days: 30, confirm: true });
    check('nothing can replace it', r.status === 400 && /already excluded yourself permanently/.test(r.body.error || ''), show(r));
    r = await as(B)('POST', '/responsible-gaming/break', { kind: 'break', permanent: true, confirm: true });
    check('a break cannot be permanent', r.status === 400, show(r));
    r = await as(B)('POST', '/responsible-gaming/break', { kind: 'break', days: 5, confirm: true });
    check('only the lengths offered', r.status === 400, show(r));
    await credit(B, 500);
    r = await betWhenOpen(B, { color: 'blue', amount: 100 });
    check('a bet is refused', r.status === 400 && /excluded yourself/.test(r.body.error || ''), show(r));

    console.log('\n  [10] Players with no settings, and an ended break, bet as before');
    await credit(C, 1000);
    await User.updateOne({ userId: C }, { $set: { 'rg.excludedUntil': new Date(Date.now() - 60000), 'rg.exclusionKind': 'break' } });
    r = await betWhenOpen(C, { color: 'purple', amount: 100 });
    check('an ended break: the bet goes through', r.status === 200 && r.body.success === true, show(r));
    await credit(D, 1000);
    await db.collection('users').updateOne({ userId: D }, { $unset: { rg: '' } });
    check('a player stored before this release has no settings', !(await db.collection('users').findOne({ userId: D })).rg);
    r = await betWhenOpen(D, { color: 'green', amount: 100 });
    check('and bets as before', r.status === 200 && r.body.success === true, show(r));
    r = await as(D)('GET', '/responsible-gaming');
    check('and gets empty settings', r.status === 200 && r.body.data.exclusion === null && r.body.data.limits.daily === null, show(r));

    console.log('\n  [11] Session reminder and 18+');
    r = await as(C)('POST', '/responsible-gaming/reminder', { minutes: 30 });
    check('reminder saved', r.status === 200 && (await as(C)('GET', '/responsible-gaming')).body.data.reminderMinutes === 30, show(r));
    r = await as(C)('POST', '/responsible-gaming/confirm-age', {});
    const firstAt = (await userDoc(C)).rg.adultConfirmedAt;
    check('18+ recorded', r.status === 200 && !!firstAt && (await as(C)('GET', '/responsible-gaming')).body.data.adultConfirmed === true, show(r));
    await sleep(50);
    await as(C)('POST', '/responsible-gaming/confirm-age', {});
    check('the first confirmation is kept', new Date((await userDoc(C)).rg.adultConfirmedAt).getTime() === new Date(firstAt).getTime());

    console.log('\n  [12] Payout notice and the Paystack Starter limit counter');
    const configs = db.collection('configs');
    settingsBefore = await configs.find({ key: { $in: ['payout_notice', 'paystack_starter_limit'] } }).toArray();
    check('both settings exist after startup', settingsBefore.length === 2, settingsBefore.map(s => s.key).join(','));
    r = await as(A)('GET', '/payout/info');
    const noticeNow = (settingsBefore.find(s => s.key === 'payout_notice') || {}).value;
    check('players see the notice', r.status === 200 && r.body.data.notice === noticeNow, show(r));
    r = await as(A)('GET', '/admin/payout-settings');
    check('players cannot read the admin view', r.status === 401 || r.status === 403, show(r));
    r = await asAdmin('GET', '/admin/payout-settings');
    const agg = await Transaction.aggregate([{ $match: { status: 'success', type: 'deposit' } }, { $group: { _id: null, t: { $sum: '$amount' }, n: { $sum: 1 } } }]);
    const expected = ((agg[0] && agg[0].t) || 0) / 100;
    const a1 = r.body.data || {};
    check('admin view: collected is every successful deposit', r.status === 200 && a1.collected === expected && a1.depositCount === ((agg[0] && agg[0].n) || 0), show(r) + ' expected ' + expected);
    const limitNow = (settingsBefore.find(s => s.key === 'paystack_starter_limit') || {}).value;
    check('admin view: the limit, percent and level', a1.starterLimit === limitNow && (limitNow > 0 ? typeof a1.percent === 'number' && ['ok', 'warning', 'danger'].includes(a1.level) : a1.level === 'off'), JSON.stringify(a1));
    const tiny = Math.max(1, Math.floor(expected / 0.95));
    r = await asAdmin('POST', '/admin/payout-settings', { starterLimit: tiny, payoutNotice: '  Paid within 48 hours (test)  ' });
    check('saved: a limit just above collected shows danger', r.status === 200 && r.body.data.starterLimit === tiny && r.body.data.level === 'danger', show(r));
    r = await as(A)('GET', '/payout/info');
    check('the new notice reaches players at once, trimmed', r.body.data && r.body.data.notice === 'Paid within 48 hours (test)', show(r));
    r = await asAdmin('POST', '/admin/payout-settings', { starterLimit: 0 });
    check('0 turns the counter off', r.status === 200 && r.body.data.level === 'off' && r.body.data.percent === null, show(r));
    for (const [label, body] of [['nothing', {}], ['a short notice', { payoutNotice: 'abc' }], ['a negative limit', { starterLimit: -5 }], ['a limit as text', { starterLimit: '100' }]]) {
        r = await asAdmin('POST', '/admin/payout-settings', body);
        check('refused: ' + label, r.status === 400, show(r));
    }
    r = await as(A)('POST', '/admin/payout-settings', { starterLimit: 5 });
    check('players cannot change them', r.status === 401 || r.status === 403, show(r));

    console.log('\n  [13] The payout queue: approved, not paid, oldest first');
    const mk = (uid, minsAgo, state, status = 'processing') => ({
        userId: uid, type: 'withdrawal', amount: -250000, status, balanceAfter: 0, createdAt: new Date(Date.now() - minsAgo * 60000),
        bankDetails: { accountNumber: '00' + stamp.slice(-8), bankName: 'Test Bank', bankCode: '058', accountName: 'TEST PLAYER', nameCheck: 'match' },
        bankPayout: { state, v: 1, updatedAt: new Date(), history: [] }
    });
    const made = await Transaction.insertMany([mk(A, 30, 'not_sent'), mk(B, 90, 'failed'), mk(C, 60, 'needs_otp'), mk(D, 10, 'paid', 'success')]);
    r = await asAdmin('GET', '/admin/withdrawals?status=to_pay&sort=oldest&limit=100');
    const mine = (r.body.data || []).filter(t => tagRe.test(t.userId)).map(t => t.userId);
    check('only those that can be paid by hand, oldest first', r.status === 200 && JSON.stringify(mine) === JSON.stringify([B, A]), show(r).slice(0, 120) + ' mine=' + JSON.stringify(mine));
    const ages = (r.body.data || []).map(t => new Date(t.createdAt).getTime());
    check('the whole list is oldest first', ages.every((t, i) => i === 0 || ages[i - 1] <= t));
    const toPayNow = await Transaction.countDocuments({ type: 'withdrawal', status: 'processing', 'bankPayout.state': { $in: ['not_sent', 'failed'] } });
    check('the count for the button', r.body.counts && r.body.counts.to_pay === toPayNow && toPayNow >= 2, JSON.stringify(r.body.counts));
    check('each with the bank details to pay', (r.body.data || []).filter(t => tagRe.test(t.userId)).every(t => t.bankDetails && t.bankDetails.accountNumber && t.bankDetails.accountName));
    r = await asAdmin('GET', '/admin/withdrawals?status=processing&limit=100');
    const all = (r.body.data || []).map(t => new Date(t.createdAt).getTime());
    check('other lists stay newest first', all.every((t, i) => i === 0 || all[i - 1] >= t));
    await Transaction.deleteMany({ _id: { $in: made.map(t => t._id) } });
}

async function main() {
    const rg = require('../utils/responsibleGaming');
    partOne(rg);

    if (!ADMIN_TOKEN || !ADMIN_UID) throw new Error('TEST_TOKEN_1 and TEST_UID_1 must be set in .env');
    try { await fetch(BASE + '/health'); throw new Error('something is already listening on port ' + PORT); }
    catch (e) { if (/already listening/.test(e.message)) throw e; }
    await mongoose.connect(process.env.MONGO_URI);
    const db = mongoose.connection.db;
    const host = mongoose.connection.host;
    if (db.databaseName !== 'colorpool_test' || !['127.0.0.1', 'localhost'].includes(host)) {
        throw new Error('Refusing to run: this test writes players and must target colorpool_test on localhost, not ' + db.databaseName + ' on ' + host);
    }
    targetConfirmed = true;
    console.log('\n  Target: ' + db.databaseName + ' on ' + host + ', players ' + tag + '*');
    const { User } = require('../models');
    adminBefore = await User.findOne({ userId: ADMIN_UID }).select('isAdmin').lean();
    await User.updateOne({ userId: ADMIN_UID }, { $set: { isAdmin: true } }, { upsert: true });

    logFd = fs.openSync(LOG, 'w');
    server = spawn(process.execPath, ['-r', path.join(__dirname, 'notifications-stub.preload.cjs'), 'index.js'], {
        cwd: BACKEND,
        // A made-up Paystack key: nothing here may ever use a real one.
        env: { ...process.env, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', PORT: String(PORT), PAYSTACK_SECRET_KEY: 'local_rg_tests_only_not_a_key' },
        stdio: ['ignore', logFd, logFd]
    });
    await waitForServer();
    await partTwo(rg);
}

async function cleanup() {
    if (server) { server.kill(); await sleep(500); }
    if (logFd !== null) { try { fs.closeSync(logFd); } catch (e) { /* closed */ } }
    if (!targetConfirmed) return;
    const db = mongoose.connection.db;
    try {
        const users = db.collection('users');
        await Promise.all([
            users.deleteMany({ userId: tagRe }),
            db.collection('transactions').deleteMany({ userId: tagRe }),
            db.collection('bets').deleteMany({ userId: tagRe }),
            db.collection('test_notifications').deleteMany({ uid: tagRe }),
            db.collection('bonuses').deleteMany({ userId: tagRe }),
            db.collection('referralhistories').deleteMany({ referredUserId: tagRe })
        ]);
        if (settingsBefore) {
            const configs = db.collection('configs');
            for (const s of settingsBefore) await configs.updateOne({ key: s.key }, { $set: { value: s.value } });
        }
        if (adminBefore !== undefined) {
            if (adminBefore === null) await users.deleteOne({ userId: ADMIN_UID });
            else await users.updateOne({ userId: ADMIN_UID }, { $set: { isAdmin: adminBefore.isAdmin === true } });
        }
        const left = await users.countDocuments({ userId: tagRe }) + await db.collection('transactions').countDocuments({ userId: tagRe });
        console.log('\n  Cleanup: ' + (left === 0 ? 'everything this run made is gone' : left + ' documents left behind'));
    } catch (e) {
        console.log('\n  Cleanup failed: ' + e.message);
        failures++;
    }
}

main()
    .catch(e => { failures++; console.log('\n  ERROR  ' + e.message); })
    .finally(async () => {
        await cleanup();
        await mongoose.disconnect().catch(() => {});
        console.log('\n  ' + (failures === 0 ? 'ALL PASSED' : failures + ' FAILED') + '\n');
        process.exit(failures === 0 ? 0 : 1);
    });
