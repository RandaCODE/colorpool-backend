// The owner taking money out of the Paystack balance into the business's own
// bank account, through Paystack Transfers (utils/paystackTransfers.js), from
// the admin app's "Owner withdrawal" button.
//
// The bank account is fixed in the server's settings and never sent by the
// admin app: OWNER_PAYOUT_BANK_CODE and OWNER_PAYOUT_ACCOUNT_NUMBER (set in
// Render). Someone who got into an admin account could at most move money into
// the owner's own account.
//
// Only money players are not owed can be taken: the amount has to fit in the
// Paystack balance less every player's wallets (cash, bonus and referral), less
// the withdrawals not paid yet, less a little for Paystack's transfer fees.
//
// One owner withdrawal is open at a time (a unique index on `open`). Its state,
// in bankPayout.state as for a player's withdrawal (utils/payouts.js):
//   queued     asked for, not yet handed to Paystack
//   sending    handed to Paystack, which has not said it is done
//   needs_otp  Paystack wants the OTP it sent to the business phone
//   unknown    Paystack did not answer: checked with Paystack before anything else
//   not_sent   Paystack refused it or was never reached: nothing left the balance
//   failed     Paystack says the transfer failed or was reversed
// and once it is over: paid or cancelled.
//
// The same three rules as for players keep it from being paid twice: every
// change is conditional on bankPayout.v; the reference changes only after
// Paystack said the transfer under the last one failed; and it is cancelled
// only once Paystack confirms nothing was paid. Every step goes into
// bankPayout.history.
const { OwnerPayout, User, Transaction } = require('../models');
const transfers = require('./paystackTransfers');
const bankLookup = require('./bankLookup');
const { entry, transferRequestsIn } = require('./payouts');

const OPEN_STATES = ['queued', 'sending', 'needs_otp', 'unknown', 'not_sent', 'failed'];
const RETRY_FROM = ['queued', 'not_sent', 'failed'];
const CANCEL_FROM = ['queued', 'not_sent', 'failed'];
// A transfer asked for this recently may still be on its way to Paystack.
const IN_FLIGHT_MS = 2 * 60 * 1000;
const MIN_AMOUNT = 10000;   // ₦100, in kobo
const FEE_RESERVE = 10000;  // ₦100 kept back for Paystack's transfer fees

let deps = { adminIo: null };
function init(d) { deps = { ...deps, ...d }; }

const naira = kobo => '₦' + (Math.abs(kobo || 0) / 100).toLocaleString('en-NG');
const short = (s, n = 300) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const maskAccount = n => (n ? '****' + String(n).slice(-4) : '');

function referenceFor(id, attempt) { return `cpo_${String(id)}_${attempt}`; }
const REFERENCE_RE = /^cpo_[0-9a-f]{24}_\d{1,3}$/;
const isOwnerReference = ref => typeof ref === 'string' && REFERENCE_RE.test(ref);

// ---- the owner's bank account ----

// From the server's settings, or null when they are missing or malformed.
function configuredAccount() {
    const bankCode = String(process.env.OWNER_PAYOUT_BANK_CODE || '').trim();
    const accountNumber = String(process.env.OWNER_PAYOUT_ACCOUNT_NUMBER || '').trim();
    if (!/^[0-9A-Za-z]{2,12}$/.test(bankCode) || !/^\d{10}$/.test(accountNumber)) return null;
    return { bankCode, accountNumber };
}
const NOT_SET = "The owner bank account is not set on the server. In Render, add OWNER_PAYOUT_BANK_CODE (your bank's code) and OWNER_PAYOUT_ACCOUNT_NUMBER (your 10-digit account number), then try again.";
const sameAccount = (a, b) => !!a && !!b && a.bankCode === b.bankCode && a.accountNumber === b.accountNumber;
const describe = d => `${d.bankName || 'bank ' + d.bankCode} ${maskAccount(d.accountNumber)}${d.accountName ? ' (' + d.accountName + ')' : ''}`;

