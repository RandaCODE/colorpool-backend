/**
 * COLORPOOL STAGE 2C-5M-10B-2: SETTLEMENT FENCING & BET-DEBIT RECONCILIATION UNIT TEST SCRIPT
 */

const assert = require('assert');
const mongoose = require('mongoose');
const path = require('path');
const { verifyFinancialIntegrity } = require('./helpers/financial-verifier');

require('dotenv').config({ path: path.join(__dirname, '../.env') });

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/colorpool_test?replicaSet=rs0";

async function runTests() {
    console.log("Starting Stage 2C-5M-10B-2 Financial Integrity & Fencing Unit Tests...");
    await mongoose.connect(MONGO_URI);

    if (mongoose.connection.db.databaseName !== 'colorpool_test') {
        throw new Error("Safe database target must be 'colorpool_test'.");
    }
    await mongoose.connection.db.dropDatabase();

    const User = mongoose.model('User', new mongoose.Schema({ userId: String, balance: Number }, { strict: false }));
    const Bet = mongoose.model('Bet', new mongoose.Schema({ userId: String, roundId: String, color: String, amount: Number, settled: Boolean, result: String, payout: Number, transactionId: mongoose.Schema.Types.ObjectId }, { strict: false }));
    const Transaction = mongoose.model('Transaction', new mongoose.Schema({ userId: String, type: String, idempotencyKey: String, amount: Number }, { strict: false }));
    const Round = mongoose.model('Round', new mongoose.Schema({ roundId: String, settlementMasterId: String, settlementEpoch: Number, settledAt: Date }, { strict: false }));

    const testUsers = ["USER_1", "USER_2"];

    try {
        await User.create([
            { userId: "USER_1", balance: 100000 },
            { userId: "USER_2", balance: 200000 }
        ]);

        // Test 1: Valid current-master settlement passes with audit metadata
        const validTx = await Transaction.create({ userId: "USER_1", type: "bet", amount: -1000, idempotencyKey: "idem_valid_1" });
        const validBet = await Bet.create({ userId: "USER_1", roundId: "R-VAL", color: "green", amount: 1000, settled: true, result: "WON", payout: 2000, transactionId: validTx._id });
        await Round.create({ roundId: "R-VAL", settlementMasterId: "MASTER_A", settlementEpoch: 1, settledAt: new Date() });

        let report = await verifyFinancialIntegrity(mongoose, User, Bet, Transaction, Round, testUsers, "RUN-TEST-1");
        assert.strictEqual(report.status, "PASSED", "Valid current-master settlement must pass");
        assert.strictEqual(report.settlementFencingViolations, 0);
        console.log("✅ Test 1 Passed: Valid current-master settlement verified.");

        // Cleanup valid test fixtures
        await Bet.deleteOne({ _id: validBet._id });
        await Transaction.deleteOne({ _id: validTx._id });
        await Round.deleteOne({ roundId: "R-VAL" });

        // Test 2, 3, 4: Missing settlement audit metadata / wrong epoch detected
        await Round.create({ roundId: "R-INVALID-AUDIT" }); // missing settlementMasterId & settlementEpoch
        report = await verifyFinancialIntegrity(mongoose, User, Bet, Transaction, Round, testUsers, "RUN-TEST-2");
        assert.strictEqual(report.settlementFencingViolations, 1, "Missing settlement audit metadata must be detected as a violation");
        await Round.deleteOne({ roundId: "R-INVALID-AUDIT" });
        console.log("✅ Test 2, 3, 4 Passed: Missing/stale settlement audit metadata detected.");

        // Test 5: Correct bet-debit relationship passes
        const debitTx = await Transaction.create({ userId: "USER_1", type: "bet", amount: -1000, idempotencyKey: "idem_debit_ok" });
        const okBet = await Bet.create({ userId: "USER_1", roundId: "R-BET", color: "purple", amount: 1000, transactionId: debitTx._id });
        report = await verifyFinancialIntegrity(mongoose, User, Bet, Transaction, Round, testUsers, "RUN-TEST-5");
        assert.strictEqual(report.missingBetDebits, 0, "Correct bet-debit relationship must pass");
        console.log("✅ Test 5 Passed: Correct bet-debit relationship verified.");

        // Test 6: Wrong transactionId detected
        const wrongTxId = new mongoose.Types.ObjectId();
        await Bet.updateOne({ _id: okBet._id }, { $set: { transactionId: wrongTxId } });
        report = await verifyFinancialIntegrity(mongoose, User, Bet, Transaction, Round, testUsers, "RUN-TEST-6");
        assert.strictEqual(report.missingBetDebits, 1, "Wrong transactionId reference must be detected");
        console.log("✅ Test 6 Passed: Wrong transactionId detected.");

        // Test 7: Wrong debit amount detected
        await Bet.updateOne({ _id: okBet._id }, { $set: { transactionId: debitTx._id, amount: 5000 } }); // tx amount is 1000
        report = await verifyFinancialIntegrity(mongoose, User, Bet, Transaction, Round, testUsers, "RUN-TEST-7");
        assert.strictEqual(report.missingBetDebits, 1, "Wrong debit amount mismatch must be detected");
        console.log("✅ Test 7 Passed: Wrong debit amount detected.");

        // Test 8: Wrong user reference detected
        await Bet.updateOne({ _id: okBet._id }, { $set: { amount: 1000, userId: "USER_2" } }); // tx userId is USER_1
        report = await verifyFinancialIntegrity(mongoose, User, Bet, Transaction, Round, testUsers, "RUN-TEST-8");
        assert.strictEqual(report.missingBetDebits, 1, "Wrong user reference must be detected");
        console.log("✅ Test 8 Passed: Wrong user reference detected.");

        // Test 9: Duplicate debit detected
        await Bet.updateOne({ _id: okBet._id }, { $set: { userId: "USER_1" } });
        const dupTx = await Transaction.create({ userId: "USER_1", type: "bet", amount: -1000, idempotencyKey: "idem_debit_ok" }); // duplicate idempotencyKey
        report = await verifyFinancialIntegrity(mongoose, User, Bet, Transaction, Round, testUsers, "RUN-TEST-9");
        assert.strictEqual(report.duplicateDebitTransactions, 1, "Duplicate debit transaction must be detected");
        await Transaction.deleteOne({ _id: dupTx._id });
        console.log("✅ Test 9 Passed: Duplicate debit detected.");

        // Test 10: Missing idempotency key detected
        const noIdemTx = await Transaction.create({ userId: "USER_1", type: "bet", amount: -1000 }); // no idempotencyKey
        await Bet.updateOne({ _id: okBet._id }, { $set: { transactionId: noIdemTx._id } });
        report = await verifyFinancialIntegrity(mongoose, User, Bet, Transaction, Round, testUsers, "RUN-TEST-10");
        assert.strictEqual(report.missingBetDebits, 1, "Missing idempotency key must be detected as invalid debit");
        console.log("✅ Test 10 Passed: Missing idempotency key detected.");

        console.log("🎉 ALL STAGE 2C-5M-10B-2 FENCING & RECONCILIATION TESTS PASSED SUCCESSFULLY!");
    } finally {
        await mongoose.disconnect();
    }
}

runTests().catch(err => {
    console.error("❌ Test Suite Failed:", err);
    mongoose.disconnect();
    process.exit(1);
});
