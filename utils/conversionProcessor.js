const { User, Bonus, Campaign, Config, Transaction } = require('../models');
const { createNotification } = require('./notificationHelper');
const { idCheckStatus, idCheckRefusal } = require('./payoutIdentity');
const mongoose = require('mongoose');
const crypto = require('crypto');

/**
 * Updates bonus wagering progress for a user after a bet is settled.
 *
 * @param {Object} io - Socket.io instance
 * @param {string} userId - Target user
 * @param {number} betAmount - Amount wagered in Kobo
 * @param {Object} [session] - Optional Mongoose session
 */
const updateBonusProgress = async (io, userId, stake, session = null) => {
    // "stake" is a plain number (full stake) or { fullStake, bonusStake }.
    // bonusStake is what counts toward bonus wagering (0 when the player backed several colours
    // in the same round, because that is hedging). Errors are NOT swallowed: this runs inside the
    // settlement transaction, so a failure must roll back and retry instead of being half-applied.
    const fullStake = typeof stake === 'number' ? stake : (stake.fullStake || 0);
    const bonusStake = typeof stake === 'number' ? stake : (stake.bonusStake || 0);

    await updateBonusProgressForRound(io, new Map([[userId, { fullStake, bonusStake }]]), session);
};

// One round of progress on a bonus the player is clearing: the stake counts toward wagering,
// the round counts once, and the bonus is ready when both requirements are met.
const nextBonusProgress = (bonus, bonusStake) => {
    const wageringAchieved = (bonus.wageringAchieved || 0) + bonusStake;
    const roundsPlayed = (bonus.roundsPlayed || 0) + 1; // once per player per round
    const ready = wageringAchieved >= (bonus.wageringRequired || 0)
        && roundsPlayed >= (bonus.roundsRequired || 0);
    return { ready, conversionStatus: ready ? 'READY_TO_CONVERT' : 'IN_PROGRESS' };
};

const announceBonusReady = (io, userId, bonus) => {
    createNotification(io, {
        uid: userId,
        title: 'Bonus Ready to Convert! 🎊',
        body: `Requirements for ${bonus.title} are completed. You can now convert it to your Main Wallet.`,
        type: 'bonus',
        priority: 'high',
        route: '/bonus_center',
        category: 'promo',
        icon: 'auto_fix_high',
        idempotencyKey: `ready_conv_${bonus._id}`
    });

    io.to(userId).emit('bonus_ready_to_convert', { bonusId: bonus._id, title: bonus.title });
};

// A write that could not get a database connection in time was never sent, so it is
// safe to try once more. Nothing else is retried: these writes add to totals, and a
// write that failed any other way may already have been applied.
const isNeverSent = e => !!e && (e.name === 'MongoWaitQueueTimeoutError'
    || /checking out a connection/i.test(e.message || ''));
const onceMoreIfNeverSent = async (work) => {
    try {
        return await work();
    } catch (e) {
        if (!isNeverSent(e)) throw e;
        await new Promise(resolve => setTimeout(resolve, 1000));
        return work();
    }
};

/**
 * Bonus progress for everyone who staked in one round, in at most three database trips
 * (one write for everyone's turnover, one read and one write for the bonuses being cleared)
 * instead of several trips per player.
 *
 * @param {Object} io - Socket.io instance
 * @param {Map<string, {fullStake: number, bonusStake: number}>} stakes - per player, in Kobo
 * @param {Object} [session] - Optional Mongoose session
 */
