/**
 * WELCOME BONUS: given once to each new player, on their first call
 *
 * Starts a throwaway copy of the server on port 3110 against colorpool_test,
 * with the test-token bypass (NODE_ENV=test and ALLOW_TEST_HOOKS=true, which the
 * server refuses to start with in production) and the notification stand-in
 * (tests/notifications-stub.preload.cjs). GET /game-state creates a player's
 * account on their first call and is meant to award the Welcome Bonus there. It
 * read the account upsert's result with rawResult, which Mongoose 8 dropped
 * without a word, so no new player ever read as new and nobody received it.
 *
 *     node tests/welcome-bonus.test.js
 *
 * [1] A new player's first call: one Welcome Bonus, in the bonus wallet, with
 *     the configured play-through, and a message; the bonus screen offers it
 *     beforehand and stops offering it once it is given.
 * [2] Their later calls: nothing more.
 * [3] Five racing first calls by another new player: one bonus between them.
 * [4] An account that already existed: nothing.
 * [5] With welcome_bonus_enabled off, a new player gets nothing.
 *
 * The setting it changes is put back as it was, whatever happens. Every
 * document created for the test players is tagged and deleted at the end.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const mongoose = require('mongoose');

const BACKEND = path.join(__dirname, '..');
const PORT = 3110;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_welcome-bonus.server.log');

const stamp = Date.now();
const tag = 'WB' + stamp;
const tagRe = new RegExp('^' + tag);
const uidW = tag + 'W';       // polls until the server is ready
const uidA = tag + 'A';       // signs up: [1], [2]
const uidB = tag + 'B';       // signs up with five calls at once: [3]
const uidOld = tag + 'OLD';   // had an account before: [4]
const uidOff = tag + 'OFF';   // signs up while the Welcome Bonus is switched off: [5]

let server = null;
let logFd = null;
let targetConfirmed = false;
let failures = 0;
let User, Bonus, Config;
let switchBefore;             // welcome_bonus_enabled as found, once changed (null: absent)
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

// Messages are sent without waiting, so allow a moment.
async function waitFor(fn, ms = 8000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        const v = await fn();
        if (v) return v;
        await sleep(200);
    }
    return null;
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
    ({ User, Bonus, Config } = require('../models'));
    const notes = db.collection('test_notifications');

    console.log('  Starting a test server on port ' + PORT + ' ...');
    logFd = fs.openSync(LOG, 'w');
    server = spawn(process.execPath, ['-r', path.join(__dirname, 'notifications-stub.preload.cjs'), 'index.js'], {
        cwd: BACKEND,
        env: { ...process.env, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', PORT: String(PORT) },
        stdio: ['ignore', logFd, logFd]
    });
    await waitForServer();
    console.log('  Server ready.');

    // Read after start-up, which seeds any missing setting, the way
    // utils/bonusProcessor.js reads them.
    const raw = async key => { const d = await Config.findOne({ key }).lean(); return d ? d.value : undefined; };
    const enabled = await raw('welcome_bonus_enabled');
    const amount = (await raw('welcome_bonus')) ?? 100000;
    const multiplier = (await raw('welcome_bonus_wagering_multiplier')) ?? 3;
    const minRounds = (await raw('welcome_bonus_min_rounds')) ?? 5;
    console.log('  Welcome Bonus: ' + amount + ' kobo, ' + multiplier + 'x play-through over at least ' + minRounds + ' rounds' + (enabled === false ? ' (switched off)' : ''));
    if (enabled === false) throw new Error('welcome_bonus_enabled is off in colorpool_test; switch it on to run this test');
    if (!(amount > 0)) throw new Error('welcome_bonus is not a positive amount in colorpool_test: ' + JSON.stringify(amount));

    const userDoc = uid => User.findOne({ userId: uid }).lean();
    const welcomeBonuses = uid => Bonus.find({ userId: uid, bonusType: 'WELCOME_BONUS' }).lean();
    const offered = async uid => ((await call('GET', uid, '/bonuses/active')).body.data || []).find(x => x.type === 'WELCOME_BONUS');

    // ------------------------------------------------------------------ [1]
    console.log('\n  [1] A new player\'s first call');
    const promise = await offered(uidA);
    check('beforehand, the bonus screen offers the Welcome Bonus', promise && promise.status === 'AVAILABLE' && promise.amount === amount / 100, JSON.stringify(promise));
    const first = await call('GET', uidA, '/game-state');
    check('the first call answers', first.status === 200 && first.body.success, first.status);
    const aBonuses = await welcomeBonuses(uidA);
    const bonus = aBonuses[0];
    check('one Welcome Bonus given', aBonuses.length === 1 && bonus.status === 'CLAIMED' && bonus.amount === amount, JSON.stringify(aBonuses.map(b => [b.status, b.amount])));
    check('with the configured play-through', bonus && bonus.wageringRequired === amount * multiplier && bonus.roundsRequired === minRounds && bonus.conversionStatus === 'LOCKED',
        bonus && JSON.stringify({ wageringRequired: bonus.wageringRequired, roundsRequired: bonus.roundsRequired, conversionStatus: bonus.conversionStatus }));
    const a = await userDoc(uidA);
    check('in the bonus wallet, not the cash balance', a && a.bonusWallet === amount && (a.balance || 0) === 0, a && JSON.stringify({ bonusWallet: a.bonusWallet, balance: a.balance }));
    const message = bonus ? await waitFor(() => notes.findOne({ uid: uidA, idempotencyKey: 'bonus_' + bonus._id })) : null;
    check('the player is told', message && /Welcome Bonus/.test(message.title || ''), message ? message.title : 'no message');
    check('the bonus screen stops offering it', !(await offered(uidA)), 'still offered');

    // ------------------------------------------------------------------ [2]
    console.log('\n  [2] Their later calls');
    const again = [await call('GET', uidA, '/game-state'), await call('GET', uidA, '/game-state')];
    const aAfter = await userDoc(uidA);
    check('nothing more', again.every(r => r.status === 200) && (await welcomeBonuses(uidA)).length === 1 && aAfter.bonusWallet === amount,
        JSON.stringify({ statuses: again.map(r => r.status), bonusWallet: aAfter.bonusWallet }));

    // ------------------------------------------------------------------ [3]
    console.log('\n  [3] Five racing first calls by another new player');
    const race = await Promise.all(Array.from({ length: 5 }, () => call('GET', uidB, '/game-state')));
    check('all five answer', race.every(r => r.status === 200 && r.body.success), JSON.stringify(race.map(r => r.status)));
    const bBonuses = await welcomeBonuses(uidB);
    const b = await userDoc(uidB);
    check('one bonus between them', bBonuses.length === 1 && b && b.bonusWallet === amount, bBonuses.length + ' bonuses, wallet ' + (b && b.bonusWallet));

    // ------------------------------------------------------------------ [4]
    console.log('\n  [4] An account that already existed');
    await User.create({ userId: uidOld, email: uidOld.toLowerCase() + '@test.local' });
    const oldCall = await call('GET', uidOld, '/game-state');
    const old = await userDoc(uidOld);
    check('gets nothing', oldCall.status === 200 && (await welcomeBonuses(uidOld)).length === 0 && !(old.bonusWallet > 0),
        oldCall.status + ' ' + JSON.stringify({ bonusWallet: old.bonusWallet }));

    // ------------------------------------------------------------------ [5]
    console.log('\n  [5] With the Welcome Bonus switched off');
    switchBefore = await Config.findOne({ key: 'welcome_bonus_enabled' }).lean();
    await Config.updateOne({ key: 'welcome_bonus_enabled' }, { $set: { value: false } }, { upsert: true });
    check('the bonus screen does not offer it', !(await offered(uidOff)), 'offered');
    const offCall = await call('GET', uidOff, '/game-state');
    const off = await userDoc(uidOff);
    check('a new player gets nothing', offCall.status === 200 && off && (await welcomeBonuses(uidOff)).length === 0 && !(off.bonusWallet > 0),
        offCall.status + ' ' + JSON.stringify(off && { bonusWallet: off.bonusWallet }));
    await restoreSwitch();
}

async function restoreSwitch() {
    if (switchBefore === undefined) return;
    if (switchBefore) await Config.updateOne({ key: 'welcome_bonus_enabled' }, { $set: { value: switchBefore.value } });
    else await Config.deleteOne({ key: 'welcome_bonus_enabled' });
    switchBefore = undefined;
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
            try { await restoreSwitch(); }
            catch (e) { failures++; console.log('\n  COULD NOT PUT welcome_bonus_enabled BACK: ' + e.message); }
            try { await cleanup(); console.log('\n  Stopped the test server and deleted every ' + tag + ' document'); }
            catch (e) { console.log('\n  Cleanup failed: ' + e.message); }
        }
        await mongoose.disconnect();
        if (failures === 0) { try { fs.unlinkSync(LOG); } catch (e) { /* nothing to remove */ } }
        else console.log('  Server log kept at ' + LOG);
        console.log(failures === 0 ? '\n  ALL PASSED\n' : '\n  ' + failures + ' FAILED\n');
        process.exit(failures === 0 ? 0 : 1);
    });
