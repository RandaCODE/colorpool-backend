/**
 * COLORPOOL STAGE 2C-1A: ADMIN BALANCE ADJUSTMENT SAFETY TEST SCRIPT
 */

const axios = require('axios');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '../.env') });

const packageJsonPath = path.join(__dirname, '../package.json');
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
const ENTRYPOINT = packageJson.main || 'index.js';

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/colorpool_test?replicaSet=rs0";
const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const TEST_TOKEN_1 = process.env.TEST_TOKEN_1;
const TEST_UID_1 = process.env.TEST_UID_1;
const TEST_UID_2 = process.env.TEST_UID_2;

const PORT_ADMIN_TEST = 3003;
let serverProcess;

const delay = (ms) => new Promise(res => setTimeout(res, ms));

async function runTests() {
    console.log("Starting Admin Balance Adjustment Safety Tests...");
    await mongoose.connect(MONGO_URI);

    if (mongoose.connection.db.databaseName !== 'colorpool_test') {
        throw new Error("Safe database target must be 'colorpool_test'.");
    }
    await mongoose.connection.db.dropDatabase();

    const User = mongoose.model('User', new mongoose.Schema({ userId: String, balance: Number, isAdmin: Boolean }, { strict: false }));
    const Transaction = mongoose.model('Transaction', new mongoose.Schema({}, { strict: false }));

    await User.updateOne({ userId: TEST_UID_1 }, { $set: { balance: 1000000, isAdmin: true, email: "admin@example.com" } }, { upsert: true });
    await User.updateOne({ userId: TEST_UID_2 }, { $set: { balance: 1000000, isAdmin: false, email: "user@example.com" } }, { upsert: true });

    console.log(`Spawning test instance on port ${PORT_ADMIN_TEST}...`);
    serverProcess = spawn(process.execPath, [ENTRYPOINT], {
        env: { ...process.env, PORT: PORT_ADMIN_TEST, MONGO_URI, REDIS_URL, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true' },
        cwd: path.join(__dirname, '../')
    });

    serverProcess.stdout.on('data', d => process.stdout.write(`[Server STDOUT] ${d}`));
    serverProcess.stderr.on('data', d => process.stderr.write(`[Server STDERR] ${d}`));

    let ready = false;
    for (let i = 0; i < 80; i++) {
        try {
            const res = await axios.get(`http://localhost:${PORT_ADMIN_TEST}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 5000 });
            if (res.status === 200) { ready = true; break; }
        } catch (e) {}
        await delay(500);
    }
    if (!ready) throw new Error("Test server failed to start.");

    const endpoint = `http://localhost:${PORT_ADMIN_TEST}/admin/user/adjust-balance`;
    const headers = { Authorization: `Bearer ${TEST_TOKEN_1}`, 'Content-Type': 'application/json' };

    try {
        // Test 1: Valid positive adjustment (credit ₦5,000 / 500,000 Kobo)
        console.log("Running Test 1: Valid positive adjustment...");
        let res = await axios.post(endpoint, { userId: TEST_UID_2, amount: 5000, reason: "Bonus" }, { headers });
        if (!res.data.success) throw new Error("Test 1 failed");
        let u2 = await User.findOne({ userId: TEST_UID_2 });
        if (u2.balance !== 1500000) throw new Error(`Test 1 balance incorrect: ${u2.balance}`);
        console.log("✅ Test 1 Passed.");

        // Test 2: Valid debit leaving a positive balance (debit ₦2,000 / 200,000 Kobo)
        console.log("Running Test 2: Valid debit leaving positive balance...");
        res = await axios.post(endpoint, { userId: TEST_UID_2, amount: -2000, reason: "Correction" }, { headers });
        if (!res.data.success) throw new Error("Test 2 failed");
        u2 = await User.findOne({ userId: TEST_UID_2 });
        if (u2.balance !== 1300000) throw new Error(`Test 2 balance incorrect: ${u2.balance}`);
        console.log("✅ Test 2 Passed.");

        // Test 3: Debit equal to available balance (debit ₦13,000 / 1,300,000 Kobo)
        console.log("Running Test 3: Debit equal to available balance...");
        res = await axios.post(endpoint, { userId: TEST_UID_2, amount: -13000, reason: "Zero out" }, { headers });
        if (!res.data.success) throw new Error("Test 3 failed");
        u2 = await User.findOne({ userId: TEST_UID_2 });
        if (u2.balance !== 0) throw new Error(`Test 3 balance incorrect: ${u2.balance}`);
        console.log("✅ Test 3 Passed.");

        // Test 4: Debit exceeding available balance (debit ₦1,000 when balance is 0)
        console.log("Running Test 4: Debit exceeding available balance...");
        try {
            await axios.post(endpoint, { userId: TEST_UID_2, amount: -1000, reason: "Overdraw" }, { headers });
            throw new Error("Expected 400 error for exceeding balance");
        } catch (err) {
            if (!err.response || err.response.status !== 400) throw err;
            console.log("✅ Test 4 Passed (Correctly rejected).");
        }

        // Test 5: Two concurrent debits whose combined value exceeds the balance (Balance: ₦5,000 / 500,000 Kobo; Debits: ₦4,000 each concurrently)
        console.log("Running Test 5: Two concurrent debits exceeding balance...");
        await User.updateOne({ userId: TEST_UID_2 }, { $set: { balance: 500000 } });
        const p1 = axios.post(endpoint, { userId: TEST_UID_2, amount: -4000, reason: "Concurrent 1" }, { headers });
        const p2 = axios.post(endpoint, { userId: TEST_UID_2, amount: -4000, reason: "Concurrent 2" }, { headers });
        const settled = await Promise.allSettled([p1, p2]);
        const successes = settled.filter(s => s.status === 'fulfilled');
        const failures = settled.filter(s => s.status === 'rejected');
        if (successes.length !== 1 || failures.length !== 1) {
            throw new Error(`Expected exactly 1 success and 1 failure for concurrent debits, got ${successes.length} successes, ${failures.length} failures.`);
        }
        u2 = await User.findOne({ userId: TEST_UID_2 });
        if (u2.balance !== 100000) throw new Error(`Final balance after concurrent debits incorrect: ${u2.balance}`);
        console.log("✅ Test 5 Passed.");

        // Test 6: Unknown user
        console.log("Running Test 6: Unknown user...");
        try {
            await axios.post(endpoint, { userId: "non_existent_user_999", amount: 1000, reason: "Ghost" }, { headers });
            throw new Error("Expected 400 error for unknown user");
        } catch (err) {
            if (!err.response || err.response.status !== 400) throw err;
            console.log("✅ Test 6 Passed (Correctly rejected).");
        }

        // Test 7: Failed adjustment leaves transaction count and wallet balance unchanged
        console.log("Running Test 7: Failed adjustment leaves tx count and balance unchanged...");
        const preTxCount = await Transaction.countDocuments({ userId: TEST_UID_2 });
        const preBal = (await User.findOne({ userId: TEST_UID_2 })).balance;
        try {
            await axios.post(endpoint, { userId: TEST_UID_2, amount: -999999, reason: "Too much" }, { headers });
        } catch (e) {}
        const postTxCount = await Transaction.countDocuments({ userId: TEST_UID_2 });
        const postBal = (await User.findOne({ userId: TEST_UID_2 })).balance;
        if (preTxCount !== postTxCount || preBal !== postBal) {
            throw new Error("Failed adjustment modified transaction count or wallet balance!");
        }
        console.log("✅ Test 7 Passed.");

        console.log("🎉 ALL ADMIN ADJUSTMENT SAFETY TESTS PASSED SUCCESSFULLY!");
    } finally {
        if (serverProcess) serverProcess.kill('SIGKILL');
        await mongoose.disconnect();
    }
}

runTests().catch(err => {
    console.error("❌ Test Suite Failed:", err);
    if (serverProcess) serverProcess.kill('SIGKILL');
    mongoose.disconnect();
    process.exit(1);
});
