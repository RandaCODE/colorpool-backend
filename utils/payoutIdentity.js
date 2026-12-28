// Who a withdrawal may be paid to.
//
// 1. The player's first name, last name and date of birth come from Personal
//    details in the app (their Firestore record, read through utils/kycStore).
//    All three are needed, and the player must be 18 or older.
// 2. The account holder's name comes from the bank (utils/bankLookup.js) and
//    is compared with the player's name:
//      'match'     first and last name both appear in the bank's name, in any
//                  order: the withdrawal goes ahead
//      'partial'   only part of it does: it goes ahead, flagged, for the admin
//                  to decide when reviewing it
//      'mismatch'  nothing in common: refused, the account is someone else's
//    If the bank cannot be asked, it goes ahead as 'unchecked' for the admin to
//    check by hand, rather than leaving the player stuck.
// 3. When an admin approves a withdrawal, the name and date of birth it was
//    checked against are locked on the player's game record
//    (User.payoutIdentity). Later edits in the app no longer count. Support can
//    unlock them (POST /admin/user/unlock-payout-name).
// 4. No ID card is needed until the player's withdrawals reach a total, ₦10m by
//    default (Config key 'id_check_from_total_withdrawn_naira'). From there on
//    the identity check in the app (ID card and selfie, approved by an admin)
//    is required. Pending withdrawals, and approved ones still being paid,
//    count towards the total; rejected ones do not.
const { Config, Transaction } = require('../models');
const kycStore = require('./kycStore');
const bankLookup = require('./bankLookup');

const ID_CHECK_CONFIG_KEY = 'id_check_from_total_withdrawn_naira';
const DEFAULT_ID_CHECK_FROM_NAIRA = 10000000;
// 'processing': approved, the money on its way through Paystack (utils/payouts.js).
const COUNTED_WITHDRAWAL_STATUSES = ['pending', 'processing', 'success'];
// A bank's answer is reused for a week, so saving the account and then
// withdrawing to it asks Paystack once.
const LOOKUP_REUSE_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_AGE = 18;

const naira = kobo => '₦' + Math.round(kobo / 100).toLocaleString('en-NG');

// ---- names ----

// Words banks and players put around a name that are not part of it.
const TITLES = new Set(['mr', 'mrs', 'miss', 'ms', 'dr', 'chief', 'alhaji', 'alhaja', 'engr', 'prof', 'pastor', 'rev', 'sir', 'hon', 'barr']);

function nameTokens(value) {
    return String(value || '')
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z\s]/g, ' ')
        .split(/\s+/)
        .filter(t => t && !TITLES.has(t));
}

// identity: { firstName, lastName }; bankName: the bank's name for the account.
function compareNames(identity, bankName) {
    const first = nameTokens(identity && identity.firstName);
    const last = nameTokens(identity && identity.lastName);
    const bank = new Set(nameTokens(bankName));
    if (!first.length || !last.length || !bank.size) return 'mismatch';
    const firstFound = first.some(t => bank.has(t));
    const lastFound = last.some(t => bank.has(t));
    if (firstFound && lastFound) return 'match';
    if (firstFound || lastFound) return 'partial';
    return 'mismatch';
}

// ---- date of birth ----

// "1995-08-21" (what the app asks for), or day first as Nigerians write it:
// "21/08/1995", "21-08-1995", "21.08.1995".
function parseDob(value) {
    const t = String(value || '').trim();
    let y, m, d, x;
    if ((x = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/))) { y = +x[1]; m = +x[2]; d = +x[3]; }
    else if ((x = t.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/))) { d = +x[1]; m = +x[2]; y = +x[3]; }
    else return null;
    const date = new Date(Date.UTC(y, m - 1, d));
    if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
    return { y, m, d };
}

// Age in whole years on today's date in Lagos.
function ageOn(dob, now = new Date()) {
    const lagos = new Date(now.getTime() + 60 * 60 * 1000);
    const ly = lagos.getUTCFullYear(), lm = lagos.getUTCMonth() + 1, ld = lagos.getUTCDate();
    return ly - dob.y - ((lm < dob.m || (lm === dob.m && ld < dob.d)) ? 1 : 0);
}

const clean = v => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '');

// The name and date of birth a withdrawal is checked against: the locked ones
// once a withdrawal has been approved, otherwise the player's Personal details.
async function payoutIdentityFor(user) {
    const locked = user.payoutIdentity;
    if (locked && locked.lockedAt) {
        return { firstName: clean(locked.firstName), lastName: clean(locked.lastName), dob: clean(locked.dob), locked: true };
    }
    const p = await kycStore.getPayoutProfile(user.userId);
    return { firstName: clean(p.firstName), lastName: clean(p.lastName), dob: clean(p.dob), locked: false };
}

function identityProblem(identity) {
    if (!identity.firstName || !identity.lastName) {
        return { status: 'PROFILE_INCOMPLETE', error: 'Add your first and last name in Personal details first. They must be the same as the name on your bank account.' };
    }
    const dob = parseDob(identity.dob);
    if (!dob) return { status: 'PROFILE_INCOMPLETE', error: 'Add your date of birth in Personal details first, for example 1995-08-21.' };
    const age = ageOn(dob);
    if (age > 120) return { status: 'PROFILE_INCOMPLETE', error: 'Please check the date of birth in Personal details.' };
    if (age < MIN_AGE) return { status: 'UNDERAGE', error: 'ColorPool is only for players aged 18 and over. Please contact support about your account.' };
    return null;
}

// ---- the ID check from a total withdrawn ----

