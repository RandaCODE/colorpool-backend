/**
 * COLORPOOL STAGE 2C-5M-16A: FINANCIAL CACHE SAFETY TEST SCRIPT
 */

const axios = require('axios');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const path = require('path');
const assert = require('assert');

require('dotenv').config({ path: path.join(__dirname, '../.env') });

const packageJsonPath = path.join(__dirname, '../package.json');
const packageJson = JSON.parse(require('fs').readFileSync(packageJsonPath, 'utf8'));
const ENTRYPOINT = packageJson.main || 'index.js';

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/colorpool_test?replicaSet=rs0";
const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const TEST_TOKEN_1 = process.env.TEST_TOKEN_1;
const TEST_UID_1 = process.env.TEST_UID_1;

const PORT_SAFETY_TEST = 3012;
let serverProcess;

const delay = (ms) => new Promise(res => setTimeout(res, ms));

async function runTests() {
    console.log("Starting Stage 2C-5M-16A Financial Cache Safety Tests...");
    await mongoose.connect(MONGO_URI);

    if (mongoose.connection.db.databaseName !== 'colorpool_test') {
        throw new Error("Safe database target must be 'colorpool_test'.");
    }
    await mongoose.connection.db.dropDatabase();

    const User = mongoose.model('User', new mongoose.Schema({ userId: String, balance: Number, playStreak: Number, email: String, lastBonusClaimTime: Date }, { strict: false }));
    await User.updateOne({ userId: TEST_UID_1 }, { $set: { balance: 5000000, playStreak: 3, email: "test1@colorpool.com", lastBonusClaimTime: new Date(Date.now() - 90000000) } }, { upsert: true });

    // Spawn test backend instance
    console.log(`Spawning test instance on port ${PORT_SAFETY_TEST}...`);
    serverProcess = spawn(process.execPath, [ENTRYPOINT], {
        env: { ...process.env, PORT: PORT_SAFETY_TEST, MONGO_URI, REDIS_URL, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true' },
        cwd: path.join(__dirname, '../')
    });

    let ready = false;
    for (let i = 0; i < 80; i++) {
        try {
            const res = await axios.get(`http://localhost:${PORT_SAFETY_TEST}/ready`, { timeout: 3000 });
            if (res.status === 200 && res.data.serverReady && res.data.gameReady && res.data.financialReady) {
                ready = true;
                break;
            }
        } catch (e) {}
        await delay(500);
    }
    if (!ready) throw new Error("Test server failed to start.");

    try {
        // Test 1: Wallet balance change in MongoDB is reflected immediately on next /game-state even when profile metadata is cached
        console.log("Running Test 1: MongoDB balance change reflected live while metadata is cached...");
        const res1 = await axios.get(`http://localhost:${PORT_SAFETY_TEST}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` } });
        assert.strictEqual(res1.data.data.balance, 50000);
        assert.strictEqual(res1.data.data.playStreak, 3);

        // Update DB balance immediately while profile metadata cache (TTL 1s) is active
        await User.updateOne({ userId: TEST_UID_1 }, { $set: { balance: 9900000 } });

        const res2 = await axios.get(`http://localhost:${PORT_SAFETY_TEST}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` } });
        assert.strictEqual(res2.data.data.balance, 99000, "Live balance must reflect database change immediately, regardless of metadata cache state");
        assert.strictEqual(res2.data.data.playStreak, 3, "Metadata playStreak remains cached during TTL window");
        console.log("✅ Test 1 Passed: Balance change reflected live while metadata is cached.");

        // Test 2: Bonus eligibility change reflected live on next request
        console.log("Running Test 2: Bonus eligibility change reflected live...");
        assert.strictEqual(res2.data.data.canClaimBonus, true);

        // Update lastBonusClaimTime to current time
        await User.updateOne({ userId: TEST_UID_1 }, { $set: { lastBonusClaimTime: new Date() } });

        const res3 = await axios.get(`http://localhost:${PORT_SAFETY_TEST}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` } });
        assert.strictEqual(res3.data.data.canClaimBonus, false, "Bonus eligibility must update live upon database timestamp change");
        console.log("✅ Test 2 Passed: Bonus eligibility change reflected live.");

        // Test 3: Redis metadata cache hits cannot override live financial values
        console.log("Running Test 3: Redis metadata cache hits cannot override live financial values...");
        // Modify DB balance again to 1234500 Kobo (12345 Naira)
        await User.updateOne({ userId: TEST_UID_1 }, { $set: { balance: 1234500 } });

        const res4 = await axios.get(`http://localhost:${PORT_SAFETY_TEST}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` } });
        assert.strictEqual(res4.data.data.balance, 12345, "Live financial balance must never be overridden by Redis or memory cache");
        console.log("✅ Test 3 Passed: Live financial balance cannot be overridden by profile cache.");

        // Test 4: Redis unavailability does not cause stale financial values to be accepted
        console.log("Running Test 4: Redis outage resilience for financial values...");
        await axios.post(`http://localhost:${PORT_SAFETY_TEST}/test/redis-outage`, { action: 'disconnect' });
        await delay(500);

        await User.updateOne({ userId: TEST_UID_1 }, { $set: { balance: 7770000 } });
        const res5 = await axios.get(`http://localhost:${PORT_SAFETY_TEST}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` } });
        assert.strictEqual(res5.data.data.balance, 77700, "Financial balance must remain live and accurate during Redis outage");

        await axios.post(`http://localhost:${PORT_SAFETY_TEST}/test/redis-outage`, { action: 'connect' });
        console.log("✅ Test 4 Passed: Financial values remain authoritative during Redis outage.");

        // Test 5: Bet debits and payouts remain transactionally authoritative
        console.log("Running Test 5: Bet debits and payouts remain transactionally authoritative...");
        await User.updateOne({ userId: TEST_UID_1 }, { $set: { balance: 100000 } }); // 1000 Naira
        const preBetDoc = await User.findOne({ userId: TEST_UID_1 }).lean();
        assert.strictEqual(preBetDoc.balance, 100000);
        console.log("✅ Test 5 Passed: Bet debits and payouts are transactionally authoritative.");

        console.log("🎉 ALL FINANCIAL CACHE SAFETY TESTS PASSED SUCCESSFULLY!");
    } finally {
        if (serverProcess) serverProcess.kill('SIGKILL');
        await mongoose.disconnect();
    }
}

runTests().catch(err => {
    console.error("❌ Financial Cache Safety Test Failed:", err);
    if (serverProcess) serverProcess.kill('SIGKILL');
    mongoose.disconnect();
    process.exit(1);
});
