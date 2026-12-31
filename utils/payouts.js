// Paying approved withdrawals automatically, through Paystack Transfers
// (utils/paystackTransfers.js).
//
// A withdrawal's status:
//   pending     submitted; waiting for an admin to look at it
//   processing  approved; the money is on its way (bankPayout.state says where)
//   success     paid into the player's bank account, or paid by hand
//   rejected    turned down; the money went back to the player's wallet
//
// bankPayout.state while processing:
//   queued     approved, not yet handed to Paystack
//   sending    handed to Paystack, which has not said it is done
//   needs_otp  Paystack wants the OTP it sent to the business phone
//   unknown    Paystack did not answer, so it may or may not have the transfer.
//              It is checked with Paystack before anything else is allowed.
//   not_sent   Paystack refused it or was never reached: nothing left the balance
//   failed     Paystack says the transfer failed or was reversed
// and once it is over: paid, manual (paid by hand) or refunded.
//
// Every step goes into bankPayout.history: when, who (an admin, Paystack or the
// server itself) and what, so each withdrawal can be followed from the
// request to the money arriving.
//
// Paying twice is what must never happen. Three rules keep it out:
//  - Every change is a conditional update on the version it was read at
//    (bankPayout.v), so two admins, or an admin and a webhook, cannot both act on
//    the same withdrawal.
//  - The reference changes only once Paystack has said the transfer under the
//    last one failed. Any other retry reuses it, and Paystack refuses a
//    reference it has seen, so a transfer that did reach Paystack is never
//    made again.
//  - Money goes back to the wallet, or is marked as paid by hand, only after
//    Paystack confirms that the transfer it has (if any) did not pay.
const mongoose = require('mongoose');
const { Transaction, User, Config } = require('../models');
const transfers = require('./paystackTransfers');

const AUTO_PAYOUT_KEY = 'auto_payout_enabled';
// States an admin is asked to look at.
const ATTENTION_STATES = ['needs_otp', 'unknown', 'not_sent', 'failed'];
const RETRY_FROM = ['queued', 'not_sent', 'failed'];
const SETTLE_FROM = ['not_sent', 'failed']; // refund, or mark as paid by hand
// A transfer asked for this recently may still be on its way to Paystack, so
// "Paystack has no such transfer" does not yet mean nothing was sent.
const IN_FLIGHT_MS = 2 * 60 * 1000;

let deps = { io: null, adminIo: null, createNotification: null, invalidateAdminStats: () => {} };
function init(d) { deps = { ...deps, ...d }; }

const naira = kobo => '₦' + (Math.abs(kobo) / 100).toLocaleString('en-NG');
const short = (s, n = 300) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const maskAccount = n => (n ? '****' + String(n).slice(-4) : '');

function referenceFor(txId, attempt) { return `cpw_${String(txId)}_${attempt}`; }
const REFERENCE_RE = /^cpw_[0-9a-f]{24}_\d{1,3}$/;
const isPayoutReference = ref => typeof ref === 'string' && REFERENCE_RE.test(ref);

// by: { uid, name } for an admin, or 'paystack' / 'server'.
function entry(by, event, note) {
    const e = { at: new Date(), event };
    if (by && typeof by === 'object') { e.by = String(by.uid || 'admin'); if (by.name) e.byName = short(by.name, 120); }
    else e.by = String(by || 'server');
    if (note) e.note = short(note);
    return e;
}

async function autoPayoutEnabled() {
    const c = await Config.findOne({ key: AUTO_PAYOUT_KEY }).lean();
    if (!c) return true;
    return !(c.value === false || c.value === 0 || c.value === 'false' || c.value === '0' || c.value === 'off');
}

function tellPlayer(n) {
    if (!deps.createNotification) return;
    Promise.resolve()
        .then(() => deps.createNotification(deps.io, n))
        .catch(err => console.error('[payouts] could not notify the player:', err.message));
}

