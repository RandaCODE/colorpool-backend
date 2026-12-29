/**
 * Launch promotions: the first deposit free bet and the weekly leaderboard.
 *
 * Both pay free bets, never cash, by the same rule as the daily and referral
 * free bets: a win pays the winnings and the free stake is not returned
 * (POST /bet, settlement). So a promotion costs the business only what its
 * free bets win, and nothing here can be withdrawn as it stands.
 *
 * FIRST DEPOSIT FREE BET. A player's first deposit, if it is at least the
 * minimum, earns a free bet of a percentage of it, up to a maximum. It replaces
 * the old First Deposit Bonus, which put up to N5,000 into the bonus wallet,
 * where it could become withdrawable cash after wagering.
 *
 * WEEKLY LEADERBOARD. Ranked by rounds played, not by money: each round in
 * which a player staked at least the minimum in cash counts once, however much
 * they staked. Free bets never count. A week runs from Monday 00:00 to the next
 * Monday 00:00, Nigeria time. When it ends the top places win free bets. Ties
 * go to whoever reached the score first. Admin and flagged accounts are not
 * ranked.
 *
 * Settings live in the configs collection and are changed from the admin app
 * (GET and POST /admin/promotions). A setting that is missing or not usable
 * falls back to the default below, so a bad value can never stop a deposit.
 */
const mongoose = require('mongoose');
const { User, Bet, Config, Transaction, LeaderboardAward } = require('../models');
const { createNotification } = require('./notificationHelper');

const DAY_MS = 86400000;
const WEEK_MS = 7 * DAY_MS;
// Nigeria is on West Africa Time, UTC+1 all year (no daylight saving).
const WAT_OFFSET_MS = 3600000;
const TOP_SHOWN = 10;
const MAX_PRIZES = 10;
const MAX_KOBO = 100000000; // N1,000,000: the most any one setting may be

const DEFAULTS = {
    first_deposit_free_bet_enabled: true,
    first_deposit_free_bet_percent: 100,
    first_deposit_free_bet_max: 100000,         // kobo, N1,000
    first_deposit_free_bet_min_deposit: 100000, // kobo, N1,000
    leaderboard_enabled: true,
    leaderboard_min_stake: 10000,                // kobo, N100
    leaderboard_prizes: [200000, 100000, 50000, 30000, 20000] // kobo, 1st to 5th
};

// What initConfig writes when a key is new, with the text shown beside it.
const CONFIG_DEFAULTS = [
    { key: 'first_deposit_free_bet_enabled', value: DEFAULTS.first_deposit_free_bet_enabled, description: 'First deposit free bet on (true) or off (false). Changed from Promotions in the admin app' },
    { key: 'first_deposit_free_bet_percent', value: DEFAULTS.first_deposit_free_bet_percent, description: 'First deposit free bet: percentage of the first deposit given as a free bet (1 to 100)' },
    { key: 'first_deposit_free_bet_max', value: DEFAULTS.first_deposit_free_bet_max, description: 'First deposit free bet: the most it can be, in Kobo (100000 = N1,000)' },
    { key: 'first_deposit_free_bet_min_deposit', value: DEFAULTS.first_deposit_free_bet_min_deposit, description: 'First deposit free bet: the smallest first deposit that earns it, in Kobo (100000 = N1,000)' },
    { key: 'leaderboard_enabled', value: DEFAULTS.leaderboard_enabled, description: 'Weekly leaderboard on (true) or off (false). Off: no ranking is shown and no prizes are given' },
    { key: 'leaderboard_min_stake', value: DEFAULTS.leaderboard_min_stake, description: 'Weekly leaderboard: the smallest cash stake that counts a round, in Kobo (10000 = N100). Free bets never count' },
    { key: 'leaderboard_prizes', value: DEFAULTS.leaderboard_prizes, description: 'Weekly leaderboard: the free bet for each place, 1st first, in Kobo' }
];

// The old cash-like First Deposit Bonus, which nothing reads any more.
const RETIRED_CONFIG_KEYS = ['first_deposit_bonus', 'first_deposit_bonus_enabled', 'first_deposit_bonus_min_deposit', 'first_deposit_bonus_wagering_multiplier', 'first_deposit_bonus_min_rounds'];

