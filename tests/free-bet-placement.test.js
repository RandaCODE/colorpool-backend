/**
 * FREE BET PLACEMENT: behavioural test through the real POST /bet route
 *
 * Starts a throwaway copy of the server on port 3107 against colorpool_test and
 * drives real bets through the real route. It authenticates with the server's
 * own test-token bypass, which needs NODE_ENV=test and ALLOW_TEST_HOOKS=true
 * and which the server refuses to start with in production.
 *
 *     node tests/free-bet-placement.test.js
 *
 * Each case runs inside one fresh betting window, and its checks only count if
 * settlement cannot have reached the player while it ran: no placement in it
 * was turned away as "Locked", "busy" or "not ready" (none of those debit
 * anything), and none of the players' bets settled before the case's last
 * read. Otherwise the case runs again in the next round, up to MAX_ATTEMPTS
 * times. Before every attempt the test waits for the players' earlier bets to
 * settle, so no payout can land between two readings of a balance. On a slow
 * machine that costs time, never a false result.
 *
 * Every document created for the test players is tagged and deleted at the end;
 * the database is not dropped. Rounds the server's game loop creates while it
 * runs are left behind. The server's notifications go to colorpool_test rather
 * than the live Firestore (tests/notifications-stub.preload.cjs) and are deleted
 * with the rest.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const mongoose = require('mongoose');

const BACKEND = path.join(__dirname, '..');
const PORT = 3107;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_free-bet-placement.server.log');
const MAX_ATTEMPTS = 4;
const MIN_MS_LEFT = 15000; // a case starts with at least this long before the lock
const POLL_MS = 500;       // the general rate limit allows 240 requests a minute

const stamp = Date.now();
const uidW = 'FBP' + stamp + 'W'; // polls the game state and warms the server up
const uidA = 'FBP' + stamp + 'A'; // has a live free bet
const uidB = 'FBP' + stamp + 'B'; // free bet expired an hour ago
const uidC = 'FBP' + stamp + 'C'; // written without free-bet fields, like every older account
const tagRe = new RegExp('^FBP' + stamp);

let server = null;
let logFd = null;
let targetConfirmed = false;
let failures = 0;
let Bet = null;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function check(label, cond, detail) {
    if (cond) console.log('  PASS  ' + label);
    else { failures++; console.log('  FAIL  ' + label + (detail !== undefined ? '   got: ' + detail : '')); }
}

async function call(method, uid, urlPath, body) {
    const res = await fetch(BASE + urlPath, {
        method,
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer SYNTH_TOKEN_' + uid },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    let json = null;
    try { json = await res.json(); } catch (e) { /* not JSON */ }
    return { status: res.status, body: json || {} };
}

async function waitForServer() {
    for (let i = 0; i < 90; i++) {
        try {
            const r = await call('GET', uidW, '/game-state');
            if (r.status === 200 && r.body.success) return;
        } catch (e) { /* not listening yet */ }
        await sleep(1000);
    }
    throw new Error('server did not become ready within 90s; see ' + LOG);
}

// A betting window with at least minMsLeft before its lock.
async function waitForFreshBettingWindow(minMsLeft) {
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
        const d = (await call('GET', uidW, '/game-state')).body.data;
        if (d && d.status === 'betting' && typeof d.lockAtMs === 'number' && d.lockAtMs - Date.now() >= minMsLeft) return d;
        await sleep(POLL_MS);
    }
    throw new Error('no betting window with ' + minMsLeft + 'ms left appeared within 2 minutes');
}

// Until every bet these players have placed is settled, a payout may still
// land on one of their balances.
async function waitForSettled(uids) {
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
        if ((await Bet.countDocuments({ userId: { $in: uids }, settled: false })) === 0) return;
        await sleep(POLL_MS);
    }
    throw new Error('bets placed by ' + uids.join(', ') + ' were still unsettled after 2 minutes');
}

const settledCount = uids => Bet.countDocuments({ userId: { $in: uids }, settled: true });

// The server sends notifications without waiting for them, so allow a moment.
async function waitForNotification(filter, ms = 5000) {
    const col = mongoose.connection.db.collection('test_notifications');
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        const n = await col.findOne(filter);
        if (n) return n;
        await sleep(200);
    }
    return null;
}