function tellAdmins(tx) {
    try { deps.invalidateAdminStats(); } catch (e) { /* figures refresh on their own */ }
    if (!deps.adminIo || !tx) return;
    deps.adminIo.emit('withdrawal_update', { id: String(tx._id), status: tx.status, payoutState: tx.bankPayout && tx.bankPayout.state });
    deps.adminIo.emit('stats_update');
}

const ok = (tx, message) => ({ ok: true, status: tx && tx.status, payoutState: tx && tx.bankPayout && tx.bankPayout.state, message });
const refuse = error => ({ ok: false, error });
const CONFLICT = refuse('This withdrawal was changed at the same moment by someone else. Reload and look again.');

// One conditional update on the version that was read. Resolves to the new
// document, or null if the withdrawal changed in between.
async function step(tx, { state, set = {}, unset = {}, history, status }, session) {
    const p = tx.bankPayout || {};
    const now = new Date();
    const filter = { _id: tx._id, status: tx.status, 'bankPayout.v': p.v == null ? null : p.v };
    const $set = { ...set, 'bankPayout.updatedAt': now };
    if (state) $set['bankPayout.state'] = state;
    if (status) $set.status = status;
    const update = { $set, $inc: { 'bankPayout.v': 1 } };
    if (Object.keys(unset).length) update.$unset = unset;
    if (history) update.$push = { 'bankPayout.history': { $each: [].concat(history) } };
    return Transaction.findOneAndUpdate(filter, update, { returnDocument: 'after', session, lean: true });
}

// A note on the record that changes nothing else (and so needs no version).
function note(txId, history, extraSet) {
    const update = { $push: { 'bankPayout.history': history } };
    if (extraSet) update.$set = extraSet;
    return Transaction.updateOne({ _id: txId }, update).catch(err => console.error('[payouts] could not add to the history:', err.message));
}

function stateMessage(state) {
    switch (state) {
        case 'sending': return 'Paystack is sending this one already.';
        case 'unknown': return 'Paystack did not answer when this was sent. Use "Check with Paystack" first.';
        case 'needs_otp': return 'Paystack is waiting for the OTP sent to the business phone.';
        case 'paid': case 'manual': return 'This withdrawal has been paid.';
        case 'refunded': return 'This withdrawal was refunded to the wallet.';
        default: return 'This withdrawal cannot do that now.';
    }
}

// ---- sending ----

