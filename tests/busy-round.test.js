/**
 * BUSY ROUND: settlement in grouped writes, and who is told what
 *
 * Starts a throwaway copy of the server on port 3107 against colorpool_test and
 * a local Redis, places real bets through POST /bet for 27 players and lets the
 * server's own game loop settle them. Four game sockets listen in: a player on
 * this release's app and one on an older install, each with bets in the round,
 * and one of each with none. The test sign-in (SYNTH_TOKEN_) needs NODE_ENV=test
 * and ALLOW_TEST_HOOKS=true, which the server refuses to start with in
 * production. Notifications go to colorpool_test rather than the live Firestore
 * (tests/notifications-stub.preload.cjs).
 *
 *     node tests/busy-round.test.js
 *
 * Settlement: every bet's result and payout, each player's balance, free bet,
 * win count and free-bet winnings, one win record per winning bet carrying the
 * balance just after that win, the stake records, and the round's totals.
 * Player A has two winning bets whatever the result, the case grouped writes
 * could get wrong.
 * Messages: bet_settled and balance_update reach only the bet's owner;
 * transaction_update reaches the round's players and every older install, once
 * each; bet_feed reaches this release's apps, at most once a second with at most
 * 5 bets; new_bet reaches only older installs, the same few a second; nothing
 * sends players_online.
 * Pools: /game-state shows each colour's stakes, read from Redis, and the Redis
 * key expires within a day.
 * Bonus progress, saved for everyone together after the payout: a cash stake on
 * one colour counts toward wagering and the round counts once; a bonus whose
 * requirements are met becomes ready to convert and its player is told once;
 * hedging, free stakes alone, and expired or converted bonuses leave a bonus as
 * it was; each player's lifetime wagering grows by their cash stakes only.
 * Names: the test players have an email and no chosen name, so Live Bets
 * (bet_feed, new_bet, /all-bets) and the saved bets show only the first two
 * letters of the email name, never the rest of it.
 *
 * A round is set aside and played again if a placement was turned away before
 * anything moved or a bet landed in a later round. Every document created for
 * the test players is tagged and deleted at the end; the database is not dropped.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const WebSocket = require('ws');
const { createClient } = require('redis');

const BACKEND = path.join(__dirname, '..');
const PORT = 3107;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_busy-round.server.log');
const MAX_ATTEMPTS = 3;
const MIN_MS_LEFT = 17000;
const POLL_MS = 500;
const MULTIPLIERS = { green: 2, purple: 3, blue: 5 };
const COLORS = ['green', 'purple', 'blue'];
const CROWD = 25;

const stamp = Date.now();
const tag = 'BR' + stamp;
const tagRe = new RegExp('^' + tag);
const uidA = tag + 'A'; // this release's app: N100 and N200 on every colour
const uidB = tag + 'B'; // an older install: N100 on every colour
const uidW = tag + 'W'; // this release's app, watching only
const uidL = tag + 'L'; // an older install, watching only
const crowd = Array.from({ length: CROWD }, (_, i) => tag + 'P' + i); // one bet each, every third free

let server = null;
let logFd = null;
let targetConfirmed = false;
let failures = 0;
let redis = null;
const roundIdsUsed = [];
const sockets = [];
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

// A minimal Socket.IO client over the ws package the server already depends on
// (Engine.IO 4 / Socket.IO 5 wire format): enough to sign in and record events.
// feed: 2 is what this release's app sends; 0 behaves like an older install.
function openGameSocket(uid, feed) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/socket.io/?EIO=4&transport=websocket');
        const s = { uid, feed, ws, events: [] };
        sockets.push(s);
        const timer = setTimeout(() => reject(new Error('the socket for ' + uid + ' did not connect')), 10000);
        ws.on('message', raw => {
            const msg = raw.toString();
            if (msg.startsWith('0')) {
                const auth = { token: 'SYNTH_TOKEN_' + uid };
                if (feed) auth.feed = feed;
                ws.send('40' + JSON.stringify(auth));
            } else if (msg === '2') {
                ws.send('3');
            } else if (msg.startsWith('40')) {
                clearTimeout(timer);
                resolve(s);
            } else if (msg.startsWith('44')) {
                clearTimeout(timer);
                reject(new Error('the socket for ' + uid + ' was refused: ' + msg.slice(2)));
            } else if (msg.startsWith('42')) {
                try {
                    const [name, data] = JSON.parse(msg.slice(2));
                    s.events.push({ name, data, at: Date.now() });
                } catch (e) { /* not an event */ }
            }
        });
        ws.on('error', err => { clearTimeout(timer); reject(err); });
    });
}
const eventsOf = (s, name, since = 0) => s.events.filter(e => e.name === name && e.at >= since);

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

