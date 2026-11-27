/**
 * COLORPOOL STAGE 2C-4D: COMPLETE RATE-LIMITER OUTAGE VERIFICATION TEST SCRIPT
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

const PORT_SEC_TEST = 3005;
let serverProcess;

const delay = (ms) => new Promise(res => setTimeout(res, ms));

async function runTests() {
    console.log("Starting Complete Rate-Limiter Outage Verification Tests...");
    await mongoose.connect(MONGO_URI);

    if (mongoose.connection.db.databaseName !== 'colorpool_test') {
        throw new Error("Safe database target must be 'colorpool_test'.");
    }
    await mongoose.connection.db.dropDatabase();

    const User = mongoose.model('User', new mongoose.Schema({ userId: String, balance: Number, isAdmin: Boolean }, { strict: false }));
    await User.updateOne({ userId: "TEST_SEC_USER" }, { $set: { balance: 10000000, email: "secuser@example.com" } }, { upsert: true });

    try {
        // Spawn test backend instance
        console.log(`Spawning test instance on port ${PORT_SEC_TEST}...`);
        serverProcess = spawn(process.execPath, [ENTRYPOINT], {
            env: { ...process.env, PORT: PORT_SEC_TEST, MONGO_URI, REDIS_URL, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', CORS_ORIGINS: 'http://localhost:3000,http://trusted.com' },
            cwd: path.join(__dirname, '../')
        });

        serverProcess.stdout.on('data', d => process.stdout.write(`[Server STDOUT] ${d}`));
        serverProcess.stderr.on('data', d => process.stderr.write(`[Server STDERR] ${d}`));

        let ready = false;
        for (let i = 0; i < 40; i++) {
            try {
                const res = await axios.get(`http://localhost:${PORT_SEC_TEST}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 5000 });
                if (res.status === 200) { ready = true; break; }
            } catch (e) {}
            await delay(500);
        }
        if (!ready) throw new Error("Test server failed to start.");

        // Test 1: Redis outage fail-closed behavior (HTTP 503) for /bet, /initialize-payment, /withdraw and recovery
        console.log("Running Test 1: Redis outage fail-closed behavior (HTTP 503) for /bet, /initialize-payment, /withdraw and recovery...");
        await axios.post(`http://localhost:${PORT_SEC_TEST}/test/redis-outage`, { action: 'disconnect' });
        await delay(500);

        const endpoints = [
            { url: `/bet`, data: { color: "green", amount: 100 } },
            { url: `/initialize-payment`, data: { amount: 1000, email: "test1@colorpool.com" } },
            { url: `/withdraw`, data: { amount: 5000, bankDetails: { accountNumber: "1234567890", bankCode: "044" } } }
        ];

        for (const ep of endpoints) {
            let got503 = false;
            try {
                await axios.post(`http://localhost:${PORT_SEC_TEST}${ep.url}`, ep.data, {
                    headers: { Authorization: `Bearer ${TEST_TOKEN_1}`, 'Content-Type': 'application/json' },
                    timeout: 5000
                });
            } catch (err) {
                if (err.response && err.response.status === 503) {
                    got503 = true;
                    console.log(`✅ Endpoint ${ep.url} correctly returned HTTP 503 during Redis outage.`);
                }
            }
            if (!got503) {
                throw new Error(`Expected HTTP 503 Service Unavailable for ${ep.url} during Redis outage.`);
            }
        }

        // Reconnect Redis
        await axios.post(`http://localhost:${PORT_SEC_TEST}/test/redis-outage`, { action: 'connect' });
        await delay(1500);

        // Verify endpoints resume normal operation (non-503 response)
        for (const ep of endpoints) {
            try {
                await axios.post(`http://localhost:${PORT_SEC_TEST}${ep.url}`, ep.data, {
                    headers: { Authorization: `Bearer ${TEST_TOKEN_1}`, 'Content-Type': 'application/json' },
                    timeout: 5000
                });
            } catch (postErr) {
                if (postErr.response && postErr.response.status === 503) {
                    throw new Error(`Endpoint ${ep.url} still returned HTTP 503 after Redis reconnection.`);
                }
                console.log(`✅ Endpoint ${ep.url} resumed normal operation after Redis reconnection (status: ${postErr.response?.status || 200}).`);
            }
        }
        console.log("✅ Test 1 Passed.");

        console.log("🎉 ALL COMPLETE RATE-LIMITER OUTAGE VERIFICATION TESTS PASSED SUCCESSFULLY!");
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