const STARTED_AT_KEY = 'leaderboard_started_at';

const isKobo = v => Number.isSafeInteger(v) && v >= 0 && v <= MAX_KOBO;

function readSettings(byKey) {
    const pick = (key, ok) => (byKey.has(key) && ok(byKey.get(key)) ? byKey.get(key) : DEFAULTS[key]);
    const bool = v => v === true || v === false;
    const prizes = pick('leaderboard_prizes', v => Array.isArray(v) && v.length >= 1 && v.length <= MAX_PRIZES && v.every(isKobo));
    return {
        firstDeposit: {
            enabled: pick('first_deposit_free_bet_enabled', bool),
            percent: pick('first_deposit_free_bet_percent', v => Number.isInteger(v) && v >= 1 && v <= 100),
            max: pick('first_deposit_free_bet_max', v => isKobo(v) && v >= 100),
            minDeposit: pick('first_deposit_free_bet_min_deposit', v => isKobo(v) && v >= 100)
        },
        leaderboard: {
            enabled: pick('leaderboard_enabled', bool),
            minStake: pick('leaderboard_min_stake', v => isKobo(v) && v >= 100),
            prizes: prizes.slice()
        }
    };
}

async function settings(session = null) {
    const q = Config.find({ key: { $in: Object.keys(DEFAULTS) } }).lean();
    if (session) q.session(session);
    const rows = await q;
    return readSettings(new Map(rows.map(r => [r.key, r.value])));
}

async function freeBetExpiryDays(session = null) {
    const q = Config.findOne({ key: 'free_bet_expiry_days' }).lean();
    if (session) q.session(session);
    const row = await q;
    const days = row ? Number(row.value) : NaN;
    return Number.isFinite(days) && days > 0 ? days : 7;
}

const naira = kobo => '₦' + (kobo / 100).toLocaleString();
const ordinal = n => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th'));

/**
 * Adds a free bet to a player's balance, inside the caller's transaction, by
 * the same rule as the daily free bet (POST /claim-bonus): an expired free bet
 * is cleared rather than brought back to life by the new date, and one still
 * running keeps the later of its own date and the new one. Records a
 * 'free_bet' transaction marked with the promotion, which is what the admin's
 * cost figures add up.
 */
async function grantFreeBet({ userId, kobo, session, description, promo, expiryDays }) {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + expiryDays * DAY_MS);
    const live = { $and: [
        { $gt: ['$freeBetBalance', 0] },
        { $gt: [{ $ifNull: ['$freeBetExpiresAt', new Date(0)] }, now] }
    ] };
    const user = await User.findOneAndUpdate(
        { userId },
        [{ $set: {
            freeBetBalance: { $add: [{ $cond: [live, '$freeBetBalance', 0] }, kobo] },
            freeBetExpiresAt: { $cond: [live, { $max: ['$freeBetExpiresAt', expiresAt] }, expiresAt] },
            totalFreeBetGranted: { $add: [{ $ifNull: ['$totalFreeBetGranted', 0] }, kobo] }
        } }],
        { session, new: true, updatePipeline: true }
    );
    if (!user) throw new Error('Player not found for free bet');
    await Transaction.create([{
        userId, type: 'free_bet', amount: kobo, isFreeBet: true,
        balanceAfter: user.balance, description, promo
    }], { session });
    return user;
}

// ---------------------------------------------------------------------------
// First deposit free bet
// ---------------------------------------------------------------------------

function firstDepositAmount(s, depositKobo) {
    if (!s.enabled || !(depositKobo >= s.minDeposit)) return 0;
    return Math.min(Math.floor(depositKobo * s.percent / 100), s.max);
}

/**
 * Called by creditSuccessfulDeposit, inside its transaction, for a player
 * whose totalDeposited is still 0. Two first deposits at once both write the
 * same player document, so MongoDB lets only one of those transactions go
 * through as it read; the other is retried and then sees the first deposit.
 * The message is added to `notify`, which the caller sends after the commit.
 * Returns the free bet in kobo (0 when none).
 */
