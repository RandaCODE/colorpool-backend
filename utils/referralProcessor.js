const { User, ReferralHistory, ReferralTransaction, Config } = require('../models');
const { createNotification } = require('./notificationHelper');
const { referralRewardKobo } = require('./referralConfig');
const mongoose = require('mongoose');

/**
 * Processes the referral reward for a qualified referral.
 * Implements strict idempotency to prevent double payments.
 *
 * The reward is a free bet, not cash. It used to be credited to referralWallet,
 * which POST /referral/redeem turned into withdrawable balance 1:1 with no
 * wagering at all - two accounts and one deposit were enough to cash it out.
 * A free bet can only be staked: a winning one pays the winnings, never the
 * stake (see the settlement loop in index.js), and an unused one expires.
 *
 * Objectives:
 * When qualified == true && rewardPending == true && rewardPaid == false:
 * - Credit freeBetBalance on both sides and push the expiry out
 * - Update status to REWARD_PAID
 * - Update rewardPending = false, rewardPaid = true, rewardPaidAt = current timestamp
 *
 * @param {Object} io - Socket.io instance
 * @param {string} referredUserId - The user who was referred
 * @param {Object} [providedSession] - Optional Mongoose session for transaction sharing
 * @param {Array} [notificationQueue] - Optional. With a caller's session, pass the
 *        caller's post-commit queue: the two notifications are added to it instead
 *        of being sent, so they go out only once the caller's transaction commits.
 * @returns {Promise<boolean>} true when this call granted the free bets
 */