// Answers that mean the request was turned away before anything moved.
function retryReason(r) {
    if (r.body && r.body.error === 'Locked') return 'a placement reached the lock';
    if (r.status === 503) return 'the server was not ready';
    if (r.status === 429) return 'the rate limit stepped in';
    return null;
}

// Runs one case inside a fresh betting window. The body places bets through
// c.free, c.cash and c.raw and records checks with c.check; the checks are only
// reported for an attempt that settlement cannot have disturbed.
async function runCase(title, uids, body) {
    console.log('\n  ' + title);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        await waitForSettled(uids);
        const win = await waitForFreshBettingWindow(MIN_MS_LEFT);
        const settledBefore = await settledCount(uids);
        const results = [];
        let retry = null;
        const place = async (uid, payload) => {
            const r = await call('POST', uid, '/bet', payload);
            retry = retry || retryReason(r);
            return r;
        };
        const c = {
            attempt,
            win,
            free: (uid, amount, color, extra = {}) => place(uid, { color, amount, useFreeBet: true, ...extra }),
            cash: (uid, amount, color, extra = {}) => place(uid, { color, amount, ...extra }),
            raw: (uid, payload) => place(uid, payload),
            check: (label, cond, detail) => results.push([label, cond, detail])
        };
        const started = Date.now();
        await body(c);
        if (!retry && (await settledCount(uids)) !== settledBefore) retry = 'the round settled before the last check';
        if (!retry && (await Bet.countDocuments({ userId: { $in: uids }, time: { $gte: new Date(started) }, roundId: { $ne: win.roundId } })) > 0) {
            retry = 'a bet landed in a later round';
        }
        const secs = ((Date.now() - started) / 1000).toFixed(1) + 's';
        if (!retry) {
            for (const [label, cond, detail] of results) check(label, cond, detail);
            console.log('        (round ' + win.roundId + ', ' + secs + (attempt > 1 ? ', attempt ' + attempt : '') + ')');
            return;
        }
        console.log('        attempt ' + attempt + ' set aside after ' + secs + ': ' + retry);
    }
    failures++;
    console.log('  FAIL  no attempt fitted inside a betting window; the machine is too slow right now to judge this case');
}

const FREE_BET_REFUSAL = /free bet has expired or is less than this stake/;