// The bank's name for the account, and the bank's own name. A name the bank
// gave is kept for 10 minutes; a failed lookup is asked again next time.
let accountCache = null; // { key, at, value }
async function accountDetails() {
    const acc = configuredAccount();
    if (!acc) return null;
    const key = acc.bankCode + ':' + acc.accountNumber;
    if (accountCache && accountCache.key === key && Date.now() - accountCache.at < 10 * 60 * 1000) return accountCache.value;
    const value = { ...acc, bankName: '', accountName: '', nameError: null, notFound: false };
    try {
        const banks = await bankLookup.listBanks();
        const b = (banks || []).find(x => x && x.code === acc.bankCode);
        if (b) value.bankName = b.name;
    } catch (e) { /* the code is shown instead */ }
    try {
        const r = await bankLookup.resolveAccount(acc.accountNumber, acc.bankCode);
        if (r.status === 'found') value.accountName = r.accountName;
        else if (r.status === 'not_found') {
            value.notFound = true;
            value.nameError = 'The bank says there is no such account. Check OWNER_PAYOUT_BANK_CODE and OWNER_PAYOUT_ACCOUNT_NUMBER in Render.';
        } else value.nameError = 'The bank could not be asked for the account name just now' + (r.reason ? ' (' + short(r.reason, 120) + ')' : '') + '.';
    } catch (e) {
        value.nameError = 'The bank could not be asked for the account name just now.';
    }
    if (value.accountName) accountCache = { key, at: Date.now(), value };
    return value;
}

// ---- what may be taken ----

// Kobo. What players could ask for: their wallets (cash, and the bonus and
// referral wallets that can become cash) and withdrawals not paid yet.
async function owedToPlayers() {
    const nonNegative = f => ({ $sum: { $max: [{ $ifNull: [f, 0] }, 0] } });
    const [w, o] = await Promise.all([
        User.aggregate([{ $group: { _id: null, cash: nonNegative('$balance'), bonus: nonNegative('$bonusWallet'), referral: nonNegative('$referralWallet') } }]),
        Transaction.aggregate([
            { $match: { type: 'withdrawal', status: { $in: ['pending', 'processing'] } } },
            { $group: { _id: null, total: { $sum: { $abs: '$amount' } } } }
        ])
    ]);
    const wallets = (w[0] && w[0].cash) || 0;
    const bonusWallets = ((w[0] && w[0].bonus) || 0) + ((w[0] && w[0].referral) || 0);
    const withdrawalsNotPaid = (o[0] && o[0].total) || 0;
    return { wallets, bonusWallets, withdrawalsNotPaid, total: wallets + bonusWallets + withdrawalsNotPaid };
}

// Kobo. available is null when Paystack could not be asked for the balance.
async function figures() {
    const [owed, bal] = await Promise.all([owedToPlayers(), transfers.getBalance()]);
    const balance = bal.ok ? bal.balance : null;
    return {
        paystackBalance: balance,
        balanceError: bal.ok ? null : short(bal.message, 200),
        owedToPlayers: owed,
        feeReserve: FEE_RESERVE,
        available: balance == null ? null : Math.max(0, balance - owed.total - FEE_RESERVE)
    };
}

const tooMuch = (amount, f) => `${naira(amount)} is more than can be taken out now. At most ${naira(f.available)}: the Paystack balance is ${naira(f.paystackBalance)}, players are owed ${naira(f.owedToPlayers.total)}, and ${naira(f.feeReserve)} stays for Paystack's fees.`;

// ---- the record ----

function tellAdmins() {
    if (deps.adminIo) deps.adminIo.emit('owner_payout_update');
}

const ok = (doc, message) => ({ ok: true, state: doc && doc.bankPayout && doc.bankPayout.state, withdrawal: doc ? forAdmin(doc) : null, message });
const refuse = error => ({ ok: false, error });
const CONFLICT = refuse('This owner withdrawal was changed at the same moment by someone else. Reload and look again.');
const OPEN_ONE = 'An owner withdrawal is still open. Finish it (wait for Paystack, retry it or cancel it) before starting another.';

// One conditional update on the version that was read. Resolves to the new
// document, null if it changed in between, or 'busy' if it would reopen while
// another owner withdrawal is open.
async function step(doc, { state, set = {}, unset = {}, history }) {
    const p = doc.bankPayout || {};
    const $set = { ...set, 'bankPayout.updatedAt': new Date() };
    const $unset = { ...unset };
    if (state) {
        $set['bankPayout.state'] = state;
        if (OPEN_STATES.includes(state)) $set.open = true;
        else $unset.open = '';
    }
    const update = { $set, $inc: { 'bankPayout.v': 1 } };
    if (Object.keys($unset).length) update.$unset = $unset;
    if (history) update.$push = { 'bankPayout.history': { $each: [].concat(history) } };
    try {
        return await OwnerPayout.findOneAndUpdate({ _id: doc._id, 'bankPayout.v': p.v }, update, { returnDocument: 'after', lean: true });
    } catch (e) {
        if (e.code === 11000) return 'busy';
        throw e;
    }
}

