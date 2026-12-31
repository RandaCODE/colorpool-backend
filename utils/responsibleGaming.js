// Responsible gambling: deposit limits, breaks and self-exclusion, the session
// reminder and the 18+ confirmation. The player sets them in the app
// (Responsible gaming, in the Me section); they are enforced here, on the
// server, so every app build obeys them, old ones included.
//
//  - Deposit limits, per rolling 24 hours, 7 days and 30 days. Lowering a limit,
//    or setting one where there was none, applies at once. Raising or removing
//    one applies 24 hours later, so a limit cannot be undone on impulse.
//  - A break (1, 7 or 30 days) or self-exclusion (6 months, 1 year or for good)
//    stops deposits, bets and the daily free bet until it ends. It cannot be
//    shortened or lifted early, from the app or the admin app. Withdrawals
//    still work, so a player can always take their money out.
//  - The session reminder is kept here so it follows the player to another
//    phone; the app shows it.
//
// Stored on the player as user.rg (models.js). Money is in kobo here; the
// routes in index.js speak naira.
const { Transaction, User } = require('../models');

const HOUR = 3600000;
const DAY = 24 * HOUR;
const PERIODS = { daily: DAY, weekly: 7 * DAY, monthly: 30 * DAY };
const PERIOD_NAMES = Object.keys(PERIODS);
const PERIOD_WORDS = { daily: '24 hours', weekly: '7 days', monthly: '30 days' };
const RAISE_DELAY_MS = DAY;
const BREAK_DAYS = [1, 7, 30];
const EXCLUSION_DAYS = [180, 365];
const REMINDER_MINUTES = [0, 15, 30, 60, 120];
// Naira bounds for a limit, checked by the route's Joi schema too.
const MIN_LIMIT_NAIRA = 100;
const MAX_LIMIT_NAIRA = 100000000;

const isLimit = v => Number.isSafeInteger(v) && v > 0;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const naira = kobo => '₦' + (kobo / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });

const dateFormat = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false
});
const when = d => dateFormat.format(d) + ' (Lagos time)';

// The limits in force now: a raise or removal whose 24 hours are up counts.
function effectiveLimits(rg, now = new Date()) {
    const base = (rg && rg.limits) || {};
    const pending = (rg && rg.pending) || {};
    const out = {};
    for (const p of PERIOD_NAMES) {
        let v = isLimit(base[p]) ? base[p] : null;
        const next = pending[p];
        if (next && next.effectiveAt && new Date(next.effectiveAt) <= now) v = isLimit(next.value) ? next.value : null;
        out[p] = v;
    }
    return out;
}

// Raises and removals still waiting for their 24 hours.
function pendingChanges(rg, now = new Date()) {
    const pending = (rg && rg.pending) || {};
    return PERIOD_NAMES
        .filter(p => pending[p] && pending[p].effectiveAt && new Date(pending[p].effectiveAt) > now)
        .map(p => ({ period: p, value: isLimit(pending[p].value) ? pending[p].value : null, effectiveAt: new Date(pending[p].effectiveAt) }));
}

// The change a request makes. requested holds kobo per period (null removes the
// limit); a period left out is unchanged, and so is one asked for at the value
// it is already heading to. Asking for the limit in force cancels a waiting
// raise. Returns the limits and waiting raises to store, and what changed.
function planLimitChange(rg, requested, now = new Date()) {
    const current = effectiveLimits(rg, now);
    const pending = {};
    for (const c of pendingChanges(rg, now)) pending[c.period] = { value: c.value, effectiveAt: c.effectiveAt };
    const limits = { ...current };
    const changes = [];
    for (const p of PERIOD_NAMES) {
        if (!has(requested, p)) continue;
        const want = isLimit(requested[p]) ? requested[p] : null;
        const have = current[p];
        if (pending[p] && pending[p].value === want) continue; // already on its way
        if (want === have) {
            if (pending[p]) { delete pending[p]; changes.push({ period: p, from: have, to: want, when: 'cancelled' }); }
            continue;
        }
        const tighter = want !== null && (have === null || want < have);
        if (tighter) {
            limits[p] = want;
            delete pending[p];
            changes.push({ period: p, from: have, to: want, when: 'now' });
        } else {
            const effectiveAt = new Date(now.getTime() + RAISE_DELAY_MS);
            pending[p] = { value: want, effectiveAt };
            changes.push({ period: p, from: have, to: want, when: 'later', effectiveAt });
        }
    }
    return { limits, pending, changes };
}

// A break or self-exclusion in force, or null.
function exclusionState(rg, now = new Date()) {
    if (!rg) return null;
    const startedAt = rg.exclusionStartedAt ? new Date(rg.exclusionStartedAt) : null;
    if (rg.excludedPermanently === true) return { kind: 'self_exclusion', until: null, permanent: true, startedAt };
    if (rg.excludedUntil && new Date(rg.excludedUntil) > now) {
        return { kind: rg.exclusionKind === 'self_exclusion' ? 'self_exclusion' : 'break', until: new Date(rg.excludedUntil), permanent: false, startedAt };
    }
    return null;
}