async function firstDepositFreeBet({ userId, depositKobo, session, notify }) {
    const s = (await settings(session)).firstDeposit;
    const kobo = firstDepositAmount(s, depositKobo);
    if (!(kobo > 0)) return 0;
    const expiryDays = await freeBetExpiryDays(session);
    await grantFreeBet({ userId, kobo, session, description: 'First deposit free bet', promo: 'first_deposit', expiryDays });
    notify.push({
        uid: userId,
        title: 'First Deposit Free Bet 🎁',
        body: `Thanks for your first deposit! You have a ${naira(kobo)} free bet to use on any colour within ${expiryDays} day${expiryDays === 1 ? '' : 's'}. If it wins, you keep the winnings; the free stake is not returned.`,
        type: 'bonus',
        priority: 'high',
        route: '/wallet',
        category: 'promo',
        icon: 'redeem',
        idempotencyKey: `first_deposit_free_bet_${userId}`
    });
    return kobo;
}

// What the deposit screen and the bonus centre show a player.
async function firstDepositOffer(userId) {
    const [s, user, expiryDays] = await Promise.all([
        settings(),
        User.findOne({ userId }).select('totalDeposited').lean(),
        freeBetExpiryDays()
    ]);
    const f = s.firstDeposit;
    return {
        available: f.enabled && !!user && !(user.totalDeposited > 0),
        percent: f.percent,
        max: f.max / 100,
        minDeposit: f.minDeposit / 100,
        expiryDays
    };
}

// ---------------------------------------------------------------------------
// Weekly leaderboard
// ---------------------------------------------------------------------------

// Monday 00:00 Nigeria time of the week holding `ms`, as a Date.
function weekStartFor(ms) {
    const wat = new Date(ms + WAT_OFFSET_MS);
    const sinceMonday = (wat.getUTCDay() + 6) % 7;
    const midnightWat = Date.UTC(wat.getUTCFullYear(), wat.getUTCMonth(), wat.getUTCDate()) - sinceMonday * DAY_MS;
    return new Date(midnightWat - WAT_OFFSET_MS);
}

// The Monday's date in Nigeria, e.g. '2026-12-28': the week's name.
const weekIdFor = start => new Date(start.getTime() + WAT_OFFSET_MS).toISOString().slice(0, 10);

// When the leaderboard was first switched on. Rounds before it never count,
// so the first week is not decided by play from before anyone was told.
let startedAtCache = null;
async function startedAt() {
    if (startedAtCache) return startedAtCache;
    const row = await Config.findOne({ key: STARTED_AT_KEY }).lean();
    const t = row ? new Date(row.value) : null;
    if (t && Number.isFinite(t.getTime())) startedAtCache = t;
    return startedAtCache || new Date();
}

// Bets placed from `from` up to `to`, ranked. Each entry is
// { userId, username, entries, reachedAt }. Cached for a few seconds, since
// every player opening the screen would otherwise run the same count.
const standingsCache = new Map();
const STANDINGS_TTL_MS = 15000;

async function standings(from, to, minStake) {
    const key = from.getTime() + ':' + to.getTime() + ':' + minStake;
    const hit = standingsCache.get(key);
    if (hit && Date.now() - hit.at < STANDINGS_TTL_MS) return hit.rows;
    const raw = await Bet.aggregate([
        { $match: { time: { $gte: from, $lt: to }, isFreeBet: { $ne: true }, amount: { $gte: minStake } } },
        // One entry per player per round, however many bets they placed in it.
        { $group: { _id: { u: '$userId', r: '$roundId' }, at: { $min: '$time' }, username: { $last: '$username' } } },
        { $group: { _id: '$_id.u', entries: { $sum: 1 }, reachedAt: { $max: '$at' }, username: { $last: '$username' } } },
        { $sort: { entries: -1, reachedAt: 1, _id: 1 } }
    ]).allowDiskUse(true);
    const ids = raw.map(r => r._id);
    const excluded = new Set(ids.length
        ? (await User.find({ userId: { $in: ids }, $or: [{ isAdmin: true }, { isFlagged: true }] }).select('userId').lean()).map(u => u.userId)
        : []);
    const rows = raw.filter(r => !excluded.has(r._id)).map(r => ({
        userId: r._id, username: r.username || 'Player', entries: r.entries, reachedAt: r.reachedAt
    }));
    standingsCache.set(key, { at: Date.now(), rows });
    if (standingsCache.size > 20) standingsCache.delete(standingsCache.keys().next().value);
    return rows;
}

