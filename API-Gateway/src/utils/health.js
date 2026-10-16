/*
 * Health endpoints
 *
 *   GET /health  liveness: the process is up and serving HTTP. Always 200 unless shutting down.
 *   GET /ready   readiness: each dependency is checked (with a timeout).
 *                503 if a critical one is down or the service is shutting down — Docker
 *                (and a load balancer) should not send it traffic. 200 otherwise; optional
 *                dependencies that are down show as "degraded" (e.g. Redis: search still works,
 *                only slower).
 *
 * Before this, health checks only opened a TCP connection, so a service whose database pool or
 * RabbitMQ channel had died still reported healthy.
 */

const express = require('express');

const CHECK_TIMEOUT_MS = 2000;

function withTimeout(promise, ms) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms); }),
    ]).finally(() => clearTimeout(timer));
}

/*
 * checks: { [name]: { critical: boolean, check: async () => void (throws if unhealthy) } }
 * Returns { status: 'ready' | 'degraded' | 'not_ready', checks: { [name]: 'ok' | 'down' } }
 */
async function runChecks(checks) {
    const entries = await Promise.all(Object.entries(checks).map(async ([name, { critical, check }]) => {
        try {
            await withTimeout(Promise.resolve().then(check), CHECK_TIMEOUT_MS);
            return [name, 'ok', critical];
        } catch {
            return [name, 'down', critical];
        }
    }));
    const results = Object.fromEntries(entries.map(([name, state]) => [name, state]));
    const criticalDown = entries.some(([, state, critical]) => critical && state === 'down');
    const anyDown = entries.some(([, state]) => state === 'down');
    return { status: criticalDown ? 'not_ready' : anyDown ? 'degraded' : 'ready', checks: results };
}

function healthRouter(checks, { isShuttingDown = () => false } = {}) {
    const router = express.Router();
    router.get('/health', (req, res) => {
        if (isShuttingDown()) return res.status(503).json({ status: 'shutting_down' });
        res.json({ status: 'ok' });
    });
    router.get('/ready', async (req, res) => {
        if (isShuttingDown()) return res.status(503).json({ status: 'shutting_down' });
        const result = await runChecks(checks);
        res.status(result.status === 'not_ready' ? 503 : 200).json(result);
    });
    return router;
}

module.exports = { healthRouter, runChecks, withTimeout };
