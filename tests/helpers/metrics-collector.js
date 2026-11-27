/**
 * COLORPOOL STAGE 2C-5M-11B: REUSABLE METRICS COLLECTOR MODULE WITH STRICT CATEGORIZATION & RECONCILIATION
 */

function createMetricsCollector() {
    const metrics = {
        totalRequests: 0,
        totalErrors: 0,
        status200: 0,
        status2xx: 0,
        status3xx: 0,
        status400: 0,
        status4xx: 0,
        status503: 0,
        status500: 0,
        status5xx: 0,
        startup503: 0,
        steady503: 0,
        timeouts: 0,
        connectionRefused: 0,
        connectionReset: 0,
        otherTransportErrors: 0
    };

    const intervals = [];
    let previous = { ...metrics };

    function recordResponse(statusCode, isStartup = false) {
        metrics.totalRequests++;

        if (statusCode >= 200 && statusCode < 300) {
            metrics.status2xx++;
            if (statusCode === 200) metrics.status200++;
        } else if (statusCode >= 300 && statusCode < 400) {
            metrics.status3xx++;
            metrics.totalErrors++;
        } else if (statusCode >= 400 && statusCode < 500) {
            metrics.status4xx++;
            metrics.totalErrors++;
            if (statusCode === 400) metrics.status400++;
        } else if (statusCode >= 500 && statusCode < 600) {
            metrics.status5xx++;
            metrics.totalErrors++;
            if (statusCode === 503) {
                metrics.status503++;
                if (isStartup) {
                    metrics.startup503++;
                } else {
                    metrics.steady503++;
                }
            } else if (statusCode === 500) {
                metrics.status500++;
            }
        }
    }

    function recordTransportError(error) {
        metrics.totalRequests++;
        metrics.totalErrors++;

        const code = error.code || '';
        const name = error.name || '';

        if (
            code === 'ECONNABORTED' ||
            code === 'ETIMEDOUT' ||
            name === 'TimeoutError'
        ) {
            metrics.timeouts++;
        } else if (code === 'ECONNREFUSED') {
            metrics.connectionRefused++;
        } else if (code === 'ECONNRESET') {
            metrics.connectionReset++;
        } else {
            metrics.otherTransportErrors++;
        }
    }

    function snapshot(timestamp) {
        const current = { ...metrics };
        const delta = {};

        for (const key of Object.keys(current)) {
            delta[key] = current[key] - previous[key];
        }

        intervals.push({
            timestamp,
            cumulative: current,
            delta
        });

        previous = current;
    }

    function finalize() {
        const intervalTotals = {};

        for (const key of Object.keys(metrics)) {
            intervalTotals[key] = intervals.reduce(
                (sum, item) => sum + item.delta[key],
                0
            );
        }

        const reconciliation = {};

        for (const key of Object.keys(metrics)) {
            reconciliation[key] = {
                final: metrics[key],
                intervalSum: intervalTotals[key],
                matches: metrics[key] === intervalTotals[key]
            };
        }

        // Strictly verify mutually exclusive outcome accounting:
        // totalRequests must equal status2xx + status3xx + status4xx + status5xx + timeouts + connectionRefused + connectionReset + otherTransportErrors
        const outcomeSum = (
            metrics.status2xx +
            metrics.status3xx +
            metrics.status4xx +
            metrics.status5xx +
            metrics.timeouts +
            metrics.connectionRefused +
            metrics.connectionReset +
            metrics.otherTransportErrors
        );
        const outcomeMatches = metrics.totalRequests === outcomeSum;

        return {
            cumulative: { ...metrics },
            intervals,
            reconciliation,
            outcomeMatches,
            allReconciled: Object.values(reconciliation).every(item => item.matches) && outcomeMatches
        };
    }

    return {
        recordResponse,
        recordTransportError,
        snapshot,
        finalize
    };
}

module.exports = { createMetricsCollector };
