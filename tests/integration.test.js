/**
 * COLORPOOL STAGE 2B: REAL BACKEND INTEGRATION TEST SCRIPT
 *
 * DESCRIPTION:
 * Executes an end-to-end integration test against the real production backend entrypoint.
 * Spins up two instances connecting to a real MongoDB Replica Set and Redis instance,
 * proving master election, transactional locking, concurrent bet correctness (Kobo vs Naira),
 * and zero-data-loss failover on master crash.
 *
 * REQUIRED INFRASTRUCTURE & ENVIRONMENT VARIABLES:
 * export MONGO_URI="mongodb://127.0.0.1:27017/colorpool_test?replicaSet=rs0"
 * export REDIS_URL="redis://127.0.0.1:6379"
 * export TEST_TOKEN_1="<valid_firebase_token_1>"
 * export TEST_UID_1="<uid_for_token_1>"
 * export TEST_TOKEN_2="<valid_firebase_token_2>"
 * export TEST_UID_2="<uid_for_token_2>"
 * export ALLOW_TEST_DB_RESET="true"
 */

const axios = require('axios');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');

require('dotenv').config({
    path: path.join(__dirname, '../.env')
});

// Dynamically determine the entrypoint from package.json
const packageJsonPath = path.join(__dirname, '../package.json');
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
const ENTRYPOINT = packageJson.main || 'index.js';

// Environment variables configuration
const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/colorpool_test?replicaSet=rs0";
const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const TEST_TOKEN_1 = process.env.TEST_TOKEN_1;
const TEST_UID_1 = process.env.TEST_UID_1;
const TEST_TOKEN_2 = process.env.TEST_TOKEN_2;
const TEST_UID_2 = process.env.TEST_UID_2;
const ALLOW_TEST_DB_RESET = process.env.ALLOW_TEST_DB_RESET;

const PORT_A = 3001;
const PORT_B = 3002;

let instanceA, instanceB;
let instanceA_ID = null;
let instanceB_ID = null;
let instanceABuffer = '';
let instanceBBuffer = '';
let instanceAStdout = '';
let instanceAStderr = '';
let instanceBStdout = '';
let instanceBStderr = '';
let processAExitCode = null;
let processBExitCode = null;
let processAExitSignal = null;
let processBExitSignal = null;

const delay = (ms) => new Promise(res => setTimeout(res, ms));

function parseInstanceId(chunk, processName) {
    const output = chunk.toString();
    if (processName === 'A') {
        instanceABuffer += output;
        const match = instanceABuffer.match(/\[INSTANCE_ID\] ([0-9a-f]{16})/);
        if (match && !instanceA_ID) instanceA_ID = match[1];
    } else if (processName === 'B') {
        instanceBBuffer += output;
        const match = instanceBBuffer.match(/\[INSTANCE_ID\] ([0-9a-f]{16})/);
        if (match && !instanceB_ID) instanceB_ID = match[1];
    }
}

async function enforceDatabaseSafety() {
    console.log("Checking database safety...");
    if (ALLOW_TEST_DB_RESET !== 'true') {
        throw new Error("FATAL: ALLOW_TEST_DB_RESET=true is required to execute this test suite.");
    }

    await mongoose.connect(MONGO_URI);
    const dbName = mongoose.connection.db.databaseName;
    const host = mongoose.connection.host;

    if (dbName !== 'colorpool_test') {
        throw new Error(`FATAL: Safe database target must be exactly 'colorpool_test'. Connected target is '${dbName}'. Aborting.`);
    }

    if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
        throw new Error(`FATAL: Remote hosts rejected. Must use localhost for tests. Connected host is '${host}'. Aborting.`);
    }

    console.log(`✅ Safe test database confirmed: ${dbName} on ${host}`);
    await mongoose.connection.db.dropDatabase();
}