// Hands an approved withdrawal to Paystack (also for a retry).
async function startPayout(txId, by) {
    const tx = await Transaction.findById(txId).lean();
    if (!tx || tx.type !== 'withdrawal') return refuse('Withdrawal not found');
    if (tx.status !== 'processing') return refuse(tx.status === 'pending' ? 'Approve this withdrawal first.' : stateMessage(tx.bankPayout && tx.bankPayout.state));
    const p = tx.bankPayout || {};
    if (!RETRY_FROM.includes(p.state)) return refuse(stateMessage(p.state));
    if (!transfers.isConfigured()) {
        const t = await step(tx, { state: p.state === 'failed' ? 'failed' : 'not_sent', set: { 'bankPayout.message': 'Paystack is not set up on the server' },
            history: entry(by, 'not_sent', 'Paystack is not set up on the server (no secret key), so nothing was sent') });
        if (t) tellAdmins(t);
        return t ? ok(t, 'Nothing was sent: Paystack is not set up on the server.') : CONFLICT;
    }

    const amount = Math.abs(tx.amount);
    const bank = tx.bankDetails || {};
    const id = tx.payoutIdentity || {};
    const name = short(bank.accountName || [id.firstName, id.lastName].filter(Boolean).join(' '), 100);
    if (!bank.accountNumber || !bank.bankCode || !name) {
        const t = await step(tx, { state: p.state === 'failed' ? 'failed' : 'not_sent', set: { 'bankPayout.message': 'The bank details are incomplete' },
            history: entry(by, 'not_sent', 'The withdrawal has no complete bank details, so nothing was sent') });
        if (t) tellAdmins(t);
        return t ? ok(t, 'Nothing was sent: the bank details are incomplete.') : CONFLICT;
    }

    const recipient = await transfers.createRecipient({ name, accountNumber: bank.accountNumber, bankCode: bank.bankCode });
    if (!recipient.ok) {
        const t = await step(tx, { state: p.state === 'failed' ? 'failed' : 'not_sent', set: { 'bankPayout.message': short(recipient.message, 200) },
            history: entry(by, 'not_sent', 'Paystack would not take the bank account: ' + recipient.message) });
        if (t) tellAdmins(t);
        return t ? ok(t, 'Nothing was sent. Paystack said: ' + recipient.message) : CONFLICT;
    }

    // A new reference only once Paystack has said the last one failed.
    const attempt = (p.state === 'failed' || !p.attempt) ? (p.attempt || 0) + 1 : p.attempt;
    const reference = referenceFor(tx._id, attempt);
    const now = new Date();
    const claimed = await Transaction.findOneAndUpdate(
        { _id: tx._id, status: 'processing', 'bankPayout.v': p.v == null ? null : p.v },
        {
            $set: {
                'bankPayout.state': 'sending', 'bankPayout.attempt': attempt, 'bankPayout.reference': reference,
                'bankPayout.recipientCode': recipient.recipientCode, 'bankPayout.sentAt': now, 'bankPayout.updatedAt': now
            },
            $unset: { 'bankPayout.transferCode': '', 'bankPayout.paystackStatus': '', 'bankPayout.message': '' },
            $inc: { 'bankPayout.v': 1 },
            $addToSet: { 'bankPayout.references': reference },
            $push: { 'bankPayout.history': entry(by, attempt > 1 && p.state === 'failed' ? 'retried' : 'sent_to_paystack',
                `${naira(amount)} to ${bank.bankName || 'bank'} ${maskAccount(bank.accountNumber)} (${name}), reference ${reference}`) }
        },
        { returnDocument: 'after', lean: true }
    );
    if (!claimed) return CONFLICT;
    tellAdmins(claimed);

    const r = await transfers.initiateTransfer({ amount, recipientCode: recipient.recipientCode, reference, reason: 'ColorPool withdrawal' });
    const result = await applyTransferAnswer(claimed, r, 'paystack');
    // Paystack may say success at once (always so in test mode); its own
    // record decides, and the webhook will say the same.
    if (r.result === 'accepted' && r.status === 'success') {
        try { await refreshFromPaystack(reference, 'server'); } catch (e) { /* the webhook or the next check settles it */ }
        const after = await Transaction.findById(tx._id).lean();
        if (after && after.status === 'success') return ok(after, `Paid: ${naira(amount)} sent to the player's bank.`);
    }
    return result;
}

// What Paystack said to a transfer (or OTP) request, onto the record.
async function applyTransferAnswer(tx, r, by) {
    const amount = Math.abs(tx.amount);
    let change, message;
    switch (r.result) {
        case 'accepted':
            change = { state: 'sending', set: { 'bankPayout.paystackStatus': r.status, ...(r.transferCode ? { 'bankPayout.transferCode': r.transferCode } : {}) },
                history: entry(by, 'paystack_accepted', `Paystack took the transfer (status: ${r.status}${r.transferCode ? ', ' + r.transferCode : ''})`) };
            message = `Sent to Paystack: ${naira(amount)} is on its way to the player's bank.`;
            break;
        case 'otp':
            change = { state: 'needs_otp', set: { 'bankPayout.paystackStatus': 'otp', ...(r.transferCode ? { 'bankPayout.transferCode': r.transferCode } : {}) },
                history: entry(by, 'needs_otp', 'Paystack wants the OTP it sent to the business phone') };
            message = 'Paystack wants the OTP it sent to the business phone. Enter it, or turn off OTP for transfers in Paystack.';
            break;
        case 'failed':
            change = { state: 'failed', set: { 'bankPayout.paystackStatus': r.status, 'bankPayout.message': short(r.message || 'Paystack: ' + r.status, 200), ...(r.transferCode ? { 'bankPayout.transferCode': r.transferCode } : {}) },
                history: entry(by, 'failed', 'Paystack: the transfer failed' + (r.message ? ': ' + r.message : '')) };
            message = 'Paystack says the transfer failed' + (r.message ? ': ' + r.message : '') + '. You can retry or refund it.';
            break;
        case 'refused':
        case 'unavailable':
            change = { state: tx.bankPayout.state === 'needs_otp' ? 'needs_otp' : 'not_sent', set: { 'bankPayout.message': short(r.message, 200) },
                history: entry(by, tx.bankPayout.state === 'needs_otp' ? 'otp_refused' : 'not_sent', 'Paystack refused: ' + (r.message || 'no reason given')) };
            message = (tx.bankPayout.state === 'needs_otp' ? 'Paystack did not accept the OTP: ' : 'Nothing was sent. Paystack said: ') + (r.message || 'no reason given');
            break;
        default:
            change = { state: 'unknown', set: { 'bankPayout.message': short(r.message, 200) },
                history: entry(by, 'unknown', 'No clear answer from Paystack: ' + (r.message || '') + '. To be checked with Paystack') };
            message = 'Paystack did not answer clearly. It will be checked with Paystack; nothing else can be done with it until then.';
    }
    const t = await step(tx, change);
    if (!t) {
        // A webhook got there first: what it found stands.
        const now = await Transaction.findById(tx._id).lean();
        return ok(now, message);
    }
    if (change.state === 'failed') tellPlayerDelayed(t);
    tellAdmins(t);
    return ok(t, message);
}

