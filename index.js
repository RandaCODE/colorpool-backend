require('dotenv').config({ path: require('path').join(__dirname, '.env') });

if (process.env.NODE_ENV === 'production') {
    if (process.env.ALLOW_TEST_HOOKS === 'true' || process.env.TEST_TOKEN_1) {
        console.error("❌ [SECURITY FATAL] Test hooks or test tokens are enabled in production environment! Aborting startup.");
        process.exit(1);
    }
}

const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const dns = require('dns');
const axios = require('axios');
const crypto = require('crypto');
const admin = require('firebase-admin');
const http = require('http');
const rateLimit = require('express-rate-limit');
const { Server } = require("socket.io");
const { createAdapter } = require("@socket.io/redis-adapter");
const { createClient } = require("redis");
const Joi = require('joi');
const { User, Bet, Transaction, GlobalState, Round, ActiveRound, MasterControl, SupportTicket, TicketMessage, ReferralHistory, ReferralTransaction, Config, Bonus, Campaign } = require("./models");
const { createNotification } = require("./utils/notificationHelper");
const { generateReferralCode } = require("./utils/referralHelper");
const { processReferralReward } = require("./utils/referralProcessor");
const { referralsEnabled, referralRules, gameplayRequirement } = require("./utils/referralConfig");
const { liveFreeBetKobo } = require("./utils/freeBet");
const { awardBonus } = require("./utils/bonusProcessor");
const { updateBonusProgressForRound, checkWithdrawalEligibility } = require("./utils/conversionProcessor");
const { publicName } = require("./utils/publicName");
const { appVersionPolicy } = require("./utils/appVersion");
const { LAGOS_TZ, startOfLagosDay } = require("./utils/lagosTime");
const kycStore = require("./utils/kycStore");
const payoutRules = require("./utils/payoutIdentity");
const bankLookup = require("./utils/bankLookup");
const payouts = require("./utils/payouts");
const ownerPayouts = require("./utils/ownerPayouts");
const promotions = require("./utils/promotions");
const responsibleGaming = require("./utils/responsibleGaming");
const payoutSettings = require("./utils/payoutSettings");

// Force stable DNS for MongoDB Atlas
dns.setServers(['8.8.8.8', '8.8.4.4']);

// CONFIG
const PORT = process.env.PORT || 3000;
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;
const MONGO_URI = process.env.MONGO_URI;
const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
// For logs: the scheme, host and port only. REDIS_URL usually carries the
// password, and logs are kept and shown to anyone with access to them.
function describeRedisUrl(url) {
    try {
        const u = new URL(url);
        return `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}`;
    } catch (e) {
        return 'the configured Redis address';
    }
}

if (!MONGO_URI) {
    console.error("❌ [STARTUP FATAL] MONGO_URI is missing from environment variables or .env file. Aborting startup.");
    process.exit(1);
}
const INSTANCE_ID = crypto.randomBytes(8).toString('hex');

// =======================
// READINESS STATE
// =======================
let serverReady = false;
let gameReady = false;
let financialReady = false;

function checkGameReadiness(req, res, next) {
    if (!serverReady || !gameReady) {
        res.set('Retry-After', '2');
        return res.status(503).json({ success: false, error: "Game service is currently initializing or recovering. Please try again." });
    }
    next();
}

function checkFinancialReadiness(req, res, next) {
    if (!serverReady || !financialReady) {
        res.set('Retry-After', '2');
        return res.status(503).json({ success: false, error: "Financial transactional service is currently initializing or recovering. Please try again." });
    }
    next();
}

// External APIs
const paystackAxios = axios.create({
    baseURL: 'https://api.paystack.co',
    timeout: 30000,
});

// =======================
// LEADER ELECTION STATE
// =======================
let isMaster = false;
let myFencingEpoch = 0;

function isValidGameState(state) {
    if (!state || typeof state !== 'object') return false;
    const { roundId, status, startedAtMs, lockAtMs, resultAtMs, endsAtMs, stateVersion } = state;
    if (typeof roundId !== 'string' || !roundId.trim()) return false;
    if (!['betting', 'locked', 'result', 'completed'].includes(status)) return false;
    if (typeof startedAtMs !== 'number' || !Number.isFinite(startedAtMs)) return false;
    if (typeof lockAtMs !== 'number' || !Number.isFinite(lockAtMs)) return false;
    if (typeof resultAtMs !== 'number' || !Number.isFinite(resultAtMs)) return false;
    if (typeof endsAtMs !== 'number' || !Number.isFinite(endsAtMs)) return false;
    if (typeof stateVersion !== 'number' || !Number.isFinite(stateVersion) || stateVersion < 1) return false;
    if (!(startedAtMs <= lockAtMs && lockAtMs <= resultAtMs && resultAtMs <= endsAtMs)) return false;
    return true;
}

async function claimMongoDBLeadership(instanceId) {
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + 5000);

    const existingMaster = await MasterControl.findOne({ key: "active_master" });
    if (existingMaster && existingMaster.masterInstanceId && existingMaster.masterInstanceId !== instanceId && existingMaster.leaseExpiresAt > now) {
        return null;
    }

    try {
        const masterDoc = await MasterControl.findOneAndUpdate(
            {
                key: "active_master",
                $or: [
                    { leaseExpiresAt: { $lt: now } },
                    { masterInstanceId: { $exists: false } }
                ]
            },
            {
                $inc: { epoch: 1 },
                $set: { masterInstanceId: instanceId, leaseExpiresAt, updatedAt: now }
            },
            { upsert: true, new: true }
        );
        if (masterDoc && masterDoc.masterInstanceId === instanceId) {
            myFencingEpoch = masterDoc.epoch;
            return masterDoc.epoch;
        }
    } catch (e) {
        if (e.code === 11000) {
            const recheck = await MasterControl.findOne({ key: "active_master" });
            if (recheck && recheck.masterInstanceId === instanceId) {
                myFencingEpoch = recheck.epoch;
                return recheck.epoch;
            }
            return null;
        }
        console.error("❌ Leadership Claim Error:", e.message);
        throw e;
    }
    return null;
}

async function renewMongoDBLeadership(instanceId, epoch) {
    if (!epoch || epoch <= 0) return false;
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + 10000);

    try {
        const renewed = await MasterControl.findOneAndUpdate(
            {
                key: "active_master",
                masterInstanceId: instanceId,
                epoch: epoch
            },
            {
                $set: { leaseExpiresAt, updatedAt: now }
            },
            { new: true }
        );
        return !!renewed;
    } catch (e) {
        console.error("❌ Leadership Renewal Error:", e.message);
    }
    return false;
}

async function verifyMasterControlWrite(session) {
    const now = new Date();

    // A protected transaction may only proceed while this process already owns
    // the current, unexpired lease at its exact fencing epoch. Lease acquisition
    // belongs exclusively to claimMongoDBLeadership(), which increments epoch.
    // Never reclaim or rewrite an expired lease from inside a protected write.
    const currentMaster = await MasterControl.findOneAndUpdate(
        {
            key: "active_master",
            masterInstanceId: INSTANCE_ID,
            epoch: myFencingEpoch,
            leaseExpiresAt: { $gt: now }
        },
        {
            $set: { updatedAt: now }
        },
        { session, new: true }
    );

    if (!currentMaster) {
        throw new Error("Fenced out: Stale master attempted protected write");
    }
    return currentMaster;
}

// =======================
// REDIS SETUP
// =======================
const pubClient = createClient({ url: REDIS_URL });
const subClient = pubClient.duplicate();
const stateSubClient = pubClient.duplicate();

const poolCache = {};
const poolGenerations = {};
let historicalRoundCache = { data: null, timestamp: 0, generation: 0 };
let historyGeneration = 0;
const ROUND_CACHE_TTL = 1500;

// Every player sees the same live round and the same top wins, so each instance
// answers those from one recent copy instead of querying for every player.
// Requests that arrive while a copy is being read share that one read.
const publicReadCache = new Map(); // key -> { at, value, pending }
function cachedPublicRead(key, ttlMs, load) {
    const entry = publicReadCache.get(key);
    if (entry && entry.value !== undefined && Date.now() - entry.at < ttlMs) return Promise.resolve(entry.value);
    if (entry && entry.pending) return entry.pending;
    const pending = load().then(value => {
        publicReadCache.set(key, { at: Date.now(), value, pending: null });
        return value;
    }, err => {
        publicReadCache.delete(key);
        throw err;
    });
    publicReadCache.set(key, { at: entry ? entry.at : 0, value: entry ? entry.value : undefined, pending });
    if (publicReadCache.size > 50) {
        for (const k of publicReadCache.keys()) {
            if (publicReadCache.size <= 25) break;
            if (k !== key) publicReadCache.delete(k);
        }
    }
    return pending;
}

// The admin dashboard figures are kept for a few seconds (see /admin/stats).
// An admin action that changes them moves to a new cache key, so the admin sees
// the result straight away; a read already under way finishes into the old key.
let adminStatsEpoch = 0;
function invalidateAdminStats() { adminStatsEpoch++; }

// Rejects if the promise has not settled within ms, and leaves no timer behind.
function withTimeout(promise, ms, label) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + ' timeout')), ms); })
    ]).finally(() => clearTimeout(timer));
}

const invalidationSub = createClient({ url: REDIS_URL });
invalidationSub.on('error', (err) => console.error("❌ Invalidation Redis Error:", err));

async function broadcastInvalidation(type, roundId = null) {
    if (type === 'pool' && roundId) {
        poolGenerations[roundId] = (poolGenerations[roundId] || 0) + 1;
        delete poolCache[roundId];
        try { await pubClient.publish('pool_invalidation_channel', JSON.stringify({ type: 'pool', roundId })); } catch (e) {}
    } else if (type === 'history') {
        historyGeneration++;
        historicalRoundCache = { data: null, timestamp: 0, generation: historyGeneration };
        publicReadCache.delete('top-wins'); // a settled round may have a new top win
        try { await pubClient.publish('pool_invalidation_channel', JSON.stringify({ type: 'history' })); } catch (e) {}
    }
}

const userProfileCache = {};
const userProfileGenerations = {};
const PROFILE_CACHE_TTL = 1000; // 1 second

async function invalidateUserProfile(userId) {
    userProfileGenerations[userId] = (userProfileGenerations[userId] || 0) + 1;
    delete userProfileCache[userId];
    try {
        await pubClient.publish('pool_invalidation_channel', JSON.stringify({ type: 'profile', userId }));
    } catch (e) {}
}

async function getUserProfileMetadata(userId) {
    const readStartTimestamp = Date.now();
    const cacheExpiresAt = readStartTimestamp + PROFILE_CACHE_TTL;
    const genBefore = userProfileGenerations[userId] || 0;

    if (userProfileCache[userId] && userProfileCache[userId].generation === genBefore) {
        if (Date.now() < userProfileCache[userId].cacheExpiresAt) {
            return userProfileCache[userId].metadata;
        }
    }

    try {
        const userDoc = await User.findOne({ userId }).select('playStreak referralCode').lean().read('primary');
        const queryCompletionTimestamp = Date.now();
        const genAfter = userProfileGenerations[userId] || 0;

        const metadata = {
            playStreak: userDoc ? (userDoc.playStreak || 0) : 0,
            referralCode: userDoc ? userDoc.referralCode : null
        };

        if (genBefore !== genAfter || queryCompletionTimestamp - readStartTimestamp > PROFILE_CACHE_TTL) {
            return metadata;
        }

        userProfileCache[userId] = {
            metadata,
            timestamp: readStartTimestamp,
            cacheExpiresAt,
            generation: genAfter
        };

        return metadata;
    } catch (e) {
        console.warn(`⚠️ [${INSTANCE_ID}] User profile metadata query failed for ${userId}:`, e.message);
        return { playStreak: 0, referralCode: null };
    }
}

function createRedisRateLimitStore(prefix) {
  return {
    init: function(options) {
        this.windowMs = options.windowMs;
    },
    increment: async function(key) {
        const redisKey = `ratelimit:${prefix}:${key}`;
        if (!pubClient.isOpen || !pubClient.isReady) {
            throw new Error("Rate limiting service unavailable (Redis disconnected)");
        }
        try {
            const totalHits = await pubClient.incr(redisKey);
            if (totalHits === 1) {
                await pubClient.expire(redisKey, Math.ceil(this.windowMs / 1000));
            }
            return { totalHits, resetTime: new Date(Date.now() + this.windowMs) };
        } catch (e) {
            throw new Error("Rate limiting service unavailable: " + e.message);
        }
    },
    decrement: async function(key) {
        try {
            await pubClient.decr(`ratelimit:${prefix}:${key}`);
        } catch (e) {}
    },
    resetKey: async function(key) {
        try {
            await pubClient.del(`ratelimit:${prefix}:${key}`);
        } catch (e) {}
    }
  };
}
const redisRateLimitStore = createRedisRateLimitStore('strict');

// Key by the caller's token when present. Keying by IP alone would let thousands of players
// behind one mobile-carrier address block each other.
function limiterKey(req) {
    const h = req.headers.authorization;
    return h ? 'tok:' + crypto.createHash('sha256').update(h).digest('hex') : 'ip:' + req.ip;
}

const strictLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: limiterKey,
    store: redisRateLimitStore,
    message: { success: false, error: "Rate limit exceeded, please try again later." }
});

// Checks of a bank account (POST /payout/verify-account and POST /withdraw):
// at most 10 an hour per player, shared, so they cannot be used to look up
// strangers' names and do not use up Paystack's limits. Counted only once a
// request gets as far as the check, so a withdrawal refused for something else
// (balance, wagering) does not use one up. Keyed by player, not token, since a
// token changes every hour.
const BANK_CHECKS_PER_HOUR = 10;
const BANK_CHECK_LIMIT_ERROR = "Too many tries with bank accounts. Please wait an hour and try again.";
async function bankCheckAllowed(uid) {
    if (!pubClient.isOpen || !pubClient.isReady) throw new Error("Rate limiting service unavailable (Redis disconnected)");
    const key = 'ratelimit:bankcheck:' + uid;
    const n = await pubClient.incr(key);
    if (n === 1) await pubClient.expire(key, 3600);
    // A key left without an expiry (the expire above failed) would block for good.
    else if (n > BANK_CHECKS_PER_HOUR && (await pubClient.ttl(key)) < 0) await pubClient.expire(key, 3600);
    return n <= BANK_CHECKS_PER_HOUR;
}

// Error listeners to capture and log any Redis client exceptions
[pubClient, subClient, stateSubClient].forEach(client => {
    client.on('error', (err) => console.error("❌ Redis Client Exception:", err));
});

let isElecting = false;
async function electLeader(isStartup = false) {
    if (isElecting) return;
    isElecting = true;
    try {
        if (!isMaster) {
            const epoch = await claimMongoDBLeadership(INSTANCE_ID);
            if (epoch !== null) {
                console.log(`👑 [${INSTANCE_ID}] Elected as GAME MASTER (Epoch: ${epoch})`);
                isMaster = true;
                gameReady = true;
                financialReady = true;
                try {
                    await recoverOrInitializeActiveRound();
                } catch (recoveryErr) {
                    console.error(`❌ [${INSTANCE_ID}] Master recovery/initialization failed:`, recoveryErr.message);
                    isMaster = false;
                    gameReady = false;
                    financialReady = false;
                    try {
                        await MasterControl.findOneAndUpdate(
                            {
                                key: "active_master",
                                masterInstanceId: INSTANCE_ID,
                                epoch: epoch
                            },
                            {
                                $set: { leaseExpiresAt: new Date(Date.now() - 60000), updatedAt: new Date() }
                            }
                        );
                    } catch (cleanupErr) {
                        console.error(`❌ [${INSTANCE_ID}] Failed to release expired lease:`, cleanupErr.message);
                    }
                    throw recoveryErr;
                }
            } else {
                // Ordinary replica outcome
                if (isStartup) {
                    console.log(`🛰 [${INSTANCE_ID}] Started as REPLICA (Establishing active round readiness via DB/Redis...)`);
                    let replicaReady = false;
                    const startTime = Date.now();
                    while (Date.now() - startTime < 10000) {
                        try {
                            const activeRound = await ActiveRound.findOne({ activeSlot: "active" });
                            if (activeRound && isValidGameState(activeRound)) {
                                hydrateGameState(activeRound);
                                replicaReady = true;
                                console.log(`✅ [${INSTANCE_ID}] Replica synced valid active round: ${activeRound.roundId}`);
                                break;
                            }
                        } catch (dbErr) {
                            console.error(`❌ [${INSTANCE_ID}] Replica database sync error:`, dbErr.message);
                            throw dbErr;
                        }

                        if (game && isValidGameState(game)) {
                            replicaReady = true;
                            console.log(`✅ [${INSTANCE_ID}] Replica received valid game state via Redis broadcast: ${game.roundId}`);
                            break;
                        }

                        await new Promise(res => setTimeout(res, 500));
                    }

                    if (!replicaReady) {
                        throw new Error(`Replica startup failed: Timed out waiting for a valid active round from MongoDB or Redis broadcast.`);
                    }
                    gameReady = true;
                    financialReady = true;
                }
            }
        } else {
            const renewed = await renewMongoDBLeadership(INSTANCE_ID, myFencingEpoch);
            if (renewed) {
                isMaster = true;
                gameReady = true;
                financialReady = true;
            } else {
                console.log(`🛰 [${INSTANCE_ID}] Leadership renewal failed; stepping down to REPLICA`);
                isMaster = false;
                gameReady = !!(game && isValidGameState(game));
                financialReady = mongoose.connection.readyState === 1;
            }
        }
    } catch (e) {
        if (isMaster) {
            console.log(`🛰 [${INSTANCE_ID}] Stepping down to REPLICA: ${e.message}`);
            isMaster = false;
            gameReady = false;
            financialReady = false;
        }
        if (isStartup) {
            throw e;
        }
    } finally {
        isElecting = false;
    }
}

let isSubscribed = false;

async function setupStateSubscription() {
    if (isSubscribed) return;
    try {
        await stateSubClient.subscribe('game_state_updates', (message) => {
            if (!isMaster) {
                try {
                    const updatedGame = JSON.parse(message);
                    if (isValidGameState(updatedGame)) {
                        if (updatedGame.stateVersion > stateVersion) {
                            game = updatedGame;
                            stateVersion = updatedGame.stateVersion;
                        } else {
                            console.warn(`⚠️ [${INSTANCE_ID}] Rejected stale/duplicate game state broadcast (Incoming stateVersion: ${updatedGame.stateVersion}, Current stateVersion: ${stateVersion}).`);
                        }
                    } else {
                        console.warn(`⚠️ [${INSTANCE_ID}] Rejected malformed/invalid game state broadcast from Redis.`);
                    }
                } catch (parseErr) {
                    console.error(`❌ [${INSTANCE_ID}] Failed to parse game state update from Redis:`, parseErr.message);
                }
            }
        });
        isSubscribed = true;
        console.log(`✅ [STARTUP] Redis subscription established.`);
    } catch (subErr) {
        isSubscribed = false;
        console.error(`❌ [${INSTANCE_ID}] Failed to establish Redis subscription:`, subErr.message);
    }
}

stateSubClient.on('reconnect', async () => {
    isSubscribed = false;
    await setupStateSubscription();
    if (!isMaster) {
        try {
            const activeRound = await ActiveRound.findOne({ activeSlot: "active" });
            if (activeRound && isValidGameState(activeRound) && activeRound.stateVersion > stateVersion) {
                hydrateGameState(activeRound);
                console.log(`🔄 [${INSTANCE_ID}] Replica recovered authoritative state from MongoDB after Redis reconnect: ${activeRound.roundId} (v${activeRound.stateVersion})`);
            }
        } catch (dbSyncErr) {
            console.error(`❌ [${INSTANCE_ID}] Replica MongoDB state recovery on reconnect error:`, dbSyncErr.message);
        }
    }
});

async function initRedis() {
    try {
        console.log(`[STARTUP] Connecting Redis clients to ${describeRedisUrl(REDIS_URL)}...`);
        await pubClient.connect();
        await subClient.connect();
        await stateSubClient.connect();
        await invalidationSub.connect();
        console.log(`✅ [STARTUP] Redis Connected.`);

        console.log(`[STARTUP] Subscribing to 'pool_invalidation_channel'...`);
        await invalidationSub.subscribe('pool_invalidation_channel', (message) => {
            try {
                const data = JSON.parse(message);
                if (data.type === 'pool' && data.roundId) {
                    poolGenerations[data.roundId] = (poolGenerations[data.roundId] || 0) + 1;
                    delete poolCache[data.roundId];
                } else if (data.type === 'history') {
                    historyGeneration++;
                    historicalRoundCache = { data: null, timestamp: 0, generation: historyGeneration };
                    publicReadCache.delete('top-wins');
                } else if (data.type === 'profile' && data.userId) {
                    userProfileGenerations[data.userId] = (userProfileGenerations[data.userId] || 0) + 1;
                    delete userProfileCache[data.userId];
                }
            } catch (e) {}
        });

        console.log(`[STARTUP] Subscribing to 'game_state_updates'...`);
        await setupStateSubscription();

        if (!global.electionTimerSet) {
            setInterval(() => {
                electLeader().catch(err => {
                    console.warn(`⚠️ [${INSTANCE_ID}] Background election tick caught error:`, err.message);
                });
            }, 2000);
            global.electionTimerSet = true;
        }

        console.log(`[STARTUP] Running initial leader election / round synchronization...`);
        await electLeader(true);
        console.log(`✅ [STARTUP] Leader election / round synchronization completed.`);
    } catch (e) {
        console.error("❌ [STARTUP FATAL] Redis Initialization Failed. Full Details:", e.stack || e.message || e);
        throw e;
    }
}
// Removed initRedis() call here

// =======================
// FIREBASE ADMIN SETUP
// =======================
let firebaseConfigured = false;
try {
    const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT
        ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
        : (fs.existsSync(path.join(__dirname, 'serviceAccountKey.json')) ? require("./serviceAccountKey.json") : null);
    if (admin.apps.length === 0) {
        if (serviceAccount) {
            admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
        } else {
            admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || "colorpool-972cf" });
        }
    }
    firebaseConfigured = true;
} catch (error) { console.error("❌ Firebase Init Error:", error.message); }

const app = express();
const server = http.createServer(app);
server.maxConnections = 25000;
app.set('trust proxy', 1);

const socketAllowedOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',').map(o => o.trim())
    : ['http://localhost:3000', 'http://localhost:3001', 'http://localhost:3002'];

const io = new Server(server, {
    cors: {
        origin: (origin, callback) => {
            if (!origin || socketAllowedOrigins.includes('*') || socketAllowedOrigins.includes(origin)) callback(null, true);
            else callback(new Error('Not allowed by CORS'));
        }
    },
    pingTimeout: 60000,
    adapter: createAdapter(pubClient, subClient)
});

