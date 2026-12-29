/**
 * REFERRAL GATES: sign-up, deposits, the off switch and the referral screen
 *
 * Starts a throwaway copy of the server on port 3109 against colorpool_test,
 * with the test-token bypass (NODE_ENV=test and ALLOW_TEST_HOOKS=true, which the
 * server refuses to start with in production) and the notification stand-in the
 * other free bet tests use (tests/notifications-stub.preload.cjs). It drives the
 * server the way the app and Paystack do: sign-up through GET /game-state?ref=,
 * deposits through creditSuccessfulDeposit (POST /test/credit-deposit, the code
 * a verified Paystack payment runs), bets through POST /bet and the server's own
 * game loop.
 *
 *     node tests/referral-gates.test.js
 *
 * [0] Start-up removes the settings nothing reads, keeps the values of the rest
 *     and gives them their new descriptions.
 * [1] Sign-up: five racing first calls attach the referral once and count it
 *     once; a call that loses that race records the inviter the winner chose;
 *     an unknown code attaches nothing.
 * [2] Deposits count in total toward the deposit requirement, and the invited
 *     player's screen shows them; a replayed payment changes nothing.
 * [3] The invitation states the rules in force, the deposit included.
 * [4] The off switch (referral_enabled): codes are refused and not applied,
 *     there is nothing to share, deposits and bets still count and nothing is
 *     granted; the first cash bet once it is back on completes the referral.
 * [5] With no gameplay requirement the deposit itself completes the referral,
 *     and the messages go out only once it is committed; not while switched off.
 *     A reward setting typed as text that is not an amount: the invitation and
 *     the grant both fall back to the default, so they still agree.
 * [6] migrate-stuck-referral-deposits.cjs moves a stuck referral on, leaves one
 *     short of the requirement, grants nothing and is safe to run twice.
 * [7] Bonus history names the referral free bets for what they are.
 *
 * The settings it changes (referral_enabled, min_gameplay_requirement,
 * referral_reward_amount) are put back as they were, whatever happens. Every
 * document created for the test players is tagged and deleted at the end; the
 * database is not dropped. Rounds the game loop creates are left behind.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
const mongoose = require('mongoose');

const BACKEND = path.join(__dirname, '..');
const PORT = 3109;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_referral-gates.server.log');
const MAX_ATTEMPTS = 4;
const MIN_MS_LEFT = 15000;
const POLL_MS = 500;
const RETIRED_KEYS = ['min_deposit_for_referral', 'referral_qualification_enabled', 'referral_reward_wagering_multiplier'];

const stamp = Date.now();
const tag = 'RG' + stamp;
const tagRe = new RegExp('^' + tag);
const uidW = tag + 'W';         // polls the game state
const uidRef = tag + 'REF';     // signs up first; theirs is the code being shared
const uidN1 = tag + 'N1';       // signs up with it, five calls at once
const uidN2 = tag + 'N2';       // signs up with it after another call attached them to REFX
const uidRefX = tag + 'REFX';
const uidN3 = tag + 'N3';       // signs up with it while the programme is off
const uidN4 = tag + 'N4';       // signs up with a code nobody has
const uidRefK = tag + 'REFK';   // invited K and DK
const uidK = tag + 'K';         // has deposited; reaches the gameplay requirement while the programme is off
const uidDK = tag + 'DK';       // deposits while the programme is off
const uidRefZ = tag + 'REFZ';   // invited Z and Y
const uidZ = tag + 'Z';         // deposits when there is no gameplay requirement
const uidY = tag + 'Y';         // the same, while the programme is off
const uidRefS = tag + 'REFS';   // invited S and S2
const uidS = tag + 'S';         // stuck: deposited enough in total, still REGISTERED
const uidS2 = tag + 'S2';       // not stuck: has not deposited enough
const unknownCode = 'XX' + stamp;

let server = null;
let logFd = null;
let targetConfirmed = false;
let failures = 0;
let User, Transaction, ReferralHistory, ReferralTransaction, Bonus, Config, Bet, Round;
// Each setting the test changed, as it was before (null: it did not exist).
const changedSettings = new Map();
const sleep = ms => new Promise(r => setTimeout(r, ms));

function check(label, cond, detail) {
    if (cond) console.log('  PASS  ' + label);
    else { failures++; console.log('  FAIL  ' + label + (detail !== undefined ? '   got: ' + detail : '')); }
}

async function call(method, uid, urlPath, body) {
    const res = await fetch(BASE + urlPath, {
        method,
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer SYNTH_TOKEN_' + uid },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    let json = null;
    try { json = await res.json(); } catch (e) { /* not JSON */ }
    return { status: res.status, body: json || {} };
}

// The sign-up form's code check is public: no token.
async function publicGet(urlPath) {
    const res = await fetch(BASE + urlPath);
    let json = null;
    try { json = await res.json(); } catch (e) { /* not JSON */ }
    return { status: res.status, body: json || {} };
}

async function waitForServer() {
    for (let i = 0; i < 90; i++) {
        try {
            const r = await call('GET', uidW, '/game-state');
            if (r.status === 200 && r.body.success) return;
        } catch (e) { /* not listening yet */ }
        await sleep(1000);
    }
    throw new Error('server did not become ready within 90s; see ' + LOG);
}