function tellPlayerDelayed(tx) {
    tellPlayer({
        uid: tx.userId,
        title: 'Withdrawal delayed',
        body: `Your withdrawal of ${naira(tx.amount)} could not be completed by the bank yet. Your money is safe and our team is on it.`,
        type: 'withdrawal', priority: 'high', route: '/withdrawal_history', category: 'finance', icon: 'schedule',
        idempotencyKey: `with_delay_${tx._id}_${tx.bankPayout && tx.bankPayout.attempt}`
    });
}

// ---- what Paystack says ----

// Reads Paystack's record for a reference and brings the withdrawal in line.
// Throws when Paystack cannot be asked (the webhook then answers 500, and
// Paystack sends it again later).
async function refreshFromPaystack(reference, by) {
    const verified = await transfers.verifyTransfer(reference);
    for (let i = 0; i < 3; i++) {
        const tx = await Transaction.findOne({ type: 'withdrawal', 'bankPayout.references': reference }).lean();
        if (!tx) return { ok: false, error: 'No withdrawal has this reference' };
        const r = await applyVerified(tx, reference, verified, by);
        if (r !== 'conflict') return r;
    }
    return CONFLICT;
}

async function applyVerified(tx, reference, v, by) {
    const p = tx.bankPayout || {};
    const amount = Math.abs(tx.amount);
    const current = p.reference === reference;
    const fromAdmin = by && typeof by === 'object';

    if (!v.found) {
        const settled = Date.now() - new Date(p.sentAt || p.updatedAt || 0).getTime() > IN_FLIGHT_MS;
        if (current && tx.status === 'processing' && ['unknown', 'sending'].includes(p.state) && settled) {
            const t = await step(tx, { state: 'not_sent', set: { 'bankPayout.message': 'Paystack has no transfer with this reference' },
                history: entry(by, 'not_sent', `Paystack has no transfer with reference ${reference}: nothing was sent`) });
            if (!t) return 'conflict';
            tellAdmins(t);
            return ok(t, 'Paystack has no such transfer: nothing was sent. You can retry or refund it.');
        }
        if (fromAdmin) await note(tx._id, entry(by, 'checked', `Checked with Paystack: no transfer with reference ${reference} yet`));
        return ok(tx, settled ? 'Paystack has no transfer with this reference.' : 'Paystack has no record of it yet. Check again in a few minutes.');
    }

    if (v.amount != null && v.amount !== amount) {
        const alert = `Paystack's transfer ${reference} is for ${naira(v.amount)}, but the withdrawal is for ${naira(amount)}. Check it in Paystack.`;
        await note(tx._id, entry('server', 'alert', alert), { 'bankPayout.alert': alert });
        console.error('[payouts] amount differs:', String(tx._id), reference);
        return refuse(alert);
    }

    const status = v.status;
    if (status === 'success') {
        if (!current) {
            const alert = `Paystack paid an earlier attempt (${reference}) after a newer one was started. Check in Paystack that the player was not paid twice.`;
            await note(tx._id, entry('paystack', 'alert', alert), { 'bankPayout.alert': alert });
            return refuse(alert);
        }
        if (tx.status === 'success') return ok(tx, 'Already marked as paid.');
        if (tx.status === 'rejected') {
            const alert = `Paystack paid this withdrawal (${reference}) after it was refunded to the wallet: the player may have been paid twice.`;
            await note(tx._id, entry('paystack', 'alert', alert), { 'bankPayout.alert': alert });
            return refuse(alert);
        }
        const t = await settlePaid(tx, by, 'paid', `Paystack confirmed the transfer${v.transferCode ? ' ' + v.transferCode : ''}: ${naira(amount)} paid`);
        if (t === 'conflict') return 'conflict';
        return ok(t, `Paid: ${naira(amount)} reached the player's bank.`);
    }

    if (transfers.DEAD.has(status)) {
        const reason = v.reason || `Paystack: ${status}`;
        if (!current) {
            if (fromAdmin) await note(tx._id, entry(by, 'checked', `Earlier attempt ${reference}: ${status}`));
            return ok(tx, `That earlier attempt ${status}.`);
        }
        if (tx.status === 'processing' && ['sending', 'unknown', 'needs_otp', 'queued'].includes(p.state)) {
            const t = await step(tx, { state: 'failed', set: { 'bankPayout.paystackStatus': status, 'bankPayout.message': short(reason, 200) },
                history: entry(by, status === 'reversed' ? 'reversed' : 'failed', `Paystack: the transfer ${status}${v.reason ? ' (' + v.reason + ')' : ''}`) });
            if (!t) return 'conflict';
            tellPlayerDelayed(t);
            tellAdmins(t);
            return ok(t, `Paystack says the transfer ${status}. You can retry or refund it.`);
        }
        if (tx.status === 'success' && p.state === 'paid' && status === 'reversed') {
            const t = await reversePaid(tx, by, reason);
            if (t === 'conflict') return 'conflict';
            return ok(t, 'Paystack reversed this transfer after it was paid. The money is back in the Paystack balance; retry or refund it.');
        }
        if (fromAdmin) await note(tx._id, entry(by, 'checked', `Checked with Paystack: ${status}`));
        return ok(tx, `Paystack says: ${status}.`);
    }

    if (status === 'otp') {
        if (current && tx.status === 'processing' && ['sending', 'unknown'].includes(p.state)) {
            const t = await step(tx, { state: 'needs_otp', set: { 'bankPayout.paystackStatus': 'otp', ...(v.transferCode ? { 'bankPayout.transferCode': v.transferCode } : {}) },
                history: entry(by, 'needs_otp', 'Paystack wants the OTP it sent to the business phone') });
            if (!t) return 'conflict';
            tellAdmins(t);
            return ok(t, 'Paystack is waiting for the OTP sent to the business phone.');
        }
        return ok(tx, 'Paystack is waiting for an OTP.');
    }

    // Still on its way (pending, queued, received, processing).
    if (current && tx.status === 'processing' && p.state === 'unknown') {
        const t = await step(tx, { state: 'sending', set: { 'bankPayout.paystackStatus': status, ...(v.transferCode ? { 'bankPayout.transferCode': v.transferCode } : {}) },
            history: entry(by, 'paystack_accepted', `Paystack has the transfer (status: ${status})`) });
        if (!t) return 'conflict';
        tellAdmins(t);
        return ok(t, `Paystack has it (status: ${status}). It is on its way.`);
    }
    if (fromAdmin) await note(tx._id, entry(by, 'checked', `Checked with Paystack: ${status}`), current ? { 'bankPayout.paystackStatus': status } : null);
    return ok(tx, `Paystack says: ${status}. It is on its way.`);
}

