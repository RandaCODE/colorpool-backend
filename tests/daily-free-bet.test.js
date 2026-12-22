/**
 * DAILY FREE BET: the daily bonus is a ₦100 free bet (POST /claim-bonus)
 *
 * It used to put ₦100 of cash into the balance, which a player who never
 * deposited could save up and withdraw. Now it is a free bet like the referral
 * one: a win pays the winnings and the free stake is not returned.
 *
 * Starts a throwaway copy of the server on port 3112 against colorpool_test,
 * with notifications going to colorpool_test.test_notifications
 * (tests/notifications-stub.preload.cjs), and creates its own players through
 * GET /game-state. Every document it made is deleted at the end; the database
 * is not dropped.
 *
 *     node tests/daily-free-bet.test.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const mongoose = require('mongoose');

const BACKEND = path.join(__dirname, '..');
const PORT = 3112;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_daily-free-bet.server.log');
const DAY = 86400000;

const stamp = String(Date.now());
const tag = 'DFB' + stamp;
const tagRe = new RegExp('^' + tag);
const uidA = tag + 'a', uidB = tag + 'b', uidC = tag + 'c', uidD = tag + 'd';

let server = null;
let logFd = null;
let targetConfirmed = false;
let failures = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function check(label, cond, detail) {
    if (cond) console.log('  PASS  ' + label);
    else { failures++; console.log('  FAIL  ' + label + (detail !== undefined ? '   got: ' + detail : '')); }
}

async function call(method, uid, urlPath, body) {
    const r = await fetch(BASE + urlPath, {
        method,
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer SYNTH_TOKEN_' + uid },
        body: body ? JSON.stringify(body) : undefined
    });
    let json = {};
    try { json = await r.json(); } catch (e) { /* not JSON */ }
    return { status: r.status, body: json };
}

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

