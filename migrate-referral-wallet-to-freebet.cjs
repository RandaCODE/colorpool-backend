/**
 * MIGRATION: referralWallet -> freeBetBalance
 *
 * The referral reward used to land in referralWallet, which POST /referral/redeem
 * turned into withdrawable cash 1:1 with no wagering requirement at all. The reward
 * is a free bet now instead: winnings only, stake never returned.
 *
 * This moves any balance a player is already holding across to the new field, so
 * nobody loses a reward they were promised. It is expected to be a no-op, because no
 * referral has ever reached QUALIFIED - but that is checked here rather than assumed,
 * since the database is not readable from where this was written.
 *
 * SAFE TO RUN TWICE. A successful run leaves referralWallet at 0, so a second run
 * matches no documents and does nothing.
 *
 * Usage, from the Backend directory:
 *   node migrate-referral-wallet-to-freebet.cjs           dry run, writes nothing
 *   node migrate-referral-wallet-to-freebet.cjs --apply   performs the migration
 */

require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--apply');
const EXPIRY_DAYS = 7;

function naira(kobo) {
    return 'N' + (kobo / 100).toLocaleString('en-NG');
}

async function run() {
    const mongoUri = process.env.MONGO_URI;
    if (!mongoUri) {
        throw new Error('MONGO_URI is missing from the environment. Aborting.');
    }

    await mongoose.connect(mongoUri);
    const db = mongoose.connection.db;

    // Printed so the operator can see which database is about to be touched before
    // anything is written. The dry run exists for exactly this reason.
    console.log('');
    console.log('  Database : ' + db.databaseName);
    console.log('  Host     : ' + mongoose.connection.host);
    console.log('  Mode     : ' + (APPLY ? 'APPLY - will write' : 'DRY RUN - writes nothing'));
    console.log('');

    const users = db.collection('users');

    const holders = await users
        .find({ referralWallet: { $gt: 0 } })
        .project({ userId: 1, referralWallet: 1, freeBetBalance: 1 })
        .toArray();

    if (holders.length === 0) {
        console.log('  Nothing to migrate: no account holds a referralWallet balance.');
        console.log('');
        return { scanned: 0, migrated: 0, skipped: 0 };
    }

    const totalKobo = holders.reduce((sum, u) => sum + u.referralWallet, 0);
    console.log('  Accounts holding a referral balance : ' + holders.length);
    console.log('  Total to move                       : ' + naira(totalKobo));
    console.log('');

    let migrated = 0;
    let skipped = 0;
    const expiry = new Date(Date.now() + EXPIRY_DAYS * 24 * 60 * 60 * 1000);

    for (const u of holders) {
        const amount = u.referralWallet;
        const line = '  ' + u.userId + '  ' + naira(amount);

        if (!APPLY) {
            console.log(line + '  -> would become a free bet expiring ' + expiry.toDateString());
            continue;
        }

        // Guarded on the amount read a moment ago. If it changed in between, the
        // account is skipped rather than migrated against a figure that is stale.
        // $max on the expiry so a player who already has a later one keeps it.
        const result = await users.updateOne(
            { _id: u._id, referralWallet: amount },
            {
                $inc: { freeBetBalance: amount, totalFreeBetGranted: amount },
                $set: { referralWallet: 0 },
                $max: { freeBetExpiresAt: expiry }
            }
        );

        if (result.modifiedCount === 1) {
            migrated++;
            console.log(line + '  -> moved, expires ' + expiry.toDateString());
        } else {
            skipped++;
            console.log(line + '  -> SKIPPED, balance changed during migration');
        }
    }

    console.log('');
    console.log('  Migrated : ' + migrated);
    console.log('  Skipped  : ' + skipped);
    console.log('');

    return { scanned: holders.length, migrated, skipped };
}

run()
    .then(async (summary) => {
        if (!APPLY && summary.scanned > 0) {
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
