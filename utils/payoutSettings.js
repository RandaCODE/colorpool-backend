// Paying players by hand while Paystack Transfers are not available (a Paystack
// Starter Business cannot send money to other people's accounts):
//  - payout_notice: what the app tells players about when they will be paid,
//    shown on the withdraw screens (GET /payout/info).
//  - paystack_starter_limit: a Starter Business can collect only so much in its
//    lifetime, in naira. The admin dashboard shows what has been collected
//    against it, so deposits stopping never comes as a surprise. 0 hides the
//    counter, for a Registered Business, which has no such limit.
// Both are changed from the admin app (POST /admin/payout-settings).
const { Config, Transaction } = require('../models');

const DEFAULT_NOTICE = 'Withdrawals are checked and paid within 24 hours.';
const DEFAULT_STARTER_LIMIT = 8000000;
const MAX_NOTICE_LENGTH = 200;

const CONFIG_DEFAULTS = [
    { key: 'payout_notice', value: DEFAULT_NOTICE, description: 'What the app tells players about when withdrawals are paid, on the withdraw screens. Changed from Payout queue in the admin app' },
    { key: 'paystack_starter_limit', value: DEFAULT_STARTER_LIMIT, description: 'Lifetime collections limit of a Paystack Starter Business, in naira, for the admin dashboard counter (Paystack lists N8,000,000 for Nigeria). 0 hides the counter' }
];

async function read() {
    const rows = await Config.find({ key: { $in: CONFIG_DEFAULTS.map(c => c.key) } }).select('key value').lean();
    const get = k => (rows.find(r => r.key === k) || {}).value;
    const notice = typeof get('payout_notice') === 'string' && get('payout_notice').trim() ? get('payout_notice').trim() : DEFAULT_NOTICE;
    const limit = Number(get('paystack_starter_limit'));
    return { payoutNotice: notice, starterLimit: Number.isFinite(limit) && limit >= 0 ? limit : DEFAULT_STARTER_LIMIT };
}

// Every deposit the server records came through Paystack: /verify-payment and
// the webhook are the only ways one is credited (admin credits are 'bonus').
// Read on the {status, type} index. Naira.
async function paystackCollected() {
    const rows = await Transaction.aggregate([
        { $match: { status: 'success', type: 'deposit' } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 }, first: { $min: '$createdAt' }, last: { $max: '$createdAt' } } }
    ]);
    const r = rows[0] || {};
    return { total: (r.total || 0) / 100, count: r.count || 0, first: r.first || null, last: r.last || null };
}

// For the admin app: both settings and the counter.
async function adminView() {
    const [s, c] = await Promise.all([read(), paystackCollected()]);
    const percent = s.starterLimit > 0 ? Math.round((c.total / s.starterLimit) * 1000) / 10 : null;
    const level = percent === null ? 'off' : percent >= 90 ? 'danger' : percent >= 75 ? 'warning' : 'ok';
    return {
        ...s,
        collected: c.total,
        depositCount: c.count,
        firstDepositAt: c.first,
        lastDepositAt: c.last,
        percent,
        level,
        remaining: s.starterLimit > 0 ? Math.max(0, s.starterLimit - c.total) : null
    };
}

// Either or both; checked by the route's Joi schema first.
async function save({ payoutNotice, starterLimit }) {
    const now = new Date();
    const writes = [];
    const put = (key, value) => {
        const d = CONFIG_DEFAULTS.find(c => c.key === key);
        writes.push(Config.findOneAndUpdate(
            { key },
            { $set: { value, updatedAt: now }, $setOnInsert: { key, description: d.description } },
            { upsert: true }
        ));
    };
    if (typeof payoutNotice === 'string') put('payout_notice', payoutNotice.trim());
    if (typeof starterLimit === 'number') put('paystack_starter_limit', starterLimit);
    await Promise.all(writes);
}

module.exports = { CONFIG_DEFAULTS, DEFAULT_NOTICE, DEFAULT_STARTER_LIMIT, MAX_NOTICE_LENGTH, read, paystackCollected, adminView, save };
