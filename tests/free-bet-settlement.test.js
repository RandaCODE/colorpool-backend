/**
 * FREE BET SETTLEMENT: behavioural test through the real game loop
 *
 * Starts a throwaway copy of the server on port 3108 against colorpool_test,
 * places real bets through POST /bet and lets the server's own game loop
 * settle them. It authenticates with the server's test-token bypass, which
 * needs NODE_ENV=test and ALLOW_TEST_HOOKS=true and which the server refuses
 * to start with in production. Notifications go to colorpool_test rather than
 * the live Firestore (tests/notifications-stub.preload.cjs).
 *
 *     node tests/free-bet-settlement.test.js
 *
 * [1] One player backs every colour with a free bet and with cash in the same
 *     round, so exactly one of each wins whatever the result. The winning free
 *     bet must pay stake x (multiplier - 1), the winning cash bet stake x
 *     multiplier as always. A referred player also stakes free and cash on one
 *     colour, which shows only the cash counts toward the referral requirement.
 * [2] That referred player then crosses the requirement with a cash bet, and
 *     settlement grants both free bets, telling both players only once the
 *     round is committed.
 *
 * A round is set aside and played again if a placement was turned away before
 * anything moved (the lock, a busy or not-ready server) or a bet landed in a
 * later round. Every document created for the test players is tagged and
 * deleted at the end; the database is not dropped. Rounds the game loop
 * creates are left behind.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const mongoose = require('mongoose');

const BACKEND = path.join(__dirname, '..');
const PORT = 3108;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_free-bet-settlement.server.log');
const MAX_ATTEMPTS = 4;
const MIN_MS_LEFT = 15000;
const POLL_MS = 500;
const MULTIPLIERS = { green: 2, purple: 3, blue: 5 };
const COLORS = ['green', 'purple', 'blue'];

const stamp = Date.now();
const uidW = 'FBS' + stamp + 'W';     // polls the game state and warms the server up
const uidA = 'FBS' + stamp + 'A';     // free bet and cash on every colour
const uidRef = 'FBS' + stamp + 'REF'; // invited uidR
const uidR = 'FBS' + stamp + 'R';     // invited by uidRef, close to qualifying
const tagRe = new RegExp('^FBS' + stamp);

let server = null;
let logFd = null;
let targetConfirmed = false;
let failures = 0;
let Bet = null;
let Round = null;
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

async function waitForFreshBettingWindow(minMsLeft) {
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
        const d = (await call('GET', uidW, '/game-state')).body.data;
        if (d && d.status === 'betting' && typeof d.lockAtMs === 'number' && d.lockAtMs - Date.now() >= minMsLeft) return d;
        await sleep(POLL_MS);
    }
    throw new Error('no betting window with ' + minMsLeft + 'ms left appeared within 2 minutes');
}

async function waitForSettled(uids) {
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
        if ((await Bet.countDocuments({ userId: { $in: uids }, settled: false })) === 0) return;
        await sleep(POLL_MS);
    }
    throw new Error('bets placed by ' + uids.join(', ') + ' were still unsettled after 2 minutes');
}

// The round record is written in the same transaction that settles its bets.
async function waitForRoundSettled(roundId) {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
        const round = await Round.findOne({ roundId }).lean();
        if (round && (await Bet.countDocuments({ roundId, settled: false })) === 0) return round;
        await sleep(POLL_MS);
    }
    throw new Error('round ' + roundId + ' was not settled within 90s');
}

// Sent after the commit and without waiting, so allow a moment.
async function waitFor(fn, ms = 8000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        const v = await fn();
        if (v) return v;
        await sleep(200);
    }
    return null;
}
const note = (uid, idempotencyKey) => mongoose.connection.db.collection('test_notifications').findOne({ uid, idempotencyKey });

// Answers that mean the request was turned away before anything moved.
function retryReason(r) {
    if (r.body && r.body.error === 'Locked') return 'a placement reached the lock';
    if (r.status === 503) return 'the server was not ready';
    if (r.status === 429) return 'the rate limit stepped in';
    return null;
}

// Plays one round. place(c) takes its readings and places bets through c.free
// and c.cash; once the server has settled the round, verify(state, round)
// makes its checks. A round where a placement did not land is played again.
async function runRound(title, uids, place, verify) {
    console.log('\n  ' + title);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        await waitForSettled(uids);
        const win = await waitForFreshBettingWindow(MIN_MS_LEFT);
        const responses = [];
        let retry = null;
        const placeBet = async (uid, payload) => {
            const r = await call('POST', uid, '/bet', payload);
            responses.push(r);
            retry = retry || retryReason(r);
            return r;
        };
        const c = {
            free: (uid, amount, color) => placeBet(uid, { color, amount, useFreeBet: true }),
            cash: (uid, amount, color) => placeBet(uid, { color, amount })
        };
        const started = Date.now();
        const state = await place(c);
        if (!retry && (await Bet.countDocuments({ userId: { $in: uids }, time: { $gte: new Date(started) }, roundId: { $ne: win.roundId } })) > 0) {
            retry = 'a bet landed in a later round';
        }
        if (retry) { console.log('        attempt ' + attempt + ' set aside: ' + retry); continue; }

        const round = await waitForRoundSettled(win.roundId);
        console.log('        (round ' + win.roundId + ', winner ' + round.winningColor + (attempt > 1 ? ', attempt ' + attempt : '') + ')');
        const refused = responses.filter(r => !(r.status === 200 && r.body.success));
        check('every bet accepted (' + responses.length + ')', refused.length === 0, JSON.stringify(refused.map(r => r.body)));
        await verify(state, round);
        return;
    }
    failures++;
    console.log('  FAIL  no attempt fitted inside a betting window; the machine is too slow right now to judge this round');
}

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
    const { User, Transaction, ReferralHistory, ReferralTransaction, Config } = models;
    Bet = models.Bet;
    Round = models.Round;

    console.log('  Starting a test server on port ' + PORT + ' ...');
    logFd = fs.openSync(LOG, 'w');
    server = spawn(process.execPath, ['-r', path.join(__dirname, 'notifications-stub.preload.cjs'), 'index.js'], {
        cwd: BACKEND,
        env: { ...process.env, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', PORT: String(PORT) },
        stdio: ['ignore', logFd, logFd]
    });
    await waitForServer();
    console.log('  Server ready.');

    // Read after start-up, which fills in any missing key with its default.
    const cfg = async (key, fallback) => { const d = await Config.findOne({ key }).lean(); return d ? Number(d.value) : fallback; };
    const reward = await cfg('referral_reward_amount', 100000);
    const required = await cfg('min_gameplay_requirement', 500000);
    const expiryDays = await cfg('free_bet_expiry_days', 7);
    console.log('  Config: ' + reward + ' kobo a side, requirement ' + required + ' kobo, free bets last ' + expiryDays + ' days');
    if (!(required >= 20000)) throw new Error('min_gameplay_requirement is too small for this test: ' + required);

    const inAWeek = new Date(Date.now() + 7 * 86400000);
    await User.create([
        { userId: uidA, email: uidA.toLowerCase() + '@test.local', balance: 500000, freeBetBalance: 100000, freeBetExpiresAt: inAWeek },
        { userId: uidRef, email: uidRef.toLowerCase() + '@test.local', balance: 0, totalReferrals: 1, pendingReferrals: 1 },
        { userId: uidR, email: uidR.toLowerCase() + '@test.local', balance: 500000, totalDeposited: 500000, referredBy: uidRef, freeBetBalance: 100000, freeBetExpiresAt: inAWeek }
    ]);
    // R has deposited and is N150 short of the gameplay requirement. R also holds a
    // free bet, as a player does who has invited someone of their own.
    await ReferralHistory.create({ referrerId: uidRef, referredUserId: uidR, referredUsername: 'fbs-r', status: 'FIRST_DEPOSIT_COMPLETED', wagerVolume: required - 15000 });
    const funded = await User.updateOne({ userId: uidW }, { $inc: { balance: 100000 } });
    if (funded.matchedCount !== 1) throw new Error('the warm-up player was not created by /game-state');

    console.log('\n  Warm-up: two ordinary bets by a separate player');
    await waitForFreshBettingWindow(MIN_MS_LEFT);
    for (let i = 1; i <= 2; i++) {
        const t = Date.now();
        const r = await call('POST', uidW, '/bet', { color: 'green', amount: 100 });
        console.log('        bet ' + i + ': HTTP ' + r.status + (r.body.error ? ' (' + r.body.error + ')' : '') + ' in ' + (Date.now() - t) + 'ms');
    }
    // Its round must be over before ours start, so their totals hold our bets only.
    await waitForSettled([uidW]);

    const userDoc = uid => User.findOne({ userId: uid }).lean();
    const referralDoc = () => ReferralHistory.findOne({ referredUserId: uidR }).lean();
    const naira = kobo => (kobo / 100).toLocaleString();
    // Bonus progress (and with it the turnover figure) is applied just after the commit.
    const afterTurnover = async (uid, was, expected) =>
        (await waitFor(async () => { const u = await userDoc(uid); return (u.totalWagered || 0) === (was || 0) + expected ? u : null; })) || userDoc(uid);

    await runRound('[1] N100 free and N100 cash on every colour; R stakes both on green', [uidA, uidR], async c => {
        const s = { a: await userDoc(uidA), r: await userDoc(uidR), ref: await referralDoc() };
        for (const color of COLORS) await c.free(uidA, 100, color);
        for (const color of COLORS) await c.cash(uidA, 100, color);
        await c.free(uidR, 100, 'green');
        await c.cash(uidR, 100, 'green');
        return s;
    }, async (s, round) => {
        const w = round.winningColor;
        const m = MULTIPLIERS[w];
        const bets = await Bet.find({ roundId: round.roundId }).lean();
        const pick = (free, color) => bets.find(b => b.userId === uidA && Boolean(b.isFreeBet) === free && b.color === color);

        const freeWin = pick(true, w);
        check('winning free bet pays the winnings only: N100 x ' + (m - 1),
            freeWin && freeWin.result === 'WON' && freeWin.payout === 10000 * (m - 1), freeWin && freeWin.result + ' ' + freeWin.payout);
        const freeLosers = COLORS.filter(x => x !== w).map(x => pick(true, x));
        check('losing free bets pay nothing', freeLosers.every(b => b && b.result === 'LOST' && b.payout === 0),
            JSON.stringify(freeLosers.map(b => b && [b.result, b.payout])));
        const cashWin = pick(false, w);
        check('winning cash bet unchanged: N100 x ' + m,
            cashWin && cashWin.result === 'WON' && cashWin.payout === 10000 * m, cashWin && cashWin.result + ' ' + cashWin.payout);

        const a = await afterTurnover(uidA, s.a.totalWagered, 30000);
        const expectedCash = s.a.balance - 30000 + 10000 * m + 10000 * (m - 1);
        check('cash balance: less the three cash stakes, plus both wins', a.balance === expectedCash, a.balance + ' (expected ' + expectedCash + ')');
        check('free-bet balance: less the three free stakes, nothing from settlement', a.freeBetBalance === s.a.freeBetBalance - 30000, a.freeBetBalance);
        check('lifetime free-bet winnings recorded', (a.totalFreeBetWinnings || 0) === (s.a.totalFreeBetWinnings || 0) + 10000 * (m - 1), a.totalFreeBetWinnings);
        check('withdrawal turnover counts the cash stakes only', (a.totalWagered || 0) === (s.a.totalWagered || 0) + 30000, a.totalWagered);

        const wins = await Transaction.find({ userId: uidA, roundId: round.roundId, type: 'win' }).lean();
        const freeWinTx = wins.find(t => t.isFreeBet === true);
        const cashWinTx = wins.find(t => t.isFreeBet !== true);
        check('two win records; the free one is marked and pays the winnings',
            wins.length === 2 && freeWinTx && freeWinTx.amount === 10000 && freeWinTx.payout === 10000 * (m - 1) && cashWinTx && cashWinTx.payout === 10000 * m,
            JSON.stringify(wins.map(t => ({ isFreeBet: t.isFreeBet, amount: t.amount, payout: t.payout }))));
        const stakeTx = freeWin ? await Transaction.findById(freeWin.transactionId).lean() : null;
        check('the free stake\'s own record: success, paying the winnings', stakeTx && stakeTx.status === 'success' && stakeTx.payout === 10000 * (m - 1),
            stakeTx && JSON.stringify({ status: stakeTx.status, payout: stakeTx.payout }));

        // The player's history as the app reads it, in naira. A free bet's win is
        // all profit, so it shows the same profit as the cash bet on that colour.
        const hist = (await call('GET', uidA, '/transactions?type=game')).body.data || [];
        const histWins = hist.filter(t => t.type === 'win' && t.roundId === round.roundId);
        const hFree = histWins.find(t => t.isFreeBet === true);
        const hCash = histWins.find(t => t.isFreeBet !== true);
        check('history: the free win\'s profit is all it paid, N100 x ' + (m - 1),
            hFree && hFree.payout === 100 * (m - 1) && hFree.profit === hFree.payout, hFree && JSON.stringify({ payout: hFree.payout, profit: hFree.profit }));
        check('history: the cash win\'s profit is unchanged, also N100 x ' + (m - 1),
            hCash && hCash.payout === 100 * m && hCash.profit === 100 * (m - 1), hCash && JSON.stringify({ payout: hCash.payout, profit: hCash.profit }));
        const lostIds = freeLosers.filter(Boolean).map(b => String(b.transactionId));
        const hLost = hist.filter(t => lostIds.includes(String(t.id)));
        check('history: losing free bets show no profit', hLost.length === 2 && hLost.every(t => t.payout === 0 && t.profit === 0),
            JSON.stringify(hLost.map(t => ({ payout: t.payout, profit: t.profit }))));

        const winNote = freeWin ? await waitFor(() => note(uidA, 'win_' + round.roundId + '_' + freeWin._id)) : null;
        check('win notification: a free bet, paying winnings only',
            winNote && new RegExp('^Congratulations! Your free bet on ' + w + ' won\\. .' + naira(10000 * (m - 1)) + ' in winnings has been added to your balance\\.$').test(winNote.body),
            winNote ? winNote.body : 'none');
        const loser = freeLosers[0];
        const lossNote = loser ? await waitFor(() => note(uidA, 'loss_' + round.roundId + '_' + loser._id)) : null;
        check('loss notification says free bet', lossNote && lossNote.body === 'Your free bet on ' + loser.color + ' lost. The winning color was ' + w + '.',
            lossNote ? lossNote.body : 'none');
        const cashNote = cashWin ? await waitFor(() => note(uidA, 'win_' + round.roundId + '_' + cashWin._id)) : null;
        check('cash win notification unchanged', cashNote && new RegExp('^Congratulations! Your bet on ' + w + ' won .' + naira(10000 * m) + '\\.$').test(cashNote.body),
            cashNote ? cashNote.body : 'none');

        const strangers = bets.filter(b => !tagRe.test(b.userId));
        check('only this test\'s bets in the round', strangers.length === 0, strangers.length);
        const paid = bets.reduce((t, b) => t + (b.payout || 0), 0);
        check('round: free stakes recorded (N300 + N100)', round.freeBetStake === 40000, round.freeBetStake);
        // The round stores its stakes as totalPool; there is no totalBets field.
        check('round: every stake still counts in the pool', round.totalPool === 80000, round.totalPool);
        check('round: payout is what its bets paid', round.totalPayout === paid, round.totalPayout + ' vs ' + paid);
        check('round: house profit = cash stakes - payouts', round.houseProfit === 40000 - paid, round.houseProfit + ' (expected ' + (40000 - paid) + ')');

        const ref = await referralDoc();
        check('referral requirement counts R\'s cash stake only', ref.wagerVolume === s.ref.wagerVolume + 10000, ref.wagerVolume + ' (was ' + s.ref.wagerVolume + ')');
        check('so R has not qualified yet', ref.status === 'FIRST_DEPOSIT_COMPLETED' && !ref.rewardPaid, ref.status);
        const r = await afterTurnover(uidR, s.r.totalWagered, 10000);
        check('R\'s turnover counts the cash stake only', (r.totalWagered || 0) === (s.r.totalWagered || 0) + 10000, r.totalWagered);
    });

    await runRound('[2] R crosses the requirement with N100 cash', [uidR], async c => {
        const s = { r: await userDoc(uidR), refUser: await userDoc(uidRef) };
        await c.cash(uidR, 100, 'green');
        return s;
    }, async (s, round) => {
        const ref = await referralDoc();
        check('referral marked REWARD_PAID', ref.status === 'REWARD_PAID' && ref.rewardPaid === true && ref.rewardAmount === reward, ref.status + ' ' + ref.rewardAmount);
        const refUser = await userDoc(uidRef);
        const r = await userDoc(uidR);
        check('referrer got the free bet', refUser.freeBetBalance === (s.refUser.freeBetBalance || 0) + reward, refUser.freeBetBalance);
        check('R got it on top of what was left', r.freeBetBalance === s.r.freeBetBalance + reward, r.freeBetBalance);
        const due = new Date(round.settledAt).getTime() + expiryDays * 86400000;
        const near = (d, t) => d && Math.abs(new Date(d).getTime() - t) < 120000;
        check('referrer\'s expires ' + expiryDays + ' days out', near(refUser.freeBetExpiresAt, due), refUser.freeBetExpiresAt);
        check('R\'s keeps the later of the two dates', near(r.freeBetExpiresAt, Math.max(due, inAWeek.getTime())), r.freeBetExpiresAt);
        check('referrer counted as qualified', refUser.qualifiedReferrals === (s.refUser.qualifiedReferrals || 0) + 1 && refUser.pendingReferrals === (s.refUser.pendingReferrals || 0) - 1,
            refUser.qualifiedReferrals + ' / ' + refUser.pendingReferrals);
        const rows = await ReferralTransaction.find({ referredUserId: uidR }).lean();
        check('a history row for each side', rows.length === 2 && rows.some(x => x.userId === uidRef && x.reason === 'Referral Free Bet') && rows.some(x => x.userId === uidR && x.reason === 'Welcome Free Bet'),
            JSON.stringify(rows.map(x => [x.userId, x.reason])));

        const received = await waitFor(() => note(uidRef, 'ref_pay_' + uidR));
        const unlocked = await waitFor(() => note(uidR, 'ref_welcome_' + uidR));
        check('referrer told: Free Bet Received', received && received.title === 'Free Bet Received' && /free stake is not returned/.test(received.body), received ? received.title : 'none');
        check('R told: Free Bet Unlocked', unlocked && unlocked.title === 'Free Bet Unlocked' && /free stake is not returned/.test(unlocked.body), unlocked ? unlocked.title : 'none');
        // settledAt is stamped inside the settlement transaction, after the bets
        // loop. A notification sent from inside that loop, as before, predates it.
        const sent = [received, unlocked].map(n => n && new Date(n.createdAt).getTime());
        check('both sent after the round was committed', sent.every(t => t && t >= new Date(round.settledAt).getTime()),
            JSON.stringify({ settledAt: round.settledAt, sent }));
        await sleep(1000);
        check('no "reward pending" message, since it was granted', !(await note(uidRef, 'ref_qualified_' + uidR)), 'found one');
    });
}

async function stopServer() {
    if (!server || server.exitCode !== null) return;
    const exited = new Promise(r => server.once('exit', r));
    server.kill();
    await Promise.race([exited, sleep(8000)]);
}

// Every document owned by or about a test player, in any collection. The tag
// carries this run's millisecond timestamp, so nothing outside the run matches.
async function cleanup() {
    const db = mongoose.connection.db;
    const names = (await db.listCollections().toArray()).map(c => c.name).filter(n => !n.startsWith('system.'));
    for (const name of names) {
        await db.collection(name).deleteMany({ $or: [{ userId: tagRe }, { uid: tagRe }, { referrerId: tagRe }, { referredUserId: tagRe }] });
    }
}

main()
    .catch(e => { failures++; console.log('  ERROR  ' + e.message); })
    .finally(async () => {
        await stopServer();
        if (logFd !== null) { try { fs.closeSync(logFd); } catch (e) { /* already closed */ } }
        if (targetConfirmed) {
            try { await cleanup(); console.log('\n  Stopped the test server and deleted every FBS' + stamp + ' document'); }
            catch (e) { console.log('\n  Cleanup failed: ' + e.message); }
        }
        await mongoose.disconnect();
        if (failures === 0) { try { fs.unlinkSync(LOG); } catch (e) { /* nothing to remove */ } }
        else console.log('  Server log kept at ' + LOG);
        console.log(failures === 0 ? '\n  ALL PASSED\n' : '\n  ' + failures + ' FAILED\n');
        process.exit(failures === 0 ? 0 : 1);
    });