function exclusionMessage(state) {
    if (!state) return null;
    if (state.permanent) return 'You have excluded yourself from playing ColorPool. You can still withdraw your balance.';
    const what = state.kind === 'self_exclusion' ? 'You have excluded yourself from playing' : "You're taking a break from playing";
    return `${what} until ${when(state.until)}. You can still withdraw your balance.`;
}

// What to store for a new break or self-exclusion: { set } or { error }. One
// already running is never shortened, and a self-exclusion stays one even if a
// shorter break is asked for on top of it.
function planExclusion(rg, { kind, days, permanent }, now = new Date()) {
    if (kind !== 'break' && kind !== 'self_exclusion') return { error: 'Choose a break or self-exclusion.' };
    if (permanent === true && kind !== 'self_exclusion') return { error: 'Only self-exclusion can be permanent.' };
    if (permanent !== true) {
        const allowed = kind === 'break' ? BREAK_DAYS : EXCLUSION_DAYS;
        if (!allowed.includes(days)) return { error: 'Choose one of the lengths offered.' };
    }
    const current = exclusionState(rg, now);
    if (current && current.permanent) return { error: 'You have already excluded yourself permanently.' };
    let until = permanent === true ? null : new Date(now.getTime() + days * DAY);
    if (current && until && current.until > until) until = current.until;
    const exclusionKind = kind === 'self_exclusion' || (current && current.kind === 'self_exclusion') ? 'self_exclusion' : 'break';
    return {
        set: {
            'rg.excludedUntil': until,
            'rg.excludedPermanently': permanent === true,
            'rg.exclusionKind': exclusionKind,
            'rg.exclusionStartedAt': current && current.startedAt ? current.startedAt : now
        }
    };
}

// Whether a deposit of amountKobo fits every limit, given what the player has
// deposited in each period: null if it does, else the first limit it breaks.
function depositRefusal(limits, used, amountKobo) {
    for (const p of PERIOD_NAMES) {
        const limit = limits[p];
        if (limit === null || limit === undefined) continue;
        const spent = used[p] || 0;
        if (spent + amountKobo > limit) {
            const remaining = Math.max(0, limit - spent);
            const message = remaining >= 100 * 100
                ? `This deposit would go over your deposit limit of ${naira(limit)} for ${PERIOD_WORDS[p]}. You can deposit up to ${naira(remaining)} now.`
                : `You have reached your deposit limit of ${naira(limit)} for ${PERIOD_WORDS[p]}. You can change your limits in Responsible gaming.`;
            return { period: p, limit, used: spent, remaining, message };
        }
    }
    return null;
}

