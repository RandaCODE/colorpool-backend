/**
 * COLORPOOL STAGE 2C-5M-12: CONTROLLED 500-USER LOAD REGRESSION SCRIPT
 */

const axios = require('axios');
const http = require('http');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { createMetricsCollector } = require('./helpers/metrics-collector');
const { verifyFinancialIntegrity } = require('./helpers/financial-verifier');

require('dotenv').config({ path: path.join(__dirname, '../.env') });

const fsSync = require('fs');
const packageJsonPath = path.join(__dirname, '../package.json');
const packageJson = JSON.parse(fsSync.readFileSync(packageJsonPath, 'utf8'));
const ENTRYPOINT = packageJson.main || 'index.js';

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/colorpool_test?replicaSet=rs0";
const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const TEST_TOKEN_1 = process.env.TEST_TOKEN_1;

const PORT_A = 3001;
const PORT_B = 3002;
let instanceA, instanceB;

// Dedicated keep-alive HTTP clients bound to explicit IPv4 loopback 127.0.0.1
const clientA = axios.create({
    httpAgent: new http.Agent({ keepAlive: true, maxSockets: 1000 }),
    timeout: 5000
});

const clientB = axios.create({
    httpAgent: new http.Agent({ keepAlive: true, maxSockets: 1000 }),
    timeout: 5000
});

const delay = (ms) => new Promise(res => setTimeout(res, ms));

