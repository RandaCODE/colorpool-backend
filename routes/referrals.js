const express = require('express');
const router = express.Router();
const admin = require('firebase-admin');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const { User, ReferralHistory, ReferralTransaction, Config, Transaction } = require('../models');
const { createNotification } = require('../utils/notificationHelper');
const { generateReferralCode } = require('../utils/referralHelper');

// Where a shared referral link points. This used to be https://colorpool.app,
// a domain nobody owns - DNS has no record for it, so every link a player had
// ever shared led nowhere. Firebase Hosting already serves the web build, so it
// is somewhere real today and can also host the assetlinks.json that Android
// App Link verification fetches. Override with REFERRAL_LINK_BASE once a custom
// domain exists.
const REFERRAL_LINK_BASE =
    process.env.REFERRAL_LINK_BASE || 'https://colorpool-972cf.web.app/register';

// Middleware to verify Firebase token
async function verifyToken(req, res, next) {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'Unauthorized' });
        const decodedToken = await admin.auth().verifyIdToken(authHeader.split('Bearer ')[1]);
        req.user = decodedToken;
        next();
    } catch (error) { return res.status(401).json({ success: false, error: 'Invalid session' }); }
}

// An open endpoint invites code guessing, so it is capped per IP.
const publicCheckLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: 'Too many attempts. Please wait a moment.' }
});

// @route   GET /referral/check/:code
// @desc    Does this referral code exist? Public on purpose: the sign-up form
//          needs to check a code before the account exists, so it has no token
//          to present and cannot use /validate.
//
//          It answers yes or no and nothing else. /validate returns the
//          referrer's name, which is fine once you are signed in, but on an
//          open endpoint it would let anyone walk the code space and harvest
//          who sits behind each one.
router.get('/check/:code', publicCheckLimiter, async (req, res) => {
    try {
        const code = (req.params.code || '').trim().toUpperCase();
        if (!code) return res.json({ success: true, data: { valid: false } });

        // read('primary'), not the connection default. This answer gates whether
        // an account can be created with a code attached, and a code minted
        // seconds ago has not necessarily reached a secondary yet. Answering "no"
        // off a stale replica would refuse a brand new player's valid code.
        const exists = await User.exists({ referralCode: code }).read('primary');
        // 200 either way. An unknown code is a normal answer to this question,
        // not a failure, and the client wants one response shape.
        res.json({ success: true, data: { valid: Boolean(exists) } });
    } catch (error) {
        res.status(500).json({ success: false, error: (console.error('[500]', error.message), 'Something went wrong. Please try again.') });
    }
});

// @route   POST /referral/validate
// @desc    Validate a referral code
router.post('/validate', verifyToken, async (req, res) => {
    try {
        const { code } = req.body;
        if (!code) return res.status(400).json({ success: false, error: 'Referral code is required' });

        // Same reason as /check: a freshly minted code must resolve here too.
        const referrer = await User.findOne({ referralCode: code.toUpperCase() }).read('primary');
        if (!referrer) return res.status(404).json({ success: false, error: 'Invalid referral code' });

        if (referrer.userId === req.user.uid) {
            return res.status(400).json({ success: false, error: 'You cannot refer yourself' });
        }

        res.json({ success: true, message: 'Valid referral code', referrerName: referrer.email.split('@')[0] });
    } catch (error) {
        res.status(500).json({ success: false, error: (console.error('[500]', error.message), 'Something went wrong. Please try again.') });
    }
});