// Paid (by Paystack, or by hand): the withdrawal and the player's total
// withdrawn change together.
async function settlePaid(tx, by, how, noteText) {
    const session = await mongoose.startSession();
    let done = null;
    try {
        await session.withTransaction(async () => {
            done = null;
            const now = new Date();
            const t = await step(tx, { status: 'success', state: how, set: { 'bankPayout.paidAt': now },
                history: entry(by, how === 'paid' ? 'paid' : 'marked_paid', noteText) }, session);
            if (!t) return;
            await User.updateOne({ userId: t.userId }, { $inc: { totalWithdrawn: Math.abs(t.amount) } }, { session });
            done = t;
        });
    } finally { session.endSession(); }
    if (!done) return 'conflict';
    tellPlayer({
        uid: done.userId,
        title: 'Withdrawal Paid ✅',
        body: `${naira(done.amount)} has been sent to your bank account${done.bankDetails && done.bankDetails.bankName ? ' at ' + done.bankDetails.bankName : ''}.`,
        type: 'withdrawal', priority: 'high', route: '/withdrawal_history', category: 'finance', icon: 'check_circle',
        idempotencyKey: `with_paid_${done._id}`
    });
    tellAdmins(done);
    return done;
}

// Paystack took a paid transfer back.
async function reversePaid(tx, by, reason) {
    const session = await mongoose.startSession();
    let done = null;
    try {
        await session.withTransaction(async () => {
            done = null;
            const alert = 'Paystack reversed this transfer after it was paid: ' + reason;
            const t = await step(tx, { status: 'processing', state: 'failed',
                set: { 'bankPayout.paystackStatus': 'reversed', 'bankPayout.message': short(reason, 200), 'bankPayout.alert': short(alert) },
                unset: { 'bankPayout.paidAt': '' },
                history: entry(by, 'reversed', alert) }, session);
            if (!t) return;
            await User.updateOne({ userId: t.userId }, { $inc: { totalWithdrawn: -Math.abs(t.amount) } }, { session });
            done = t;
        });
    } finally { session.endSession(); }
    if (!done) return 'conflict';
    tellPlayerDelayed(done);
    tellAdmins(done);
    return done;
}

