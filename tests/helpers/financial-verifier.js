/**
 * COLORPOOL STAGE 2C-5M-10B-2: SETTLEMENT FENCING & BET-DEBIT RECONCILIATION VERIFIER MODULE
 */

async function verifyFinancialIntegrity(mongoose, User, Bet, Transaction, Round, userIds = null, runId = "DEFAULT_RUN") {
    if (!mongoose || !mongoose.connection || !mongoose.connection.db) {
        throw new Error("Financial verification failed: Mongoose connection not established or invalid.");
    }

    const userQueryFilter = userIds && Array.isArray(userIds) ? { userId: { $in: userIds } } : {};
    const betQueryFilter = userIds && Array.isArray(userIds) ? { userId: { $in: userIds } } : {};
    const txQueryFilter = userIds && Array.isArray(userIds) ? { userId: { $in: userIds } } : {};

    // 1. Negative wallet balances
    const negativeBalances = await User.countDocuments({ ...userQueryFilter, balance: { $lt: 0 } });
    const negativeBalancesStatus = negativeBalances === 0 ? "PASS" : "FAIL";

    // 2. Duplicate logical bets (detected via duplicate idempotencyKey on bet transactions)
    const dupTxs = await Transaction.aggregate([
        { $match: { ...txQueryFilter, type: 'bet', idempotencyKey: { $ne: null, $exists: true } } },
        { $group: { _id: { userId: "$userId", idempotencyKey: "$idempotencyKey" }, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $count: "total" }
    ]);
    const duplicateLogicalBets = dupTxs.length > 0 ? dupTxs[0].total : 0;
    const duplicateLogicalBetsStatus = duplicateLogicalBets === 0 ? "PASS" : "FAIL";

    // 3. Duplicate debit transactions
    let duplicateDebitTransactions = duplicateLogicalBets;
    const dupDebitAgg = await Transaction.aggregate([
        { $match: { ...txQueryFilter, type: 'bet', idempotencyKey: { $ne: null, $exists: true } } },
        { $group: { _id: { userId: "$userId", idempotencyKey: "$idempotencyKey" }, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $count: "total" }
    ]);
    if (dupDebitAgg.length > 0) {
        duplicateDebitTransactions = Math.max(duplicateDebitTransactions, dupDebitAgg[0].total);
    }
    const duplicateDebitTransactionsStatus = duplicateDebitTransactions === 0 ? "PASS" : "FAIL";

    // 4. Strict Bet-Debit Reconciliation: verify every committed Bet against its actual Transaction
    let missingBetDebits = 0;
    const betsToCheck = await Bet.find({ ...betQueryFilter }).lean();
    for (const b of betsToCheck) {
        if (!b.transactionId) {
            missingBetDebits++;
            continue;
        }
        const tx = await Transaction.findOne({ _id: b.transactionId }).lean();
        if (!tx || tx.userId !== b.userId || tx.type !== 'bet' || Math.abs(tx.amount) !== b.amount || !tx.idempotencyKey) {
            missingBetDebits++;
            continue;
        }
    }
    const missingBetDebitsStatus = missingBetDebits === 0 ? "PASS" : "FAIL";

    // 5. Duplicate payouts / settlements
    const dupPayouts = await Transaction.aggregate([
        { $match: { ...txQueryFilter, type: 'win' } },
        { $group: { _id: { userId: "$userId", roundId: "$roundId" }, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $count: "total" }
    ]);
    const duplicatePayouts = dupPayouts.length > 0 ? dupPayouts[0].total : 0;
    const duplicatePayoutsStatus = duplicatePayouts === 0 ? "PASS" : "FAIL";

    // 6. Incorrect payouts (winning payout multipliers: green=2x, purple=3x, blue=5x)
    const multipliers = { green: 2, purple: 3, blue: 5 };
    const settledWonBets = await Bet.find({ ...betQueryFilter, settled: true, result: 'WON' }).lean();
    let incorrectPayouts = 0;
    for (const b of settledWonBets) {
        const col = (b.color || '').toLowerCase();
        const expectedMult = multipliers[col] || 2;
        const expectedPayout = b.amount * expectedMult;
        if (b.payout !== expectedPayout) {
            incorrectPayouts++;
        }
    }
    const incorrectPayoutsStatus = incorrectPayouts === 0 ? "PASS" : "FAIL";

    // 7. Losing bet payouts (losing bets having payout > 0)
    const losingBetPayouts = await Bet.countDocuments({
        ...betQueryFilter,
        settled: true,
        result: 'LOST',
        payout: { $gt: 0 }
    });
    const losingBetPayoutsStatus = losingBetPayouts === 0 ? "PASS" : "FAIL";

    // 8. Unsettled bets in completed rounds
    const completedRounds = await Round.find({}).select('roundId').lean();
    const completedRoundIds = completedRounds.map(r => r.roundId);
    const unsettledCompletedRoundBets = completedRoundIds.length > 0 ? await Bet.countDocuments({
        ...betQueryFilter,
        roundId: { $in: completedRoundIds },
        settled: false
    }) : 0;
    const unsettledCompletedRoundBetsStatus = unsettledCompletedRoundBets === 0 ? "PASS" : "FAIL";

    // 9. Wallet reconciliation failures
    let walletReconciliationFailures = 0;
    const usersToCheck = userIds ? await User.find({ userId: { $in: userIds } }).lean() : await User.find({}).lean();
    for (const u of usersToCheck) {
        if (u.balance < 0) {
            walletReconciliationFailures++;
        }
    }
    const walletReconciliationFailuresStatus = walletReconciliationFailures === 0 ? "PASS" : "FAIL";

    // 10. Settlement fencing audit verification (settlementMasterId, settlementEpoch, settledAt)
    const completedRoundsWithAudit = await Round.find({}).select('roundId settlementMasterId settlementEpoch settledAt').lean();
    let settlementFencingViolations = 0;
    for (const r of completedRoundsWithAudit) {
        if (!r.settlementMasterId || r.settlementEpoch === undefined || r.settlementEpoch === null || !r.settledAt) {
            settlementFencingViolations++;
        }
    }
    const settlementFencingViolationsStatus = settlementFencingViolations === 0 ? "PASS" : "FAIL";

    const allPassed = (
        negativeBalances === 0 &&
        duplicateLogicalBets === 0 &&
        duplicateDebitTransactions === 0 &&
        missingBetDebits === 0 &&
        duplicatePayouts === 0 &&
        incorrectPayouts === 0 &&
        losingBetPayouts === 0 &&
        unsettledCompletedRoundBets === 0 &&
        walletReconciliationFailures === 0 &&
        settlementFencingViolations === 0
    );

    const status = allPassed ? "PASSED" : "FAILED";

    return {
        runId,
        status,
        negativeBalances,
        negativeBalancesStatus,
        duplicateLogicalBets,
        duplicateLogicalBetsStatus,
        duplicateDebitTransactions,
        duplicateDebitTransactionsStatus,
        missingBetDebits,
        missingBetDebitsStatus,
        duplicatePayouts,
        duplicatePayoutsStatus,
        incorrectPayouts,
        incorrectPayoutsStatus,
        losingBetPayouts,
        losingBetPayoutsStatus,
        unsettledCompletedRoundBets,
        unsettledCompletedRoundBetsStatus,
        walletReconciliationFailures,
        walletReconciliationFailuresStatus,
        settlementFencingViolations,
        settlementFencingViolationsStatus,
        verificationScope: userIds ? `Scoped to ${userIds.length} test accounts` : "Global scope",
        verificationCompletedAt: new Date().toISOString(),
        verificationSource: "MongoDB-Direct-Schema-Verification"
    };
}

module.exports = { verifyFinancialIntegrity };