const updateBonusProgressForRound = async (io, stakes, session = null) => {
    const options = session ? { ordered: false, session } : { ordered: false };
    // Inside a transaction, a failure rolls the whole transaction back and it retries itself.
    const send = session ? (work => work()) : onceMoreIfNeverSent;
    const turnoverOps = [];
    const bonusStakeByUser = new Map();

    for (const [userId, stake] of stakes) {
        const fullStake = Number(stake && stake.fullStake) || 0;
        const bonusStake = Number(stake && stake.bonusStake) || 0;
        // Lifetime wager volume always counts the full stake (used by the withdrawal turnover rule).
        if (fullStake > 0) {
            turnoverOps.push({ updateOne: { filter: { userId }, update: { $inc: { totalWagered: fullStake } } } });
        }
        if (bonusStake > 0) bonusStakeByUser.set(userId, bonusStake);
    }

    if (turnoverOps.length) await send(() => User.bulkWrite(turnoverOps, options));
    if (bonusStakeByUser.size === 0) return { bonusesAdvanced: 0, bonusesReady: 0 };

    const activeBonuses = await send(() => Bonus.find({
        userId: { $in: Array.from(bonusStakeByUser.keys()) },
        status: 'CLAIMED',
        conversionStatus: { $in: ['LOCKED', 'IN_PROGRESS'] },
        expiresAt: { $gt: new Date() }
    })
        .select('userId title wageringAchieved wageringRequired roundsPlayed roundsRequired')
        .session(session)
        .lean());

    const bonusOps = [];
    const nowReady = [];
    for (const bonus of activeBonuses) {
        const bonusStake = bonusStakeByUser.get(bonus.userId);
        const next = nextBonusProgress(bonus, bonusStake);
        bonusOps.push({
            updateOne: {
                // Never touch a bonus that was converted or expired in the meantime.
                filter: { _id: bonus._id, conversionStatus: { $in: ['LOCKED', 'IN_PROGRESS'] } },
                update: {
                    $inc: { wageringAchieved: bonusStake, roundsPlayed: 1 },
                    $set: { conversionStatus: next.conversionStatus }
                }
            }
        });
        if (next.ready) nowReady.push(bonus);
    }

    if (bonusOps.length) await send(() => Bonus.bulkWrite(bonusOps, options));
    // Announce only once the progress is saved.
    for (const bonus of nowReady) announceBonusReady(io, bonus.userId, bonus);

    return { bonusesAdvanced: bonusOps.length, bonusesReady: nowReady.length };
};

/**
 * Validates if a user is eligible to withdraw.
 *
 * amountKobo: the withdrawal being asked for, or 0 to ask whether the player
 * can withdraw at all. The ID check (KYC) is needed only once the player's
 * total withdrawals reach a set amount, ₦10m by default, so the amount decides
 * whether this one needs it (utils/payoutIdentity.js). Who the money may go to
 * is checked separately, in POST /withdraw.
 *
 * Every answer carries idCheck: { fromNaira, withdrawnNaira, kycStatus,
 * required, reached }, which the app shows.
 */
const checkWithdrawalEligibility = async (userId, amountKobo = 0) => {
    try {
        const user = await User.findOne({ userId });
        if (!user) return { eligible: false, status: 'NOT_ELIGIBLE', reason: 'User not found' };

        // 1. Account & Security Checks
        if (user.isFlagged) return { eligible: false, status: 'LOCKED', reason: 'Account flagged for review' };
        if (user.isWithdrawalRestricted) return { eligible: false, status: 'LOCKED', reason: user.withdrawalRestrictionReason || 'Withdrawal restricted' };
        const idCheck = await idCheckStatus(user, amountKobo);
        const idRefusal = idCheckRefusal(idCheck);
        if (idRefusal) return { ...idRefusal, idCheck };

        // 2. Active Bonus Constraints
        const lockedBonuses = await Bonus.find({
            userId,
            status: 'CLAIMED',
            conversionStatus: { $in: ['LOCKED', 'IN_PROGRESS'] },
            expiresAt: { $gt: new Date() }
        });

        const restrictionConfig = await Config.findOne({ key: 'restrict_withdrawal_with_active_bonus' });
        const isRestrictedByActiveBonus = restrictionConfig ? restrictionConfig.value === true : false;

        if (isRestrictedByActiveBonus && lockedBonuses.length > 0) {
            return {
                eligible: false,
                status: 'LOCKED',
                reason: 'Active bonuses must be completed or converted before withdrawal.',
                details: { activeBonuses: lockedBonuses.length },
                idCheck
            };
        }

        // 3. AML / Wagering Integrity (Minimum turnover)
        const minTurnoverMult = await Config.findOne({ key: 'min_deposit_wager_multiplier' });
        const requiredTurnover = user.totalDeposited * (minTurnoverMult ? minTurnoverMult.value : 1);

        if (user.totalWagered < requiredTurnover) {
            return {
                eligible: false,
                status: 'NOT_ELIGIBLE',
                reason: `Minimum wagering not met. You must wager at least ₦${(requiredTurnover / 100).toLocaleString()} before withdrawing.`,
                details: { achieved: user.totalWagered / 100, required: requiredTurnover / 100 },
                idCheck
            };
        }

        return { eligible: true, status: 'ELIGIBLE', reason: 'Eligible for withdrawal', idCheck };
    } catch (error) {
        return { eligible: false, status: 'NOT_ELIGIBLE', reason: 'Eligibility check failed' };
    }
};