async function main() {
    await mongoose.connect(process.env.MONGO_URI);
    const db = mongoose.connection.db;
    const host = mongoose.connection.host;
    if (db.databaseName !== 'colorpool_test' || !['127.0.0.1', 'localhost'].includes(host)) {
        throw new Error('Refusing to run: this test writes players and must target colorpool_test on localhost, not ' + db.databaseName + ' on ' + host);
    }
    targetConfirmed = true;
    console.log('\n  Target: ' + db.databaseName + ' on ' + host + ', players ' + tag + '*');
    const { User, Transaction, Config } = require('../models');

    logFd = fs.openSync(LOG, 'w');
    server = spawn(process.execPath, ['-r', path.join(__dirname, 'notifications-stub.preload.cjs'), 'index.js'], {
        cwd: BACKEND,
        env: { ...process.env, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', PORT: String(PORT) },
        stdio: ['ignore', logFd, logFd]
    });
    await waitForServer();

    const cfg = await Config.findOne({ key: 'free_bet_expiry_days' }).lean();
    const days = cfg && Number(cfg.value) > 0 ? Number(cfg.value) : 7;
    const userDoc = uid => User.findOne({ userId: uid }).lean();
    const txs = (uid, type) => Transaction.find({ userId: uid, type }).lean();
    const notes = db.collection('test_notifications');

    for (const uid of [uidA, uidB, uidC, uidD]) {
        const r = await call('GET', uid, '/game-state');
        if (r.status !== 200) throw new Error('could not create ' + uid + ': HTTP ' + r.status + ' ' + JSON.stringify(r.body));
    }

    console.log('\n  [1] First claim: a free bet, not cash');
    const before = await userDoc(uidA);
    const bonusTxBefore = (await txs(uidA, 'bonus')).length;
    const r1 = await call('POST', uidA, '/claim-bonus', {});
    const t1 = Date.now();
    const a1 = await userDoc(uidA);
    check('accepted', r1.status === 200 && r1.body.success === true, r1.status + ' ' + JSON.stringify(r1.body));
    check('cash balance unchanged', a1.balance === before.balance, before.balance + ' -> ' + a1.balance);
    check('free-bet balance +N100', a1.freeBetBalance === (before.freeBetBalance || 0) + 10000, a1.freeBetBalance);
    check('usable for ' + days + ' days', near(a1.freeBetExpiresAt, t1 + days * DAY), a1.freeBetExpiresAt);
    check('counted in lifetime free bets', a1.totalFreeBetGranted === (before.totalFreeBetGranted || 0) + 10000, a1.totalFreeBetGranted);
    check('claim time recorded', near(a1.lastBonusClaimTime, t1), a1.lastBonusClaimTime);
    const d = r1.body.data || {};
    check('reply: unchanged cash for older apps, and the free bet', d.balance === before.balance / 100 && d.freeBetBalance === a1.freeBetBalance / 100 && near(d.freeBetExpiresAt, t1 + days * DAY),
        JSON.stringify(d));
    const fb = await txs(uidA, 'free_bet');
    check('one free_bet record, marked as a free bet', fb.length === 1 && fb[0].isFreeBet === true && fb[0].amount === 10000 && fb[0].balanceAfter === before.balance,
        JSON.stringify(fb.map(t => ({ amount: t.amount, isFreeBet: t.isFreeBet, balanceAfter: t.balanceAfter }))));
    check('no cash "bonus" record', (await txs(uidA, 'bonus')).length === bonusTxBefore, (await txs(uidA, 'bonus')).length + ' (was ' + bonusTxBefore + ')');
    const note = await waitFor(() => notes.findOne({ uid: uidA, title: 'Daily Free Bet 🎁' }));
    check('notification says free bet', note && /₦100 free bet/.test(note.body) && new RegExp('within ' + days + ' day').test(note.body) && /free stake is not returned/.test(note.body),
        note ? note.body : 'none');
    const gs = await call('GET', uidA, '/game-state');
    const gsd = (gs.body && gs.body.data) || {};
    check('game state: claimed, and the free bet is offered', gsd.canClaimBonus === false && Number(gsd.freeBetBalance) === 100,
        JSON.stringify({ canClaimBonus: gsd.canClaimBonus, freeBetBalance: gsd.freeBetBalance }));

    console.log('\n  [2] Second claim the same day');
    const r2 = await call('POST', uidA, '/claim-bonus', {});
    const a2 = await userDoc(uidA);
    check('refused', r2.status === 400 && /Already claimed/.test(r2.body.error || ''), r2.status + ' ' + JSON.stringify(r2.body));
    check('free bet unchanged', a2.freeBetBalance === a1.freeBetBalance, a2.freeBetBalance);
    check('still one free_bet record', (await txs(uidA, 'free_bet')).length === 1, (await txs(uidA, 'free_bet')).length);

    const lastClaimed = new Date(Date.now() - DAY - 60000);
    console.log('\n  [3] An expired free bet is cleared, not brought back');
    await User.updateOne({ userId: uidB }, { $set: { freeBetBalance: 50000, freeBetExpiresAt: new Date(Date.now() - 3600000), lastBonusClaimTime: lastClaimed } });
    const r3 = await call('POST', uidB, '/claim-bonus', {});
    const b3 = await userDoc(uidB);
    check('accepted', r3.status === 200, r3.status + ' ' + JSON.stringify(r3.body));
    check('balance is the new N100 only', b3.freeBetBalance === 10000, b3.freeBetBalance);
    check('new date, ' + days + ' days out', near(b3.freeBetExpiresAt, Date.now() + days * DAY), b3.freeBetExpiresAt);

    console.log('\n  [4] A running free bet with a later date keeps it');
    const later = new Date(Date.now() + (days + 3) * DAY);
    await User.updateOne({ userId: uidC }, { $set: { freeBetBalance: 50000, freeBetExpiresAt: later, lastBonusClaimTime: lastClaimed } });
    const r4 = await call('POST', uidC, '/claim-bonus', {});
    const c4 = await userDoc(uidC);
    check('accepted', r4.status === 200, r4.status + ' ' + JSON.stringify(r4.body));
    check('N100 added to it', c4.freeBetBalance === 60000, c4.freeBetBalance);
    check('its later date kept', new Date(c4.freeBetExpiresAt).getTime() === later.getTime(), c4.freeBetExpiresAt);

    console.log('\n  [5] A running free bet with an earlier date gets the new one');
    await User.updateOne({ userId: uidD }, { $set: { freeBetBalance: 50000, freeBetExpiresAt: new Date(Date.now() + DAY), lastBonusClaimTime: lastClaimed } });
    const r5 = await call('POST', uidD, '/claim-bonus', {});
    const d5 = await userDoc(uidD);
    check('accepted', r5.status === 200, r5.status + ' ' + JSON.stringify(r5.body));
    check('N100 added to it', d5.freeBetBalance === 60000, d5.freeBetBalance);
    check('moved out to ' + days + ' days', near(d5.freeBetExpiresAt, Date.now() + days * DAY), d5.freeBetExpiresAt);

    console.log('\n  [6] The next claim, a day later');
    await User.updateOne({ userId: uidA }, { $set: { lastBonusClaimTime: lastClaimed } });
    const r6 = await call('POST', uidA, '/claim-bonus', {});
    const a6 = await userDoc(uidA);
    check('accepted', r6.status === 200, r6.status + ' ' + JSON.stringify(r6.body));
    check('a second N100 on top', a6.freeBetBalance === a1.freeBetBalance + 10000, a6.freeBetBalance);
    check('cash still unchanged', a6.balance === before.balance, a6.balance);
}

async function stopServer() {
    if (!server || server.exitCode !== null) return;
    const exited = new Promise(r => server.once('exit', r));
    server.kill();
    await Promise.race([exited, sleep(8000)]);
}

// Every document owned by or about a test player, in any collection.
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
        if (mongoose.connection.readyState) await mongoose.disconnect();
        if (failures === 0) { try { fs.unlinkSync(LOG); } catch (e) { /* nothing to remove */ } }
        else if (fs.existsSync(LOG)) console.log('  Server log kept at ' + LOG);
        console.log(failures === 0 ? '\n  ALL PASSED\n' : '\n  ' + failures + ' FAILED\n');
        process.exit(failures === 0 ? 0 : 1);
    });
