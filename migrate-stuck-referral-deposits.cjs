/**
 * MIGRATION: referrals stuck behind the old first-deposit rule
 *
 * The referral deposit requirement used to be checked on a player's first
 * deposit only, and that one deposit had to reach the minimum by itself. A
 * referred player who started smaller stayed at REGISTERED for good, however
 * much they deposited afterwards. Deposits now count in total (see
 * creditSuccessfulDeposit in index.js), but a player who is already stuck would
 * only move on at their next deposit. This moves every REGISTERED referral whose
 * player has already deposited the minimum in total to FIRST_DEPOSIT_COMPLETED,
 * so their bets count toward the gameplay requirement from now on.
 *
 * It grants nothing. The gameplay requirement still has to be met, and bets
 * settled while the referral was stuck were never counted and are not counted now.
 *
 * SAFE TO RUN TWICE: a referral it moves is no longer REGISTERED.
 *
 * Usage, from the Backend directory:
 *   node migrate-stuck-referral-deposits.cjs                dry run, writes nothing
 *   node migrate-stuck-referral-deposits.cjs --apply        moves every stuck referral
 *   node migrate-stuck-referral-deposits.cjs --user=<uid>   only that referred player (with or without --apply)
 */

require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--apply');
const userArg = process.argv.find(a => a.startsWith('--user='));
const ONLY_USER = userArg ? userArg.slice('--user='.length) : null;
const DEFAULT_MIN_DEPOSIT = 500000; // kobo; the default initConfig seeds

function naira(kobo) {
    return 'N' + (kobo / 100).toLocaleString('en-NG');
}

async function run() {
    const mongoUri = process.env.MONGO_URI;
    if (!mongoUri) throw new Error('MONGO_URI is missing from the environment. Aborting.');
    if (userArg && !ONLY_USER) throw new Error('--user= needs a user id.');

    await mongoose.connect(mongoUri);
    const db = mongoose.connection.db;
    const { User, ReferralHistory, Config } = require('./models');

    // Printed so the operator can see which database is about to be touched before
    // anything is written. The dry run exists for exactly this reason.
    console.log('');
    console.log('  Database : ' + db.databaseName);
    console.log('  Host     : ' + mongoose.connection.host);
    console.log('  Mode     : ' + (APPLY ? 'APPLY - will write' : 'DRY RUN - writes nothing'));
    if (ONLY_USER) console.log('  Only     : ' + ONLY_USER);

    // The same setting, and the same fallback, the server reads.
    const cfg = await Config.findOne({ key: 'min_referral_deposit' }).lean();
    const configured = cfg ? Number(cfg.value) : NaN;
    const required = Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_MIN_DEPOSIT;
    console.log('  Required : ' + naira(required) + ' deposited in total');
    console.log('');

    const filter = { status: 'REGISTERED' };
    if (ONLY_USER) filter.referredUserId = ONLY_USER;
    const registered = await ReferralHistory.find(filter).select('referredUserId referrerId').lean();

    let stuck = 0;
    let moved = 0;
    let skipped = 0;
    for (const r of registered) {
        const player = await User.findOne({ userId: r.referredUserId }).select('totalDeposited').lean();
        const deposited = player ? (player.totalDeposited || 0) : 0;
        if (deposited < required) continue;
        stuck++;

        const line = '  ' + r.referredUserId + '  deposited ' + naira(deposited) + '  (invited by ' + r.referrerId + ')';
        if (!APPLY) {
            console.log(line + '  -> would move to FIRST_DEPOSIT_COMPLETED');
            continue;
        }
        // Guarded on the status read a moment ago, so a referral that moved on in
        // between is left as it is.
        const result = await ReferralHistory.updateOne(
            { _id: r._id, status: 'REGISTERED' },
            { $set: { status: 'FIRST_DEPOSIT_COMPLETED' } }
        );
        if (result.modifiedCount === 1) {
            moved++;
            console.log(line + '  -> moved to FIRST_DEPOSIT_COMPLETED');
        } else {
            skipped++;
            console.log(line + '  -> SKIPPED, it changed during the migration');
        }
    }

    console.log('');
    console.log('  REGISTERED referrals checked : ' + registered.length);
    console.log('  Stuck (deposited enough)     : ' + stuck);
    if (APPLY) {
        console.log('  Moved                        : ' + moved);
        console.log('  Skipped                      : ' + skipped);
    }
    console.log('');
    return { stuck, moved, skipped };
}

run()
    .then(async (summary) => {
        if (!APPLY && summary.stuck > 0) {
            console.log('  DRY RUN - nothing was written.');
            console.log('  Re-run with --apply to perform the migration.');
            console.log('');
        }
        await mongoose.disconnect();
        process.exit(0);
    })
    .catch(async (err) => {
        console.error('');
        console.error('  MIGRATION FAILED: ' + err.message);
        console.error('');
        try { await mongoose.disconnect(); } catch (e) { /* connection already down */ }
        process.exit(1);
    });