async function waitFor(fn, ms = 8000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        const v = await fn();
        if (v) return v;
        await sleep(200);
    }
    return null;
}

function retryReason(r) {
    if (r.body && r.body.error === 'Locked') return 'a placement reached the lock';
    if (r.status === 503) return 'the server was not ready';
    if (r.status === 429) return 'the rate limit stepped in';
    return null;
}

async function main() {
    await mongoose.connect(process.env.MONGO_URI);
    const db = mongoose.connection.db;
    const host = mongoose.connection.host;
    if (db.databaseName !== 'colorpool_test' || !['127.0.0.1', 'localhost'].includes(host)) {
        throw new Error('Refusing to run: this test writes data and must target colorpool_test on localhost, not ' + db.databaseName + ' on ' + host);
    }
    const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
    if (!['127.0.0.1', 'localhost'].includes(new URL(redisUrl).hostname)) {
        throw new Error('Refusing to run: this test writes to Redis and must target a Redis on this machine');
    }
    targetConfirmed = true;
    console.log('  Target: ' + db.databaseName + ' on ' + host + ', Redis on this machine');
    const { User, Bet, Transaction, Round, Bonus } = require('../models');
    redis = createClient({ url: redisUrl });
    redis.on('error', () => { /* reported by the checks that use it */ });
    await redis.connect();

    console.log('  Starting a test server on port ' + PORT + ' ...');
    logFd = fs.openSync(LOG, 'w');
    server = spawn(process.execPath, ['-r', path.join(__dirname, 'notifications-stub.preload.cjs'), 'index.js'], {
        cwd: BACKEND,
        env: { ...process.env, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', PORT: String(PORT) },
        stdio: ['ignore', logFd, logFd]
    });
    await waitForServer();
    console.log('  Server ready.');

    const inAWeek = new Date(Date.now() + 7 * 86400000);
    const start = 1000000; // N10,000
    await User.create([
        ...[uidA, uidB, uidL].map(uid => ({ userId: uid, email: uid.toLowerCase() + '@test.local', balance: start })),
        ...crowd.map((uid, i) => ({
            userId: uid, email: uid.toLowerCase() + '@test.local', balance: start,
            ...(i % 3 === 0 ? { freeBetBalance: 50000, freeBetExpiresAt: inAWeek } : {})
        }))
    ]);
    // W was created by the first /game-state call above.
    await User.updateOne({ userId: uidW }, { $set: { balance: start } });

    const sA = await openGameSocket(uidA, 2);
    const sB = await openGameSocket(uidB, 0);
    const sW = await openGameSocket(uidW, 2);
    const sL = await openGameSocket(uidL, 0);
    const sK = await openGameSocket(crowd[2], 2); // a crowd player whose bonus completes this round
    const all = [sA, sB, sW, sL];
    const players = [uidA, uidB, ...crowd];
    const userDoc = uid => User.findOne({ userId: uid }).lean();

    const plan = [];
    for (const color of COLORS) {
        plan.push({ uid: uidA, color, amount: 100 });
        plan.push({ uid: uidA, color, amount: 200 });
    }
    for (const color of COLORS) plan.push({ uid: uidB, color, amount: 100 });
    crowd.forEach((uid, i) => plan.push({
        uid, color: COLORS[(i + Math.floor(i / 3)) % 3], amount: 100 + 50 * (i % 4), free: i % 3 === 0
    }));
    const expectedPools = { green: 0, purple: 0, blue: 0 }; // naira, free stakes included
    for (const p of plan) expectedPools[p.color] += p.amount;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        await waitFor(async () => (await Bet.countDocuments({ userId: tagRe, settled: false })) === 0, 90000);
        const win = await waitForFreshBettingWindow(MIN_MS_LEFT);
        const roundId = win.roundId;
        roundIdsUsed.push(roundId);
        // Fresh bonuses each attempt, so a round set aside cannot leave them part-way.
        await Bonus.deleteMany({ userId: tagRe });
        await Bonus.insertMany(bonusSeed());
        const before = {};
        for (const uid of players) before[uid] = await userDoc(uid);
        const placedFrom = Date.now();

        console.log('\n  ' + plan.length + ' bets from ' + players.length + ' players' + (attempt > 1 ? ' (attempt ' + attempt + ')' : ''));
        const responses = [];
        let retry = null;
        for (const p of plan) {
            const r = await call('POST', p.uid, '/bet', p.free ? { color: p.color, amount: p.amount, useFreeBet: true } : { color: p.color, amount: p.amount });
            responses.push(r);
            retry = retry || retryReason(r);
            if (retry) break;
        }
        if (!retry && (await Bet.countDocuments({ userId: tagRe, time: { $gte: new Date(placedFrom) }, roundId: { $ne: roundId } })) > 0) {
            retry = 'a bet landed in a later round';
        }
        if (retry) { console.log('        attempt ' + attempt + ' set aside: ' + retry); continue; }
        console.log('        placed in ' + (Date.now() - placedFrom) + 'ms');

        // While betting is still open: the live totals and the shared bets list.
        let lastPools = null;
        const poolsShown = await waitFor(async () => {
            const d = (await call('GET', uidW, '/game-state')).body.data;
            lastPools = d && d.pools;
            return d && d.roundId === roundId && d.pools && COLORS.every(c => d.pools[c] === expectedPools[c]);
        }, 5000);
        check('live pools show every stake by colour, free stakes included', !!poolsShown, JSON.stringify(lastPools) + ' expected ' + JSON.stringify(expectedPools));
        const listed = await call('GET', uidW, '/all-bets');
        const listedAgain = await call('GET', uidL, '/all-bets');
        check('/all-bets lists the round\'s ' + plan.length + ' bets, the same for everyone',
            listed.status === 200 && (listed.body.data || []).length === plan.length && JSON.stringify(listed.body.data) === JSON.stringify(listedAgain.body.data),
            listed.status + ' ' + (listed.body.data || []).length);
        const masked = tag.toLowerCase().slice(0, 2) + '***';
        check('/all-bets shows each email name cut to two letters (' + masked + '), never the rest of it',
            (listed.body.data || []).every(b => b.username === masked) && !JSON.stringify(listed.body.data || []).includes(tag.toLowerCase()),
            JSON.stringify((listed.body.data || []).slice(0, 2).map(b => b.username)));
        // Proof that the totals are read from Redis: a test increment shows up.
        await redis.hIncrBy('pools:' + roundId, 'green', 100);
        let probed = null;
        try {
            probed = await waitFor(async () => {
                const d = (await call('GET', uidW, '/game-state')).body.data;
                return d && d.roundId === roundId && d.pools && d.pools.green === expectedPools.green + 1;
            }, 5000);
        } finally {
            await redis.hIncrBy('pools:' + roundId, 'green', -100);
        }
        check('the live pools are read from Redis (a test increment of N1 showed up)', !!probed);

        const round = await waitFor(async () => {
            const r = await Round.findOne({ roundId }).lean();
            return r && (await Bet.countDocuments({ roundId, settled: false })) === 0 ? r : null;
        }, 90000);
        if (!round) throw new Error('round ' + roundId + ' was not settled within 90s');
        // transaction_update follows the bonus progress; give it a moment, then
        // a little longer for anything that would arrive twice.
        await waitFor(() => eventsOf(sA, 'transaction_update', placedFrom).length > 0 && eventsOf(sL, 'transaction_update', placedFrom).length > 0, 10000);
        await sleep(2000);
        const w = round.winningColor;
        const m = MULTIPLIERS[w];
        console.log('        (round ' + roundId + ', winner ' + w + ')');

        await verifySettlement({ User, Bet, Transaction, roundId, round, w, m, plan, responses, before, players, userDoc });
        await verifyMessages({ Bet, Transaction, roundId, w, plan, placedFrom, sA, sB, sW, sL, all });
        await verifyBonusProgress({ Bonus, plan, players, before, userDoc, sK, placedFrom });
        const ttl = await redis.ttl('pools:' + roundId);
        check('the round\'s Redis pool key expires within a day', ttl > 0 && ttl <= 86400, ttl);
        const hash = await redis.hGetAll('pools:' + roundId);
        check('the Redis totals are exactly the stakes, in kobo', COLORS.every(c => Number(hash[c] || 0) === expectedPools[c] * 100), JSON.stringify(hash));
        const top = await call('GET', uidW, '/top-wins');
        check('/top-wins still answers', top.status === 200 && Array.isArray(top.body.data), top.status);
        return;
    }
    failures++;
    console.log('  FAIL  no attempt fitted inside a betting window; the machine is too slow right now to judge this round');
}

