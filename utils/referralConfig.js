const { Config } = require('../models');

/**
 * The referral programme's settings, read the same way everywhere they apply:
 * settlement, deposit crediting, sign-up and the referral screen. The defaults
 * are the values initConfig seeds, so a missing key changes nothing. Amounts are
 * in kobo.
 */
const DEFAULT_KOBO = {
    referral_reward_amount: 100000,   // the free bet each side receives
    min_referral_deposit: 500000,     // deposits in total, however many it takes
    min_gameplay_requirement: 500000  // bets after the deposit requirement; free bets excluded
};
const DEFAULT_EXPIRY_DAYS = 7;

async function readValue(key, session) {
    const query = Config.findOne({ key }).lean();
    if (session) query.session(session);
    const doc = await query;
    return doc ? doc.value : undefined;
}

// Off only for a value that plainly says off. Settings are edited by hand in the
// database, where "false" may well be typed as text; anything unreadable leaves
// the programme on, as it has always been.
function isOff(value) {
    if (value === false || value === 0) return true;
    if (typeof value === 'string') return ['false', 'off', 'no', '0'].includes(value.trim().toLowerCase());
    return false;
}

/** Is the referral programme switched on (the referral_enabled setting)? */
async function referralsEnabled(session = null) {
    return !isOff(await readValue('referral_enabled', session));
}

async function koboSetting(key, session) {
    const n = Number(await readValue(key, session));
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_KOBO[key];
}

/**
 * The free bet each side receives, as utils/referralProcessor.js grants it. The
 * same reading as the invitation's, so a player is granted what they were told.
 */
async function referralRewardKobo(session = null) {
    return koboSetting('referral_reward_amount', session);
}

/**
 * The gameplay requirement alone. Settlement reads it for every referred cash
 * bet, inside its transaction, and needs nothing else from the rules.
 */
async function gameplayRequirement(session = null) {
    return koboSetting('min_gameplay_requirement', session);
}

// The same rule utils/referralProcessor.js applies when it stamps a grant's expiry.
async function expiryDays(session) {
    const n = Number(await readValue('free_bet_expiry_days', session));
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_EXPIRY_DAYS;
}

/**
 * Every rule a player is told about. The reads run one after another on
 * purpose: a session inside a transaction cannot run operations in parallel.
 */
async function referralRules(session = null) {
    return {
        enabled: await referralsEnabled(session),
        rewardKobo: await koboSetting('referral_reward_amount', session),
        depositKobo: await koboSetting('min_referral_deposit', session),
        gameplayKobo: await koboSetting('min_gameplay_requirement', session),
        expiryDays: await expiryDays(session)
    };
}

const naira = kobo => '\u20a6' + (kobo / 100).toLocaleString('en-NG');

/**
 * The invitation a player shares. Built here rather than in the app so that it
 * states the rules actually in force and can be corrected without an app
 * release. The app's own text said only "once you have played N5,000 worth of
 * rounds": it never mentioned the deposit, so a friend who played without
 * depositing never qualified and nothing told them why.
 */
function buildShareMessage(rules, link, code) {
    const steps = [];
    if (rules.depositKobo > 0) steps.push(`deposited ${naira(rules.depositKobo)} in total`);
    if (rules.gameplayKobo > 0) {
        steps.push(`${steps.length ? 'then ' : ''}placed ${naira(rules.gameplayKobo)} in bets (free bets don't count)`);
    }
    const days = `${rules.expiryDays} day${rules.expiryDays === 1 ? '' : 's'}`;
    const reward = `each get a ${naira(rules.rewardKobo)} free bet to use within ${days}.`;
    const when = steps.length ? `When you've ${steps.join(' and ')}, we ${reward}` : `We ${reward}`;
    return 'Play ColorPool with me. Pick green, purple or blue and win up to 5x.\n\n' +
        `Sign up with my link. ${when} If it wins, you keep the winnings; the free stake isn't paid back.\n\n` +
        `${link}\n\n` +
        `Or enter my code at sign-up: ${code}`;
}

module.exports = { referralsEnabled, referralRules, referralRewardKobo, gameplayRequirement, buildShareMessage, isOff };
