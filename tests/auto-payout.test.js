/**
 * AUTOMATIC PAYOUTS: approving a withdrawal pays it through Paystack
 * Transfers (utils/payouts.js, utils/paystackTransfers.js)
 *
 * Starts a throwaway copy of the server on port 3116 against colorpool_test,
 * with notifications in colorpool_test.test_notifications, Personal details in
 * test_kyc, bank account names in test_bank_accounts, and "Paystack's"
 * transfers in test_paystack_transfers (tests/*-stub.preload.cjs). Paystack is
 * never called. Webhooks are signed with a made-up key that exists only for
 * this run. Signs in as admin with TEST_TOKEN_1, marking TEST_UID_1 as an
 * admin for the run and putting it back afterwards. Every document it made is
 * deleted at the end; the database is not dropped.
 *
 *     node tests/auto-payout.test.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const mongoose = require('mongoose');

// The payout check is also run in this process, against the same stand-in.
process.env.NODE_ENV = 'test';
process.env.ALLOW_TEST_HOOKS = 'true';
require('./paystack-transfers-stub.preload.cjs');
const payouts = require('../utils/payouts');
const transfersModule = require('../utils/paystackTransfers');

const BACKEND = path.join(__dirname, '..');
const PORT = 3116;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_auto-payout.server.log');
const ADMIN_TOKEN = process.env.TEST_TOKEN_1;
const ADMIN_UID = process.env.TEST_UID_1;
// Made up for this run; never a real key. The server signs nothing with it but
// checks the test's webhooks against it.
const SECRET = 'local_payout_tests_only_' + crypto.randomBytes(6).toString('hex');

const stamp = String(Date.now());
const tag = 'APO' + stamp;
const tagRe = new RegExp('^' + tag);
const P = name => tag + name;
const BANK = '058';
const acct = n => stamp.slice(-8) + String(n).padStart(2, '0');
const bankKeys = [];
const runStart = new Date();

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
const show = r => r.status + ' ' + JSON.stringify(r.body).slice(0, 240);

// A POST from "Paystack": the body exactly as signed.
async function paystackPost(urlPath, payload, { sign = true, badSig = false } = {}) {
    const body = JSON.stringify(payload);
    const headers = { 'Content-Type': 'application/json' };
    if (sign) headers['x-paystack-signature'] = badSig ? 'ab'.repeat(64) : crypto.createHmac('sha512', SECRET).update(body).digest('hex');
    const r = await fetch(BASE + urlPath, { method: 'POST', headers, body });
    return r.status;
}
const webhook = (event, reference, opts) => paystackPost('/paystack/webhook', { event, data: { reference, status: event.split('.')[1] } }, opts);
const approval = (payload, opts = { sign: false }) => paystackPost('/paystack/transfer-approval', payload, opts);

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
    try { await fetch(BASE + '/health'); throw new Error('something is already listening on port ' + PORT); }
    catch (e) { if (/already listening/.test(e.message)) throw e; }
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
    const notes = db.collection('test_notifications');
    const ptx = db.collection('test_paystack_transfers');
    const pcalls = db.collection('test_paystack_calls');
    const pmode = db.collection('test_paystack_mode');
    const configs = db.collection('configs');
    const setMode = m => pmode.replaceOne({ _id: 'mode' }, { _id: 'mode', ...m }, { upsert: true });
    const setPaystack = (ref, status, failure) => ptx.updateOne({ _id: ref }, { $set: { status, failure: failure || null } });
    await setMode({});

    adminBefore = await User.findOne({ userId: ADMIN_UID }).select('isAdmin').lean();
    await User.updateOne({ userId: ADMIN_UID }, { $set: { isAdmin: true } }, { upsert: true });
    payoutSettingBefore = await configs.findOne({ key: 'auto_payout_enabled' });
    await configs.updateOne({ key: 'auto_payout_enabled' }, { $set: { value: true } }, { upsert: true });

    logFd = fs.openSync(LOG, 'w');
    server = spawn(process.execPath, [
        '-r', path.join(__dirname, 'notifications-stub.preload.cjs'),
        '-r', path.join(__dirname, 'kyc-store-stub.preload.cjs'),
        '-r', path.join(__dirname, 'bank-lookup-stub.preload.cjs'),
        '-r', path.join(__dirname, 'paystack-transfers-stub.preload.cjs'),
        'index.js'
    ], {
        cwd: BACKEND,
        env: { ...process.env, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', PORT: String(PORT), PAYSTACK_SECRET_KEY: SECRET, PAYOUT_RECONCILE_MS: '3600000' },
        stdio: ['ignore', logFd, logFd]
    });
    await waitForServer();
    const log = fs.readFileSync(LOG, 'utf8');
    check('test server uses the stand-ins for Firestore and Paystack', log.includes('[test kyc]') && log.includes('[test bank]') && log.includes('[test paystack]'));

    // Players, their Personal details and bank accounts.
    const people = {
        A: ['Ada', 'Obi'], B: ['Bisi', 'Cole'], C: ['Chidi', 'Nwosu'], D: ['Dayo', 'Ojo'], E: ['Efe', 'Uche'], F: ['Femi', 'Lawal'],
        G: ['Gbenga', 'Ade'], H: ['Halima', 'Musa'], I: ['Ike', 'Eze'], J: ['Jide', 'Bello'], K: ['Kemi', 'Ajayi']
    };
    const accountOf = {};
    let n = 0;
    for (const [k, [first, last]] of Object.entries(people)) {
        const uid = P(k);
        const r = await as(uid)('GET', '/game-state');
        if (r.status !== 200) throw new Error('could not create ' + uid + ': ' + show(r));
        await User.updateOne({ userId: uid }, { $set: { balance: 1000000, totalDeposited: 0, totalWagered: 0, totalWithdrawn: 0, kycStatus: 'none' } });
        await profiles.insertOne({ _id: uid, uid, firstName: first, lastName: last, dob: '1990-01-01' });
        accountOf[k] = ++n;
        const key = BANK + ':' + acct(n);
        bankKeys.push(key);
        await banks.insertOne({ _id: key, accountName: (first + ' ' + last).toUpperCase() });
    }
    const withdraw = (k, amount = 3000) => as(P(k))('POST', '/withdraw', {
        amount, bankDetails: { bankName: 'GTBank', bankCode: BANK, accountNumber: acct(accountOf[k]), accountName: 'Typed By The App' }
    });
    const wd = k => Transaction.findOne({ userId: P(k), type: 'withdrawal' }).sort({ createdAt: -1 }).lean();
    const act = (tx, action, extra = {}) => asAdmin('POST', '/admin/withdrawal-action', { transactionId: String(tx._id), action, ...extra });
    const user = k => User.findOne({ userId: P(k) }).select('balance totalWithdrawn').lean();
    const events = t => ((t.bankPayout && t.bankPayout.history) || []).map(h => h.event);
    const initiations = ref => pcalls.countDocuments({ op: 'initiate', reference: ref, at: { $gte: runStart } });
    const note = (k, re) => waitFor(() => notes.findOne({ uid: P(k), title: re }));

    console.log('\n  [1] Approved, sent through Paystack, paid');
    const r1 = await withdraw('A');
    check('withdrawal submitted', r1.status === 200, show(r1));
    let tA = await wd('A');
    check('waits for review', tA && tA.status === 'pending' && !tA.bankPayout, JSON.stringify(tA && { s: tA.status, p: tA.bankPayout }));
    const l1 = await asAdmin('GET', '/admin/withdrawals');
    check('in the admin list of withdrawals waiting for review, with counts', l1.status === 200 && l1.body.data.some(w => String(w.id) === String(tA._id)) && l1.body.counts && l1.body.counts.pending >= 1 && l1.body.view === 'pending', show(l1));
    const a1 = await act(tA, 'approve', { notes: 'looks right' });
    check('approve: sent to Paystack at once', a1.status === 200 && a1.body.data.status === 'processing' && a1.body.data.payoutState === 'sending' && /on its way/.test(a1.body.data.message || ''), show(a1));
    tA = await wd('A');
    const refA = 'cpw_' + tA._id + '_1';
    check('status processing, payout sending under its own reference', tA.status === 'processing' && tA.bankPayout.state === 'sending' && tA.bankPayout.reference === refA && tA.bankPayout.references.length === 1, JSON.stringify(tA.bankPayout));
    check('history: approved (by whom, with the note), sent, accepted by Paystack',
        JSON.stringify(events(tA)) === JSON.stringify(['approved', 'sent_to_paystack', 'paystack_accepted'])
        && tA.bankPayout.history[0].by === ADMIN_UID && !!tA.bankPayout.history[0].byName && /looks right/.test(tA.bankPayout.history[0].note), JSON.stringify(tA.bankPayout.history));
    check('Paystack asked once, for ₦3,000 in kobo', (await initiations(refA)) === 1 && (await pcalls.findOne({ op: 'initiate', reference: refA })).amount === 300000);
    check('total withdrawn not counted until paid', (await user('A')).totalWithdrawn === 0);
    const n1 = await note('A', /Approved/);
    check('player told it is on its way', n1 && /on its way to your bank/.test(n1.body), JSON.stringify(n1));

    console.log('\n  [2] The approval URL says yes only to the transfer the server is sending');
    const rcp = tA.bankPayout.recipientCode;
    check('this transfer: yes', (await approval({ reference: refA, amount: 300000, recipient: { recipient_code: rcp } })) === 200);
    check('the same, nested in a transfers list: yes', (await approval({ data: { transfers: [{ reference: refA, amount: '300000', recipient: rcp }] } })) === 200);
    check('signed correctly: yes', (await approval({ reference: refA, amount: 300000 }, { sign: true })) === 200);
    check('signature wrong: no', (await approval({ reference: refA, amount: 300000 }, { sign: true, badSig: true })) === 400);
    check('another amount: no', (await approval({ reference: refA, amount: 300001 })) === 400);
    check('another account: no', (await approval({ reference: refA, amount: 300000, recipient: { recipient_code: 'RCP_someoneelse' } })) === 400);
    check('a reference the server never sent: no', (await approval({ reference: 'cpw_' + '0'.repeat(24) + '_1', amount: 300000 })) === 400);
    check('not a withdrawal reference (a dashboard transfer): no', (await approval({ reference: 'manual-transfer-1', amount: 300000 })) === 400);
    check('no transfer in the request: no', (await approval({})) === 400);
    tA = await wd('A');
    check('each question is in the history', events(tA).includes('approval_confirmed') && events(tA).includes('approval_refused'), JSON.stringify(events(tA)));

    console.log('\n  [3] While it is being paid');
    const r3 = await withdraw('A', 2000);
    check('a second withdrawal waits until this one is paid', r3.status === 400 && /already have a withdrawal in progress/.test(r3.body.error || ''), show(r3));
    const mine = await as(P('A'))('GET', '/transactions?type=finance');
    const row = (mine.body.data || []).find(t => String(t._id) === String(tA._id));
    check('the player sees PROCESSING, without the payout details or the admin', row && row.status === 'processing' && !('bankPayout' in row) && !('processedBy' in row), JSON.stringify(row));
    const st = await asAdmin('GET', '/admin/stats');
    check('dashboard: being paid counted apart, and still owed', st.status === 200 && st.body.data.withdrawalsBeingPaid >= 1 && st.body.data.pendingWithdrawalLiability >= 3000 && typeof st.body.data.payoutsNeedingAttention === 'number', show(st));

    console.log('\n  [4] Paystack\'s webhook');
    check('unsigned: refused', (await webhook('transfer.success', refA, { sign: false })) === 401);
    check('wrong signature: refused', (await webhook('transfer.success', refA, { badSig: true })) === 401);
    check('says success but Paystack\'s record still says pending: nothing changes', (await webhook('transfer.success', refA)) === 200 && (await wd('A')).status === 'processing');
    await setPaystack(refA, 'success');
    check('Paystack completes it: webhook accepted', (await webhook('transfer.success', refA)) === 200);
    tA = await wd('A');
    check('paid', tA.status === 'success' && tA.bankPayout.state === 'paid' && !!tA.bankPayout.paidAt && events(tA).slice(-1)[0] === 'paid', JSON.stringify({ s: tA.status, p: tA.bankPayout.state }));
    check('total withdrawn counted once paid', (await user('A')).totalWithdrawn === 300000);
    check('player told it was paid', !!(await note('A', /Paid/)));
    check('the same webhook again changes nothing', (await webhook('transfer.success', refA)) === 200 && (await user('A')).totalWithdrawn === 300000 && events(await wd('A')).filter(e => e === 'paid').length === 1);
    check('approval URL: no to a paid one', (await approval({ reference: refA, amount: 300000 })) === 400);
    check('a transfer that is not ours: acknowledged, ignored', (await webhook('transfer.success', 'TRF_dashboard_123')) === 200);

    console.log('\n  [5] Failed, retried under a new reference, paid');
    await withdraw('B');
    let tB = await wd('B');
    await act(tB, 'approve');
    const refB1 = 'cpw_' + tB._id + '_1', refB2 = 'cpw_' + tB._id + '_2';
    await setPaystack(refB1, 'failed', 'test: account closed');
    check('failed webhook accepted', (await webhook('transfer.failed', refB1)) === 200);
    tB = await wd('B');
    check('failed, money still held, Paystack\'s reason kept', tB.status === 'processing' && tB.bankPayout.state === 'failed' && /account closed/.test(tB.bankPayout.message || ''), JSON.stringify(tB.bankPayout));
    check('player told it is delayed', !!(await note('B', /delayed/)));
    const att = await asAdmin('GET', '/admin/withdrawals?status=attention');
    check('listed for attention', att.status === 200 && att.body.data.some(w => String(w.id) === String(tB._id)) && att.body.counts.attention >= 1, show(att));
    const rB = await act(tB, 'retry');
    tB = await wd('B');
    check('retry: a new reference, sent', rB.status === 200 && rB.body.data.payoutState === 'sending' && tB.bankPayout.reference === refB2 && tB.bankPayout.attempt === 2 && tB.bankPayout.references.length === 2 && events(tB).includes('retried'), show(rB) + ' ' + JSON.stringify(tB.bankPayout.references));
    check('each reference sent once', (await initiations(refB1)) === 1 && (await initiations(refB2)) === 1);
    check('a late webhook for the first attempt changes nothing', (await webhook('transfer.failed', refB1)) === 200 && (await wd('B')).bankPayout.state === 'sending');
    check('approval URL: no to the old reference', (await approval({ reference: refB1, amount: 300000 })) === 400);
    await setPaystack(refB2, 'success');
    const cB = await act(tB, 'check');
    check('"Check with Paystack" finds it paid', cB.status === 200 && cB.body.data.status === 'success' && cB.body.data.payoutState === 'paid', show(cB));

    console.log('\n  [6] Paystack refuses (balance too low): refund or pay by hand');
    await setMode({ initiate: 'refuse' });
    await withdraw('C');
    let tC = await wd('C');
    const aC = await act(tC, 'approve');
    check('approve: not sent, Paystack\'s reason shown', aC.status === 200 && aC.body.data.payoutState === 'not_sent' && /balance is not enough/.test(aC.body.data.message || ''), show(aC));
    check('approval URL: no to one not being sent', (await approval({ reference: 'cpw_' + tC._id + '_1', amount: 300000 })) === 400);
    const mC = await act(tC, 'mark_paid');
    check('mark as paid by hand needs a note of how', mC.status === 400 && /Say how it was paid/.test(mC.body.error || ''), show(mC));
    const xC = await act(tC, 'reject', { notes: 'Paystack balance too low' });
    tC = await wd('C');
    check('reject: refunded to the wallet', xC.status === 200 && xC.body.data.status === 'rejected' && tC.status === 'rejected' && tC.bankPayout.state === 'refunded' && (await user('C')).balance === 1000000, show(xC));
    check('one refund record', (await Transaction.countDocuments({ userId: P('C'), type: 'refund' })) === 1);
    check('retry after a refund: refused', (await act(tC, 'retry')).status === 400);
    check('reject again: refused', (await act(tC, 'reject')).status === 400);

    await withdraw('G');
    let tG = await wd('G');
    await act(tG, 'approve');
    const pG = await act(tG, 'mark_paid', { notes: 'Sent by hand from the business account' });
    tG = await wd('G');
    check('or marked as paid by hand, with the note', pG.status === 200 && tG.status === 'success' && tG.bankPayout.state === 'manual' && events(tG).includes('marked_paid') && (await user('G')).totalWithdrawn === 300000, show(pG));
    await setMode({});

    console.log('\n  [7] No answer from Paystack, but the transfer was made');
    await setMode({ initiate: 'timeout_made' });
    await withdraw('D');
    let tD = await wd('D');
    const aD = await act(tD, 'approve');
    check('approve: outcome unknown', aD.status === 200 && aD.body.data.payoutState === 'unknown', show(aD));
    await setMode({});
    check('retry refused until checked (it could pay twice)', (await act(tD, 'retry')).status === 400);
    check('refund refused until checked', (await act(tD, 'reject')).status === 400);
    check('mark as paid refused until checked', (await act(tD, 'mark_paid', { notes: 'x' })).status === 400);
    const cD = await act(tD, 'check');
    check('check: Paystack has it, so it is on its way', cD.status === 200 && cD.body.data.payoutState === 'sending', show(cD));
    const refD = 'cpw_' + tD._id + '_1';
    await setPaystack(refD, 'success');
    await webhook('transfer.success', refD);
    check('then paid, Paystack asked once', (await wd('D')).status === 'success' && (await initiations(refD)) === 1);

    console.log('\n  [8] No answer from Paystack, and no transfer made');
    await setMode({ initiate: 'timeout_lost' });
    await withdraw('E');
    let tE = await wd('E');
    await act(tE, 'approve');
    await setMode({});
    const cE1 = await act(tE, 'check');
    check('checked at once: still unknown (it may yet arrive at Paystack)', cE1.status === 200 && cE1.body.data.payoutState === 'unknown', show(cE1));
    await Transaction.updateOne({ _id: tE._id }, { $set: { 'bankPayout.sentAt': new Date(Date.now() - 3 * 60 * 1000) } });
    const cE2 = await act(tE, 'check');
    check('checked later: not sent', cE2.status === 200 && cE2.body.data.payoutState === 'not_sent', show(cE2));
    const rE = await act(tE, 'retry');
    tE = await wd('E');
    const refE = 'cpw_' + tE._id + '_1';
    check('retry reuses the same reference (Paystack would refuse a duplicate)', rE.status === 200 && tE.bankPayout.reference === refE && tE.bankPayout.references.length === 1 && (await initiations(refE)) === 2, show(rE));

    console.log('\n  [9] Reversed after it was paid');
    await setPaystack(refA, 'reversed', 'test: reversed by the bank');
    check('reversal webhook accepted', (await webhook('transfer.reversed', refA)) === 200);
    tA = await wd('A');
    check('back to being paid, failed, with an alert', tA.status === 'processing' && tA.bankPayout.state === 'failed' && /reversed/.test(tA.bankPayout.alert || ''), JSON.stringify(tA.bankPayout));
    check('total withdrawn taken back down', (await user('A')).totalWithdrawn === 0);
    const xA = await act(tA, 'reject', { notes: 'Bank reversed it' });
    check('then refunded to the wallet', xA.status === 200 && (await user('A')).balance === 1000000, show(xA));

    console.log('\n  [10] Paystack asks for an OTP');
    await setMode({ initiate: 'otp' });
    await withdraw('F');
    let tF = await wd('F');
    const aF = await act(tF, 'approve');
    check('approve: waiting for the OTP', aF.status === 200 && aF.body.data.payoutState === 'needs_otp', show(aF));
    await setMode({});
    check('the OTP must be given', (await act(tF, 'otp')).status === 400);
    check('an OTP on any other action: refused', (await act(tF, 'check', { otp: '123456' })).status === 400);
    const oF1 = await act(tF, 'otp', { otp: '000000' });
    check('wrong OTP: refused, Paystack\'s reason shown', oF1.status === 400 && /Invalid OTP/.test(oF1.body.error || ''), show(oF1));
    const oF2 = await act(tF, 'otp', { otp: '123456' });
    check('right OTP: on its way', oF2.status === 200 && oF2.body.data.payoutState === 'sending', show(oF2));

    console.log('\n  [11] Automatic payouts switched off');
    await configs.updateOne({ key: 'auto_payout_enabled' }, { $set: { value: false } });
    await withdraw('H');
    let tH = await wd('H');
    const aH = await act(tH, 'approve');
    tH = await wd('H');
    check('approve: marked paid, to be sent by hand, as before', aH.status === 200 && aH.body.data.status === 'success' && tH.status === 'success' && tH.bankPayout.state === 'manual' && (await user('H')).totalWithdrawn === 300000, show(aH));
    check('Paystack not asked', (await pcalls.countDocuments({ op: 'initiate', reference: new RegExp('^cpw_' + tH._id) })) === 0);
    await configs.updateOne({ key: 'auto_payout_enabled' }, { $set: { value: true } });

    console.log('\n  [12] A missed webhook is caught by the regular check');
    await withdraw('I');
    let tI = await wd('I');
    await act(tI, 'approve');
    const refI = 'cpw_' + tI._id + '_1';
    await setPaystack(refI, 'success');
    await Transaction.updateOne({ _id: tI._id }, { $set: { 'bankPayout.updatedAt': new Date(Date.now() - 10 * 60 * 1000) } });
    await payouts.reconcileOnce({ minAgeMs: 60 * 1000 });
    check('found paid without a webhook', (await wd('I')).status === 'success');
    const queued = await Transaction.create({
        userId: P('I'), type: 'withdrawal', amount: -250000, status: 'processing',
        bankDetails: { accountNumber: acct(accountOf.I), bankCode: BANK, bankName: 'GTBank', accountName: 'IKE EZE', nameCheck: 'match' },
        bankPayout: { state: 'queued', v: 1, attempt: 0, updatedAt: new Date(Date.now() - 10 * 60 * 1000), history: [] }
    });
    await payouts.reconcileOnce({ minAgeMs: 60 * 1000 });
    const q2 = await Transaction.findById(queued._id).lean();
    check('approved but never sent (server stopped): sent by the check', q2.bankPayout.state === 'sending' && (await initiations('cpw_' + queued._id + '_1')) === 1, JSON.stringify(q2.bankPayout && q2.bankPayout.state));

    console.log('\n  [13] Paystack cannot be reached when the webhook comes');
    await withdraw('K');
    let tK = await wd('K');
    await act(tK, 'approve');
    const refK = 'cpw_' + tK._id + '_1';
    await setPaystack(refK, 'success');
    await setMode({ verify: 'down' });
    check('webhook answered 500, so Paystack sends it again', (await webhook('transfer.success', refK)) === 500 && (await wd('K')).status === 'processing');
    await setMode({});
    check('sent again: paid', (await webhook('transfer.success', refK)) === 200 && (await wd('K')).status === 'success');

    console.log('\n  [14] Two admins approve at the same moment');
    await withdraw('J');
    const tJ = await wd('J');
    const both = await Promise.all([act(tJ, 'approve'), act(tJ, 'approve')]);
    const codes = both.map(r => r.status).sort();
    check('one approval goes through, the other is refused', codes[0] === 200 && codes[1] === 400, JSON.stringify(both.map(show)));
    check('Paystack asked once', (await initiations('cpw_' + tJ._id + '_1')) === 1);

    console.log('\n  [15] Who may do what, and the audit lists');
    check('a player cannot act on withdrawals', [401, 403].includes((await as(P('A'))('POST', '/admin/withdrawal-action', { transactionId: String(tJ._id), action: 'retry' })).status));
    check('a player cannot list them', [401, 403].includes((await as(P('A'))('GET', '/admin/withdrawals?status=all')).status));
    const lp = await asAdmin('GET', '/admin/withdrawals?status=approved&limit=100');
    const lpB = (lp.body.data || []).find(w => String(w.id) === String(tB._id));
    check('approved list: being paid and paid, each with its whole history', lp.status === 200 && lpB && Array.isArray(lpB.bankPayout.history) && lpB.bankPayout.history.length >= 5 && lp.body.data.every(w => ['processing', 'success'].includes(w.status)), show(lp));
    const lr = await asAdmin('GET', '/admin/withdrawals?status=rejected&limit=100');
    check('rejected list has the refunded ones', lr.status === 200 && lr.body.data.some(w => String(w.id) === String(tC._id)) && lr.body.data.every(w => w.status === 'rejected'), show(lr));
    const lx = await asAdmin('GET', '/admin/withdrawals?status=nonsense');
    check('an unknown view falls back to waiting for review', lx.status === 200 && lx.body.view === 'pending');

    console.log('\n  [16] Other records are untouched');
    const bet = await Transaction.create({ userId: P('A'), type: 'bet', amount: 100 });
    const raw = await db.collection('transactions').findOne({ _id: bet._id });
    check('a bet carries no payout record', raw && !('bankPayout' in raw), JSON.stringify(raw));

    console.log('\n  [17] Reading Paystack\'s answers');
    const c = transfersModule.classifyTransferAnswer;
    check('no answer: unknown', c({ networkError: 'ETIMEDOUT' }).result === 'unknown');
    check('HTTP 500: unknown', c({ httpStatus: 502, body: {} }).result === 'unknown');
    check('duplicate reference: unknown, never "not sent"', c({ httpStatus: 400, body: { message: 'Duplicate Transfer Reference' } }).result === 'unknown');
    check('balance too low: refused', c({ httpStatus: 400, body: { message: 'Your balance is not enough' } }).result === 'refused');
    check('bad key: refused', c({ httpStatus: 401, body: { message: 'Invalid key' } }).result === 'refused');
    check('queued with status pending: accepted', c({ httpStatus: 200, body: { status: true, data: { status: 'pending', transfer_code: 'TRF_1' } } }).result === 'accepted');
    check('status otp: otp', c({ httpStatus: 200, body: { status: true, data: { status: 'otp' } } }).result === 'otp');
    check('status failed: failed', c({ httpStatus: 200, body: { status: true, data: { status: 'failed' } } }).result === 'failed');
    check('an odd answer: unknown', c({ httpStatus: 200, body: { status: false } }).result === 'unknown' && c({ httpStatus: 200, body: { status: true, data: { status: 'weird' } } }).result === 'unknown');
    const found = payouts.transferRequestsIn({ transfers: [{ reference: 'cpw_a', amount: 5 }, { reference: 'cpw_b', recipient: 'RCP_x' }], data: { reference: 'cpw_c' } });
    check('approval request: transfers found wherever they are', found.map(f => f.reference).sort().join() === 'cpw_a,cpw_b,cpw_c' && found.find(f => f.reference === 'cpw_b').recipientCode === 'RCP_x');
}

async function stopServer() {
    if (!server || server.exitCode !== null) return;
    const exited = new Promise(r => server.once('exit', r));
    server.kill();
    await Promise.race([exited, sleep(8000)]);
}

async function cleanup() {
    const db = mongoose.connection.db;
    const ours = await db.collection('transactions').find({ userId: tagRe, type: 'withdrawal' }).project({ _id: 1 }).toArray();
    const refRe = ours.length ? new RegExp('^cpw_(' + ours.map(t => String(t._id)).join('|') + ')_') : /^$a/;
    await db.collection('test_paystack_transfers').deleteMany({ _id: refRe });
    await db.collection('test_paystack_calls').deleteMany({ at: { $gte: runStart } });
    await db.collection('test_paystack_mode').deleteOne({ _id: 'mode' });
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
    .catch(e => { failures++; console.log('  ERROR  ' + (e.stack || e.message)); })
    .finally(async () => {
        await stopServer();
        if (logFd !== null) { try { fs.closeSync(logFd); } catch (e) { /* already closed */ } }
        if (targetConfirmed) {
            try { await cleanup(); console.log('\n  Stopped the test server, deleted every ' + tag + ' document and restored the settings and the admin test user'); }
            catch (e) { console.log('\n  Cleanup failed: ' + e.message); }
        }
        if (mongoose.connection.readyState) await mongoose.disconnect();
        if (failures === 0) { try { fs.unlinkSync(LOG); } catch (e) { /* nothing to remove */ } }
        else if (fs.existsSync(LOG)) console.log('  Server log kept at ' + LOG);
        console.log(failures === 0 ? '\n  ALL PASSED\n' : '\n  ' + failures + ' FAILED\n');
        process.exit(failures === 0 ? 0 : 1);
    });