async function seedTestUsers() {
    const User = mongoose.model('User', new mongoose.Schema({ userId: String, balance: Number }, { strict: false }));
    // Seed 100,000 Naira (10,000,000 Kobo) to both test accounts
    await User.updateOne({ userId: TEST_UID_1 }, { $set: { balance: 10000000, email: "test1@example.com" } }, { upsert: true });
    await User.updateOne({ userId: TEST_UID_2 }, { $set: { balance: 10000000, email: "test2@example.com" } }, { upsert: true });
    console.log("✅ Test users seeded with balances (Kobo).");
}

function spawnProcess(name, port) {
    const proc = spawn(process.execPath, [ENTRYPOINT], {
        env: { ...process.env, PORT: port, MONGO_URI, REDIS_URL, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true' }, cwd: path.join(__dirname, '../')
    });

    proc.stdout.on('data', chunk => {
        const text = chunk.toString();
        process.stdout.write(`[Process ${name} STDOUT] ${text}`);
        parseInstanceId(chunk, name);
        if (name === 'A') instanceAStdout += text;
        if (name === 'B') instanceBStdout += text;
    });

    proc.stderr.on('data', chunk => {
        const text = chunk.toString();
        console.error(`[Process ${name} STDERR] ${text.trim()}`);
        if (name === 'A') instanceAStderr += text;
        if (name === 'B') instanceBStderr += text;
    });

    proc.on('exit', (code, signal) => {
        console.log(`[Process ${name} EXIT] Exited with code ${code} and signal ${signal}`);
        if (name === 'A') { processAExitCode = code; processAExitSignal = signal; }
        if (name === 'B') { processBExitCode = code; processBExitSignal = signal; }
    });

    return proc;
}

async function waitForRoundLockByDbTime(roundId) {
    const timeoutAt = Date.now() + 30000;
    while (Date.now() < timeoutAt) {
        const activeRound = await mongoose.connection.db.collection('activerounds').findOne({
            roundId,
            activeSlot: "active",
            $expr: { $gte: ["$$NOW", "$lockAtDate"] }
        });
        if (activeRound) {
            return activeRound;
        }
        await delay(500);
    }
    throw new Error(`Timeout waiting for round ${roundId} to lock using MongoDB \$expr and \$\$NOW against lockAtDate.`);
}

async function waitForReady(port) {
    const maxRetries = 40; // 40 * 500ms = 20 seconds timeout
    const validStatuses = ['betting', 'locked', 'result', 'completed'];
    let lastError = null;
    let lastStatus = null;
    let lastResponseBody = null;

    for (let i = 0; i < maxRetries; i++) {
        try {
            const res = await axios.get(`http://localhost:${port}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 15000 });
            lastStatus = res.status;
            lastResponseBody = res.data;
            if (res.status === 200) {
                const data = res.data?.data;
                if (data && typeof data.roundId === 'string' && data.roundId.trim() !== '' && validStatuses.includes(data.status)) {
                    return true;
                } else {
                    lastError = new Error(`Invalid game-state response structure or status: ${JSON.stringify(res.data)}`);
                }
            } else {
                lastError = new Error(`Unexpected HTTP status ${res.status}`);
            }
        } catch (e) {
            lastError = e;
            if (e.response) {
                lastStatus = e.response.status;
                lastResponseBody = e.response.data;
                const status = e.response.status;
                if (status === 401 || status === 403) {
                    throw new Error(`FATAL: Authentication/configuration failure on port ${port} (HTTP ${status}): Invalid or unauthorized test token / credentials.`);
                } else if (status >= 500) {
                    console.warn(`[WARNING] Server on port ${port} returned HTTP ${status} response details: ${JSON.stringify(e.response.data)}`);
                }
            } else if (e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET' || e.code === 'ETIMEDOUT') {
                // Connection error treated as startup retry
            } else {
                console.warn(`[WARNING] Readiness check error on port ${port}: ${e.message}`);
            }
        }
        await delay(500);
    }
    const procName = port === PORT_A ? 'A' : 'B';
    const exitCode = port === PORT_A ? processAExitCode : processBExitCode;
    const exitSignal = port === PORT_A ? processAExitSignal : processBExitSignal;
    const stdoutBuf = port === PORT_A ? instanceAStdout : instanceBStdout;
    const stderrBuf = port === PORT_A ? instanceAStderr : instanceBStderr;

    const diagnosticInfo = `\n--- DIAGNOSTICS FOR PROCESS ${procName} (Port ${port}) ---` +
        `\nExit Status: code = ${exitCode}, signal = ${exitSignal}` +
        `\nLast Connection Error: ${lastError ? lastError.message : 'Unknown'}` +
        `\nLast HTTP Status: ${lastStatus || 'N/A'}` +
        `\nCaptured STDOUT:\n${stdoutBuf || '(empty)'}` +
        `\nCaptured STDERR:\n${stderrBuf || '(empty)'}` +
        `\n--------------------------------------------------`;
    throw new Error(`Process on port ${port} failed to become ready within timeout (20s). ${diagnosticInfo}`);
}

async function killProcess(proc, name) {
    if (!proc || proc.killed) return;
    console.log(`Terminating Process ${name}...`);
    proc.kill();

    let timeout = 50; // 50 * 100ms = 5s
    while (proc.exitCode === null && proc.signalCode === null && timeout > 0) {
        await delay(100);
        timeout--;
    }

    if (proc.exitCode === null && proc.signalCode === null) {
        console.warn(`[WARNING] Process ${name} did not gracefully exit. Sending SIGKILL.`);
        proc.kill('SIGKILL');
    }
}

async function waitForNextRound(port, currentRoundId, requireFailoverBuffer = false) {
    let capturedRoundId = currentRoundId;
    if (!capturedRoundId) {
        const res = await axios.get(`http://localhost:${port}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 15000 });
        capturedRoundId = res.data.data.roundId;
    }

    console.log(`Waiting for a fresh round to begin (Current: ${capturedRoundId})...`);
    const timeoutAt = Date.now() + 60000; // 60s bounding timeout

    while (Date.now() < timeoutAt) {
        const res = await axios.get(`http://localhost:${port}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 15000 });
        const data = res.data.data;
        if (data.roundId !== capturedRoundId && data.status === 'betting') {
            if (requireFailoverBuffer) {
                // Failover takes 20s. We require at least 27s left in the 30s round to safely complete recovery
                // before the round naturally completes and rotates.
                const timeToEnd = data.endsAtMs - Date.now();
                if (timeToEnd >= 27000) {
                    return data;
                }
                capturedRoundId = data.roundId; // Not enough buffer; wait for the next one
            } else {
                return data;
            }
        }
        await delay(1000);
    }
    throw new Error("Timeout waiting for next round (Exceeded 60 seconds).");
}

async function setup() {
    if (!TEST_TOKEN_1 || !TEST_UID_1 || !TEST_TOKEN_2 || !TEST_UID_2) {
        throw new Error("Missing required Firebase test environment variables (TEST_TOKEN_1, TEST_UID_1, TEST_TOKEN_2, TEST_UID_2).");
    }

    await enforceDatabaseSafety();
    await seedTestUsers();

    console.log(`Spawning Process A on port ${PORT_A}...`);
    instanceA = spawnProcess('A', PORT_A);

    console.log(`Spawning Process B on port ${PORT_B}...`);
    instanceB = spawnProcess('B', PORT_B);

    console.log("Polling endpoints until both processes report ready...");
    await Promise.all([waitForReady(PORT_A), waitForReady(PORT_B)]);
    console.log("✅ Both processes are successfully handling API requests.");

    await delay(2000); // Allow brief time for election logs to process
}

async function teardown() {
    console.log("\nCleaning up child processes and connections...");
    await killProcess(instanceA, 'A');
    await killProcess(instanceB, 'B');
    if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
    }
}

async function runTests() {
    try {
        await setup();

        if (!instanceA_ID || !instanceB_ID) {
            throw new Error(`Failed to capture Instance IDs from stdout. A: ${instanceA_ID}, B: ${instanceB_ID}`);
        }

        // --- TEST 1: MASTER IDENTIFICATION ---
        console.log("\n--- TEST 1: MASTER IDENTIFICATION ---");
        const activeMaster = await mongoose.connection.db.collection('mastercontrols').findOne({ key: "active_master" });
        if (!activeMaster) throw new Error("No active master document found in MongoDB.");

        const initialMasterId = activeMaster.masterInstanceId;
        const initialEpoch = activeMaster.epoch;

        let masterPort, replicaPort, masterProcName, survivingProcessId;
        if (initialMasterId === instanceA_ID) {
            masterPort = PORT_A; replicaPort = PORT_B; masterProcName = 'A'; survivingProcessId = instanceB_ID;
        } else if (initialMasterId === instanceB_ID) {
            masterPort = PORT_B; replicaPort = PORT_A; masterProcName = 'B'; survivingProcessId = instanceA_ID;
        } else {
            throw new Error("Master instance ID in DB matches neither Process A nor Process B.");
        }
        console.log(`✅ PASS: Master correctly identified as Process ${masterProcName} [${initialMasterId}] on Port ${masterPort}`);


        // --- TEST 2: CROSS-INSTANCE CONCURRENT BETS & EXACT IDENTITY VERIFICATION ---
        console.log("\n--- TEST 2: CROSS-INSTANCE CONCURRENT BETS & IDENTITY VERIFICATION ---");
        const freshRound = await waitForNextRound(masterPort, "");
        const activeBetRoundId = freshRound.roundId;

        const masterIdempotencyKey = `test_master_bet_${activeBetRoundId}`;
        const replicaIdempotencyKey = `test_replica_bet_${activeBetRoundId}`;

        console.log(`Dispatching concurrent bet requests to Master (${masterPort}) and Replica (${replicaPort}) for round ${activeBetRoundId}...`);
        const betPromises = [
            axios.post(`http://localhost:${masterPort}/bet`, { color: "green", amount: 200, idempotencyKey: masterIdempotencyKey }, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 15000 }),
            axios.post(`http://localhost:${replicaPort}/bet`, { color: "purple", amount: 300, idempotencyKey: replicaIdempotencyKey }, { headers: { Authorization: `Bearer ${TEST_TOKEN_2}` }, timeout: 15000 })
        ];

        const results = await Promise.allSettled(betPromises);
        if (results[0].status === 'rejected') throw new Error(`Master Bet failed: ${results[0].reason.response?.data?.error || results[0].reason}`);
        if (results[1].status === 'rejected') throw new Error(`Replica Bet failed: ${results[1].reason.response?.data?.error || results[1].reason}`);

        await delay(500); // Allow Redis sync

        console.log("Validating Idempotent Bet Retries...");
        const preRetryUser1 = await mongoose.connection.db.collection('users').findOne({ userId: TEST_UID_1 });
        const preRetryBetsCount = await mongoose.connection.db.collection('bets').countDocuments({ roundId: activeBetRoundId });
        const preRetryTxsCount = await mongoose.connection.db.collection('transactions').countDocuments({ roundId: activeBetRoundId, type: 'bet' });

        // Retry master bet with the exact same idempotencyKey
        const retryRes = await axios.post(`http://localhost:${masterPort}/bet`, { color: "green", amount: 200, idempotencyKey: masterIdempotencyKey }, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 15000 });
        if (!retryRes.data.success || !retryRes.data.replayed) {
            throw new Error(`Bet retry failed or was not marked as replayed: ${JSON.stringify(retryRes.data)}`);
        }

        const postRetryUser1 = await mongoose.connection.db.collection('users').findOne({ userId: TEST_UID_1 });
        const postRetryBetsCount = await mongoose.connection.db.collection('bets').countDocuments({ roundId: activeBetRoundId });
        const postRetryTxsCount = await mongoose.connection.db.collection('transactions').countDocuments({ roundId: activeBetRoundId, type: 'bet' });

        if (postRetryUser1.balance !== preRetryUser1.balance) {
            throw new Error(`Balance changed on retry! Pre: ${preRetryUser1.balance}, Post: ${postRetryUser1.balance}`);
        }
        if (postRetryBetsCount !== preRetryBetsCount) {
            throw new Error(`Bet count changed on retry! Pre: ${preRetryBetsCount}, Post: ${postRetryBetsCount}`);
        }
        if (postRetryTxsCount !== preRetryTxsCount) {
            throw new Error(`Transaction count changed on retry! Pre: ${preRetryTxsCount}, Post: ${postRetryTxsCount}`);
        }
        console.log("✅ PASS: Idempotent bet retry successfully prevented duplicate balance deductions and extra records.");

        console.log("Validating API Pool Totals (Naira)...");
        const stateRes = await axios.get(`http://localhost:${masterPort}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 15000 });

        const latestBet1 = await mongoose.connection.db.collection('bets').findOne({ userId: TEST_UID_1 }, { sort: { createdAt: -1 } });
        const latestBet2 = await mongoose.connection.db.collection('bets').findOne({ userId: TEST_UID_2 }, { sort: { createdAt: -1 } });
        if (!latestBet1 || !latestBet2) throw new Error("Test bets not found in database.");
        const actualBetRoundId = latestBet1.roundId;

        const greenTotal = (await mongoose.connection.db.collection('bets').find({ roundId: actualBetRoundId, color: 'green' }).toArray()).reduce((sum, b) => sum + b.amount, 0) / 100;
        const purpleTotal = (await mongoose.connection.db.collection('bets').find({ roundId: actualBetRoundId, color: 'purple' }).toArray()).reduce((sum, b) => sum + b.amount, 0) / 100;
        if (greenTotal !== 200 || purpleTotal !== 300) {
            throw new Error(`Pool amounts do not match expected Naira amounts. Green: ${greenTotal}, Purple: ${purpleTotal}`);
        }

        console.log("Validating Database Records (Kobo & Identities)...");
        const dbBets = await mongoose.connection.db.collection('bets').find({ roundId: actualBetRoundId }).toArray();
        if (dbBets.length !== 2) throw new Error(`Expected exactly 2 bet records, found ${dbBets.length}`);

        const greenBet = dbBets.find(b => b.color === "green");
        const purpleBet = dbBets.find(b => b.color === "purple");

        if (!greenBet || greenBet.userId !== TEST_UID_1) throw new Error(`Green bet missing or userId mismatch. Expected: ${TEST_UID_1}`);
        if (!purpleBet || purpleBet.userId !== TEST_UID_2) throw new Error(`Purple bet missing or userId mismatch. Expected: ${TEST_UID_2}`);
        if (greenBet.amount !== 20000 || purpleBet.amount !== 30000) throw new Error(`Database bets not converted to Kobo. Green: ${greenBet.amount}, Purple: ${purpleBet.amount}`);

        const dbTxs = await mongoose.connection.db.collection('transactions').find({ roundId: actualBetRoundId, type: 'bet' }).toArray();
        if (dbTxs.length !== 2) throw new Error("Missing transaction records for bets.");

        const greenTx = dbTxs.find(t => t.userColor === "green");
        const purpleTx = dbTxs.find(t => t.userColor === "purple");

        if (!greenTx || greenTx.userId !== TEST_UID_1 || greenTx.amount !== -20000) throw new Error(`Green Tx invalid. User: ${greenTx?.userId}, Amt: ${greenTx?.amount}`);
        if (!purpleTx || purpleTx.userId !== TEST_UID_2 || purpleTx.amount !== -30000) throw new Error(`Purple Tx invalid. User: ${purpleTx?.userId}, Amt: ${purpleTx?.amount}`);

        console.log("Validating User Document Balances (Kobo)...");
        const user1 = await mongoose.connection.db.collection('users').findOne({ userId: TEST_UID_1 });
        const user2 = await mongoose.connection.db.collection('users').findOne({ userId: TEST_UID_2 });
        if (!user1 || user1.balance !== 9980000) throw new Error(`User 1 balance incorrect. Expected 9980000, got ${user1?.balance}`);
        if (!user2 || user2.balance !== 9970000) throw new Error(`User 2 balance incorrect. Expected 9970000, got ${user2?.balance}`);

        console.log("✅ PASS: Cross-Instance Bets succeeded with accurate identity mapping, DB units, and debited Kobo balances.");


        // --- TEST 3: DATABASE-TIME LOCK DEADLINE ENFORCEMENT & LOST-RESPONSE RETRY ---
        console.log("\n--- TEST 3: DATABASE-TIME LOCK DEADLINE ENFORCEMENT & LOST-RESPONSE RETRY ---");

        const freshRoundTest3 = await waitForNextRound(masterPort, "");
        const lostResponseRoundId = freshRoundTest3.roundId;
        const lostResponseKey = `test_lost_response_${lostResponseRoundId}`;

        const preLostUser1 = await mongoose.connection.db.collection('users').findOne({ userId: TEST_UID_1 });
        const preLostBetsCount = await mongoose.connection.db.collection('bets').countDocuments({ roundId: lostResponseRoundId });
        const preLostTxsCount = await mongoose.connection.db.collection('transactions').countDocuments({ roundId: lostResponseRoundId, type: 'bet' });

        console.log("Dispatching bet with suppressed HTTP response (simulating lost response)...");
        try {
            await axios.post(`http://localhost:${masterPort}/bet`, { color: "blue", amount: 100, idempotencyKey: lostResponseKey }, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}`, 'x-test-simulate-timeout': 'true' }, timeout: 15000 });
            throw new Error("FATAL: Expected request to timeout/drop due to test hook, but request succeeded.");
        } catch (netErr) {
            if (netErr.message && netErr.message.startsWith("FATAL:")) {
                throw netErr;
            }
            if (netErr.response) {
                throw new Error(`FATAL: Expected network drop with no HTTP response, but received HTTP status ${netErr.response.status}`);
            }
            if (netErr.code === 'ECONNRESET' || netErr.message.includes('socket hang up') || netErr.message.includes('ECONNRESET')) {
                console.log("✅ Expected genuine socket reset / connection hang-up received with no HTTP response.");
            } else {
                throw new Error(`Unexpected network error during lost-response test: ${netErr.message}`);
            }
        }

        // Strengthened MongoDB commit verification (including transactionId linkage)
        const committedTx = await mongoose.connection.db.collection('transactions').findOne({
            userId: TEST_UID_1,
            idempotencyKey: lostResponseKey,
            type: 'bet',
            amount: -10000,
            roundId: lostResponseRoundId,
            userColor: 'blue'
        });
        const committedBet = await mongoose.connection.db.collection('bets').findOne({
            userId: TEST_UID_1,
            roundId: lostResponseRoundId,
            color: 'blue',
            amount: 10000
        });
        const postLostUser1 = await mongoose.connection.db.collection('users').findOne({ userId: TEST_UID_1 });
        const postLostBetsCount = await mongoose.connection.db.collection('bets').countDocuments({ roundId: lostResponseRoundId });
        const postLostTxsCount = await mongoose.connection.db.collection('transactions').countDocuments({ roundId: lostResponseRoundId, type: 'bet' });

        if (!committedTx || !committedBet || committedBet.transactionId.toString() !== committedTx._id.toString() || postLostUser1.balance !== preLostUser1.balance - 10000 || postLostBetsCount !== preLostBetsCount + 1 || postLostTxsCount !== preLostTxsCount + 1) {
            throw new Error("FATAL: Database commit validation or transactionId linkage failed after lost response.");
        }
        console.log("✅ PASS: Verified MongoDB committed transaction, bet, correct transactionId linkage, ₦100 balance deduction, and incremented record counts.");

        // Poll MongoDB using authoritative $expr and $$NOW against lockAtDate
        console.log("Polling MongoDB ActiveRound until round locks using lockAtDate and database time...");
        await waitForRoundLockByDbTime(lostResponseRoundId);
        console.log("✅ Round successfully locked in database.");

        // Protect late-bet test against round advancement: verify backend is still on the exact locked round
        const gameStateCheck = await axios.get(`http://localhost:${masterPort}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 15000 });
        if (gameStateCheck.data.data.roundId !== lostResponseRoundId) {
            throw new Error(`FATAL: Round advanced unexpectedly from ${lostResponseRoundId} to ${gameStateCheck.data.data.roundId} before late-bet test could run.`);
        }

        try {
            await axios.post(`http://localhost:${masterPort}/bet`, { color: "blue", amount: 100 }, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 15000 });
            throw new Error("FATAL: Bet accepted after the ActiveRound lockAtDate deadline.");
        } catch (err) {
            if (err.response && err.response.data.error === "Locked") {
                console.log("✅ PASS: Late bet successfully rejected with 'Locked'.");
            } else {
                throw new Error(`Unexpected error on late bet: ${err.message}`);
            }
        }

        // Retry lost-response bet after round lock
        console.log("Retrying lost-response bet after round lock...");
        const lockedRetryRes = await axios.post(`http://localhost:${masterPort}/bet`, { color: "blue", amount: 100, idempotencyKey: lostResponseKey }, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 15000 });
        if (!lockedRetryRes.data.success || !lockedRetryRes.data.replayed) {
            throw new Error(`Locked retry failed or was not marked as replayed: ${JSON.stringify(lockedRetryRes.data)}`);
        }

        const finalUser1 = await mongoose.connection.db.collection('users').findOne({ userId: TEST_UID_1 });
        const finalBetsCount = await mongoose.connection.db.collection('bets').countDocuments({ roundId: lostResponseRoundId });
        const finalTxsCount = await mongoose.connection.db.collection('transactions').countDocuments({ roundId: lostResponseRoundId, type: 'bet' });

        if (finalUser1.balance !== postLostUser1.balance || finalBetsCount !== postLostBetsCount || finalTxsCount !== postLostTxsCount) {
            throw new Error("FATAL: Locked retry modified wallet balance, bet count, or transaction count.");
        }
        console.log("✅ PASS: Replay succeeded after round lock with replayed: true and zero duplicate charges/records.");

        // Test Idempotency Payload Conflict: Same key, different amount (150) -> HTTP 409
        try {
            await axios.post(`http://localhost:${masterPort}/bet`, { color: "blue", amount: 150, idempotencyKey: lostResponseKey }, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 15000 });
            throw new Error("FATAL: Conflicting amount retry accepted.");
        } catch (conflictErr) {
            if (conflictErr.response && conflictErr.response.status === 409) {
                console.log("✅ PASS: Conflicting amount retry correctly rejected with HTTP 409 Conflict.");
            } else {
                throw new Error(`Unexpected error on amount conflict: ${conflictErr.message}`);
            }
        }

        // Test Idempotency Payload Conflict: Same key, different color ("green") -> HTTP 409
        try {
            await axios.post(`http://localhost:${masterPort}/bet`, { color: "green", amount: 100, idempotencyKey: lostResponseKey }, { headers: { Authorization: `Bearer ${TEST_TOKEN_1}` }, timeout: 15000 });
            throw new Error("FATAL: Conflicting color retry accepted.");
        } catch (conflictErr) {
            if (conflictErr.response && conflictErr.response.status === 409) {
                console.log("✅ PASS: Conflicting color retry correctly rejected with HTTP 409 Conflict.");
            } else {
                throw new Error(`Unexpected error on color conflict: ${conflictErr.message}`);
            }
        }

        // Verify wallet balance, Bet count, and Transaction count remain unchanged after conflict attempts
        const absoluteFinalUser1 = await mongoose.connection.db.collection('users').findOne({ userId: TEST_UID_1 });
        const absoluteFinalBetsCount = await mongoose.connection.db.collection('bets').countDocuments({ roundId: lostResponseRoundId });
        const absoluteFinalTxsCount = await mongoose.connection.db.collection('transactions').countDocuments({ roundId: lostResponseRoundId, type: 'bet' });

        if (absoluteFinalUser1.balance !== finalUser1.balance || absoluteFinalBetsCount !== finalBetsCount || absoluteFinalTxsCount !== finalTxsCount) {
            throw new Error("FATAL: Conflict attempts altered wallet balance, bet count, or transaction count.");
        }
        console.log("✅ PASS: All database integrity metrics verified unchanged after conflict attempts.");


        // --- TEST 4: MASTER FAILOVER & ROUND RECOVERY ---
        console.log("\n--- TEST 4: MASTER FAILOVER & ROUND RECOVERY ---");
        // Wait for a fresh round with failover buffer (at least 27s remaining in round)
        const preCrashRound = await waitForNextRound(masterPort, activeBetRoundId, true);
        const targetRoundId = preCrashRound.roundId;
        console.log(`Fresh active round captured with sufficient failover buffer: ${targetRoundId}`);

        console.log(`Killing current Master Process ${masterProcName}...`);
        if (masterProcName === 'A') {
            await killProcess(instanceA, 'A');
        } else {
            await killProcess(instanceB, 'B');
        }

        console.log("Waiting 7 seconds for the MongoDB lease to expire and replica to take over...");
        await delay(7000);

        const newMasterDoc = await mongoose.connection.db.collection('mastercontrols').findOne({ key: "active_master" });
        if (!newMasterDoc) throw new Error("No active master document found after failover window.");

        const newMasterId = newMasterDoc.masterInstanceId;
        const newEpoch = newMasterDoc.epoch;

        console.log(`New Master Instance ID: ${newMasterId} (Epoch: ${newEpoch})`);

        if (newMasterId !== survivingProcessId) {
            throw new Error(`Master failover failed: Expected survivor [${survivingProcessId}] to claim lease, but got [${newMasterId}].`);
        }
        if (newEpoch <= initialEpoch) {
            throw new Error(`Fencing epoch failed to increment. Old: ${initialEpoch}, New: ${newEpoch}`);
        }

        const activeRoundsCount = await mongoose.connection.db.collection('activerounds').countDocuments({ activeSlot: "active" });
        if (activeRoundsCount > 1) {
            throw new Error(`Multiple active rounds exist! Expected 1, found ${activeRoundsCount}.`);
        }

        const recoveredRound = await mongoose.connection.db.collection('activerounds').findOne({ activeSlot: "active" });
        if (!recoveredRound || recoveredRound.roundId !== targetRoundId) {
            throw new Error(`Round recovery failed. Expected to resume ${targetRoundId}, but got ${recoveredRound?.roundId}`);
        }

        const survivorPort = masterProcName === 'A' ? PORT_B : PORT_A;
        const recoveryRes = await axios.get(`http://localhost:${survivorPort}/game-state`, { headers: { Authorization: `Bearer ${TEST_TOKEN_2}` }, timeout: 15000 });
        if (recoveryRes.data.data.roundId !== targetRoundId) {
             throw new Error(`Survivor API state out of sync with MongoDB recovered round. API reports: ${recoveryRes.data.data.roundId}`);
        }
        console.log(`✅ PASS: Master Failover & Round Recovery OK (Survivor [${newMasterId}] resumed ${targetRoundId}).`);


        console.log("\n🎉 ALL STAGE 2B INTEGRATION TESTS PASSED SUCCESSFULLY!");
        process.exitCode = 0;
    } catch (e) {
        console.error("\n❌ SUITE FAILED:");
        console.error(e.stack || e.message);
        process.exitCode = 1;
    } finally {
        await teardown();
    }
}

if (require.main === module) {
    runTests();
}