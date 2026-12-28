/**
 * OWNER WITHDRAWALS: the owner's money out of the Paystack balance into the
 * business's own bank account (utils/ownerPayouts.js)
 *
 * Starts a throwaway copy of the server on port 3117 against colorpool_test,
 * with the same stand-ins as tests/auto-payout.test.js: "Paystack's"
 * transfers and balance in test_paystack_transfers and test_paystack_mode,
 * bank account names in test_bank_accounts (tests/*-stub.preload.cjs).
 * Paystack is never called. The owner account and the webhook key are made up
 * for this run. Signs in as admin with TEST_TOKEN_1, marking TEST_UID_1 as an
 * admin for the run and putting it back afterwards. Every document it made is
 * deleted at the end; the database is not dropped.
 *
 *     node tests/owner-payout.test.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const mongoose = require('mongoose');

// Some checks run in this process too, against the same stand-in. Here the
// owner account is not set, to see what happens then.
process.env.NODE_ENV = 'test';
process.env.ALLOW_TEST_HOOKS = 'true';
delete process.env.OWNER_PAYOUT_BANK_CODE;
delete process.env.OWNER_PAYOUT_ACCOUNT_NUMBER;
require('./paystack-transfers-stub.preload.cjs');
const ownerPayouts = require('../utils/ownerPayouts');
const payouts = require('../utils/payouts');

const BACKEND = path.join(__dirname, '..');
const PORT = 3117;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_owner-payout.server.log');
const ADMIN_TOKEN = process.env.TEST_TOKEN_1;
const ADMIN_UID = process.env.TEST_UID_1;
// Made up for this run; never a real key.
const SECRET = 'local_owner_payout_tests_only_' + crypto.randomBytes(6).toString('hex');

const stamp = String(Date.now());
const tag = 'OPT' + stamp;
const tagRe = new RegExp('^' + tag);
const OWNER_BANK = '058';
const OWNER_ACCT = stamp.slice(-10);
const OWNER_KEY = OWNER_BANK + ':' + OWNER_ACCT;
const RECIPIENT = 'RCP_test' + OWNER_BANK + OWNER_ACCT;
const runStart = new Date();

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
const as = uid => (method, urlPath, body) => call(method, 'SYNTH_TOKEN_' + uid, urlPath, body);
const show = r => r.status + ' ' + JSON.stringify(r.body).slice(0, 260);

// A POST from "Paystack": the body exactly as signed.
async function paystackPost(urlPath, payload, { sign = true } = {}) {
    const body = JSON.stringify(payload);
    const headers = { 'Content-Type': 'application/json' };
    if (sign) headers['x-paystack-signature'] = crypto.createHmac('sha512', SECRET).update(body).digest('hex');
    const r = await fetch(BASE + urlPath, { method: 'POST', headers, body });
    return r.status;
}
const webhook = (event, reference) => paystackPost('/paystack/webhook', { event, data: { reference, status: event.split('.')[1] } });
const approval = payload => paystackPost('/paystack/transfer-approval', payload, { sign: false });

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

async function main() {
    if (!ADMIN_TOKEN || !ADMIN_UID) throw new Error('TEST_TOKEN_1 and TEST_UID_1 must be set in .env');
    try { await fetch(BASE + '/health'); throw new Error('something is already listening on port ' + PORT); }
    catch (e) { if (/already listening/.test(e.message)) throw e; }
    await mongoose.connect(process.env.MONGO_URI);
    const db = mongoose.connection.db;
    const host = mongoose.connection.host;
    if (db.databaseName !== 'colorpool_test' || !['127.0.0.1', 'localhost'].includes(host)) {
        throw new Error('Refusing to run: this test must target colorpool_test on localhost, not ' + db.databaseName + ' on ' + host);
    }
    targetConfirmed = true;
    console.log('\n  Target: ' + db.databaseName + ' on ' + host + ', records ' + tag + '*');
    const { User, Transaction, OwnerPayout } = require('../models');
    const ptx = db.collection('test_paystack_transfers');
    const pcalls = db.collection('test_paystack_calls');
    const pmode = db.collection('test_paystack_mode');
    const banks = db.collection('test_bank_accounts');
    const setMode = m => pmode.replaceOne({ _id: 'mode' }, { _id: 'mode', ...m }, { upsert: true });
    const setPaystack = (ref, status, failure) => ptx.updateOne({ _id: ref }, { $set: { status, failure: failure || null } });
    const initiations = ref => pcalls.countDocuments({ op: 'initiate', reference: ref, at: { $gte: runStart } });
    const initiationsSince = since => pcalls.countDocuments({ op: 'initiate', at: { $gte: since } });
    // Sets "Paystack" so that exactly `availableKobo` can be taken out.
    const allow = async (availableKobo, extra = {}) => {
        const owed = await ownerPayouts.owedToPlayers();
        await setMode({ ...extra, balance: owed.total + ownerPayouts.FEE_RESERVE + availableKobo });
    };

    // Left over from an earlier run of this test that stopped half way.
    await OwnerPayout.deleteMany({ notes: /^OPT\d+/ });
    if (await OwnerPayout.exists({ open: true })) throw new Error('an owner withdrawal this test did not make is open in colorpool_test');
    await banks.insertOne({ _id: OWNER_KEY, accountName: 'COLORPOOL OWNER TEST' });
    await setMode({});
    adminBefore = await User.findOne({ userId: ADMIN_UID }).select('isAdmin').lean();
    await User.updateOne({ userId: ADMIN_UID }, { $set: { isAdmin: true } }, { upsert: true });

    logFd = fs.openSync(LOG, 'w');
    server = spawn(process.execPath, [
        '-r', path.join(__dirname, 'notifications-stub.preload.cjs'),
        '-r', path.join(__dirname, 'kyc-store-stub.preload.cjs'),
        '-r', path.join(__dirname, 'bank-lookup-stub.preload.cjs'),
        '-r', path.join(__dirname, 'paystack-transfers-stub.preload.cjs'),
        'index.js'
    ], {
        cwd: BACKEND,
        env: {
            ...process.env, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', PORT: String(PORT), PAYSTACK_SECRET_KEY: SECRET,
            PAYOUT_RECONCILE_MS: '3600000', OWNER_PAYOUT_BANK_CODE: OWNER_BANK, OWNER_PAYOUT_ACCOUNT_NUMBER: OWNER_ACCT
        },
        stdio: ['ignore', logFd, logFd]
    });
    await waitForServer();
    const log = fs.readFileSync(LOG, 'utf8');
    check('test server uses the stand-ins for Firestore, the bank and Paystack', log.includes('[test kyc]') && log.includes('[test bank]') && log.includes('[test paystack]'));

    const ow = (amount, notes) => asAdmin('POST', '/admin/owner-withdrawal', { amount, notes: notes || tag + ' test' });
    const act = (id, action, extra = {}) => asAdmin('POST', '/admin/owner-withdrawal-action', { id, action, ...extra });
    const overview = async () => (await asAdmin('GET', '/admin/owner-withdrawals')).body.data;
    const doc = id => OwnerPayout.findById(id).lean();
    const events = d => ((d && d.bankPayout && d.bankPayout.history) || []).map(h => h.event);
    const idOf = r => r.body && r.body.data && r.body.data.withdrawal && r.body.data.withdrawal.id;
    const ref = (id, n = 1) => 'cpo_' + id + '_' + n;

    console.log('\n  [1] What the owner screen shows');
    const uid = tag + 'P';
    const r0 = await as(uid)('GET', '/game-state');
    if (r0.status !== 200) throw new Error('could not create ' + uid + ': ' + show(r0));
    await User.updateOne({ userId: uid }, { $set: { balance: 0, bonusWallet: 0, referralWallet: 0 } });
    const owedBefore = await ownerPayouts.owedToPlayers();
    await User.updateOne({ userId: uid }, { $set: { balance: 500000, bonusWallet: 100000, referralWallet: 50000 } });
    await Transaction.create({ userId: uid, type: 'withdrawal', amount: -200000, status: 'pending', description: tag });
    const owedAfter = await ownerPayouts.owedToPlayers();
    check('players are owed their cash, bonus and referral wallets and unpaid withdrawals', owedAfter.total - owedBefore.total === 850000, owedAfter.total - owedBefore.total);
    await allow(1000000);
    const ov = await overview();
    check('the owner account comes from the server settings, with the bank and the name the bank gives',
        ov && ov.account.set && ov.account.bankName === 'Guaranty Trust Bank' && ov.account.accountName === 'COLORPOOL OWNER TEST' && ov.account.accountNumber === '****' + OWNER_ACCT.slice(-4),
        JSON.stringify(ov && ov.account));
    check('the full account number is never sent to the admin app', !JSON.stringify(ov).includes(OWNER_ACCT));
    check('figures: Paystack balance, owed to players, what can be taken out',
        ov.figures.available === 10000 && ov.figures.owedToPlayers === owedAfter.total / 100 && ov.figures.paystackBalance === (owedAfter.total + ownerPayouts.FEE_RESERVE + 1000000) / 100,
        JSON.stringify(ov.figures));

    console.log('\n  [2] Who may do it');
    check('a player cannot see owner withdrawals', [401, 403].includes((await as(uid)('GET', '/admin/owner-withdrawals')).status));
    check('a player cannot start one', [401, 403].includes((await as(uid)('POST', '/admin/owner-withdrawal', { amount: 1000 })).status));
    check('a player cannot act on one', [401, 403].includes((await as(uid)('POST', '/admin/owner-withdrawal-action', { id: '0'.repeat(24), action: 'check' })).status));

    console.log('\n  [3] Refused, and nothing sent');
    const countBefore = await OwnerPayout.countDocuments();
    const at3 = new Date();
    const tiny = await ow(50);
    check('below ₦100 is refused', tiny.status === 400, show(tiny));
    const withBank = await asAdmin('POST', '/admin/owner-withdrawal', { amount: 1000, accountNumber: '0123456789', bankCode: '058' });
    check('bank details from the app are refused: the account is fixed on the server', withBank.status === 400, show(withBank));
    const big = await ow(10000.01);
    check('more than can be taken out is refused, with the figures', big.status === 400 && /more than can be taken out/.test(big.body.error) && /At most ₦10,000/.test(big.body.error), show(big));
    await setMode({ balance: 'down' });
    const down = await ow(1000);
    check('no balance from Paystack: refused', down.status === 400 && /Paystack balance/.test(down.body.error), show(down));
    check('nothing was recorded or sent for any of these', (await OwnerPayout.countDocuments()) === countBefore && (await initiationsSince(at3)) === 0);

    console.log('\n  [4] Asked for, confirmed and paid');
    await allow(1000000);
    const a = await ow(3000, tag + ' first');
    const idA = idOf(a);
    check('₦3,000 asked for: sent to Paystack', a.status === 200 && a.body.data.state === 'sending', show(a));
    const dA = await doc(idA);
    check('open, under reference cpo_<id>_1, to the owner account',
        dA && dA.open === true && dA.bankPayout.reference === ref(idA) && dA.destination.accountNumber === OWNER_ACCT && dA.bankPayout.recipientCode === RECIPIENT,
        JSON.stringify(dA && dA.bankPayout));
    check('the figures it was checked against are kept', dA && dA.checkedAgainst.available === 1000000);
    check('history: asked for, sent, Paystack took it', ['requested', 'sent_to_paystack', 'paystack_accepted'].every(e => events(dA).includes(e)), events(dA).join());
    check('who asked for it is on it', dA && dA.requestedBy && dA.requestedBy.uid === ADMIN_UID);
    check('Paystack was asked once, for 300000 kobo', (await initiations(ref(idA))) === 1 && ((await ptx.findOne({ _id: ref(idA) })) || {}).amount === 300000);
    const again = await ow(1000);
    check('another one while it is open is refused', again.status === 400 && /still open/.test(again.body.error), show(again));
    // In this process the owner account is not set.
    const inproc = await ownerPayouts.approvalDecision({ reference: ref(idA), amount: 300000, recipient: RECIPIENT });
    check('where the server settings have no owner account, Paystack is told no', inproc.approve === false && /server's settings/.test(inproc.reason), JSON.stringify(inproc));
    const noAccount = await ownerPayouts.request({ amount: 50000, by: { uid: 'x' } });
    check('and nothing can be started', noAccount.ok === false && /OWNER_PAYOUT_BANK_CODE/.test(noAccount.error), JSON.stringify(noAccount));
    check('Paystack asking to confirm it: yes', (await approval({ reference: ref(idA), amount: 300000, recipient: RECIPIENT })) === 200);
    check('... for another amount: no', (await approval({ reference: ref(idA), amount: 300001 })) === 400);
    check('... to another account: no', (await approval({ reference: ref(idA), amount: 300000, recipient: 'RCP_someone_else' })) === 400);
    check('... for an owner reference nobody has: no', (await approval({ reference: ref('0'.repeat(24)), amount: 300000 })) === 400);
    check('... together with a player reference: no', (await approval({ transfers: [{ reference: ref(idA), amount: 300000 }, { reference: 'cpw_' + '0'.repeat(24) + '_1', amount: 5 }] })) === 400);
    check('the confirmation is on the record', events(await doc(idA)).includes('approval_confirmed'));
    const pick = r => { const d = (r.body && r.body.data) || {}; return [d.withdrawalsBeingPaid, d.pendingWithdrawalLiability, d.currentWalletLiability]; };
    const statsBefore = pick(await asAdmin('GET', '/admin/stats'));
    await setPaystack(ref(idA), 'success');
    check('Paystack says it is paid (webhook)', (await webhook('transfer.success', ref(idA))) === 200);
    const pA = await doc(idA);
    check('paid and closed, with the time', pA.bankPayout.state === 'paid' && pA.open === undefined && !!pA.bankPayout.paidAt, JSON.stringify({ state: pA.bankPayout.state, open: pA.open }));
    const ov2 = await overview();
    check('the screen: nothing open, it is first and paid, and the total taken out',
        ov2.open === null && ov2.withdrawals[0].id === idA && ov2.withdrawals[0].state === 'paid' && ov2.totalPaid >= 3000,
        JSON.stringify({ open: ov2.open, first: ov2.withdrawals[0] && ov2.withdrawals[0].state, total: ov2.totalPaid }));
    const statsAfter = pick(await asAdmin('GET', '/admin/stats'));
    check("players' withdrawal figures do not count it", statsBefore.every(x => typeof x === 'number') && JSON.stringify(statsBefore) === JSON.stringify(statsAfter), JSON.stringify([statsBefore, statsAfter]));

    console.log('\n  [5] Refused by Paystack, then cancelled');
    await allow(1000000, { initiate: 'refuse' });
    const b = await ow(2000, tag + ' refused');
    const idB = idOf(b);
    check('Paystack refuses: nothing sent, still open', b.status === 200 && b.body.data.state === 'not_sent' && /balance is not enough/.test(b.body.data.message), show(b));
    check('a new one is refused while it is open', (await ow(1000)).status === 400);
    const cB = await act(idB, 'cancel', { notes: 'test cancel' });
    check('cancelled', cB.status === 200 && cB.body.data.state === 'cancelled', show(cB));
    const dB = await doc(idB);
    check('closed, with "cancelled" in the history', dB.open === undefined && events(dB).includes('cancelled'));
    check('a cancelled one cannot be retried', (await act(idB, 'retry')).status === 400);

    console.log('\n  [6] Failed, then retried under a new reference');
    await allow(1000000, { initiate: 'failed' });
    const c = await ow(1500, tag + ' failed');
    const idC = idOf(c);
    check('Paystack says it failed', c.status === 200 && c.body.data.state === 'failed', show(c));
    await allow(1000000);
    const rC = await act(idC, 'retry');
    const dC = await doc(idC);
    check('retried as cpo_<id>_2', rC.status === 200 && rC.body.data.state === 'sending' && dC.bankPayout.reference === ref(idC, 2) && events(dC).includes('retried'), show(rC));
    check('the failed attempt is not confirmed', (await approval({ reference: ref(idC, 1), amount: 150000 })) === 400);
    check('the new one is', (await approval({ reference: ref(idC, 2), amount: 150000 })) === 200);
    await setPaystack(ref(idC, 2), 'success');
    const kC = await act(idC, 'check');
    check('"Check with Paystack" finds it paid', kC.status === 200 && kC.body.data.state === 'paid', show(kC));

    console.log('\n  [7] No answer from Paystack');
    await allow(1000000, { initiate: 'timeout_made' });
    const d = await ow(1200, tag + ' timeout');
    const idD = idOf(d);
    check('no answer: unknown', d.status === 200 && d.body.data.state === 'unknown', show(d));
    const xD = await act(idD, 'cancel');
    check('it cannot be cancelled before it is checked with Paystack', xD.status === 400 && /Check with Paystack/.test(xD.body.error), show(xD));
    const kD = await act(idD, 'check');
    check('checked: Paystack has it, so it is on its way', kD.status === 200 && kD.body.data.state === 'sending', show(kD));
    check('and it cannot be cancelled while Paystack is sending it', (await act(idD, 'cancel')).status === 400);
    await setPaystack(ref(idD), 'success');
    await webhook('transfer.success', ref(idD));
    check('then paid', (await doc(idD)).bankPayout.state === 'paid');

    await allow(1000000, { initiate: 'timeout_lost' });
    const e = await ow(1100, tag + ' lost');
    const idE = idOf(e);
    check('lost on the way: unknown', e.status === 200 && e.body.data.state === 'unknown', show(e));
    const kE = await act(idE, 'check');
    check('just after, "Paystack has no record yet" changes nothing', kE.status === 200 && kE.body.data.state === 'unknown', show(kE));
    await OwnerPayout.updateOne({ _id: idE }, { $set: { 'bankPayout.sentAt': new Date(Date.now() - 3 * 60 * 1000) } });
    const kE2 = await act(idE, 'check');
    check('minutes later, Paystack having none means nothing was sent', kE2.status === 200 && kE2.body.data.state === 'not_sent', show(kE2));
    const xE = await act(idE, 'cancel');
    check('and then it can be cancelled', xE.status === 200 && xE.body.data.state === 'cancelled', show(xE));

    console.log('\n  [8] OTP');
    await allow(1000000, { initiate: 'otp' });
    const f = await ow(1300, tag + ' otp');
    const idF = idOf(f);
    check('Paystack wants an OTP', f.status === 200 && f.body.data.state === 'needs_otp', show(f));
    check('an OTP goes only with the otp action', (await act(idF, 'check', { otp: '123456' })).status === 400);
    const badOtp = await act(idF, 'otp', { otp: '000000' });
    check('a wrong OTP is refused', badOtp.status === 400, show(badOtp));
    const goodOtp = await act(idF, 'otp', { otp: '123456' });
    check('the right OTP sends it', goodOtp.status === 200 && goodOtp.body.data.state === 'sending', show(goodOtp));
    await setPaystack(ref(idF), 'success');
    await webhook('transfer.success', ref(idF));
    check('paid', (await doc(idF)).bankPayout.state === 'paid');

    console.log('\n  [9] Two at the same moment');
    await allow(1000000);
    const at9 = new Date();
    const both = await Promise.all([ow(1000, tag + ' twin'), ow(1000, tag + ' twin')]);
    const codes = both.map(r => r.status).sort();
    check('one goes through, the other is refused', codes[0] === 200 && codes[1] === 400, JSON.stringify(both.map(show)));
    check('Paystack was asked once', (await initiationsSince(at9)) === 1);
    const twin = idOf(both.find(r => r.status === 200) || both[0]);
    await setPaystack(ref(twin), 'success');
    await webhook('transfer.success', ref(twin));
    check('closed', ((await doc(twin)) || { bankPayout: {} }).bankPayout.state === 'paid');

    console.log('\n  [10] A retry is checked against the balance again');
    await allow(1000000, { initiate: 'refuse' });
    const g = await ow(3000, tag + ' retry too much');
    const idG = idOf(g);
    await allow(100000);
    const at10 = new Date();
    const rG = await act(idG, 'retry');
    check('with only ₦1,000 free now, ₦3,000 is not sent', rG.status === 200 && rG.body.data.state === 'not_sent' && /more than can be taken out/.test(rG.body.data.message), show(rG));
    check('and Paystack was not asked', (await initiationsSince(at10)) === 0);
    check('cancelled', (await act(idG, 'cancel')).body.data.state === 'cancelled');

    console.log('\n  [11] Reversed by the bank after it was paid');
    await setPaystack(ref(idA), 'reversed', 'test: the bank sent it back');
    check('webhook: reversed', (await webhook('transfer.reversed', ref(idA))) === 200);
    const rvA = await doc(idA);
    check('open again as failed, with an alert', rvA.bankPayout.state === 'failed' && rvA.open === true && /reversed/.test(rvA.bankPayout.alert || ''), JSON.stringify({ state: rvA.bankPayout.state, open: rvA.open, alert: rvA.bankPayout.alert }));
    const cA = await act(idA, 'cancel');
    check('it can be cancelled, as Paystack says it was reversed', cA.status === 200 && cA.body.data.state === 'cancelled', show(cA));

    console.log('\n  [12] The regular check with Paystack');
    await allow(1000000, { initiate: 'timeout_made' });
    const h = await ow(1400, tag + ' reconcile');
    const idH = idOf(h);
    await setPaystack(ref(idH), 'success');
    await OwnerPayout.updateOne({ _id: idH }, { $set: { 'bankPayout.updatedAt': new Date(Date.now() - 10 * 60 * 1000) } });
    const n = await ownerPayouts.reconcileOnce({ minAgeMs: 60 * 1000 });
    check('a missed webhook: the regular check finds it paid', n >= 1 && (await doc(idH)).bankPayout.state === 'paid', n);

    console.log('\n  [13] Odd requests');
    check('a webhook for an owner reference nobody has is acknowledged', (await webhook('transfer.success', ref('a'.repeat(24)))) === 200);
    check('owner references are told apart from players\'', ownerPayouts.isOwnerReference(ref('a'.repeat(24))) && !ownerPayouts.isOwnerReference('cpw_' + 'a'.repeat(24) + '_1') && !payouts.isPayoutReference(ref('a'.repeat(24))) && !ownerPayouts.isOwnerReference('cpo_x_1'));
    check('an unknown action is refused', (await act(idH, 'refund')).status === 400);
    check('nothing is left open', !(await OwnerPayout.exists({ open: true })));
}

async function stopServer() {
    if (!server || server.exitCode !== null) return;
    const exited = new Promise(r => server.once('exit', r));
    server.kill();
    await Promise.race([exited, sleep(8000)]);
}

async function cleanup() {
    const db = mongoose.connection.db;
    const ours = await db.collection('ownerpayouts').find({ notes: tagRe }).project({ _id: 1 }).toArray();
    if (ours.length) await db.collection('test_paystack_transfers').deleteMany({ _id: new RegExp('^cpo_(' + ours.map(o => String(o._id)).join('|') + ')_') });
    await db.collection('ownerpayouts').deleteMany({ notes: tagRe });
    await db.collection('test_paystack_calls').deleteMany({ at: { $gte: runStart } });
    await db.collection('test_paystack_mode').deleteOne({ _id: 'mode' });
    await db.collection('test_bank_accounts').deleteOne({ _id: OWNER_KEY });
    await db.collection('test_bank_lookups').deleteMany({ key: OWNER_KEY });
    const names = (await db.listCollections().toArray()).map(c => c.name).filter(n => !n.startsWith('system.'));
    for (const name of names) await db.collection(name).deleteMany({ $or: [{ userId: tagRe }, { uid: tagRe }] });
    if (adminBefore !== undefined) {
        const users = db.collection('users');
        if (adminBefore === null) await users.deleteOne({ userId: ADMIN_UID });
        else await users.updateOne({ userId: ADMIN_UID }, { $set: { isAdmin: adminBefore.isAdmin === true } });
    }
}

main()
    .catch(e => { failures++; console.log('  ERROR  ' + (e.stack || e.message)); })
    .finally(async () => {
        await stopServer();
        if (logFd !== null) { try { fs.closeSync(logFd); } catch (e) { /* already closed */ } }
        if (targetConfirmed) {
            try { await cleanup(); console.log('\n  Stopped the test server, deleted every ' + tag + ' record and restored the admin test user'); }
            catch (e) { console.log('\n  Cleanup failed: ' + e.message); }
        }
        if (mongoose.connection.readyState) await mongoose.disconnect();
        if (failures === 0) { try { fs.unlinkSync(LOG); } catch (e) { /* nothing to remove */ } }
        else if (fs.existsSync(LOG)) console.log('  Server log kept at ' + LOG);
        console.log(failures === 0 ? '\n  ALL PASSED\n' : '\n  ' + failures + ' FAILED\n');
        process.exit(failures === 0 ? 0 : 1);
    });
