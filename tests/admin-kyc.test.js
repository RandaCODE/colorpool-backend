/**
 * ADMIN KYC: identity checks reviewed through the server (/admin/kyc)
 *
 * The admin app used to approve KYC by writing to Firestore itself, while the
 * withdrawal check reads kycStatus from the player's record in MongoDB, which
 * nothing updated: every withdrawal was refused, approved or not. Now a review
 * goes through the server and updates both, and puts the game record back if
 * the Firestore one cannot be changed.
 *
 * Starts a throwaway copy of the server on port 3114 against colorpool_test,
 * with notifications going to colorpool_test.test_notifications and KYC
 * records read from colorpool_test.test_kyc instead of Firestore
 * (tests/notifications-stub.preload.cjs, tests/kyc-store-stub.preload.cjs).
 * Signs in as admin with TEST_TOKEN_1, marking TEST_UID_1 as an admin for the
 * run and putting it back afterwards. Every document it made is deleted at the
 * end; the database is not dropped.
 *
 *     node tests/admin-kyc.test.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const mongoose = require('mongoose');

const BACKEND = path.join(__dirname, '..');
const PORT = 3114;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_admin-kyc.server.log');
const ADMIN_TOKEN = process.env.TEST_TOKEN_1;
const ADMIN_UID = process.env.TEST_UID_1;

const stamp = String(Date.now());
const tag = 'KYC' + stamp;
const tagRe = new RegExp('^' + tag);
const k1 = tag + 'a', k2 = tag + 'b', k3 = tag + 'c', ghost = tag + 'ghost', nobody = tag + 'nobody';

let server = null;
let logFd = null;
let targetConfirmed = false;
let adminBefore;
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
    const { User } = require('../models');
    const notes = db.collection('test_notifications');
    const kyc = db.collection('test_kyc');

    adminBefore = await User.findOne({ userId: ADMIN_UID }).select('isAdmin').lean();
    await User.updateOne({ userId: ADMIN_UID }, { $set: { isAdmin: true } }, { upsert: true });

    logFd = fs.openSync(LOG, 'w');
    server = spawn(process.execPath, [
        '-r', path.join(__dirname, 'notifications-stub.preload.cjs'),
        '-r', path.join(__dirname, 'kyc-store-stub.preload.cjs'),
        '-r', path.join(__dirname, 'bank-lookup-stub.preload.cjs'),
        'index.js'
    ], {
        cwd: BACKEND,
        env: { ...process.env, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', PORT: String(PORT) },
        stdio: ['ignore', logFd, logFd]
    });
    await waitForServer();
    check('test server reads KYC from the test database', fs.readFileSync(LOG, 'utf8').includes('[test kyc]'));

    for (const uid of [k1, k2, k3]) {
        const r = await call('GET', 'SYNTH_TOKEN_' + uid, '/game-state');
        if (r.status !== 200) throw new Error('could not create ' + uid + ': HTTP ' + r.status + ' ' + JSON.stringify(r.body));
    }
    // What the app writes when a player submits.
    const submitted = (uid, minutesAgo, extra = {}) => ({
        _id: uid, uid,
        firstName: 'Ada', lastName: 'Obi', email: uid.toLowerCase() + '@example.com', phoneNumber: '08000000000',
        dob: '1990-01-01', address: '1 Test Street', city: 'Lagos', state: 'Lagos', country: 'Nigeria',
        balance: 999, fcmToken: 'not-for-admins',
        kyc: { idType: 'nin', frontImage: 'https://example.com/' + uid + '/front.jpg', backImage: 'https://example.com/' + uid + '/back.jpg', selfieUrl: 'https://example.com/' + uid + '/selfie.jpg', status: 'pending', submittedAt: new Date(Date.now() - minutesAgo * 60000) },
        kycStatus: 'pending',
        ...extra
    });
    await kyc.insertMany([submitted(k1, 60), submitted(k2, 10), submitted(k3, 30, { failWrites: true }), submitted(ghost, 5)]);
    await User.updateOne({ userId: k1 }, { $set: { totalDeposited: 500000, totalWagered: 0 } });
    const bank = { bankName: 'Test Bank', accountNumber: '0123456789', bankCode: '999', accountName: 'Ada Obi' };
    const tryWithdraw = uid => call('POST', 'SYNTH_TOKEN_' + uid, '/withdraw', { amount: 2000, bankDetails: bank });
    const mongoStatus = async uid => ((await User.findOne({ userId: uid }).select('kycStatus').lean()) || {}).kycStatus;

    console.log('\n  [1] The pending list');
    const l1 = await asAdmin('GET', '/admin/kyc?status=pending');
    const mine = (l1.body.data || []).filter(r => tagRe.test(r.uid));
    check('listed', l1.status === 200 && l1.body.success === true, l1.status + ' ' + JSON.stringify(l1.body).slice(0, 150));
    check('all four, newest first', mine.map(r => r.uid).join() === [ghost, k2, k3, k1].join(), JSON.stringify(mine.map(r => r.uid)));
    const a = mine.find(r => r.uid === k1) || { kyc: {} };
    check('the fields the screens show', a.firstName === 'Ada' && a.lastName === 'Obi' && a.city === 'Lagos' && a.kyc.idType === 'nin' && /front\.jpg$/.test(a.kyc.frontImage) && /selfie\.jpg$/.test(a.kyc.selfieUrl) && a.kyc.status === 'pending',
        JSON.stringify(a));
    check('submission time as text', typeof a.kyc.submittedAt === 'string' && !isNaN(Date.parse(a.kyc.submittedAt)), a.kyc.submittedAt);
    check('nothing else from the record', a.balance === undefined && a.fcmToken === undefined && a.kycStatus === undefined, JSON.stringify(Object.keys(a)));
    const l1b = await asAdmin('GET', '/admin/kyc?status=everything');
    check('unknown status refused', l1b.status === 400, l1b.status);

    console.log('\n  [2] Approve');
    const w0 = await tryWithdraw(k1);
    // No identity check below ₦10m withdrawn in total (tests/withdrawal-rules.test.js):
    // the first rule in the way is wagering.
    check('before: not refused for KYC (next rule: wagering)', w0.status === 403 && /wager/i.test(w0.body.error || '') && w0.body.status !== 'ID_REQUIRED' && !/KYC|identity/i.test(w0.body.error || ''), w0.status + ' ' + JSON.stringify(w0.body));
    const r2 = await asAdmin('POST', '/admin/kyc/' + k1 + '/approve');
    check('accepted', r2.status === 200 && r2.body.success === true && r2.body.data.kycStatus === 'verified', r2.status + ' ' + JSON.stringify(r2.body));
    check('game record verified', (await mongoStatus(k1)) === 'verified', await mongoStatus(k1));
    const f2 = await kyc.findOne({ _id: k1 });
    check('KYC record verified, reviewer and time set', f2.kyc.status === 'verified' && f2.kycStatus === 'verified' && f2.kyc.reviewedBy === ADMIN_UID && f2.kyc.reviewedAt instanceof Date,
        JSON.stringify({ status: f2.kyc.status, kycStatus: f2.kycStatus, reviewedAt: f2.kyc.reviewedAt }));
    const n2 = await waitFor(() => notes.findOne({ uid: k1, type: 'kyc' }));
    check('player told', n2 && n2.title === 'Identity Verified ✅' && n2.route === '/kyc', n2 ? n2.title : 'none');
    const w1 = await tryWithdraw(k1);
    check('after: no longer refused for KYC (next rule: wagering)', w1.status === 403 && /wager/i.test(w1.body.error || '') && !/KYC/.test(w1.body.error || ''), w1.status + ' ' + JSON.stringify(w1.body));
    const lv = await asAdmin('GET', '/admin/kyc?status=verified');
    const lp = await asAdmin('GET', '/admin/kyc?status=pending');
    check('moved from pending to verified', (lv.body.data || []).some(r => r.uid === k1 && r.kyc.reviewedAt) && !(lp.body.data || []).some(r => r.uid === k1));

    console.log('\n  [3] Reject');
    const r3a = await asAdmin('POST', '/admin/kyc/' + k2 + '/reject', {});
    check('no reason refused', r3a.status === 400, r3a.status + ' ' + JSON.stringify(r3a.body));
    const r3b = await asAdmin('POST', '/admin/kyc/' + k2 + '/reject', { reason: 'x'.repeat(301) });
    check('over 300 characters refused', r3b.status === 400, r3b.status);
    check('nothing changed by the refusals', (await mongoStatus(k2)) === 'none' && (await kyc.findOne({ _id: k2 })).kyc.status === 'pending', await mongoStatus(k2));
    const r3c = await asAdmin('POST', '/admin/kyc/' + k2 + '/reject', { reason: '  The photo of the ID is blurry  ' });
    check('accepted', r3c.status === 200 && r3c.body.data.kycStatus === 'rejected', r3c.status + ' ' + JSON.stringify(r3c.body));
    const f3 = await kyc.findOne({ _id: k2 });
    check('both records rejected, with the reason', (await mongoStatus(k2)) === 'rejected' && f3.kyc.status === 'rejected' && f3.kyc.rejectionReason === 'The photo of the ID is blurry',
        JSON.stringify({ mongo: await mongoStatus(k2), status: f3.kyc.status, reason: f3.kyc.rejectionReason }));
    const n3 = await waitFor(() => notes.findOne({ uid: k2, type: 'kyc' }));
    check('player told why', n3 && /The photo of the ID is blurry/.test(n3.body) && /submit again/.test(n3.body), n3 ? n3.body : 'none');
    const r3d = await asAdmin('POST', '/admin/kyc/' + k2 + '/approve');
    const f3d = await kyc.findOne({ _id: k2 });
    check('approved later: verified, old reason cleared', r3d.status === 200 && (await mongoStatus(k2)) === 'verified' && f3d.kyc.status === 'verified' && f3d.kyc.rejectionReason === undefined,
        JSON.stringify({ status: r3d.status, reason: f3d.kyc.rejectionReason }));

    console.log('\n  [4] Firestore cannot be written');
    const r4 = await asAdmin('POST', '/admin/kyc/' + k3 + '/approve');
    check('reported, nothing changed', r4.status === 502 && /nothing was changed/.test(r4.body.error || ''), r4.status + ' ' + JSON.stringify(r4.body));
    check('game record put back', (await mongoStatus(k3)) === 'none', await mongoStatus(k3));
    check('KYC record still pending', (await kyc.findOne({ _id: k3 })).kyc.status === 'pending');
    await sleep(800);
    check('player not told anything', !(await notes.findOne({ uid: k3, type: 'kyc' })));

    console.log('\n  [5] Players that cannot be reviewed');
    const r5a = await asAdmin('POST', '/admin/kyc/' + ghost + '/approve');
    check('no game account: refused', r5a.status === 404 && /no account/.test(r5a.body.error || ''), r5a.status + ' ' + JSON.stringify(r5a.body));
    check('its KYC record untouched', (await kyc.findOne({ _id: ghost })).kyc.status === 'pending');
    const r5b = await asAdmin('POST', '/admin/kyc/' + nobody + '/approve');
    check('nothing submitted: refused', r5b.status === 404 && /not submitted/.test(r5b.body.error || ''), r5b.status + ' ' + JSON.stringify(r5b.body));
    const r5c = await asAdmin('POST', '/admin/kyc/' + encodeURIComponent('a b$') + '/approve');
    check('malformed id refused', r5c.status === 400, r5c.status);

    console.log('\n  [6] Only admins');
    const r6a = await call('GET', 'SYNTH_TOKEN_' + k1, '/admin/kyc?status=pending');
    const r6b = await call('POST', 'SYNTH_TOKEN_' + k3, '/admin/kyc/' + k3 + '/approve');
    check('a player can neither list nor approve', [401, 403].includes(r6a.status) && [401, 403].includes(r6b.status) && (await mongoStatus(k3)) === 'none', r6a.status + ' ' + r6b.status);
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