// Namespaces
const adminIo = io.of("/admin");
// Automatic payouts tell the player and the admin app as they go.
payouts.init({ io, adminIo, createNotification, invalidateAdminStats });
ownerPayouts.init({ adminIo });
// The weekly leaderboard's prize messages go out through the player sockets.
promotions.init({ io, adminIo });
const supportIo = io.of("/support");
const adminSupportIo = io.of("/admin/support");

// Helper to emit support statistics
async function emitSupportStats() {
    try {
        const startOfToday = startOfLagosDay();
        const openTickets = await SupportTicket.countDocuments({ status: 'Open' });
        const pendingTickets = await SupportTicket.countDocuments({ status: 'Pending' });
        const resolvedToday = await SupportTicket.countDocuments({ status: 'Resolved', resolvedAt: { $gte: startOfToday } });
        const closedToday = await SupportTicket.countDocuments({ status: 'Closed', closedAt: { $gte: startOfToday } });

        const stats = { open: openTickets, pending: pendingTickets, resolvedToday, closedToday };
        invalidateAdminStats();
        // Support Stats Updates
        adminSupportIo.emit('support_stats_update', stats);
        adminSupportIo.emit('ticketStatsUpdated', stats); // User requested name

        // General Admin Dashboard Refresh
        adminIo.emit('stats_update');

        return stats;
    } catch (e) {
        console.error("Error emitting support stats:", e);
    }
}

// =======================
// JOI VALIDATION
// =======================
const schemas = {
    bet: Joi.object({
        color: Joi.string().valid('green', 'purple', 'blue').required(),
        amount: Joi.number().min(100).max(1000000).required(),
        idempotencyKey: Joi.string().max(128).allow('').optional(),
        // Stake from the referral free bet instead of the cash balance.
        // strict() matters: validate() checks the body but does not replace it
        // with Joi's converted value, so a lenient boolean would let the string
        // "true" through to a route that reads it as not-true - and the
        // player's cash would be spent on a bet they asked to make free.
        useFreeBet: Joi.boolean().strict().optional()
    }),
    withdraw: Joi.object({
        amount: Joi.number().min(2000).max(500000).required(),
        bankDetails: Joi.object({
            bankName: Joi.string().required(),
            accountNumber: Joi.string().pattern(/^\d+$/).min(10).max(10).required(),
            bankCode: Joi.string().required(),
            accountName: Joi.string().required()
        }).required()
    }),
    verifyAccount: Joi.object({
        accountNumber: Joi.string().pattern(/^\d+$/).min(10).max(10).required(),
        // Paystack's codes are digits, and a few have letters too.
        bankCode: Joi.string().pattern(/^[0-9A-Za-z]+$/).max(12).required(),
        bankName: Joi.string().max(100).allow('').optional()
    }),
    deposit: Joi.object({
        email: Joi.string().email().required(),
        amount: Joi.number().min(100).max(500000).required(),
        callbackUrl: Joi.string().uri({ scheme: ['https', 'http'] }).max(300).optional()
    }),
    adminAction: Joi.object({
        transactionId: Joi.string().required(),
        // approve / reject: a withdrawal waiting for review (reject on an
        // approved one refunds it, once Paystack confirms nothing was paid).
        // retry, check, mark_paid, otp: an approved one being paid (utils/payouts.js).
        action: Joi.string().valid('approve', 'reject', 'retry', 'check', 'mark_paid', 'otp').required(),
        notes: Joi.string().allow('').max(500),
        otp: Joi.string().pattern(/^\d{4,8}$/).when('action', { is: 'otp', then: Joi.required(), otherwise: Joi.forbidden() })
    }),
    // Promotions (utils/promotions.js). Amounts in naira; each part optional.
    promotions: Joi.object({
        firstDeposit: Joi.object({
            enabled: Joi.boolean(),
            percent: Joi.number().integer().min(1).max(100),
            max: Joi.number().min(1).max(1000000),
            minDeposit: Joi.number().min(1).max(1000000)
        }),
        leaderboard: Joi.object({
            enabled: Joi.boolean(),
            minStake: Joi.number().min(1).max(1000000),
            prizes: Joi.array().items(Joi.number().min(0).max(1000000)).min(1).max(10)
        })
    }).or('firstDeposit', 'leaderboard'),
    // The owner's money out of the Paystack balance (utils/ownerPayouts.js).
    // Naira. No bank details: the account is fixed in the server's settings.
    ownerWithdrawal: Joi.object({
        amount: Joi.number().min(100).max(100000000).required(),
        notes: Joi.string().allow('').max(300)
    }),
    ownerWithdrawalAction: Joi.object({
        id: Joi.string().hex().length(24).required(),
        action: Joi.string().valid('check', 'retry', 'otp', 'cancel').required(),
        notes: Joi.string().allow('').max(300),
        otp: Joi.string().pattern(/^\d{4,8}$/).when('action', { is: 'otp', then: Joi.required(), otherwise: Joi.forbidden() })
    }),
    // Responsible gambling (utils/responsibleGaming.js). Naira; null removes a
    // limit; a period left out is unchanged.
    rgLimits: Joi.object({
        daily: Joi.number().strict().min(responsibleGaming.MIN_LIMIT_NAIRA).max(responsibleGaming.MAX_LIMIT_NAIRA).allow(null),
        weekly: Joi.number().strict().min(responsibleGaming.MIN_LIMIT_NAIRA).max(responsibleGaming.MAX_LIMIT_NAIRA).allow(null),
        monthly: Joi.number().strict().min(responsibleGaming.MIN_LIMIT_NAIRA).max(responsibleGaming.MAX_LIMIT_NAIRA).allow(null)
    }).or('daily', 'weekly', 'monthly'),
    rgBreak: Joi.object({
        kind: Joi.string().valid('break', 'self_exclusion').required(),
        days: Joi.number().strict().integer().when('permanent', { is: true, then: Joi.forbidden(), otherwise: Joi.required() }),
        permanent: Joi.boolean().strict(),
        // The app asks the player to confirm first; a request without this is
        // refused, so nothing can start a break by accident.
        confirm: Joi.boolean().strict().valid(true).required()
    }),
    rgReminder: Joi.object({
        minutes: Joi.number().strict().integer().valid(...responsibleGaming.REMINDER_MINUTES).required()
    }),
    // Paying by hand (utils/payoutSettings.js).
    payoutSettings: Joi.object({
        payoutNotice: Joi.string().trim().min(5).max(payoutSettings.MAX_NOTICE_LENGTH),
        starterLimit: Joi.number().strict().integer().min(0).max(1000000000)
    }).or('payoutNotice', 'starterLimit'),
    adjustBalance: Joi.object({
        userId: Joi.string().required(),
        // Naira; negative for a debit. A zero adjustment did nothing but leave an
        // empty record and a "credited by ₦0" message, and nothing capped a typo.
        amount: Joi.number().min(-1000000).max(1000000).invalid(0).required(),
        reason: Joi.string().trim().required().max(100)
    })
};

const validate = (schema) => (req, res, next) => {
    const { error } = schema.validate(req.body);
    if (error) return res.status(400).json({ success: false, error: error.details[0].message });
    next();
};

// =======================
// SOCKET AUTH
// =======================
io.use(async (socket, next) => {
    try {
        const token = socket.handshake.auth?.token || socket.handshake.query?.token;
        if (!token) return next(new Error("Unauthorized: Missing authentication token"));
        // The same test-only sign-in as verifyToken, so the tests can open game
        // sockets. Never in production: the server refuses to start there with
        // ALLOW_TEST_HOOKS set (top of this file), and this needs NODE_ENV=test.
        if (process.env.NODE_ENV === 'test' && process.env.ALLOW_TEST_HOOKS === 'true' && typeof token === 'string' && token.startsWith('SYNTH_TOKEN_')) {
            socket.userId = token.replace('SYNTH_TOKEN_', '');
            return next();
        }
        const decodedToken = await admin.auth().verifyIdToken(token);
        if (!decodedToken?.uid) return next(new Error("Unauthorized: Invalid token payload"));
        socket.userId = decodedToken.uid;
        next();
    } catch (error) {
        next(new Error("Unauthorized: Token verification failed"));
    }
});

adminIo.use(async (socket, next) => {
    try {
        const token = socket.handshake.auth.token || socket.handshake.query.token;
        if (!token) return next(new Error("Unauthorized"));
        const decodedToken = await admin.auth().verifyIdToken(token);
        const user = await User.findOne({ userId: decodedToken.uid });
        if (!user || !user.isAdmin) return next(new Error("Forbidden"));
        socket.userId = decodedToken.uid;
        next();
    } catch (error) { next(new Error("Unauthorized")); }
});

supportIo.use(async (socket, next) => {
    try {
        const token = socket.handshake.auth.token || socket.handshake.query.token;
        if (!token) return next(new Error("Unauthorized"));
        const decodedToken = await admin.auth().verifyIdToken(token);
        socket.userId = decodedToken.uid;
        next();
    } catch (error) { next(new Error("Unauthorized")); }
});

adminSupportIo.use(async (socket, next) => {
    try {
        const token = socket.handshake.auth.token || socket.handshake.query.token;
        if (!token) return next(new Error("Unauthorized"));
        const decodedToken = await admin.auth().verifyIdToken(token);
        const user = await User.findOne({ userId: decodedToken.uid });
        if (!user || !user.isAdmin) return next(new Error("Forbidden"));
        socket.userId = decodedToken.uid;
        next();
    } catch (error) { next(new Error("Unauthorized")); }
});

// Live bets reach players at most once a second. Sending every bet to every
// player the moment it was placed was the heaviest load at busy times: 4,000
// players and 6,000 bets in a round is 24 million messages a round. Game apps
// from this release on say so when they connect (auth.feed = 2) and get one
// bet_feed message a second with the latest few bets. Older installs keep the
// new_bet message they understand, limited to the same few a second; their pool
// totals come from game_update either way.
const BET_FEED_ROOM = 'feed:v2';
const LEGACY_FEED_ROOM = 'feed:legacy';
const BET_FEED_MAX = 5;
let betFeedLatest = []; // the latest bets placed through this instance since the last send, oldest first
let betFeedCount = 0;
let adminStatsDue = false;

function queueBetForFeed(mapped) {
    betFeedCount++;
    betFeedLatest.push(mapped);
    if (betFeedLatest.length > BET_FEED_MAX) betFeedLatest.shift();
}

function flushBetFeed() {
    if (adminStatsDue) {
        adminStatsDue = false;
        adminIo.emit("stats_update");
    }
    if (!betFeedLatest.length) return;
    const latest = betFeedLatest;
    const count = betFeedCount;
    betFeedLatest = [];
    betFeedCount = 0;
    // Newest first, with only what the feed shows.
    io.to(BET_FEED_ROOM).emit("bet_feed", {
        count,
        bets: latest.slice().reverse().map(b => ({
            id: b.id, userId: b.userId, username: b.username, roundId: b.roundId,
            color: b.color, amount: b.amount, isFreeBet: b.isFreeBet === true, time: b.time
        }))
    });
    for (const b of latest) io.to(LEGACY_FEED_ROOM).emit("new_bet", b);
}
setInterval(flushBetFeed, 1000).unref();

io.on("connection", async (socket) => {
    if (socket.userId) socket.join(socket.userId);
    socket.join(Number(socket.handshake.auth && socket.handshake.auth.feed) >= 2 ? BET_FEED_ROOM : LEGACY_FEED_ROOM);
    const response = await getGameResponse();
    socket.emit("game_update", response);

    // The player count travels in every game_update, once a second. It is no
    // longer also broadcast to every player whenever anyone connects or leaves:
    // with thousands online and phones reconnecting all the time, that was
    // millions of messages a minute carrying the same number.

    // Initial admin presence for game app
    const adminSockets = await adminSupportIo.fetchSockets();
    socket.emit("adminOnlineStatus", adminSockets.length > 0);
});

adminIo.on("connection", async (socket) => {
    const response = await getFullGameResponse();
    const analytics = await getAdminAnalytics();
    socket.emit("admin_game_update", { ...response, ...analytics, forcedWinner: game ? game.forcedWinner : null });
    emitSupportStats();
});

// Support Namespaces Handlers
supportIo.on("connection", async (socket) => {
    if (socket.userId) socket.join(`user-support-${socket.userId}`);
    console.log(`Support user connected: ${socket.userId}`);

    socket.on("join_ticket", async (ticketId) => {
        try {
            const id = String(ticketId || '');
            const owned = await SupportTicket.findOne({ ticketId: id, userId: socket.userId }).select('_id').lean();
            if (!owned) return; // not their ticket: ignore silently
            socket.join(`ticket-${id}`);
        } catch (e) { console.error("join_ticket error:", e.message); }
    });

    socket.on("typing", (data) => {
        if (!data || !socket.rooms.has(`ticket-${data.ticketId}`)) return;
        socket.to(`ticket-${data.ticketId}`).emit("typing", { type: "Customer", ticketId: data.ticketId });
    });

    socket.on("stop_typing", (data) => {
        if (!data || !socket.rooms.has(`ticket-${data.ticketId}`)) return;
        socket.to(`ticket-${data.ticketId}`).emit("stop_typing", { type: "Customer", ticketId: data.ticketId });
    });

    socket.on("messageSeen", async (data) => {
        const { ticketId, messageIds } = data || {};
        try {
            if (!Array.isArray(messageIds)) return;
            const ownTicket = await SupportTicket.findOne({ ticketId: String(ticketId || ''), userId: socket.userId }).select('_id').lean();
            if (!ownTicket) return;
            await TicketMessage.updateMany(
                { _id: { $in: messageIds }, ticketId: ownTicket._id, senderType: 'Admin' },
                { $set: { read: true, readAt: new Date() } }
            );
            // Notify Admin side
            const payload = { ticketId, messageIds, readerType: 'User' };
            adminSupportIo.to(`ticket-${ticketId}`).emit("messages_read_receipt", payload);
            adminSupportIo.to(`ticket-${ticketId}`).emit("messageSeen", payload);
        } catch (e) { console.error("Error in messageSeen:", e); }
    });

    // Notify user of support presence immediately
    const adminSockets = await adminSupportIo.fetchSockets();
    const isOnline = adminSockets.length > 0;
    socket.emit("support_presence", { online: isOnline, lastSeen: new Date() });
    socket.emit(isOnline ? "adminOnline" : "adminOffline");
});

adminSupportIo.on("connection", async (socket) => {
    socket.join("admin-support-room");
    console.log(`Support admin connected: ${socket.userId}`);

    // Notify all users and namespaces that an admin is online
    const presenceData = { online: true, lastSeen: new Date() };
    supportIo.emit("support_presence", presenceData);
    supportIo.emit("adminOnline");
    io.emit("adminOnline");
    io.emit("adminOnlineStatus", true);

    socket.on("join_ticket", (ticketId) => {
        socket.join(`ticket-${ticketId}`);
        console.log(`Admin joined ticket room: ticket-${ticketId}`);
    });

    socket.on("typing", (data) => {
        socket.to(`ticket-${data.ticketId}`).emit("typing", { type: "Admin", ticketId: data.ticketId });
    });

    socket.on("stop_typing", (data) => {
        socket.to(`ticket-${data.ticketId}`).emit("stop_typing", { type: "Admin", ticketId: data.ticketId });
    });

    socket.on("messageSeen", async (data) => {
        const { ticketId, messageIds } = data;
        try {
            await TicketMessage.updateMany(
                { _id: { $in: messageIds }, senderType: 'User' },
                { $set: { read: true, readAt: new Date() } }
            );
            // Notify User side
            const payload = { ticketId, messageIds, readerType: 'Admin' };
            supportIo.to(`ticket-${ticketId}`).emit("messages_read_receipt", payload);
            supportIo.to(`ticket-${ticketId}`).emit("messageSeen", payload);
        } catch (e) { console.error("Error in messageSeen (admin):", e); }
    });

    socket.on("disconnect", async () => {
        // Wait briefly for socket list to update
        setTimeout(async () => {
            const adminSockets = await adminSupportIo.fetchSockets();
            if (adminSockets.length === 0) {
                const offlineData = { online: false, lastSeen: new Date() };
                supportIo.emit("support_presence", offlineData);
                supportIo.emit("adminOffline");
                io.emit("adminOffline");
                io.emit("adminOnlineStatus", false);
            }
        }, 1000);
    });
});

// =======================
// MIDDLEWARE
// =======================
app.set('trust proxy', 1);

const allowedOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',').map(o => o.trim())
    : ['http://localhost:3000', 'http://localhost:3001', 'http://localhost:3002'];

app.use(cors({
    origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
            callback(null, true);
        } else {
            callback(new Error('Not allowed by CORS'));
        }
    },
    credentials: true
}));

app.use(express.json({
    verify: (req, res, buf) => { req.rawBody = buf; }
}));

const generalLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 240,
    standardHeaders: true,
    legacyHeaders: false,
    passOnStoreError: true,
    skip: (req) => req.path === '/paystack/webhook',
    keyGenerator: limiterKey,
    store: createRedisRateLimitStore('general'),
    message: { success: false, error: "Too many requests, please slow down." }
});
app.use(generalLimiter);

// Inject io and stats helper into request
app.use((req, res, next) => {
    req.io = io;
    req.emitSupportStats = emitSupportStats;
    next();
});

async function verifyToken(req, res, next) {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'Unauthorized' });
        const token = authHeader.split('Bearer ')[1];

        if (process.env.NODE_ENV === 'test' && process.env.ALLOW_TEST_HOOKS === 'true') {
            if (token === process.env.TEST_TOKEN_1) {
                req.user = { uid: process.env.TEST_UID_1, email: "test1@example.com" };
                return next();
            }
            if (token === process.env.TEST_TOKEN_2) {
                req.user = { uid: process.env.TEST_UID_2, email: "test2@example.com" };
                return next();
            }
            if (token && token.startsWith('SYNTH_TOKEN_')) {
                const uid = token.replace('SYNTH_TOKEN_', '');
                req.user = { uid, email: `${uid.toLowerCase()}@colorpool.com` };
                return next();
            }
        }

        const decodedToken = await admin.auth().verifyIdToken(token);
        req.user = decodedToken;
        next();
    } catch (error) {
        console.error("[AUTH VERIFY ERROR]", {
            code: error.code,
            message: error.message
        });
        return res.status(401).json({ success: false, error: 'Invalid session' });
    }
}

async function verifyAdmin(req, res, next) {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'Unauthorized' });
        const token = authHeader.split('Bearer ')[1];

        if (process.env.NODE_ENV === 'test' && process.env.ALLOW_TEST_HOOKS === 'true') {
            let uid = null;
            if (token === process.env.TEST_TOKEN_1) uid = process.env.TEST_UID_1;
            else if (token === process.env.TEST_TOKEN_2) uid = process.env.TEST_UID_2;
            if (uid) {
                const user = await User.findOne({ userId: uid });
                if (user && user.isAdmin) {
                    req.user = { uid, email: user.email || "admin@example.com" };
                    return next();
                }
            }
        }

        const decodedToken = await admin.auth().verifyIdToken(token);
        const user = await User.findOne({ userId: decodedToken.uid });
        if (!user || !user.isAdmin) return res.status(403).json({ success: false, error: 'Forbidden' });
        req.user = decodedToken;
        next();
    } catch (error) { return res.status(401).json({ success: false, error: 'Invalid session' }); }
}

// =======================
// GAME ENGINE
// =======================
const multipliers = { green: 2, purple: 3, blue: 5 };
const ROUND_TIME = 30;
const LOCK_AT = 10;
const RESULT_AT = 5;

let stateVersion = 0;
let game = null;

// Instant round switching: state shared by the phase timers, the game loop and the bet route.
let lastAnnouncedKey = null;   // last phase announced to players (round + phase), so nothing is sent twice
let phaseTimersRoundId = null;
let phaseTimers = [];
let roundSwitchPromise = null; // set while the next round is being announced / stored
let pendingNewRound = null;    // a round players were told about that is not stored in the database yet

function hydrateGameState(activeRound) {
    const preserveTimeline = game ? game.timeline : { startedAt: new Date(activeRound.startedAtMs), lockedAt: null, resultAt: null, completedAt: null };
    const preserveRisk = game ? game.riskSnapshot : null;
    game = {
        roundId: activeRound.roundId,
        startedAtMs: activeRound.startedAtMs,
        lockAtMs: activeRound.lockAtMs,
        resultAtMs: activeRound.resultAtMs,
        endsAtMs: activeRound.endsAtMs,
        stateVersion: activeRound.stateVersion,
        time: Math.max(0, Math.ceil((activeRound.endsAtMs - Date.now()) / 1000)),
        status: activeRound.status,
        bettingLocked: activeRound.status !== "betting",
        winner: activeRound.winner || null,
        serverSeed: activeRound.serverSeed || null,
        serverSeedHash: activeRound.serverSeedHash || null,
        clientSeed: activeRound.clientSeed,
        forcedWinner: game ? game.forcedWinner : null,
        forcedBy: game ? game.forcedBy : null,
        forcedAt: game ? game.forcedAt : null,
        forcedReason: game ? game.forcedReason : null,
        isForced: game ? game.isForced : false,
        timeline: preserveTimeline,
        riskSnapshot: preserveRisk,
        hashEmitted: (game && game.roundId === activeRound.roundId) ? game.hashEmitted : false
    };
    stateVersion = activeRound.stateVersion;
    schedulePhaseTimers();
}

// ---------------------------------------------------------------------------------------------
// Instant round switching and exact phase announcements.
// Each phase change (lock at 10s, reveal at 5s, next round at 0s) is announced from its own timer at
// the authoritative timestamp, from memory. Database writes for the transition follow, so a slow
// database can never delay what players see.
// ---------------------------------------------------------------------------------------------
async function announcePhase() {
    if (!isMaster || !game) return;
    const now = Date.now();
    if (now >= game.endsAtMs) return;
    const key = `${game.roundId}:${now >= game.resultAtMs ? 'result' : (now >= game.lockAtMs ? 'locked' : 'betting')}`;
    if (key === lastAnnouncedKey) return;
    lastAnnouncedKey = key;
    try { io.emit("game_update", await getGameResponse(true)); } catch (e) { /* the regular broadcast follows */ }
}

function schedulePhaseTimers() {
    if (!game || phaseTimersRoundId === game.roundId) return;
    for (const t of phaseTimers) clearTimeout(t);
    phaseTimers = [];
    phaseTimersRoundId = game.roundId;
    const rid = game.roundId;
    const at = (ms, fn) => {
        // +2ms so a timer that fires a hair early still lands after the boundary.
        const t = setTimeout(() => { if (game && game.roundId === rid) fn(); }, Math.max(0, ms - Date.now()) + 2);
        if (t.unref) t.unref();
        phaseTimers.push(t);
    };
    at(game.lockAtMs, () => { announcePhase(); });
    at(game.resultAtMs, () => { announcePhase(); });
    at(game.endsAtMs, () => { switchToNextRound().catch(e => console.error('Round switch error:', e.message)); });
}