// A note that changes nothing else (and so needs no version).
function note(id, history, extraSet) {
    const update = { $push: { 'bankPayout.history': history } };
    if (extraSet) update.$set = extraSet;
    return OwnerPayout.updateOne({ _id: id }, update).catch(err => console.error('[ownerPayouts] could not add to the history:', err.message));
}

function stateMessage(state) {
    switch (state) {
        case 'sending': return 'Paystack is sending this one already.';
        case 'unknown': return 'Paystack did not answer when this was sent. Use "Check with Paystack" first.';
        case 'needs_otp': return 'Paystack is waiting for the OTP sent to the business phone.';
        case 'paid': return 'This owner withdrawal has been paid.';
        case 'cancelled': return 'This owner withdrawal was cancelled.';
        default: return 'This owner withdrawal cannot do that now.';
    }
}

// What the admin app is shown. Naira, and the account number masked.
function forAdmin(d) {
    const p = d.bankPayout || {};
    const dest = d.destination || {};
    const c = d.checkedAgainst || {};
    return {
        id: String(d._id),
        amount: (d.amount || 0) / 100,
        notes: d.notes || '',
        state: p.state,
        open: d.open === true,
        destination: { bankCode: dest.bankCode, bankName: dest.bankName || '', accountName: dest.accountName || '', accountNumber: maskAccount(dest.accountNumber) },
        checkedAgainst: { paystackBalance: (c.paystackBalance || 0) / 100, owedToPlayers: (c.owedToPlayers || 0) / 100, available: (c.available || 0) / 100 },
        requestedBy: (d.requestedBy && (d.requestedBy.name || d.requestedBy.uid)) || '',
        createdAt: d.createdAt,
        sentAt: p.sentAt, paidAt: p.paidAt,
        attempt: p.attempt || 0,
        reference: p.reference || '', transferCode: p.transferCode || '', paystackStatus: p.paystackStatus || '',
        message: p.message || '', alert: p.alert || '',
        history: p.history || []
    };
}

// ---- asking for one ----

// amount in kobo; by: { uid, name } of the admin.
async function request({ amount, notes, by }) {
    const acc = configuredAccount();
    if (!acc) return refuse(NOT_SET);
    if (!transfers.isConfigured()) return refuse('Paystack is not set up on the server (no secret key), so nothing can be sent.');
    if (!Number.isSafeInteger(amount) || amount < MIN_AMOUNT) return refuse(`The smallest owner withdrawal is ${naira(MIN_AMOUNT)}.`);
    if (await OwnerPayout.exists({ open: true })) return refuse(OPEN_ONE);
    const details = await accountDetails();
    if (details.notFound) return refuse(details.nameError);
    const f = await figures();
    if (f.paystackBalance == null) return refuse('Could not get the Paystack balance, so nothing was sent: ' + f.balanceError);
    if (amount > f.available) return refuse(tooMuch(amount, f));

    const text = short(notes, 300);
    const destination = { bankCode: acc.bankCode, accountNumber: acc.accountNumber, bankName: details.bankName, accountName: details.accountName };
    let doc;
    try {
        doc = await OwnerPayout.create({
            amount,
            notes: text || undefined,
            destination,
            checkedAgainst: { paystackBalance: f.paystackBalance, owedToPlayers: f.owedToPlayers.total, available: f.available },
            requestedBy: by && typeof by === 'object' ? { uid: String(by.uid || ''), name: short(by.name, 120) } : undefined,
            open: true,
            bankPayout: {
                state: 'queued', v: 1, attempt: 0, updatedAt: new Date(),
                history: [entry(by, 'requested', `${naira(amount)} to ${describe(destination)}${text ? ': ' + text : ''}. Paystack balance ${naira(f.paystackBalance)}, owed to players ${naira(f.owedToPlayers.total)}, so up to ${naira(f.available)} could be taken out`)]
            }
        });
    } catch (e) {
        if (e.code === 11000) return refuse(OPEN_ONE);
        throw e;
    }
    tellAdmins();
    return send(doc._id, by, { checked: true });
}