async function verifySettlement({ User, Bet, Transaction, roundId, round, w, m, plan, responses, before, players, userDoc }) {
    console.log('\n  Settlement');
    const refused = responses.filter(r => !(r.status === 200 && r.body.success));
    check('every bet accepted (' + plan.length + ')', refused.length === 0 && responses.length === plan.length, JSON.stringify(refused.map(r => r.body)));
    const bets = await Bet.find({ roundId }).sort({ time: 1, _id: 1 }).lean();
    const ours = bets.filter(b => tagRe.test(b.userId));
    check('only this test\'s bets in the round', ours.length === bets.length && bets.length === plan.length, bets.length);

    const paidFor = b => b.color !== w ? 0 : (b.isFreeBet ? b.amount * (m - 1) : b.amount * m);
    const wrong = ours.filter(b => !b.settled || b.result !== (b.color === w ? 'WON' : 'LOST') || b.payout !== paidFor(b));
    check('every bet settled: right result; cash wins stake x ' + m + ', free wins stake x ' + (m - 1),
        wrong.length === 0, JSON.stringify(wrong.slice(0, 3).map(b => [b.userId, b.color, b.isFreeBet, b.result, b.payout])));

    const off = [];
    for (const uid of players) {
        const mine = ours.filter(b => b.userId === uid);
        const s = before[uid];
        const u = await userDoc(uid);
        const sum = list => list.reduce((t, b) => t + b, 0);
        const exp = {
            balance: s.balance - sum(mine.filter(b => !b.isFreeBet).map(b => b.amount)) + sum(mine.map(paidFor)),
            freeBet: (s.freeBetBalance || 0) - sum(mine.filter(b => b.isFreeBet).map(b => b.amount)),
            wins: ((s.stats && s.stats.totalWins) || 0) + mine.filter(b => b.color === w).length,
            freeWinnings: (s.totalFreeBetWinnings || 0) + sum(mine.filter(b => b.isFreeBet).map(paidFor))
        };
        const got = { balance: u.balance, freeBet: u.freeBetBalance || 0, wins: (u.stats && u.stats.totalWins) || 0, freeWinnings: u.totalFreeBetWinnings || 0 };
        if (JSON.stringify(got) !== JSON.stringify(exp)) off.push({ uid, got, exp });
    }
    check('every player: balance, free bet, win count and free-bet winnings (' + players.length + ' players)', off.length === 0, JSON.stringify(off.slice(0, 2)));

    const winTx = await Transaction.find({ roundId, type: 'win' }).sort({ _id: 1 }).lean();
    const winners = ours.filter(b => b.color === w);
    check('one win record per winning bet (' + winners.length + ')', winTx.length === winners.length, winTx.length);
    const unmatched = winners.filter(b => !winTx.some(t => t.userId === b.userId && t.amount === b.amount && t.payout === paidFor(b)
        && t.isFreeBet === (b.isFreeBet === true) && t.userColor === b.color && t.winningColor === w && t.status === 'success'));
    check('each win record pays what its bet won and says whether it was free', unmatched.length === 0, unmatched.length);
    const chainOff = [];
    for (const uid of players) {
        const txs = winTx.filter(t => t.userId === uid);
        if (!txs.length) continue;
        let expected = (await userDoc(uid)).balance;
        for (let i = txs.length - 1; i >= 0; i--) {
            if (txs[i].balanceAfter !== expected) { chainOff.push({ uid, win: i + 1, got: txs[i].balanceAfter, expected }); break; }
            expected -= txs[i].payout;
        }
    }
    const aWins = winTx.filter(t => t.userId === uidA);
    check('each win record carries the balance just after that win; A has two',
        chainOff.length === 0 && aWins.length === 2 && aWins[1].balanceAfter - aWins[0].balanceAfter === aWins[1].payout,
        JSON.stringify(chainOff) + ' A: ' + JSON.stringify(aWins.map(t => [t.payout, t.balanceAfter])));

    const stakeTx = await Transaction.find({ _id: { $in: ours.map(b => b.transactionId) } }).lean();
    const stakeOff = ours.filter(b => {
        const t = stakeTx.find(x => String(x._id) === String(b.transactionId));
        return !t || t.status !== 'success' || t.winningColor !== w || t.payout !== paidFor(b);
    });
    check('each stake record: success, the winning colour and what it paid', stakeOff.length === 0, stakeOff.length);

    const total = ours.reduce((t, b) => t + b.amount, 0);
    const freeStake = ours.filter(b => b.isFreeBet).reduce((t, b) => t + b.amount, 0);
    const paid = ours.reduce((t, b) => t + paidFor(b), 0);
    check('round: pool, payout, free stakes, house profit, bet count and winners',
        round.totalPool === total && round.totalPayout === paid && round.freeBetStake === freeStake
        && round.houseProfit === total - freeStake - paid && round.playerCount === ours.length && round.winningPlayers.length === winners.length,
        JSON.stringify({ totalPool: round.totalPool, totalPayout: round.totalPayout, freeBetStake: round.freeBetStake, houseProfit: round.houseProfit, playerCount: round.playerCount, winners: round.winningPlayers.length }));
}

