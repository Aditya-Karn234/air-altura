/*
 * RabbitMQ Config — Flights Service
 *
 * Manages a single shared connection and channel for the entire service.
 * The seat restoration subscriber registers itself with registerConsumer().
 *
 * Queues asserted here (all durable):
 *   - seat.restoration          published by Booking Service, consumed here to restore seats
 *   - seat.restoration.retry.N  delay queues that feed failed messages back after a backoff
 *   - seat.restoration.dead     messages that could not be processed (see utils/message-retry)
 *
 * assertQueue is idempotent — safe to call on both publisher and consumer side.
 * Whichever service starts first will create the queue; the other just connects to it.
 *
 * Reconnection:
 *   startRabbitMQ() never throws. If the broker is down at startup, or the connection drops
 *   later (broker restart, network blip), it retries every RECONNECT_DELAY_MS, re-asserts the
 *   queues and re-runs registered consumers, so seat restoration resumes on its own.
 *   Unacked messages are redelivered by RabbitMQ.
 */

const amqp = require('amqplib');
const Logger = require('./logger-config');
const { REQUEST_ID_HEADER, getRequestId } = require('../utils/request-context');
const { retryTopology } = require('../utils/message-retry');
const { RETRY_DELAYS_MS: SEAT_RESTORATION_RETRY_DELAYS_MS } = require('../utils/retry-delays');

const QUEUES = [
    { name: 'seat.restoration', options: { durable: true } },
    ...retryTopology('seat.restoration', SEAT_RESTORATION_RETRY_DELAYS_MS),
];
const RECONNECT_DELAY_MS = parseInt(process.env.RABBITMQ_RECONNECT_DELAY_MS) || 5000;

let connection = null;
let channel = null;
let reconnectTimer = null;
let shuttingDown = false;
const consumers = [];

async function connectRabbitMQ() {
    const conn = await amqp.connect(process.env.RABBITMQ_URL || 'amqp://localhost');

    // Without an 'error' listener, a broker shutdown would crash the process.
    // The 'close' event always follows, and that's where we reconnect.
    conn.on('error', (err) => Logger.error('RabbitMQ connection error', { err }));
    conn.on('close', () => {
        channel = null;
        connection = null;
        if (shuttingDown) return;
        Logger.warn('RabbitMQ connection closed, reconnecting', { delayMs: RECONNECT_DELAY_MS });
        scheduleReconnect();
    });

    let newChannel;
    try {
        newChannel = await conn.createChannel();
        newChannel.on('error', (err) => Logger.error('RabbitMQ channel error', { err }));
        // A channel can close on its own (e.g. protocol error). Close the connection too,
        // so the 'close' handler above rebuilds everything from scratch.
        newChannel.on('close', () => conn.close().catch(() => {}));

        for (const { name, options } of QUEUES) {
            await newChannel.assertQueue(name, options);
        }
        for (const setupConsumer of consumers) {
            await setupConsumer(newChannel);
        }
    } catch (err) {
        // Don't leak a half-initialised connection; its 'close' handler schedules the retry
        conn.close().catch(() => {});
        throw err;
    }

    connection = conn;
    channel = newChannel;
    Logger.info('RabbitMQ connected', { queues: QUEUES.map((q) => q.name) });
    return channel;
}

function scheduleReconnect() {
    if (reconnectTimer || shuttingDown) return;  // 'error' and 'close' can both fire for one failure
    reconnectTimer = setTimeout(async () => {
        reconnectTimer = null;
        try {
            await connectRabbitMQ();
        } catch (err) {
            Logger.error('RabbitMQ reconnect failed', { err });
            scheduleReconnect();
        }
    }, RECONNECT_DELAY_MS);
}

/*
 * startRabbitMQ
 *
 * Connects, and if the broker is not reachable yet, keeps retrying in the background instead
 * of throwing. Use this at startup; consumers registered before or after it are attached as
 * soon as a channel exists.
 */
async function startRabbitMQ() {
    try {
        await connectRabbitMQ();
    } catch (err) {
        Logger.error('RabbitMQ not reachable at startup, retrying', { err, delayMs: RECONNECT_DELAY_MS });
        scheduleReconnect();
    }
}

/*
 * registerConsumer
 *
 * setupConsumer(channel) is run now (if connected) and again after every reconnect,
 * so consumers don't silently stop after a broker restart.
 */
async function registerConsumer(setupConsumer) {
    consumers.push(setupConsumer);
    if (channel) await setupConsumer(channel);
}

function getChannel() {
    if (!channel) throw new Error('RabbitMQ channel not initialized — call connectRabbitMQ first');
    return channel;
}

function isConnected() {
    return channel !== null;
}

// Graceful shutdown: stop reconnecting and close the connection (unacked messages are requeued)
async function closeRabbitMQ() {
    shuttingDown = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (connection) await connection.close().catch(() => {});
}

/*
 * publish
 *
 * Sends a persistent JSON message and stamps it with the current request ID,
 * so the consumer's logs can be joined with the HTTP request that caused it.
 */
function publish(queue, payload) {
    const requestId = getRequestId();
    return getChannel().sendToQueue(queue, Buffer.from(JSON.stringify(payload)), {
        persistent: true,  // message survives RabbitMQ restart
        contentType: 'application/json',
        headers: requestId ? { [REQUEST_ID_HEADER]: requestId } : {},
    });
}

module.exports = {
    QUEUES, connectRabbitMQ, startRabbitMQ, registerConsumer, getChannel, isConnected, closeRabbitMQ, publish,
};