// Hands an owner withdrawal to Paystack (also for a retry). checked: the
// amount was just checked against the balance.
async function send(id, by, { checked = false } = {}) {
    const doc = await OwnerPayout.findById(id).lean();
    if (!doc) return refuse('Owner withdrawal not found');
    const p = doc.bankPayout || {};
    if (!RETRY_FROM.includes(p.state)) return refuse(stateMessage(p.state));
    const keep = p.state === 'failed' ? 'failed' : 'not_sent';
    const stop = async (message, noteText) => {
        const t = await step(doc, { state: keep, set: { 'bankPayout.message': short(message, 200) }, history: entry(by, 'not_sent', noteText || message) });
        if (t === 'busy') return refuse(OPEN_ONE);
        if (!t) return CONFLICT;
        tellAdmins();
        return ok(t, 'Nothing was sent: ' + message);
    };

    const acc = configuredAccount();
    if (!acc) return stop(NOT_SET);
    if (!sameAccount(acc, doc.destination)) return stop("The owner bank account in the server's settings changed after this was asked for. Cancel this one and start a new one.");
    if (!transfers.isConfigured()) return stop('Paystack is not set up on the server');
    if (!checked) {
        const f = await figures();
        if (f.paystackBalance == null) return refuse('Could not get the Paystack balance, so nothing was sent: ' + f.balanceError);
        if (doc.amount > f.available) return stop(tooMuch(doc.amount, f));
    }

    const recipient = await transfers.createRecipient({ name: short(doc.destination.accountName || 'ColorPool owner', 100), accountNumber: acc.accountNumber, bankCode: acc.bankCode });
    if (!recipient.ok) return stop('Paystack said: ' + recipient.message, 'Paystack would not take the bank account: ' + recipient.message);

    // A new reference only once Paystack has said the last one failed.
    const attempt = (p.state === 'failed' || !p.attempt) ? (p.attempt || 0) + 1 : p.attempt;
    const reference = referenceFor(doc._id, attempt);
    const now = new Date();
    let claimed;
    try {
        claimed = await OwnerPayout.findOneAndUpdate(
            { _id: doc._id, 'bankPayout.v': p.v, 'bankPayout.state': p.state },
            {
                $set: {
                    open: true,
                    'bankPayout.state': 'sending', 'bankPayout.attempt': attempt, 'bankPayout.reference': reference,
                    'bankPayout.recipientCode': recipient.recipientCode, 'bankPayout.sentAt': now, 'bankPayout.updatedAt': now
                },
                $unset: { 'bankPayout.transferCode': '', 'bankPayout.paystackStatus': '', 'bankPayout.message': '' },
                $inc: { 'bankPayout.v': 1 },
                $addToSet: { 'bankPayout.references': reference },
                $push: { 'bankPayout.history': entry(by, attempt > 1 && p.state === 'failed' ? 'retried' : 'sent_to_paystack', `${naira(doc.amount)} to ${describe(doc.destination)}, reference ${reference}`) }
            },
            { returnDocument: 'after', lean: true }
        );
    } catch (e) {
        if (e.code === 11000) return refuse(OPEN_ONE);
        throw e;
    }
    if (!claimed) return CONFLICT;
    tellAdmins();

    const r = await transfers.initiateTransfer({ amount: doc.amount, recipientCode: recipient.recipientCode, reference, reason: 'ColorPool owner withdrawal' });
    const result = await applyTransferAnswer(claimed, r, 'paystack');
    // Paystack may say success at once (always so in test mode): its own
    // record decides.
    if (r.result === 'accepted' && r.status === 'success') {
        try { await refreshFromPaystack(reference, 'server'); } catch (e) { /* the webhook or the next check settles it */ }
        const after = await OwnerPayout.findById(doc._id).lean();
        if (after && after.bankPayout.state === 'paid') return ok(after, `Paid: ${naira(doc.amount)} sent to your bank account.`);
    }
    return result;
}