// @route   GET /referral/stats
// @desc    Get referral statistics for current user
router.get('/stats', verifyToken, async (req, res) => {
    try {
        // read('primary'): the referralCode check below decides whether to mint
        // a new code. Off a stale replica it would read as missing on an account
        // that already has one, and mint a fresh code on every call.
        const user = await User.findOne({ userId: req.user.uid }).read('primary');
        if (!user) return res.status(404).json({ success: false, error: 'User not found' });

        // A referral code is only generated inside the $setOnInsert that creates
        // a brand new user document, so every account made before the referral
        // feature existed has none. The link was then built by interpolating it
        // anyway and came out as "?ref=undefined" - a link that cannot possibly
        // work, handed to the player as though it could. Generate one the first
        // time such an account opens this screen; it costs one write, once.
        let referralCode = user.referralCode;
        if (!referralCode) {
            const candidate = await generateReferralCode();
            // Only writes if the field is still missing, so two requests racing
            // cannot overwrite each other and hand out two different codes for
            // the same account.
            const claimed = await User.findOneAndUpdate(
                {
                    userId: req.user.uid,
                    $or: [{ referralCode: { $exists: false } }, { referralCode: null }, { referralCode: '' }]
                },
                { $set: { referralCode: candidate } },
                { new: true }
            ).select('referralCode');

            if (claimed) {
                referralCode = claimed.referralCode;
            } else {
                // Another request got there first. Use what is actually stored,
                // never the candidate this one generated and did not save.
                const fresh = await User.findOne({ userId: req.user.uid }).select('referralCode').lean().read('primary');
                referralCode = fresh && fresh.referralCode ? fresh.referralCode : null;
            }
        }

        const rewardConfig = await Config.findOne({ key: 'referral_reward_amount' });
        const standardReward = rewardConfig ? rewardConfig.value : 100000;

        const gameplayConfig = await Config.findOne({ key: 'min_gameplay_requirement' });
        const requiredGameplay = gameplayConfig ? gameplayConfig.value : 500000;

        // Pending rewards: Referrals that have not been paid yet
        const referrals = await ReferralHistory.find({ referrerId: req.user.uid });
        const unpaidCount = referrals.filter(r => !r.rewardPaid).length;
        const pendingRewardKobo = unpaidCount * standardReward;

        // This user's own progress, for when they were themselves invited by
        // someone. Without it the invited player has no way to see how far they
        // are from unlocking their reward.
        const ownReferral = await ReferralHistory.findOne({ referredUserId: req.user.uid });
        const myProgress = ownReferral
            ? {
                wasReferred: true,
                status: ownReferral.status,
                wagerVolume: ownReferral.wagerVolume / 100,
                requiredGameplay: requiredGameplay / 100,
                qualified: ownReferral.qualified,
                rewardPaid: ownReferral.rewardPaid
            }
            : { wasReferred: false };

        res.json({
            success: true,
            data: {
                referralCode: referralCode || '',
                // Built only from a code that exists. Interpolating a missing
                // one is what produced "?ref=undefined"; an empty string tells
                // the app there is nothing shareable yet, which it can act on.
                referralLink: referralCode
                    ? `${REFERRAL_LINK_BASE}?ref=${encodeURIComponent(referralCode)}`
                    : '',
                totalReferrals: user.totalReferrals,
                pendingReferrals: user.pendingReferrals,
                qualifiedReferrals: user.qualifiedReferrals,
                referralWallet: user.referralWallet / 100,
                lifetimeRewards: user.totalReferralEarnings / 100,
                pendingRewards: pendingRewardKobo / 100,
                paidRewards: (user.totalReferralEarnings || 0) / 100,
                rewardPerSide: standardReward / 100,
                requiredGameplay: requiredGameplay / 100,
                myProgress
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, error: (console.error('[500]', error.message), 'Something went wrong. Please try again.') });
    }
});

// @route   GET /referral/history
// @desc    Get referral history (the users referred)
router.get('/history', verifyToken, async (req, res) => {
    try {
        const history = await ReferralHistory.find({ referrerId: req.user.uid }).sort({ createdAt: -1 });

        const gameplayConfig = await Config.findOne({ key: 'min_gameplay_requirement' });
        const requiredGameplay = gameplayConfig ? gameplayConfig.value : 500000;

        res.json({
            success: true,
            data: history.map(h => ({
                id: h._id,
                username: h.referredUsername,
                status: h.status,
                qualified: h.qualified,
                rewardPaid: h.rewardPaid,
                rewardAmount: h.rewardAmount / 100,
                // Progress toward the gameplay threshold, so an invite that has
                // not qualified yet shows how far along it is instead of just
                // sitting there as "pending" with nothing behind it.
                wagerVolume: h.wagerVolume / 100,
                requiredGameplay: requiredGameplay / 100,
                createdAt: h.createdAt,
                paidAt: h.rewardPaidAt
            }))
        });
    } catch (error) {
        res.status(500).json({ success: false, error: (console.error('[500]', error.message), 'Something went wrong. Please try again.') });
    }
});

// @route   GET /referral/transactions
// @desc    Get referral reward transaction history
router.get('/transactions', verifyToken, async (req, res) => {
    try {
        const transactions = await ReferralTransaction.find({ userId: req.user.uid }).sort({ createdAt: -1 });
        res.json({
            success: true,
            data: transactions.map(tx => ({
                id: tx._id,
                referredUsername: tx.referredUsername,
                amount: tx.amount / 100,
                status: tx.status,
                reason: tx.reason,
                paidAt: tx.paidAt,
                createdAt: tx.createdAt
            }))
        });
    } catch (error) {
        res.status(500).json({ success: false, error: (console.error('[500]', error.message), 'Something went wrong. Please try again.') });
    }
});

// @route   POST /referral/redeem
// @desc    Move referral earnings into the main wallet. Earnings used to pile up in the referral
//          wallet with no way to spend or withdraw them.
router.post('/redeem', verifyToken, async (req, res) => {
    const session = await mongoose.startSession();
    try {
        let result = null;
        await session.withTransaction(async () => {
            const current = await User.findOne({ userId: req.user.uid }).session(session);
            if (!current || !(current.referralWallet > 0)) {
                const e = new Error('You have no referral earnings to redeem');
                e.isPublic = true;
                throw e;
            }
            const amount = current.referralWallet;
            const updated = await User.findOneAndUpdate(
                { userId: req.user.uid, referralWallet: amount },
                { $inc: { referralWallet: -amount, balance: amount } },
                { session, new: true }
            );
            if (!updated) {
                const e = new Error('Your referral balance just changed. Please try again.');
                e.isPublic = true;
                throw e;
            }
            await Transaction.create([{
                userId: req.user.uid,
                username: (updated.email || 'user').split('@')[0],
                type: 'referral_reward',
                amount,
                balanceAfter: updated.balance,
                description: 'Referral earnings moved to main wallet',
                status: 'success'
            }], { session });
            result = { amount, balance: updated.balance };
        });
        if (req.io) req.io.to(req.user.uid).emit('balance_update', { balance: result.balance / 100 });
        res.json({ success: true, data: { redeemed: result.amount / 100, balance: result.balance / 100 } });
    } catch (e) {
        res.status(400).json({ success: false, error: e.isPublic ? e.message : 'Could not complete this request. Please try again.' });
    } finally {
        session.endSession();
    }
});

module.exports = router;