async function verifyMessages({ Bet, Transaction, roundId, w, plan, placedFrom, sA, sB, sW, sL, all }) {
    console.log('\n  Messages');
    const ours = await Bet.find({ roundId }).lean();
    const idsOf = uid => new Set(ours.filter(b => b.userId === uid).map(b => String(b._id)));
    const settledTo = s => eventsOf(s, 'bet_settled', placedFrom).map(e => String(e.data.id || e.data._id));
    const aIds = settledTo(sA);
    const bIds = settledTo(sB);
    check('bet_settled: A (this release) gets their own 6 bets, once each',
        aIds.length === 6 && new Set(aIds).size === 6 && aIds.every(id => idsOf(uidA).has(id)), aIds.length);
    check('bet_settled: B (older install) gets their own 3 bets, once each',
        bIds.length === 3 && new Set(bIds).size === 3 && bIds.every(id => idsOf(uidB).has(id)), bIds.length);
    check('bet_settled: players who did not bet get none', settledTo(sW).length === 0 && settledTo(sL).length === 0,
        settledTo(sW).length + ' / ' + settledTo(sL).length);

    const aWinTx = await Transaction.find({ roundId, type: 'win', userId: uidA }).sort({ _id: 1 }).lean();
    const aBalances = eventsOf(sA, 'balance_update', placedFrom).map(e => e.data.balance);
    check('balance_update: A hears the balance after each of their two wins, in order',
        JSON.stringify(aBalances) === JSON.stringify(aWinTx.map(t => t.balanceAfter / 100)), JSON.stringify(aBalances));
    const others = [sB, sW, sL].map(s => eventsOf(s, 'balance_update', placedFrom).length);
    check('balance_update: B hears of their one win; the watchers of none', JSON.stringify(others) === '[1,0,0]', JSON.stringify(others));

    const tu = s => eventsOf(s, 'transaction_update', placedFrom).length;
    check('transaction_update: once to each player in the round', tu(sA) === 1 && tu(sB) === 1, tu(sA) + ' / ' + tu(sB));
    check('transaction_update: once to an older install that did not bet (it refreshes its feed on it)', tu(sL) === 1, tu(sL));
    check('transaction_update: none to this release\'s app that did not bet', tu(sW) === 0, tu(sW));

    const feedW = eventsOf(sW, 'bet_feed', placedFrom);
    const feedA = eventsOf(sA, 'bet_feed', placedFrom);
    const fed = feedW.flatMap(e => e.data.bets || []);
    check('bet_feed: this release\'s apps get the bets, 1 to 5 a message',
        feedW.length > 0 && feedW.every(e => Array.isArray(e.data.bets) && e.data.bets.length >= 1 && e.data.bets.length <= 5),
        JSON.stringify(feedW.map(e => (e.data.bets || []).length)));
    const counted = feedW.reduce((t, e) => t + (e.data.count || 0), 0);
    check('bet_feed: the counts add up to every bet placed (' + plan.length + ')', counted === plan.length, counted);
    const gaps = feedW.slice(1).map((e, i) => e.at - feedW[i].at);
    check('bet_feed: at most one message a second', gaps.every(g => g >= 800), JSON.stringify(gaps));
    check('bet_feed: each bet carries only what the feed shows',
        fed.every(b => b.roundId === roundId && COLORS.includes(b.color) && typeof b.amount === 'number' && b.id && !('payout' in b) && !('transactionId' in b)),
        JSON.stringify(fed[0]));
    check('bet_feed: both of this release\'s apps get the same messages', feedA.length === feedW.length, feedA.length + ' vs ' + feedW.length);
    check('bet_feed: none to older installs', eventsOf(sB, 'bet_feed').length === 0 && eventsOf(sL, 'bet_feed').length === 0);

    const newBetL = eventsOf(sL, 'new_bet', placedFrom);
    check('new_bet: none to this release\'s apps', eventsOf(sA, 'new_bet').length === 0 && eventsOf(sW, 'new_bet').length === 0);
    check('new_bet: older installs still get it in full, at most 5 a second (' + newBetL.length + ' of ' + plan.length + ')',
        newBetL.length > 0 && newBetL.length <= 5 * feedW.length && newBetL.every(e => e.data.roundId === roundId && 'payout' in e.data),
        newBetL.length + ' over ' + feedW.length + ' flushes');

    // The test players have no chosen name: their email name, the lower-case
    // player id, must never reach another player.
    const masked = tag.toLowerCase().slice(0, 2) + '***';
    const emailName = tag.toLowerCase();
    check('Live Bets names: bet_feed shows ' + masked + ', never the email name',
        fed.length > 0 && fed.every(b => b.username === masked) && !JSON.stringify(fed).includes(emailName), JSON.stringify(fed.slice(0, 2).map(b => b.username)));
    check('Live Bets names: older installs\' new_bet shows ' + masked + ' too',
        newBetL.every(e => e.data.username === masked) && !JSON.stringify(newBetL.map(e => e.data)).includes(emailName),
        JSON.stringify(newBetL.slice(0, 2).map(e => e.data.username)));
    const stored = await Bet.find({ roundId }).select('username').lean();
    check('Live Bets names: every bet is saved with the shortened name', stored.length === plan.length && stored.every(b => b.username === masked),
        JSON.stringify(stored.slice(0, 2).map(b => b.username)));

    check('no players_online broadcasts, though four sockets connected', all.every(s => eventsOf(s, 'players_online').length === 0),
        JSON.stringify(all.map(s => eventsOf(s, 'players_online').length)));
    check('round_result reaches all four', all.every(s => eventsOf(s, 'round_result', placedFrom).some(e => e.data.roundId === roundId && e.data.winner === w)));
    const lastUpdate = eventsOf(sW, 'game_update', placedFrom).pop();
    check('game_update still carries the player count', lastUpdate && typeof lastUpdate.data.playersOnline === 'number' && lastUpdate.data.playersOnline >= 4,
        lastUpdate && lastUpdate.data.playersOnline);
}