// What Paystack said to a transfer (or OTP) request, onto the record.
async function applyTransferAnswer(doc, r, by) {
    const amount = doc.amount;
    let change, message;
    switch (r.result) {
        case 'accepted':
            change = { state: 'sending', set: { 'bankPayout.paystackStatus': r.status, ...(r.transferCode ? { 'bankPayout.transferCode': r.transferCode } : {}) },
                history: entry(by, 'paystack_accepted', `Paystack took the transfer (status: ${r.status}${r.transferCode ? ', ' + r.transferCode : ''})`) };
            message = `Sent to Paystack: ${naira(amount)} is on its way to your bank account.`;
            break;
        case 'otp':
            change = { state: 'needs_otp', set: { 'bankPayout.paystackStatus': 'otp', ...(r.transferCode ? { 'bankPayout.transferCode': r.transferCode } : {}) },
                history: entry(by, 'needs_otp', 'Paystack wants the OTP it sent to the business phone') };
            message = 'Paystack wants the OTP it sent to the business phone. Enter it, or turn off OTP for transfers in Paystack.';
            break;
        case 'failed':
            change = { state: 'failed', set: { 'bankPayout.paystackStatus': r.status, 'bankPayout.message': short(r.message || 'Paystack: ' + r.status, 200), ...(r.transferCode ? { 'bankPayout.transferCode': r.transferCode } : {}) },
                history: entry(by, 'failed', 'Paystack: the transfer failed' + (r.message ? ': ' + r.message : '')) };
            message = 'Paystack says the transfer failed' + (r.message ? ': ' + r.message : '') + '. You can retry or cancel it.';
            break;
        case 'refused':
        case 'unavailable': {
            const otpStep = doc.bankPayout.state === 'needs_otp';
            change = { state: otpStep ? 'needs_otp' : 'not_sent', set: { 'bankPayout.message': short(r.message, 200) },
                history: entry(by, otpStep ? 'otp_refused' : 'not_sent', 'Paystack refused: ' + (r.message || 'no reason given')) };
            message = (otpStep ? 'Paystack did not accept the OTP: ' : 'Nothing was sent. Paystack said: ') + (r.message || 'no reason given');
            break;
        }
        default:
            change = { state: 'unknown', set: { 'bankPayout.message': short(r.message, 200) },
                history: entry(by, 'unknown', 'No clear answer from Paystack: ' + (r.message || '') + '. To be checked with Paystack') };
            message = 'Paystack did not answer clearly. It will be checked with Paystack; nothing else can be done with it until then.';
    }
    const t = await step(doc, change);
    if (!t || t === 'busy') {
        // A webhook got there first: what it found stands.
        const now = await OwnerPayout.findById(doc._id).lean();
        return ok(now, message);
    }
    tellAdmins();
    return ok(t, message);
}

// ---- what Paystack says ----

// Reads Paystack's record for a reference and brings the owner withdrawal in
// line. Throws when Paystack cannot be asked.
async function refreshFromPaystack(reference, by) {
    const verified = await transfers.verifyTransfer(reference);
    for (let i = 0; i < 3; i++) {
        const doc = await OwnerPayout.findOne({ 'bankPayout.references': reference }).lean();
        if (!doc) return refuse('No owner withdrawal has this reference');
        const r = await applyVerified(doc, reference, verified, by);
        if (r !== 'conflict') return r;
    }
    return CONFLICT;
}