async function waitForFreshBettingWindow(minMsLeft) {
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
        const d = (await call('GET', uidW, '/game-state')).body.data;
        if (d && d.status === 'betting' && typeof d.lockAtMs === 'number' && d.lockAtMs - Date.now() >= minMsLeft) return d;
        await sleep(POLL_MS);
    }
    throw new Error('no betting window with ' + minMsLeft + 'ms left appeared within 2 minutes');
}

async function waitForSettled(uids) {
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
        if ((await Bet.countDocuments({ userId: { $in: uids }, settled: false })) === 0) return;
        await sleep(POLL_MS);
    }
    throw new Error('bets placed by ' + uids.join(', ') + ' were still unsettled after 2 minutes');
}

// The round record is written in the same transaction that settles its bets.
async function waitForRoundSettled(roundId) {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
        const round = await Round.findOne({ roundId }).lean();
        if (round && (await Bet.countDocuments({ roundId, settled: false })) === 0) return round;
        await sleep(POLL_MS);
    }
    throw new Error('round ' + roundId + ' was not settled within 90s');
}

// Messages are sent after the commit and without waiting, so allow a moment.
async function waitFor(fn, ms = 8000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        const v = await fn();
        if (v) return v;
        await sleep(200);
    }
    return null;
}
const note = (uid, idempotencyKey) => mongoose.connection.db.collection('test_notifications').findOne({ uid, idempotencyKey });
// The messages among [uid, idempotencyKey] pairs that were sent.
const sentOf = async pairs => (await Promise.all(pairs.map(([uid, key]) => note(uid, key)))).filter(Boolean);

// Answers that mean the request was turned away before anything moved.
function retryReason(r) {
    if (r.body && r.body.error === 'Locked') return 'a placement reached the lock';
    if (r.status === 503) return 'the server was not ready';
    if (r.status === 429) return 'the rate limit stepped in';
    return null;
}

// Plays one round. place(c) takes its readings and places bets through c.free
// and c.cash; once the server has settled the round, verify(state, round)
// makes its checks. A round where a placement did not land is played again.
async function runRound(title, uids, place, verify) {
    console.log('\n  ' + title);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        await waitForSettled(uids);
        const win = await waitForFreshBettingWindow(MIN_MS_LEFT);
        const responses = [];
        let retry = null;
        const placeBet = async (uid, payload) => {
            const r = await call('POST', uid, '/bet', payload);
            responses.push(r);
            retry = retry || retryReason(r);
            return r;
        };
        const c = {
            free: (uid, amount, color) => placeBet(uid, { color, amount, useFreeBet: true }),
            cash: (uid, amount, color) => placeBet(uid, { color, amount })
        };
        const started = Date.now();
        const state = await place(c);
        if (!retry && (await Bet.countDocuments({ userId: { $in: uids }, time: { $gte: new Date(started) }, roundId: { $ne: win.roundId } })) > 0) {
            retry = 'a bet landed in a later round';
        }
        if (retry) { console.log('        attempt ' + attempt + ' set aside: ' + retry); continue; }

        const round = await waitForRoundSettled(win.roundId);
        console.log('        (round ' + win.roundId + ', winner ' + round.winningColor + (attempt > 1 ? ', attempt ' + attempt : '') + ')');
        const refused = responses.filter(r => !(r.status === 200 && r.body.success));
        check('every bet accepted (' + responses.length + ')', refused.length === 0, JSON.stringify(refused.map(r => r.body)));
        await verify(state, round);
        return;
    }
    failures++;
    console.log('  FAIL  no attempt fitted inside a betting window; the machine is too slow right now to judge this round');
}

// Changes a setting for the length of the test. The first change records the
// setting as it was, and restoreSetting puts it back.
async function setSetting(key, value) {
    if (!changedSettings.has(key)) changedSettings.set(key, await Config.findOne({ key }).lean());
    await Config.updateOne({ key }, { $set: { value } }, { upsert: true });
}
async function restoreSetting(key) {
    if (!changedSettings.has(key)) return;
    const was = changedSettings.get(key);
    if (was) await Config.updateOne({ key }, { $set: { value: was.value } });
    else await Config.deleteOne({ key });
    changedSettings.delete(key);
}
async function restoreSettings() {
    for (const key of [...changedSettings.keys()]) await restoreSetting(key);
}

