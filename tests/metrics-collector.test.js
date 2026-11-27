/**
 * COLORPOOL STAGE 2C-5M-11B: HARDENED METRICS COLLECTOR & CATEGORIZATION UNIT TEST SCRIPT
 */

const assert = require('assert');
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { createMetricsCollector } = require('./helpers/metrics-collector');

async function runUnitTests() {
    console.log("Starting Stage 2C-5M-11B Metrics Collector & Categorization Unit Tests...");

    const collector = createMetricsCollector();

    // 1. Record HTTP Responses (2xx, 3xx, 4xx, 5xx)
    collector.recordResponse(200);                             // status2xx (1), status200 (1)
    collector.recordResponse(201);                             // status2xx (2)
    collector.recordResponse(302);                             // status3xx (1)
    collector.recordResponse(400);                             // status4xx (1), status400 (1)
    collector.recordResponse(404);                             // status4xx (2)
    collector.recordResponse(503, true);                      // status5xx (1), status503 (1), startup503 (1)
    collector.recordResponse(503, false);                     // status5xx (2), status503 (2), steady503 (1)
    collector.recordResponse(500);                             // status5xx (3), status500 (1)

    // 2. Record Transport Errors (Timeouts, Refused, Reset, Other)
    collector.recordTransportError({ code: 'ETIMEDOUT' });     // timeouts (1)
    collector.recordTransportError({ code: 'ECONNREFUSED' });  // connectionRefused (1)
    collector.recordTransportError({ code: 'ECONNRESET' });    // connectionReset (1)
    collector.recordTransportError({ code: 'ENOTFOUND' });     // otherTransportErrors (1)

    collector.snapshot('10:00:00');
    collector.recordResponse(200);                             // status2xx (3), status200 (2)
    collector.snapshot('10:01:00');

    const result = collector.finalize();

    // 3. Validate Outcome Reconciliation
    const { cumulative } = result;
    const outcomeSum = (
        cumulative.status2xx +
        cumulative.status3xx +
        cumulative.status4xx +
        cumulative.status5xx +
        cumulative.timeouts +
        cumulative.connectionRefused +
        cumulative.connectionReset +
        cumulative.otherTransportErrors
    );

    assert.strictEqual(cumulative.totalRequests, 13, "Total attempted requests must be exactly 13");
    assert.strictEqual(outcomeSum, 13, "Sum of mutually exclusive outcome categories must equal total attempted requests");
    assert.strictEqual(result.outcomeMatches, true, "Outcome category sum must equal total requests");
    assert.strictEqual(result.allReconciled, true, "All metrics must reconcile between cumulative totals and interval deltas");

    assert.strictEqual(cumulative.status200, 2);
    assert.strictEqual(cumulative.status2xx, 3);
    assert.strictEqual(cumulative.status3xx, 1);
    assert.strictEqual(cumulative.status400, 1);
    assert.strictEqual(cumulative.status4xx, 2);
    assert.strictEqual(cumulative.status503, 2);
    assert.strictEqual(cumulative.status500, 1);
    assert.strictEqual(cumulative.status5xx, 3);
    assert.strictEqual(cumulative.startup503, 1);
    assert.strictEqual(cumulative.steady503, 1);
    assert.strictEqual(cumulative.timeouts, 1);
    assert.strictEqual(cumulative.connectionRefused, 1);
    assert.strictEqual(cumulative.connectionReset, 1);
    assert.strictEqual(cumulative.otherTransportErrors, 1);

    console.log("✅ Categorization assertion verified: totalRequests (13) === 2xx (3) + 3xx (1) + 4xx (2) + 5xx (3) + timeouts (1) + refused (1) + reset (1) + other (1).");

    // 4. Test Report Immutability File Saving
    const resultsDir = path.join(__dirname, '../test-results');
    await fs.mkdir(resultsDir, { recursive: true });

    const runId1 = `500VU-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID()}`;
    const reportPath1 = path.join(resultsDir, `load-test-500-${runId1}.json`);

    await fs.writeFile(reportPath1, JSON.stringify({ runId: runId1, result }, null, 2), { flag: 'wx' });

    let collisionDetected = false;
    try {
        await fs.writeFile(reportPath1, JSON.stringify({ runId: runId1 }, null, 2), { flag: 'wx' });
    } catch (err) {
        if (err.code === 'EEXIST') {
            collisionDetected = true;
        }
    }
    assert.strictEqual(collisionDetected, true, "Report file collision must throw EEXIST when using { flag: 'wx' }");
    console.log("✅ Immutable report file collision protection verified.");

    console.log("🎉 ALL STAGE 2C-5M-11B METRICS COLLECTOR UNIT TESTS PASSED SUCCESSFULLY!");
}

runUnitTests().catch(err => {
    console.error("❌ Unit Test Failed:", err);
    process.exit(1);
});
