/**
 * WITHDRAWAL RULES: who a withdrawal may be paid to (utils/payoutIdentity.js)
 *
 * No ID card until the player's withdrawals reach ₦10m in total. Before that,
 * the bank's name for the account must agree with the player's name, the
 * player must be 18 or older, and the name is locked by the first approved
 * withdrawal.
 *
 * Starts a throwaway copy of the server on port 3115 against colorpool_test,
 * with notifications in colorpool_test.test_notifications, Personal details in
 * colorpool_test.test_kyc instead of Firestore, and bank account names from
 * colorpool_test.test_bank_accounts instead of Paystack
 * (tests/notifications-stub.preload.cjs, tests/kyc-store-stub.preload.cjs,
 * tests/bank-lookup-stub.preload.cjs). Signs in as admin with TEST_TOKEN_1,
 * marking TEST_UID_1 as an admin for the run and putting it back afterwards.
 * Automatic payouts (Config auto_payout_enabled) are off for the run, so an
 * approval marks a withdrawal as paid at once; tests/auto-payout.test.js
 * covers them. The setting is put back afterwards.
 * Every document it made is deleted at the end; the database is not dropped.
 *
 *     node tests/withdrawal-rules.test.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const mongoose = require('mongoose');

const BACKEND = path.join(__dirname, '..');
const PORT = 3115;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_withdrawal-rules.server.log');
const ADMIN_TOKEN = process.env.TEST_TOKEN_1;
const ADMIN_UID = process.env.TEST_UID_1;

const stamp = String(Date.now());
const tag = 'WDR' + stamp;
const tagRe = new RegExp('^' + tag);
const P = name => tag + name;
const BANK = '058';
const acct = n => stamp.slice(-8) + String(n).padStart(2, '0');
const bankKeys = [];

let server = null;
let logFd = null;
let targetConfirmed = false;
let adminBefore;
let payoutSettingBefore;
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
const show = r => r.status + ' ' + JSON.stringify(r.body).slice(0, 220);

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
    const { User, Transaction } = require('../models');
    const profiles = db.collection('test_kyc');
    const banks = db.collection('test_bank_accounts');
    const lookups = db.collection('test_bank_lookups');

    adminBefore = await User.findOne({ userId: ADMIN_UID }).select('isAdmin').lean();
    await User.updateOne({ userId: ADMIN_UID }, { $set: { isAdmin: true } }, { upsert: true });
    payoutSettingBefore = await db.collection('configs').findOne({ key: 'auto_payout_enabled' });
    await db.collection('configs').updateOne({ key: 'auto_payout_enabled' }, { $set: { value: false } }, { upsert: true });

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
    const log = fs.readFileSync(LOG, 'utf8');
    check('test server uses the stand-ins for Firestore and Paystack', log.includes('[test kyc]') && log.includes('[test bank]'));

    // Players, their Personal details and their bank accounts.
    const people = {
        A: ['Ada', 'Obi', '1990-05-01'], B: ['Ada', 'Obi', '1991-02-03'], C: ['John', 'Okafor', '1985-11-30'],
        D: ['Musa', 'Bello', '21/07/1988'], E: ['Ada', 'Obi', ''], F: ['Ada', 'Obi', '2012-01-01'], G: null,
        H: ['Ngozi', 'Eze', '1979-09-09'], I: ['Tunde', 'Bakare', '1982-03-14'], J: ['Bola', 'Ade', '1993-06-06'], K: ['Kemi', 'Ajayi', '1990-01-01']
    };
    for (const [k, p] of Object.entries(people)) {
        const uid = P(k);
        const r = await as(uid)('GET', '/game-state');
        if (r.status !== 200) throw new Error('could not create ' + uid + ': ' + show(r));
        await User.updateOne({ userId: uid }, { $set: { balance: 1000000, totalDeposited: 0, totalWagered: 0, kycStatus: 'none' } });
        if (p) await profiles.insertOne({ _id: uid, uid, firstName: p[0], lastName: p[1], dob: p[2] });
    }
    const accounts = {
        1: 'OBI ADA CHIOMA', 2: 'MUSA BELLO', 3: 'NWOSU CHIDI', 4: 'J OKAFOR', 6: null, 7: 'NGOZI EZE', 8: 'TUNDE BAKARE', 9: 'ADE BOLA', 10: 'OBI ADA'
    };
    for (const [n, name] of Object.entries(accounts)) {
        const key = BANK + ':' + acct(n);
        bankKeys.push(key);
        await banks.insertOne(name ? { _id: key, accountName: name } : { _id: key, unavailable: true });
    }
    bankKeys.push(BANK + ':' + acct(5)); // never inserted: an account the bank does not know
    const details = (n, typed = 'Typed By The App') => ({ bankName: 'GTBank', bankCode: BANK, accountNumber: acct(n), accountName: typed });
    const withdraw = (k, n, typed, amount = 2000) => as(P(k))('POST', '/withdraw', { amount, bankDetails: details(n, typed) });
    const balance = async k => ((await User.findOne({ userId: P(k) }).select('balance').lean()) || {}).balance;
    const pendingOf = k => Transaction.findOne({ userId: P(k), type: 'withdrawal', status: 'pending' }).lean();
    const lookupCount = n => lookups.countDocuments({ key: BANK + ':' + acct(n) });

    console.log('\n  [1] No ID card needed: the name matches the bank');
    const r1 = await withdraw('A', 1);
    check('accepted without an identity check', r1.status === 200 && r1.body.success === true, show(r1));
    check('told the bank name and the result', r1.body.data && r1.body.data.nameCheck === 'match' && r1.body.data.accountName === 'OBI ADA CHIOMA', show(r1));
    const t1 = await pendingOf('A');
    check('saved with the bank\'s name, not the typed one', t1 && t1.bankDetails.accountName === 'OBI ADA CHIOMA' && t1.bankDetails.nameCheck === 'match', JSON.stringify(t1 && t1.bankDetails));
    check('the name it was checked against is kept', t1 && t1.payoutIdentity && t1.payoutIdentity.firstName === 'Ada' && t1.payoutIdentity.lastName === 'Obi' && t1.payoutIdentity.dob === '1990-05-01', JSON.stringify(t1 && t1.payoutIdentity));
    check('₦2,000 taken from the balance', (await balance('A')) === 800000, await balance('A'));
    check('the app is told the new balance', r1.body.data && r1.body.data.balance === 8000, show(r1));
    const savedA = await waitFor(async () => { const u = await User.findOne({ userId: P('A') }).select('payoutAccount').lean(); return u && u.payoutAccount && u.payoutAccount.accountName ? u : null; });
    check('the bank\'s answer is kept for next time', savedA && savedA.payoutAccount.accountNumber === acct(1) && savedA.payoutAccount.nameCheck === 'match');

    console.log('\n  [2] Accounts that are not the player\'s');
    const r2a = await withdraw('B', 2);
    check('someone else\'s name: refused', r2a.status === 400 && r2a.body.status === 'NAME_MISMATCH', show(r2a));
    check('the message names both', /MUSA BELLO/.test(r2a.body.error || '') && /Ada Obi/.test(r2a.body.error || ''), r2a.body.error);
    check('nothing taken, nothing saved', (await balance('B')) === 1000000 && !(await pendingOf('B')));
    const r2b = await withdraw('B', 1);
    check('another player\'s account: refused', r2b.status === 400 && r2b.body.status === 'ACCOUNT_IN_USE', show(r2b));
    const r2c = await withdraw('D', 5);
    check('an account the bank does not know: refused', r2c.status === 400 && r2c.body.status === 'ACCOUNT_NOT_FOUND' && /check the account number/.test(r2c.body.error || ''), show(r2c));

    console.log('\n  [3] Only part of the name matches, or the bank cannot be asked');
    const r3a = await withdraw('C', 4);
    check('part of the name: accepted, flagged for the admin', r3a.status === 200 && r3a.body.data.nameCheck === 'partial', show(r3a));
    check('flag saved on the withdrawal', ((await pendingOf('C')) || { bankDetails: {} }).bankDetails.nameCheck === 'partial');
    const r3b = await withdraw('D', 6, 'Musa Bello');
    check('bank cannot be asked: accepted as unchecked', r3b.status === 200 && r3b.body.data.nameCheck === 'unchecked', show(r3b));
    const t3b = await pendingOf('D');
    check('keeps the name the app sent', t3b && t3b.bankDetails.accountName === 'Musa Bello' && t3b.bankDetails.nameCheck === 'unchecked', JSON.stringify(t3b && t3b.bankDetails));

    console.log('\n  [4] Personal details');
    const r4e = await withdraw('E', 10);
    check('no date of birth: refused', r4e.status === 400 && r4e.body.status === 'PROFILE_INCOMPLETE' && /date of birth/.test(r4e.body.error || ''), show(r4e));
    const r4f = await withdraw('F', 10);
    check('under 18: refused', r4f.status === 400 && r4f.body.status === 'UNDERAGE', show(r4f));
    const r4g = await withdraw('G', 10);
    check('no name at all: refused', r4g.status === 400 && r4g.body.status === 'PROFILE_INCOMPLETE' && /first and last name/.test(r4g.body.error || ''), show(r4g));
    check('nothing taken from any of them', [await balance('E'), await balance('F'), await balance('G')].every(b => b === 1000000));
    const d4 = await withdraw('D', 6, 'Musa Bello');
    check('day-first date of birth (21/07/1988) accepted, one withdrawal at a time still applies', d4.status === 400 && /already have a withdrawal/.test(d4.body.error || ''), show(d4));

    console.log('\n  [5] The ID check from ₦10m withdrawn in total');
    const old = (k, kobo, n) => ({ userId: P(k), type: 'withdrawal', amount: -kobo, status: 'success', bankDetails: { accountNumber: acct(n), bankCode: BANK, bankName: 'GTBank', accountName: 'x' } });
    await Transaction.insertMany([old('H', 999900000, 7), old('I', 1000000000, 8)]);
    await User.updateOne({ userId: P('I') }, { $set: { kycStatus: 'pending' } });
    const e5 = await as(P('H'))('GET', '/bonuses/withdrawal-eligibility');
    const ic = (e5.body.data || {}).idCheck || {};
    check('the app is told how far from the ID check', e5.status === 200 && e5.body.data.eligible === true && ic.fromNaira === 10000000 && ic.withdrawnNaira === 9999000 && ic.required === false, show(e5));
    const r5a = await withdraw('H', 7);
    check('₦9,999,000 withdrawn, ₦2,000 more: ID check needed', r5a.status === 403 && r5a.body.status === 'ID_REQUIRED' && /would take your total/.test(r5a.body.error || ''), show(r5a));
    check('nothing taken', (await balance('H')) === 1000000);
    await User.updateOne({ userId: P('H') }, { $set: { kycStatus: 'verified' } });
    const r5b = await withdraw('H', 7);
    check('once the identity check is approved: accepted', r5b.status === 200 && r5b.body.data.nameCheck === 'match', show(r5b));
    const e5i = await as(P('I'))('GET', '/bonuses/withdrawal-eligibility');
    check('₦10m reached: needed for any withdrawal', e5i.body.data && e5i.body.data.eligible === false && e5i.body.data.status === 'ID_REQUIRED' && e5i.body.data.idCheck.required === true, show(e5i));
    const r5c = await withdraw('I', 8);
    check('check submitted but not approved yet: told it is being reviewed', r5c.status === 403 && /being reviewed/.test(r5c.body.error || ''), show(r5c));

    console.log('\n  [6] The name is locked by the first approved withdrawal');
    const a6 = await asAdmin('POST', '/admin/withdrawal-action', { transactionId: String(t1._id), action: 'approve', notes: 'paid' });
    check('approved', a6.status === 200 && a6.body.success === true, show(a6));
    const u6 = await User.findOne({ userId: P('A') }).select('payoutIdentity').lean();
    check('name and date of birth locked on the game record', u6.payoutIdentity && u6.payoutIdentity.lockedAt && u6.payoutIdentity.firstName === 'Ada' && u6.payoutIdentity.lastName === 'Obi', JSON.stringify(u6.payoutIdentity));
    const f6 = await waitFor(async () => { const d = await profiles.findOne({ _id: P('A') }); return d && d.nameLocked === true ? d : null; });
    check('the app is told the name is fixed', !!f6);
    await profiles.updateOne({ _id: P('A') }, { $set: { firstName: 'Chidi', lastName: 'Nwosu' } });
    const r6 = await withdraw('A', 3);
    check('renamed in the app afterwards: still checked against the locked name', r6.status === 400 && r6.body.status === 'NAME_MISMATCH' && /Ada Obi/.test(r6.body.error || ''), show(r6));
    const un = await asAdmin('POST', '/admin/user/unlock-payout-name', { userId: P('A') });
    check('support unlocks it', un.status === 200 && un.body.success === true, show(un));
    const u6b = await User.findOne({ userId: P('A') }).select('payoutIdentity').lean();
    const f6b = await profiles.findOne({ _id: P('A') });
    check('unlocked in both places', u6b.payoutIdentity.lockedAt === null && f6b.nameLocked === false, JSON.stringify(u6b.payoutIdentity) + ' ' + f6b.nameLocked);
    const r6b = await withdraw('A', 3);
    check('then the new name counts', r6b.status === 200 && r6b.body.data.nameCheck === 'match', show(r6b));
    const un2 = await asAdmin('POST', '/admin/user/unlock-payout-name', { userId: P('nobody') });
    check('unlocking a player who does not exist: 404', un2.status === 404, show(un2));
    const un3 = await call('POST', 'SYNTH_TOKEN_' + P('B'), '/admin/user/unlock-payout-name', { userId: P('B') });
    check('a player cannot unlock', [401, 403].includes(un3.status), show(un3));

    console.log('\n  [7] What does not lock the name');
    const tC = await pendingOf('C');
    const a7 = await asAdmin('POST', '/admin/withdrawal-action', { transactionId: String(tC._id), action: 'reject', notes: 'Name only partly matches' });
    const u7 = await User.findOne({ userId: P('C') }).select('payoutIdentity balance').lean();
    check('a rejected withdrawal: refunded, nothing locked', a7.status === 200 && u7.balance === 1000000 && !(u7.payoutIdentity && u7.payoutIdentity.lockedAt), show(a7) + ' ' + JSON.stringify(u7));
    const legacy = await Transaction.create({ userId: P('K'), type: 'withdrawal', amount: -200000, status: 'pending', bankDetails: { accountNumber: acct(11), bankCode: BANK, bankName: 'GTBank', accountName: 'Kemi Ajayi' } });
    const a7b = await asAdmin('POST', '/admin/withdrawal-action', { transactionId: String(legacy._id), action: 'approve' });
    const u7b = await User.findOne({ userId: P('K') }).select('payoutIdentity').lean();
    check('a withdrawal from before the check: approved, nothing locked', a7b.status === 200 && !(u7b.payoutIdentity && u7b.payoutIdentity.lockedAt), show(a7b) + ' ' + JSON.stringify(u7b));

    console.log('\n  [8] Checking an account before saving it');
    const v8 = await as(P('J'))('POST', '/payout/verify-account', { accountNumber: acct(9), bankCode: BANK, bankName: 'GTBank' });
    check('the bank\'s name and the result', v8.status === 200 && v8.body.data.accountName === 'ADE BOLA' && v8.body.data.nameCheck === 'match' && v8.body.data.playerName === 'Bola Ade' && v8.body.data.nameLocked === false, show(v8));
    const v8b = await as(P('J'))('POST', '/payout/verify-account', { accountNumber: acct(2), bankCode: BANK });
    check('someone else\'s account: refused, with the bank\'s name', v8b.status === 400 && v8b.body.status === 'NAME_MISMATCH' && v8b.body.data.accountName === 'MUSA BELLO', show(v8b));
    const v8c = await as(P('J'))('POST', '/payout/verify-account', { accountNumber: '12345', bankCode: BANK });
    check('a malformed account number: refused before the bank is asked', v8c.status === 400, show(v8c));
    const b8 = await as(P('K'))('GET', '/payout/banks');
    check('the bank list comes from the server', b8.status === 200 && Array.isArray(b8.body.data.banks) && b8.body.data.banks.some(b => b.code === '035A'), show(b8));
    bankKeys.push('035A:' + acct(12));
    const v8d = await as(P('K'))('POST', '/payout/verify-account', { accountNumber: acct(12), bankCode: '035A', bankName: 'ALAT by WEMA' });
    check('a bank code with letters is accepted and asked about', v8d.status === 400 && v8d.body.status === 'ACCOUNT_NOT_FOUND' && /ALAT by WEMA/.test(v8d.body.error || ''), show(v8d));
    check('the bank was asked once for the account', (await lookupCount(9)) === 1, await lookupCount(9));
    const w8 = await withdraw('J', 9);
    check('withdrawing to it then', w8.status === 200 && w8.body.data.nameCheck === 'match', show(w8));
    check('reused the answer: the bank was not asked again', (await lookupCount(9)) === 1, await lookupCount(9));

    console.log('\n  [9] At most 10 bank checks an hour per player');
    // J has used 3 of 10: two checks and one withdrawal. The malformed number
    // was refused before the check, so it does not count.
    const results = [];
    for (let i = 0; i < 8; i++) results.push((await as(P('J'))('POST', '/payout/verify-account', { accountNumber: acct(9), bankCode: BANK })).status);
    check('up to 10: answered', results.slice(0, 7).every(s => s === 200), JSON.stringify(results));
    check('the 11th: refused', results[7] === 429, JSON.stringify(results));
    // H has a withdrawal waiting, and the bank was asked once (in [5]).
    const h9 = await withdraw('H', 7);
    check('a withdrawal that cannot go ahead: refused before the bank is asked', h9.status === 400 && /already have a withdrawal/.test(h9.body.error || '') && (await lookupCount(7)) === 1, show(h9) + ' lookups ' + (await lookupCount(7)));
    const other = await as(P('B'))('POST', '/payout/verify-account', { accountNumber: acct(10), bankCode: BANK });
    check('other players are not affected', other.status === 200, show(other));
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
    await db.collection('test_bank_accounts').deleteMany({ _id: { $in: bankKeys } });
    await db.collection('test_bank_lookups').deleteMany({ key: { $in: bankKeys } });
    if (payoutSettingBefore !== undefined) {
        const configs = db.collection('configs');
        if (payoutSettingBefore === null) await configs.deleteOne({ key: 'auto_payout_enabled' });
        else await configs.updateOne({ key: 'auto_payout_enabled' }, { $set: { value: payoutSettingBefore.value } });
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