// Before money goes back to the wallet or is marked as paid by hand: Paystack
// must not have, or be sending, a transfer for it. Resolves to null when it is
// safe, else a refusal.
async function confirmNothingSent(tx) {
    const p = tx.bankPayout || {};
    if (!p.reference) return null; // never handed to Paystack
    if (!transfers.isConfigured()) return refuse('Paystack is not set up on the server, so it cannot confirm that nothing was paid.');
    let v;
    try { v = await transfers.verifyTransfer(p.reference); }
    catch (e) { return refuse('Could not ask Paystack whether this was paid (' + e.message + '). Try again in a minute.'); }
    // not_sent and failed come from Paystack's own answer, or from its having
    // no such transfer well after it was asked for, so none is on its way.
    if (!v.found || transfers.DEAD.has(v.status)) return null;
    await applyVerified(tx, p.reference, v, 'server');
    return refuse(`Paystack's transfer for this withdrawal is "${v.status}", so it cannot be refunded or marked as paid now. Reload to see it.`);
}

// ---- admin actions on an approved withdrawal ----

async function adminAction(txId, action, { by, notes, otp } = {}) {
    const tx = await Transaction.findById(txId).lean();
    if (!tx || tx.type !== 'withdrawal') return refuse('Withdrawal not found');
    const p = tx.bankPayout || {};

    if (action === 'retry') return startPayout(txId, by);

    if (action === 'check') {
        if (!p.reference) return ok(tx, 'Nothing has been sent to Paystack for this withdrawal yet.');
        try { return await refreshFromPaystack(p.reference, by); }
        catch (e) { return refuse('Could not reach Paystack: ' + e.message); }
    }

    if (action === 'otp') {
        if (tx.status !== 'processing' || p.state !== 'needs_otp' || !p.transferCode) return refuse('This withdrawal is not waiting for an OTP.');
        const r = await transfers.finalizeTransfer({ transferCode: p.transferCode, otp });
        if (r.result === 'refused' || r.result === 'unavailable') {
            await note(tx._id, entry(by, 'otp_refused', 'Paystack did not accept the OTP: ' + (r.message || '')));
            return refuse('Paystack did not accept the OTP: ' + (r.message || 'no reason given'));
        }
        await note(tx._id, entry(by, 'otp_sent', 'OTP sent to Paystack'));
        const fresh = await Transaction.findById(txId).lean();
        return applyTransferAnswer(fresh, r, 'paystack');
    }

    if (action === 'refund' || action === 'mark_paid') {
        if (tx.status !== 'processing') return refuse(stateMessage(p.state));
        if (!SETTLE_FROM.includes(p.state)) return refuse(stateMessage(p.state));
        const text = short(notes, 500);
        if (action === 'mark_paid' && !text) return refuse('Say how it was paid (for example "bank transfer from our GTB account, 28 Dec"), for the record.');
        const blocked = await confirmNothingSent(tx);
        if (blocked) return blocked;
        if (action === 'mark_paid') {
            const t = await settlePaid(tx, by, 'manual', 'Marked as paid by hand: ' + text);
            return t === 'conflict' ? CONFLICT : ok(t, 'Marked as paid.');
        }
        return refund(tx, by, text);
    }

    return refuse('Unknown action');
}