// Starts the next round the moment the current one ends: it is decided in memory and announced at once,
// and stored in the database right after. Safe to call from the timer and the game loop together.
function switchToNextRound() {
    if (roundSwitchPromise) return roundSwitchPromise;
    const p = (async () => {
        if (!isMaster || !game) { pendingNewRound = null; return; }
        // A round that was announced earlier but could not be stored yet: finish storing it first.
        if (pendingNewRound) { await persistNewRound(); return; }
        if (Date.now() < game.endsAtMs) return;

        // Chain rounds back to back: the next round starts exactly where the last one ended, so a
        // slightly late tick never stretches a round beyond 30s. If the server was late by more than
        // 1.5s the new round starts now, so players still get a full 30s.
        const prevEndsAtMs = game.endsAtMs;
        const nowForStart = Date.now();
        const startedAtMs = (nowForStart >= prevEndsAtMs && nowForStart - prevEndsAtMs < 1500) ? prevEndsAtMs : nowForStart;
        const newVersion = Math.max(stateVersion + 1, game.stateVersion + 1);
        const sSeed = crypto.randomBytes(32).toString('hex');
        const sSeedHash = crypto.createHash('sha256').update(sSeed).digest('hex');

        const newRoundData = {
            roundId: `R-${startedAtMs}`,
            activeSlot: "active",
            status: "betting",
            startedAtMs,
            lockAtMs: startedAtMs + 20000,
            resultAtMs: startedAtMs + 25000,
            endsAtMs: startedAtMs + 30000,
            lockAtDate: new Date(startedAtMs + 20000),
            fencingEpoch: myFencingEpoch,
            stateVersion: newVersion,
            clientSeed: `CLIENT_${startedAtMs}`,
            serverSeed: sSeed,
            serverSeedHash: sSeedHash
        };

        pendingNewRound = newRoundData;
        hydrateGameState(newRoundData);
        const sentAtMs = Date.now();
        io.emit("round_started", {
            roundId: game.roundId,
            startedAtMs: game.startedAtMs,
            lockAtMs: game.lockAtMs,
            resultAtMs: game.resultAtMs,
            endsAtMs: game.endsAtMs,
            stateVersion: game.stateVersion,
            time: Math.max(0, Math.ceil((game.endsAtMs - sentAtMs) / 1000)),
            serverTimeMs: sentAtMs,
            status: game.status,
            bettingLocked: false,
            pools: { green: 0, purple: 0, blue: 0 },
            playersOnline: io.sockets.sockets.size
        });
        await persistNewRound();
    })();
    roundSwitchPromise = p;
    p.finally(() => { if (roundSwitchPromise === p) roundSwitchPromise = null; }).catch(() => {});
    return p;
}

// Stores the round players were already told about, and closes the previous one. Retried by the game loop
// until it succeeds. Bets that arrive meanwhile wait for this to finish.
async function persistNewRound() {
    const data = pendingNewRound;
    if (!data) return true;
    for (let attempt = 1; attempt <= 3; attempt++) {
        if (!isMaster) { pendingNewRound = null; return false; } // the new master recovers from the database
        if (process.env.NODE_ENV === 'test' && process.env.ALLOW_TEST_HOOKS === 'true' && process.env.TEST_NEW_ROUND_SAVE_DELAY_MS) {
            await new Promise(resolve => setTimeout(resolve, Number(process.env.TEST_NEW_ROUND_SAVE_DELAY_MS) || 0));
        }
        const session = await mongoose.startSession();
        try {
            await session.withTransaction(async () => {
                await verifyMasterControlWrite(session);
                // An earlier attempt may already have committed this round.
                if (await ActiveRound.findOne({ roundId: data.roundId }).select('_id').session(session)) return;
                const existingActive = await ActiveRound.findOne({ activeSlot: "active" }).session(session);
                if (existingActive) {
                    await ActiveRound.updateOne({ _id: existingActive._id }, { $unset: { activeSlot: 1 }, $set: { status: "completed", fencingEpoch: myFencingEpoch } }).session(session);
                }
                await ActiveRound.create([data], { session });
            });
            pendingNewRound = null;
            return true;
        } catch (e) {
            console.error(`New round creation error (attempt ${attempt}):`, e.message);
            await new Promise(resolve => setTimeout(resolve, 250));
        } finally {
            session.endSession();
        }
    }
    return false; // pendingNewRound stays set; the game loop retries on its next tick
}

async function recoverOrInitializeActiveRound() {
    const session = await mongoose.startSession();
    let capturedRound = null;
    let isNew = false;
    try {
        await session.withTransaction(async () => {
            await verifyMasterControlWrite(session);

            let activeRound = await ActiveRound.findOne({ activeSlot: "active" }).session(session);

            if (activeRound) {
                capturedRound = activeRound;
            } else {
                const startedAtMs = Date.now();
                const newVersion = Math.max(stateVersion + 1, 1);
                const sSeed = crypto.randomBytes(32).toString('hex');
                const sSeedHash = crypto.createHash('sha256').update(sSeed).digest('hex');

                const newRoundData = {
                    roundId: `R-${startedAtMs}`,
                    activeSlot: "active",
                    status: "betting",
                    startedAtMs,
                    lockAtMs: startedAtMs + 20000,
                    resultAtMs: startedAtMs + 25000,
                    endsAtMs: startedAtMs + 30000,
                    lockAtDate: new Date(startedAtMs + 20000),
                    fencingEpoch: myFencingEpoch,
                    stateVersion: newVersion,
                    clientSeed: `CLIENT_${startedAtMs}`,
                    serverSeed: sSeed,
                    serverSeedHash: sSeedHash
                };

                const created = await ActiveRound.create([newRoundData], { session });
                capturedRound = created[0];
                isNew = true;
            }
        });

        // POST-COMMIT STATE UPDATE
        if (capturedRound) {
            hydrateGameState(capturedRound);
            await broadcastInvalidation('pool', game.roundId);
            await broadcastInvalidation('history');
            if (isNew) {
                console.log(`🆕 Initialized ActiveRound: ${game.roundId}`);
            } else {
                console.log(`🔄 Recovered ActiveRound: ${game.roundId} (Status: ${game.status})`);
            }
            io.emit("round_started", {
                roundId: game.roundId,
                startedAtMs: game.startedAtMs,
                lockAtMs: game.lockAtMs,
                resultAtMs: game.resultAtMs,
                endsAtMs: game.endsAtMs,
                stateVersion: game.stateVersion,
                time: game.time,
                status: game.status,
                bettingLocked: game.bettingLocked,
                pools: { green: 0, purple: 0, blue: 0 },
                playersOnline: io.sockets.sockets.size
            });
        }
    } catch (e) {
        console.error("❌ Recovery Error:", e.message);
        isMaster = false;
        throw e;
    } finally {
        session.endSession();
    }
}

// Live pool totals. /bet adds each committed stake to the Redis hash
// pools:{roundId}, so a read is one HGETALL however busy the round is. Before,
// every read after every bet added up the round's bets again in MongoDB, several
// times a second. A MongoDB count, taken at most every 5 seconds per round, is
// kept as a floor in case an increment was lost (Redis restarted, or timed out
// on a bet). Neither source can include a bet that was not committed, so each
// colour shows the larger of the two. Without Redis the totals come from MongoDB
// on every read, as before.
const POOL_FLOOR_MS = 5000;
const poolFloors = new Map(); // roundId -> { at, kobo, pending }

async function mongoPoolTotalsKobo(roundId) {
    const agg = await Bet.aggregate([
        { $match: { roundId } },
        { $group: { _id: { $toLower: "$color" }, total: { $sum: "$amount" } } }
    ]).read('primary');
    const kobo = { green: 0, purple: 0, blue: 0 };
    for (const item of agg) {
        if (item._id && kobo[item._id] !== undefined) kobo[item._id] = item.total;
    }
    return kobo;
}

function poolFloorKobo(roundId) {
    let floor = poolFloors.get(roundId);
    if (!floor) {
        floor = { at: 0, kobo: null, pending: null };
        poolFloors.set(roundId, floor);
        for (const id of poolFloors.keys()) {
            if (poolFloors.size <= 5) break;
            if (id !== roundId) poolFloors.delete(id);
        }
    }
    if (!floor.pending && Date.now() - floor.at >= POOL_FLOOR_MS) {
        floor.pending = mongoPoolTotalsKobo(roundId)
            .then(kobo => { floor.kobo = kobo; return kobo; }, () => floor.kobo)
            .finally(() => { floor.at = Date.now(); floor.pending = null; });
    }
    // A round's first read waits for its first count; later reads use the last one.
    return floor.kobo || floor.pending;
}

async function livePoolTotalsKobo(roundId) {
    const floorRead = poolFloorKobo(roundId);
    let hash = null;
    if (pubClient.isReady) {
        try { hash = await withTimeout(pubClient.hGetAll(`pools:${roundId}`), 1000, 'Redis HGETALL'); }
        catch (e) { hash = null; }
    }
    if (!hash) return mongoPoolTotalsKobo(roundId);
    const floor = (await floorRead) || {};
    const kobo = {};
    for (const c of ['green', 'purple', 'blue']) kobo[c] = Math.max(Number(hash[c]) || 0, floor[c] || 0);
    return kobo;
}

async function getRedisPools(roundId) {
    const readStartTimestamp = Date.now();
    const cacheExpiresAt = readStartTimestamp + ROUND_CACHE_TTL;
    const genBefore = poolGenerations[roundId] || 0;

    if (poolCache[roundId] && poolCache[roundId].generation === genBefore) {
        if (Date.now() < poolCache[roundId].cacheExpiresAt) {
            return poolCache[roundId].pools;
        }
    }

    const poolsKobo = await livePoolTotalsKobo(roundId);

    const queryCompletionTimestamp = Date.now();
    const genAfter = poolGenerations[roundId] || 0;

    const pools = {
        green: poolsKobo.green / 100,
        purple: poolsKobo.purple / 100,
        blue: poolsKobo.blue / 100
    };

    if (genBefore === genAfter && queryCompletionTimestamp - readStartTimestamp <= ROUND_CACHE_TTL) {
        poolCache[roundId] = {
            pools,
            timestamp: readStartTimestamp,
            cacheExpiresAt,
            generation: genAfter
        };
    }

    return pools;
}

async function getCachedHistoricalRounds() {
    const readStartTimestamp = Date.now();
    const cacheExpiresAt = readStartTimestamp + ROUND_CACHE_TTL;
    const genBefore = historyGeneration;

    if (historicalRoundCache.data && historicalRoundCache.generation === genBefore) {
        if (Date.now() < historicalRoundCache.timestamp + ROUND_CACHE_TTL) {
            return historicalRoundCache.data;
        }
    }

    const rounds = await Round.find({ settledAt: { $exists: true } }).sort({ createdAt: -1 }).limit(20).read('primary');
    const queryCompletionTimestamp = Date.now();
    const genAfter = historyGeneration;

    if (genBefore === genAfter && queryCompletionTimestamp - readStartTimestamp <= ROUND_CACHE_TTL) {
        historicalRoundCache = {
            data: rounds,
            timestamp: readStartTimestamp,
            cacheExpiresAt,
            generation: genAfter
        };
    }

    return rounds;
}

async function getFullGameResponse(fast = false) {
    if (!game) return { serverTimeMs: Date.now(), pools: { green: 0, purple: 0, blue: 0 }, playersOnline: io.sockets.sockets.size };
    // Phase announcements (lock / reveal) must never wait for a database read: betting is closed by then,
    // so the last known pools are final. Normal updates still read the pools as before.
    const pools = (fast && poolCache[game.roundId]) ? poolCache[game.roundId].pools : await getRedisPools(game.roundId);
    const playersOnline = io.sockets.sockets.size;
    const { forcedWinner, forcedBy, hashEmitted, ...sanitized } = game;

    if (game.status === "betting" || game.status === "locked") {
        delete sanitized.serverSeed;
    }

    // "time" is computed from the authoritative end timestamp at the moment of sending (same clock
    // reading as serverTimeMs), never taken from the last tick, which can be up to 200ms old.
    const sentAtMs = Date.now();
    return {
        ...sanitized,
        time: Math.max(0, Math.ceil((game.endsAtMs - sentAtMs) / 1000)),
        serverTimeMs: sentAtMs,
        pools,
        playersOnline
    };
}

// Public view: the winner is only visible once the result phase starts,
// and house-risk / admin-override fields are never sent to players.
async function getGameResponse(fast = false) {
    const full = await getFullGameResponse(fast);
    const { riskSnapshot, isForced, forcedAt, forcedReason, ...publicView } = full;
    // The phase players see follows the authoritative timestamps in memory, so a slow database
    // write for a transition can never delay the lock (10s left) or the reveal (5s left).
    const nowMs = Date.now();
    if (publicView.status === 'betting' && typeof publicView.lockAtMs === 'number' && nowMs >= publicView.lockAtMs) {
        publicView.status = 'locked';
    }
    if (publicView.status !== 'result' && typeof publicView.resultAtMs === 'number' && typeof publicView.endsAtMs === 'number'
        && nowMs >= publicView.resultAtMs && nowMs < publicView.endsAtMs && publicView.winner) {
        publicView.status = 'result'; // the winner is only ever revealed together with this status
    }
    if (publicView.status !== 'betting') publicView.bettingLocked = true;
    if (publicView.status !== 'result') delete publicView.winner;
    return publicView;
}

async function getAdminAnalytics() {
    if (!game) return { pools: { green: 0, purple: 0, blue: 0 }, liabilities: { green: 0, purple: 0, blue: 0 }, exposure: { green: 0, purple: 0, blue: 0 }, totalPoolKobo: 0 };
    const pools = await getRedisPools(game.roundId);
    const greenKobo = Math.floor(pools.green * 100);
    const purpleKobo = Math.floor(pools.purple * 100);
    const blueKobo = Math.floor(pools.blue * 100);
    const totalPool = greenKobo + purpleKobo + blueKobo;

    const liabilities = {
        green: greenKobo * multipliers.green,
        purple: purpleKobo * multipliers.purple,
        blue: blueKobo * multipliers.blue
    };

    const exposure = {
        green: liabilities.green - totalPool,
        purple: liabilities.purple - totalPool,
        blue: liabilities.blue - totalPool
    };

    return { pools, liabilities, exposure, totalPoolKobo: totalPool };
}

// Only one settlement attempt per round may run at a time; later callers share it. finalizeRound itself is
// idempotent (Round guard + per-bet settled flags), so a retry after a failure can never pay twice.
const settlementInFlight = new Map();
function settleRound(override = null) {
    const key = override ? override.roundId : (game && game.roundId);
    if (!key) return Promise.resolve();
    if (settlementInFlight.has(key)) return settlementInFlight.get(key);
    const p = finalizeRound(override).finally(() => settlementInFlight.delete(key));
    settlementInFlight.set(key, p);
    return p;
}

