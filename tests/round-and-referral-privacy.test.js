/**
 * ROUND AND REFERRAL PRIVACY: Verify Fairness and the referral code check
 *
 * Starts a throwaway copy of the server on port 3109 against colorpool_test.
 *
 * Verify Fairness (GET /round/:roundId): any player can look up any finished
 * round. A round is written with everything a real one holds (players' names,
 * ids and stakes, house figures, an admin's forced result and reason) and the
 * reply must carry only what the screen reads: round id, time, winner, winning
 * colour, server seed, its hash and the client seed.
 *
 * Referral code check (POST /referral/validate): the inviter's name follows the
 * Live Bets rule, never more than two letters of an email address.
 *
 * Invite list (GET /referral/history): a player who signs up with the code is
 * listed for the inviter under the same rule.
 *
 * The referral programme is switched on for the run if it was off, and put back
 * as it was. Notifications go to colorpool_test
 * (tests/notifications-stub.preload.cjs). Every document created for the test is
 * tagged and deleted at the end; the database is not dropped.
 *
 *     node tests/round-and-referral-privacy.test.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const mongoose = require('mongoose');

const BACKEND = path.join(__dirname, '..');
const PORT = 3109;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_round-and-referral-privacy.server.log');
const ROUND_FIELDS = ['clientSeed', 'createdAt', 'roundId', 'serverSeed', 'serverSeedHash', 'winner', 'winningColor'];

const stamp = Date.now();
const tag = 'RR' + stamp;
const tagRe = new RegExp('^' + tag);
const viewer = tag + 'V';
const roundId = tag + '-ROUND';
const inviter = { uid: tag + 'I', local: 'tunde.bakare' + stamp, code: ('Q' + stamp.toString(36)).toUpperCase() };

let server = null;
let logFd = null;
let targetConfirmed = false;
let failures = 0;
let referralSetting = null; // the referral_enabled setting as it was, to put back
let referralSettingRead = false; // only a setting the test may have changed is put back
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
    const { Round, User, Config } = require('../models');

    // A settled round with every field a real one can hold, written straight to
    // the collection so nothing is dropped on the way in.
    const seeds = { serverSeed: 'srv-' + stamp, serverSeedHash: 'hash-' + stamp, clientSeed: 'cli-' + stamp };
    await db.collection(Round.collection.name).insertOne({
        roundId, winner: 'blue', winningColor: 'blue', ...seeds,
        totalPool: 1234500, greenPool: 400000, purplePool: 334500, bluePool: 500000, totalPayout: 2500000,
        freeBetStake: 0, houseProfit: 4242424, houseEdge: 0.05, playerCount: 3,
        isForced: true, forcedBy: tag + 'ADMIN', forcedAt: new Date(), forcedReason: 'reason-' + stamp, forcedWinner: 'blue',
        riskSnapshot: { green: 1, purple: 2, blue: 3 },
        colorStats: { green: { count: 1, amount: 400000 }, purple: { count: 1, amount: 334500 }, blue: { count: 1, amount: 500000 } },
        winningPlayers: [{ username: 'ngozi.okafor' + stamp, userId: tag + 'P1', betAmount: 500000, winningAmount: 2500000 }],
        losingPlayers: [{ username: 'LuckyKemi' + stamp, userId: tag + 'P2', color: 'green', betAmount: 400000 }],
        createdAt: new Date(Date.now() - 60000), settledAt: new Date(Date.now() - 55000)
    });

    // An inviter who never chose a name: their account carries only an email.
    await User.create({ userId: inviter.uid, email: inviter.local + '@test.local', referralCode: inviter.code, balance: 0 });
    referralSetting = await Config.findOne({ key: 'referral_enabled' }).lean();
    referralSettingRead = true;
    await Config.updateOne({ key: 'referral_enabled' }, { $set: { value: true } }, { upsert: true });

    console.log('  Starting a test server on port ' + PORT + ' ...');
    logFd = fs.openSync(LOG, 'w');
    server = spawn(process.execPath, ['-r', path.join(__dirname, 'notifications-stub.preload.cjs'), 'index.js'], {
        cwd: BACKEND,
        env: { ...process.env, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', PORT: String(PORT) },
        stdio: ['ignore', logFd, logFd]
    });
    await waitForServer();
    console.log('  Server ready.');

    console.log('\n  Verify Fairness');
    const r = await call('GET', viewer, '/round/' + roundId);
    const d = r.body.data || {};
    check('GET /round/:roundId answers', r.status === 200 && r.body.success === true && !!r.body.data, r.status);
    const keys = Object.keys(d).sort();
    check('it carries only ' + ROUND_FIELDS.join(', '), JSON.stringify(keys) === JSON.stringify(ROUND_FIELDS), keys.join(', '));
    check('the round id, colour and seeds are the round\'s own, so the result can still be checked',
        d.roundId === roundId && d.winner === 'blue' && d.winningColor === 'blue' && d.serverSeed === seeds.serverSeed
        && d.serverSeedHash === seeds.serverSeedHash && d.clientSeed === seeds.clientSeed && !Number.isNaN(Date.parse(d.createdAt)), JSON.stringify(d));
    const leaked = [tag + 'P1', tag + 'P2', tag + 'ADMIN', 'ngozi.okafor', 'LuckyKemi', 'reason-' + stamp, '4242424', '42424.24', 'orced', 'Players', 'house', 'riskSnapshot', 'Pool']
        .filter(s => r.text.includes(s));
    check('no player names, ids or stakes, house figures, or forced-result details', leaked.length === 0, leaked.join(', '));
    const missing = await call('GET', viewer, '/round/' + tag + '-NO-SUCH-ROUND');
    check('an unknown round still answers with no data, as before', missing.status === 200 && missing.body.success === true && missing.body.data === null,
        missing.status + ' ' + JSON.stringify(missing.body));

    console.log('\n  Referral code check');
    const v = await call('POST', viewer, '/referral/validate', { code: inviter.code.toLowerCase() });
    check('a valid code is still accepted', v.status === 200 && v.body.success === true, v.status + ' ' + JSON.stringify(v.body));
    check('the inviter\'s email name is cut to its first two letters (tu***)', v.body.referrerName === 'tu***', v.body.referrerName);
    check('no more of the inviter\'s email address in the reply', !v.text.toLowerCase().includes(inviter.local.toLowerCase()) && !v.text.includes('@'), v.text);
    const self = await call('POST', inviter.uid, '/referral/validate', { code: inviter.code });
    check('the inviter still cannot use their own code', self.status === 400, self.status);

    console.log('\n  Invite list');
    const joiner = tag + 'N';
    const joined = await call('GET', joiner, '/game-state?ref=' + encodeURIComponent(inviter.code));
    check('a new player signs up with the code', joined.status === 200 && joined.body.success === true, joined.status);
    const list = (await call('GET', inviter.uid, '/referral/history')).body.data || [];
    const shortName = joiner.toLowerCase().slice(0, 2) + '***';
    check('the inviter\'s list shows the new player\'s email name cut to two letters (' + shortName + ')',
        list.length === 1 && list[0].username === shortName, JSON.stringify(list.map(h => h.username)));
    check('no more of the new player\'s email address in the list', !JSON.stringify(list).toLowerCase().includes(joiner.toLowerCase()), JSON.stringify(list));
}

async function stopServer() {
    if (!server || server.exitCode !== null) return;
    const exited = new Promise(r => server.once('exit', r));
    server.kill();
    await Promise.race([exited, sleep(8000)]);
}

// Every document owned by or about a test player, in any collection, plus the
// test round. The tag carries this run's millisecond timestamp, so nothing
// outside the run matches. The referral setting goes back as it was.
async function cleanup() {
    const db = mongoose.connection.db;
    const { Round, Config } = require('../models');
    const names = (await db.listCollections().toArray()).map(c => c.name).filter(n => !n.startsWith('system.'));
    for (const name of names) {
        await db.collection(name).deleteMany({ $or: [{ userId: tagRe }, { uid: tagRe }, { referrerId: tagRe }, { referredUserId: tagRe }] });
    }
    await db.collection(Round.collection.name).deleteMany({ roundId: tagRe });
    if (!referralSettingRead) return;
    if (referralSetting) await Config.replaceOne({ _id: referralSetting._id }, referralSetting);
    else await Config.deleteOne({ key: 'referral_enabled' });
}

main()
    .catch(e => { failures++; console.log('  ERROR  ' + e.message); })
    .finally(async () => {
        await stopServer();
        if (logFd !== null) { try { fs.closeSync(logFd); } catch (e) { /* already closed */ } }
        if (targetConfirmed) {
            try { await cleanup(); console.log('\n  Stopped the test server, deleted every ' + tag + ' document and put the referral setting back'); }
            catch (e) { console.log('\n  Cleanup failed: ' + e.message); }
        }
        await mongoose.disconnect();
        if (failures === 0) { try { fs.unlinkSync(LOG); } catch (e) { /* nothing to remove */ } }
        else console.log('  Server log kept at ' + LOG);
        console.log(failures === 0 ? '\n  ALL PASSED\n' : '\n  ' + failures + ' FAILED\n');
        process.exit(failures === 0 ? 0 : 1);
    });