async function weekWindow(start) {
    const end = new Date(start.getTime() + WEEK_MS);
    const since = await startedAt();
    return { start, end, from: since > start ? since : start };
}

const publicRow = prizes => (r, i) => ({
    rank: i + 1,
    name: r.username,
    entries: r.entries,
    prize: (prizes[i] || 0) / 100
});

// GET /leaderboard: this week so far, the player's own place, last week's winners.
async function leaderboardFor(userId, nowMs = Date.now()) {
    const s = (await settings()).leaderboard;
    if (!s.enabled) return { enabled: false };
    const start = weekStartFor(nowMs);
    const w = await weekWindow(start);
    const rows = await standings(w.from, w.end, s.minStake);
    const at = rows.findIndex(r => r.userId === userId);
    const lastStart = new Date(start.getTime() - WEEK_MS);
    const last = await LeaderboardAward.findOne({ weekId: weekIdFor(lastStart), status: 'paid' }).lean();
    return {
        enabled: true,
        weekId: weekIdFor(start),
        startsAt: w.from,
        endsAt: w.end,
        minStake: s.minStake / 100,
        prizes: s.prizes.map(k => k / 100),
        top: rows.slice(0, TOP_SHOWN).map(publicRow(s.prizes)),
        me: at >= 0
            ? { rank: at + 1, entries: rows[at].entries, prize: (s.prizes[at] || 0) / 100 }
            : { rank: null, entries: 0, prize: 0 },
        players: rows.length,
        lastWeek: last ? {
            weekId: last.weekId,
            winners: last.winners.map(x => ({ rank: x.rank, name: x.username, entries: x.entries, prize: x.prize / 100 }))
        } : null
    };
}

/**
 * Gives out the prizes for the week starting `start`, once it is over. Exactly
 * once, from any number of servers: the award record and the free bets are
 * written in one transaction, and the record's week is unique, so a second
 * attempt fails before anything is granted. A week that ended while the
 * leaderboard was off is recorded as skipped, so switching it back on later
 * never pays for it.
 */
async function awardWeek(start, nowMs = Date.now()) {
    const weekId = weekIdFor(start);
    const w = await weekWindow(start);
    if (nowMs < w.end.getTime()) return { weekId, done: false, reason: 'not over' };
    if (w.end <= await startedAt()) return { weekId, done: false, reason: 'before the leaderboard started' };
    if (await LeaderboardAward.exists({ weekId })) return { weekId, done: false, reason: 'already awarded' };

    const s = (await settings()).leaderboard;
    standingsCache.clear();
    const rows = s.enabled ? await standings(w.from, w.end, s.minStake) : [];
    const winners = rows.slice(0, s.prizes.length)
        .map((r, i) => ({ rank: i + 1, userId: r.userId, username: r.username, entries: r.entries, prize: s.prizes[i] }))
        .filter(x => x.entries > 0 && x.prize > 0);
    const expiryDays = await freeBetExpiryDays();
    const notify = [];

    const session = await mongoose.startSession();
    try {
        await session.withTransaction(async () => {
            notify.length = 0;
            await LeaderboardAward.create([{
                weekId, startsAt: w.from, endsAt: w.end,
                status: s.enabled ? 'paid' : 'skipped',
                reason: s.enabled ? undefined : 'The leaderboard was off when the week ended',
                minStake: s.minStake,
                winners: s.enabled ? winners : [],
                totalPrize: s.enabled ? winners.reduce((t, x) => t + x.prize, 0) : 0
            }], { session });
            if (!s.enabled) return;
            for (const x of winners) {
                await grantFreeBet({
                    userId: x.userId, kobo: x.prize, session, expiryDays, promo: 'leaderboard',
                    description: `Leaderboard prize: ${ordinal(x.rank)} place, week of ${weekId}`
                });
                notify.push({
                    uid: x.userId,
                    title: 'Leaderboard Prize 🏆',
                    body: `You finished ${ordinal(x.rank)} on last week's leaderboard with ${x.entries} round${x.entries === 1 ? '' : 's'} played. You have a ${naira(x.prize)} free bet to use within ${expiryDays} day${expiryDays === 1 ? '' : 's'}. If it wins, you keep the winnings; the free stake is not returned.`,
                    type: 'bonus',
                    priority: 'high',
                    route: '/wallet',
                    category: 'promo',
                    icon: 'emoji_events',
                    idempotencyKey: `leaderboard_prize_${weekId}_${x.userId}`
                });
            }
        });
    } catch (e) {
        if (e && e.code === 11000) return { weekId, done: false, reason: 'already awarded' };
        throw e;
    } finally {
        await session.endSession();
    }
    if (io) for (const n of notify) createNotification(io, n);
    if (adminIo) adminIo.emit('stats_update');
    console.log(`🏆 Leaderboard week ${weekId}: ${s.enabled ? winners.length + ' prize(s), ' + naira(winners.reduce((t, x) => t + x.prize, 0)) : 'skipped (off)'}`);
    return { weekId, done: true, status: s.enabled ? 'paid' : 'skipped', winners: winners.length };
}