async function finalizeRound(override = null) {
    // override = { roundId, winner, snap } is used to settle a round that was missed earlier.
    const roundId = override ? override.roundId : game.roundId;
    const winner = override ? override.winner : game.winner;
    // The live "game" object is replaced when the next round starts; settle from a snapshot.
    const gameSnap = override ? override.snap : structuredClone(game);
    const session = await mongoose.startSession();
    const settledEvents = [];
    const pendingNotifications = [];
    const bonusStakes = new Map(); // userId -> { total, colors:Set }
    let newlyFinalized = false;
    try {
        await session.withTransaction(async () => {
            settledEvents.length = 0;
            pendingNotifications.length = 0;
            newlyFinalized = false;
            await verifyMasterControlWrite(session);
            // Find the round whether or not it still holds the active slot. Before, a round that had
            // already moved on without being settled was silently skipped and its bets stayed unsettled forever.
            const activeRound = await ActiveRound.findOne({ roundId }).session(session);
            if (!activeRound) return; // unknown round

            if (await Round.findOne({ roundId }).session(session)) return; // already settled

            // A round settled during its processing window is still the live round: the game loop closes it
            // at its end time. Only rounds that are already over are closed here.
            if (override || Date.now() >= activeRound.endsAtMs) {
                await ActiveRound.updateOne({ _id: activeRound._id }, { $unset: { activeSlot: 1 }, $set: { status: "completed", fencingEpoch: myFencingEpoch } }).session(session);
            }

            const colorStats = {
                green: { players: 0, amount: 0 },
                purple: { players: 0, amount: 0 },
                blue: { players: 0, amount: 0 }
            };
            let totalBetsKobo = 0;
            let totalPayoutKobo = 0;
            // Stakes paid from free-bet balances. They count in the pool like any
            // other stake, but they are not money the house took in.
            let freeBetStakeKobo = 0;

            const winningPlayers = [];
            const losingPlayers = [];
            // Settlement events are emitted only after the Mongo transaction
            // commits, so the client never sees WON/LOST before the database
            // has actually stored the result.

            // The round's bets are settled in a handful of grouped writes, not several
            // round trips per bet, so a round with thousands of bets still commits in a
            // second or two, before its reveal. The outcome is exactly what settling the
            // bets one at a time, in order, used to give.
            const bets = await Bet.find({ roundId }).session(session).lean();
            bonusStakes.clear(); // reset on every attempt of the transaction
            const betWrites = [];
            const stakeRecordWrites = [];
            const winsByUser = new Map();       // userId -> { payout, freeWinnings, wins }
            const winningBets = [];             // { bet, payoutKobo, event }, in bet order
            const cashStakesByUser = new Map(); // userId -> [kobo, ...], in bet order
            for (const bet of bets) {
                const color = bet.color.toLowerCase();
                if (colorStats[color]) {
                    colorStats[color].players += 1;
                    colorStats[color].amount += bet.amount;
                }
                totalBetsKobo += bet.amount;
                if (bet.isFreeBet) freeBetStakeKobo += bet.amount;

                if (bet.settled) {
                    if (bet.result === 'WON') {
                        totalPayoutKobo += bet.payout;
                        winningPlayers.push({ username: bet.username, userId: bet.userId, betAmount: bet.amount, winningAmount: bet.payout });
                    } else {
                        losingPlayers.push({ username: bet.username, userId: bet.userId, color: bet.color, betAmount: bet.amount });
                    }
                    continue;
                }

                const isWinner = color === winner.toLowerCase();
                // A free bet pays the winnings only. Its stake came out of the
                // free-bet balance, not money the player deposited, so it is not
                // handed back: ₦1,000 on blue pays ₦4,000, not ₦5,000. The player
                // was told this when the free bet was granted.
                const grossKobo = isWinner ? bet.amount * multipliers[winner] : 0;
                const payoutKobo = isWinner && bet.isFreeBet ? grossKobo - bet.amount : grossKobo;
                totalPayoutKobo += payoutKobo;
                const result = isWinner ? "WON" : "LOST";

                betWrites.push({ updateOne: { filter: { _id: bet._id }, update: { $set: { settled: true, result, payout: payoutKobo } } } });
                if (bet.transactionId) {
                    stakeRecordWrites.push({ updateOne: { filter: { _id: bet.transactionId }, update: { $set: { status: 'success', winningColor: winner, payout: payoutKobo } } } });
                }

                // Queue the authoritative result for emission after the transaction
                // commits. The mapped amount/payout are in Naira. A winner's balance is
                // filled in below, once the wins have been paid.
                const event = {
                    bet: mapBet({ ...bet, isFreeBet: bet.isFreeBet === true, settled: true, result, payout: payoutKobo }),
                    userId: bet.userId,
                    balance: null,
                    payout: payoutKobo / 100,
                    color: bet.color,
                    result
                };
                settledEvents.push(event);

                // Collect stakes; bonus progress is applied once per player per round after the loop.
                // A free stake is not the player's money, so it counts toward neither bonus
                // wagering nor the withdrawal turnover. Its colour still counts as backed, so a
                // free bet cannot be used to hedge a cash bet that is earning bonus progress.
                if (!bonusStakes.has(bet.userId)) bonusStakes.set(bet.userId, { total: 0, colors: new Set() });
                const stakeInfo = bonusStakes.get(bet.userId);
                if (!bet.isFreeBet) stakeInfo.total += bet.amount;
                stakeInfo.colors.add(color);

                if (isWinner) {
                    // Paid below, all of a player's wins this round in one write.
                    const won = winsByUser.get(bet.userId) || { payout: 0, freeWinnings: 0, wins: 0 };
                    won.payout += payoutKobo;
                    won.wins += 1;
                    if (bet.isFreeBet) won.freeWinnings += payoutKobo;
                    winsByUser.set(bet.userId, won);
                    winningBets.push({ bet, payoutKobo, event });
                    winningPlayers.push({ username: bet.username, userId: bet.userId, betAmount: bet.amount, winningAmount: payoutKobo });
                    // No "You Won" notification. The game screen shows the result, and
                    // My Bets and the bet history in Me keep it; the notification centre
                    // is for deposits, withdrawals, messages and rewards. It was also one
                    // Firestore write per bet, every round.
                } else {
                    losingPlayers.push({ username: bet.username, userId: bet.userId, color: bet.color, betAmount: bet.amount });
                }

                // Phase 2: Referral Gameplay Tracking. Only cash stakes count toward the
                // gameplay requirement: a free stake is not the player's money, and
                // counting it would let the free bet from one referral qualify the next.
                if (!bet.isFreeBet) {
                    if (!cashStakesByUser.has(bet.userId)) cashStakesByUser.set(bet.userId, []);
                    cashStakesByUser.get(bet.userId).push(bet.amount);
                }
            }

            if (betWrites.length) await Bet.bulkWrite(betWrites, { session, ordered: true });
            if (stakeRecordWrites.length) await Transaction.bulkWrite(stakeRecordWrites, { session, ordered: true });

            if (winsByUser.size) {
                const userWrites = [];
                for (const [userId, won] of winsByUser) {
                    const winInc = { balance: won.payout, "stats.totalWins": won.wins };
                    if (won.freeWinnings > 0) winInc.totalFreeBetWinnings = won.freeWinnings;
                    userWrites.push({ updateOne: { filter: { userId }, update: { $inc: winInc } } });
                }
                await User.bulkWrite(userWrites, { session, ordered: true });

                // Each win record, and each winner's balance_update, carries the balance
                // just after that win, as when wins were paid one at a time: the balance
                // now, less the player's wins that come after it in this round.
                const balanceNow = new Map();
                const paid = await User.find({ userId: { $in: Array.from(winsByUser.keys()) } }).select('userId balance').session(session).lean();
                for (const u of paid) balanceNow.set(u.userId, u.balance);
                const stillToCome = new Map(Array.from(winsByUser, ([userId, won]) => [userId, won.payout]));
                const winRecords = [];
                for (const { bet, payoutKobo, event } of winningBets) {
                    const later = stillToCome.get(bet.userId) - payoutKobo;
                    stillToCome.set(bet.userId, later);
                    let balanceAfter = 0;
                    if (balanceNow.has(bet.userId)) {
                        balanceAfter = balanceNow.get(bet.userId) - later;
                        event.balance = balanceAfter / 100;
                    }
                    winRecords.push({
                        userId: bet.userId,
                        username: bet.username || "User",
                        type: 'win',
                        amount: bet.amount,
                        payout: payoutKobo,
                        isFreeBet: bet.isFreeBet === true,
                        status: 'success',
                        roundId,
                        winningColor: winner,
                        userColor: bet.color,
                        balanceAfter
                    });
                }
                await Transaction.insertMany(winRecords, { session, ordered: true });
            }

            // Phase 3: a player's cash stakes are added in bet order and stop counting
            // at the one that meets the requirement, which qualifies the referral and
            // grants both free bets in this same transaction (qualifyReferral). While
            // the programme is switched off (referral_enabled), the progress still
            // counts but nobody qualifies; the first cash bet after it is back on
            // completes it.
            if (cashStakesByUser.size) {
                const referrals = await ReferralHistory.find({ referredUserId: { $in: Array.from(cashStakesByUser.keys()) }, status: 'FIRST_DEPOSIT_COMPLETED' }).session(session);
                if (referrals.length) {
                    // Read by the same rule as deposit crediting and the referral
                    // screen, so a setting typed by hand is understood the same way
                    // in all three (utils/referralConfig.js).
                    const requiredGameplay = await gameplayRequirement(session);
                    let enabled = null;
                    for (const referral of referrals) {
                        let qualifies = false;
                        for (const kobo of cashStakesByUser.get(referral.referredUserId) || []) {
                            referral.wagerVolume += kobo;
                            if (referral.wagerVolume >= requiredGameplay) {
                                if (enabled === null) enabled = await referralsEnabled(session);
                                if (enabled) { qualifies = true; break; }
                            }
                        }
                        if (qualifies) await qualifyReferral(referral, session, pendingNotifications);
                        else await referral.save({ session });
                    }
                }
            }

            // Bonus wagering progress is applied after the commit (below), so a problem in a
            // secondary feature can never block payouts.

            // Profit is cash in minus cash out. A free stake was granted, not paid in,
            // so it is left out of what the house took; a winning free bet's winnings
            // are real money out and stay in totalPayout.
            const cashStakesKobo = totalBetsKobo - freeBetStakeKobo;
            const houseProfitKobo = cashStakesKobo - totalPayoutKobo;
            const houseEdge = cashStakesKobo > 0 ? (houseProfitKobo / cashStakesKobo) * 100 : 0;
            gameSnap.timeline.completedAt = new Date();

            await Round.create([{
                ...gameSnap,
                winningColor: winner,
                totalPool: totalBetsKobo,
                greenPool: colorStats.green.amount,
                purplePool: colorStats.purple.amount,
                bluePool: colorStats.blue.amount,
                totalBets: totalBetsKobo,
                totalPayout: totalPayoutKobo,
                freeBetStake: freeBetStakeKobo,
                houseProfit: houseProfitKobo,
                houseEdge: houseEdge,
                isForced: gameSnap.isForced || false,
                playerCount: bets.length,
                colorStats,
                winningPlayers,
                losingPlayers,
                timeline: gameSnap.timeline,
                riskSnapshot: gameSnap.riskSnapshot,
                settlementMasterId: INSTANCE_ID,
                settlementEpoch: myFencingEpoch,
                settledAt: new Date(),
                runId: process.env.TEST_RUN_ID || roundId,
                timestamp: new Date()
            }], { session });
            newlyFinalized = true;
        });

        // A previous attempt may already have committed this round. Treat that
        // as success without emitting duplicate settlement events.
        if (!newlyFinalized) {
            const existingRound = await Round.findOne({ roundId }).select('_id').lean();
            return !!existingRound;
        }

        // Settlement may finish early (9-6s window); nothing is shown to players before the reveal time.
        if (!override && gameSnap && typeof gameSnap.resultAtMs === 'number') {
            const waitMs = gameSnap.resultAtMs - Date.now();
            if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
        }

        await broadcastInvalidation('pool', roundId);
        await broadcastInvalidation('history');

        // The database transaction is committed at this point. Only now may
        // clients see the result or receive authoritative wallet updates.
        if (!override) io.emit("round_result", { winner, roundId });
        for (const event of settledEvents) {
            // Each player hears about their own bets only. Everyone else's feed shows
            // the result from round_result (apps from this release) or from the
            // refresh that transaction_update starts (older installs).
            io.to(event.userId).emit("bet_settled", event.bet);

            if (event.result === "WON" && event.balance != null) {
                io.to(event.userId).emit("balance_update", {
                    balance: event.balance,
                    roundId,
                    color: event.color,
                    payout: event.payout,
                    result: event.result
                });
            }
        }

        // Bonus wagering progress: best effort, counted once per player per round. Backing several
        // colours in one round is hedging, so it does not count toward bonus requirements.
        // Everyone's progress is saved together: player by player it took over a minute
        // in a round of 2,000 players. It is saved before the round's notifications go
        // out, so it never waits behind thousands of them for a database connection.
        const roundStakes = new Map();
        for (const [stakeUserId, info] of bonusStakes) {
            if (info.total <= 0) continue; // free bets only: nothing of the player's own was staked
            roundStakes.set(stakeUserId, { fullStake: info.total, bonusStake: info.colors.size > 1 ? 0 : info.total });
        }
        if (roundStakes.size) {
            try {
                await updateBonusProgressForRound(io, roundStakes);
            } catch (bonusErr) { console.error('Bonus progress update failed for round', roundId, bonusErr.message); }
        }

        // Notifications for any referral free bets granted in this round go out only
        // now that the payout is committed. Bets themselves send none.
        for (const n of pendingNotifications) createNotification(io, n);

        // The round's records are committed: its players re-read their bets and
        // history. Installs from before this release also refresh their feed and top
        // wins on this message, so they get it whether or not they bet. Sent to
        // everyone, it had every phone download four lists at the same moment.
        io.to(LEGACY_FEED_ROOM).emit("transaction_update");
        const bettors = Array.from(bonusStakes.keys());
        if (bettors.length) io.to(bettors).except(LEGACY_FEED_ROOM).emit("transaction_update");
        adminIo.emit("stats_update");
        adminIo.emit("transaction_update");
        adminIo.emit("round_history_update");
    } catch (e) { console.error("❌ Finalize Error:", e.message); } finally { session.endSession(); }
}

    // Settles any round whose bets were left unsettled (a failed settlement, restart or master change
    // during the result window). Nothing retried these before, so those bets stayed stuck forever.
    let recoveryTickCounter = 0;
    let unsettledRecoveryRunning = false;
    async function recoverUnsettledRounds() {
        if (unsettledRecoveryRunning || !isMaster || !game) return;
        unsettledRecoveryRunning = true;
        try {
            // A round lasts 30s, so a bet older than 35s belongs to a round that has already ended.
            const cutoff = new Date(Date.now() - 35000);
            const roundIds = await Bet.distinct('roundId', { settled: false, time: { $lt: cutoff } });
            for (const rid of roundIds) {
                if (!rid || rid === game.roundId) continue;
                if (await Round.findOne({ roundId: rid }).select('_id').lean()) continue;
                const ar = await ActiveRound.findOne({ roundId: rid }).lean();
                if (!ar) { console.error(`[RECOVERY] Round ${rid} has unsettled bets but no round record to settle from`); continue; }
                let recWinner = ar.winner;
                if (!recWinner) {
                    // Same provably fair formula the live game uses.
                    const h = crypto.createHash('sha256').update(`${ar.serverSeed}:${ar.clientSeed}:${ar.roundId}`).digest('hex');
                    const num = parseInt(h.substring(0, 8), 16) / 0xffffffff;
                    recWinner = num < 0.485 ? "green" : (num < 0.808 ? "purple" : "blue");
                }
                console.warn(`[RECOVERY] Settling missed round ${rid} (winner ${recWinner})`);
                // Through settleRound so it never runs alongside a normal settlement of the same round.
                await settleRound({
                    roundId: rid,
                    winner: recWinner,
                    snap: {
                        roundId: ar.roundId, status: 'completed', winner: recWinner,
                        startedAtMs: ar.startedAtMs, lockAtMs: ar.lockAtMs, resultAtMs: ar.resultAtMs, endsAtMs: ar.endsAtMs,
                        stateVersion: ar.stateVersion, serverSeed: ar.serverSeed, serverSeedHash: ar.serverSeedHash, clientSeed: ar.clientSeed,
                        isForced: false, forcedWinner: null, forcedBy: null, riskSnapshot: null,
                        timeline: { startedAt: new Date(ar.startedAtMs), lockedAt: new Date(ar.lockAtMs), resultAt: new Date(ar.resultAtMs), completedAt: null }
                    }
                });
            }
        } catch (e) {
            console.error('[RECOVERY] Unsettled round check failed:', e.message);
        } finally {
            unsettledRecoveryRunning = false;
        }
    }

    function startGameLoop() {
        let tickBusy = false;
        let lastEffKey = null;      // last phase announced to players (round + phase)
        let lastBroadcastKey = null;
        let lastBroadcastMs = 0;
        let lastRecoveryMs = 0;
        setInterval(async () => {
            if (tickBusy) return; // never let two ticks run at once
            tickBusy = true;
            try {
            if (!isMaster || !game) return;

            const now = Date.now();
            game.time = Math.max(0, Math.ceil((game.endsAtMs - now) / 1000));
            if (now - lastRecoveryMs >= 5000) { lastRecoveryMs = now; recoverUnsettledRounds(); }

            // Announce each phase change at its exact authoritative timestamp. The database writes for the
            // transition follow, but players are never kept waiting for them.
            const announcedBefore = lastAnnouncedKey;
            await announcePhase();
            if (lastAnnouncedKey !== announcedBefore) lastBroadcastMs = Date.now();

            if (!game.hashEmitted && game.serverSeedHash) {
                game.hashEmitted = true;
                io.emit("round_hash", { hash: game.serverSeedHash });
            }

            if (now >= game.lockAtMs && game.status === "betting") {
                const session = await mongoose.startSession();
                let updatedActiveRound = null;
                let postCommitRiskSnapshot = null;
                try {
                    const analytics = await getAdminAnalytics();
                    postCommitRiskSnapshot = {
                        green: analytics.exposure.green,
                        purple: analytics.exposure.purple,
                        blue: analytics.exposure.blue
                    };

                    await session.withTransaction(async () => {
                        await verifyMasterControlWrite(session);
                        const activeRound = await ActiveRound.findOne({ activeSlot: "active" }).session(session);
                        if (!activeRound || activeRound.status !== "betting") throw new Error("Invalid state");

                        activeRound.status = "locked";
                        activeRound.stateVersion++;
                        activeRound.fencingEpoch = myFencingEpoch;

                        if (game.forcedWinner) {
                            activeRound.winner = game.forcedWinner;
                        } else {
                            const combined = `${activeRound.serverSeed}:${activeRound.clientSeed}:${activeRound.roundId}`;
                            const hash = crypto.createHash('sha256').update(combined).digest('hex');
                            const num = parseInt(hash.substring(0, 8), 16) / 0xffffffff;
                            activeRound.winner = num < 0.485 ? "green" : (num < 0.808 ? "purple" : "blue");
                        }

                        await activeRound.save({ session });
                        updatedActiveRound = activeRound;
                    });

                    if (updatedActiveRound) {
                        hydrateGameState(updatedActiveRound);
                        game.timeline.lockedAt = new Date(updatedActiveRound.lockAtMs);
                        game.isForced = !!game.forcedWinner;
                        game.forcedWinner = null;
                        game.forcedBy = null;
                        game.riskSnapshot = postCommitRiskSnapshot;
                        // Result processing happens in the 9-6s window. A short grace lets any bet that was already
                        // in flight at the lock finish writing. Players see nothing until the 5s reveal.
                        // Settle THIS round. Without the round check, a round switch within these 2s (e.g. a
                        // master catching up after a lease gap) made this settle the NEW round instead,
                        // leaving the old round's bets PENDING until the recovery sweep picked them up.
                        const lockedRoundId = updatedActiveRound.roundId;
                        setTimeout(() => {
                            if (!game || game.roundId !== lockedRoundId) return; // the result phase settles it
                            settleRound().catch(e => console.error("Early settlement error:", e.message));
                        }, 2000);
                    }
                } catch (e) {
                    console.error("Lock transition error:", e.message);
                } finally {
                    session.endSession();
                }
            }

            if (now >= game.resultAtMs && game.status === "locked") {
                const session = await mongoose.startSession();
                let updatedActiveRound = null;
                try {
                    await session.withTransaction(async () => {
                        await verifyMasterControlWrite(session);
                        const activeRound = await ActiveRound.findOne({ activeSlot: "active" }).session(session);
                        if (!activeRound || activeRound.status !== "locked") throw new Error("Invalid state");

                        activeRound.status = "result";
                        activeRound.stateVersion++;
                        activeRound.fencingEpoch = myFencingEpoch;
                        await activeRound.save({ session });
                        updatedActiveRound = activeRound;
                    });

                    if (updatedActiveRound) {
                        hydrateGameState(updatedActiveRound);
                        game.timeline.resultAt = new Date(updatedActiveRound.resultAtMs);
                        // finalizeRound emits the result only after wallet and bet settlement commits.
                        // It runs in the background so a slow settlement cannot freeze the countdown.
                        settleRound().catch(e => console.error("Settlement error:", e.message));
                    }
                } catch (e) {
                    console.error("Result transition error:", e.message);
                } finally {
                    session.endSession();
                }
            }

            // Round end: the next round is announced at once from memory and stored right after. The phase timer
            // normally does this at the exact end time; the loop is the fallback and retries an unsaved round.
            if (pendingNewRound || now >= game.endsAtMs) {
                try { await switchToNextRound(); } catch (e) { console.error("New round creation error:", e.message); }
            }

        const bcastKey = `${game.roundId}:${game.status}`;
        const doBroadcast = bcastKey !== lastBroadcastKey || Date.now() - lastBroadcastMs >= 1000;
        if (doBroadcast) {
            lastBroadcastKey = bcastKey;
            lastBroadcastMs = Date.now();
            await pubClient.publish('game_state_updates', JSON.stringify(game));
        }
        const response = await getGameResponse();
        if (doBroadcast) io.emit("game_update", response);

        const analytics = await getAdminAnalytics();
        const adminResponse = await getFullGameResponse();
        if (doBroadcast) adminIo.emit("admin_game_update", { ...adminResponse, ...analytics, forcedWinner: game.forcedWinner });
            } catch (tickErr) {
                console.error('Game loop tick error:', tickErr.message);
            } finally {
                tickBusy = false;
            }
    }, 200);
}

// =======================
// UTILS & MAPPING
// =======================

const mapBet = b => {
    const o = b.toObject ? b.toObject() : b;
    return { ...o, id: o._id, amount: o.amount / 100, payout: o.payout / 100 };
};

const mapTx = t => {
    const o = t.toObject ? t.toObject() : t;
    let amount = Math.abs(o.amount || 0) / 100;
    let payout = (o.payout || 0) / 100;
    if (o.type === 'win' && (payout === 0 || !o.payout) && amount > 0) {
        const color = (o.userColor || o.winningColor || 'green').toLowerCase();
        const mult = multipliers[color] || 2;
        payout = amount * mult;
    }
    let username = o.username || "User";
    if (username.includes('@')) username = username.split('@')[0];
    return {
        ...o,
        id: o._id,
        amount: amount,
        payout: payout,
        // A free bet's payout is all winnings: its stake was never the player's
        // money, so taking the stake off again would under-report the win.
        profit: o.isFreeBet ? payout : Math.max(0, payout - amount),
        color: o.userColor || o.winningColor || 'green',
        balanceAfter: (o.balanceAfter || 0) / 100,
        username: username
    };
};

// What every player may see of someone else's win, and nothing more: no balance,
// user id, reference or description. These are the fields the app's Top Wins card
// reads, in this release and every earlier one.
const mapPublicWin = o => {
    const t = mapTx(o);
    return {
        username: publicName(o.username, o.ownerEmail),
        color: t.color,
        amount: t.amount,
        payout: t.payout,
        profit: t.profit,
        isFreeBet: o.isFreeBet === true,
        createdAt: o.createdAt
    };
};

// =======================
// ROUTES
// =======================

app.use('/support', require('./routes/support'));
app.use('/referral', require('./routes/referrals'));
app.use('/bonuses', require('./routes/bonuses'));
app.use('/campaigns', require('./routes/campaigns'));



if (process.env.NODE_ENV === 'test' && process.env.ALLOW_TEST_HOOKS === 'true') {
    app.post('/test/redis-outage', async (req, res) => {
        const { action } = req.body;
        if (action === 'disconnect') {
            try { await pubClient.disconnect(); } catch (e) {}
            return res.json({ success: true, message: "Redis disconnected for test" });
        } else if (action === 'connect') {
            try { await pubClient.connect(); } catch (e) {}
            return res.json({ success: true, message: "Redis reconnected for test" });
        }
        res.status(400).json({ success: false });
    });

    app.post('/test/set-readiness', (req, res) => {
        const { sReady, gReady, fReady, serverReady: sr, gameReady: gr, financialReady: fr } = req.body;
        if (sr !== undefined) serverReady = sr;
        if (sReady !== undefined) serverReady = sReady;
        if (gr !== undefined) gameReady = gr;
        if (gReady !== undefined) gameReady = gReady;
        if (fr !== undefined) financialReady = fr;
        if (fReady !== undefined) financialReady = fReady;
        res.json({ success: true, serverReady, gameReady, financialReady });
    });

    app.post('/test/simulate-outage', async (req, res) => {
        const { type } = req.body;
        if (type === 'mongo') {
            serverReady = false;
            gameReady = false;
            financialReady = false;
        } else if (type === 'redis') {
            gameReady = false;
        } else if (type === 'master_lease_loss') {
            isMaster = false;
            gameReady = false;
            financialReady = false;
            try {
                await MasterControl.deleteOne({ key: "active_master" });
            } catch (e) {}
        }
        res.json({ success: true, serverReady, gameReady, financialReady });
    });

    app.post('/test/set-game-state', (req, res) => {
        const newState = req.body;
        if (newState) {
            game = { ...(game || {}), ...newState };
            if (newState.roundId) {
                ActiveRound.updateOne({ activeSlot: "active" }, { $set: { roundId: newState.roundId, status: newState.status || 'betting' } }, { upsert: true }).catch(() => {});
            }
        }
        res.json({ success: true, game });
    });

    // Credits a deposit through creditSuccessfulDeposit, exactly as a payment
    // verified with Paystack is credited, without Paystack. Refuses anything but
    // colorpool_test on this machine, on top of the test-hook guard around it.
    app.post('/test/credit-deposit', async (req, res) => {
        if (mongoose.connection.name !== 'colorpool_test' || !['127.0.0.1', 'localhost'].includes(mongoose.connection.host)) {
            return res.status(403).json({ success: false, error: 'Only against colorpool_test on localhost' });
        }
        const { userId, amount, reference } = req.body || {};
        if (typeof userId !== 'string' || !userId || !Number.isSafeInteger(amount) || amount <= 0 || typeof reference !== 'string' || !reference) {
            return res.status(400).json({ success: false, error: 'userId, amount (kobo) and reference are required' });
        }
        try {
            const balance = await creditSuccessfulDeposit({ reference, userId, amount });
            res.json({ success: true, data: { balance } });
        } catch (e) {
            res.status(e.statusCode || 500).json({ success: false, error: e.message });
        }
    });
}

app.get('/health', (req, res) => {
    res.json({ success: true, serverReady: serverReady });
});

app.get('/ready', (req, res) => {
    const allReady = serverReady && gameReady && financialReady;
    const status = allReady ? 200 : 503;
    if (!allReady) {
        res.set('Retry-After', '2');
    }
    res.status(status).json({
        success: allReady,
        serverReady: serverReady,
        gameReady: gameReady,
        financialReady: financialReady
    });
});

// Which app builds may still play (utils/appVersion.js). The app asks when it
// starts and when it comes back to the screen; an install older than
// min_app_build shows an "Update required" screen instead of the game. Public,
// because the check runs before sign-in, and it says nothing about anyone. Read
// through a one-minute cache, so a change reaches phones within a minute.
app.get('/app-version', async (req, res) => {
    try {
        const data = await cachedPublicRead('app-version', 60000, async () => {
            const rows = await Config.find({ key: { $in: ['min_app_build', 'app_update_url'] } }).select('key value').lean();
            const setting = key => (rows.find(r => r.key === key) || {}).value;
            return appVersionPolicy(setting('min_app_build'), setting('app_update_url'));
        });
        res.json({ success: true, data });
    } catch (e) {
        res.status(500).json({ success: false, error: (console.error('[500]', e.message), 'Something went wrong. Please try again.') });
    }
});

