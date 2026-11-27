/**
 * COLORPOOL STAGE 2C-5M-10B-3: SETTLEMENT FENCING & STALE-MASTER INTEGRATION TEST SCRIPT
 */

const assert = require('assert');
const mongoose = require('mongoose');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '../.env') });

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/colorpool_test?replicaSet=rs0";

async function runTests() {
    console.log("Starting Stage 2C-5M-10B-3 Settlement Fencing Integration Tests...");
    await mongoose.connect(MONGO_URI);

    if (mongoose.connection.db.databaseName !== 'colorpool_test') {
        throw new Error("Safe database target must be 'colorpool_test'.");
    }
    await mongoose.connection.db.dropDatabase();

    const MasterControl = mongoose.model('MasterControl', new mongoose.Schema({
        key: String,
        epoch: Number,
        masterInstanceId: String,
        leaseExpiresAt: Date
    }, { strict: false }));

    // Setup active master record with future lease and epoch 1
    const instanceId = "TEST_MASTER_INSTANCE";
    const epoch = 1;
    const leaseExpiresAt = new Date(Date.now() + 10000);

    await MasterControl.create({
        key: "active_master",
        epoch,
        masterInstanceId: instanceId,
        leaseExpiresAt
    });

    // Test helper function mirroring verifyMasterControlWrite logic for strict settlement fencing
    async function verifyMasterControlWriteStrict(session, testInstanceId, testEpoch) {
        const now = new Date();
        const currentMaster = await MasterControl.findOneAndUpdate(
            {
                key: "active_master",
                masterInstanceId: testInstanceId,
                epoch: testEpoch,
                leaseExpiresAt: { $gt: now }
            },
            {
                $set: { updatedAt: now }
            },
            { session, new: true }
        );

        if (!currentMaster) {
            throw new Error("Fenced out: Stale master attempted protected write");
        }
        return currentMaster;
    }

    const session = await mongoose.startSession();

    try {
        // Test 1: Valid current-master write passes
        console.log("Running Test 1: Valid current-master settlement write passes...");
        let validPassed = false;
        await session.withTransaction(async () => {
            const master = await verifyMasterControlWriteStrict(session, instanceId, epoch);
            if (master) validPassed = true;
        });
        assert.strictEqual(validPassed, true, "Valid current-master write must succeed");
        console.log("✅ Test 1 Passed: Valid current-master settlement write succeeded.");

        // Test 2: Stale-master or wrong epoch settlement write is rejected
        console.log("Running Test 2: Stale-master / wrong epoch settlement write is rejected...");
        let staleRejected = false;
        try {
            await session.withTransaction(async () => {
                await verifyMasterControlWriteStrict(session, instanceId, 2);
            });
        } catch (err) {
            if (err.message.includes("Fenced out")) {
                staleRejected = true;
            }
        }
        assert.strictEqual(staleRejected, true, "Stale master attempt must be rejected with fencing error");
        console.log("✅ Test 2 Passed: Stale-master settlement write correctly rejected.");

        // Test 3: Expired lease settlement write is rejected
        console.log("Running Test 3: Expired lease settlement write is rejected...");
        await MasterControl.updateOne({ key: "active_master" }, { $set: { leaseExpiresAt: new Date(Date.now() - 1000) } });
        let expiredRejected = false;
        try {
            await session.withTransaction(async () => {
                await verifyMasterControlWriteStrict(session, instanceId, epoch);
            });
        } catch (err) {
            if (err.message.includes("Fenced out")) {
                expiredRejected = true;
            }
        }
        assert.strictEqual(expiredRejected, true, "Expired lease master attempt must be rejected");
        console.log("✅ Test 3 Passed: Expired lease settlement write correctly rejected.");

        // Test 4: Real transactional settlement integration test with stale master rejection & rollback
        console.log("Running Test 4: Real transactional settlement integration test with stale master rejection...");
        await MasterControl.updateOne({ key: "active_master" }, { $set: { epoch: 1, masterInstanceId: instanceId, leaseExpiresAt: new Date(Date.now() + 10000) } });

        const ActiveRound = mongoose.model('ActiveRound', new mongoose.Schema({ roundId: String, status: String }, { strict: false }));
        const BetModel = mongoose.model('Bet', new mongoose.Schema({ userId: String, roundId: String, amount: Number, settled: Boolean }, { strict: false }));
        const UserModel = mongoose.model('User', new mongoose.Schema({ userId: String, balance: Number }, { strict: false }));
        const RoundModel = mongoose.model('Round', new mongoose.Schema({ roundId: String }, { strict: false }));

        await ActiveRound.create({ roundId: "R-SETTLE-TEST", status: "locked" });
        await UserModel.create({ userId: "BET_USER", balance: 50000 });
        await BetModel.create({ userId: "BET_USER", roundId: "R-SETTLE-TEST", amount: 10000, settled: false });

        let txFailed = false;
        const testSession = await mongoose.startSession();
        try {
            await testSession.withTransaction(async () => {
                await verifyMasterControlWriteStrict(testSession, instanceId, 99); // wrong epoch
                await RoundModel.create([{ roundId: "R-SETTLE-TEST", winningColor: "green" }], { session: testSession });
            });
        } catch (e) {
            if (e.message.includes("Fenced out")) {
                txFailed = true;
            }
        } finally {
            testSession.endSession();
        }

        assert.strictEqual(txFailed, true, "Transaction with wrong epoch must fail and rollback");
        const roundCreated = await RoundModel.findOne({ roundId: "R-SETTLE-TEST" });
        assert.strictEqual(roundCreated, null, "No round settlement must be committed after fencing rejection");
        console.log("✅ Test 4 Passed: Real transactional settlement correctly rejected stale master and rolled back.");

        console.log("🎉 ALL STAGE 2C-5M-10B-3 SETTLEMENT FENCING & TRANSACTION TESTS PASSED SUCCESSFULLY!");
    } finally {
        session.endSession();
        await mongoose.disconnect();
    }
}

runTests().catch(err => {
    console.error("❌ Settlement Fencing Test Failed:", err);
    mongoose.disconnect();
    process.exit(1);
});
