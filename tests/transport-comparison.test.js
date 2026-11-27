/**
 * COLORPOOL STAGE 2C-5M-11C: CONTROLLED IPv4 vs LOCALHOST TRANSPORT COMPARISON TEST SCRIPT
 */

const axios = require('axios');
const http = require('http');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const path = require('path');
const { createMetricsCollector } = require('./helpers/metrics-collector');

require('dotenv').config({ path: path.join(__dirname, '../.env') });

const packageJsonPath = path.join(__dirname, '../package.json');
const packageJson = JSON.parse(require('fs').readFileSync(packageJsonPath, 'utf8'));
const ENTRYPOINT = packageJson.main || 'index.js';

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/colorpool_test?replicaSet=rs0";
const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const TEST_TOKEN_1 = process.env.TEST_TOKEN_1;

const PORT_A = 3001;
const PORT_B = 3002;
let instanceA, instanceB;

const delay = (ms) => new Promise(res => setTimeout(res, ms));

async function runControlledTest(targetHost, vuCount = 50, durationMs = 30000) {
    console.log(`\n--- Executing Test Run for Target Host: ${targetHost} (${vuCount} VUs, ${durationMs / 1000}s) ---`);
    const collector = createMetricsCollector();
    const latencies = [];

    const client = axios.create({
        httpAgent: new http.Agent({ keepAlive: true, maxSockets: 1000 }),
        timeout: 5000
    });

    const startTime = Date.now();
    const workers = [];

    for (let uIdx = 1; uIdx <= vuCount; uIdx++) {
        const port = uIdx % 2 === 0 ? PORT_A : PORT_B;
        const synthToken = `SYNTH_TOKEN_SYNTH_50_${uIdx}`;

        workers.push((async () => {
            while (Date.now() - startTime < durationMs) {
                const reqStart = Date.now();
                try {
                    const res = await client.get(`http://${targetHost}:${port}/game-state`, {
                        headers: { Authorization: `Bearer ${synthToken}` }
                    });
                    const duration = Date.now() - reqStart;
                    collector.recordResponse(res.status, false);
                    if (res.status === 200) {
                        latencies.push(duration);
                    }
                } catch (err) {
                    if (err.response) {
                        collector.recordResponse(err.response.status, false);
                    } else {
                        collector.recordTransportError(err);
                    }
                }
                await delay(100);
            }
        })());
    }

    await Promise.all(workers);
    const actualDurationMs = Date.now() - startTime;
    const finalMetrics = collector.finalize();

    latencies.sort((a, b) => a - b);
    const avgLatency = latencies.length ? (latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(2) : 0;
    const p95Latency = latencies.length ? latencies[Math.floor(latencies.length * 0.95)] : 0;
    const p99Latency = latencies.length ? latencies[Math.floor(latencies.length * 0.99)] : 0;
    const successfulRps = (finalMetrics.cumulative.status200 / (actualDurationMs / 1000)).toFixed(2);

    return {
        targetHost,
        actualDurationMs,
        successfulRps,
        avgLatency,
        p95Latency,
        p99Latency,
        metrics: finalMetrics.cumulative
    };
}

async function runComparison() {
    console.log("=== COLORPOOL STAGE 2C-5M-11C: LOCALHOST vs 127.0.0.1 COMPARISON ===");

    await mongoose.connect(MONGO_URI);
    if (mongoose.connection.db.databaseName !== 'colorpool_test') {
        throw new Error("Safe database target must be 'colorpool_test'.");
    }
    await mongoose.connection.db.dropDatabase();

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
    for (let i = 0; i < 80; i++) {
        try {
            const res = await axios.get(`http://127.0.0.1:${PORT_A}/ready`, { timeout: 3000 });
            if (res.status === 200 && res.data.serverReady && res.data.gameReady && res.data.financialReady) {
                ready = true;
                break;
            }
        } catch (e) {}
        await delay(500);
    }
    if (!ready) throw new Error("Instances failed to become ready.");
    console.log("✅ Both backend instances healthy and ready.");

    const User = mongoose.model('User', new mongoose.Schema({ userId: String, balance: Number, email: String }, { strict: false }));
    const syntheticUsers = [];
    for (let i = 1; i <= 150; i++) {
        syntheticUsers.push({ userId: `SYNTH_50_${i}`, balance: 50000000, email: `synth50_${i}@colorpool.com` });
    }
    await User.insertMany(syntheticUsers);

    try {
        // Test A: Target Host 'localhost'
        const testA = await runControlledTest('localhost', 150, 20000);

        // Test B: Target Host '127.0.0.1'
        const testB = await runControlledTest('127.0.0.1', 150, 20000);

        console.log("\n========================================================");
        console.log("      COMPARATIVE TRANSPORT METRICS SUMMARY             ");
        console.log("========================================================");
        console.log("Metric                     | Test A (localhost) | Test B (127.0.0.1)");
        console.log("---------------------------+--------------------+--------------------");
        console.log(`Total Attempted Requests   | ${testA.metrics.totalRequests.toString().padEnd(18)} | ${testB.metrics.totalRequests.toString().padEnd(18)}`);
        console.log(`Successful 2xx Responses   | ${testA.metrics.status200.toString().padEnd(18)} | ${testB.metrics.status200.toString().padEnd(18)}`);
        console.log(`HTTP 4xx Errors            | ${testA.metrics.status4xx.toString().padEnd(18)} | ${testB.metrics.status4xx.toString().padEnd(18)}`);
        console.log(`HTTP 5xx Errors            | ${testA.metrics.status5xx.toString().padEnd(18)} | ${testB.metrics.status5xx.toString().padEnd(18)}`);
        console.log(`ETIMEDOUT / Timeouts       | ${testA.metrics.timeouts.toString().padEnd(18)} | ${testB.metrics.timeouts.toString().padEnd(18)}`);
        console.log(`ECONNREFUSED / ConnErrs    | ${testA.metrics.connectionRefused.toString().padEnd(18)} | ${testB.metrics.connectionRefused.toString().padEnd(18)}`);
        console.log(`Successful RPS             | ${testA.successfulRps.toString().padEnd(18)} | ${testB.successfulRps.toString().padEnd(18)}`);
        console.log(`Average Latency            | ${(testA.avgLatency + ' ms').padEnd(18)} | ${(testB.avgLatency + ' ms').padEnd(18)}`);
        console.log(`p95 Latency                | ${(testA.p95Latency + ' ms').padEnd(18)} | ${(testB.p95Latency + ' ms').padEnd(18)}`);
        console.log("========================================================");

        console.log("🎉 CONTROLLED TRANSPORT COMPARISON COMPLETED SUCCESSFULLY!");
    } finally {
        instanceA.kill('SIGKILL');
        instanceB.kill('SIGKILL');
        await mongoose.disconnect();
    }
}

runComparison().catch(err => {
    console.error("❌ Comparison Failed:", err);
    if (instanceA) instanceA.kill('SIGKILL');
    if (instanceB) instanceB.kill('SIGKILL');
    mongoose.disconnect();
    process.exit(1);
});