// Runs the migration as an operator would, from the Backend directory, against
// the database this test has already confirmed is colorpool_test.
function migrate(...args) {
    const r = spawnSync(process.execPath, ['migrate-stuck-referral-deposits.cjs', ...args], {
        cwd: BACKEND, env: process.env, encoding: 'utf8', timeout: 60000
    });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

async function main() {
    await mongoose.connect(process.env.MONGO_URI);
    const db = mongoose.connection.db;
    const host = mongoose.connection.host;
    if (db.databaseName !== 'colorpool_test' || !['127.0.0.1', 'localhost'].includes(host)) {
        throw new Error('Refusing to run: this test writes data and must target colorpool_test on localhost, not ' + db.databaseName + ' on ' + host);
    }
    targetConfirmed = true;
    console.log('  Target: ' + db.databaseName + ' on ' + host);
    ({ User, Transaction, ReferralHistory, ReferralTransaction, Bonus, Config, Bet, Round } = require('../models'));

    // Leave the retired settings where an older server left them, and age one
    // description, so [0] shows start-up itself doing the work.
    for (const key of RETIRED_KEYS) {
        await Config.updateOne({ key }, { $setOnInsert: { value: 'left by an older server' } }, { upsert: true });
    }
    const depositSettingBefore = await Config.findOne({ key: 'min_referral_deposit' }).lean();
    if (depositSettingBefore) await Config.updateOne({ key: 'min_referral_deposit' }, { $set: { description: 'an old description' } });

    console.log('  Starting a test server on port ' + PORT + ' ...');
    logFd = fs.openSync(LOG, 'w');
    server = spawn(process.execPath, ['-r', path.join(__dirname, 'notifications-stub.preload.cjs'), 'index.js'], {
        cwd: BACKEND,
        env: { ...process.env, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', PORT: String(PORT) },
        stdio: ['ignore', logFd, logFd]
    });
    await waitForServer();
    console.log('  Server ready.');

    console.log('\n  [0] Start-up');
    const leftOver = await Config.find({ key: { $in: RETIRED_KEYS } }).lean();
    check('the settings nothing reads are removed', leftOver.length === 0, leftOver.map(d => d.key).join(', '));
    const depositSetting = await Config.findOne({ key: 'min_referral_deposit' }).lean();
    check('min_referral_deposit says deposits count in total', depositSetting && /in total/.test(depositSetting.description || ''), depositSetting && depositSetting.description);
    if (depositSettingBefore) {
        check('and keeps its value', depositSetting && JSON.stringify(depositSetting.value) === JSON.stringify(depositSettingBefore.value), depositSetting && JSON.stringify(depositSetting.value));
    }
    const switchSetting = await Config.findOne({ key: 'referral_enabled' }).lean();
    check('referral_enabled is there, described', switchSetting && typeof switchSetting.description === 'string' && switchSetting.description.length > 20, JSON.stringify(switchSetting));

    // Read after start-up, which fills in any missing setting with its default,
    // by the rule the server reads them with (utils/referralConfig.js).
    const setting = async (key, fallback, ok) => {
        const d = await Config.findOne({ key }).lean();
        const n = d ? Number(d.value) : NaN;
        return Number.isFinite(n) && ok(n) ? n : fallback;
    };
    const reward = await setting('referral_reward_amount', 100000, n => n >= 0);
    const depositKobo = await setting('min_referral_deposit', 500000, n => n >= 0);
    const gameplayKobo = await setting('min_gameplay_requirement', 500000, n => n >= 0);
    const expiryDays = await setting('free_bet_expiry_days', 7, n => n > 0);
    console.log('  Rules: ' + depositKobo + ' kobo deposited in total, then ' + gameplayKobo + ' kobo in bets; ' + reward + ' kobo a side, for ' + expiryDays + ' days');
    if (!(depositKobo >= 20000) || !(gameplayKobo >= 20000) || !(reward > 0)) {
        throw new Error('the referral settings in colorpool_test are too small for this test');
    }
    // The programme has to be on to begin with. Put back as it was at the end.
    await setSetting('referral_enabled', true);
    // The first deposit free bet (tests/promotions.test.js) would add to the
    // free bets counted here, so it is off for this test and put back after.
    await setSetting('first_deposit_free_bet_enabled', false);

    // REF signs up through the app's first call, as a real player does, so the
    // code being shared is one the server minted.
    const refSignup = await call('GET', uidRef, '/game-state');
    if (refSignup.status !== 200) throw new Error('REF could not sign up: HTTP ' + refSignup.status);
    const code = ((await User.findOne({ userId: uidRef }).lean()) || {}).referralCode;
    if (!code) throw new Error('REF signed up without a referral code');

    const email = uid => uid.toLowerCase() + '@test.local';
    await User.create([
        { userId: uidRefX, email: email(uidRefX), totalReferrals: 1, pendingReferrals: 1 },
        { userId: uidRefK, email: email(uidRefK), totalReferrals: 2, pendingReferrals: 2 },
        { userId: uidK, email: email(uidK), balance: 500000, totalDeposited: depositKobo, referredBy: uidRefK },
        { userId: uidDK, email: email(uidDK), referredBy: uidRefK },
        { userId: uidRefZ, email: email(uidRefZ), totalReferrals: 2, pendingReferrals: 2 },
        { userId: uidZ, email: email(uidZ), referredBy: uidRefZ },
        { userId: uidY, email: email(uidY), referredBy: uidRefZ },
        { userId: uidRefS, email: email(uidRefS), totalReferrals: 2, pendingReferrals: 2 },
        { userId: uidS, email: email(uidS), totalDeposited: depositKobo + 100000, referredBy: uidRefS },
        { userId: uidS2, email: email(uidS2), totalDeposited: depositKobo - 10000, referredBy: uidRefS }
    ]);
    await ReferralHistory.create([
        // N2 has no account yet, but a racing call has already attached them, to REFX.
        { referrerId: uidRefX, referredUserId: uidN2, referredUsername: 'rg-n2', status: 'REGISTERED' },
        // K has deposited and is N100 short of the gameplay requirement.
        { referrerId: uidRefK, referredUserId: uidK, referredUsername: 'rg-k', status: 'FIRST_DEPOSIT_COMPLETED', wagerVolume: gameplayKobo - 10000 },
        { referrerId: uidRefK, referredUserId: uidDK, referredUsername: 'rg-dk', status: 'REGISTERED' },
        { referrerId: uidRefZ, referredUserId: uidZ, referredUsername: 'rg-z', status: 'REGISTERED' },
        { referrerId: uidRefZ, referredUserId: uidY, referredUsername: 'rg-y', status: 'REGISTERED' },
        { referrerId: uidRefS, referredUserId: uidS, referredUsername: 'rg-s', status: 'REGISTERED' },
        { referrerId: uidRefS, referredUserId: uidS2, referredUsername: 'rg-s2', status: 'REGISTERED' }
    ]);
    // A reward row from before the free bet, for [7].
    await ReferralTransaction.create({ userId: uidRefS, referredUserId: uidS, referredUsername: 'rg-s', amount: 50000 });

    const userDoc = uid => User.findOne({ userId: uid }).lean();
    const referralOf = uid => ReferralHistory.findOne({ referredUserId: uid }).lean();
    const deposit = (userId, amount, reference) => call('POST', uidW, '/test/credit-deposit', { userId, amount, reference });
    const naira = kobo => '\u20a6' + (kobo / 100).toLocaleString('en-NG');
    const withCode = '/game-state?ref=' + encodeURIComponent(code);

    // ------------------------------------------------------------------ [1]
    console.log('\n  [1] Sign-up with a referral code');
    const indexes = await ReferralHistory.collection.indexes();
    check('the database allows one referral per player',
        indexes.some(i => i.unique && JSON.stringify(i.key) === JSON.stringify({ referredUserId: 1 })), JSON.stringify(indexes.map(i => i.key)));

    const refBefore = await userDoc(uidRef);
    const race = await Promise.all(Array.from({ length: 5 }, () => call('GET', uidN1, withCode)));
    check('five first calls at once all answer', race.every(r => r.status === 200 && r.body.success), JSON.stringify(race.map(r => r.status)));
    const n1Referrals = await ReferralHistory.find({ referredUserId: uidN1 }).lean();
    check('one referral attached, to REF', n1Referrals.length === 1 && n1Referrals[0].referrerId === uidRef && n1Referrals[0].status === 'REGISTERED',
        JSON.stringify(n1Referrals.map(r => [r.referrerId, r.status])));
    const refAfterRace = await userDoc(uidRef);
    check('REF counted once', refAfterRace.totalReferrals === (refBefore.totalReferrals || 0) + 1 && refAfterRace.pendingReferrals === (refBefore.pendingReferrals || 0) + 1,
        refAfterRace.totalReferrals + ' total / ' + refAfterRace.pendingReferrals + ' pending');
    const n1 = await userDoc(uidN1);
    check('N1 records who invited them', n1 && n1.referredBy === uidRef, n1 && n1.referredBy);
    check('REF is told', Boolean(await waitFor(() => note(uidRef, 'ref_join_' + uidN1))), 'no message');

    const refXBefore = await userDoc(uidRefX);
    const lost = await call('GET', uidN2, withCode);
    check('a call that lost the race still answers', lost.status === 200 && lost.body.success, lost.status);
    const n2Referrals = await ReferralHistory.find({ referredUserId: uidN2 }).lean();
    check('it attaches no second referral', n2Referrals.length === 1 && n2Referrals[0].referrerId === uidRefX, JSON.stringify(n2Referrals.map(r => r.referrerId)));
    const n2 = await userDoc(uidN2);
    check('N2 records the inviter the winning call chose', n2 && n2.referredBy === uidRefX, n2 && n2.referredBy);
    const refAfterLost = await userDoc(uidRef);
    const refXAfter = await userDoc(uidRefX);
    check('nobody is counted again',
        refAfterLost.totalReferrals === refAfterRace.totalReferrals && refAfterLost.pendingReferrals === refAfterRace.pendingReferrals
        && refXAfter.totalReferrals === refXBefore.totalReferrals && refXAfter.pendingReferrals === refXBefore.pendingReferrals,
        JSON.stringify({ ref: [refAfterLost.totalReferrals, refAfterLost.pendingReferrals], refX: [refXAfter.totalReferrals, refXAfter.pendingReferrals] }));
    await sleep(1000);
    check('or told again', (await sentOf([[uidRef, 'ref_join_' + uidN2], [uidRefX, 'ref_join_' + uidN2]])).length === 0, 'found one');

    const n4Signup = await call('GET', uidN4, '/game-state?ref=' + unknownCode);
    const n4 = await userDoc(uidN4);
    check('an unknown code: the player signs up, with no referral',
        n4Signup.status === 200 && n4 && !n4.referredBy && (await ReferralHistory.countDocuments({ referredUserId: uidN4 })) === 0,
        n4Signup.status + ' ' + (n4 && n4.referredBy));

    // ------------------------------------------------------------------ [2]
    console.log('\n  [2] Deposits count in total');
    const d1 = Math.round(depositKobo * 0.4 / 100) * 100;
    const d2 = depositKobo - d1;
    const firstDepositBonuses = () => Bonus.countDocuments({ userId: uidN1, bonusType: 'FIRST_DEPOSIT_BONUS' });
    const n1Before = await userDoc(uidN1);
    const dep1 = await deposit(uidN1, d1, tag + '-N1-1');
    const n1After1 = await userDoc(uidN1);
    check('first deposit, ' + naira(d1) + ', credited',
        dep1.status === 200 && dep1.body.success && n1After1.totalDeposited === (n1Before.totalDeposited || 0) + d1 && dep1.body.data.balance === n1After1.balance,
        dep1.status + ' ' + JSON.stringify(dep1.body));
    const n1Short = await referralOf(uidN1);
    check('short of ' + naira(depositKobo) + ': still REGISTERED', n1Short.status === 'REGISTERED', n1Short.status);
    check('deposit message sent', Boolean(await waitFor(() => note(uidN1, 'dep_success_' + tag + '-N1-1'))), 'none');
    const bonusesAfter1 = await firstDepositBonuses();
    let mine = ((await call('GET', uidN1, '/referral/stats')).body.data || {}).myProgress || {};
    check('N1\'s screen shows ' + naira(d1) + ' of ' + naira(depositKobo),
        mine.wasReferred === true && mine.status === 'REGISTERED' && mine.deposited === d1 / 100 && mine.requiredDeposit === depositKobo / 100, JSON.stringify(mine));

    const dep2 = await deposit(uidN1, d2, tag + '-N1-2');
    const n1After2 = await userDoc(uidN1);
    check('second deposit, ' + naira(d2) + ', credited', dep2.status === 200 && dep2.body.success && n1After2.totalDeposited === n1After1.totalDeposited + d2,
        dep2.status + ' ' + JSON.stringify(dep2.body));
    const n1Met = await referralOf(uidN1);
    check('together they meet the requirement: FIRST_DEPOSIT_COMPLETED', n1Met.status === 'FIRST_DEPOSIT_COMPLETED' && !n1Met.qualified, n1Met.status);
    const replay = await deposit(uidN1, d2, tag + '-N1-2');
    const n1After3 = await userDoc(uidN1);
    check('the same payment again changes nothing',
        replay.status === 200 && n1After3.balance === n1After2.balance && n1After3.totalDeposited === n1After2.totalDeposited
        && (await Transaction.countDocuments({ reference: tag + '-N1-2' })) === 1,
        replay.status + ' ' + n1After3.balance + ' ' + n1After3.totalDeposited);
    const bonusesAfter2 = await firstDepositBonuses();
    console.log('        (first-deposit bonus records for N1: ' + bonusesAfter2 + ')');
    check('the first-deposit bonus is not given again', bonusesAfter2 === bonusesAfter1 && bonusesAfter2 <= 1, bonusesAfter1 + ' then ' + bonusesAfter2);
    mine = ((await call('GET', uidN1, '/referral/stats')).body.data || {}).myProgress || {};
    check('and N1\'s screen shows the requirement met', mine.status === 'FIRST_DEPOSIT_COMPLETED' && mine.deposited === depositKobo / 100, JSON.stringify(mine));

    // ------------------------------------------------------------------ [3]
    console.log('\n  [3] The invitation');
    const st = await call('GET', uidRef, '/referral/stats');
    const s = st.body.data || {};
    check('REF\'s referral screen answers, programme on', st.status === 200 && s.referralsEnabled === true, st.status + ' ' + s.referralsEnabled);
    check('it reports the rules in force',
        s.requiredDeposit === depositKobo / 100 && s.requiredGameplay === gameplayKobo / 100 && s.rewardPerSide === reward / 100 && s.freeBetExpiryDays === expiryDays,
        JSON.stringify({ requiredDeposit: s.requiredDeposit, requiredGameplay: s.requiredGameplay, rewardPerSide: s.rewardPerSide, freeBetExpiryDays: s.freeBetExpiryDays }));
    check('the link carries REF\'s code', typeof s.referralLink === 'string' && s.referralLink.endsWith('?ref=' + encodeURIComponent(code)), s.referralLink);
    const message = s.shareMessage || '';
    const mustSay = [
        'deposited ' + naira(depositKobo) + ' in total',
        'placed ' + naira(gameplayKobo) + " in bets (free bets don't count)",
        'a ' + naira(reward) + ' free bet',
        'within ' + expiryDays + ' day',
        "the free stake isn't paid back",
        String(s.referralLink),
        'Or enter my code at sign-up: ' + code
    ];
    const unsaid = mustSay.filter(x => !message.includes(x));
    check('the invitation states every rule, the deposit included', message.length > 0 && unsaid.length === 0, 'missing ' + JSON.stringify(unsaid));
    if (depositKobo === 500000 && gameplayKobo === 500000 && reward === 100000 && expiryDays === 7) {
        const expected = 'Play ColorPool with me. Pick green, purple or blue and win up to 5x.\n\n'
            + "Sign up with my link. When you've deposited \u20a65,000 in total and then placed \u20a65,000 in bets (free bets don't count), "
            + "we each get a \u20a61,000 free bet to use within 7 days. If it wins, you keep the winnings; the free stake isn't paid back.\n\n"
            + s.referralLink + '\n\nOr enter my code at sign-up: ' + code;
        check('word for word, at the default settings', message === expected, JSON.stringify(message));
    }

    // ------------------------------------------------------------------ [4]
    console.log('\n  [4] The off switch (referral_enabled)');
    await setSetting('referral_enabled', false);
    let codeCheck = await publicGet('/referral/check/' + encodeURIComponent(code));
    check('sign-up check: a real code is not offered, and the app is told why',
        codeCheck.status === 200 && codeCheck.body.data && codeCheck.body.data.valid === false && codeCheck.body.data.referralsEnabled === false, JSON.stringify(codeCheck.body));
    const refused = await call('POST', uidN3, '/referral/validate', { code });
    check('signed-in validation refuses it plainly', refused.status === 409 && /not being accepted/.test(refused.body.error || ''), refused.status + ' ' + refused.body.error);
    const refBeforeOff = await userDoc(uidRef);
    const n3Signup = await call('GET', uidN3, withCode);
    check('a player signing up with the code still gets in', n3Signup.status === 200 && n3Signup.body.success, n3Signup.status);
    const n3 = await userDoc(uidN3);
    check('with no referral attached', n3 && !n3.referredBy && (await ReferralHistory.countDocuments({ referredUserId: uidN3 })) === 0, n3 && n3.referredBy);
    const refAfterOff = await userDoc(uidRef);
    check('nothing counted for REF', refAfterOff.totalReferrals === refBeforeOff.totalReferrals && refAfterOff.pendingReferrals === refBeforeOff.pendingReferrals,
        refAfterOff.totalReferrals + ' / ' + refAfterOff.pendingReferrals);
    await sleep(1000);
    check('and REF is not told', !(await note(uidRef, 'ref_join_' + uidN3)), 'told');
    const offStats = (await call('GET', uidRef, '/referral/stats')).body.data || {};
    check('REF\'s screen: programme off, nothing to share', offStats.referralsEnabled === false && offStats.shareMessage === '' && Boolean(offStats.referralLink),
        JSON.stringify({ referralsEnabled: offStats.referralsEnabled, shareMessage: offStats.shareMessage, referralLink: offStats.referralLink }));

    const dkDeposit = await deposit(uidDK, depositKobo, tag + '-DK-1');
    const dkReferral = await referralOf(uidDK);
    check('deposits still count: DK reaches FIRST_DEPOSIT_COMPLETED', dkDeposit.status === 200 && dkReferral.status === 'FIRST_DEPOSIT_COMPLETED',
        dkDeposit.status + ' ' + dkReferral.status);

    await runRound('K reaches the gameplay requirement with N100 cash, programme off', [uidK], async c => {
        const before = { k: await userDoc(uidK), refK: await userDoc(uidRefK) };
        await c.cash(uidK, 100, 'green');
        return before;
    }, async before => {
        const ref = await referralOf(uidK);
        check('the bet still counts: requirement reached', ref.wagerVolume === gameplayKobo, ref.wagerVolume + ' of ' + gameplayKobo);
        check('but K does not qualify', ref.status === 'FIRST_DEPOSIT_COMPLETED' && !ref.qualified && !ref.rewardPaid, ref.status);
        const k = await userDoc(uidK);
        const refK = await userDoc(uidRefK);
        check('no free bets granted', (k.freeBetBalance || 0) === (before.k.freeBetBalance || 0) && (refK.freeBetBalance || 0) === (before.refK.freeBetBalance || 0),
            (k.freeBetBalance || 0) + ' / ' + (refK.freeBetBalance || 0));
        check('REFK\'s counts unchanged', refK.qualifiedReferrals === before.refK.qualifiedReferrals && refK.pendingReferrals === before.refK.pendingReferrals,
            refK.qualifiedReferrals + ' / ' + refK.pendingReferrals);
        await sleep(1500);
        const sent = await sentOf([[uidRefK, 'ref_pay_' + uidK], [uidK, 'ref_welcome_' + uidK], [uidRefK, 'ref_qualified_' + uidK]]);
        check('nobody is told of a reward', sent.length === 0, sent.map(n => n.title).join(', '));
    });

    await setSetting('referral_enabled', true);
    codeCheck = await publicGet('/referral/check/' + encodeURIComponent(code));
    check('back on: the code is offered again', codeCheck.body.data && codeCheck.body.data.valid === true && codeCheck.body.data.referralsEnabled === true, JSON.stringify(codeCheck.body));
    const unknownCheck = await publicGet('/referral/check/' + unknownCode);
    check('an unknown code is not', unknownCheck.body.data && unknownCheck.body.data.valid === false && unknownCheck.body.data.referralsEnabled === true, JSON.stringify(unknownCheck.body));
    const accepted = await call('POST', uidN3, '/referral/validate', { code });
    check('and validation accepts it', accepted.status === 200 && accepted.body.success === true, accepted.status + ' ' + accepted.body.error);

    await runRound('K\'s first cash bet once it is back on', [uidK], async c => {
        const before = { k: await userDoc(uidK), refK: await userDoc(uidRefK) };
        await c.cash(uidK, 100, 'green');
        return before;
    }, async before => {
        const ref = await referralOf(uidK);
        check('completes the referral: REWARD_PAID', ref.status === 'REWARD_PAID' && ref.rewardPaid === true && ref.rewardAmount === reward, ref.status + ' ' + ref.rewardAmount);
        const k = await userDoc(uidK);
        const refK = await userDoc(uidRefK);
        check('both free bets granted', k.freeBetBalance === (before.k.freeBetBalance || 0) + reward && refK.freeBetBalance === (before.refK.freeBetBalance || 0) + reward,
            k.freeBetBalance + ' / ' + refK.freeBetBalance);
        check('REFK counted as qualified', refK.qualifiedReferrals === (before.refK.qualifiedReferrals || 0) + 1 && refK.pendingReferrals === before.refK.pendingReferrals - 1,
            refK.qualifiedReferrals + ' / ' + refK.pendingReferrals);
        const received = await waitFor(() => note(uidRefK, 'ref_pay_' + uidK));
        const unlocked = await waitFor(() => note(uidK, 'ref_welcome_' + uidK));
        check('both are told', Boolean(received && unlocked), JSON.stringify([received && received.title, unlocked && unlocked.title]));
        check('no "reward pending" message', !(await note(uidRefK, 'ref_qualified_' + uidK)), 'found one');
    });

    // ------------------------------------------------------------------ [5]
    console.log('\n  [5] No gameplay requirement: the deposit completes the referral');
    await setSetting('min_gameplay_requirement', 0);
    // The reward typed by hand as text that is not an amount. The invitation and
    // the grant must still agree: both fall back to the default.
    const DEFAULT_REWARD = 100000;
    await setSetting('referral_reward_amount', 'N1,000');
    const zStats = (await call('GET', uidRefZ, '/referral/stats')).body.data || {};
    check('an unreadable reward setting: the screen promises the default, ' + naira(DEFAULT_REWARD),
        zStats.rewardPerSide === DEFAULT_REWARD / 100 && (zStats.shareMessage || '').includes('a ' + naira(DEFAULT_REWARD) + ' free bet'),
        JSON.stringify({ rewardPerSide: zStats.rewardPerSide, shareMessage: zStats.shareMessage }));
    const refZBefore = await userDoc(uidRefZ);
    const zDeposit = await deposit(uidZ, depositKobo, tag + '-Z-1');
    check('Z\'s deposit credited', zDeposit.status === 200 && zDeposit.body.success, zDeposit.status + ' ' + JSON.stringify(zDeposit.body));
    const zReferral = await referralOf(uidZ);
    check('and it completes the referral: REWARD_PAID, for the amount promised',
        zReferral.status === 'REWARD_PAID' && zReferral.rewardPaid === true && zReferral.rewardAmount === DEFAULT_REWARD,
        zReferral.status + ' ' + zReferral.rewardAmount);
    await restoreSetting('referral_reward_amount');
    const z = await userDoc(uidZ);
    const refZ = await userDoc(uidRefZ);
    check('both free bets granted', z.freeBetBalance === DEFAULT_REWARD && refZ.freeBetBalance === (refZBefore.freeBetBalance || 0) + DEFAULT_REWARD,
        z.freeBetBalance + ' / ' + refZ.freeBetBalance);
    check('REFZ counted as qualified', refZ.qualifiedReferrals === (refZBefore.qualifiedReferrals || 0) + 1 && refZ.pendingReferrals === refZBefore.pendingReferrals - 1,
        refZ.qualifiedReferrals + ' / ' + refZ.pendingReferrals);
    const zMessages = [
        await waitFor(() => note(uidZ, 'dep_success_' + tag + '-Z-1')),
        await waitFor(() => note(uidRefZ, 'ref_pay_' + uidZ)),
        await waitFor(() => note(uidZ, 'ref_welcome_' + uidZ))
    ];
    check('deposit, free bet received and free bet unlocked messages all sent', zMessages.every(Boolean), JSON.stringify(zMessages.map(n => n && n.title)));
    // The referral is completed before the deposit record is written, in the same
    // transaction. A message sent from inside it would predate that record.
    const zTx = await Transaction.findOne({ reference: tag + '-Z-1' }).lean();
    const zTxAt = zTx && new Date(zTx.createdAt || zTx.time).getTime();
    check('none of them before the deposit was recorded', zTxAt && zMessages.every(n => n && new Date(n.createdAt).getTime() >= zTxAt),
        JSON.stringify({ deposit: zTx && (zTx.createdAt || zTx.time), sent: zMessages.map(n => n && n.createdAt) }));

    await setSetting('referral_enabled', false);
    const refZBeforeY = await userDoc(uidRefZ);
    const yDeposit = await deposit(uidY, depositKobo, tag + '-Y-1');
    const yReferral = await referralOf(uidY);
    check('programme off: Y\'s deposit meets the requirement and stops there',
        yDeposit.status === 200 && yReferral.status === 'FIRST_DEPOSIT_COMPLETED' && !yReferral.qualified && !yReferral.rewardPaid, yDeposit.status + ' ' + yReferral.status);
    const y = await userDoc(uidY);
    const refZAfterY = await userDoc(uidRefZ);
    check('no free bets', !(y.freeBetBalance > 0) && refZAfterY.freeBetBalance === refZBeforeY.freeBetBalance && refZAfterY.qualifiedReferrals === refZBeforeY.qualifiedReferrals,
        (y.freeBetBalance || 0) + ' / ' + refZAfterY.freeBetBalance);
    const yDepositMessage = await waitFor(() => note(uidY, 'dep_success_' + tag + '-Y-1'));
    await sleep(1000);
    const ySent = await sentOf([[uidRefZ, 'ref_pay_' + uidY], [uidY, 'ref_welcome_' + uidY], [uidRefZ, 'ref_qualified_' + uidY]]);
    check('only the deposit message', Boolean(yDepositMessage) && ySent.length === 0, JSON.stringify({ deposit: Boolean(yDepositMessage), others: ySent.map(n => n.title) }));
    await restoreSetting('min_gameplay_requirement');
    await restoreSetting('referral_enabled');

    // ------------------------------------------------------------------ [6]
    console.log('\n  [6] migrate-stuck-referral-deposits.cjs');
    const refSBefore = await userDoc(uidRefS);
    const dry = migrate('--user=' + uidS);
    check('dry run: names S, on colorpool_test, and writes nothing',
        dry.code === 0 && dry.out.includes('Database : colorpool_test') && dry.out.includes(uidS + '  deposited') && /would move/.test(dry.out)
        && (await referralOf(uidS)).status === 'REGISTERED', dry.out);
    const applied = migrate('--apply', '--user=' + uidS);
    check('--apply moves S to FIRST_DEPOSIT_COMPLETED',
        applied.code === 0 && /moved to FIRST_DEPOSIT_COMPLETED/.test(applied.out) && (await referralOf(uidS)).status === 'FIRST_DEPOSIT_COMPLETED', applied.out);
    const short = migrate('--apply', '--user=' + uidS2);
    check('S2, ' + naira(10000) + ' short, stays REGISTERED',
        short.code === 0 && /Stuck \(deposited enough\)\s+: 0/.test(short.out) && (await referralOf(uidS2)).status === 'REGISTERED', short.out);
    const again = migrate('--apply', '--user=' + uidS);
    check('a second run finds nothing to do', again.code === 0 && /REGISTERED referrals checked\s+: 0/.test(again.out), again.out);
    const sAfter = await userDoc(uidS);
    const refSAfter = await userDoc(uidRefS);
    check('it grants nothing', !(sAfter.freeBetBalance > 0) && !(refSAfter.freeBetBalance > 0)
        && refSAfter.qualifiedReferrals === refSBefore.qualifiedReferrals && refSAfter.pendingReferrals === refSBefore.pendingReferrals,
        JSON.stringify({ s: sAfter.freeBetBalance, refS: refSAfter.freeBetBalance, counts: [refSAfter.qualifiedReferrals, refSAfter.pendingReferrals] }));

    // ------------------------------------------------------------------ [7]
    console.log('\n  [7] Bonus history');
    const kHistory = (await call('GET', uidK, '/bonuses/history')).body.data || [];
    const kRow = kHistory.find(h => h.bonusType === 'REFERRAL_REWARD');
    check('K\'s row: Invite Free Bet', kRow && kRow.title === 'Invite Free Bet' && kRow.description === 'Free bet for joining with a referral code' && kRow.amount === reward / 100,
        JSON.stringify(kRow));
    const refKHistory = (await call('GET', uidRefK, '/bonuses/history')).body.data || [];
    const refKRow = refKHistory.find(h => h.bonusType === 'REFERRAL_REWARD');
    check('REFK\'s row: Referral Free Bet, naming who they invited',
        refKRow && refKRow.title === 'Referral Free Bet' && refKRow.description === 'Free bet for inviting rg-k' && refKRow.amount === reward / 100, JSON.stringify(refKRow));
    const refSHistory = (await call('GET', uidRefS, '/bonuses/history')).body.data || [];
    const oldRow = refSHistory.find(h => h.bonusType === 'REFERRAL_REWARD');
    check('a reward from before the free bet keeps its old wording',
        oldRow && oldRow.title === 'Referral Reward' && oldRow.description === 'Referral reward for rg-s', JSON.stringify(oldRow));
}

async function stopServer() {
    if (!server || server.exitCode !== null) return;
    const exited = new Promise(r => server.once('exit', r));
    server.kill();
    await Promise.race([exited, sleep(8000)]);
}

// Every document owned by or about a test player, in any collection. The tag
// carries this run's millisecond timestamp, so nothing outside the run matches.
async function cleanup() {
    const db = mongoose.connection.db;
    const names = (await db.listCollections().toArray()).map(c => c.name).filter(n => !n.startsWith('system.'));
    for (const name of names) {
        await db.collection(name).deleteMany({ $or: [{ userId: tagRe }, { uid: tagRe }, { referrerId: tagRe }, { referredUserId: tagRe }] });
    }
}

main()
    .catch(e => { failures++; console.log('  ERROR  ' + e.message); })
    .finally(async () => {
        await stopServer();
        if (logFd !== null) { try { fs.closeSync(logFd); } catch (e) { /* already closed */ } }
        if (targetConfirmed) {
            try { await restoreSettings(); console.log('\n  Settings the test changed are back as they were'); }
            catch (e) { failures++; console.log('\n  COULD NOT PUT THE SETTINGS BACK: ' + e.message + ' (check referral_enabled, min_gameplay_requirement and referral_reward_amount in colorpool_test)'); }
            try { await cleanup(); console.log('  Stopped the test server and deleted every ' + tag + ' document'); }
            catch (e) { console.log('  Cleanup failed: ' + e.message); }
        }
        await mongoose.disconnect();
        if (failures === 0) { try { fs.unlinkSync(LOG); } catch (e) { /* nothing to remove */ } }
        else console.log('  Server log kept at ' + LOG);
        console.log(failures === 0 ? '\n  ALL PASSED\n' : '\n  ' + failures + ' FAILED\n');
        process.exit(failures === 0 ? 0 : 1);
    });