async function idCheckFromKobo() {
    const c = await Config.findOne({ key: ID_CHECK_CONFIG_KEY }).lean();
    const value = c ? Number(c.value) : NaN;
    return Math.round((Number.isFinite(value) && value > 0 ? value : DEFAULT_ID_CHECK_FROM_NAIRA) * 100);
}

async function totalWithdrawnKobo(userId) {
    const r = await Transaction.aggregate([
        { $match: { userId, type: 'withdrawal', status: { $in: COUNTED_WITHDRAWAL_STATUSES } } },
        { $group: { _id: null, total: { $sum: { $abs: '$amount' } } } }
    ]);
    return r.length ? r[0].total : 0;
}

// What the app shows about the ID check, and whether this withdrawal
// (amountKobo, 0 for "any at all") needs it.
async function idCheckStatus(user, amountKobo = 0) {
    const [fromKobo, withdrawnKobo] = await Promise.all([idCheckFromKobo(), totalWithdrawnKobo(user.userId)]);
    const verified = user.kycStatus === 'verified';
    return {
        fromNaira: fromKobo / 100,
        withdrawnNaira: withdrawnKobo / 100,
        kycStatus: user.kycStatus || 'none',
        // Needed for this withdrawal (or already for any, with no amount).
        required: !verified && withdrawnKobo + amountKobo >= fromKobo && (amountKobo > 0 || withdrawnKobo >= fromKobo),
        reached: withdrawnKobo >= fromKobo
    };
}

// null when the ID check does not stand in the way, else the refusal.
function idCheckRefusal(status) {
    if (!status.required) return null;
    const from = naira(status.fromNaira * 100);
    const reviewing = status.kycStatus === 'pending';
    const reason = (status.reached
        ? `Your withdrawals have reached ${from} in total. `
        : `This withdrawal would take your total withdrawals to ${from} or more. `)
        + (reviewing
            ? 'Your identity check is being reviewed. You can withdraw again once it is approved.'
            : 'To withdraw this much, please complete the identity check (ID card and selfie) in Personal details.');
    return { eligible: false, status: 'ID_REQUIRED', reason, details: { idCheck: status } };
}

// ---- the account the money goes to ----

async function accountUsedByAnotherPlayer(accountNumber, userId) {
    return !!(await Transaction.findOne({
        type: 'withdrawal',
        'bankDetails.accountNumber': accountNumber,
        userId: { $ne: userId },
        status: { $in: COUNTED_WITHDRAWAL_STATUSES }
    }).select('_id').lean());
}

// The bank's answer for this account, reusing a recent one saved on the player.
async function lookUpAccount(user, accountNumber, bankCode) {
    const saved = user.payoutAccount;
    if (saved && saved.accountNumber === accountNumber && saved.bankCode === bankCode && saved.accountName
        && saved.checkedAt && Date.now() - new Date(saved.checkedAt).getTime() < LOOKUP_REUSE_MS) {
        return { status: 'found', accountName: saved.accountName };
    }
    return bankLookup.resolveAccount(accountNumber, bankCode);
}

// Checks the player and the account together.
// bank: { accountNumber, bankCode, bankName, accountName (what the app sent) }
// Resolves to { ok: false, httpStatus, status, error, data? } or
// { ok: true, identity, accountName, nameCheck, lookup } where accountName is
// the bank's name for the account (the app's, if the bank could not be asked).
async function checkPayoutAccount(user, bank) {
    const identity = await payoutIdentityFor(user);
    const problem = identityProblem(identity);
    if (problem) return { ok: false, httpStatus: 400, ...problem };

    if (await accountUsedByAnotherPlayer(bank.accountNumber, user.userId)) {
        return { ok: false, httpStatus: 400, status: 'ACCOUNT_IN_USE', error: 'This bank account is already linked to another player. Please contact support.' };
    }

    const fullName = `${identity.firstName} ${identity.lastName}`;
    const lookup = await lookUpAccount(user, bank.accountNumber, bank.bankCode);
    if (lookup.status === 'not_found') {
        return { ok: false, httpStatus: 400, status: 'ACCOUNT_NOT_FOUND', error: `We couldn't find account ${bank.accountNumber} at ${bank.bankName || 'that bank'}. Please check the account number and the bank.` };
    }
    if (lookup.status !== 'found') {
        return { ok: true, identity, accountName: clean(bank.accountName) || fullName, nameCheck: 'unchecked', lookup };
    }
    const nameCheck = compareNames(identity, lookup.accountName);
    if (nameCheck === 'mismatch') {
        return {
            ok: false, httpStatus: 400, status: 'NAME_MISMATCH',
            error: `The bank says this account belongs to ${lookup.accountName}, which doesn't match your name, ${fullName}. Withdrawals can only go to an account in your own name.`,
            data: { accountName: lookup.accountName }
        };
    }
    return { ok: true, identity, accountName: lookup.accountName, nameCheck, lookup };
}

// What is saved on the player after a successful check, so the next one can
// reuse the bank's answer.
function savedAccountFrom(bank, check) {
    return {
        accountNumber: bank.accountNumber,
        bankCode: bank.bankCode,
        bankName: bank.bankName,
        accountName: check.nameCheck === 'unchecked' ? null : check.accountName,
        nameCheck: check.nameCheck,
        checkedAt: check.nameCheck === 'unchecked' ? null : new Date()
    };
}

module.exports = {
    ID_CHECK_CONFIG_KEY, DEFAULT_ID_CHECK_FROM_NAIRA,
    nameTokens, compareNames, parseDob, ageOn, identityProblem, payoutIdentityFor,
    idCheckFromKobo, totalWithdrawnKobo, idCheckStatus, idCheckRefusal,
    checkPayoutAccount, savedAccountFrom
};
