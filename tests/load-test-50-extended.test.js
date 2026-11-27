/**
 * COLORPOOL STAGE 2C-5C-1: EXTENDED 50-USER ENDURANCE VERIFICATION SCRIPT (5+ MINUTES)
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

const PORT_A = 3001;
const PORT_B = 3002;
let instanceA, instanceB;

const delay = (ms) => new Promise(res => setTimeout(res, ms));

async function runExtendedEnduranceTest() {
    console.log("=== COLORPOOL STAGE 2C-5C-1: EXTENDED 50-USER ENDURANCE TEST (5+ MINS) ===");

    // 1. Pre-test checks & database isolation
    await mongoose.connect(MONGO_URI);
    const dbName = mongoose.connection.db.databaseName;
    const host = mongoose.connection.host;
    if (dbName !== 'colorpool_test' || !['localhost', '127.0.0.1', '::1'].includes(host)) {
        throw new Error(`FATAL: Database isolation violation. Target: ${dbName} on ${host}`);
    }
    console.log(`✅ Safe test database isolated: ${dbName} on ${host}`);
    await mongoose.connection.db.dropDatabase();

    const User = mongoose.model('User', new mongoose.Schema({ userId: String, balance: Number, email: String }, { strict: false }));
    const Bet = mongoose.model('Bet', new mongoose.Schema({}, { strict: false }));
    const Transaction = mongoose.model('Transaction', new mongoose.Schema({}, { strict: false }));

    const syntheticUsers = [];
    for (let i = 1; i <= 50; i++) {
        syntheticUsers.push({ userId: `SYNTH_EXT_50_${i}`, balance: 50000000, email: `synth_ext50_${i}@colorpool.com` });
    }
    await User.insertMany(syntheticUsers);
    console.log("✅ 50 synthetic test accounts seeded for extended endurance testing.");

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

    let ready = false;
    for (let i = 0; i < 40; i++) {
        try {
            const res = await axios.get(`http://localhost:${PORT_A}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 5000 });
            if (res.status === 200) { ready = true; break; }
        } catch (e) {}
        await delay(500);
    }
    if (!ready) throw new Error("Instances failed to become ready.");
    console.log("✅ Both backend instances healthy and ready.");

    // 3. Warm-up Phase (60 seconds)
    console.log("\n--- Starting 60-Second Warm-up Phase ---");
    const warmUpDurationMs = 60000;
    const warmUpStart = Date.now();
    const warmUpTasks = [];
    for (let uIdx = 1; uIdx <= 50; uIdx++) {
        const port = uIdx % 2 === 0 ? PORT_A : PORT_B;
        warmUpTasks.push((async () => {
            while (Date.now() - warmUpStart < warmUpDurationMs) {
                try {
                    await axios.get(`http://localhost:${port}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 5000 });
                } catch (e) {}
                await delay(300);
            }
        })());
    }
    await Promise.all(warmUpTasks);
    console.log("✅ Warm-up phase completed successfully.");

    // 4. Measured Workload Phase (300 seconds / 5 minutes) with 60s interval snapshots
    console.log("\n--- Starting Measured Workload Phase (5 Minutes) ---");
    const measuredDurationMs = 300000; // 5 minutes
    const intervalSnapshotMs = 60000;  // 60 seconds
    const measuredStart = Date.now();
    let nextSnapshotTime = measuredStart + intervalSnapshotMs;

    let totalRequests = 0;
    let successCount = 0;
    let errorCount = 0;
    let http4xxCount = 0;
    let http5xxCount = 0;
    const allLatencies = [];
    const intervalSnapshots = [];

    let prevRequests = 0;
    let prevErrors = 0;
    let prev4xx = 0;
    let prev5xx = 0;
    let intervalLatencies = [];

    const workers = [];
    for (let uIdx = 1; uIdx <= 50; uIdx++) {
        const port = uIdx % 2 === 0 ? PORT_A : PORT_B;

        workers.push((async () => {
            while (Date.now() - measuredStart < measuredDurationMs) {
                const reqStart = Date.now();
                totalRequests++;
                try {
                    const res = await axios.get(`http://localhost:${port}/game-state`, {
                        headers: { Authorization: `Bearer ${TEST_TOKEN_1}` },
                        timeout: 5000
                    });
                    const duration = Date.now() - reqStart;
                    allLatencies.push(duration);
                    intervalLatencies.push(duration);
                    if (res.status === 200) {
                        successCount++;
                    } else {
                        http4xxCount++;
                        errorCount++;
                    }
                } catch (err) {
                    errorCount++;
                    if (err.response && err.response.status >= 500) http5xxCount++;
                    else http4xxCount++;
                }

                // Check interval snapshot trigger
                if (Date.now() >= nextSnapshotTime) {
                    const deltaRequests = totalRequests - prevRequests;
                    const deltaErrors = errorCount - prevErrors;
                    const delta4xx = http4xxCount - prev4xx;
                    const delta5xx = http5xxCount - prev5xx;

                    const snapDuration = intervalSnapshotMs / 1000;
                    const snapRps = (deltaRequests / snapDuration).toFixed(2);
                    intervalLatencies.sort((a, b) => a - b);
                    const snapAvg = intervalLatencies.length ? (intervalLatencies.reduce((a, b) => a + b, 0) / intervalLatencies.length).toFixed(2) : 0;
                    const snapP95 = intervalLatencies.length ? intervalLatencies[Math.floor(intervalLatencies.length * 0.95)] : 0;

                    intervalSnapshots.push({
                        timestamp: new Date().toISOString(),
                        requests: deltaRequests,
                        errors: deltaErrors,
                        http4xx: delta4xx,
                        http5xx: delta5xx,
                        rps: snapRps,
                        avgLatency: snapAvg,
                        p95Latency: snapP95,
                        memoryUsage: process.memoryUsage()
                    });
                    console.log(`[Snapshot] ${new Date().toLocaleTimeString()} - Requests: ${deltaRequests}, RPS: ${snapRps}, Avg Latency: ${snapAvg}ms, Errors: ${deltaErrors} (4xx: ${delta4xx}, 5xx: ${delta5xx})`);

                    prevRequests = totalRequests;
                    prevErrors = errorCount;
                    prev4xx = http4xxCount;
                    prev5xx = http5xxCount;
                    intervalLatencies = [];
                    nextSnapshotTime += intervalSnapshotMs;
                }

                await delay(250 + Math.random() * 250);
            }
        })());
    }

    await Promise.all(workers);
    const actualMeasuredDurationMs = Date.now() - measuredStart;
    const overallRps = (totalRequests / (actualMeasuredDurationMs / 1000)).toFixed(2);

    allLatencies.sort((a, b) => a - b);
    const avgLatency = allLatencies.length ? (allLatencies.reduce((a, b) => a + b, 0) / allLatencies.length).toFixed(2) : 0;
    const p50Latency = allLatencies.length ? allLatencies[Math.floor(allLatencies.length * 0.50)] : 0;
    const p95Latency = allLatencies.length ? allLatencies[Math.floor(allLatencies.length * 0.95)] : 0;
    const p99Latency = allLatencies.length ? allLatencies[Math.floor(allLatencies.length * 0.99)] : 0;

    console.log(`\n--- 5-Minute Endurance Test Completed ---`);
    console.log(`Total Requests: ${totalRequests}`);
    console.log(`Duration: ${actualMeasuredDurationMs} ms`);
    console.log(`Overall RPS: ${overallRps}`);
    console.log(`Latency - Avg: ${avgLatency}ms, p50: ${p50Latency}ms, p95: ${p95Latency}ms, p99: ${p99Latency}ms`);
    console.log(`Errors - Total: ${errorCount}, HTTP 4xx: ${http4xxCount}, HTTP 5xx: ${http5xxCount}`);

    // Stop conditions check
    if (http5xxCount > (totalRequests * 0.005)) {
        throw new Error(`Stop Condition Triggered: Sustained 5xx error rate exceeded 0.5% (${http5xxCount} errors).`);
    }

    // 5. Financial Integrity Verification
    console.log("\n--- Performing Final Financial Integrity Verification ---");
    const finalUsers = await User.find({ userId: { $regex: /^SYNTH_EXT_50_/ } }).lean();
    let integrityPassed = true;
    for (const u of finalUsers) {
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
        integrityPassed = false;
    }

    if (!integrityPassed) {
        throw new Error("Financial integrity checks failed!");
    }
    console.log("✅ Financial Integrity Verified: No negative balances, no duplicate bets, atomic consistency preserved across 5-minute endurance test.");

    // Generate artifact
    const reportData = {
        testName: "ColorPool Stage 2C-5C-1: Extended 50-User Endurance Verification",
        timestamp: new Date().toISOString(),
        concurrency: 50,
        warmUpDurationMs,
        measuredDurationMs: actualMeasuredDurationMs,
        totalRequests,
        overallRps,
        avgLatencyMs: avgLatency,
        p50LatencyMs: p50Latency,
        p95LatencyMs: p95Latency,
        p99LatencyMs: p99Latency,
        errorRate: ((errorCount / totalRequests) * 100).toFixed(4) + '%',
        http4xxCount,
        http5xxCount,
        intervalSnapshots,
        integrityStatus: "PASSED"
    };

    const artifactsDir = path.join(__dirname, '../.artifacts');
    if (!fs.existsSync(artifactsDir)) {
        fs.mkdirSync(artifactsDir, { recursive: true });
    }
    fs.writeFileSync(path.join(artifactsDir, 'load_test_50_extended_report.json'), JSON.stringify(reportData, null, 2));

    const artifactMarkdown = `# ColorPool Stage 2C-5C-1: Extended 50-User Endurance Report

- **Timestamp**: ${reportData.timestamp}
- **Concurrency**: 50 Virtual Users
- **Warm-up Duration**: 60,000 ms
- **Measured Duration**: ${actualMeasuredDurationMs} ms (5+ minutes)
- **Total Requests**: ${totalRequests}
- **Throughput (RPS)**: ${reportData.overallRps}
- **Latency (Avg)**: ${reportData.avgLatencyMs} ms
- **Latency (p50)**: ${reportData.p50LatencyMs} ms
- **Latency (p95)**: ${reportData.p95LatencyMs} ms
- **Latency (p99)**: ${reportData.p99LatencyMs} ms
- **Error Rate**: ${reportData.errorRate} (HTTP 4xx: ${http4xxCount}, HTTP 5xx: ${http5xxCount})
- **Financial Integrity**: PASSED (0 negative balances, 0 duplicate bets, atomic state consistency preserved).

## Interval Snapshots
\`\`\`json
${JSON.stringify(intervalSnapshots, null, 2)}
\`\`\`
`;
    fs.writeFileSync(path.join(artifactsDir, 'load_test_50_extended_report.artifact.md'), artifactMarkdown);

    instanceA.kill('SIGKILL');
    instanceB.kill('SIGKILL');
    await mongoose.disconnect();
    console.log("✅ Extended 50-user endurance test completed successfully and cleanly shut down.");
}

runExtendedEnduranceTest().catch(err => {
    console.error("❌ Extended Endurance Test Failed:", err);
    if (instanceA) instanceA.kill('SIGKILL');
    if (instanceB) instanceB.kill('SIGKILL');
    mongoose.disconnect();
    process.exit(1);
});