async function refund(tx, by, notes) {
    const session = await mongoose.startSession();
    let done = null;
    let balance = null;
    try {
        await session.withTransaction(async () => {
            done = null;
            const t = await step(tx, { status: 'rejected', state: 'refunded', set: notes ? { adminNotes: notes } : {},
                history: entry(by, 'refunded', 'Refunded to the wallet' + (notes ? ': ' + notes : '')) }, session);
            if (!t) return;
            const amount = Math.abs(t.amount);
            const u = await User.findOneAndUpdate({ userId: t.userId }, { $inc: { balance: amount } }, { session, returnDocument: 'after' });
            if (!u) throw new Error('Player not found');
            await Transaction.create([{ userId: t.userId, type: 'refund', amount, balanceAfter: u.balance, status: 'success', description: 'Refund: Rejected withdrawal' }], { session });
            done = t;
            balance = u.balance;
        });
    } finally { session.endSession(); }
    if (!done) return CONFLICT;
    tellPlayer({
        uid: done.userId,
        title: 'Withdrawal Rejected ❌',
        body: `Your withdrawal could not be paid and ${naira(done.amount)} has been returned to your wallet. Reason: ${notes || 'Not specified'}`,
        type: 'withdrawal', priority: 'high', route: '/withdrawal_history', category: 'finance', icon: 'cancel',
        idempotencyKey: `with_rej_${done._id}`
    });
    if (deps.io) deps.io.to(done.userId).emit('balance_update', { balance: balance / 100 });
    tellAdmins(done);
    return ok(done, `Refunded: ${naira(done.amount)} is back in the player's wallet.`);
}

// ---- Paystack's approval request ----

// The transfers in an approval request. The body's exact layout is not in
// Paystack's published samples, so this looks for transfer objects (anything
// with a reference) at the top, under data, and in transfers lists.
function transferRequestsIn(body) {
    const out = [];
    const seen = new Set();
    const visit = (o, depth) => {
        if (!o || typeof o !== 'object' || depth > 4) return;
        if (Array.isArray(o)) { o.slice(0, 200).forEach(x => visit(x, depth + 1)); return; }
        if (typeof o.reference === 'string' && !seen.has(o.reference)) {
            seen.add(o.reference);
            const rc = typeof o.recipient === 'string' ? o.recipient
                : (o.recipient && typeof o.recipient === 'object' && typeof o.recipient.recipient_code === 'string' ? o.recipient.recipient_code : null);
            const amount = o.amount == null || o.amount === '' ? null : Number(o.amount);
            out.push({ reference: o.reference, amount, recipientCode: rc && /^RCP_/.test(rc) ? rc : null });
        }
        for (const k of ['data', 'transfers', 'transfer']) if (o[k]) visit(o[k], depth + 1);
    };
    visit(body, 0);
    return out;
}