async function applyVerified(doc, reference, v, by) {
    const p = doc.bankPayout || {};
    const current = p.reference === reference;
    const fromAdmin = by && typeof by === 'object';
    const moved = t => { if (!t) return 'conflict'; if (t === 'busy') return 'busy'; tellAdmins(); return t; };

    if (!v.found) {
        const settled = Date.now() - new Date(p.sentAt || p.updatedAt || 0).getTime() > IN_FLIGHT_MS;
        if (current && ['unknown', 'sending'].includes(p.state) && settled) {
            const t = moved(await step(doc, { state: 'not_sent', set: { 'bankPayout.message': 'Paystack has no transfer with this reference' },
                history: entry(by, 'not_sent', `Paystack has no transfer with reference ${reference}: nothing was sent`) }));
            if (t === 'conflict') return t;
            return ok(t === 'busy' ? doc : t, 'Paystack has no such transfer: nothing was sent. You can retry or cancel it.');
        }
        if (fromAdmin) await note(doc._id, entry(by, 'checked', `Checked with Paystack: no transfer with reference ${reference} yet`));
        return ok(doc, settled ? 'Paystack has no transfer with this reference.' : 'Paystack has no record of it yet. Check again in a few minutes.');
    }

    if (v.amount != null && v.amount !== doc.amount) {
        const alert = `Paystack's transfer ${reference} is for ${naira(v.amount)}, but the owner withdrawal is for ${naira(doc.amount)}. Check it in Paystack.`;
        await note(doc._id, entry('server', 'alert', alert), { 'bankPayout.alert': alert });
        console.error('[ownerPayouts] amount differs:', String(doc._id), reference);
        return refuse(alert);
    }

    const status = v.status;
    if (status === 'success') {
        if (!current) {
            const alert = `Paystack paid an earlier attempt (${reference}) after a newer one was started. Check in Paystack that it was not sent twice.`;
            await note(doc._id, entry('paystack', 'alert', alert), { 'bankPayout.alert': alert });
            return refuse(alert);
        }
        if (p.state === 'paid') return ok(doc, 'Already marked as paid.');
        const late = p.state === 'cancelled';
        const t = moved(await step(doc, {
            state: 'paid',
            set: { 'bankPayout.paidAt': new Date(), ...(late ? { 'bankPayout.alert': `Paystack paid this (${reference}) after it was cancelled.` } : {}) },
            history: entry(by, 'paid', `Paystack confirmed the transfer${v.transferCode ? ' ' + v.transferCode : ''}: ${naira(doc.amount)} paid into your bank account`)
        }));
        if (t === 'conflict') return t;
        return ok(t === 'busy' ? doc : t, `Paid: ${naira(doc.amount)} reached your bank account.`);
    }

    if (transfers.DEAD.has(status)) {
        const reason = v.reason || `Paystack: ${status}`;
        if (!current) {
            if (fromAdmin) await note(doc._id, entry(by, 'checked', `Earlier attempt ${reference}: ${status}`));
            return ok(doc, `That earlier attempt ${status}.`);
        }
        if (['sending', 'unknown', 'needs_otp', 'queued'].includes(p.state)) {
            const t = moved(await step(doc, { state: 'failed', set: { 'bankPayout.paystackStatus': status, 'bankPayout.message': short(reason, 200) },
                history: entry(by, status === 'reversed' ? 'reversed' : 'failed', `Paystack: the transfer ${status}${v.reason ? ' (' + v.reason + ')' : ''}`) }));
            if (t === 'conflict') return t;
            return ok(t === 'busy' ? doc : t, `Paystack says the transfer ${status}. You can retry or cancel it.`);
        }
        if (p.state === 'paid' && status === 'reversed') {
            const alert = 'Paystack reversed this transfer after it was paid: ' + reason + '. The money is back in the Paystack balance.';
            const t = await step(doc, { state: 'failed', set: { 'bankPayout.paystackStatus': 'reversed', 'bankPayout.message': short(reason, 200), 'bankPayout.alert': short(alert) },
                unset: { 'bankPayout.paidAt': '' }, history: entry(by, 'reversed', alert) });
            if (!t) return 'conflict';
            if (t === 'busy') {
                // Another owner withdrawal is open: this one stays closed, with the alert.
                await note(doc._id, entry(by, 'reversed', alert), { 'bankPayout.alert': short(alert) });
                tellAdmins();
                return ok(doc, alert);
            }
            tellAdmins();
            return ok(t, alert + ' Retry or cancel it.');
        }
        if (fromAdmin) await note(doc._id, entry(by, 'checked', `Checked with Paystack: ${status}`));
        return ok(doc, `Paystack says: ${status}.`);
    }

    if (status === 'otp') {
        if (current && ['sending', 'unknown'].includes(p.state)) {
            const t = moved(await step(doc, { state: 'needs_otp', set: { 'bankPayout.paystackStatus': 'otp', ...(v.transferCode ? { 'bankPayout.transferCode': v.transferCode } : {}) },
                history: entry(by, 'needs_otp', 'Paystack wants the OTP it sent to the business phone') }));
            if (t === 'conflict') return t;
            return ok(t === 'busy' ? doc : t, 'Paystack is waiting for the OTP sent to the business phone.');
        }
        return ok(doc, 'Paystack is waiting for an OTP.');
    }

    // Still on its way (pending, queued, received, processing).
    if (current && p.state === 'unknown') {
        const t = moved(await step(doc, { state: 'sending', set: { 'bankPayout.paystackStatus': status, ...(v.transferCode ? { 'bankPayout.transferCode': v.transferCode } : {}) },
            history: entry(by, 'paystack_accepted', `Paystack has the transfer (status: ${status})`) }));
        if (t === 'conflict') return t;
        return ok(t === 'busy' ? doc : t, `Paystack has it (status: ${status}). It is on its way.`);
    }
    if (fromAdmin) await note(doc._id, entry(by, 'checked', `Checked with Paystack: ${status}`), current ? { 'bankPayout.paystackStatus': status } : null);
    return ok(doc, `Paystack says: ${status}. It is on its way.`);
}