async function main() {
    await mongoose.connect(process.env.MONGO_URI);
    const db = mongoose.connection.db;
    const host = mongoose.connection.host;
    if (db.databaseName !== 'colorpool_test' || !['127.0.0.1', 'localhost'].includes(host)) {
        throw new Error('Refusing to run: this test writes data and must target colorpool_test on localhost, not ' + db.databaseName + ' on ' + host);
    }
    targetConfirmed = true;
    console.log('  Target: ' + db.databaseName + ' on ' + host);
    const models = require('../models');
    const { User, Transaction } = models;
    Bet = models.Bet;

    console.log('  Starting a test server on port ' + PORT + ' ...');
    logFd = fs.openSync(LOG, 'w');
    // The preload keeps the server's notifications out of the live Firestore:
    // see tests/notifications-stub.preload.cjs.
    server = spawn(process.execPath, ['-r', path.join(__dirname, 'notifications-stub.preload.cjs'), 'index.js'], {
        cwd: BACKEND,
        env: { ...process.env, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', PORT: String(PORT) },
        stdio: ['ignore', logFd, logFd]
    });
    await waitForServer();
    console.log('  Server ready.');

    const inAWeek = new Date(Date.now() + 7 * 86400000);
    const anHourAgo = new Date(Date.now() - 3600000);
    await User.create([
        { userId: uidA, email: uidA.toLowerCase() + '@test.local', balance: 500000, freeBetBalance: 100000, freeBetExpiresAt: inAWeek },
        { userId: uidB, email: uidB.toLowerCase() + '@test.local', balance: 500000, freeBetBalance: 100000, freeBetExpiresAt: anHourAgo }
    ]);
    // Raw insert, so the free-bet fields are genuinely absent rather than defaulted.
    await db.collection('users').insertOne({ userId: uidC, email: uidC.toLowerCase() + '@test.local', balance: 500000, stats: { totalBets: 0, totalWins: 0 } });
    // W's account was made by its first /game-state call; give it cash for the warm-up.
    const funded = await User.updateOne({ userId: uidW }, { $inc: { balance: 100000 } });
    if (funded.matchedCount !== 1) throw new Error('the warm-up player was not created by /game-state');

    // The first bets after a start pay one-off costs that would otherwise eat
    // into the first case's window. Their timings show how fast this machine is.
    console.log('\n  Warm-up: two ordinary bets by a separate player');
    await waitForFreshBettingWindow(MIN_MS_LEFT);
    for (let i = 1; i <= 2; i++) {
        const t = Date.now();
        const r = await call('POST', uidW, '/bet', { color: 'green', amount: 100 });
        console.log('        bet ' + i + ': HTTP ' + r.status + (r.body.error ? ' (' + r.body.error + ')' : '') + ' in ' + (Date.now() - t) + 'ms');
    }

    const userDoc = uid => User.findOne({ userId: uid }).lean();
    const lastBet = uid => Bet.findOne({ userId: uid }).sort({ time: -1, _id: -1 }).lean();
    const txOf = bet => (bet ? Transaction.findById(bet.transactionId).lean() : null);

    await runCase('[1] Free bet of N300 on blue', [uidA], async c => {
        const before = await userDoc(uidA);
        const r = await c.free(uidA, 300, 'blue');
        const after = await userDoc(uidA);
        c.check('accepted', r.status === 200 && r.body.success, JSON.stringify(r.body));
        c.check('free bet reduced by the stake', after.freeBetBalance === before.freeBetBalance - 30000, after.freeBetBalance);
        c.check('cash balance untouched', after.balance === before.balance, after.balance);
        c.check('response reports both balances',
            r.body.data && r.body.data.balance === before.balance / 100 && r.body.data.freeBetBalance === (before.freeBetBalance - 30000) / 100,
            JSON.stringify(r.body.data));
        const bet = await lastBet(uidA);
        c.check('bet stored as a free bet', bet && bet.isFreeBet === true && bet.amount === 30000 && bet.color === 'blue',
            bet && JSON.stringify({ isFreeBet: bet.isFreeBet, amount: bet.amount, color: bet.color }));
        const tx = await txOf(bet);
        c.check('transaction: free, stake recorded, cash balanceAfter unchanged',
            tx && tx.isFreeBet === true && tx.amount === -30000 && tx.balanceAfter === before.balance,
            tx && JSON.stringify({ isFreeBet: tx.isFreeBet, amount: tx.amount, balanceAfter: tx.balanceAfter }));
        // Found in colorpool_test, which also shows it never went to Firestore.
        const note = bet ? await waitForNotification({ uid: uidA, idempotencyKey: 'bet_' + bet.roundId + '_' + bet._id }) : null;
        c.check('notification says it was a free bet', note && /^Your free bet of .300 on blue has been placed\.$/.test(note.body),
            note ? note.body : 'no notification in colorpool_test');
    });

    await runCase('[2] Ordinary bet of N200 on green, same player', [uidA], async c => {
        const before = await userDoc(uidA);
        const r = await c.cash(uidA, 200, 'green');
        const after = await userDoc(uidA);
        c.check('accepted', r.status === 200 && r.body.success, JSON.stringify(r.body));
        c.check('cash reduced by the stake', after.balance === before.balance - 20000, after.balance);
        c.check('free bet untouched', after.freeBetBalance === before.freeBetBalance, after.freeBetBalance);
        c.check('response reports both balances',
            r.body.data && r.body.data.balance === (before.balance - 20000) / 100 && r.body.data.freeBetBalance === before.freeBetBalance / 100,
            JSON.stringify(r.body.data));
        const bet = await lastBet(uidA);
        c.check('bet stored as ordinary', bet && bet.isFreeBet === false && bet.amount === 20000,
            bet && JSON.stringify({ isFreeBet: bet.isFreeBet, amount: bet.amount }));
        const tx = await txOf(bet);
        c.check('transaction: ordinary, cash balanceAfter reduced',
            tx && tx.isFreeBet === false && tx.amount === -20000 && tx.balanceAfter === before.balance - 20000,
            tx && JSON.stringify({ isFreeBet: tx.isFreeBet, amount: tx.amount, balanceAfter: tx.balanceAfter }));
    });

    await runCase('[3] Free bets on purple and green in the same round', [uidA], async c => {
        const before = await userDoc(uidA);
        const ra = await c.free(uidA, 100, 'purple');
        const rb = await c.free(uidA, 100, 'green');
        const after = await userDoc(uidA);
        c.check('both accepted', ra.status === 200 && rb.status === 200, ra.status + ' / ' + rb.status);
        c.check('free bet reduced by both stakes', after.freeBetBalance === before.freeBetBalance - 20000, after.freeBetBalance);
        c.check('cash untouched', after.balance === before.balance, after.balance);
        const bets = await Bet.find({ userId: uidA, roundId: c.win.roundId }).lean();
        c.check('two free bets in this round, one on each colour',
            bets.length === 2 && bets.every(b => b.isFreeBet === true) && bets.map(b => b.color).sort().join() === 'green,purple',
            JSON.stringify(bets.map(b => ({ color: b.color, isFreeBet: b.isFreeBet }))));
    });

    // None of these places a bet, so they can share one round.
    await runCase('[4]-[7] Refusals', [uidA, uidB, uidC], async c => {
        let before = await userDoc(uidA);
        const left = before.freeBetBalance / 100;
        let r = await c.free(uidA, left + 100, 'blue');
        let after = await userDoc(uidA);
        c.check('[4] N' + (left + 100) + ' with N' + left + ' left: refused with the free-bet message',
            r.status === 400 && FREE_BET_REFUSAL.test(r.body.error || ''), JSON.stringify(r.body));
        c.check('[4] free bet unchanged', after.freeBetBalance === before.freeBetBalance, after.freeBetBalance);
        c.check('[4] cash NOT used instead', after.balance === before.balance, after.balance);

        const bBefore = await userDoc(uidB);
        r = await c.free(uidB, 100, 'green');
        const bAfter = await userDoc(uidB);
        c.check('[5] free bet that expired an hour ago: refused with the free-bet message',
            r.status === 400 && FREE_BET_REFUSAL.test(r.body.error || ''), JSON.stringify(r.body));
        c.check('[5] expired free bet not spent', bAfter.freeBetBalance === bBefore.freeBetBalance, bAfter.freeBetBalance);
        c.check('[5] cash NOT used instead', bAfter.balance === bBefore.balance, bAfter.balance);
        c.check('[5] no bet stored', (await Bet.countDocuments({ userId: uidB })) === 0, '');

        const cBefore = await userDoc(uidC);
        r = await c.free(uidC, 100, 'green');
        const cAfter = await userDoc(uidC);
        c.check('[6] account with no free-bet fields: refused with the free-bet message',
            r.status === 400 && FREE_BET_REFUSAL.test(r.body.error || ''), JSON.stringify(r.body));
        c.check('[6] cash NOT used instead', cAfter.balance === cBefore.balance, cAfter.balance);
        c.check('[6] no bet stored', (await Bet.countDocuments({ userId: uidC })) === 0, '');

        before = await userDoc(uidA);
        r = await c.raw(uidA, { color: 'green', amount: 100, useFreeBet: 'true' });
        after = await userDoc(uidA);
        c.check('[7] useFreeBet sent as the text "true": refused by validation',
            r.status === 400 && /useFreeBet/.test(r.body.error || ''), JSON.stringify(r.body));
        c.check('[7] nothing moved', after.balance === before.balance && after.freeBetBalance === before.freeBetBalance,
            after.balance + ' / ' + after.freeBetBalance);
    });

    // A fresh key per attempt: a set-aside attempt may already have used its key.
    await runCase('[8] Idempotent replay', [uidA], async c => {
        const key = 'fbp-' + stamp + '-' + c.attempt;
        const before = await userDoc(uidA);
        const first = await c.free(uidA, 100, 'blue', { idempotencyKey: key });
        const mid = await userDoc(uidA);
        const replay = await c.free(uidA, 100, 'blue', { idempotencyKey: key });
        const afterReplay = await userDoc(uidA);
        const switched = await c.cash(uidA, 100, 'blue', { idempotencyKey: key });
        const afterSwitch = await userDoc(uidA);
        c.check('first accepted', first.status === 200 && first.body.success, JSON.stringify(first.body));
        c.check('first spent the free bet once', mid.freeBetBalance === before.freeBetBalance - 10000, mid.freeBetBalance);
        c.check('replay reported as a replay', replay.status === 200 && replay.body.replayed === true, JSON.stringify(replay.body));
        c.check('replay spent nothing more', afterReplay.freeBetBalance === mid.freeBetBalance && afterReplay.balance === mid.balance,
            afterReplay.freeBetBalance + ' / ' + afterReplay.balance);
        c.check('replay reports the free-bet balance', replay.body.data && replay.body.data.freeBetBalance === mid.freeBetBalance / 100,
            JSON.stringify(replay.body.data));
        c.check('same key as a cash bet is a conflict', switched.status === 409, JSON.stringify(switched.body));
        c.check('the conflict moved nothing', afterSwitch.balance === afterReplay.balance && afterSwitch.freeBetBalance === afterReplay.freeBetBalance,
            afterSwitch.balance + ' / ' + afterSwitch.freeBetBalance);
        c.check('one transaction for that key', (await Transaction.countDocuments({ userId: uidA, idempotencyKey: key })) === 1, '');
    });

    // Settlement never touches freeBetBalance, so nothing below needs a window.
    console.log('\n  [9] /game-state');
    const gA = (await call('GET', uidA, '/game-state')).body.data || {};
    const gB = (await call('GET', uidB, '/game-state')).body.data || {};
    const gC = (await call('GET', uidC, '/game-state')).body.data || {};
    const aNow = await userDoc(uidA);
    check('live free bet reported', gA.freeBetBalance === aNow.freeBetBalance / 100 && Boolean(gA.freeBetExpiresAt),
        JSON.stringify({ fb: gA.freeBetBalance, exp: gA.freeBetExpiresAt }));
    check('expired free bet reported as nothing', gB.freeBetBalance === 0 && gB.freeBetExpiresAt === null,
        JSON.stringify({ fb: gB.freeBetBalance, exp: gB.freeBetExpiresAt }));
    check('account without the fields reported as nothing', gC.freeBetBalance === 0 && gC.freeBetExpiresAt === null,
        JSON.stringify({ fb: gC.freeBetBalance, exp: gC.freeBetExpiresAt }));

    // Holds across every attempt, set-aside ones included: each free stake
    // left the free balance exactly once and is recorded exactly once.
    console.log('\n  [10] Ledger for the player with the free bet');
    const freeBets = await Bet.find({ userId: uidA, isFreeBet: true }).lean();
    const freeStakes = freeBets.reduce((s, b) => s + b.amount, 0);
    check('N1,000 granted = what is left + every free stake (' + freeBets.length + ' free bets)',
        aNow.freeBetBalance + freeStakes === 100000, aNow.freeBetBalance + ' + ' + freeStakes);
    const freeTx = await Transaction.find({ userId: uidA, type: 'bet', isFreeBet: true }).lean();
    check('one free-bet transaction per free bet, with the same stakes',
        freeTx.length === freeBets.length && freeTx.reduce((s, t) => s - t.amount, 0) === freeStakes,
        freeTx.length + ' transactions / ' + freeBets.length + ' bets');
}

async function stopServer() {
    if (!server || server.exitCode !== null) return;
    const exited = new Promise(r => server.once('exit', r));
    server.kill();
    await Promise.race([exited, sleep(8000)]);
}

// Every document owned by a test player, in any collection. The tag carries
// this run's millisecond timestamp, so nothing outside the run can match it.
async function cleanup() {
    const db = mongoose.connection.db;
    const names = (await db.listCollections().toArray()).map(c => c.name).filter(n => !n.startsWith('system.'));
    for (const name of names) {
        await db.collection(name).deleteMany({ $or: [{ userId: tagRe }, { uid: tagRe }] });
    }
}

main()
    .catch(e => { failures++; console.log('  ERROR  ' + e.message); })
    .finally(async () => {
        await stopServer();
        if (logFd !== null) { try { fs.closeSync(logFd); } catch (e) { /* already closed */ } }
        if (targetConfirmed) {
            try { await cleanup(); console.log('\n  Stopped the test server and deleted every FBP' + stamp + ' document'); }
            catch (e) { console.log('\n  Cleanup failed: ' + e.message); }
        }
        await mongoose.disconnect();
        if (failures === 0) { try { fs.unlinkSync(LOG); } catch (e) { /* nothing to remove */ } }
        else console.log('  Server log kept at ' + LOG);
        console.log(failures === 0 ? '\n  ALL PASSED\n' : '\n  ' + failures + ' FAILED\n');
        process.exit(failures === 0 ? 0 : 1);
    });