// The two weeks before this one, oldest first, in case the server was down
// when one of them ended.
async function awardDue(nowMs = Date.now()) {
    const thisWeek = weekStartFor(nowMs).getTime();
    const results = [];
    for (const back of [2, 1]) {
        try { results.push(await awardWeek(new Date(thisWeek - back * WEEK_MS), nowMs)); }
        catch (e) { console.error('❌ Leaderboard award failed:', e.message); results.push({ error: e.message }); }
    }
    return results;
}

let io = null;
let adminIo = null;
let timer = null;

// The sockets for prize messages; called when the server is set up.
function init({ io: playerIo, adminIo: admins } = {}) {
    io = playerIo || null;
    adminIo = admins || null;
}

// Records when the leaderboard first ran; called at startup once the database
// is connected, before startAwarder.
async function ensureStartedAt() {
    await Config.updateOne(
        { key: STARTED_AT_KEY },
        { $setOnInsert: { key: STARTED_AT_KEY, value: new Date().toISOString(), description: 'When the weekly leaderboard first ran. Rounds before it never count' } },
        { upsert: true }
    );
    startedAtCache = null;
}

function startAwarder({ everyMs } = {}) {
    if (timer) return;
    const every = everyMs && everyMs > 0 ? everyMs : 10 * 60 * 1000;
    setTimeout(() => awardDue().catch(() => {}), 20000).unref();
    timer = setInterval(() => awardDue().catch(() => {}), every);
    timer.unref();
}

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