// Before an owner withdrawal is cancelled: Paystack must not have, or be
// sending, a transfer for it. Resolves to null when it is safe, else a refusal.
async function confirmNothingSent(doc) {
    const p = doc.bankPayout || {};
    if (!p.reference) return null; // never handed to Paystack
    if (!transfers.isConfigured()) return refuse('Paystack is not set up on the server, so it cannot confirm that nothing was paid.');
    let v;
    try { v = await transfers.verifyTransfer(p.reference); }
    catch (e) { return refuse('Could not ask Paystack whether this was paid (' + e.message + '). Try again in a minute.'); }
    if (!v.found || transfers.DEAD.has(v.status)) return null;
    await applyVerified(doc, p.reference, v, 'server');
    return refuse(`Paystack's transfer for this owner withdrawal is "${v.status}", so it cannot be cancelled now. Reload to see it.`);
}

// ---- admin actions on an open one ----

async function adminAction(id, action, { by, notes, otp } = {}) {
    const doc = await OwnerPayout.findById(id).lean();
    if (!doc) return refuse('Owner withdrawal not found');
    const p = doc.bankPayout || {};

    if (action === 'retry') return send(id, by);

    if (action === 'check') {
        if (!p.reference) return ok(doc, 'Nothing has been sent to Paystack for this owner withdrawal yet.');
        try { return await refreshFromPaystack(p.reference, by); }
        catch (e) { return refuse('Could not reach Paystack: ' + e.message); }
    }

    if (action === 'otp') {
        if (p.state !== 'needs_otp' || !p.transferCode) return refuse('This owner withdrawal is not waiting for an OTP.');
        const r = await transfers.finalizeTransfer({ transferCode: p.transferCode, otp });
        if (r.result === 'refused' || r.result === 'unavailable') {
            await note(doc._id, entry(by, 'otp_refused', 'Paystack did not accept the OTP: ' + (r.message || '')));
            return refuse('Paystack did not accept the OTP: ' + (r.message || 'no reason given'));
        }
        await note(doc._id, entry(by, 'otp_sent', 'OTP sent to Paystack'));
        const fresh = await OwnerPayout.findById(id).lean();
        return applyTransferAnswer(fresh, r, 'paystack');
    }

    if (action === 'cancel') {
        if (!CANCEL_FROM.includes(p.state)) return refuse(stateMessage(p.state));
        const blocked = await confirmNothingSent(doc);
        if (blocked) return blocked;
        const text = short(notes, 300);
        const t = await step(doc, { state: 'cancelled', history: entry(by, 'cancelled', 'Cancelled: nothing was paid' + (text ? '. ' + text : '')) });
        if (!t || t === 'busy') return CONFLICT;
        tellAdmins();
        return ok(t, 'Cancelled. Nothing was paid, and you can start a new owner withdrawal.');
    }

    return refuse('Unknown action');
}

// ---- Paystack's approval request ----

// Yes only for the owner withdrawal this server is sending now, for the same
// amount, to the account in the server's settings.
async function approvalDecision(body) {
    const items = transferRequestsIn(body);
    if (!items.length) return { approve: false, reason: 'no transfer found in the request' };
    const acc = configuredAccount();
    const found = [];
    for (const it of items) {
        if (!isOwnerReference(it.reference)) return { approve: false, reason: `reference ${short(it.reference, 60)} is not a ColorPool owner withdrawal` };
        const doc = await OwnerPayout.findOne({ 'bankPayout.references': it.reference }).lean();
        let why = null;
        if (!doc) why = 'no owner withdrawal has this reference';
        else if (doc.bankPayout.reference !== it.reference) why = 'an earlier attempt, no longer the one being sent';
        else if (doc.bankPayout.state !== 'sending') why = `the owner withdrawal is not being sent (${doc.bankPayout.state})`;
        else if (!sameAccount(acc, doc.destination)) why = "the bank account is not the one in the server's settings";
        else if (it.amount != null && it.amount !== doc.amount) why = `amount ${it.amount} is not the owner withdrawal's ${doc.amount} kobo`;
        else if (it.recipientCode && doc.bankPayout.recipientCode && it.recipientCode !== doc.bankPayout.recipientCode) why = "the bank account is not the owner withdrawal's";
        if (why) {
            if (doc) await note(doc._id, entry('paystack', 'approval_refused', `Paystack asked to confirm transfer ${it.reference}; refused: ${why}`));
            return { approve: false, reason: why };
        }
        found.push({ doc, reference: it.reference });
    }
    for (const f of found) await note(f.doc._id, entry('paystack', 'approval_confirmed', `Paystack asked to confirm transfer ${f.reference}; confirmed`));
    return { approve: true };
}