const processReferralReward = async (io, referredUserId, providedSession = null, notificationQueue = null) => {
    const session = providedSession || await mongoose.startSession();
    const runInInternalTransaction = !providedSession;
    // Filled by the logic below and sent (or handed to the caller) only once the
    // grant is committed, so nobody is told about a free bet that a rolled-back
    // transaction never gave them.
    const notifications = [];
    let granted = false;

    try {
        const logic = async (sess) => {
            // A retried transaction runs this again from the top.
            notifications.length = 0;
            granted = false;

            // 1. Fetch referral record with lock and strict qualification check
            const referral = await ReferralHistory.findOne({
                referredUserId,
                qualified: true,
                rewardPending: true,
                rewardPaid: false
            }).session(sess);

            if (!referral) return;

            // 2. The reward, read by the same rule as the invitation and the
            // referral screen (utils/referralConfig.js), so a player is granted
            // what they were told. A setting typed by hand that is not a usable
            // amount falls back to the default there too, instead of failing the
            // grant here and leaving it pending.
            const rewardAmount = await referralRewardKobo(sess);

            // How long the free bet stays usable. Enforced by the /bet update
            // query rather than a sweep job, so an expired free bet simply cannot
            // be staked and nothing scheduled can fail and leave it claimable.
            const expiryConfig = await Config.findOne({ key: 'free_bet_expiry_days' }).session(sess);
            const configuredDays = expiryConfig ? Number(expiryConfig.value) : NaN;
            const expiryDays = Number.isFinite(configuredDays) && configuredDays > 0 ? configuredDays : 7;
            const freeBetExpiresAt = new Date(Date.now() + expiryDays * 24 * 60 * 60 * 1000);

            // A fresh object per call: Mongoose may cast an update in place, and
            // the same credit is applied to two players.
            //
            // $max on the expiry rather than $set, so a player who already holds a
            // free bet with a later expiry keeps the later date. A new reward can
            // only ever give them more time, never less.
            const freeBetCredit = () => ({
                $inc: {
                    freeBetBalance: rewardAmount,
                    totalFreeBetGranted: rewardAmount,
                    // Face value of rewards earned, which the referral dashboard
                    // shows as lifetime rewards. A free bet is worth its face value
                    // to the player even though it cannot be withdrawn as cash.
                    totalReferralEarnings: rewardAmount
                },
                $max: { freeBetExpiresAt }
            });

            const referrerId = referral.referrerId;

            // Both players must exist before anything is written. The callers
            // (settlement and deposit) run this inside their own transaction and
            // swallow its errors on purpose, so a referral problem can never block
            // a payout or a deposit. The cost of that is that a throw AFTER a write
            // leaves the write to be committed with the referral still unmarked:
            // one player paid, the other not, and the reward stuck as pending.
            // Checking up front keeps every failure here before anything changed.
            const referrerExists = await User.exists({ userId: referrerId }).session(sess);
            const referredExists = await User.exists({ userId: referredUserId }).session(sess);
            if (!referrerExists || !referredExists) {
                throw new Error(`Cannot pay referral reward: ${referrerExists ? 'referred user' : 'referrer'} not found`);
            }

            // 3. Credit both sides. The programme pays the inviter and the person
            //    they invited the same amount, so a successful referral costs
            //    2 x rewardAmount in total. Only the referrer used to be paid,
            //    which meant the invited player was promised a reward on the
            //    sign-up screen and never received one.
            const referrer = await User.findOneAndUpdate(
                { userId: referrerId },
                freeBetCredit(),
                { session: sess, new: true }
            );

            if (!referrer) throw new Error("Referrer user not found");

            const referredUser = await User.findOneAndUpdate(
                { userId: referredUserId },
                freeBetCredit(),
                { session: sess, new: true }
            );

            if (!referredUser) throw new Error("Referred user not found");

            // 4. One transaction row per side, so each player's own referral
            //    history shows the credit they actually received.
            await ReferralTransaction.create([
                {
                    userId: referrerId,
                    referredUserId: referredUserId,
                    referredUsername: referral.referredUsername,
                    amount: rewardAmount,
                    status: 'success',
                    reason: 'Referral Free Bet',
                    paidAt: new Date()
                },
                {
                    userId: referredUserId,
                    referredUserId: referredUserId,
                    referredUsername: referral.referredUsername,
                    amount: rewardAmount,
                    status: 'success',
                    // Not "Welcome": every new player already gets the Welcome
                    // Bonus, and this one is for joining through an invite.
                    reason: 'Invite Free Bet',
                    paidAt: new Date()
                }
            // ordered: true is required. Mongoose 9 refuses to create several
            // documents inside a transaction without it, and the error used to
            // land after both credits above had already been written. The callers
            // swallow it, so the credits were committed while the history rows,
            // the REWARD_PAID marker and the notifications below never happened.
            // Found by running this against a real database; the referral payout
            // had never completed before.
            ], { session: sess, ordered: true });

            // 5. Update Referral History record (Idempotency check passed above)
            referral.status = 'REWARD_PAID';
            referral.rewardPending = false;
            referral.rewardPaid = true;
            referral.rewardAmount = rewardAmount;
            referral.rewardPaidAt = new Date();
            await referral.save({ session: sess });

            // 6. Queue a notification for each side (sent after the commit, see
            //    the end of this function). The idempotency keys differ by
            //    recipient, so one player's notification cannot swallow the other's.
            // The wording has to say plainly that the stake is not returned. A
            // player who stakes the full amount on blue expects x5 and sees x4
            // land; telling them up front is what stops that feeling like a cheat.
            const freeBetNaira = (rewardAmount / 100).toLocaleString();
            const validFor = `${expiryDays} day${expiryDays === 1 ? '' : 's'}`;

            notifications.push({
                uid: referrerId,
                title: 'Free Bet Received',
                body: `Your referral qualified. You have a ₦${freeBetNaira} free bet to use on any colour within ${validFor}. If it wins, you keep the profit; the free stake is not returned.`,
                type: 'referral',
                priority: 'high',
                category: 'finance',
                icon: 'payments',
                idempotencyKey: `ref_pay_${referredUserId}`
            });

            notifications.push({
                uid: referredUserId,
                title: 'Free Bet Unlocked',
                body: `You reached the gameplay requirement and unlocked a ₦${freeBetNaira} free bet. Use it on any colour within ${validFor}. If it wins, you keep the profit; the free stake is not returned.`,
                type: 'referral',
                priority: 'high',
                category: 'finance',
                icon: 'payments',
                idempotencyKey: `ref_welcome_${referredUserId}`
            });

            console.log(`✅ Referral free bet of ₦${rewardAmount/100} granted to BOTH ${referrerId} (referrer) and ${referredUserId} (referred), usable until ${freeBetExpiresAt.toISOString()}`);
            granted = true;
        };

        if (runInInternalTransaction) {
            await session.withTransaction(() => logic(session));
        } else {
            await logic(session);
        }
    } catch (error) {
        console.error(`❌ Error processing referral reward for ${referredUserId}:`, error.message);
        if (runInInternalTransaction) throw error;
        return false;
    } finally {
        if (runInInternalTransaction) session.endSession();
    }

    if (Array.isArray(notificationQueue)) {
        notificationQueue.push(...notifications);
    } else {
        // Already committed when this function ran its own transaction. A caller
        // that passed a session but no queue keeps the old behaviour: sent now,
        // before that caller's own commit.
        for (const n of notifications) createNotification(io, n);
    }
    return granted;
};

module.exports = { processReferralReward };