// Bonuses being cleared. Wagering is in kobo: P1 stakes N150 cash on one colour,
// P2 N200 cash, P0 only a free stake, A backs every colour, P4 and P5 stake cash.
function bonusSeed() {
    const base = { bonusType: 'PROMOTIONAL', amount: 50000, status: 'CLAIMED', expiresAt: new Date(Date.now() + 7 * 86400000) };
    const far = { wageringRequired: 1000000, roundsRequired: 5 };
    return [
        { ...base, ...far, userId: crowd[1], title: tag + ' progress', conversionStatus: 'LOCKED' },
        { ...base, userId: crowd[2], title: tag + ' completes', conversionStatus: 'IN_PROGRESS', wageringRequired: 20000, roundsRequired: 1 },
        { ...base, ...far, userId: uidA, title: tag + ' hedged', conversionStatus: 'LOCKED' },
        { ...base, ...far, userId: crowd[0], title: tag + ' free only', conversionStatus: 'LOCKED' },
        { ...base, ...far, userId: crowd[4], title: tag + ' expired', conversionStatus: 'IN_PROGRESS', expiresAt: new Date(Date.now() - 60000) },
        { ...base, userId: crowd[5], title: tag + ' converted', conversionStatus: 'CONVERTED', wageringRequired: 1000, roundsRequired: 1 }
    ];
}

