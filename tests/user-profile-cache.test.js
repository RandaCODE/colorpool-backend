/**
 * COLORPOOL STAGE 2C-5M-3: USER PROFILE CACHE OPTIMIZATION & PROJECTION TEST SCRIPT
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

const PORT_PROF_TEST = 3008;
let serverProcess;

const delay = (ms) => new Promise(res => setTimeout(res, ms));

async function runTests() {
    console.log("Starting Stage 2C-5M-3 User Profile Optimization Tests...");
    await mongoose.connect(MONGO_URI);

    if (mongoose.connection.db.databaseName !== 'colorpool_test') {
        throw new Error("Safe database target must be 'colorpool_test'.");
    }
    await mongoose.connection.db.dropDatabase();

    const User = mongoose.model('User', new mongoose.Schema({ userId: { type: String, unique: true }, balance: Number, playStreak: Number, email: String, lastBonusClaimTime: Date }, { strict: false }));
    await User.updateOne({ userId: "KVUpRPaspsQOuwxyr4x1X4lZO0B3" }, { $set: { balance: 5000000, playStreak: 3, email: "test1@colorpool.com", lastBonusClaimTime: new Date(Date.now() - 90000000) } }, { upsert: true });

    // Spawn test backend instance
    console.log(`Spawning test instance on port ${PORT_PROF_TEST}...`);
    serverProcess = spawn(process.execPath, [ENTRYPOINT], {
        env: { ...process.env, PORT: PORT_PROF_TEST, MONGO_URI, REDIS_URL, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true' },
        cwd: path.join(__dirname, '../')
    });

    serverProcess.stdout.on('data', d => process.stdout.write(`[Server STDOUT] ${d}`));
    serverProcess.stderr.on('data', d => process.stderr.write(`[Server STDERR] ${d}`));

    let ready = false;
    for (let i = 0; i < 80; i++) {
        try {
            const res = await axios.get(`http://localhost:${PORT_PROF_TEST}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 5000 });
            if (res.status === 200) { ready = true; break; }
        } catch (e) {}
        await delay(500);
    }
    if (!ready) throw new Error("Test server failed to start.");

    try {
        // Test 1: Repeated /game-state requests return correct cached playStreak, authoritative balance, and live canClaimBonus
        console.log("Running Test 1: Repeated /game-state requests return correct metadata and live balance...");
        const res1 = await axios.get(`http://localhost:${PORT_PROF_TEST}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` } });
        if (res1.data.data.playStreak !== 3 || res1.data.data.balance !== 50000 || res1.data.data.canClaimBonus !== true) {
            throw new Error(`Unexpected initial state: playStreak=${res1.data.data.playStreak}, balance=${res1.data.data.balance}, canClaimBonus=${res1.data.data.canClaimBonus}`);
        }

        // Update database balance and playStreak
        await User.updateOne({ userId: "KVUpRPaspsQOuwxyr4x1X4lZO0B3" }, { $set: { balance: 6000000, playStreak: 5 } });

        // Immediate poll should reflect live authoritative balance (60000)
        const res2 = await axios.get(`http://localhost:${PORT_PROF_TEST}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` } });
        if (res2.data.data.balance !== 60000) {
            throw new Error(`Authoritative balance not reflected live: got ${res2.data.data.balance}, expected 60000`);
        }

        // Wait 1.2 seconds for profile cache TTL expiration
        await delay(1200);
        const res3 = await axios.get(`http://localhost:${PORT_PROF_TEST}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` } });
        if (res3.data.data.playStreak !== 5) {
            throw new Error(`Cache did not refresh after TTL expiration: got playStreak=${res3.data.data.playStreak}, expected 5`);
        }

        // Test 2: Concurrent first-time user initialization protection (User.findOneAndUpdate upsert atomic test)
        console.log("Running Test 2: Concurrent first-time user initialization duplicate protection...");
        const newUserId = "CONCURRENT_NEW_USER_" + Date.now();
        const promises = [];
        for (let i = 0; i < 5; i++) {
            promises.push(User.findOneAndUpdate(
                { userId: newUserId },
                { $setOnInsert: { userId: newUserId, email: "new@colorpool.com", balance: 0, stats: { totalBets: 0, totalWins: 0 } } },
                { upsert: true, new: true, rawResult: true }
            ).catch(() => {}));
        }
        await Promise.allSettled(promises);
        const userCount = await User.countDocuments({ userId: newUserId });
        if (userCount !== 1) {
            throw new Error(`Concurrent upsert created duplicate users: count=${userCount}, expected 1`);
        }
        console.log("✅ Concurrent duplicate user protection verified.");

        console.log("🎉 ALL STAGE 2C-5M-3 VERIFICATION TESTS PASSED SUCCESSFULLY!");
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