app.get('/game-state', checkGameReadiness, verifyToken, async (req, res) => {
    try {
        const userId = req.user.uid;
        const requestedVersion = parseInt(req.query.lastStateVersion || req.headers['x-state-version'], 10);

        if (game && requestedVersion && game.stateVersion === requestedVersion && req.query.skipUser === 'true') {
            return res.json({ success: true, notModified: true, stateVersion: game.stateVersion, serverTimeMs: Date.now() });
        }

        // Attempt single authoritative projection query first (covers 99.9% of polling requests with zero extra queries)
        let liveUserDoc = await User.findOne({ userId }).select('balance lastBonusClaimTime freeBetBalance freeBetExpiresAt').lean().read('primary');

        if (!liveUserDoc) {
            // First-time user initialization path (atomic upsert + referral + welcome bonus)
            const referralCode = await generateReferralCode();
            let referredBy = null;

            const refCode = req.query.ref || (req.body && req.body.ref);
            // While the referral programme is switched off (referral_enabled) a code
            // is simply not applied: the player signs up as normal, and nobody is
            // told a referral has started. /referral/check says the same up front.
            if (refCode && await referralsEnabled()) {
                // read('primary'): this is the lookup that decides who gets
                // credited. A code minted moments ago may not have reached a
                // secondary, and a miss here is silent - the new player is
                // attributed to nobody and the inviter never learns why.
                const referrer = await User.findOne({ referralCode: refCode.toUpperCase() }).select('userId').lean().read('primary');
                if (referrer && referrer.userId !== userId) {
                    // The history row comes first. referredUserId is unique, so when
                    // the app's first calls race for the same new player only one can
                    // create it, and only that one counts the referral and tells the
                    // inviter. Counting first used to count the player once per
                    // racing call, and fail the others.
                    let attached = false;
                    try {
                        await ReferralHistory.create({
                            referrerId: referrer.userId,
                            referredUserId: userId,
                            // The name the referrer sees in their invite list, read off
                            // the verified token, not the request body. Same rule as
                            // Live Bets: a chosen username as it is, a name taken from
                            // the email address cut to two letters ("tu***"). This is
                            // the new player's very first call, which the app can make
                            // before their username has reached the token, so many
                            // rows get the shortened form.
                            referredUsername: publicName(req.user.name || req.user.email?.split('@')[0], req.user.email),
                            status: 'REGISTERED'
                        });
                        attached = true;
                    } catch (attachErr) {
                        if (attachErr.code !== 11000) throw attachErr;
                    }

                    if (attached) {
                        referredBy = referrer.userId;

                        await User.findOneAndUpdate(
                            { userId: referrer.userId },
                            { $inc: { totalReferrals: 1, pendingReferrals: 1 } }
                        );

                        createNotification(io, {
                            uid: referrer.userId,
                            title: 'New Referral Joined 👥',
                            body: 'A new user has registered using your referral code. They need to complete the qualification requirements before your referral reward becomes available.',
                            type: 'referral',
                            priority: 'normal',
                            category: 'social',
                            icon: 'person_add',
                            idempotencyKey: `ref_join_${userId}`
                        });
                    } else {
                        // Another call attached this player already, counted them and
                        // told the inviter. Record the inviter that call chose.
                        const existingReferral = await ReferralHistory.findOne({ referredUserId: userId }).select('referrerId').lean().read('primary');
                        referredBy = existingReferral ? existingReferral.referrerId : null;
                    }
                }
            }

            const newUserDoc = await User.findOneAndUpdate(
                { userId },
                {
                    $setOnInsert: {
                        userId,
                        email: req.user.email || "user@example.com",
                        referralCode,
                        referredBy,
                        balance: 0,
                        stats: { totalBets: 0, totalWins: 0 }
                    }
                },
                // includeResultMetadata, not rawResult: Mongoose 8 dropped rawResult
                // and ignores it without a word, so lastErrorObject was always missing,
                // this player never read as new, and no new player was ever given the
                // Welcome Bonus the bonus screen promises. Of several racing first
                // calls, only the one whose upsert inserted sees updatedExisting false.
                { upsert: true, returnDocument: 'after', includeResultMetadata: true }
            );

            if (newUserDoc.lastErrorObject && newUserDoc.lastErrorObject.updatedExisting === false) {
                await awardBonus(io, userId, 'WELCOME_BONUS');
                await invalidateUserProfile(userId);
            }

            liveUserDoc = await User.findOne({ userId }).select('balance lastBonusClaimTime freeBetBalance freeBetExpiresAt').lean().read('primary');
        }

        const profileMeta = await getUserProfileMetadata(userId);
        const currentBalance = liveUserDoc ? liveUserDoc.balance : 0;
        const canClaimBonus = !liveUserDoc || !liveUserDoc.lastBonusClaimTime || (new Date() - new Date(liveUserDoc.lastBonusClaimTime) > 86400000);

        const history = await getCachedHistoricalRounds();
        const response = await getGameResponse();
        // The free bet the game screen may offer. Zero and null once expired,
        // so the screen never shows a free bet the bet route would refuse.
        const freeBetKobo = liveFreeBetKobo(liveUserDoc);
        res.json({ success: true, data: { ...response, balance: currentBalance / 100, freeBetBalance: freeBetKobo / 100, freeBetExpiresAt: freeBetKobo > 0 ? liveUserDoc.freeBetExpiresAt : null, colorHistory: history.map(r => r.winner), playStreak: profileMeta.playStreak, canClaimBonus } });
    } catch (e) {
        console.error("Game-state error:", e);
        res.status(500).json({ success: false });
    }
});

app.post('/bet', checkGameReadiness, checkFinancialReadiness, strictLimiter, verifyToken, validate(schemas.bet), async (req, res) => {
    const { color, amount, idempotencyKey } = req.body;
    const kobo = Math.floor(amount * 100);
    // Opt-in only: a free bet is never inferred. Anything but an explicit true
    // is an ordinary bet from the cash balance, exactly as it was before free
    // bets existed - so every app build that predates them is unaffected.
    const useFreeBet = req.body.useFreeBet === true;

    // A round announced a moment ago may still be getting stored: the bet waits for it (a few hundred ms) instead of failing.
    if (roundSwitchPromise) {
        try { await Promise.race([roundSwitchPromise, new Promise(resolve => setTimeout(resolve, 6000))]); } catch (e) { /* the game loop reports it */ }
    }

    let targetRoundId = game ? game.roundId : null;
    if (!targetRoundId) {
        const activeDbRound = await ActiveRound.findOne({ activeSlot: "active", status: "betting" });
        if (activeDbRound) targetRoundId = activeDbRound.roundId;
    }
    if (!targetRoundId) return res.status(400).json({ success: false, error: "Game not ready" });

    // Pre-check idempotency before starting transaction
    if (idempotencyKey) {
        const existingTx = await Transaction.findOne({ userId: req.user.uid, idempotencyKey, type: 'bet' });
        if (existingTx) {
            if (existingTx.amount !== -kobo || existingTx.userColor !== color || Boolean(existingTx.isFreeBet) !== useFreeBet) {
                return res.status(409).json({ success: false, error: "Idempotency conflict: transaction parameters do not match original request" });
            }
            const user = await User.findOne({ userId: req.user.uid });
            return res.json({ success: true, data: { balance: (user?.balance || 0) / 100, freeBetBalance: liveFreeBetKobo(user) / 100 }, replayed: true });
        }
    }

    // Fast in-memory check to reject obviously late bets
    if (game && (game.status !== "betting" || game.bettingLocked || Date.now() >= game.lockAtMs)) {
        return res.status(400).json({ success: false, error: "Locked" });
    }

    const session = await mongoose.startSession();
    try {
        let bal = 0; let betObj = null; let actualRoundId = targetRoundId;
        let freeBetBal = 0;
        await session.withTransaction(async () => {
            // Secondary check within transaction scope for concurrent requests
            if (idempotencyKey) {
                const existingInTx = await Transaction.findOne({ userId: req.user.uid, idempotencyKey }).session(session);
                if (existingInTx) {
                    const u = await User.findOne({ userId: req.user.uid }).session(session);
                    bal = u.balance;
                    freeBetBal = liveFreeBetKobo(u);
                    actualRoundId = existingInTx.roundId;
                    return;
                }
            }

            // Enforce lock transactionally on the authoritative document using database time
            const activeRound = await ActiveRound.findOne({
                activeSlot: "active",
                status: "betting",
                $expr: { $gt: ["$lockAtDate", "$$NOW"] }
            }).session(session);

            if (!activeRound) {
                throw new Error("Locked");
            }
            actualRoundId = activeRound.roundId;

            let user;
            // A player on a break or self-excluded (utils/responsibleGaming.js)
            // matches neither update below. Part of the same filter, so it costs
            // nothing on the way; only a bet that fails reads why.
            const notOnBreak = responsibleGaming.playAllowedFilter(new Date());
            if (useFreeBet) {
                // Funded from the referral free bet; the cash balance is not
                // touched. The expiry is part of the update filter itself, so an
                // expired free bet can never be staked: a stale app, a replayed
                // request and a phone with its clock wound back all fail here the
                // same way, with no window between a check and the debit.
                user = await User.findOneAndUpdate(
                    { userId: req.user.uid, freeBetBalance: { $gte: kobo }, freeBetExpiresAt: { $gt: new Date() }, ...notOnBreak },
                    { $inc: { freeBetBalance: -kobo, "stats.totalBets": 1 } },
                    { session, new: true }
                );
                if (!user) throw new Error((await responsibleGaming.playBlockMessage(req.user.uid, new Date(), session)) || "Your free bet has expired or is less than this stake");
            } else {
                user = await User.findOneAndUpdate(
                    { userId: req.user.uid, balance: { $gte: kobo }, ...notOnBreak },
                    { $inc: { balance: -kobo, "stats.totalBets": 1 } },
                    { session, new: true }
                );
                if (!user) throw new Error((await responsibleGaming.playBlockMessage(req.user.uid, new Date(), session)) || "Insufficient funds");
            }
            bal = user.balance;
            freeBetBal = liveFreeBetKobo(user);
            // name is the display name off the verified ID token, set when the
            // player chose a username at sign-up. It is a signed claim, not
            // something the request body can set, so it is safe to show to other
            // players. Accounts made before sign-up asked for a name have only their
            // email: everyone sees this name in Live Bets, so publicName cuts an
            // email name to its first two letters.
            const username = publicName(req.user.name || req.user.email?.split('@')[0], req.user.email);
            const tx = await Transaction.create([{
                userId: req.user.uid,
                username,
                type: 'bet',
                amount: -kobo,
                balanceAfter: user.balance,
                status: 'pending',
                roundId: actualRoundId,
                userColor: color,
                // amount still records the stake for a free bet, so the replay
                // check above compares like with like; isFreeBet says no cash
                // left the balance, which is why balanceAfter is unchanged.
                isFreeBet: useFreeBet,
                // Only store a key when the app sent one. Writing an explicit null collided on the old
                // global unique index that still exists on the live database, so only the first keyless
                // bet ever succeeded and every later one failed with E11000.
                ...(idempotencyKey ? { idempotencyKey } : {})
            }], { session });
            const b = await Bet.create([{
                userId: req.user.uid,
                username,
                roundId: actualRoundId,
                color,
                amount: kobo,
                // Read by settlement: a winning free bet pays the winnings only.
                isFreeBet: useFreeBet,
                transactionId: tx[0]._id
            }], { session });
            betObj = b[0];

            // The lock is enforced above against the database clock ($$NOW vs lockAtDate). Writing to the
            // shared ActiveRound document on every bet made all bets queue behind each other.

            // No "Bet Placed" notification: the bet shows at once in My Bets and on
            // the game screen, and the notification centre is kept for deposits,
            // withdrawals, messages and rewards.
        });

        if (betObj) {
            await broadcastInvalidation('pool', actualRoundId);
            // Added to the live pool totals (getRedisPools) only now that the bet is
            // committed. The key is kept for a day, long after its round. Before, one
            // was left behind for good every round, and two log lines were written per bet.
            if (pubClient.isReady) {
                const poolKey = `pools:${actualRoundId}`;
                const redisStart = Date.now();
                try {
                    await withTimeout(pubClient.multi().hIncrBy(poolKey, color, kobo).expire(poolKey, 86400).exec(), 4000, 'Redis HINCRBY');
                } catch (redisErr) {
                    // Not fatal: the MongoDB count behind the live totals includes this bet.
                    console.error(`⚠️ [REDIS] Pool total not updated after ${Date.now() - redisStart}ms for round ${actualRoundId}:`, redisErr.message);
                }
            }

            const mapped = mapBet(betObj);
            queueBetForFeed(mapped); // players see it within a second (flushBetFeed)
            adminIo.emit("new_bet", mapped);
            adminStatsDue = true;    // sent with the next feed, at most once a second
        }

        const simulateTimeout = (process.env.NODE_ENV === 'test' && process.env.ALLOW_TEST_HOOKS === 'true' && mongoose.connection.name === 'colorpool_test' && ['127.0.0.1', 'localhost'].includes(mongoose.connection.host) && req.headers['x-test-simulate-timeout'] === 'true');
        if (simulateTimeout) {
            console.log(`[TEST HOOK] Destroying socket immediately before res.json() to simulate lost HTTP response.`);
            res.socket?.destroy();
            return;
        }

        // freeBetBalance is reported live (zero once expired) so the app can
        // update its free-bet display from this response alone.
        res.json({ success: true, data: { balance: bal / 100, freeBetBalance: freeBetBal / 100 } });
    } catch (e) {
        if (e.code === 11000 && idempotencyKey) {
            const existingTx = await Transaction.findOne({ userId: req.user.uid, idempotencyKey, type: 'bet' });
            if (existingTx) {
                if (existingTx.amount !== -kobo || existingTx.userColor !== color || Boolean(existingTx.isFreeBet) !== useFreeBet) {
                    return res.status(409).json({ success: false, error: "Idempotency conflict: transaction parameters do not match original request" });
                }
                const user = await User.findOne({ userId: req.user.uid });
                return res.json({ success: true, data: { balance: (user?.balance || 0) / 100, freeBetBalance: liveFreeBetKobo(user) / 100 }, replayed: true });
            }
        }
        res.status(400).json({ success: false, error: e.message });
    } finally { session.endSession(); }
});

app.post('/initialize-payment', checkFinancialReadiness, strictLimiter, verifyToken, validate(schemas.deposit), async (req, res) => {
    try {
        const amount = req.body.amount;
        // Browser players are sent back to our own site after paying. Only addresses on the
        // allowed-origins list are accepted, so this cannot be used to redirect to another site.
        let callbackUrl;
        if (req.body.callbackUrl) {
            try {
                const origin = new URL(req.body.callbackUrl).origin;
                if (socketAllowedOrigins.includes(origin)) callbackUrl = origin + '/';
            } catch (e) { /* ignore an invalid address */ }
        }
        // Breaks, self-exclusion and the player's own deposit limits
        // (utils/responsibleGaming.js), before Paystack is asked for anything.
        // Checked when the payment starts: money that has reached Paystack is
        // always credited.
        const refusal = await responsibleGaming.depositCheck(req.user.uid, Math.floor(amount * 100));
        if (refusal) {
            return res.status(refusal.status).json({ success: false, error: refusal.error, reason: refusal.reason, ...(refusal.period ? { period: refusal.period, remaining: refusal.remaining } : {}) });
        }
        const initPayload = { email: req.body.email, amount: Math.floor(amount * 100), metadata: { userId: req.user.uid } };
        if (callbackUrl) initPayload.callback_url = callbackUrl;
        const r = await paystackAxios.post('/transaction/initialize', initPayload, { headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` } });

        // No "Deposit Initiated" notification: nothing has been paid yet, and the
        // player hears when the money arrives ("Deposit Successful") or fails.
        res.json({ success: true, data: r.data.data });
    } catch (e) { res.status(500).json({ success: false }); }
});

// =======================
// REFERRAL QUALIFICATION (shared by settlement and deposit crediting)
// =======================
// For a referral that has met every requirement, inside the caller's
// transaction: marks it qualified, moves it from the referrer's pending count to
// their qualified count, and grants both free bets. The notifications go into
// the caller's post-commit queue, so nobody hears about a free bet before it is
// committed. Only if the grant could not be made is the referrer told instead
// that the reward is pending. Callers check referral_enabled first.
async function qualifyReferral(referral, session, notificationQueue) {
    referral.status = 'QUALIFIED';
    referral.qualified = true;
    referral.rewardPending = true;

    await User.findOneAndUpdate(
        { userId: referral.referrerId },
        { $inc: { qualifiedReferrals: 1, pendingReferrals: -1 } }
    ).session(session);

    await referral.save({ session });

    const granted = await processReferralReward(io, referral.referredUserId, session, notificationQueue);
    if (!granted) {
        notificationQueue.push({
            uid: referral.referrerId,
            title: 'Referral Qualified 👥',
            body: 'Your referred user has completed all qualification requirements. Your referral reward is now pending release.',
            type: 'referral',
            priority: 'high',
            category: 'social',
            icon: 'verified',
            idempotencyKey: `ref_qualified_${referral.referredUserId}`
        });
    }
    return granted;
}

// =======================
// DEPOSIT CREDITING (shared by /verify-payment and the Paystack webhook)
// Idempotent: a payment reference can only ever be credited once.
// =======================
async function creditSuccessfulDeposit({ reference, userId, amount }) {
    const session = await mongoose.startSession();
    let bal = 0;
    // Sent only once the deposit is committed, so nobody is told about money, or
    // a free bet, that a rolled-back transaction never gave them.
    const postCommit = [];
    try {
        await session.withTransaction(async () => {
                    postCommit.length = 0; // a retried transaction starts again from the top
                    const existing = await Transaction.findOne({ reference }).session(session);
                    if (existing) {
                        if (existing.type !== 'deposit' || existing.userId !== userId) {
                            const conflict = new Error('Payment reference is already associated with a different transaction');
                            conflict.statusCode = 409;
                            throw conflict;
                        }
                        const existingUser = await User.findOne({ userId }).session(session);
                        if (!existingUser) {
                            const missing = new Error('Wallet owner not found');
                            missing.statusCode = 404;
                            throw missing;
                        }
                        bal = existingUser.balance;
                        return;
                    }

                    const user = await User.findOne({ userId }).session(session);
                    if (!user) {
                        const missing = new Error('Wallet owner not found');
                        missing.statusCode = 404;
                        throw missing;
                    }

                    // The first deposit free bet belongs to the first deposit alone; it
                    // is given below, once the deposit itself is recorded.
                    const isFirstDeposit = !(user.totalDeposited > 0);

                    // Referral deposit requirement: every deposit counts toward the total.
                    // It used to be checked on the first deposit only, and that one deposit
                    // had to reach the minimum by itself, so a friend who started with
                    // N2,000 could never qualify however much they deposited afterwards,
                    // and nothing told them or the person who invited them.
                    const referral = await ReferralHistory.findOne({ referredUserId: userId, status: 'REGISTERED' }).session(session);
                    if (referral) {
                        const rules = await referralRules(session);
                        if ((user.totalDeposited || 0) + amount >= rules.depositKobo) {
                            referral.status = 'FIRST_DEPOSIT_COMPLETED';
                            // Bets count only once the deposit requirement is met, so this
                            // holds only when the gameplay requirement is zero. While the
                            // programme is switched off the referral waits here, and the
                            // first cash bet after it is back on completes it.
                            if (referral.wagerVolume >= rules.gameplayKobo && rules.enabled) {
                                await qualifyReferral(referral, session, postCommit);
                            } else {
                                await referral.save({ session });
                            }
                        }
                    }

                    const creditedUser = await User.findOneAndUpdate(
                        { userId },
                        { $inc: { balance: amount, totalDeposited: amount } },
                        { session, new: true }
                    );
                    if (!creditedUser) throw new Error('Wallet owner disappeared during deposit processing');
                    bal = creditedUser.balance;
                    await Transaction.create([{
                        userId,
                        type: 'deposit',
                        amount,
                        balanceAfter: creditedUser.balance,
                        status: 'success',
                        reference
                    }], { session });

                    postCommit.push({
                        uid: userId,
                        title: 'Deposit Successful',
                        body: `₦${(amount / 100).toLocaleString()} has been credited to your wallet.`,
                        type: 'deposit',
                        priority: 'high',
                        route: '/transaction_history',
                        payload: { highlight: reference },
                        category: 'finance',
                        icon: 'check_circle',
                        idempotencyKey: `dep_success_${reference}`
                    });

                    // The first deposit free bet (utils/promotions.js). It replaced the
                    // First Deposit Bonus, which put up to N5,000 into the bonus wallet,
                    // where wagering could turn it into withdrawable cash. Its message
                    // goes out after the commit, after the deposit's.
                    if (isFirstDeposit) {
                        await promotions.firstDepositFreeBet({ userId, depositKobo: amount, session, notify: postCommit });
                    }
        });
        // Committed: the deposit message, and those for any referral free bets this
        // deposit completed, can go out now.
        for (const n of postCommit) createNotification(io, n);
        adminIo.emit('stats_update');
        return bal;
    } finally {
        await session.endSession();
    }
}

// Paystack webhook: credits deposits even if the user closes the app before verify-payment runs.
// Authenticity = HMAC-SHA512 signature of the raw body, then the payment is re-checked with Paystack.
app.post('/paystack/webhook', checkFinancialReadiness, async (req, res) => {
    try {
        if (!PAYSTACK_SECRET_KEY) return res.sendStatus(503);

        const signature = String(req.headers['x-paystack-signature'] || '');
        if (!signature || !req.rawBody) return res.sendStatus(401);
        const expected = crypto.createHmac('sha512', PAYSTACK_SECRET_KEY).update(req.rawBody).digest('hex');
        const a = Buffer.from(expected, 'utf8');
        const b = Buffer.from(signature, 'utf8');
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);

        const event = req.body?.event;
        // A payout to a player (utils/payouts.js) or to the owner
        // (utils/ownerPayouts.js). As with a deposit, the body is only a hint:
        // Paystack's own record of the transfer is what counts.
        if (event === 'transfer.success' || event === 'transfer.failed' || event === 'transfer.reversed') {
            const transferRef = String(req.body?.data?.reference || '').trim();
            const handler = ownerPayouts.isOwnerReference(transferRef) ? ownerPayouts
                : payouts.isPayoutReference(transferRef) ? payouts : null;
            // Not one of ours (a transfer made in the Paystack dashboard, say).
            if (!handler) return res.sendStatus(200);
            try {
                await handler.refreshFromPaystack(transferRef, 'paystack');
            } catch (err) {
                if (err.unreachable) {
                    console.error('[WEBHOOK] payout', transferRef, 'could not be checked with Paystack; Paystack will send it again:', err.message);
                    return res.sendStatus(500);
                }
                throw err;
            }
            return res.sendStatus(200);
        }
        if (event !== 'charge.success') return res.sendStatus(200);

        const reference = String(req.body?.data?.reference || '').trim();
        if (!reference || reference.length > 128 || !/^[A-Za-z0-9._-]+$/.test(reference)) return res.sendStatus(200);

        // Never trust the webhook body alone: confirm with Paystack directly.
        const r = await paystackAxios.get(`/transaction/verify/${encodeURIComponent(reference)}`, {
            headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` }
        });
        const payment = r?.data?.data;
        const userId = payment?.metadata?.userId;
        const amount = payment?.amount;
        if (!payment || payment.status !== 'success' || payment.currency !== 'NGN' ||
            !Number.isSafeInteger(amount) || amount <= 0 || typeof userId !== 'string' || !userId.trim()) {
            console.error('[WEBHOOK] Ignored invalid payment payload for reference', reference);
            return res.sendStatus(200);
        }

        await creditSuccessfulDeposit({ reference, userId, amount });
        return res.sendStatus(200);
    } catch (error) {
        // Already processed or permanently unprocessable: acknowledge so Paystack stops retrying.
        if (error.code === 11000 || error.statusCode === 409 || error.statusCode === 404) {
            console.error('[WEBHOOK] Not credited (will not retry):', error.message);
            return res.sendStatus(200);
        }
        console.error('[WEBHOOK] Processing error, Paystack will retry:', error.message);
        return res.sendStatus(500);
    }
});

// Paystack's approval URL (Paystack dashboard: Settings > Preferences >
// Transfer approvals). Before any transfer leaves the Paystack balance,
// Paystack asks here: 200 says yes, anything else no. Yes only for a
// withdrawal an admin approved that this server is sending right now, for the
// same amount to the same account (utils/payouts.js approvalDecision), so a
// transfer started any other way, with a leaked key for one, is refused.
app.post('/paystack/transfer-approval', checkFinancialReadiness, async (req, res) => {
    try {
        if (!PAYSTACK_SECRET_KEY) return res.status(400).json({});
        // Checked whenever Paystack signs the request. Its published samples do
        // not say whether it does, so an unsigned one is not refused for that
        // alone: the answer only ever approves a transfer this server asked for.
        const signature = String(req.headers['x-paystack-signature'] || '');
        if (signature) {
            const expected = req.rawBody ? crypto.createHmac('sha512', PAYSTACK_SECRET_KEY).update(req.rawBody).digest('hex') : '';
            const a = Buffer.from(expected, 'utf8');
            const b = Buffer.from(signature, 'utf8');
            if (!expected || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
                console.warn('[transfer-approval] refused: the signature does not match');
                return res.status(400).json({});
            }
        }
        // An owner withdrawal (utils/ownerPayouts.js) is confirmed on the same
        // terms: the one this server is sending now, to the owner account in
        // the server's settings.
        const forOwner = payouts.transferRequestsIn(req.body).some(it => ownerPayouts.isOwnerReference(it.reference));
        const decision = forOwner ? await ownerPayouts.approvalDecision(req.body) : await payouts.approvalDecision(req.body);
        if (!decision.approve) {
            console.warn('[transfer-approval] refused:', decision.reason);
            return res.status(400).json({});
        }
        return res.status(200).json({});
    } catch (e) {
        console.error('[transfer-approval] could not decide, so refused:', e.message);
        return res.status(400).json({});
    }
});

