const express = require('express');
const cors = require('cors');
const { PORT } = require('./config/server-config');
const logger = require('./config/logger-config');
const redis = require('./config/redis-config');
const { sequelize } = require('./models');
const { requestLogger } = require('./middlewares/request-logger');
const { healthRouter } = require('./utils/health');
const Metrics = require('./utils/metrics');
const apiRoutes = require('./routes');

// Without the shared secret the gateway can't sign identities, and every booking request would
// be rejected downstream. Fail at startup instead of at the first request.
for (const name of ['JWT_SECRET', 'INTERNAL_SERVICE_SECRET']) {
    if (!process.env[name]) {
        logger.error(`${name} is not set; refusing to start`);
        process.exit(1);
    }
}

const app = express();

// TRUST_PROXY: number of proxies (load balancers) in front of the gateway, so req.ip is the
// real client and per-IP rate limits work. Leave unset when clients connect directly —
// trusting X-Forwarded-For then would let any client pick its own IP.
if (process.env.TRUST_PROXY) {
    const hops = Number(process.env.TRUST_PROXY);
    app.set('trust proxy', Number.isInteger(hops) ? hops : process.env.TRUST_PROXY);
}

let shuttingDown = false;

// Health endpoints sit before the request logger, so 10-second probes don't flood the logs.
// Readiness: the auth database is required (login/register); Redis is optional (the gateway
// fails open on it), so Redis down reports "degraded".
app.use(healthRouter({
    database: { critical: true, check: () => sequelize.authenticate() },
    redis: { critical: false, check: () => redis.ping() },
}, { isShuttingDown: () => shuttingDown }));

// ALLOWED_ORIGIN: set to your Vercel URL in production (e.g. https://air-altura.vercel.app)
// Falls back to * so local dev and testing work without configuration.
app.use(cors({
    origin: process.env.ALLOWED_ORIGIN || '*',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id'],
}));

// Body parsing only applied to /api/v1/auth - routes the Gateway handles directly.
// Proxy routes (/flights, /bookings etc.) must NOT have body parsed here,
// as consuming the stream prevents http-proxy-middleware from forwarding the body.
app.use('/api/v1/auth', express.json());
app.use('/api/v1/auth', express.urlencoded({ extended: true }));

// Registered after the body parsers so their stream callbacks can't drop the request context
app.use(requestLogger);

app.use('/api', apiRoutes);

// Internal port only (METRICS_PORT, not published): the gateway's public port has no /metrics
const metricsServer = Metrics.startMetricsServer();

const server = app.listen(PORT, async () => {
    logger.info('API Gateway started', { port: Number(PORT) });
    try {
        await sequelize.authenticate();
        logger.info('DB connected');
    } catch (err) {
        logger.error('DB connection failed', { err });
    }
});

/*
 * Graceful shutdown (SIGTERM from `docker stop` / a deploy, SIGINT from Ctrl+C):
 * stop accepting connections, let in-flight requests finish, close the database and Redis,
 * then exit. If that takes longer than SHUTDOWN_TIMEOUT_MS, exit anyway.
 */
const SHUTDOWN_TIMEOUT_MS = parseInt(process.env.SHUTDOWN_TIMEOUT_MS) || 10000;
function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down', { signal });
    setTimeout(() => {
        logger.error('Shutdown timed out, exiting');
        process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();

    metricsServer.close();
    server.close(async () => {
        await sequelize.close().catch(() => {});
        await redis.quit().catch(() => {});
        logger.info('Shutdown complete');
        process.exit(0);
    });
    server.closeIdleConnections();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