// One sentence for each change, for the app to show after saving.
function describeChanges(changes) {
    const name = { daily: 'daily', weekly: 'weekly', monthly: 'monthly' };
    return changes.map(c => {
        const to = c.to === null ? 'no limit' : naira(c.to);
        if (c.when === 'now') return `Your ${name[c.period]} limit is now ${to}.`;
        if (c.when === 'cancelled') return `Your ${name[c.period]} limit stays at ${c.to === null ? 'no limit' : naira(c.to)}.`;
        return `Your ${name[c.period]} limit changes to ${to} on ${when(c.effectiveAt)}.`;
    });
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

// What the player has deposited in each period, in kobo: one read, on the
// {userId, createdAt} index.
async function depositsUsed(userId, now = new Date()) {
    const t = now.getTime();
    const since = p => new Date(t - PERIODS[p]);
    const rows = await Transaction.aggregate([
        { $match: { userId, type: 'deposit', status: 'success', createdAt: { $gte: since('monthly') } } },
        { $group: {
            _id: null,
            daily: { $sum: { $cond: [{ $gte: ['$createdAt', since('daily')] }, '$amount', 0] } },
            weekly: { $sum: { $cond: [{ $gte: ['$createdAt', since('weekly')] }, '$amount', 0] } },
            monthly: { $sum: '$amount' }
        } }
    ]);
    const r = rows[0] || {};
    return { daily: r.daily || 0, weekly: r.weekly || 0, monthly: r.monthly || 0 };
}

// Added to the update that takes a stake or grants the daily free bet, so it
// matches only a player who is not on a break: no extra read on the way.
// Wrapped in $and, because those filters may have an $or of their own.
function playAllowedFilter(now = new Date()) {
    return { $and: [
        { 'rg.excludedPermanently': { $ne: true } },
        { $or: [{ 'rg.excludedUntil': null }, { 'rg.excludedUntil': { $lte: now } }] }
    ] };
}

// Why the player may not play now, as a sentence, or null. Read after such an
// update matched nothing, to tell a break apart from, say, too little money.
async function playBlockMessage(userId, now = new Date(), session = null) {
    const q = User.findOne({ userId }).select('rg');
    if (session) q.session(session);
    const u = await q.lean();
    return exclusionMessage(exclusionState(u && u.rg, now));
}

// Before a payment is started with Paystack: null if it may go ahead, else the
// reason, with the HTTP status to answer with.
async function depositCheck(userId, amountKobo, now = new Date()) {
    const u = await User.findOne({ userId }).select('rg').lean();
    const rg = u && u.rg;
    const ex = exclusionState(rg, now);
    if (ex) return { status: 403, reason: 'exclusion', error: exclusionMessage(ex) };
    const limits = effectiveLimits(rg, now);
    if (PERIOD_NAMES.every(p => limits[p] === null)) return null;
    const refusal = depositRefusal(limits, await depositsUsed(userId, now), amountKobo);
    if (!refusal) return null;
    return { status: 400, reason: 'deposit_limit', error: refusal.message, period: refusal.period, remaining: refusal.remaining / 100 };
}

const toNaira = k => (k === null || k === undefined ? null : k / 100);
const perPeriod = (o, f) => Object.fromEntries(PERIOD_NAMES.map(p => [p, f(o[p])]));

// The player's settings as the app shows them, in naira.
async function publicState(userId, now = new Date()) {
    const u = await User.findOne({ userId }).select('rg').lean();
    const rg = (u && u.rg) || {};
    const ex = exclusionState(rg, now);
    return {
        limits: perPeriod(effectiveLimits(rg, now), toNaira),
        pending: pendingChanges(rg, now).map(c => ({ period: c.period, value: toNaira(c.value), effectiveAt: c.effectiveAt })),
        used: perPeriod(await depositsUsed(userId, now), toNaira),
        exclusion: ex ? { kind: ex.kind, until: ex.until, permanent: ex.permanent, message: exclusionMessage(ex) } : null,
        reminderMinutes: REMINDER_MINUTES.includes(rg.reminderMinutes) ? rg.reminderMinutes : 0,
        adultConfirmed: !!rg.adultConfirmedAt,
        options: { breakDays: BREAK_DAYS, exclusionDays: EXCLUSION_DAYS, reminderMinutes: REMINDER_MINUTES, minLimit: MIN_LIMIT_NAIRA, maxLimit: MAX_LIMIT_NAIRA }
    };
}

// requestedNaira: { daily, weekly, monthly }, each optional, null to remove.
async function setLimits(userId, requestedNaira, now = new Date()) {
    const u = await User.findOne({ userId }).select('rg').lean();
    if (!u) return { status: 404, error: 'Player not found' };
    const requested = {};
    for (const p of PERIOD_NAMES) {
        if (has(requestedNaira, p)) requested[p] = requestedNaira[p] === null ? null : Math.round(requestedNaira[p] * 100);
    }
    const plan = planLimitChange(u.rg, requested, now);
    await User.updateOne({ userId }, { $set: { 'rg.limits': plan.limits, 'rg.pending': plan.pending, 'rg.limitsUpdatedAt': now } });
    return { changes: plan.changes, messages: describeChanges(plan.changes) };
}

// Starts (or lengthens) a break or self-exclusion. The update only goes ahead
// if the stored end has not changed since it was read, so two requests at once
// can never leave the shorter one in place.
async function startExclusion(userId, body, now = new Date()) {
    for (let attempt = 0; attempt < 3; attempt++) {
        const u = await User.findOne({ userId }).select('rg').lean();
        if (!u) return { status: 404, error: 'Player not found' };
        const rg = u.rg || {};
        const plan = planExclusion(rg, body, now);
        if (plan.error) return { status: 400, error: plan.error };
        const r = await User.updateOne(
            { userId, 'rg.excludedPermanently': { $ne: true }, 'rg.excludedUntil': rg.excludedUntil || null },
            { $set: plan.set }
        );
        if (r.modifiedCount === 1 || r.matchedCount === 1) {
            const state = exclusionState({
                excludedUntil: plan.set['rg.excludedUntil'],
                excludedPermanently: plan.set['rg.excludedPermanently'],
                exclusionKind: plan.set['rg.exclusionKind'],
                exclusionStartedAt: plan.set['rg.exclusionStartedAt']
            }, now);
            return { message: exclusionMessage(state) };
        }
    }
    return { status: 409, error: 'Something changed while saving. Please try again.' };
}

async function setReminder(userId, minutes) {
    if (!REMINDER_MINUTES.includes(minutes)) return { status: 400, error: 'Choose one of the times offered.' };
    await User.updateOne({ userId }, { $set: { 'rg.reminderMinutes': minutes } });
    return {};
}

// The player said they are 18 or older. Kept from the first time.
async function confirmAdult(userId, now = new Date()) {
    await User.updateOne({ userId, 'rg.adultConfirmedAt': null }, { $set: { 'rg.adultConfirmedAt': now } });
    return {};
}

module.exports = {
    PERIODS, BREAK_DAYS, EXCLUSION_DAYS, REMINDER_MINUTES, MIN_LIMIT_NAIRA, MAX_LIMIT_NAIRA, RAISE_DELAY_MS,
    effectiveLimits, pendingChanges, planLimitChange, exclusionState, exclusionMessage, planExclusion,
    depositRefusal, describeChanges,
    depositsUsed, playAllowedFilter, playBlockMessage, depositCheck,
    publicState, setLimits, startExclusion, setReminder, confirmAdult
};