app.get('/verify-payment/:reference', checkFinancialReadiness, strictLimiter, verifyToken, async (req, res) => {
    const reference = String(req.params.reference || '').trim();
    if (!reference || reference.length > 128 || !/^[A-Za-z0-9._-]+$/.test(reference)) {
        return res.status(400).json({ success: false, error: 'Invalid payment reference' });
    }

    try {
        if (!PAYSTACK_SECRET_KEY) {
            return res.status(503).json({ success: false, error: 'Payment verification is not configured' });
        }

        const r = await paystackAxios.get(`/transaction/verify/${encodeURIComponent(reference)}`, {
            headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` }
        });
        const payment = r?.data?.data;
        if (!payment || typeof payment !== 'object') {
            return res.status(502).json({ success: false, error: 'Invalid payment verification response' });
        }

        if (payment.status === 'success') {
            const userId = payment.metadata?.userId;
            const amount = payment.amount;
            if (payment.currency !== 'NGN' || !Number.isSafeInteger(amount) || amount <= 0 || typeof userId !== 'string' || !userId.trim()) {
                return res.status(400).json({ success: false, error: 'Payment details are invalid' });
            }
            if (userId !== req.user.uid) {
                return res.status(403).json({ success: false, error: 'This payment does not belong to the authenticated user' });
            }

            try {
                const bal = await creditSuccessfulDeposit({ reference, userId, amount });
                return res.json({ success: true, data: { balance: bal / 100 } });
            } catch (error) {
                if (error.statusCode) return res.status(error.statusCode).json({ success: false, error: error.message });
                if (error.code === 11000) return res.status(409).json({ success: false, error: 'Payment reference has already been processed' });
                throw error;
            }
        }

        if (['failed', 'cancelled', 'abandoned', 'expired'].includes(payment.status)) {
            createNotification(io, {
                uid: req.user.uid,
                title: 'Deposit Failed',
                body: `Your deposit attempt with reference ${reference} was ${payment.status}.`,
                type: 'deposit',
                priority: 'normal',
                route: '/deposit',
                category: 'finance',
                icon: 'error_outline',
                idempotencyKey: `dep_failed_${reference}`
            });
            return res.status(400).json({ success: false, error: 'Payment failed' });
        }

        return res.json({ success: false, status: payment.status || 'pending' });
    } catch (e) {
        console.error('Payment verification failed:', e.message);
        return res.status(502).json({ success: false, error: 'Unable to verify payment right now' });
    }
});
app.get('/my-bets', verifyToken, async (req, res) => {
    const bets = await Bet.find({ userId: req.user.uid }).sort({ time: -1 }).limit(50);
    res.json({ success: true, data: bets.map(mapBet) });
});

app.get('/all-bets', verifyToken, async (req, res) => {
    if (!game) return res.json({ success: true, data: [] });
    const roundId = game.roundId;
    // The same list for every player: read at most once a second per instance.
    const data = await cachedPublicRead('all-bets:' + roundId, 1000, async () =>
        (await Bet.find({ roundId }).sort({ time: -1 }).limit(50)).map(mapBet));
    res.json({ success: true, data });
});

app.get('/top-wins', verifyToken, async (req, res) => {
    try {
        // The same list for every player, and the aggregation behind it reads every
        // win ever recorded: one read per instance, kept until a round settles
        // (broadcastInvalidation) or for 30 seconds at most. Everyone sees this list,
        // so each win is cut down to mapPublicWin before it is kept.
        const wins = await cachedPublicRead('top-wins', 30000, async () => (await Transaction.aggregate([
            { $match: { type: 'win', status: 'success' } },
            { $addFields: { sortPayout: { $ifNull: ["$payout", "$amount"] } }},
            { $sort: { sortPayout: -1 } },
            { $limit: 20 },
            {
                $lookup: {
                    from: 'bets',
                    let: { uId: "$userId", rId: "$roundId" },
                    pipeline: [
                        { $match: { $expr: { $and: [ { $eq: ["$userId", "$$uId"] }, { $eq: ["$roundId", "$$rId"] } ] } } },
                        { $project: { username: 1 } },
                        { $limit: 1 }
                    ],
                    as: 'betInfo'
                }
            },
            { $unwind: { path: "$betInfo", preserveNullAndEmptyArrays: true } },
            {
                // The email only, and only to recognise a name that was taken from it.
                // It never leaves the server.
                $lookup: {
                    from: 'users',
                    let: { uId: "$userId" },
                    pipeline: [
                        { $match: { $expr: { $eq: ["$userId", "$$uId"] } } },
                        { $project: { _id: 0, email: 1 } },
                        { $limit: 1 }
                    ],
                    as: 'owner'
                }
            },
            { $project: {
                username: { $ifNull: ["$username", "$betInfo.username"] },
                ownerEmail: { $arrayElemAt: ["$owner.email", 0] },
                type: 1, amount: 1, payout: 1, userColor: 1, winningColor: 1, isFreeBet: 1, createdAt: 1
            } }
        ])).map(mapPublicWin));
        res.json({ success: true, data: wins });
    } catch (e) { res.status(500).json({ success: false }); }
});

app.get('/transactions', verifyToken, async (req, res) => {
    const { type } = req.query;
    let q = { userId: req.user.uid };
    if (type === 'game') q.type = { $in: ['bet', 'win'] };
    else if (type === 'finance') q.type = { $in: ['deposit', 'withdrawal', 'bonus', 'bonus_conversion', 'referral_reward', 'refund', 'adjustment'] };
    const txs = await Transaction.find(q).sort({ createdAt: -1 }).limit(50);
    res.json({ success: true, data: txs.map(t => forPlayer(mapTx(t))) });
});

// A player's own record without what is only for the team: how the payout
// went (Paystack's codes and messages, each admin's step) and which admin
// handled it. The status says where a withdrawal is.
function forPlayer(row) {
    const { bankPayout, processedBy, ...rest } = row;
    return rest;
}

// The Verify Fairness screen: any player can look up any finished round, so this
// carries what checking the result needs (the seeds, the hash and the colour) and
// nothing else: no player's name, id or stake, no house figures, no admin notes.
// These are the fields the screen reads, in this release and every earlier one.
const PUBLIC_ROUND_FIELDS = 'roundId createdAt winner winningColor serverSeed serverSeedHash clientSeed';

app.get('/round/:roundId', verifyToken, async (req, res) => {
    const r = await Round.findOne({ roundId: req.params.roundId }).select('-_id ' + PUBLIC_ROUND_FIELDS).lean();
    res.json({ success: true, data: r });
});

// The weekly leaderboard (utils/promotions.js): this week so far, the player's
// own place and last week's winners. Players are shown by their public name
// only, never their account id.
app.get('/leaderboard', verifyToken, async (req, res) => {
    try {
        res.json({ success: true, data: await promotions.leaderboardFor(req.user.uid) });
    } catch (e) {
        console.error('[leaderboard]', e.message);
        res.status(500).json({ success: false, error: 'Could not load the leaderboard. Please try again.' });
    }
});

// What the deposit screen offers: the first deposit free bet, while the player
// has not deposited yet, and whether the leaderboard is on.
app.get('/promotions', verifyToken, async (req, res) => {
    try {
        const [firstDeposit, s] = await Promise.all([promotions.firstDepositOffer(req.user.uid), promotions.settings()]);
        res.json({ success: true, data: { firstDeposit, leaderboard: { enabled: s.leaderboard.enabled } } });
    } catch (e) {
        console.error('[promotions]', e.message);
        res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' });
    }
});

// ---- Responsible gaming (utils/responsibleGaming.js) ----
// The player's own deposit limits, breaks and self-exclusion, session reminder
// and 18+ confirmation. Naira. Apps from before these existed never call them,
// and the limits and breaks still apply to them: deposits and bets check them.
const rgFail = (res, r) => res.status(r.status || 400).json({ success: false, error: r.error });
const rgServerError = (res, where, e) => {
    console.error('[responsible-gaming/' + where + ']', e.message);
    res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' });
};

app.get('/responsible-gaming', verifyToken, async (req, res) => {
    try {
        res.json({ success: true, data: await responsibleGaming.publicState(req.user.uid) });
    } catch (e) { rgServerError(res, 'state', e); }
});

app.post('/responsible-gaming/limits', strictLimiter, verifyToken, validate(schemas.rgLimits), async (req, res) => {
    try {
        const r = await responsibleGaming.setLimits(req.user.uid, req.body);
        if (r.error) return rgFail(res, r);
        res.json({ success: true, data: { messages: r.messages, state: await responsibleGaming.publicState(req.user.uid) } });
    } catch (e) { rgServerError(res, 'limits', e); }
});

app.post('/responsible-gaming/break', strictLimiter, verifyToken, validate(schemas.rgBreak), async (req, res) => {
    try {
        const r = await responsibleGaming.startExclusion(req.user.uid, req.body);
        if (r.error) return rgFail(res, r);
        console.log('[responsible-gaming] break or self-exclusion started:', req.body.kind, req.body.permanent ? 'permanent' : req.body.days + ' days');
        res.json({ success: true, data: { message: r.message, state: await responsibleGaming.publicState(req.user.uid) } });
    } catch (e) { rgServerError(res, 'break', e); }
});

app.post('/responsible-gaming/reminder', verifyToken, validate(schemas.rgReminder), async (req, res) => {
    try {
        const r = await responsibleGaming.setReminder(req.user.uid, req.body.minutes);
        if (r.error) return rgFail(res, r);
        res.json({ success: true, data: { reminderMinutes: req.body.minutes } });
    } catch (e) { rgServerError(res, 'reminder', e); }
});

app.post('/responsible-gaming/confirm-age', verifyToken, async (req, res) => {
    try {
        await responsibleGaming.confirmAdult(req.user.uid);
        res.json({ success: true });
    } catch (e) { rgServerError(res, 'confirm-age', e); }
});

// What the withdraw screens tell players about when they will be paid
// (utils/payoutSettings.js). Read through a one-minute cache.
app.get('/payout/info', verifyToken, async (req, res) => {
    try {
        const s = await cachedPublicRead('payout-info', 60000, () => payoutSettings.read());
        res.json({ success: true, data: { notice: s.payoutNotice } });
    } catch (e) {
        console.error('[payout/info]', e.message);
        res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' });
    }
});

// The daily bonus: a ₦100 free bet once every 24 hours. Like the referral free
// bet, a win pays the winnings and the free stake is not returned. It used to be
// ₦100 of cash, which a player who never deposited could save up and withdraw.
const DAILY_FREE_BET_KOBO = 10000;

app.post('/claim-bonus', verifyToken, async (req, res) => {
    const session = await mongoose.startSession();
    try {
        // Same validity as the referral free bet (utils/referralProcessor.js).
        const expiryConfig = await Config.findOne({ key: 'free_bet_expiry_days' }).lean();
        const configuredDays = expiryConfig ? Number(expiryConfig.value) : NaN;
        const expiryDays = Number.isFinite(configuredDays) && configuredDays > 0 ? configuredDays : 7;

        let u = null;
        await session.withTransaction(async () => {
            const now = new Date();
            const expiresAt = new Date(now.getTime() + expiryDays * 86400000);
            // A free bet that has already expired is worth nothing (liveFreeBetKobo).
            // It is cleared here rather than brought back to life by the new date;
            // one still running keeps the later of its own date and the new one.
            const live = { $and: [
                { $gt: ['$freeBetBalance', 0] },
                { $gt: [{ $ifNull: ['$freeBetExpiresAt', new Date(0)] }, now] }
            ] };
            u = await User.findOneAndUpdate(
                // Not while the player is on a break (utils/responsibleGaming.js).
                { userId: req.user.uid, $or: [{ lastBonusClaimTime: { $lt: new Date(now.getTime() - 86400000) } }, { lastBonusClaimTime: null }], ...responsibleGaming.playAllowedFilter(now) },
                [{ $set: {
                    freeBetBalance: { $add: [{ $cond: [live, '$freeBetBalance', 0] }, DAILY_FREE_BET_KOBO] },
                    freeBetExpiresAt: { $cond: [live, { $max: ['$freeBetExpiresAt', expiresAt] }, expiresAt] },
                    totalFreeBetGranted: { $add: [{ $ifNull: ['$totalFreeBetGranted', 0] }, DAILY_FREE_BET_KOBO] },
                    lastBonusClaimTime: now
                } }],
                { session, new: true, updatePipeline: true }
            );
            if (!u) throw new Error((await responsibleGaming.playBlockMessage(req.user.uid, now, session)) || "Already claimed");
            // Its own type, so it is not listed with the money in the player's
            // wallet history (which showed "bonus" rows as deposits) and never
            // counts as cash in the admin figures.
            await Transaction.create([{ userId: req.user.uid, type: 'free_bet', amount: DAILY_FREE_BET_KOBO, isFreeBet: true, balanceAfter: u.balance, description: 'Daily free bet' }], { session });
        });

        // Sent only now that the free bet is committed.
        const validFor = `${expiryDays} day${expiryDays === 1 ? '' : 's'}`;
        createNotification(io, {
            uid: req.user.uid,
            title: 'Daily Free Bet 🎁',
            body: `You have a ₦100 free bet to use on any colour within ${validFor}. If it wins, you keep the winnings; the free stake is not returned.`,
            type: 'bonus',
            priority: 'normal',
            route: '/wallet',
            category: 'promo',
            icon: 'redeem',
            idempotencyKey: `bonus_${req.user.uid}_${new Date().toISOString().split('T')[0]}`
        });
        // balance is still sent, unchanged, for apps from before this release.
        res.json({ success: true, data: { balance: u.balance / 100, freeBetBalance: liveFreeBetKobo(u) / 100, freeBetExpiresAt: u.freeBetExpiresAt } });
    } catch (e) { res.status(400).json({ success: false, error: e.message }); } finally { session.endSession(); }
});

// A withdrawal that is not over yet: waiting for review, or approved and on
// its way through Paystack (utils/payouts.js). A player has one at a time.
const OPEN_WITHDRAWAL_STATUSES = ['pending', 'processing'];
const OPEN_WITHDRAWAL_ERROR = "You already have a withdrawal in progress. You can ask for another once it has been paid.";

app.post('/withdraw', checkFinancialReadiness, strictLimiter, verifyToken, validate(schemas.withdraw), async (req, res) => {
    const kobo = Math.floor(req.body.amount * 100);
    const bank = req.body.bankDetails;
    const session = await mongoose.startSession();
    try {
        // Phase 8: Withdrawal Eligibility Check. The amount counts: the ID check
        // is needed only once total withdrawals reach ₦10m (by default).
        const eligibility = await checkWithdrawalEligibility(req.user.uid, kobo);
        if (!eligibility.eligible) {
            return res.status(403).json({
                success: false,
                error: eligibility.reason,
                status: eligibility.status,
                details: eligibility.details
            });
        }

        // Who the money goes to: the bank's name for the account against the
        // player's name and age (utils/payoutIdentity.js). The name the app
        // sent is kept only if the bank cannot be asked.
        const player = await User.findOne({ userId: req.user.uid }).select('userId balance payoutIdentity payoutAccount').lean();
        if (!player) return res.status(404).json({ success: false, error: 'Player not found' });
        // Both checked again, atomically, when the money is taken below; here so
        // the bank is not asked about a withdrawal that cannot go ahead.
        if (!(player.balance >= kobo)) return res.status(400).json({ success: false, error: 'Insufficient funds' });
        // One at a time: waiting for review, or approved and still being paid.
        if (await Transaction.exists({ userId: req.user.uid, type: 'withdrawal', status: { $in: OPEN_WITHDRAWAL_STATUSES } })) {
            return res.status(400).json({ success: false, error: OPEN_WITHDRAWAL_ERROR });
        }
        if (!(await bankCheckAllowed(req.user.uid))) return res.status(429).json({ success: false, error: BANK_CHECK_LIMIT_ERROR });
        const check = await payoutRules.checkPayoutAccount(player, bank);
        if (!check.ok) return res.status(check.httpStatus).json({ success: false, error: check.error, status: check.status, data: check.data });
        if (check.nameCheck === 'unchecked') console.warn('[withdraw] the bank could not be asked who owns the account; left for the admin to check:', check.lookup.reason);

        let tx = null;
        let balanceAfter = null;
        await session.withTransaction(async () => {
            const pending = await Transaction.findOne({ userId: req.user.uid, type: 'withdrawal', status: { $in: OPEN_WITHDRAWAL_STATUSES } }).session(session).select('_id');
            if (pending) throw new Error(OPEN_WITHDRAWAL_ERROR);
            const sharedAccount = await Transaction.findOne({
                type: 'withdrawal',
                'bankDetails.accountNumber': req.body.bankDetails.accountNumber,
                userId: { $ne: req.user.uid },
                status: { $in: ['pending', 'processing', 'success', 'approved', 'completed', 'paid'] }
            }).session(session).select('_id');
            if (sharedAccount) throw new Error("This bank account is already linked to another player. Please contact support.");
            const u = await User.findOneAndUpdate({ userId: req.user.uid, balance: { $gte: kobo } }, { $inc: { balance: -kobo } }, { session, new: true });
            if (!u) throw new Error("Insufficient funds");
            balanceAfter = u.balance;
            const resTx = await Transaction.create([{
                userId: req.user.uid, type: 'withdrawal', amount: -kobo, balanceAfter: u.balance, status: 'pending',
                bankDetails: { accountNumber: bank.accountNumber, bankName: bank.bankName, bankCode: bank.bankCode, accountName: check.accountName, nameCheck: check.nameCheck },
                payoutIdentity: { firstName: check.identity.firstName, lastName: check.identity.lastName, dob: check.identity.dob }
            }], { session });
            tx = resTx[0];

            // Notify Withdrawal Submitted
            createNotification(io, {
                uid: req.user.uid,
                title: 'Withdrawal Submitted ⏳',
                body: `Your withdrawal request for ₦${req.body.amount.toLocaleString()} has been received and is pending review.`,
                type: 'withdrawal',
                priority: 'normal',
                route: '/withdrawal_history',
                category: 'finance',
                icon: 'pending_actions',
                idempotencyKey: `with_submit_${tx._id}`
            });
        });
        // Kept so the next check of this account reuses the bank's answer.
        User.updateOne({ userId: req.user.uid }, { $set: { payoutAccount: payoutRules.savedAccountFrom(bank, check) } })
            .catch(err => console.error('[withdraw] could not save the checked account:', err.message));
        // The wallet shows the money taken without a reload.
        io.to(req.user.uid).emit("balance_update", { balance: balanceAfter / 100 });
        adminIo.emit("new_withdrawal", mapTx(tx));
        adminIo.emit("stats_update");
        res.json({ success: true, data: { balance: balanceAfter / 100, nameCheck: check.nameCheck, accountName: check.accountName } });
    } catch (e) { res.status(400).json({ success: false, error: e.message }); } finally { session.endSession(); }
});

// The banks the app offers for withdrawals: Paystack's own list, so each code
// is the one the account check expects. banks is null when Paystack cannot be
// asked; the app then keeps its built-in list.
app.get('/payout/banks', strictLimiter, verifyToken, async (req, res) => {
    let banks = null;
    try { banks = await bankLookup.listBanks(); }
    catch (e) { console.error('[payout/banks]', e.message); }
    res.json({ success: true, data: { banks } });
});

// Checks a withdrawal account before the app saves it: asks the bank who owns
// it and compares that with the player's name (utils/payoutIdentity.js), so
// the player sees the bank's name, and a wrong account is caught at once
// rather than at the first withdrawal.
app.post('/payout/verify-account', checkFinancialReadiness, strictLimiter, verifyToken, validate(schemas.verifyAccount), async (req, res) => {
    try {
        const player = await User.findOne({ userId: req.user.uid }).select('userId payoutIdentity payoutAccount').lean();
        if (!player) return res.status(404).json({ success: false, error: 'Player not found' });
        if (!(await bankCheckAllowed(req.user.uid))) return res.status(429).json({ success: false, error: BANK_CHECK_LIMIT_ERROR });
        const bank = { accountNumber: req.body.accountNumber, bankCode: req.body.bankCode, bankName: req.body.bankName || '', accountName: '' };
        const check = await payoutRules.checkPayoutAccount(player, bank);
        if (!check.ok) return res.status(check.httpStatus).json({ success: false, error: check.error, status: check.status, data: check.data });
        // Paystack's own reason (a limit, a key problem, the bank not answering)
        // goes to the server log; the player only sees that the bank could not be asked.
        if (check.nameCheck === 'unchecked') console.warn('[payout/verify-account] the bank could not be asked who owns the account:', check.lookup && check.lookup.reason);
        await User.updateOne({ userId: req.user.uid }, { $set: { payoutAccount: payoutRules.savedAccountFrom(bank, check) } });
        const messages = {
            match: null,
            partial: "The bank's name for this account only partly matches yours. You can still use it, but we'll check your withdrawals to it by hand first.",
            unchecked: "We couldn't reach the bank to check the name just now. You can save the account, and we'll check it before paying you."
        };
        res.json({
            success: true,
            data: {
                // The bank's name; the player's own name when the bank could not be asked.
                accountName: check.accountName,
                nameCheck: check.nameCheck,
                playerName: `${check.identity.firstName} ${check.identity.lastName}`,
                nameLocked: check.identity.locked,
                message: messages[check.nameCheck]
            }
        });
    } catch (e) {
        console.error('[payout/verify-account]', e.message);
        res.status(500).json({ success: false, error: 'Could not check the account. Please try again.' });
    }
});

// =======================
// ADMIN ROUTES
// =======================

app.get('/admin/verify', verifyAdmin, (req, res) => res.json({ success: true }));

// Transaction types that move cash in or out of a wallet outside the game:
// - deposit, withdrawal
// - bonus: the daily bonus while it was cash, and admin credits ("Admin
//   Adjustment: ..."); adjustment: admin debits
// - bonus_conversion: a welcome or campaign bonus moved from the bonus wallet
//   into cash. The bonus wallet itself is not cash, so the grant is not counted.
// - referral_reward: the referral reward while it was paid as cash
// Bets and wins are left out: the round totals already hold them, and matching
// on these types keeps the read on the {status, type} index instead of
// scanning every bet a player ever placed.
const ADMIN_CASH_TX_TYPES = ['deposit', 'withdrawal', 'bonus', 'adjustment', 'bonus_conversion', 'referral_reward'];

async function loadAdminStats() {
    const startOfToday = startOfLagosDay();
    const isType = t => ({ $eq: ['$type', t] });
    const today = { $gte: ['$createdAt', startOfToday] };
    const isAdminCredit = { $and: [isType('bonus'), { $regexMatch: { input: { $ifNull: ['$description', ''] }, regex: '^Admin Adjustment' } }] };
    const sumIf = (cond, value = '$amount') => ({ $sum: { $cond: [cond, value, 0] } });

    const [
        totalUsers, newUsersToday, userStats, financialStats, pendingWithdrawalAgg, gameStats,
        openTickets, pendingTickets, resolvedToday, closedToday
    ] = await Promise.all([
        User.estimatedDocumentCount(),
        User.countDocuments({ createdAt: { $gte: startOfToday } }),
        User.aggregate([{ $group: { _id: null, totalLiability: { $sum: '$balance' } } }]),
        Transaction.aggregate([
            { $match: { status: 'success', type: { $in: ADMIN_CASH_TX_TYPES } } },
            { $group: {
                _id: null,
                totalDeposits: sumIf(isType('deposit')),
                totalWithdrawals: sumIf(isType('withdrawal'), { $abs: '$amount' }),
                todayDeposits: sumIf({ $and: [isType('deposit'), today] }),
                todayWithdrawals: sumIf({ $and: [isType('withdrawal'), today] }, { $abs: '$amount' }),
                bonusConversions: sumIf(isType('bonus_conversion')),
                cashBonuses: sumIf({ $and: [{ $in: ['$type', ['bonus', 'referral_reward']] }, { $not: [isAdminCredit] }] }),
                adminCredits: sumIf(isAdminCredit),
                adminDebits: sumIf(isType('adjustment'), { $abs: '$amount' })
            } }
        ]),
        // Withdrawals not paid yet: waiting for review, and approved but still
        // on their way (utils/payouts.js), with those an admin should look at.
        Transaction.aggregate([
            { $match: { type: 'withdrawal', status: { $in: ['pending', 'processing'] } } },
            { $group: {
                _id: null,
                total: { $sum: { $abs: '$amount' } },
                reviewCount: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, 1, 0] } },
                reviewTotal: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, { $abs: '$amount' }, 0] } },
                payingCount: { $sum: { $cond: [{ $eq: ['$status', 'processing'] }, 1, 0] } },
                payingTotal: { $sum: { $cond: [{ $eq: ['$status', 'processing'] }, { $abs: '$amount' }, 0] } },
                attentionCount: { $sum: { $cond: [{ $and: [
                    { $eq: ['$status', 'processing'] },
                    { $in: [{ $ifNull: ['$bankPayout.state', ''] }, payouts.ATTENTION_STATES] }
                ] }, 1, 0] } }
            } }
        ]),
        Round.aggregate([
            { $group: {
                _id: null,
                totalBets: { $sum: '$totalPool' },
                totalPayout: { $sum: '$totalPayout' },
                totalProfit: { $sum: '$houseProfit' },
                totalFreeBetStakes: { $sum: '$freeBetStake' },
                count: { $sum: 1 }
            } }
        ]),
        SupportTicket.countDocuments({ status: 'Open' }),
        SupportTicket.countDocuments({ status: 'Pending' }),
        SupportTicket.countDocuments({ status: 'Resolved', resolvedAt: { $gte: startOfToday } }),
        SupportTicket.countDocuments({ status: 'Closed', closedAt: { $gte: startOfToday } })
    ]);

    const fin = financialStats[0] || {};
    const gme = gameStats[0] || {};
    const naira = kobo => (kobo || 0) / 100;
    const houseProfit = naira(gme.totalProfit);
    const bonusCashPaid = naira((fin.bonusConversions || 0) + (fin.cashBonuses || 0));

    return {
        totalUsers, newUsersToday,
        totalDeposits: naira(fin.totalDeposits),
        totalWithdrawals: naira(fin.totalWithdrawals),
        todayDeposits: naira(fin.todayDeposits),
        todayWithdrawals: naira(fin.todayWithdrawals),
        todayNetCashFlow: naira(fin.todayDeposits) - naira(fin.todayWithdrawals),
        currentWalletLiability: naira(userStats[0]?.totalLiability),
        // Owed for withdrawals not paid yet, approved ones on their way
        // included, so the reserve (deposits - paid - this) stays right.
        pendingWithdrawalLiability: naira(pendingWithdrawalAgg[0]?.total),
        // Of that: waiting for review, and approved but not paid yet.
        withdrawalsAwaitingReview: pendingWithdrawalAgg[0]?.reviewCount || 0,
        withdrawalsAwaitingReviewAmount: naira(pendingWithdrawalAgg[0]?.reviewTotal),
        withdrawalsBeingPaid: pendingWithdrawalAgg[0]?.payingCount || 0,
        withdrawalsBeingPaidAmount: naira(pendingWithdrawalAgg[0]?.payingTotal),
        payoutsNeedingAttention: pendingWithdrawalAgg[0]?.attentionCount || 0,
        totalBets: naira(gme.totalBets),
        totalPayout: naira(gme.totalPayout),
        // Stakes lost by players minus winnings paid, from the rounds. Free-bet
        // winnings are in the payouts; free-bet stakes are not cash, so they are
        // never counted as house income.
        houseProfit,
        // Stakes paid from free bets: included in totalBets, never in
        // houseProfit, which is why totalBets - totalPayout can exceed it.
        totalFreeBetStakes: naira(gme.totalFreeBetStakes),
        // Cash bonuses put into players' wallets, which the rounds do not see:
        // bonus-wallet conversions, and the daily and referral bonuses from when
        // they were paid as cash.
        bonusCashPaid,
        netProfit: houseProfit - bonusCashPaid,
        // Admin balance adjustments, shown apart: a credit may be a correction
        // (a deposit that was not recorded) rather than a cost.
        adminCredits: naira(fin.adminCredits),
        adminDebits: naira(fin.adminDebits),
        totalRounds: gme.count || 0,
        openTickets, pendingTickets, resolvedToday, closedToday
    };
}

app.get('/admin/stats', verifyAdmin, async (req, res) => {
    try {
        // The dashboard asks again whenever a bet, round or withdrawal changes
        // the figures, which can be every second; one copy a few seconds old
        // serves them all instead of a full read for each.
        const data = await cachedPublicRead('admin-stats:' + adminStatsEpoch, 5000, loadAdminStats);
        res.json({ success: true, data: { ...data, onlineUsers: io.sockets.sockets.size } });
    } catch (e) { console.error('[admin/stats]', e.message); res.status(500).json({ success: false, error: 'Could not load the figures. Please try again.' }); }
});

app.get('/admin/analytics', verifyAdmin, async (req, res) => {
    try {
        // Today and the six days before it, each a whole day in Lagos time.
        const sevenDaysAgo = new Date(startOfLagosDay().getTime() - 6 * 86400000);
        const profitTrends = await Round.aggregate([
            { $match: { createdAt: { $gte: sevenDaysAgo } } },
            { $group: {
                _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: LAGOS_TZ } },
                profit: { $sum: "$houseProfit" },
                volume: { $sum: "$totalPool" }
            } },
            { $sort: { "_id": 1 } }
        ]);

        const financeTrends = await Transaction.aggregate([
            { $match: { status: 'success', createdAt: { $gte: sevenDaysAgo }, type: { $in: ['deposit', 'withdrawal'] } } },
            { $group: {
                _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: LAGOS_TZ } },
                deposits: { $sum: { $cond: [{ $eq: ["$type", "deposit"] }, "$amount", 0] } },
                withdrawals: { $sum: { $cond: [{ $eq: ["$type", "withdrawal"] }, { $abs: "$amount" }, 0] } }
            } },
            { $sort: { "_id": 1 } }
        ]);

        res.json({
            success: true,
            data: {
                profitTrends: profitTrends.map(t => ({ date: t._id, profit: t.profit / 100, volume: t.volume / 100 })),
                financeTrends: financeTrends.map(t => ({ date: t._id, deposits: t.deposits / 100, withdrawals: t.withdrawals / 100 }))
            }
        });
    } catch (e) { res.status(500).json({ success: false }); }
});

app.get('/admin/round-analytics', verifyAdmin, async (req, res) => {
    try {
        const colorDistribution = await Round.aggregate([
            { $group: {
                _id: "$winningColor",
                count: { $sum: 1 },
                totalProfit: { $sum: "$houseProfit" }
            } }
        ]);
        res.json({ success: true, data: colorDistribution.map(d => ({ color: d._id, count: d.count, profit: d.totalProfit / 100 })) });
    } catch (e) { res.status(500).json({ success: false }); }
});

app.post('/admin/force-winner', verifyAdmin, async (req, res) => {
    // A manual result override conflicts with a "provably fair" game. Disabled unless the
    // operator deliberately sets ALLOW_FORCE_WINNER=true.
    if (process.env.ALLOW_FORCE_WINNER !== 'true') {
        return res.status(403).json({ success: false, error: 'Manual result override is disabled.' });
    }
    if (!game) return res.status(400).json({ success: false, error: "Game not ready" });
    const { color, reason } = req.body;
    if (!['green', 'purple', 'blue'].includes(color)) return res.status(400).json({ success: false, error: "Invalid color" });
    console.warn('[ADMIN] Forced winner', color, 'by', req.user.uid, 'reason:', reason || 'none');
    game.forcedWinner = color;
    game.forcedBy = req.user.uid;
    game.forcedReason = reason || "Admin override";
    game.forcedAt = new Date();
    res.json({ success: true, message: `Forced winner set to ${color}` });
});

// The withdrawals for the admin app, by where they are (?status=):
//   pending     submitted, waiting for review (the default, as before)
//   processing  approved and being paid; attention: those of them an admin
//               should look at (utils/payouts.js ATTENTION_STATES)
//   success     paid; rejected: turned down or refunded
//   approved    processing and success together; all: every one
// Each comes with its whole payout history (bankPayout) and the player's
// email; counts gives the number in each, for the tabs.
const WITHDRAWAL_VIEWS = {
    pending: { status: 'pending' },
    processing: { status: 'processing' },
    attention: { status: 'processing', 'bankPayout.state': { $in: payouts.ATTENTION_STATES } },
    // The payout queue: approved, Paystack did not pay them, and they can be
    // paid by hand and marked as paid (utils/payouts.js SETTLE_FROM).
    to_pay: { status: 'processing', 'bankPayout.state': { $in: payouts.SETTLE_FROM } },
    approved: { status: { $in: ['processing', 'success'] } },
    success: { status: 'success' },
    rejected: { status: 'rejected' },
    all: {}
};

app.get('/admin/withdrawals', verifyAdmin, async (req, res) => {
    try {
        const view = Object.prototype.hasOwnProperty.call(WITHDRAWAL_VIEWS, req.query.status) ? req.query.status : 'pending';
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
        const q = { type: 'withdrawal', ...WITHDRAWAL_VIEWS[view] };
        // Newest first, as before; ?sort=oldest for the payout queue, so the
        // player who has waited longest is paid first.
        const order = req.query.sort === 'oldest' ? 1 : -1;
        const [rows, total, byStatus, attention, toPay] = await Promise.all([
            Transaction.find(q).sort({ createdAt: order }).skip((page - 1) * limit).limit(limit).lean(),
            Transaction.countDocuments(q),
            Transaction.aggregate([{ $match: { type: 'withdrawal' } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
            Transaction.countDocuments({ type: 'withdrawal', ...WITHDRAWAL_VIEWS.attention }),
            Transaction.countDocuments({ type: 'withdrawal', ...WITHDRAWAL_VIEWS.to_pay })
        ]);
        const players = await User.find({ userId: { $in: [...new Set(rows.map(r => r.userId))] } }).select('userId email').lean();
        const emailOf = new Map(players.map(p => [p.userId, p.email]));
        const counts = { pending: 0, processing: 0, success: 0, rejected: 0, attention, to_pay: toPay };
        for (const s of byStatus) if (['pending', 'processing', 'success', 'rejected'].includes(s._id)) counts[s._id] = s.n;
        res.json({
            success: true,
            data: rows.map(r => ({ ...mapTx(r), playerEmail: emailOf.get(r.userId) || null })),
            counts, view, page, limit, total
        });
    } catch (e) {
        console.error('[admin/withdrawals]', e.message);
        res.status(500).json({ success: false, error: 'Could not load the withdrawals. Please try again.' });
    }
});

app.post('/admin/withdrawal-action', verifyAdmin, validate(schemas.adminAction), async (req, res) => {
    const { transactionId, action, notes, otp } = req.body;
    if (!mongoose.isValidObjectId(transactionId)) return res.status(400).json({ success: false, error: "Invalid transaction" });
    // Who did it, for the payout history: the admin's uid and email.
    const by = { uid: req.user.uid, name: req.user.email || req.user.uid };
    const reply = r => r.ok
        ? res.json({ success: true, data: { status: r.status, payoutState: r.payoutState, message: r.message } })
        : res.status(400).json({ success: false, error: r.error });
    let auto = false;
    try {
        // After approval it is the payout's business (utils/payouts.js). There
        // "reject" sends the money back to the wallet, once Paystack confirms
        // that nothing was paid.
        if (action !== 'approve' && action !== 'reject') return reply(await payouts.adminAction(transactionId, action, { by, notes, otp }));
        const current = await Transaction.findById(transactionId).select('type status').lean();
        if (!current || current.type !== 'withdrawal') return res.status(400).json({ success: false, error: "Invalid transaction" });
        if (action === 'reject' && current.status === 'processing') return reply(await payouts.adminAction(transactionId, 'refund', { by, notes }));
        if (current.status !== 'pending') {
            return res.status(400).json({ success: false, error: current.status === 'processing' ? 'Already approved: it is being paid.' : 'This withdrawal has already been dealt with.' });
        }
        auto = action === 'approve' && await payouts.autoPayoutEnabled();
    } catch (e) {
        console.error('[admin/withdrawal-action]', e.message);
        return res.status(500).json({ success: false, error: 'Something went wrong. Reload and look at the withdrawal again.' });
    }
    const session = await mongoose.startSession();
    // Sent once the change is committed. It used to go out from inside the
    // transaction, so a reject that failed to save still told the player their
    // money had been returned.
    let notification = null;
    let refunded = null;
    let locked = null;
    try {
        await session.withTransaction(async () => {
            notification = null; refunded = null; locked = null; // a retried transaction starts again
            const tx = await Transaction.findById(transactionId).session(session);
            if (!tx || tx.type !== 'withdrawal' || tx.status !== 'pending') throw new Error("Invalid transaction");

            if (action === 'approve') {
                const now = new Date();
                if (auto) {
                    // Paid through Paystack straight after this commits
                    // (utils/payouts.js); the player's total withdrawn goes up
                    // once Paystack confirms that the money arrived.
                    tx.status = 'processing';
                    tx.bankPayout = { state: 'queued', v: 1, attempt: 0, updatedAt: now,
                        history: [payouts.entry(by, 'approved', notes ? 'Approved: ' + notes : 'Approved')] };
                } else {
                    // Automatic payouts are off (Config auto_payout_enabled): the
                    // money is sent by hand, as before.
                    tx.status = 'success';
                    tx.bankPayout = { state: 'manual', v: 1, paidAt: now, updatedAt: now,
                        history: [payouts.entry(by, 'approved', 'Approved; automatic payouts are off, so it is paid by hand' + (notes ? ': ' + notes : ''))] };
                    await User.findOneAndUpdate({ userId: tx.userId }, { $inc: { totalWithdrawn: Math.abs(tx.amount) } }, { session });
                }
                // The first approved withdrawal locks the name and date of birth
                // it was checked against (utils/payoutIdentity.js). Withdrawals
                // from before the check carry none, and lock nothing.
                const id = tx.payoutIdentity;
                if (id && id.firstName && id.lastName) {
                    const identity = { firstName: id.firstName, lastName: id.lastName, dob: id.dob || '' };
                    const u = await User.findOneAndUpdate(
                        { userId: tx.userId, 'payoutIdentity.lockedAt': null },
                        { $set: { payoutIdentity: { ...identity, lockedAt: new Date() } } },
                        { session }
                    );
                    if (u) locked = { uid: tx.userId, identity };
                }

                notification = {
                    uid: tx.userId,
                    title: 'Withdrawal Approved ✅',
                    body: `Your withdrawal for ₦${(Math.abs(tx.amount) / 100).toLocaleString()} has been approved${auto ? ' and is on its way to your bank account' : ''}.`,
                    type: 'withdrawal',
                    priority: 'high',
                    route: '/withdrawal_history',
                    category: 'finance',
                    icon: 'check_circle',
                    idempotencyKey: `with_appr_${tx._id}`
                };
            } else {
                tx.status = 'rejected';
                const u = await User.findOneAndUpdate({ userId: tx.userId }, { $inc: { balance: Math.abs(tx.amount) } }, { session, new: true });
                if (!u) throw new Error("Player not found");
                await Transaction.create([{ userId: tx.userId, type: 'refund', amount: Math.abs(tx.amount), balanceAfter: u.balance, status: 'success', description: `Refund: Rejected withdrawal` }], { session });

                notification = {
                    uid: tx.userId,
                    title: 'Withdrawal Rejected ❌',
                    body: `Your withdrawal request was rejected. The funds have been returned to your wallet. Reason: ${notes || 'Not specified'}`,
                    type: 'withdrawal',
                    priority: 'high',
                    route: '/withdrawal_history',
                    category: 'finance',
                    icon: 'cancel',
                    idempotencyKey: `with_rej_${tx._id}`
                };
                refunded = { userId: tx.userId, balance: u.balance };
                tx.bankPayout = { v: 1, updatedAt: new Date(),
                    history: [payouts.entry(by, 'rejected', 'Rejected' + (notes ? ': ' + notes : '') + '; the money went back to the wallet')] };
            }
            tx.adminNotes = notes;
            tx.processedBy = req.user.uid;
            tx.processedAt = new Date();
            await tx.save({ session });
        });
        if (notification) createNotification(io, notification);
        // The refunded money shows in the player's wallet without a reload.
        if (refunded) io.to(refunded.userId).emit("balance_update", { balance: refunded.balance / 100 });
        // So the app shows the name as fixed. The lock itself is on the game
        // record above; this copy is only for display, so a failure is logged.
        if (locked) kycStore.writePayoutLock(locked.uid, locked.identity)
            .catch(err => console.error('[admin/withdrawal-action] could not mark the name as locked in Firestore:', err.message));
        invalidateAdminStats();
        adminIo.emit("stats_update");
        adminIo.emit("withdrawal_update", { id: String(transactionId), status: action === 'approve' ? (auto ? 'processing' : 'success') : 'rejected' });
        // Approved with automatic payouts on: hand it to Paystack now. If that
        // fails here, the withdrawal stays queued and the next check sends it.
        if (auto) {
            let r;
            try { r = await payouts.startPayout(transactionId, by); }
            catch (err) {
                console.error('[admin/withdrawal-action] could not start the payout:', err.message);
                r = { ok: true, status: 'processing', payoutState: 'queued', message: 'Approved. Sending it to Paystack did not start (' + err.message + '); it will be tried again automatically.' };
            }
            return res.json({ success: true, data: { status: r.status, payoutState: r.payoutState, message: r.ok ? r.message : r.error } });
        }
        res.json({ success: true, data: action === 'approve'
            ? { status: 'success', payoutState: 'manual', message: 'Approved. Automatic payouts are off, so pay it by hand.' }
            : { status: 'rejected', message: 'Rejected: the money is back in the player\'s wallet.' } });
    } catch (e) { res.status(400).json({ success: false, error: e.message }); } finally { session.endSession(); }
});

// ---- Promotions (utils/promotions.js) ----
// The first deposit free bet and the weekly leaderboard: their settings, what
// they have given so far, this week's standings and past weeks' winners.
app.get('/admin/promotions', verifyAdmin, async (req, res) => {
    try {
        res.json({ success: true, data: await promotions.adminOverview() });
    } catch (e) {
        console.error('[admin/promotions]', e.message);
        res.status(500).json({ success: false, error: 'Could not load the promotions. Please try again.' });
    }
});

app.post('/admin/promotions', verifyAdmin, validate(schemas.promotions), async (req, res) => {
    try {
        res.json({ success: true, data: await promotions.updateSettings(req.body, req.user.email || req.user.uid) });
    } catch (e) {
        res.status(400).json({ success: false, error: e.message });
    }
});

// ---- Paying by hand (utils/payoutSettings.js) ----
// The payout-time notice players see, and the Paystack Starter Business limit
// with what has been collected against it, for the dashboard counter.
app.get('/admin/payout-settings', verifyAdmin, async (req, res) => {
    try {
        res.json({ success: true, data: await payoutSettings.adminView() });
    } catch (e) {
        console.error('[admin/payout-settings]', e.message);
        res.status(500).json({ success: false, error: 'Could not load the payout settings. Please try again.' });
    }
});

app.post('/admin/payout-settings', verifyAdmin, validate(schemas.payoutSettings), async (req, res) => {
    try {
        await payoutSettings.save(req.body);
        // This instance shows the new notice at once; others within a minute.
        publicReadCache.delete('payout-info');
        console.log('[admin/payout-settings] changed by', req.user.email || req.user.uid, Object.keys(req.body).join(', '));
        res.json({ success: true, data: await payoutSettings.adminView() });
    } catch (e) {
        console.error('[admin/payout-settings]', e.message);
        res.status(500).json({ success: false, error: 'Could not save the payout settings. Please try again.' });
    }
});

// ---- Owner withdrawals (utils/ownerPayouts.js) ----
// The owner's money out of the Paystack balance into the business's bank
// account set in the server's settings (OWNER_PAYOUT_BANK_CODE,
// OWNER_PAYOUT_ACCOUNT_NUMBER), never more than players are not owed.
app.get('/admin/owner-withdrawals', verifyAdmin, async (req, res) => {
    try {
        res.json({ success: true, data: await ownerPayouts.overview() });
    } catch (e) {
        console.error('[admin/owner-withdrawals]', e.message);
        res.status(500).json({ success: false, error: 'Could not load owner withdrawals. Please try again.' });
    }
});

const ownerReply = (res, r) => (r.ok
    ? res.json({ success: true, data: { state: r.state, message: r.message, withdrawal: r.withdrawal } })
    : res.status(400).json({ success: false, error: r.error }));

app.post('/admin/owner-withdrawal', verifyAdmin, validate(schemas.ownerWithdrawal), async (req, res) => {
    try {
        const by = { uid: req.user.uid, name: req.user.email || req.user.uid };
        ownerReply(res, await ownerPayouts.request({ amount: Math.round(Number(req.body.amount) * 100), notes: req.body.notes, by }));
    } catch (e) {
        console.error('[admin/owner-withdrawal]', e.message);
        res.status(500).json({ success: false, error: 'Could not start the owner withdrawal. Reload to see whether it was started.' });
    }
});

app.post('/admin/owner-withdrawal-action', verifyAdmin, validate(schemas.ownerWithdrawalAction), async (req, res) => {
    try {
        const by = { uid: req.user.uid, name: req.user.email || req.user.uid };
        ownerReply(res, await ownerPayouts.adminAction(req.body.id, req.body.action, { by, notes: req.body.notes, otp: req.body.otp }));
    } catch (e) {
        console.error('[admin/owner-withdrawal-action]', e.message);
        res.status(500).json({ success: false, error: 'Something went wrong. Reload to see where it stands.' });
    }
});

app.get('/admin/users', verifyAdmin, async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
        let query = {};
        const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
        if (search) {
            // Matched as plain text: a search such as "a+b" or "(" used to be
            // read as a pattern, and failed or matched the wrong players.
            const text = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            query = { $or: [ { userId: text }, { email: text } ] };
        }
        // Newest players first. lastLogin is only ever set when a player is
        // created, so it gave the same order with a misleading name.
        const users = await User.find(query).sort({ createdAt: -1, _id: -1 }).limit(limit).skip((page - 1) * limit);
        const count = await User.countDocuments(query);
        res.json({ success: true, data: { users, totalPages: Math.ceil(count / limit), currentPage: page, totalUsers: count } });
    } catch (e) { console.error('[admin/users]', e.message); res.status(500).json({ success: false, error: 'Could not load the players. Please try again.' }); }
});

app.get('/admin/user/:userId', verifyAdmin, async (req, res) => {
    try {
        const user = await User.findOne({ userId: req.params.userId });
        if (!user) return res.status(404).json({ success: false });
        const recentBets = await Bet.find({ userId: req.params.userId }).sort({ time: -1 }).limit(10);
        const recentTransactions = await Transaction.find({ userId: req.params.userId }).sort({ createdAt: -1 }).limit(10);
        res.json({ success: true, data: { user, recentBets: recentBets.map(mapBet), recentTransactions: recentTransactions.map(mapTx) } });
    } catch (e) { res.status(500).json({ success: false }); }
});

app.post('/admin/user/toggle-flag', verifyAdmin, async (req, res) => {
    try {
        if (typeof req.body.userId !== 'string' || !req.body.userId) return res.status(400).json({ success: false, error: 'userId is required' });
        const user = await User.findOne({ userId: req.body.userId });
        if (!user) return res.status(404).json({ success: false });
        user.isFlagged = !user.isFlagged;
        await user.save();

        // Notify Account Status update if flagged
        if (user.isFlagged) {
            createNotification(io, {
                uid: req.body.userId,
                title: 'Account Restricted ⚠️',
                body: 'Your account has been flagged for review. Please contact support.',
                type: 'account',
                priority: 'high',
                route: '/profile',
                category: 'security',
                icon: 'warning',
                idempotencyKey: `flag_${req.body.userId}_${Date.now()}`
            });
        }

        res.json({ success: true, isFlagged: user.isFlagged });
    } catch (e) { res.status(500).json({ success: false }); }
});

// Support: lets a player whose name was locked by an approved withdrawal
// change it again, for example after a name change. Their next approved
// withdrawal locks the name it was checked against.
app.post('/admin/user/unlock-payout-name', verifyAdmin, async (req, res) => {
    try {
        if (typeof req.body.userId !== 'string' || !req.body.userId) return res.status(400).json({ success: false, error: 'userId is required' });
        const r = await User.updateOne({ userId: req.body.userId }, { $set: { 'payoutIdentity.lockedAt': null } });
        if (!r.matchedCount) return res.status(404).json({ success: false, error: 'Player not found' });
        try { await kycStore.writePayoutLock(req.body.userId, null); }
        catch (err) { console.error('[admin/unlock-payout-name] could not mark the name as unlocked in Firestore:', err.message); }
        res.json({ success: true });
    } catch (e) {
        console.error('[admin/unlock-payout-name]', e.message);
        res.status(500).json({ success: false, error: 'Could not unlock the name. Please try again.' });
    }
});

// Identity checks (KYC). The submissions are in Firestore (utils/kycStore.js);
// a review also sets kycStatus on the player's record here, which is what the
// withdrawal check reads.
const KYC_UID_RE = /^[A-Za-z0-9_-]{1,128}$/;

app.get('/admin/kyc', verifyAdmin, async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : 'pending';
    if (!kycStore.KYC_STATUSES.includes(status)) return res.status(400).json({ success: false, error: 'status must be pending, verified or rejected' });
    try {
        res.json({ success: true, data: await kycStore.listKyc(status) });
    } catch (e) {
        console.error('[admin/kyc]', e.message);
        res.status(502).json({ success: false, error: 'Could not load the KYC submissions. Please try again.' });
    }
});

async function reviewKyc(req, res, status) {
    const uid = req.params.uid;
    if (!KYC_UID_RE.test(uid)) return res.status(400).json({ success: false, error: 'Invalid player id' });
    let rejectionReason = null;
    if (status === 'rejected') {
        rejectionReason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
        if (!rejectionReason) return res.status(400).json({ success: false, error: 'A reason is required' });
        if (rejectionReason.length > 300) return res.status(400).json({ success: false, error: 'Keep the reason to 300 characters' });
    }
    try {
        const record = await kycStore.getKyc(uid);
        if (!record || !record.kyc.status) return res.status(404).json({ success: false, error: 'This player has not submitted KYC' });
        const user = await User.findOne({ userId: uid }).select('kycStatus').lean();
        if (!user) return res.status(404).json({ success: false, error: 'This player has no account on the game server yet' });
        const previous = user.kycStatus || 'none';

        // The game record first: it is the one money depends on. If the
        // Firestore record then cannot be changed, it is put back, so the two
        // never disagree and the admin can simply try again.
        await User.updateOne({ userId: uid }, { $set: { kycStatus: status } });
        try {
            await kycStore.writeKycReview(uid, { status, reviewedBy: req.user.uid, rejectionReason });
        } catch (e) {
            await User.updateOne({ userId: uid, kycStatus: status }, { $set: { kycStatus: previous } })
                .catch(err => console.error('[admin/kyc] could not put back kycStatus for a player:', err.message));
            console.error('[admin/kyc] Firestore review write failed:', e.message);
            return res.status(502).json({ success: false, error: "Could not update the player's KYC record, so nothing was changed. Please try again." });
        }

        createNotification(io, status === 'verified' ? {
            uid,
            title: 'Identity Verified ✅',
            body: 'Your identity check was approved.',
            type: 'kyc',
            priority: 'high',
            route: '/kyc',
            category: 'security',
            icon: 'verified_user',
            idempotencyKey: `kyc_verified_${uid}_${Date.now()}`
        } : {
            uid,
            title: 'Identity Check Unsuccessful',
            body: `We could not verify your identity. Reason: ${rejectionReason}. Please check your details and submit again.`,
            type: 'kyc',
            priority: 'high',
            route: '/kyc',
            category: 'security',
            icon: 'error_outline',
            idempotencyKey: `kyc_rejected_${uid}_${Date.now()}`
        });
        res.json({ success: true, data: { uid, kycStatus: status } });
    } catch (e) {
        console.error('[admin/kyc review]', e.message);
        res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' });
    }
}

app.post('/admin/kyc/:uid/approve', verifyAdmin, (req, res) => reviewKyc(req, res, 'verified'));
app.post('/admin/kyc/:uid/reject', verifyAdmin, (req, res) => reviewKyc(req, res, 'rejected'));

app.post('/admin/user/adjust-balance', verifyAdmin, validate(schemas.adjustBalance), async (req, res) => {
    // Rounded, not floored: Math.floor(-10.5 * 100) is right, but a credit typed
    // as 0.29 is 28.999... kobo in floating point and lost a kobo.
    const kobo = Math.round(req.body.amount * 100);
    if (kobo === 0) return res.status(400).json({ success: false, error: "Enter an amount of at least ₦0.01" });
    const session = await mongoose.startSession();
    let done = null; // { balance, txId }, sent to the player once committed
    try {
        await session.withTransaction(async () => {
            done = null;
            const targetUser = await User.findOne({ userId: req.body.userId }).session(session);
            if (!targetUser) {
                throw new Error("User not found");
            }

            let filter = { userId: req.body.userId };
            if (kobo < 0) {
                filter.balance = { $gte: Math.abs(kobo) };
            }

            const user = await User.findOneAndUpdate(
                filter,
                { $inc: { balance: kobo } },
                { session, new: true }
            );

            if (!user) {
                throw new Error("Insufficient funds for debit adjustment");
            }

            // The "Admin Adjustment:" description is how the dashboard tells an
            // admin credit from a bonus (loadAdminStats); keep it.
            const tx = await Transaction.create([{ userId: req.body.userId, type: kobo > 0 ? 'bonus' : 'adjustment', amount: kobo, balanceAfter: user.balance, description: `Admin Adjustment: ${req.body.reason}`, processedBy: req.user.uid, processedAt: new Date() }], { session });
            done = { balance: user.balance, txId: tx[0]._id };
        });

        // Only once committed: a failed adjustment used to tell the player it
        // had been made.
        io.to(req.body.userId).emit("balance_update", { balance: done.balance / 100 });
        createNotification(io, {
            uid: req.body.userId,
            title: kobo > 0 ? 'Wallet Credited 💸' : 'Wallet Debited 📉',
            body: `Your wallet has been ${kobo > 0 ? 'credited' : 'debited'} by ₦${(Math.abs(kobo) / 100).toLocaleString()}. Reason: ${req.body.reason}`,
            type: 'wallet',
            priority: 'high',
            route: '/transaction_history',
            category: 'finance',
            icon: kobo > 0 ? 'account_balance_wallet' : 'remove_circle',
            idempotencyKey: `adj_${done.txId}`
        });
        invalidateAdminStats();
        adminIo.emit("stats_update");
        res.json({ success: true });
    } catch (e) { res.status(400).json({ success: false, error: e.message }); } finally { session.endSession(); }
});

app.get('/admin/transactions', verifyAdmin, async (req, res) => {
    try {
        const { type, status, userId } = req.query;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
        let query = {};
        if (type) query.type = type;
        if (status) query.status = status;
        if (userId) query.userId = userId;

        const transactions = await Transaction.find(query).sort({ createdAt: -1 }).limit(limit).skip((page - 1) * limit);
        res.json({ success: true, data: transactions.map(mapTx) });
    } catch (e) { res.status(500).json({ success: false }); }
});

app.get('/admin/round-history', verifyAdmin, async (req, res) => {
    try {
        const {
            page = 1,
            limit = 20,
            roundId,
            winningColor,
            isForced,
            startDate,
            endDate,
            sort = 'desc'
        } = req.query;

        let query = {};
        if (roundId) query.roundId = { $regex: roundId, $options: 'i' };
        if (winningColor) query.winningColor = winningColor;
        if (isForced !== undefined && isForced !== '') query.isForced = isForced === 'true';

        if (startDate || endDate) {
            query.createdAt = {};
            if (startDate) query.createdAt.$gte = new Date(startDate);
            if (endDate) query.createdAt.$lte = new Date(endDate);
        }

        const history = await Round.find(query)
            .sort({ createdAt: sort === 'desc' ? -1 : 1 })
            .limit(limit * 1)
            .skip((page - 1) * limit);

        const count = await Round.countDocuments(query);
        res.json({
            success: true,
            data: {
                history: history.map(h => {
                    const obj = h.toObject();
                    return {
                        ...obj,
                        totalPool: (obj.totalPool || 0) / 100,
                        greenPool: (obj.greenPool || 0) / 100,
                        purplePool: (obj.purplePool || 0) / 100,
                        bluePool: (obj.bluePool || 0) / 100,
                        totalPayout: (obj.totalPayout || 0) / 100,
                        freeBetStake: (obj.freeBetStake || 0) / 100,
                        houseProfit: (obj.houseProfit || 0) / 100,
                        riskSnapshot: obj.riskSnapshot ? {
                            green: (obj.riskSnapshot.green || 0) / 100,
                            purple: (obj.riskSnapshot.purple || 0) / 100,
                            blue: (obj.riskSnapshot.blue || 0) / 100
                        } : null,
                        winningPlayers: (obj.winningPlayers || []).map(p => ({ ...p, betAmount: (p.betAmount || 0) / 100, winningAmount: (p.winningAmount || 0) / 100 })),
                        losingPlayers: (obj.losingPlayers || []).map(p => ({ ...p, betAmount: (p.betAmount || 0) / 100 })),
                        colorStats: obj.colorStats ? {
                            green: { ...obj.colorStats.green, amount: (obj.colorStats.green.amount || 0) / 100 },
                            purple: { ...obj.colorStats.purple, amount: (obj.colorStats.purple.amount || 0) / 100 },
                            blue: { ...obj.colorStats.blue, amount: (obj.colorStats.blue.amount || 0) / 100 }
                        } : null
                    };
                }),
                totalPages: Math.ceil(count / limit),
                currentPage: parseInt(page),
                totalRounds: count
            }
        });
    } catch (e) {
        console.error(e);
        res.status(500).json({ success: false });
    }
});

// Admin Configuration Initializer
async function initConfig() {
    const defaultConfig = [
        // Referral programme. Read through utils/referralConfig.js, which falls back
        // to these same values if a key is missing.
        { key: 'referral_enabled', value: true, description: 'Referral programme on/off. Off: codes are not accepted at sign-up and no free bets are granted. Progress already made keeps counting, and a referral completed while it is off is granted with the first cash bet after it is back on. Free bets already granted stay usable.' },
        { key: 'referral_reward_amount', value: 100000, description: 'Free bet each side receives when a referral qualifies, in Kobo (100000 = ₦1,000)' },
        { key: 'min_referral_deposit', value: 500000, description: 'What a referred player must deposit in total to qualify, in Kobo. Every deposit counts, not just the first (500000 = ₦5,000)' },
        { key: 'min_gameplay_requirement', value: 500000, description: 'What a referred player must then stake, in Kobo. Bets count once the deposit requirement is met; free bets never count (500000 = ₦5,000)' },

        // Referral free bet. Read by utils/referralProcessor.js when a reward is
        // granted; falls back to 7 there too, so a missing key is never fatal.
        { key: 'free_bet_expiry_days', value: 7, description: 'Days a referral free bet stays usable after it is granted' },

        // The "Update required" screen (GET /app-version, utils/appVersion.js).
        { key: 'min_app_build', value: 0, description: 'Oldest app build number allowed to play; older installs are asked to update. 0 = no minimum. Raise it to a release\'s build number to make everyone move to it' },
        { key: 'app_update_url', value: 'https://colorpool.com.ng', description: 'Where the Update button sends players. Must start with https://' },

        // Withdrawals (utils/payouts.js).
        { key: 'auto_payout_enabled', value: true, description: 'On: approving a withdrawal sends the money to the player\'s bank through Paystack Transfers at once. Off: approving only marks it as paid, and the money is sent by hand' },
        // Paying by hand: the payout-time notice and the Paystack Starter limit
        // counter (utils/payoutSettings.js).
        ...payoutSettings.CONFIG_DEFAULTS,

        // Phase 5: Bonus Configurations
        { key: 'welcome_bonus_enabled', value: true, description: 'Enable Welcome Bonus for new users' },
        { key: 'welcome_bonus', value: 100000, description: 'Welcome Bonus amount in Kobo (₦1000)' },
        // The first deposit free bet and the weekly leaderboard (utils/promotions.js),
        // changed from Promotions in the admin app.
        ...promotions.CONFIG_DEFAULTS,

        // Phase 8: Conversion & Withdrawal Rules
        { key: 'restrict_withdrawal_with_active_bonus', value: false, description: 'Prevent withdrawal if user has locked bonuses' },
        { key: 'min_deposit_wager_multiplier', value: 1, description: 'Required wagering multiplier of total deposits before withdrawal (Anti-Money Laundering)' },

        // Default Wagering Requirements per type (can be overriden by campaigns)
        { key: 'welcome_bonus_wagering_multiplier', value: 3, description: 'Wagering requirement multiplier for Welcome Bonus' },
        { key: 'welcome_bonus_min_rounds', value: 5, description: 'Minimum rounds required for Welcome Bonus' }
    ];

    // Settings no code reads any more. Left in the database they look like
    // switches that work: min_deposit_for_referral said N2,000 while the rule in
    // force, min_referral_deposit, was N5,000, and settings are edited by hand.
    // referral_reward_wagering_multiplier belonged to the cash reward the free bet
    // replaced; referral_qualification_enabled was never read at all.
    // The first_deposit_bonus keys belonged to the First Deposit Bonus, which the
    // first deposit free bet replaced (utils/promotions.js).
    const retiredConfigKeys = ['min_deposit_for_referral', 'referral_qualification_enabled', 'referral_reward_wagering_multiplier', ...promotions.RETIRED_CONFIG_KEYS];

    await Promise.all(defaultConfig.map(async (conf) => {
        try {
            console.log(`[STARTUP] Initializing config key: ${conf.key}...`);
            await Config.findOneAndUpdate(
                { key: conf.key },
                // The value only when the key is new, so a setting someone changed is
                // never put back. The description always follows what the code does.
                { $setOnInsert: { key: conf.key, value: conf.value }, $set: { description: conf.description } },
                { upsert: true }
            );
            console.log(`✅ [STARTUP] Config key initialized: ${conf.key}`);
        } catch (confErr) {
            if (confErr.code === 11000) {
                const existingConf = await Config.findOne({ key: conf.key });
                if (existingConf) {
                    console.log(`ℹ️ [STARTUP] Config key verified to exist (concurrent insert handled): ${conf.key}`);
                } else {
                    console.error(`❌ [STARTUP FATAL] Config key ${conf.key} reported duplicate key 11000 but record not found:`, confErr.message);
                    throw confErr;
                }
            } else {
                console.error(`❌ [STARTUP FATAL] Failed to initialize config key ${conf.key}:`, confErr.message || confErr);
                throw confErr;
            }
        }
    }));

    const retired = await Config.deleteMany({ key: { $in: retiredConfigKeys } });
    if (retired.deletedCount > 0) {
        console.log(`[STARTUP] Removed ${retired.deletedCount} retired config key(s) that nothing reads: ${retiredConfigKeys.join(', ')}`);
    }
}

app.use((err, req, res, next) => {
    if (err && (err.message.includes('Rate limiting service unavailable') || err.message.includes('Redis'))) {
        return res.status(503).json({ success: false, error: "Service temporarily unavailable due to rate limiter storage outage. Please try again later." });
    }
    next(err);
});

if (MONGO_URI) {
    mongoose.connection.on('disconnected', () => {
        serverReady = false;
        gameReady = false;
        financialReady = false;
    });
    mongoose.connection.on('connected', () => {
        serverReady = true;
        financialReady = true;
    });

    const MONGODB_MAX_POOL_SIZE = parseInt(process.env.MONGODB_MAX_POOL_SIZE || "100", 10);
    const MONGODB_MIN_POOL_SIZE = parseInt(process.env.MONGODB_MIN_POOL_SIZE || "10", 10);
    const MONGODB_MAX_CONNECTING = parseInt(process.env.MONGODB_MAX_CONNECTING || "20", 10);
    const MONGODB_WAIT_QUEUE_TIMEOUT_MS = parseInt(process.env.MONGODB_WAIT_QUEUE_TIMEOUT_MS || "5000", 10);

    console.log(`[STARTUP] Connecting to MongoDB (maxPoolSize: ${MONGODB_MAX_POOL_SIZE}, minPoolSize: ${MONGODB_MIN_POOL_SIZE}, maxConnecting: ${MONGODB_MAX_CONNECTING})...`);
    mongoose.connect(MONGO_URI, {
        maxPoolSize: MONGODB_MAX_POOL_SIZE,
        minPoolSize: MONGODB_MIN_POOL_SIZE,
        maxConnecting: MONGODB_MAX_CONNECTING,
        waitQueueTimeoutMS: MONGODB_WAIT_QUEUE_TIMEOUT_MS
    }).then(async () => {
        console.log("✅ [STARTUP] DB Connected successfully.");

        const HOST = process.env.HOST || '0.0.0.0';
        console.log(`[STARTUP] Starting HTTP server listen on ${HOST}:${PORT}...`);
        server.listen(PORT, HOST, () => {
            console.log(`🚀 Server running on ${HOST}:${PORT}`);
            console.log(`[INSTANCE_ID] ${INSTANCE_ID}`);
        });

        console.log("[STARTUP] Connecting Redis clients...");
        await pubClient.connect();
        await subClient.connect();
        await stateSubClient.connect();
        console.log("✅ [STARTUP] Redis Connected successfully.");
        serverReady = true;
        financialReady = true;

        // Background initialization tasks (non-blocking)
        (async () => {
            try {
                console.log("[STARTUP] Subscribing to 'game_state_updates'...");
                await stateSubClient.subscribe('game_state_updates', (message) => {
                    if (!isMaster) {
                        try {
                            const updatedGame = JSON.parse(message);
                            if (isValidGameState(updatedGame)) {
                                if (updatedGame.stateVersion > stateVersion) {
                                    game = updatedGame;
                                    stateVersion = updatedGame.stateVersion;
                                }
                            }
                        } catch (e) {}
                    }
                });
                console.log("✅ [STARTUP] Redis subscription established.");

                try {
                    await Promise.all([MasterControl.init(), ActiveRound.init()]);
                } catch (idxErr) {
                    console.error('[STARTUP] Index check warning (continuing):', idxErr.message);
                }
                console.log("[STARTUP] Running initial leader election / round synchronization...");
                await electLeader(true);
                gameReady = true;
                console.log("✅ [STARTUP] Leader election / round synchronization completed.");

                if (!global.electionTimerSet) {
                    setInterval(electLeader, 2000);
                    global.electionTimerSet = true;
                }

                if (!global.gameLoopStarted) {
                    console.log("[STARTUP] Starting game loop...");
                    startGameLoop();
                    global.gameLoopStarted = true;
                    console.log("✅ [STARTUP] Game loop started.");
                }

                console.log("[STARTUP] Initializing admin configurations...");
                await initConfig();
                console.log("✅ [STARTUP] Admin configurations initialized.");

                // Withdrawals on their way are checked with Paystack every few
                // minutes, in case a webhook was missed (utils/payouts.js).
                // PAYOUT_RECONCILE_MS changes how often (tests make it rare).
                payouts.startReconciler({ everyMs: parseInt(process.env.PAYOUT_RECONCILE_MS || '', 10) || undefined });
                // The same for owner withdrawals (utils/ownerPayouts.js).
                ownerPayouts.startReconciler({ everyMs: parseInt(process.env.PAYOUT_RECONCILE_MS || '', 10) || undefined });
                // The weekly leaderboard: records when it first ran, then gives out
                // each finished week's prizes (utils/promotions.js).
                try {
                    await promotions.ensureStartedAt();
                    promotions.startAwarder({ everyMs: parseInt(process.env.LEADERBOARD_AWARD_MS || '', 10) || undefined });
                } catch (promoErr) {
                    console.error('[STARTUP] Leaderboard not started:', promoErr.message);
                }
            } catch (bgErr) {
                console.error("❌ [STARTUP BACKGROUND ERROR]", bgErr.stack || bgErr.message);
            }
        })();
    }).catch(e => {
        console.error("❌ [STARTUP FATAL] Backend startup failed during connection phase:");
        console.error(e.stack || e.message || e);
        process.exit(1);
    });
}
