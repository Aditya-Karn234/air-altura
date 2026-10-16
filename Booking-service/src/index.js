
/*
 * Entry point of the Booking Service.
 *
 * Responsibilities:
 *  - Spins up the Express server on the configured PORT
 *  - Mounts /health, /ready and the API routes under /api
 *  - Starts the cron jobs and the outbox relay AFTER the server is live
 *  - Shuts down gracefully on SIGTERM / SIGINT
 *
 * Why cron is started inside app.listen callback:
 *  - Ensures all modules are fully loaded before the cron fires its first tick,
 *    avoiding any potential race conditions with module initialization.
 */

const express = require('express');
const { ServerConfig, Logger, RabbitMQ, RedisClient } = require('./config');
const db = require('./models');
const apiRoutes = require('./routes');
const CRON = require('./utils/common/cron-jobs');
const Outbox = require('./services/outbox-service');
const { requestLogger } = require('./middlewares');
const { healthRouter } = require('./utils/health');
const Metrics = require('./utils/metrics');
const { Op } = require('sequelize');
const app = express();

let shuttingDown = false;
let cronTasks = [];
let stopRelay = () => {};

// Health endpoints sit before the request logger, so probes don't flood the logs.
// Readiness: the database is required. Redis (idempotency cache) and RabbitMQ (events wait in
// the outbox) are optional: down means "degraded". outbox reports events stuck for over a minute.
app.use(healthRouter({
    database: { critical: true, check: () => db.sequelize.authenticate() },
    redis: { critical: false, check: () => RedisClient.ping() },
    rabbitmq: { critical: false, check: () => { if (!RabbitMQ.isConnected()) throw new Error('not connected'); } },
    outbox: {
        critical: false,
        check: async () => {
            const stuck = await Outbox.countStalePending();
            if (stuck > 0) throw new Error(`${stuck} events pending for over a minute`);
        },
    },
}, { isShuttingDown: () => shuttingDown }));

// Parse incoming JSON bodies (for raw JSON requests)
app.use(express.json())
// Parse URL-encoded bodies (for form submissions / x-www-form-urlencoded)
app.use(express.urlencoded({extended:true}));

// Picks up the X-Request-Id forwarded by the API Gateway and logs every request.
// Registered after the body parsers so their stream callbacks can't drop the request context.
app.use(requestLogger);

// Mount all versioned API routes under /api  →  /api/v1/...
app.use('/api', apiRoutes)

// Gauges read at scrape time (see utils/metrics and observability/alerts.yml)
Metrics.setCollector('outbox_pending_events', () => Outbox.countPending());
Metrics.setCollector('bookings_stale_unpaid', () => db.Booking.count({
    // Unpaid more than 10 minutes past their payment window (20 minutes after booking)
    where: { status: 'initiated', expiresAt: { [Op.lt]: new Date(Date.now() - 10 * 60 * 1000) } },
}));
Metrics.setCollector('rabbitmq_connected', () => (RabbitMQ.isConnected() ? 1 : 0));
const metricsServer = Metrics.startMetricsServer();

const server = app.listen(ServerConfig.PORT, async () => {
    Logger.info('Booking Service started', { port: Number(ServerConfig.PORT) });

    // The cron and the outbox relay don't need RabbitMQ to be up: events they produce wait in
    // the outbox until the connection (retried in the background) is back.
    cronTasks = CRON();
    stopRelay = Outbox.startRelay();
    await RabbitMQ.startRabbitMQ();
})

/*
 * Graceful shutdown (SIGTERM from `docker stop` / a deploy, SIGINT from Ctrl+C):
 * stop taking requests and scheduling work, let in-flight requests finish, then close
 * RabbitMQ, the database and Redis. Anything not yet published stays in the outbox for the
 * next start. If shutdown takes longer than SHUTDOWN_TIMEOUT_MS, exit anyway.
 */
const SHUTDOWN_TIMEOUT_MS = parseInt(process.env.SHUTDOWN_TIMEOUT_MS) || 10000;
function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    Logger.info('Shutting down', { signal });
    setTimeout(() => {
        Logger.error('Shutdown timed out, exiting');
        process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();

    for (const task of cronTasks) task.stop();
    stopRelay();
    metricsServer.close();
    server.close(async () => {
        await RabbitMQ.closeRabbitMQ();
        await db.sequelize.close().catch(() => {});
        await RedisClient.quit().catch(() => {});
        Logger.info('Shutdown complete');
        process.exit(0);
    });
    server.closeIdleConnections();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
