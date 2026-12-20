const express = require('express');
const router = express.Router();
const admin = require('firebase-admin');
const rateLimit = require('express-rate-limit');
const { User, ReferralHistory, ReferralTransaction, Config } = require('../models');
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

        // Reported as zero once expired, so the app never offers a free bet the
        // server would refuse. Decided on the server's clock rather than the
        // phone's, which the player can set to anything.
        const freeBetLive = user.freeBetBalance > 0
            && user.freeBetExpiresAt instanceof Date
            && user.freeBetExpiresAt.getTime() > Date.now();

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
                // Always 0 once the migration has run. Kept because app builds
                // from before the free bet show "Move to Main Wallet" whenever
                // this is above zero, and that button has to stay hidden.
                referralWallet: user.referralWallet / 100,
                freeBetBalance: freeBetLive ? user.freeBetBalance / 100 : 0,
                freeBetExpiresAt: freeBetLive ? user.freeBetExpiresAt : null,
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
// @desc    Retired. This used to move the whole referral wallet into the main
//          balance 1:1 with no wagering requirement, which made the referral
//          reward withdrawable cash: two accounts and one deposit were enough to
//          extract it. The reward is a free bet now (utils/referralProcessor.js)
//          and nothing is credited to the referral wallet any more.
//
//          It answers 410 rather than vanishing into a 404 because app builds
//          released before the change still show "Move to Main Wallet" whenever
//          referralWallet is above zero, and those players should get a plain
//          explanation instead of a generic failure. It reads nothing and
//          writes nothing, so it has no use for a token either.
router.post('/redeem', (req, res) => {
    res.status(410).json({
        success: false,
        error: 'Referral rewards are now free bets. Please update the app to see and use yours.'
    });
});

module.exports = router;