// ---- keeping up with Paystack ----

// Owner withdrawals still on their way are checked with Paystack (in case a
// webhook was missed), and asked-for ones never handed to Paystack are sent.
async function reconcileOnce({ minAgeMs = 2 * 60 * 1000, limit = 10 } = {}) {
    if (!transfers.isConfigured()) return 0;
    const due = await OwnerPayout.find({
        'bankPayout.state': { $in: ['queued', 'sending', 'unknown'] },
        'bankPayout.updatedAt': { $lt: new Date(Date.now() - minAgeMs) }
    }).sort({ 'bankPayout.updatedAt': 1 }).limit(limit).select('_id bankPayout.state bankPayout.reference').lean();
    for (const d of due) {
        try {
            if (d.bankPayout.state === 'queued') await send(d._id, 'server');
            else if (d.bankPayout.reference) await refreshFromPaystack(d.bankPayout.reference, 'server');
        } catch (e) {
            console.error('[ownerPayouts] check of', String(d._id), 'failed:', e.message);
        }
    }
    return due.length;
}

let reconcileTimer = null;
function startReconciler({ everyMs = 3 * 60 * 1000, minAgeMs } = {}) {
    // The one-open-at-a-time index, built now that the database is connected.
    OwnerPayout.createIndexes().catch(err => console.error('[ownerPayouts] could not build the indexes:', err.message));
    if (reconcileTimer) return;
    let running = false;
    reconcileTimer = setInterval(() => {
        if (running) return;
        running = true;
        reconcileOnce({ minAgeMs }).catch(e => console.error('[ownerPayouts] reconcile:', e.message)).finally(() => { running = false; });
    }, everyMs);
    if (reconcileTimer.unref) reconcileTimer.unref();
}

// ---- the admin screen ----

// Everything the admin app's Owner withdrawal screen shows. Naira.
async function overview({ limit = 30 } = {}) {
    const [account, f, list, open, paidAgg] = await Promise.all([
        accountDetails(),
        figures(),
        OwnerPayout.find({}).sort({ createdAt: -1 }).limit(limit).lean(),
        OwnerPayout.findOne({ open: true }).lean(),
        OwnerPayout.aggregate([{ $match: { 'bankPayout.state': 'paid' } }, { $group: { _id: null, total: { $sum: '$amount' } } }])
    ]);
    const toNaira = k => (k == null ? null : k / 100);
    return {
        account: account
            ? { set: true, bankCode: account.bankCode, bankName: account.bankName, accountName: account.accountName, accountNumber: maskAccount(account.accountNumber), nameError: account.nameError, notFound: account.notFound }
            : { set: false, howToSet: NOT_SET },
        paystackReady: transfers.isConfigured(),
        figures: {
            paystackBalance: toNaira(f.paystackBalance),
            balanceError: f.balanceError,
            owedToPlayers: toNaira(f.owedToPlayers.total),
            playerWallets: toNaira(f.owedToPlayers.wallets),
            playerBonusWallets: toNaira(f.owedToPlayers.bonusWallets),
            withdrawalsNotPaid: toNaira(f.owedToPlayers.withdrawalsNotPaid),
            feeReserve: toNaira(f.feeReserve),
            available: toNaira(f.available)
        },
        minAmount: MIN_AMOUNT / 100,
        totalPaid: toNaira((paidAgg[0] && paidAgg[0].total) || 0),
        open: open ? forAdmin(open) : null,
        withdrawals: list.map(forAdmin)
    };
}

module.exports = {
    init, request, adminAction, refreshFromPaystack, approvalDecision, reconcileOnce, startReconciler,
    overview, figures, owedToPlayers, configuredAccount, isOwnerReference, referenceFor,
    OPEN_STATES, MIN_AMOUNT, FEE_RESERVE
};
