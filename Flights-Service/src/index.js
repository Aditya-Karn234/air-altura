
const express = require('express');
const { ServerConfig, Logger, RabbitMQ, Redis } = require('./config');
const db = require('./models');
const apiRoutes = require('./routes');
const subscribeSeatRestoration = require('./subscribers/seat-restoration');
const { requestLogger } = require('./middlewares/request-logger');
const { healthRouter } = require('./utils/health');
const Metrics = require('./utils/metrics');

const app = express();
let shuttingDown = false;

// Health endpoints sit before the request logger, so probes don't flood the logs.
// Readiness: the database is required. Redis (search cache) and RabbitMQ (seat restorations,
// which wait durably in the queue) are optional: down means "degraded", not "not ready".
app.use(healthRouter({
    database: { critical: true, check: () => db.sequelize.authenticate() },
    redis: { critical: false, check: () => Redis.ping() },
    rabbitmq: { critical: false, check: () => { if (!RabbitMQ.isConnected()) throw new Error('not connected'); } },
}, { isShuttingDown: () => shuttingDown }));

app.use(express.json());
app.use(express.urlencoded({extended: true}))
// Picks up the X-Request-Id forwarded by the API Gateway / Booking Service and logs every request
app.use(requestLogger);
app.use('/api', apiRoutes)

// Gauges read at scrape time (see utils/metrics and observability/alerts.yml).
// The CHECK constraint already forbids negative seats; this gauge is the alarm if it ever fails.
Metrics.setCollector('flightclasses_negative_seats', async () => {
    const [{ count }] = await db.sequelize.query('SELECT COUNT(*) AS count FROM FlightClasses WHERE totalSeats < 0', { type: db.Sequelize.QueryTypes.SELECT });
    return Number(count);
});
Metrics.setCollector('rabbitmq_connected', () => (RabbitMQ.isConnected() ? 1 : 0));
const metricsServer = Metrics.startMetricsServer();

const server = app.listen(ServerConfig.PORT, async () => {
    Logger.info('Flights Service started', { port: Number(ServerConfig.PORT) });

    // Register the consumer first: it is attached whenever a channel exists, so a broker that
    // is down at startup only delays seat restoration instead of disabling it.
    await subscribeSeatRestoration();
    await RabbitMQ.startRabbitMQ();
})

/*
 * Graceful shutdown (SIGTERM from `docker stop` / a deploy, SIGINT from Ctrl+C):
 * stop taking HTTP requests and messages, let in-flight work finish, close RabbitMQ (unacked
 * restorations go back to the queue), the database and Redis, then exit. If that takes longer
 * than SHUTDOWN_TIMEOUT_MS, exit anyway.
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

    metricsServer.close();
    server.close(async () => {
        await RabbitMQ.closeRabbitMQ();
        await db.sequelize.close().catch(() => {});
        await Redis.quit().catch(() => {});
        Logger.info('Shutdown complete');
        process.exit(0);
    });
    server.closeIdleConnections();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
