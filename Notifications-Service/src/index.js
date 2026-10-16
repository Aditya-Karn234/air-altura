/*
 * Notifications Service — Entry Point
 *
 * An event-driven microservice. It connects to RabbitMQ and listens for events published by
 * other services:
 *
 *   booking.confirmed → send booking confirmation email via Resend
 *
 * Its only HTTP server is a tiny one for health checks (HEALTH_PORT, default 9100, not
 * published): /health is liveness, /ready is 200 only while the RabbitMQ channel is up.
 * Before this the service had no health check at all, so Docker couldn't tell that a consumer
 * had lost its broker connection.
 */

const http = require('node:http');
const { RabbitMQ, Logger } = require('./config');
const { subscribeBookingConfirmed } = require('./subscribers/booking-confirmed');
const Metrics = require('./utils/metrics');

const HEALTH_PORT = parseInt(process.env.HEALTH_PORT) || 9100;
const SHUTDOWN_TIMEOUT_MS = parseInt(process.env.SHUTDOWN_TIMEOUT_MS) || 10000;
let shuttingDown = false;

const healthServer = http.createServer((req, res) => {
    const reply = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
    };
    if (shuttingDown) return reply(503, { status: 'shutting_down' });
    if (req.url === '/health') return reply(200, { status: 'ok' });
    if (req.url === '/ready') {
        const rabbitmq = RabbitMQ.isConnected() ? 'ok' : 'down';
        return reply(rabbitmq === 'ok' ? 200 : 503, { status: rabbitmq === 'ok' ? 'ready' : 'not_ready', checks: { rabbitmq } });
    }
    return reply(404, { message: 'Not found' });
});

Metrics.setCollector('rabbitmq_connected', () => (RabbitMQ.isConnected() ? 1 : 0));
let metricsServer;

async function start() {
    metricsServer = Metrics.startMetricsServer();
    healthServer.listen(HEALTH_PORT, () => Logger.info('Health endpoint listening', { port: HEALTH_PORT }));

    // Register the consumer first: it is attached whenever a channel exists, so a broker that
    // is down at startup delays emails instead of stopping the service.
    await subscribeBookingConfirmed();
    await RabbitMQ.startRabbitMQ();

    Logger.info('Notifications Service running');
}

/*
 * Graceful shutdown: closing the RabbitMQ connection returns any unacked message to the queue,
 * so an email being sent during a deploy is retried by the next instance, not lost.
 */
function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    Logger.info('Shutting down', { signal });
    setTimeout(() => {
        Logger.error('Shutdown timed out, exiting');
        process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();

    healthServer.close();
    metricsServer?.close();
    RabbitMQ.closeRabbitMQ().finally(() => {
        Logger.info('Shutdown complete');
        process.exit(0);
    });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start();
