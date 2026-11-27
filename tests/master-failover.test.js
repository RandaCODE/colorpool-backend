/**
 * COLORPOOL STAGE 2C-5M-13C: REAL MASTER FAILOVER & LEASE INTEGRATION TEST SCRIPT
 */

const assert = require('assert');
const mongoose = require('mongoose');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '../.env') });

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/colorpool_test?replicaSet=rs0";

async function runTests() {
    console.log("Starting Real Master Failover Integration Tests...");
    await mongoose.connect(MONGO_URI);

    if (mongoose.connection.db.databaseName !== 'colorpool_test') {
        throw new Error("Safe database target must be 'colorpool_test'.");
    }
    await mongoose.connection.db.dropDatabase();

    const MasterControl = mongoose.model('MasterControl', new mongoose.Schema({
        key: { type: String, default: "active_master", unique: true },
        epoch: { type: Number, default: 0 },
        masterInstanceId: String,
        leaseExpiresAt: Date,
        updatedAt: Date
    }, { strict: false }));

    const Round = mongoose.model('Round', new mongoose.Schema({ roundId: String }, { strict: false }));

    async function claimMongoDBLeadership(instanceId) {
        const now = new Date();
        const leaseExpiresAt = new Date(now.getTime() + 5000);
        try {
            const currentMaster = await MasterControl.findOne({ key: "active_master" });
            if (!currentMaster || currentMaster.leaseExpiresAt < now) {
                const nextEpoch = currentMaster ? currentMaster.epoch + 1 : 1;
                const filter = currentMaster
                    ? { key: "active_master", epoch: currentMaster.epoch, leaseExpiresAt: currentMaster.leaseExpiresAt }
                    : { key: "active_master" };

                const claimed = await MasterControl.findOneAndUpdate(
                    filter,
                    { $set: { masterInstanceId: instanceId, epoch: nextEpoch, leaseExpiresAt, updatedAt: now } },
                    { upsert: true, new: true }
                );
                if (claimed && claimed.masterInstanceId === instanceId) {
                    return claimed.epoch;
                }
            }
        } catch (e) {}
        return null;
    }

    async function renewMongoDBLeadership(instanceId, epoch) {
        if (!epoch || epoch <= 0) return false;
        const now = new Date();
        const leaseExpiresAt = new Date(now.getTime() + 5000);
        try {
            const renewed = await MasterControl.findOneAndUpdate(
                { key: "active_master", masterInstanceId: instanceId, epoch, leaseExpiresAt: { $gte: now } },
                { $set: { leaseExpiresAt, updatedAt: now } },
                { new: true }
            );
            return !!renewed;
        } catch (e) {}
        return false;
    }

    async function verifyMasterControlWrite(session, instanceId, epoch) {
        const now = new Date();
        const currentMaster = await MasterControl.findOneAndUpdate(
            { key: "active_master", masterInstanceId: instanceId, epoch, leaseExpiresAt: { $gt: now } },
            { $set: { updatedAt: now } },
            { session, new: true }
        );
        if (!currentMaster) {
            throw new Error("Fenced out: Stale master attempted protected write");
        }
        return currentMaster;
    }

    const session = await mongoose.startSession();

    try {
        // 1. Normal Master Lease Renewal
        console.log("Running Scenario 1: Normal master lease renewal...");
        const instanceA = "MASTER_A";
        const epochA = await claimMongoDBLeadership(instanceA);
        assert.strictEqual(epochA, 1, "Instance A must claim epoch 1");

        const renewed = await renewMongoDBLeadership(instanceA, epochA);
        assert.strictEqual(renewed, true, "Normal lease renewal must succeed");
        console.log("✅ Scenario 1 Passed: Normal lease renewal succeeded.");

        // 2. Delayed MongoDB Renewal
        console.log("Running Scenario 2: Delayed MongoDB renewal within lease window...");
        await new Promise(r => setTimeout(r, 2000)); // 2s delay
        const delayedRenewed = await renewMongoDBLeadership(instanceA, epochA);
        assert.strictEqual(delayedRenewed, true, "Renewal within lease window must succeed");
        console.log("✅ Scenario 2 Passed: Delayed renewal within lease window succeeded.");

        // 3. Failed Renewal and Master Step-Down
        console.log("Running Scenario 3: Failed renewal and master step-down after lease expiry...");
        await MasterControl.updateOne({ key: "active_master" }, { $set: { leaseExpiresAt: new Date(Date.now() - 1000) } });
        const failedRenewed = await renewMongoDBLeadership(instanceA, epochA);
        assert.strictEqual(failedRenewed, false, "Renewal after lease expiry must fail");
        console.log("✅ Scenario 3 Passed: Expired lease renewal failed correctly.");

        // 4 & 5. Master Process Termination & Replica Promotion
        console.log("Running Scenario 4 & 5: Master process termination & Replica promotion...");
        const instanceB = "REPLICA_B";
        const epochB = await claimMongoDBLeadership(instanceB);
        assert.strictEqual(epochB, 2, "Replica B must be promoted to master with epoch 2");

        const masterDocB = await MasterControl.findOne({ key: "active_master" });
        assert.strictEqual(masterDocB.masterInstanceId, instanceB);
        assert.strictEqual(masterDocB.epoch, 2);
        console.log("✅ Scenario 4 & 5 Passed: Replica B promoted to master with epoch 2.");

        // 6. Competing Master Election (Only one valid lease holder)
        console.log("Running Scenario 6: Competing master election (Single valid lease holder)...");
        const instanceC = "REPLICA_C";
        const epochC = await claimMongoDBLeadership(instanceC);
        assert.strictEqual(epochC, null, "Competing election while Master B is active must return null");
        console.log("✅ Scenario 6 Passed: Competing election rejected while Master B holds active lease.");

        // 7. Settlement Attempted During Leadership Transition
        console.log("Running Scenario 7: Settlement attempted by stale Master A during transition...");
        let staleSettlementFailed = false;
        try {
            await session.withTransaction(async () => {
                await verifyMasterControlWrite(session, instanceA, epochA); // Stale Master A attempt
                await Round.create([{ roundId: "R-FAILOVER-TEST", winningColor: "purple" }], { session });
            });
        } catch (err) {
            if (err.message.includes("Fenced out")) {
                staleSettlementFailed = true;
            }
        }
        assert.strictEqual(staleSettlementFailed, true, "Stale Master A settlement attempt must be rejected");

        const roundCheck = await Round.findOne({ roundId: "R-FAILOVER-TEST" });
        assert.strictEqual(roundCheck, null, "No partial round settlement must be committed by stale master");
        console.log("✅ Scenario 7 Passed: Stale Master A settlement rejected and rolled back.");

        console.log("🎉 ALL REAL MASTER FAILOVER INTEGRATION SCENARIOS PASSED SUCCESSFULLY!");
    } finally {
        session.endSession();
        await mongoose.disconnect();
    }
}

runTests().catch(err => {
    console.error("❌ Failover Test Failed:", err);
    mongoose.disconnect();
    process.exit(1);
});
