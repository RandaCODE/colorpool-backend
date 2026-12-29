/**
 * PROMOTIONS: the first deposit free bet and the weekly leaderboard
 * (utils/promotions.js)
 *
 * Starts a throwaway copy of the server on port 3118 against colorpool_test,
 * with notifications going to colorpool_test.test_notifications
 * (tests/notifications-stub.preload.cjs). Deposits go through
 * POST /test/credit-deposit, the same code a payment Paystack confirmed goes
 * through. The leaderboard is counted and awarded in this process too, for a
 * week in 2030 that no other test writes bets into, so other runs' bets cannot
 * change the result. Signs in as admin with TEST_TOKEN_1, marking TEST_UID_1
 * as an admin for the run and putting it back afterwards. The promotion
 * settings are put back as they were, and every document it made is deleted;
 * the database is not dropped.
 *
 *     node tests/promotions.test.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
const promotions = require('../utils/promotions');

const BACKEND = path.join(__dirname, '..');
const PORT = 3118;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_promotions.server.log');
const ADMIN_TOKEN = process.env.TEST_TOKEN_1;
const ADMIN_UID = process.env.TEST_UID_1;
const DAY = 86400000;
const WEEK = 7 * DAY;

const stamp = String(Date.now());
const tag = 'PRM' + stamp;
const tagRe = new RegExp('^' + tag);
const SETTING_KEYS = [...Object.keys(promotions.DEFAULTS), promotions.STARTED_AT_KEY];

// Monday 7 January 2030, 00:00 in Nigeria (23:00 UTC the day before), and the
// three weeks after it. Only this test writes bets into them.
const W1 = new Date(Date.UTC(2030, 0, 6, 23, 0, 0));
const W2 = new Date(W1.getTime() + WEEK);
const W3 = new Date(W1.getTime() + 2 * WEEK);
const W4 = new Date(W1.getTime() + 3 * WEEK);
const TEST_WEEKS = [W1, W2, W3, W4].map(promotions.weekIdFor);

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
const show = r => r.status + ' ' + JSON.stringify(r.body).slice(0, 300);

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

async function main() {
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
    console.log('\n  Target: ' + db.databaseName + ' on ' + host + ', records ' + tag + '*');
    const { User, Bet, Transaction, Bonus, Config, LeaderboardAward } = require('../models');
    await LeaderboardAward.init();
    await Bet.init();

    // Put back exactly, at the end.
    settingsBefore = await Config.find({ key: { $in: SETTING_KEYS } }).lean();
    await LeaderboardAward.deleteMany({ weekId: { $in: TEST_WEEKS } });
    adminBefore = await User.findOne({ userId: ADMIN_UID }).select('isAdmin').lean();
    await User.updateOne({ userId: ADMIN_UID }, { $set: { isAdmin: true } }, { upsert: true });

    logFd = fs.openSync(LOG, 'w');
    server = spawn(process.execPath, ['-r', path.join(__dirname, 'notifications-stub.preload.cjs'), 'index.js'], {
        cwd: BACKEND,
        env: { ...process.env, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', PORT: String(PORT) },
        stdio: ['ignore', logFd, logFd]
    });
    await waitForServer();

    const userDoc = uid => User.findOne({ userId: uid }).lean();
    const freeBetTxs = (uid, promo) => Transaction.find({ userId: uid, type: 'free_bet', ...(promo ? { promo } : {}) }).lean();
    const notes = db.collection('test_notifications');
    const deposit = (uid, naira, ref) => asAdmin('POST', '/test/credit-deposit', { userId: uid, amount: naira * 100, reference: ref || (tag + '_dep_' + uid + '_' + naira + '_' + Math.random().toString(36).slice(2, 8)) });
    const newPlayer = async suffix => {
        const uid = tag + suffix;
        const r = await as(uid)('GET', '/game-state');
        if (r.status !== 200) throw new Error('could not create ' + uid + ': ' + show(r));
        return uid;
    };
    const setPromos = body => asAdmin('POST', '/admin/promotions', body);
    const approved = {
        firstDeposit: { enabled: true, percent: 100, max: 1000, minDeposit: 1000 },
        leaderboard: { enabled: true, minStake: 100, prizes: [2000, 1000, 500, 300, 200] }
    };

    console.log('\n  [1] Admin settings: only for admins, checked, saved in kobo');
    const pNo = await newPlayer('nobody');
    const r1a = await as(pNo)('GET', '/admin/promotions');
    // 401 here: in tests the admin check knows only TEST_TOKEN_1 and _2 (as in admin-money.test.js).
    check('a player is refused', r1a.status === 401 || r1a.status === 403, show(r1a));
    const r1a2 = await as(pNo)('POST', '/admin/promotions', { firstDeposit: { enabled: false } });
    check('a player cannot change the settings', r1a2.status === 401 || r1a2.status === 403, show(r1a2));
    const r1b = await setPromos({ firstDeposit: { percent: 0 } });
    check('a percentage of 0 is refused', r1b.status === 400, show(r1b));
    const r1c = await setPromos({ leaderboard: { prizes: [] } });
    check('an empty prize list is refused', r1c.status === 400, show(r1c));
    const r1d = await setPromos({ something: true });
    check('an unknown setting is refused', r1d.status === 400, show(r1d));
    const r1e = await setPromos(approved);
    check('the approved settings are accepted', r1e.status === 200 && r1e.body.success === true, show(r1e));
    const stored = new Map((await Config.find({ key: { $in: Object.keys(promotions.DEFAULTS) } }).lean()).map(c => [c.key, c.value]));
    check('stored in kobo', stored.get('first_deposit_free_bet_max') === 100000 && stored.get('first_deposit_free_bet_min_deposit') === 100000
        && stored.get('leaderboard_min_stake') === 10000 && JSON.stringify(stored.get('leaderboard_prizes')) === '[200000,100000,50000,30000,20000]',
        JSON.stringify([...stored]));
    const s1 = (r1e.body.data || {}).settings || {};
    check('reply shows them in naira', s1.firstDeposit && s1.firstDeposit.max === 1000 && s1.leaderboard && s1.leaderboard.minStake === 100
        && JSON.stringify(s1.leaderboard.prizes) === '[2000,1000,500,300,200]', JSON.stringify(s1));
    const r1f = await asAdmin('GET', '/admin/promotions');
    check('GET gives the same settings', r1f.status === 200 && JSON.stringify(r1f.body.data.settings) === JSON.stringify(s1), show(r1f));

    console.log('\n  [2] A setting that cannot be used falls back to its default');
    await Config.updateOne({ key: 'first_deposit_free_bet_max' }, { $set: { value: 'lots' } });
    const s2 = await promotions.settings();
    check('max falls back to N1,000', s2.firstDeposit.max === promotions.DEFAULTS.first_deposit_free_bet_max, s2.firstDeposit.max);
    await Config.updateOne({ key: 'first_deposit_free_bet_max' }, { $set: { value: 100000 } });

    console.log('\n  [3] First deposit of N2,000: a N1,000 free bet (the maximum)');
    const pA = await newPlayer('a');
    const offerA = await as(pA)('GET', '/promotions');
    const oA = (offerA.body.data || {}).firstDeposit || {};
    check('offered before the deposit', offerA.status === 200 && oA.available === true && oA.percent === 100 && oA.max === 1000 && oA.minDeposit === 1000 && oA.expiryDays > 0, show(offerA));
    const bcA = await as(pA)('GET', '/bonuses/active');
    const bcItemsA = (bcA.body.data || []);
    const fdItem = bcItemsA.find(b => /first deposit/i.test(b.title || ''));
    check('bonus centre: the free bet offer, not the old N5,000 bonus', fdItem && fdItem.type === 'FIRST_DEPOSIT_FREE_BET' && fdItem.amount === 1000 && /free bet/i.test(fdItem.description) && !bcItemsA.some(b => b.type === 'FIRST_DEPOSIT_BONUS'),
        JSON.stringify(bcItemsA.map(b => [b.type, b.amount])));
    const a0 = await userDoc(pA);
    const dA = await deposit(pA, 2000);
    const a1 = await userDoc(pA);
    check('deposit accepted', dA.status === 200, show(dA));
    check('cash +N2,000', a1.balance === a0.balance + 200000, a0.balance + ' -> ' + a1.balance);
    check('free bet +N1,000', a1.freeBetBalance === (a0.freeBetBalance || 0) + 100000, a1.freeBetBalance);
    check('free bet usable for days', a1.freeBetExpiresAt && new Date(a1.freeBetExpiresAt).getTime() > Date.now() + 6 * DAY, a1.freeBetExpiresAt);
    check('bonus wallet unchanged (no cash-like bonus)', (a1.bonusWallet || 0) === (a0.bonusWallet || 0), a0.bonusWallet + ' -> ' + a1.bonusWallet);
    check('no First Deposit Bonus record', !(await Bonus.exists({ userId: pA, bonusType: 'FIRST_DEPOSIT_BONUS' })));
    const fA = await freeBetTxs(pA, 'first_deposit');
    check('one free_bet record marked first_deposit', fA.length === 1 && fA[0].amount === 100000 && fA[0].isFreeBet === true && fA[0].balanceAfter === a1.balance,
        JSON.stringify(fA.map(t => [t.amount, t.isFreeBet, t.balanceAfter])));
    const noteA = await waitFor(() => notes.findOne({ uid: pA, title: 'First Deposit Free Bet 🎁' }));
    check('message says free bet, N1,000, stake not returned', noteA && /₦1,000 free bet/.test(noteA.body) && /free stake is not returned/.test(noteA.body), noteA ? noteA.body : 'none');
    const offerA2 = await as(pA)('GET', '/promotions');
    check('no longer offered', offerA2.status === 200 && offerA2.body.data.firstDeposit.available === false, show(offerA2));
    const bcA2 = await as(pA)('GET', '/bonuses/active');
    check('bonus centre no longer offers it', !(bcA2.body.data || []).some(b => /first deposit/i.test(b.title || '')), JSON.stringify((bcA2.body.data || []).map(b => b.type)));

    console.log('\n  [4] The same payment again, and a second deposit');
    const refA = tag + '_dep_replay';
    const pR = await newPlayer('r');
    await deposit(pR, 1500, refA);
    const r4a = await userDoc(pR);
    const again = await deposit(pR, 1500, refA);
    const r4b = await userDoc(pR);
    check('replay accepted without crediting again', again.status === 200 && r4b.balance === r4a.balance, show(again) + ' ' + r4a.balance + ' -> ' + r4b.balance);
    check('replay: no second free bet', r4b.freeBetBalance === r4a.freeBetBalance && (await freeBetTxs(pR, 'first_deposit')).length === 1, r4b.freeBetBalance);
    check('first deposit of N1,500 gave N1,000 (the maximum)', (await freeBetTxs(pR, 'first_deposit'))[0].amount === 100000);
    await deposit(pR, 5000);
    const r4c = await userDoc(pR);
    check('second deposit: no free bet', r4c.freeBetBalance === r4b.freeBetBalance && (await freeBetTxs(pR, 'first_deposit')).length === 1, r4c.freeBetBalance);

    console.log('\n  [5] A first deposit below the minimum earns nothing, ever');
    const pB = await newPlayer('b');
    const b0 = await userDoc(pB);
    await deposit(pB, 600);
    const b1 = await userDoc(pB);
    check('N600: cash credited, no free bet', b1.balance === b0.balance + 60000 && (b1.freeBetBalance || 0) === (b0.freeBetBalance || 0), JSON.stringify([b1.balance, b1.freeBetBalance]));
    await deposit(pB, 3000);
    check('a later N3,000 deposit is not a first deposit', (await freeBetTxs(pB, 'first_deposit')).length === 0);

    console.log('\n  [6] Percentage below 100');
    await setPromos({ firstDeposit: { percent: 50 } });
    const pC = await newPlayer('c');
    await deposit(pC, 1500);
    const fC = await freeBetTxs(pC, 'first_deposit');
    check('50% of N1,500 = N750', fC.length === 1 && fC[0].amount === 75000, JSON.stringify(fC.map(t => t.amount)));
    await setPromos({ firstDeposit: { percent: 100 } });

    console.log('\n  [7] Switched off');
    await setPromos({ firstDeposit: { enabled: false } });
    const pD = await newPlayer('d');
    const offerD = await as(pD)('GET', '/promotions');
    check('not offered', offerD.status === 200 && offerD.body.data.firstDeposit.available === false, show(offerD));
    const bcD = await as(pD)('GET', '/bonuses/active');
    check('not in the bonus centre', !(bcD.body.data || []).some(b => /first deposit/i.test(b.title || '')), JSON.stringify((bcD.body.data || []).map(b => b.type)));
    await deposit(pD, 5000);
    check('no free bet', (await freeBetTxs(pD, 'first_deposit')).length === 0);
    await setPromos({ firstDeposit: { enabled: true } });

    console.log('\n  [8] Admin cost figures');
    const r8 = await asAdmin('GET', '/admin/promotions');
    const fd = (r8.body.data || {}).firstDeposit || {};
    const mine = await Transaction.aggregate([{ $match: { type: 'free_bet', promo: 'first_deposit' } }, { $group: { _id: null, n: { $sum: 1 }, t: { $sum: '$amount' } } }]);
    check('first deposit free bets given: count and total match the records', fd.allTime && fd.allTime.count === mine[0].n && fd.allTime.total === mine[0].t / 100,
        JSON.stringify(fd) + ' vs ' + JSON.stringify(mine));

    console.log('\n  [9] Weeks run Monday to Monday, Nigeria time');
    const sunLate = Date.UTC(2026, 11, 27, 22, 59, 0);  // Sunday 23:59 in Lagos
    const monEarly = Date.UTC(2026, 11, 27, 23, 30, 0); // Monday 00:30 in Lagos
    check('Sunday 23:59 belongs to the week of 21 Dec', promotions.weekIdFor(promotions.weekStartFor(sunLate)) === '2026-12-21', promotions.weekIdFor(promotions.weekStartFor(sunLate)));
    check('Monday 00:30 starts the week of 28 Dec', promotions.weekIdFor(promotions.weekStartFor(monEarly)) === '2026-12-28', promotions.weekIdFor(promotions.weekStartFor(monEarly)));
    check('week start is 23:00 UTC on the Sunday', promotions.weekStartFor(monEarly).toISOString() === '2026-12-27T23:00:00.000Z', promotions.weekStartFor(monEarly).toISOString());
    check('the test week starts on its Monday', promotions.weekIdFor(W1) === '2030-01-07' && promotions.weekStartFor(W1.getTime() + 3 * DAY).getTime() === W1.getTime());

    console.log('\n  [10] Counting a week: rounds, not money');
    // The leaderboard counts from when it first ran; for this test, from before 2030.
    await Config.updateOne({ key: promotions.STARTED_AT_KEY }, { $set: { value: new Date(Date.UTC(2029, 0, 1)).toISOString() } }, { upsert: true });
    promotions._resetCaches();
    const lb = {};
    for (const k of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'adm', 'flg']) {
        lb[k] = tag + 'L' + k;
        await User.create({ userId: lb[k], email: lb[k] + '@test.local', isAdmin: k === 'adm', isFlagged: k === 'flg' });
    }
    const at = (week, h) => new Date(week.getTime() + h * 3600000);
    const bet = (uid, round, naira, h, extra = {}) => ({ userId: uid, username: 'name_' + uid.slice(-3), roundId: tag + round, color: 'green', amount: naira * 100, time: at(W1, h), ...extra });
    await Bet.insertMany([
        // p1: 3 rounds (two bets in r1 count once), one of them a big stake
        bet(lb.p1, 'r1', 100, 1), bet(lb.p1, 'r1', 500, 1.01), bet(lb.p1, 'r2', 50000, 2), bet(lb.p1, 'r3', 100, 3),
        // p2: 2 cash rounds and a free-bet round, which does not count
        bet(lb.p2, 'r1', 200, 1), bet(lb.p2, 'r2', 200, 2), bet(lb.p2, 'r4', 500, 4, { isFreeBet: true }),
        // p3: stakes under N100 never count
        bet(lb.p3, 'r1', 50, 1), bet(lb.p3, 'r2', 99, 2), bet(lb.p3, 'r3', 99.99, 3),
        // p4: 2 rounds like p2, but reached later
        bet(lb.p4, 'r5', 100, 5), bet(lb.p4, 'r6', 100, 6),
        // p5 and p6: one round each
        bet(lb.p5, 'r7', 100, 7), bet(lb.p6, 'r8', 100, 8),
        // admin and flagged accounts: many rounds, never ranked
        ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => bet(lb.adm, 'a' + i, 100, i)),
        ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => bet(lb.flg, 'f' + i, 100, i)),
        // the week after: does not count for this week
        { userId: lb.p6, username: 'name_' + lb.p6.slice(-3), roundId: tag + 'next', color: 'blue', amount: 100000, time: at(W2, 1) }
    ]);
    const midWeek = W1.getTime() + 3 * DAY;
    const st = await promotions.standings(W1, W2, 10000);
    const order = st.map(r => r.userId);
    const entriesOf = uid => (st.find(r => r.userId === uid) || {}).entries;
    check('p1 has 3 entries (a round counts once, money does not matter)', entriesOf(lb.p1) === 3, entriesOf(lb.p1));
    check('p2 has 2 entries (the free bet does not count)', entriesOf(lb.p2) === 2, entriesOf(lb.p2));
    check('p3 is not ranked (stakes under N100)', !order.includes(lb.p3), order.join(','));
    check('admin and flagged accounts are not ranked', !order.includes(lb.adm) && !order.includes(lb.flg), order.join(','));
    check('order: p1, p2, p4 (tie: p2 got there first), p5, p6', JSON.stringify(order) === JSON.stringify([lb.p1, lb.p2, lb.p4, lb.p5, lb.p6]), order.join(','));
    check('the next week\'s bet is not counted', entriesOf(lb.p6) === 1, entriesOf(lb.p6));
    const view = await promotions.leaderboardFor(lb.p4, midWeek);
    check('player view: week, prizes and their own place', view.enabled === true && view.weekId === '2030-01-07' && view.me.rank === 3 && view.me.entries === 2 && view.me.prize === 500
        && JSON.stringify(view.prizes) === '[2000,1000,500,300,200]' && view.minStake === 100, JSON.stringify({ weekId: view.weekId, me: view.me }));
    check('player view: top list has names, rounds and prizes, no account ids', view.top.length === 5 && view.top[0].name === 'name_' + lb.p1.slice(-3) && view.top[0].entries === 3 && view.top[0].prize === 2000
        && view.top.every(r => !('userId' in r)) && !JSON.stringify(view).includes(tag + 'L'), JSON.stringify(view.top));
    const viewNone = await promotions.leaderboardFor(lb.p3, midWeek);
    check('a player with no counted rounds has no place', viewNone.me.rank === null && viewNone.me.entries === 0, JSON.stringify(viewNone.me));

    console.log('\n  [11] Awarding a week: once, after it ends, as free bets');
    const early = await promotions.awardWeek(W1, W2.getTime() - 1000);
    check('not before the week ends', early.done === false && !(await LeaderboardAward.exists({ weekId: '2030-01-07' })), JSON.stringify(early));
    const before = {};
    for (const k of ['p1', 'p2', 'p4', 'p5', 'p6']) before[k] = await userDoc(lb[k]);
    // Two servers at once: exactly one of them pays.
    const [x1, x2] = await Promise.all([promotions.awardWeek(W1, W2.getTime() + 1000), promotions.awardWeek(W1, W2.getTime() + 1000)]);
    check('exactly one of two at once gives the prizes', [x1, x2].filter(x => x.done).length === 1, JSON.stringify([x1, x2]));
    const award = await LeaderboardAward.findOne({ weekId: '2030-01-07' }).lean();
    check('award recorded: 5 winners, N4,000 in all', award && award.status === 'paid' && award.winners.length === 5 && award.totalPrize === 400000,
        award ? JSON.stringify({ status: award.status, n: award.winners.length, total: award.totalPrize }) : 'none');
    check('winners in order with the right prizes', award && JSON.stringify(award.winners.map(w => [w.userId, w.prize])) === JSON.stringify([[lb.p1, 200000], [lb.p2, 100000], [lb.p4, 50000], [lb.p5, 30000], [lb.p6, 20000]]),
        award ? JSON.stringify(award.winners.map(w => [w.userId.slice(-3), w.prize])) : 'none');
    const prizes = { p1: 200000, p2: 100000, p4: 50000, p5: 30000, p6: 20000 };
    let paidRight = true; const paidDetail = [];
    for (const k of Object.keys(prizes)) {
        const u = await userDoc(lb[k]);
        const t = await freeBetTxs(lb[k], 'leaderboard');
        const ok = u.freeBetBalance === (before[k].freeBetBalance || 0) + prizes[k] && u.balance === before[k].balance && t.length === 1 && t[0].amount === prizes[k] && /1st|2nd|3rd|4th|5th/.test(t[0].description);
        if (!ok) { paidRight = false; paidDetail.push(k + ':' + u.freeBetBalance + '/' + u.balance + '/' + t.length); }
    }
    check('each winner got their free bet, and no cash', paidRight, paidDetail.join(' '));
    check('no prize for p3, admin or flagged', (await freeBetTxs(lb.p3, 'leaderboard')).length === 0 && (await freeBetTxs(lb.adm, 'leaderboard')).length === 0 && (await freeBetTxs(lb.flg, 'leaderboard')).length === 0);
    const again11 = await promotions.awardWeek(W1, W2.getTime() + DAY);
    check('a later attempt pays nothing more', again11.done === false && (await freeBetTxs(lb.p1, 'leaderboard')).length === 1, JSON.stringify(again11));
    const viewNext = await promotions.leaderboardFor(lb.p6, W2.getTime() + DAY);
    check('next week: last week\'s winners shown by name', viewNext.lastWeek && viewNext.lastWeek.weekId === '2030-01-07' && viewNext.lastWeek.winners.length === 5
        && viewNext.lastWeek.winners[0].prize === 2000 && viewNext.lastWeek.winners.every(w => !('userId' in w)), JSON.stringify(viewNext.lastWeek));

    console.log('\n  [12] A week with fewer players than prizes, and a week while switched off');
    await Bet.insertMany([bet(lb.p5, 'w3', 100, 0)].map(b => ({ ...b, time: at(W3, 1) })));
    const x12 = await promotions.awardWeek(W3, W4.getTime() + 1000);
    const a12 = await LeaderboardAward.findOne({ weekId: promotions.weekIdFor(W3) }).lean();
    check('one player, one prize', x12.done === true && a12 && a12.winners.length === 1 && a12.winners[0].userId === lb.p5 && a12.totalPrize === 200000, JSON.stringify(x12));
    await setPromos({ leaderboard: { enabled: false } });
    promotions._resetCaches();
    await Config.updateOne({ key: promotions.STARTED_AT_KEY }, { $set: { value: new Date(Date.UTC(2029, 0, 1)).toISOString() } });
    const offView = await promotions.leaderboardFor(lb.p1, W2.getTime() + DAY);
    check('switched off: players are told it is off', offView.enabled === false && Object.keys(offView).length === 1, JSON.stringify(offView));
    const p1Before = (await userDoc(lb.p1)).freeBetBalance;
    const x12b = await promotions.awardWeek(W2, W3.getTime() + 1000);
    const a12b = await LeaderboardAward.findOne({ weekId: promotions.weekIdFor(W2) }).lean();
    check('a week that ended while off is recorded as skipped', x12b.done === true && a12b && a12b.status === 'skipped' && a12b.winners.length === 0, JSON.stringify(x12b));
    await setPromos({ leaderboard: { enabled: true } });
    const x12c = await promotions.awardWeek(W2, W3.getTime() + DAY);
    check('switching back on does not pay for it later', x12c.done === false && (await userDoc(lb.p1)).freeBetBalance === p1Before, JSON.stringify(x12c));

    console.log('\n  [13] Weeks before the leaderboard started are never paid');
    await Config.updateOne({ key: promotions.STARTED_AT_KEY }, { $set: { value: W4.toISOString() } });
    promotions._resetCaches();
    await LeaderboardAward.deleteOne({ weekId: promotions.weekIdFor(W3) });
    const x13 = await promotions.awardWeek(W3, W4.getTime() + 1000);
    check('not paid', x13.done === false && !(await LeaderboardAward.exists({ weekId: promotions.weekIdFor(W3) })), JSON.stringify(x13));
    // A start part-way through a week counts only from then.
    await Config.updateOne({ key: promotions.STARTED_AT_KEY }, { $set: { value: new Date(W1.getTime() + 4.5 * 3600000).toISOString() } });
    promotions._resetCaches();
    const part = await promotions.leaderboardFor(lb.p4, midWeek);
    // From 04:30 on: p1's and p2's rounds (01:00 to 03:00) are before it; p4, p5 and p6 remain.
    check('started mid-week: earlier rounds do not count', part.me.rank === 1 && part.me.entries === 2 && part.top.length === 3 && part.top[0].entries === 2 && !part.top.some(r => r.entries === 3),
        JSON.stringify(part.top.map(r => [r.name, r.entries])));

    console.log('\n  [14] The live endpoint');
    await Config.updateOne({ key: promotions.STARTED_AT_KEY }, { $set: { value: new Date(Date.UTC(2029, 0, 1)).toISOString() } });
    const r14 = await as(pA)('GET', '/leaderboard');
    const d14 = r14.body.data || {};
    check('answers with this week', r14.status === 200 && d14.enabled === true && typeof d14.weekId === 'string' && Array.isArray(d14.top) && d14.me && Array.isArray(d14.prizes), show(r14));
    check('no account ids in it', d14.top.every(r => !('userId' in r)) && !('userId' in d14.me), show(r14));
    const r14b = await fetch(BASE + '/leaderboard');
    check('needs sign-in', r14b.status === 401, r14b.status);
}

async function stopServer() {
    if (!server || server.exitCode !== null) return;
    const exited = new Promise(r => server.once('exit', r));
    server.kill();
    await Promise.race([exited, sleep(8000)]);
}

async function cleanup() {
    const db = mongoose.connection.db;
    const { User, Config, LeaderboardAward } = require('../models');
    const names = (await db.listCollections().toArray()).map(c => c.name).filter(n => !n.startsWith('system.'));
    for (const name of names) {
        await db.collection(name).deleteMany({ $or: [{ userId: tagRe }, { uid: tagRe }, { referrerId: tagRe }, { referredUserId: tagRe }, { roundId: tagRe }] });
    }
    await LeaderboardAward.deleteMany({ weekId: { $in: TEST_WEEKS } });
    if (settingsBefore) {
        const had = new Set(settingsBefore.map(c => c.key));
        await Config.deleteMany({ key: { $in: SETTING_KEYS.filter(k => !had.has(k)) } });
        for (const c of settingsBefore) await Config.replaceOne({ _id: c._id }, c, { upsert: true });
    }
    if (adminBefore !== undefined) {
        if (adminBefore === null) await User.deleteOne({ userId: ADMIN_UID });
        else await User.updateOne({ userId: ADMIN_UID }, { $set: { isAdmin: adminBefore.isAdmin === true } });
    }
}

main()
    .catch(e => { failures++; console.log('  ERROR  ' + (e.stack || e.message)); })
    .finally(async () => {
        await stopServer();
        if (logFd !== null) { try { fs.closeSync(logFd); } catch (e) { /* already closed */ } }
        if (targetConfirmed) {
            try { await cleanup(); console.log('\n  Stopped the test server, put the settings back and deleted every ' + tag + ' document'); }
            catch (e) { console.log('\n  Cleanup failed: ' + e.message); }
        }
        if (mongoose.connection.readyState) await mongoose.disconnect();
        if (failures === 0) { try { fs.unlinkSync(LOG); } catch (e) { /* nothing to remove */ } }
        else if (fs.existsSync(LOG)) console.log('  Server log kept at ' + LOG);
        console.log(failures === 0 ? '\n  ALL PASSED\n' : '\n  ' + failures + ' FAILED\n');
        process.exit(failures === 0 ? 0 : 1);
    });
