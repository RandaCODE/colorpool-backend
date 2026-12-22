/**
 * TOP WINS PRIVACY: what every player sees of other players' wins
 *
 * Starts a throwaway copy of the server on port 3108 against colorpool_test,
 * writes five wins far bigger than any real one so they head the list, and reads
 * GET /top-wins as another player. Each win must carry only what the app's Top
 * Wins card shows (name, colour, stake, payout, profit, free-bet flag, time):
 * never a balance, user id, reference, description or email address. A name the
 * player chose is shown as it is; a name taken from an email address is cut to
 * its first two letters; a win with no name at all shows "Player".
 * Notifications go to colorpool_test (tests/notifications-stub.preload.cjs).
 * Every document created for the test players is tagged and deleted at the end;
 * the database is not dropped.
 *
 *     node tests/top-wins-privacy.test.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const mongoose = require('mongoose');

const BACKEND = path.join(__dirname, '..');
const PORT = 3108;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_top-wins-privacy.server.log');
const SHOWN = ['amount', 'color', 'createdAt', 'isFreeBet', 'payout', 'profit', 'username'];
const STAKE = 100000000000000; // kobo: N1 trillion, far above any real stake

const stamp = Date.now();
const tag = 'TW' + stamp;
const tagRe = new RegExp('^' + tag);
const viewer = tag + 'V';
// One winner per way a name can reach the list. "bet" is the name stored on
// the winning bet (the display name at sign-up, or for older accounts the start
// of the email address); "tx" a name stored on the win record itself, which only
// records written outside Mongoose carry.
const L = s => s + stamp; // the part of each test address before the @
const winners = [
    { case: 'a name chosen at sign-up is shown as it is', local: L('kemi.adeyemi'), bet: 'LuckyKemi', expect: 'LuckyKemi' },
    { case: 'a name taken from the email address is cut to its first two letters', local: L('tunde.bakare'), bet: L('tunde.bakare'), expect: 'tu***' },
    { case: 'a whole email address is cut to its first two letters', local: L('ngozi.okafor'), bet: L('ngozi.okafor') + '@test.local', expect: 'ng***', free: true },
    { case: 'an email name on the win record itself is cut too', local: L('chidi.nwosu'), tx: L('chidi.nwosu'), expect: 'ch***' },
    { case: 'a win with no bet and no name shows "Player", not the email', local: L('amaka.eze'), expect: 'Player' }
].map((w, i) => ({ ...w, uid: tag + 'W' + i, email: w.local + '@test.local', stake: STAKE + i * 1000000000000, color: 'blue' }));

let server = null;
let logFd = null;
let targetConfirmed = false;
let failures = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function check(label, cond, detail) {
    if (cond) console.log('  PASS  ' + label);
    else { failures++; console.log('  FAIL  ' + label + (detail !== undefined ? '   got: ' + detail : '')); }
}

async function call(method, uid, urlPath) {
    const res = await fetch(BASE + urlPath, { method, headers: { 'Authorization': 'Bearer SYNTH_TOKEN_' + uid } });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
    return { status: res.status, body: json || {}, text };
}

async function waitForServer() {
    for (let i = 0; i < 90; i++) {
        try {
            const r = await call('GET', viewer, '/game-state');
            if (r.status === 200 && r.body.success) return;
        } catch (e) { /* not listening yet */ }
        await sleep(1000);
    }
    throw new Error('the test server did not start within 90s (see ' + LOG + ')');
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

    // Written straight to the collections, so every field a real record can hold
    // is there to leak: balance, reference, description, idempotency key.
    const now = Date.now();
    await db.collection('users').insertMany(winners.map(w => ({ userId: w.uid, email: w.email, balance: 123456789 })));
    for (const [i, w] of winners.entries()) {
        const roundId = tag + 'R' + i;
        const payout = w.free ? w.stake * 4 : w.stake * 5;
        if (w.bet) {
            await db.collection('bets').insertOne({ userId: w.uid, username: w.bet, roundId, color: w.color, amount: w.stake,
                isFreeBet: !!w.free, settled: true, result: 'WON', payout, time: new Date(now - 60000) });
        }
        await db.collection('transactions').insertOne({ userId: w.uid, ...(w.tx ? { username: w.tx } : {}), type: 'win',
            amount: w.stake, payout, isFreeBet: !!w.free, balanceAfter: 987654321 + i, status: 'success',
            reference: tag + '-ref-' + i, description: 'Won on round ' + roundId + ' by ' + w.email, roundId,
            winningColor: w.color, userColor: w.color, idempotencyKey: tag + '-key-' + i, createdAt: new Date(now - 60000) });
        w.payout = payout;
    }

    console.log('  Starting a test server on port ' + PORT + ' ...');
    logFd = fs.openSync(LOG, 'w');
    server = spawn(process.execPath, ['-r', path.join(__dirname, 'notifications-stub.preload.cjs'), 'index.js'], {
        cwd: BACKEND,
        env: { ...process.env, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', PORT: String(PORT) },
        stdio: ['ignore', logFd, logFd]
    });
    await waitForServer();
    console.log('  Server ready.\n');

    const r = await call('GET', viewer, '/top-wins');
    check('GET /top-wins answers', r.status === 200 && r.body.success === true && Array.isArray(r.body.data), r.status);
    const list = Array.isArray(r.body.data) ? r.body.data : [];
    const ours = winners.map(w => list.find(e => e.payout === w.payout / 100));
    check('the five test wins head the list', ours.every(Boolean) && ours.every(e => list.indexOf(e) < 5), ours.map(Boolean).join(','));

    console.log('\n  What each win carries');
    const extra = list.flatMap(e => Object.keys(e).filter(k => !SHOWN.includes(k)));
    check('every win in the list carries only ' + SHOWN.join(', '), extra.length === 0, Array.from(new Set(extra)).join(', '));
    const leaked = ['balanceAfter', 'userId', 'reference', 'description', 'idempotencyKey', 'email', 'balance', '@', tag, '9876543', '1234567']
        .filter(s => r.text.includes(s));
    check('no balance, user id, reference, description, key or email address anywhere in the reply', leaked.length === 0, leaked.join(', '));
    const locals = winners.map(w => w.local).filter(s => r.text.toLowerCase().includes(s.toLowerCase()));
    check('no part of a test player\'s email address beyond two letters', locals.length === 0, locals.join(', '));

    console.log('\n  Names');
    winners.forEach((w, i) => check(w.case + ' (' + w.expect + ')', ours[i] && ours[i].username === w.expect, ours[i] && ours[i].username));

    console.log('\n  Amounts the card shows');
    const cash = ours[0];
    check('a cash win: stake, payout x5, profit, blue, not free', cash && cash.amount === winners[0].stake / 100 && cash.payout === winners[0].stake * 5 / 100
        && cash.profit === winners[0].stake * 4 / 100 && cash.color === 'blue' && cash.isFreeBet === false, JSON.stringify(cash));
    const free = ours[2];
    check('a free-bet win: winnings x4 are all profit, marked free', free && free.amount === winners[2].stake / 100 && free.payout === winners[2].stake * 4 / 100
        && free.profit === free.payout && free.isFreeBet === true, JSON.stringify(free));
    check('each win carries its time', ours.every(e => e && !Number.isNaN(Date.parse(e.createdAt))));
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
            try { await cleanup(); console.log('\n  Stopped the test server and deleted every ' + tag + ' document'); }
            catch (e) { console.log('\n  Cleanup failed: ' + e.message); }
        }
        await mongoose.disconnect();
        if (failures === 0) { try { fs.unlinkSync(LOG); } catch (e) { /* nothing to remove */ } }
        else console.log('  Server log kept at ' + LOG);
        console.log(failures === 0 ? '\n  ALL PASSED\n' : '\n  ' + failures + ' FAILED\n');
        process.exit(failures === 0 ? 0 : 1);
    });
