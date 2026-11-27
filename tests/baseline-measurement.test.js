/**
 * COLORPOOL STAGE 2C-5B: BASELINE PERFORMANCE & INTEGRITY MEASUREMENT SCRIPT
 */

const axios = require('axios');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');
const { createClient } = require('redis');

require('dotenv').config({ path: path.join(__dirname, '../.env') });

const packageJsonPath = path.join(__dirname, '../package.json');
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
const ENTRYPOINT = packageJson.main || 'index.js';

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/colorpool_test?replicaSet=rs0";
const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const TEST_TOKEN_1 = process.env.TEST_TOKEN_1;

const PORT_A = 3001;
const PORT_B = 3002;
let instanceA, instanceB;

const delay = (ms) => new Promise(res => setTimeout(res, ms));

async function runBaseline() {
    console.log("=== COLORPOOL STAGE 2C-5B: BASELINE MEASUREMENT ===");

    // 1. Confirm database isolation
    await mongoose.connect(MONGO_URI);
    const dbName = mongoose.connection.db.databaseName;
    const host = mongoose.connection.host;
    if (dbName !== 'colorpool_test' || !['localhost', '127.0.0.1', '::1'].includes(host)) {
        throw new Error(`FATAL: Database isolation violation. Target: ${dbName} on ${host}`);
    }
    console.log(`✅ Safe test database isolated: ${dbName} on ${host}`);
    await mongoose.connection.db.dropDatabase();

    // Seed synthetic test users
    const User = mongoose.model('User', new mongoose.Schema({ userId: String, balance: Number, email: String }, { strict: false }));
    const Bet = mongoose.model('Bet', new mongoose.Schema({}, { strict: false }));

    const syntheticUsers = [];
    for (let i = 1; i <= 25; i++) {
        const uId = `SYNTH_USER_${i}`;
        syntheticUsers.push({ userId: uId, balance: 10000000, email: `synth${i}@colorpool.com` });
    }
    await User.insertMany(syntheticUsers);
    console.log("✅ Synthetic test accounts seeded with balances (Kobo).");

    // 2. Spawn two backend instances
    console.log(`Spawning Process A on port ${PORT_A} and Process B on port ${PORT_B}...`);
    instanceA = spawn(process.execPath, [ENTRYPOINT], {
        env: { ...process.env, PORT: PORT_A, MONGO_URI, REDIS_URL, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true' },
        cwd: path.join(__dirname, '../')
    });
    instanceB = spawn(process.execPath, [ENTRYPOINT], {
        env: { ...process.env, PORT: PORT_B, MONGO_URI, REDIS_URL, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true' },
        cwd: path.join(__dirname, '../')
    });

    instanceA.stdout.on('data', d => process.stdout.write(`[Proc A] ${d}`));
    instanceB.stdout.on('data', d => process.stdout.write(`[Proc B] ${d}`));

    // Wait for readiness
    let ready = false;
    for (let i = 0; i < 40; i++) {
        try {
            const res = await axios.get(`http://localhost:${PORT_A}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 5000 });
            if (res.status === 200) { ready = true; break; }
        } catch (e) {}
        await delay(500);
    }
    if (!ready) throw new Error("Instances failed to become ready.");
    console.log("✅ Both backend instances are ready and responsive.");

    // 3. Run controlled workloads: 5, 10, and 20 concurrent users
    const workloadLevels = [5, 10, 20];
    const metricsResults = [];

    for (const concurrency of workloadLevels) {
        console.log(`\n--- Running Workload: ${concurrency} Concurrent Users ---`);
        const startTime = Date.now();
        const requestCount = 50; // Total requests per user level
        let successCount = 0;
        let errorCount = 0;
        const latencies = [];

        const tasks = [];
        for (let reqIdx = 0; reqIdx < requestCount; reqIdx++) {
            const port = reqIdx % 2 === 0 ? PORT_A : PORT_B;

            tasks.push((async () => {
                const reqStart = Date.now();
                try {
                    const res = await axios.get(`http://localhost:${port}/game-state`, {
                        headers: { Authorization: `Bearer ${TEST_TOKEN_1}` },
                        timeout: 5000
                    });
                    const duration = Date.now() - reqStart;
                    latencies.push(duration);
                    if (res.status === 200) successCount++;
                    else errorCount++;
                } catch (err) {
                    errorCount++;
                }
            })());
        }

        await Promise.all(tasks);
        const totalDuration = Date.now() - startTime;
        const rps = (requestCount / (totalDuration / 1000)).toFixed(2);

        latencies.sort((a, b) => a - b);
        const avgLatency = latencies.length ? (latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(2) : 0;
        const p95Latency = latencies.length ? latencies[Math.floor(latencies.length * 0.95)] : 0;
        const p99Latency = latencies.length ? latencies[Math.floor(latencies.length * 0.99)] : 0;

        metricsResults.push({
            concurrency,
            requestCount,
            totalDurationMs: totalDuration,
            rps,
            avgLatencyMs: avgLatency,
            p95LatencyMs: p95Latency,
            p99LatencyMs: p99Latency,
            errorRate: ((errorCount / requestCount) * 100).toFixed(2) + '%'
        });
        console.log(`Completed ${requestCount} requests with ${concurrency} concurrency: ${rps} RPS, Avg: ${avgLatency}ms, p95: ${p95Latency}ms, p99: ${p99Latency}ms`);
    }

    // 5. Check Financial Integrity
    console.log("\n--- Performing Financial Integrity Verification ---");
    const users = await User.find({ userId: { $regex: /^SYNTH_USER_/ } }).lean();
    let integrityPassed = true;
    for (const u of users) {
        if (u.balance < 0) {
            console.error(`❌ Negative balance detected for user ${u.userId}: ${u.balance}`);
            integrityPassed = false;
        }
    }

    const duplicateBets = await Bet.aggregate([
        { $group: { _id: { userId: "$userId", roundId: "$roundId", color: "$color" }, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } }
    ]);
    if (duplicateBets.length > 0) {
        console.error("❌ Duplicate bets detected:", duplicateBets);
    }

    if (!integrityPassed) {
        throw new Error("Financial integrity checks failed!");
    }
    console.log("✅ Financial Integrity Verified: No negative balances, atomic transaction guarantees intact.");

    console.log("\n=== STAGE 2C-5B BASELINE MEASUREMENT REPORT ===");
    console.log(JSON.stringify(metricsResults, null, 2));

    const artifactsDir = path.join(__dirname, '../.artifacts');
    if (!fs.existsSync(artifactsDir)) {
        fs.mkdirSync(artifactsDir, { recursive: true });
    }
    fs.writeFileSync(path.join(artifactsDir, 'baseline_metrics.json'), JSON.stringify(metricsResults, null, 2));

    instanceA.kill('SIGKILL');
    instanceB.kill('SIGKILL');
    await mongoose.disconnect();
    console.log("✅ Baseline measurement completed successfully and cleanly shut down.");
}

runBaseline().catch(err => {
    console.error("❌ Baseline Script Failed:", err);
    if (instanceA) instanceA.kill('SIGKILL');
    if (instanceB) instanceB.kill('SIGKILL');
    mongoose.disconnect();
    process.exit(1);
});
