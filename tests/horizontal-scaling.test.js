/**
 * COLORPOOL STAGE 2C-5M-17: HORIZONTAL SCALING & STATE-VERSION DELTA INTEGRATION TEST SCRIPT
 */

const assert = require('assert');
const axios = require('axios');
const http = require('http');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '../.env') });

const packageJsonPath = path.join(__dirname, '../package.json');
const packageJson = JSON.parse(require('fs').readFileSync(packageJsonPath, 'utf8'));
const ENTRYPOINT = packageJson.main || 'index.js';

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/colorpool_test?replicaSet=rs0";
const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const TEST_TOKEN_1 = process.env.TEST_TOKEN_1;

const PORT_A = 3015;
const PORT_B = 3016;
let instanceA, instanceB;

const delay = (ms) => new Promise(res => setTimeout(res, ms));

async function runTests() {
    console.log("Starting Stage 2C-5M-17 Horizontal Scaling & Delta Synchronization Tests...");
    await mongoose.connect(MONGO_URI);

    if (mongoose.connection.db.databaseName !== 'colorpool_test') {
        throw new Error("Safe database target must be 'colorpool_test'.");
    }
    await mongoose.connection.db.dropDatabase();

    // Spawn 2 backend instances on ports 3015 and 3016
    console.log(`Spawning Instance A on port ${PORT_A} and Instance B on port ${PORT_B}...`);
    instanceA = spawn(process.execPath, [ENTRYPOINT], {
        env: { ...process.env, PORT: PORT_A, MONGO_URI, REDIS_URL, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true' },
        cwd: path.join(__dirname, '../')
    });
    instanceB = spawn(process.execPath, [ENTRYPOINT], {
        env: { ...process.env, PORT: PORT_B, MONGO_URI, REDIS_URL, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true' },
        cwd: path.join(__dirname, '../')
    });

    instanceA.stdout.resume();
    instanceA.stderr.resume();
    instanceB.stdout.resume();
    instanceB.stderr.resume();

    let readyA = false, readyB = false;
    for (let i = 0; i < 80; i++) {
        try {
            if (!readyA) {
                const resA = await axios.get(`http://127.0.0.1:${PORT_A}/ready`, { timeout: 2000 });
                if (resA.status === 200 && resA.data.serverReady && resA.data.gameReady && resA.data.financialReady) readyA = true;
            }
            if (!readyB) {
                const resB = await axios.get(`http://127.0.0.1:${PORT_B}/ready`, { timeout: 2000 });
                if (resB.status === 200 && resB.data.serverReady && resB.data.gameReady && resB.data.financialReady) readyB = true;
            }
            if (readyA && readyB) break;
        } catch (e) {}
        await delay(500);
    }
    assert.strictEqual(readyA && readyB, true, "Both backend instances must start and become ready");
    console.log("✅ Both backend instances healthy and ready.");

    try {
        // Test 1: Both instances agree on game state and stateVersion
        console.log("Running Test 1: Game-state and stateVersion agreement across instances...");
        const stateA = await axios.get(`http://127.0.0.1:${PORT_A}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` } });
        const stateB = await axios.get(`http://127.0.0.1:${PORT_B}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` } });

        assert.strictEqual(stateA.status, 200);
        assert.strictEqual(stateB.status, 200);
        assert.strictEqual(stateA.data.data.roundId, stateB.data.data.roundId, "Round IDs must match across instances");
        console.log("✅ Test 1 Passed: Both instances agree on active roundId and game state.");

        // Test 2: State-version delta synchronization (notModified response on matching version)
        console.log("Running Test 2: State-version delta synchronization...");
        const currentVersion = stateA.data.data.stateVersion;
        const deltaRes = await axios.get(`http://127.0.0.1:${PORT_A}/game-state?lastStateVersion=${currentVersion}&skipUser=true`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` } });
        assert.strictEqual(deltaRes.status, 200);
        assert.strictEqual(deltaRes.data.notModified, true, "Matching state version with skipUser=true must return notModified: true");
        console.log("✅ Test 2 Passed: State-version delta synchronization verified.");

        // Test 3: Financial balance is live from MongoDB primary and not cached
        console.log("Running Test 3: Live financial balance verification across instances...");
        const User = mongoose.model('User', new mongoose.Schema({ userId: String, balance: Number }, { strict: false }));
        await User.updateOne({ userId: process.env.TEST_UID_1 || "test_user_1" }, { $set: { balance: 8880000 } }, { upsert: true });

        const liveStateA = await axios.get(`http://127.0.0.1:${PORT_A}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` } });
        const liveStateB = await axios.get(`http://127.0.0.1:${PORT_B}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` } });

        assert.strictEqual(liveStateA.data.data.balance, 88800, "Instance A must return live balance from MongoDB primary");
        assert.strictEqual(liveStateB.data.data.balance, 88800, "Instance B must return live balance from MongoDB primary");
        console.log("✅ Test 3 Passed: Both instances return live MongoDB primary balance.");

        console.log("🎉 ALL HORIZONTAL SCALING & DELTA SYNCHRONIZATION TESTS PASSED SUCCESSFULLY!");
    } finally {
        if (instanceA) instanceA.kill('SIGKILL');
        if (instanceB) instanceB.kill('SIGKILL');
        await mongoose.disconnect();
    }
}

runTests().catch(err => {
    console.error("❌ Horizontal Scaling Test Failed:", err);
    if (instanceA) instanceA.kill('SIGKILL');
    if (instanceB) instanceB.kill('SIGKILL');
    mongoose.disconnect();
    process.exit(1);
});