async function verifyBonusProgress({ Bonus, plan, players, before, userDoc, sK, placedFrom }) {
    console.log('\n  Bonus progress');
    const bonus = async title => Bonus.findOne({ title: tag + ' ' + title }).lean();
    const state = b => b ? [b.conversionStatus, b.wageringAchieved || 0, b.roundsPlayed || 0] : null;
    const same = (b, expected) => JSON.stringify(state(b)) === JSON.stringify(expected);

    const p1 = await bonus('progress');
    check('a cash stake on one colour counts toward wagering, and the round once', same(p1, ['IN_PROGRESS', 15000, 1]), JSON.stringify(state(p1)));
    const p2 = await bonus('completes');
    check('a bonus whose wagering and rounds are met is ready to convert', same(p2, ['READY_TO_CONVERT', 20000, 1]), JSON.stringify(state(p2)));
    const told = eventsOf(sK, 'bonus_ready_to_convert', placedFrom);
    check('its player is told once that it is ready', told.length === 1 && told[0].data.title === tag + ' completes' && String(told[0].data.bonusId) === String(p2 && p2._id),
        JSON.stringify(told.map(e => e.data)));
    const hedged = await bonus('hedged');
    check('backing every colour (hedging) leaves a bonus as it was', same(hedged, ['LOCKED', 0, 0]), JSON.stringify(state(hedged)));
    const freeOnly = await bonus('free only');
    check('a free stake alone leaves a bonus as it was', same(freeOnly, ['LOCKED', 0, 0]), JSON.stringify(state(freeOnly)));
    const expired = await bonus('expired');
    const converted = await bonus('converted');
    check('expired and converted bonuses are left alone', same(expired, ['IN_PROGRESS', 0, 0]) && same(converted, ['CONVERTED', 0, 0]),
        JSON.stringify([state(expired), state(converted)]));

    const off = [];
    for (const uid of players) {
        const cash = plan.filter(p => p.uid === uid && !p.free).reduce((t, p) => t + p.amount * 100, 0);
        const got = ((await userDoc(uid)).totalWagered || 0) - (before[uid].totalWagered || 0);
        if (got !== cash) off.push({ uid, got, cash });
    }
    check('each player\'s lifetime wagering grows by their cash stakes only (' + players.length + ' players)', off.length === 0, JSON.stringify(off.slice(0, 3)));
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
    if (redis && redis.isReady) for (const id of roundIdsUsed) await redis.del('pools:' + id);
}

main()
    .catch(e => { failures++; console.log('  ERROR  ' + e.message); })
    .finally(async () => {
        for (const s of sockets) { try { s.ws.close(); } catch (e) { /* already closed */ } }
        await stopServer();
        if (logFd !== null) { try { fs.closeSync(logFd); } catch (e) { /* already closed */ } }
        if (targetConfirmed) {
            try { await cleanup(); console.log('\n  Stopped the test server and deleted every ' + tag + ' document'); }
            catch (e) { console.log('\n  Cleanup failed: ' + e.message); }
        }
        if (redis) { try { await redis.quit(); } catch (e) { /* already closed */ } }
        await mongoose.disconnect();
        if (failures === 0) { try { fs.unlinkSync(LOG); } catch (e) { /* nothing to remove */ } }
        else console.log('  Server log kept at ' + LOG);
        console.log(failures === 0 ? '\n  ALL PASSED\n' : '\n  ' + failures + ' FAILED\n');
        process.exit(failures === 0 ? 0 : 1);
    });