/**
 * Converts a "READY_TO_CONVERT" bonus to the Main Wallet.
 */
const convertBonusToMain = async (io, userId, bonusId, isAdmin = false, adminUid = null) => {
    const session = await mongoose.startSession();
    try {
        let result = null;
        await session.withTransaction(async () => {
            const bonus = await Bonus.findOne({ _id: bonusId, userId, conversionStatus: 'READY_TO_CONVERT' }).session(session);
            if (!bonus) throw new Error('Bonus not ready for conversion');

            const conversionAmount = bonus.amount;

            // Atomic wallet transfer
            const user = await User.findOneAndUpdate(
                { userId, bonusWallet: { $gte: conversionAmount } },
                {
                    $inc: {
                        bonusWallet: -conversionAmount,
                        balance: conversionAmount
                    }
                },
                { session, new: true }
            );

            if (!user) throw new Error('Insufficient bonus wallet balance');

            // Update status
            bonus.conversionStatus = 'CONVERTED';
            bonus.convertedAt = new Date();
            bonus.conversionReference = `CONV-${crypto.randomUUID()}`;
            await bonus.save({ session });

            // Record transaction
            await Transaction.create([{
                userId,
                username: user.email.split('@')[0],
                type: 'bonus_conversion',
                amount: conversionAmount,
                balanceAfter: user.balance,
                description: `Converted ${bonus.title} to Main Wallet`,
                status: 'success',
                reference: bonus.conversionReference,
                processedBy: isAdmin ? adminUid : 'SYSTEM'
            }], { session });

            // Notify User
            createNotification(io, {
                uid: userId,
                title: 'Bonus Converted! 💰',
                body: `₦${(conversionAmount / 100).toLocaleString()} from ${bonus.title} has been moved to your Main Wallet.`,
                type: 'wallet',
                priority: 'high',
                category: 'finance',
                icon: 'account_balance_wallet',
                idempotencyKey: `conv_${bonusId}`
            });

            // Check if user BECOMES eligible for withdrawal after this conversion (if it was the last blocker)
            const eligibility = await checkWithdrawalEligibility(userId);
            if (eligibility.eligible) {
                createNotification(io, {
                    uid: userId,
                    title: 'Withdrawal Available! 🔓',
                    body: 'You are now eligible to withdraw your funds.',
                    type: 'withdrawal',
                    category: 'finance',
                    icon: 'lock_open',
                    idempotencyKey: `with_avail_${userId}_${bonusId}`
                });
            }

            io.to(userId).emit('balance_update', { balance: user.balance / 100 });
            io.to(userId).emit('bonus_update', { bonusWallet: user.bonusWallet / 100 });

            result = { success: true, amount: conversionAmount / 100 };
        });
        return result;
    } catch (error) {
        throw error;
    } finally {
        session.endSession();
    }
};

/**
 * Marks expired bonuses for a user.
 */
const expireBonuses = async (userId) => {
    try {
        await Bonus.updateMany(
            {
                userId,
                status: 'CLAIMED',
                conversionStatus: { $in: ['LOCKED', 'IN_PROGRESS', 'READY_TO_CONVERT'] },
                expiresAt: { $lt: new Date() }
            },
            { $set: { conversionStatus: 'EXPIRED' } }
        );
    } catch (e) { console.error("Error expiring bonuses:", e); }
};

module.exports = { updateBonusProgress, updateBonusProgressForRound, checkWithdrawalEligibility, convertBonusToMain, expireBonuses };