// Paystack asks before it sends any transfer from the balance. The answer is
// yes only for a withdrawal an admin approved that this server is sending
// now, for the same amount to the same account: a transfer made any other way
// (a leaked key, the dashboard) is refused.
async function approvalDecision(body) {
    const items = transferRequestsIn(body);
    if (!items.length) return { approve: false, reason: 'no transfer found in the request' };
    const found = [];
    for (const it of items) {
        if (!isPayoutReference(it.reference)) return { approve: false, reason: `reference ${short(it.reference, 60)} is not a ColorPool withdrawal` };
        const tx = await Transaction.findOne({ type: 'withdrawal', 'bankPayout.references': it.reference }).lean();
        let why = null;
        if (!tx) why = 'no withdrawal has this reference';
        else if (tx.bankPayout.reference !== it.reference) why = 'an earlier attempt, no longer the one being sent';
        else if (tx.status !== 'processing' || tx.bankPayout.state !== 'sending') why = `the withdrawal is not being sent (status ${tx.status}, ${tx.bankPayout.state})`;
        else if (it.amount != null && it.amount !== Math.abs(tx.amount)) why = `amount ${it.amount} is not the withdrawal's ${Math.abs(tx.amount)} kobo`;
        else if (it.recipientCode && tx.bankPayout.recipientCode && it.recipientCode !== tx.bankPayout.recipientCode) why = 'the bank account is not the withdrawal\'s';
        if (why) {
            if (tx) await note(tx._id, entry('paystack', 'approval_refused', `Paystack asked to confirm transfer ${it.reference}; refused: ${why}`));
            return { approve: false, reason: why };
        }
        found.push({ tx, reference: it.reference });
    }
    for (const f of found) await note(f.tx._id, entry('paystack', 'approval_confirmed', `Paystack asked to confirm transfer ${f.reference}; confirmed`));
    return { approve: true };
}

// ---- keeping up with Paystack ----

// Every few minutes: withdrawals still on their way are checked with Paystack
// (in case a webhook was missed), and approved ones that were never handed to
// Paystack (the server stopped in between) are sent.
let reconcileTimer = null;
async function reconcileOnce({ minAgeMs = 2 * 60 * 1000, limit = 20 } = {}) {
    if (!transfers.isConfigured()) return 0;
    const before = new Date(Date.now() - minAgeMs);
    const due = await Transaction.find({
        type: 'withdrawal', status: 'processing',
        'bankPayout.state': { $in: ['queued', 'sending', 'unknown'] },
        'bankPayout.updatedAt': { $lt: before }
    }).sort({ 'bankPayout.updatedAt': 1 }).limit(limit).select('_id bankPayout.state bankPayout.reference').lean();
    for (const t of due) {
        try {
            if (t.bankPayout.state === 'queued') await startPayout(t._id, 'server');
            else if (t.bankPayout.reference) await refreshFromPaystack(t.bankPayout.reference, 'server');
        } catch (e) {
            console.error('[payouts] check of', String(t._id), 'failed:', e.message);
        }
    }
    return due.length;
}

function startReconciler({ everyMs = 3 * 60 * 1000, minAgeMs } = {}) {
    if (reconcileTimer) return;
    let running = false;
    reconcileTimer = setInterval(() => {
        if (running) return;
        running = true;
        reconcileOnce({ minAgeMs }).catch(e => console.error('[payouts] reconcile:', e.message)).finally(() => { running = false; });
    }, everyMs);
    if (reconcileTimer.unref) reconcileTimer.unref();
}

module.exports = {
    init, autoPayoutEnabled, startPayout, adminAction, refreshFromPaystack, approvalDecision,
    transferRequestsIn, isPayoutReference, referenceFor, entry, reconcileOnce, startReconciler,
    ATTENTION_STATES, SETTLE_FROM, AUTO_PAYOUT_KEY
};
