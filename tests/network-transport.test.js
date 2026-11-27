/**
 * COLORPOOL STAGE 2C-5M-11B: NETWORK TRANSPORT & RESOLUTION DIAGNOSTIC TEST SCRIPT
 */

const dns = require('dns').promises;
const http = require('http');
const axios = require('axios');
const assert = require('assert');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '../.env') });

const packageJsonPath = path.join(__dirname, '../package.json');
const packageJson = JSON.parse(require('fs').readFileSync(packageJsonPath, 'utf8'));
const ENTRYPOINT = packageJson.main || 'index.js';

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/colorpool_test?replicaSet=rs0";
const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";

const PORT_TEST = 3011;

async function runNetworkDiagnostics() {
    console.log("Starting Stage 2C-5M-11B Network Transport & Resolution Diagnostics...");

    // 1. DNS Resolution Inspection for 'localhost'
    const dnsResult = await dns.lookup('localhost', { all: true });
    console.log("DNS Lookup for 'localhost':", JSON.stringify(dnsResult));

    // 2. Spawn backend instance on port 3011
    console.log(`Spawning test instance on port ${PORT_TEST}...`);
    const serverProcess = spawn(process.execPath, [ENTRYPOINT], {
        env: { ...process.env, PORT: PORT_TEST, MONGO_URI, REDIS_URL, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true' },
        cwd: path.join(__dirname, '../')
    });

    let ready = false;
    for (let i = 0; i < 40; i++) {
        try {
            const res = await axios.get(`http://127.0.0.1:${PORT_TEST}/health`, { timeout: 2000 });
            if (res.status === 200) { ready = true; break; }
        } catch (e) {}
        await new Promise(r => setTimeout(r, 500));
    }
    if (!ready) {
        serverProcess.kill('SIGKILL');
        throw new Error("Backend server failed to start on port 3011");
    }

    try {
        // 3. Connectivity Tests
        // A. 127.0.0.1 (IPv4)
        const ipv4Res = await axios.get(`http://127.0.0.1:${PORT_TEST}/health`, { timeout: 3000 });
        assert.strictEqual(ipv4Res.status, 200);
        console.log("✅ IPv4 (127.0.0.1) Connectivity: PASSED (Status 200)");

        // B. [::1] (IPv6)
        let ipv6Passed = false;
        try {
            const ipv6Res = await axios.get(`http://[::1]:${PORT_TEST}/health`, { timeout: 3000 });
            if (ipv6Res.status === 200) ipv6Passed = true;
            console.log("✅ IPv6 ([::1]) Connectivity: PASSED (Status 200)");
        } catch (err) {
            console.log("⚠️ IPv6 ([::1]) Connectivity: FAILED (" + (err.code || err.message) + ")");
        }

        // C. localhost
        const localhostRes = await axios.get(`http://localhost:${PORT_TEST}/health`, { timeout: 3000 });
        assert.strictEqual(localhostRes.status, 200);
        console.log("✅ Hostname (localhost) Connectivity: PASSED (Status 200)");

        console.log("🎉 ALL NETWORK TRANSPORT DIAGNOSTICS COMPLETED SUCCESSFULLY!");
    } finally {
        serverProcess.kill('SIGKILL');
        await mongoose.disconnect();
    }
}

runNetworkDiagnostics().catch(err => {
    console.error("❌ Network Diagnostics Failed:", err);
    process.exit(1);
});