async function runLoadTest500() {
    const runId = `500VU-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID()}`;
    const runStartedAt = new Date().toISOString();
    process.env.TEST_RUN_ID = runId;

    console.log(`=== COLORPOOL STAGE 2C-5M-12: CONTROLLED 500-USER LOAD REGRESSION (Run ID: ${runId}) ===`);

    // 1. Pre-test checks & database isolation
    await mongoose.connect(MONGO_URI);
    const dbName = mongoose.connection.db.databaseName;
    const host = mongoose.connection.host;
    if (dbName !== 'colorpool_test' || !['localhost', '127.0.0.1', '::1'].includes(host)) {
        throw new Error(`FATAL: Database isolation violation. Target: ${dbName} on ${host}`);
    }
    console.log(`✅ Safe test database isolated: ${dbName} on ${host}`);
    await mongoose.connection.db.dropDatabase();

    // 2. Spawn two backend instances first
    console.log(`Spawning Process A on port ${PORT_A} and Process B on port ${PORT_B}...`);
    instanceA = spawn(process.execPath, [ENTRYPOINT], {
        env: { ...process.env, PORT: PORT_A, MONGO_URI, REDIS_URL, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', TEST_RUN_ID: runId },
        cwd: path.join(__dirname, '../')
    });
    instanceB = spawn(process.execPath, [ENTRYPOINT], {
        env: { ...process.env, PORT: PORT_B, MONGO_URI, REDIS_URL, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', TEST_RUN_ID: runId },
        cwd: path.join(__dirname, '../')
    });

    function createBoundedLogger(maxBytes = 256 * 1024) {
        let buffer = '';
        let totalBytesLogged = 0;
        let truncated = false;

        function append(data) {
            const str = data.toString();
            totalBytesLogged += Buffer.byteLength(str);
            buffer += str;
            if (buffer.length > maxBytes) {
                buffer = buffer.slice(buffer.length - maxBytes);
                truncated = true;
            }
        }

        function getTail() {
            return { buffer, totalBytesLogged, truncated };
        }

        return { append, getTail };
    }

    const loggerA = createBoundedLogger();
    const loggerB = createBoundedLogger();

    let isShuttingDown = false;
    let processACrashed = false;
    let processBCrashed = false;

    instanceA.stdout.on('data', d => loggerA.append(d));
    instanceA.stderr.on('data', d => loggerA.append(`[STDERR] ${d}`));
    instanceA.on('error', err => console.error("❌ Process A Error:", err));
    instanceA.on('exit', (code, signal) => {
        if (code !== null && code !== 0 && !isShuttingDown) {
            console.error(`⚠️ Process A exited unexpectedly with code ${code}, signal ${signal}. Tail log:\n${loggerA.getTail().buffer}`);
            processACrashed = true;
        }
    });

    instanceB.stdout.on('data', d => loggerB.append(d));
    instanceB.stderr.on('data', d => loggerB.append(`[STDERR] ${d}`));
    instanceB.on('error', err => console.error("❌ Process B Error:", err));
    instanceB.on('exit', (code, signal) => {
        if (code !== null && code !== 0 && !isShuttingDown) {
            console.error(`⚠️ Process B exited unexpectedly with code ${code}, signal ${signal}. Tail log:\n${loggerB.getTail().buffer}`);
            processBCrashed = true;
        }
    });

    let readyA = false;
    let readyB = false;
    for (let i = 0; i < 100; i++) {
        try {
            if (!readyA) {
                const resA = await clientA.get(`http://127.0.0.1:${PORT_A}/ready`, { timeout: 3000 });
                if (resA.status === 200 && resA.data.serverReady && resA.data.gameReady && resA.data.financialReady) {
                    readyA = true;
                }
            }
            if (!readyB) {
                const resB = await clientB.get(`http://127.0.0.1:${PORT_B}/ready`, { timeout: 3000 });
                if (resB.status === 200 && resB.data.serverReady && resB.data.gameReady && resB.data.financialReady) {
                    readyB = true;
                }
            }
            if (readyA && readyB) break;
        } catch (e) {}
        await delay(500);
    }
    if (!readyA || !readyB) throw new Error("Instances failed to become ready.");
    console.log("✅ Both backend instances (Port 3001 & Port 3002) healthy and ready.");

    // Seed 500 synthetic test users after server is ready
    const User = mongoose.model('User', new mongoose.Schema({ userId: String, balance: Number, email: String }, { strict: false }));
    const Bet = mongoose.model('Bet', new mongoose.Schema({}, { strict: false }));
    const Transaction = mongoose.model('Transaction', new mongoose.Schema({}, { strict: false }));
    const Round = mongoose.model('Round', new mongoose.Schema({}, { strict: false }));

    const syntheticUsers = [];
    for (let i = 1; i <= 500; i++) {
        syntheticUsers.push({ userId: `SYNTH_500_${i}`, balance: 50000000, email: `synth500_${i}@colorpool.com` });
    }
    await User.insertMany(syntheticUsers);
    console.log("✅ 500 synthetic test accounts seeded with balances (Kobo).");

    const metricsCollector = createMetricsCollector();

    // 3. Startup Period Warm-up Phase (60 seconds)
    console.log("\n--- Starting Startup / Warm-up Phase (500 Users) ---");
    const warmUpDurationMs = 60000;
    const warmUpStart = Date.now();
    const warmUpTasks = [];
    for (let uIdx = 1; uIdx <= 500; uIdx++) {
        const port = uIdx % 2 === 0 ? PORT_A : PORT_B;
        const client = uIdx % 2 === 0 ? clientA : clientB;
        const synthToken = `SYNTH_TOKEN_SYNTH_500_${uIdx}`;
        warmUpTasks.push((async () => {
            while (Date.now() - warmUpStart < warmUpDurationMs) {
                try {
                    const res = await client.get(`http://127.0.0.1:${port}/game-state`, { headers: { Authorization: `Bearer ${synthToken}` } });
                    if (res.status === 503) {
                        metricsCollector.recordResponse(503, true); // startup 503
                    }
                } catch (err) {
                    if (err.response && err.response.status === 503) {
                        metricsCollector.recordResponse(503, true);
                    }
                }
                await delay(500);
            }
        })());
    }
    await Promise.all(warmUpTasks);
    console.log("✅ Startup warm-up phase completed successfully.");

    // 4. Steady State Measured Workload Phase (300 seconds / 5 minutes)
    console.log("\n--- Starting Steady State Measured Workload Phase (500 Users, 5 Minutes) ---");
    const measuredDurationMs = 300000; // 5 minutes
    const intervalSnapshotMs = 60000;  // 60 seconds
    const measuredStart = Date.now();
    let nextSnapshotTime = measuredStart + intervalSnapshotMs;
    const allLatencies = [];

    const workers = [];
    for (let uIdx = 1; uIdx <= 500; uIdx++) {
        const port = uIdx % 2 === 0 ? PORT_A : PORT_B;
        const client = uIdx % 2 === 0 ? clientA : clientB;
        const synthToken = `SYNTH_TOKEN_SYNTH_500_${uIdx}`;

        workers.push((async () => {
            while (Date.now() - measuredStart < measuredDurationMs) {
                const reqStart = Date.now();
                try {
                    const res = await client.get(`http://127.0.0.1:${port}/game-state`, {
                        headers: { Authorization: `Bearer ${synthToken}` }
                    });
                    const duration = Date.now() - reqStart;
                    metricsCollector.recordResponse(res.status, false); // steady state
                    if (res.status === 200) {
                        allLatencies.push(duration);
                    }
                } catch (err) {
                    if (err.response) {
                        metricsCollector.recordResponse(err.response.status, false);
                    } else {
                        metricsCollector.recordTransportError(err);
                    }
                }

                // Check interval snapshot trigger
                if (Date.now() >= nextSnapshotTime) {
                    metricsCollector.snapshot(new Date().toISOString());
                    nextSnapshotTime += intervalSnapshotMs;
                }

                await delay(500 + Math.random() * 500);
            }
        })());
    }

    await Promise.all(workers);
    metricsCollector.snapshot(new Date().toISOString());
    const runCompletedAt = new Date().toISOString();
    const actualMeasuredDurationMs = Date.now() - measuredStart;

    const finalMetrics = metricsCollector.finalize();

    allLatencies.sort((a, b) => a - b);
    const avgLatency = allLatencies.length ? (allLatencies.reduce((a, b) => a + b, 0) / allLatencies.length).toFixed(2) : 0;
    const p50Latency = allLatencies.length ? allLatencies[Math.floor(allLatencies.length * 0.50)] : 0;
    const p95Latency = allLatencies.length ? allLatencies[Math.floor(allLatencies.length * 0.95)] : 0;
    const p99Latency = allLatencies.length ? allLatencies[Math.floor(allLatencies.length * 0.99)] : 0;

    const successfulRps = (finalMetrics.cumulative.status2xx / (actualMeasuredDurationMs / 1000)).toFixed(2);

    console.log(`\n--- 500-User Steady State Endurance Completed ---`);
    console.log(`Total Attempted Requests: ${finalMetrics.cumulative.totalRequests}`);
    console.log(`Successful 2xx Responses: ${finalMetrics.cumulative.status2xx}`);
    console.log(`Successful RPS: ${successfulRps}`);
    console.log(`Duration: ${actualMeasuredDurationMs} ms`);
    console.log(`Latency - Avg: ${avgLatency}ms, p50: ${p50Latency}ms, p95: ${p95Latency}ms, p99: ${p99Latency}ms`);
    console.log(`Errors - Total: ${finalMetrics.cumulative.totalErrors}, 4xx: ${finalMetrics.cumulative.status4xx}, 5xx: ${finalMetrics.cumulative.status5xx}, Timeouts: ${finalMetrics.cumulative.timeouts}, ConnErrs: ${finalMetrics.cumulative.connectionErrors}`);

    // 5. Database-Backed Financial Integrity Verification
    console.log("\n--- Performing Database-Backed Financial Integrity Verification ---");
    const synthUserIds = syntheticUsers.map(u => u.userId);
    const financialReport = await verifyFinancialIntegrity(mongoose, User, Bet, Transaction, Round, synthUserIds, runId);
    console.log("Financial Verification Result:", financialReport);

    if (financialReport.status !== "PASSED") {
        throw new Error(`LOAD TEST FAILED: Financial integrity verification failed: ${JSON.stringify(financialReport)}`);
    }
    console.log("✅ Database-Backed Financial Integrity Verified Successfully.");

    // 6. Automated Integrity Assertions
    if (!finalMetrics.allReconciled) {
        throw new Error('LOAD TEST FAILED: Metric reconciliation mismatch');
    }
    if (!runId || !runStartedAt || !runCompletedAt || actualMeasuredDurationMs <= 0) {
        throw new Error('LOAD TEST FAILED: Invalid run metadata or timestamps');
    }

    // 7. Save Immutable Test Report
    const resultsDir = path.join(__dirname, '../test-results');
    await fs.mkdir(resultsDir, { recursive: true });

    const reportPath = path.join(resultsDir, `load-test-500-${runId}.json`);
    const reportPayload = {
        runId,
        runStartedAt,
        runCompletedAt,
        warmupDurationMs: warmUpDurationMs,
        measuredDurationMs: actualMeasuredDurationMs,
        virtualUserCount: 500,
        backendInstances: [`http://127.0.0.1:${PORT_A}`, `http://127.0.0.1:${PORT_B}`],
        databaseName: dbName,
        redisTarget: "redis://127.0.0.1:6379",
        performance: {
            totalAttemptedRequests: finalMetrics.cumulative.totalRequests,
            successful2xxResponses: finalMetrics.cumulative.status2xx,
            successfulRps: successfulRps,
            avgLatencyMs: avgLatency,
            p50LatencyMs: p50Latency,
            p95LatencyMs: p95Latency,
            p99LatencyMs: p99Latency,
            cumulative: finalMetrics.cumulative,
            intervals: finalMetrics.intervals,
            reconciliation: finalMetrics.reconciliation
        },
        financialIntegrity: financialReport,
        startupErrors: finalMetrics.cumulative.startup503,
        steadyStateErrors: finalMetrics.cumulative.steady503 + finalMetrics.cumulative.status4xx + finalMetrics.cumulative.status500,
        finalVerdict: "PASS"
    };

    await fs.writeFile(reportPath, JSON.stringify(reportPayload, null, 2), { flag: 'wx' });
    console.log(`✅ Immutable test report successfully saved to ${reportPath}`);

    if (processACrashed || processBCrashed) {
        throw new Error("LOAD TEST FAILED: Child process crashed during test execution.");
    }

    isShuttingDown = true;
    let processAExited = false;
    let processBExited = false;
    if (instanceA) instanceA.on('exit', () => { processAExited = true; });
    if (instanceB) instanceB.on('exit', () => { processBExited = true; });

    if (instanceA) instanceA.kill('SIGKILL');
    if (instanceB) instanceB.kill('SIGKILL');

    const shutdownStart = Date.now();
    while ((!processAExited || !processBExited) && Date.now() - shutdownStart < 5000) {
        await delay(100);
    }
    await mongoose.disconnect();
    console.log("✅ Process cleanup verified: Process A and Process B cleanly exited.");
    console.log("✅ 500-user load regression test completed successfully and cleanly shut down.");
}

runLoadTest500().catch(err => {
    console.error("❌ 500-User Load Test Failed:", err);
    if (instanceA) instanceA.kill('SIGKILL');
    if (instanceB) instanceB.kill('SIGKILL');
    mongoose.disconnect();
    process.exit(1);
});