async function promoTotals(promo, since) {
    const match = { type: 'free_bet', promo };
    if (since) match.createdAt = { $gte: since };
    const [r] = await Transaction.aggregate([
        { $match: match },
        { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$amount' } } }
    ]);
    return { count: r ? r.count : 0, total: r ? r.total / 100 : 0 };
}

// GET /admin/promotions
async function adminOverview(nowMs = Date.now()) {
    const s = await settings();
    const start = weekStartFor(nowMs);
    const w = await weekWindow(start);
    const rows = await standings(w.from, w.end, s.leaderboard.minStake);
    const awards = await LeaderboardAward.find().sort({ endsAt: -1 }).limit(8).lean();
    const [fdAll, fdWeek, lbAll] = await Promise.all([
        promoTotals('first_deposit'), promoTotals('first_deposit', w.from), promoTotals('leaderboard')
    ]);
    return {
        settings: {
            firstDeposit: { ...s.firstDeposit, max: s.firstDeposit.max / 100, minDeposit: s.firstDeposit.minDeposit / 100 },
            leaderboard: { enabled: s.leaderboard.enabled, minStake: s.leaderboard.minStake / 100, prizes: s.leaderboard.prizes.map(k => k / 100) }
        },
        firstDeposit: { allTime: fdAll, thisWeek: fdWeek },
        leaderboard: {
            weekId: weekIdFor(start),
            startsAt: w.from,
            endsAt: w.end,
            players: rows.length,
            prizesThisWeek: s.leaderboard.enabled ? s.leaderboard.prizes.slice(0, rows.length).reduce((t, k) => t + k, 0) / 100 : 0,
            top: rows.slice(0, TOP_SHOWN).map((r, i) => ({ ...publicRow(s.leaderboard.prizes)(r, i), userId: r.userId })),
            givenAllTime: lbAll,
            awards: awards.map(a => ({
                weekId: a.weekId, status: a.status, reason: a.reason || null, totalPrize: a.totalPrize / 100,
                winners: a.winners.map(x => ({ rank: x.rank, name: x.username, userId: x.userId, entries: x.entries, prize: x.prize / 100 }))
            }))
        }
    };
}

// POST /admin/promotions: amounts arrive in naira (validated by the route).
async function updateSettings(body, by) {
    const toKobo = n => Math.round(Number(n) * 100);
    const set = [];
    if (body.firstDeposit) {
        const f = body.firstDeposit;
        if (f.enabled !== undefined) set.push(['first_deposit_free_bet_enabled', f.enabled]);
        if (f.percent !== undefined) set.push(['first_deposit_free_bet_percent', f.percent]);
        if (f.max !== undefined) set.push(['first_deposit_free_bet_max', toKobo(f.max)]);
        if (f.minDeposit !== undefined) set.push(['first_deposit_free_bet_min_deposit', toKobo(f.minDeposit)]);
    }
    if (body.leaderboard) {
        const l = body.leaderboard;
        if (l.enabled !== undefined) set.push(['leaderboard_enabled', l.enabled]);
        if (l.minStake !== undefined) set.push(['leaderboard_min_stake', toKobo(l.minStake)]);
        if (l.prizes !== undefined) set.push(['leaderboard_prizes', l.prizes.map(toKobo)]);
    }
    // Checked as a whole by the same rule the game reads them with, so what is
    // saved is exactly what will be used.
    const current = await Config.find({ key: { $in: Object.keys(DEFAULTS) } }).lean();
    const merged = new Map(current.map(r => [r.key, r.value]));
    for (const [k, v] of set) merged.set(k, v);
    const checked = readSettings(merged);
    const flat = {
        first_deposit_free_bet_enabled: checked.firstDeposit.enabled,
        first_deposit_free_bet_percent: checked.firstDeposit.percent,
        first_deposit_free_bet_max: checked.firstDeposit.max,
        first_deposit_free_bet_min_deposit: checked.firstDeposit.minDeposit,
        leaderboard_enabled: checked.leaderboard.enabled,
        leaderboard_min_stake: checked.leaderboard.minStake,
        leaderboard_prizes: checked.leaderboard.prizes
    };
    for (const [k, v] of set) {
        if (JSON.stringify(flat[k]) !== JSON.stringify(v)) throw new Error(`That value for ${k} cannot be used`);
    }
    for (const [k, v] of set) {
        await Config.updateOne({ key: k }, { $set: { value: v, updatedAt: new Date() } }, { upsert: true });
    }
    standingsCache.clear();
    if (set.length) console.log(`[PROMOTIONS] ${by || 'admin'} changed: ${set.map(([k, v]) => k + '=' + JSON.stringify(v)).join(', ')}`);
    return adminOverview();
}

module.exports = {
    init, ensureStartedAt, startAwarder, awardDue, awardWeek,
    settings, firstDepositFreeBet, firstDepositOffer, firstDepositAmount,
    leaderboardFor, adminOverview, updateSettings,
    weekStartFor, weekIdFor, standings,
    CONFIG_DEFAULTS, RETIRED_CONFIG_KEYS, DEFAULTS, STARTED_AT_KEY,
    _resetCaches: () => { standingsCache.clear(); startedAtCache = null; }
};
