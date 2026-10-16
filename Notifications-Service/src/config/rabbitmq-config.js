/*
 * RabbitMQ Config — Notifications Service
 *
 * Manages a single shared connection and channel. The booking.confirmed subscriber
 * registers itself with registerConsumer().
 *
 * Queues asserted here (all durable, so messages survive a RabbitMQ restart while this
 * service is down):
 *   - booking.confirmed          published by Booking Service after a successful payment
 *   - booking.confirmed.retry.N  delay queues that feed failed sends back after a backoff
 *   - booking.confirmed.dead     emails that could not be sent; a person resends them
 *
 * Reconnection:
 *   startRabbitMQ() never throws. If the broker is down at startup, or the connection drops
 *   later (heartbeat timeout, broker restart), it retries every RECONNECT_DELAY_MS,
 *   re-asserts the queues and re-runs registered consumers. Re-running the consumers matters:
 *   a new channel has no consumers until they are set up again, so without it the service
 *   would stay up but stop sending emails.
 */

const amqp = require('amqplib');
const Logger = require('./logger-config');
const { RABBITMQ_URL } = require('./server-config');
const { REQUEST_ID_HEADER, getRequestId } = require('../utils/request-context');
const { retryTopology } = require('../utils/message-retry');
const { RETRY_DELAYS_MS: BOOKING_CONFIRMED_RETRY_DELAYS_MS } = require('../utils/retry-delays');

const QUEUES = [
    { name: 'booking.confirmed', options: { durable: true } },
    ...retryTopology('booking.confirmed', BOOKING_CONFIRMED_RETRY_DELAYS_MS),
];
const RECONNECT_DELAY_MS = parseInt(process.env.RABBITMQ_RECONNECT_DELAY_MS) || 5000;

let connection = null;
let channel = null;
let reconnectTimer = null;
let shuttingDown = false;
const consumers = [];

async function connectRabbitMQ() {
    const conn = await amqp.connect(RABBITMQ_URL);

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
 * of throwing. Previously a broker that was down at startup made this service exit.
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
