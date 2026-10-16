/*
 * RabbitMQ Config — Booking Service
 *
 * Manages a single shared connection and a confirm channel for the entire service.
 * Events are written to the outbox first (services/outbox-service) and published from there
 * with publishConfirmed(), which resolves only once the broker has accepted the message.
 *
 * Queues asserted here (durable: true = survive RabbitMQ restarts):
 *   - seat.restoration  : consumed by Flights Service to restore seats on cancellation
 *   - booking.confirmed : consumed by Notifications Service to send confirmation emails
 *
 * Why durable queues:
 *   If RabbitMQ restarts, durable queues and persistent messages survive.
 *   Without this, a RabbitMQ crash would lose all pending seat restoration events
 *   and consistency would break.
 *
 * Reconnection:
 *   startRabbitMQ() never throws. If the broker is down at startup, or the connection drops
 *   later, it retries every RECONNECT_DELAY_MS, re-asserts the queues and re-runs registered
 *   consumers. While disconnected, publishing fails; the outbox keeps the event and the relay
 *   publishes it after the reconnect.
 */

const amqp = require('amqplib');
const Logger = require('./logger-config');
const { REQUEST_ID_HEADER, getRequestId } = require('../utils/request-context');

const QUEUES = ['seat.restoration', 'booking.confirmed'];
const RECONNECT_DELAY_MS = parseInt(process.env.RABBITMQ_RECONNECT_DELAY_MS) || 5000;
const CONFIRM_TIMEOUT_MS = parseInt(process.env.RABBITMQ_CONFIRM_TIMEOUT_MS) || 5000;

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
        // Confirm channel: the broker acks every published message, so the outbox only marks
        // an event sent once RabbitMQ has actually taken responsibility for it.
        newChannel = await conn.createConfirmChannel();
        newChannel.on('error', (err) => Logger.error('RabbitMQ channel error', { err }));
        // A channel can close on its own (e.g. protocol error). Close the connection too,
        // so the 'close' handler above rebuilds everything from scratch.
        newChannel.on('close', () => conn.close().catch(() => {}));

        for (const queue of QUEUES) {
            await newChannel.assertQueue(queue, { durable: true });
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
    Logger.info('RabbitMQ connected', { queues: QUEUES });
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
 * of throwing — so a broker that is down at startup can't stop the cron or the outbox relay
 * from being scheduled.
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

// Graceful shutdown: stop reconnecting and close the connection
async function closeRabbitMQ() {
    shuttingDown = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (connection) await connection.close().catch(() => {});
}

function messageOptions(headers) {
    return {
        persistent: true,  // message survives RabbitMQ restart
        contentType: 'application/json',
        headers,
    };
}

/*
 * publish
 *
 * Fire-and-forget: sends a persistent JSON message stamped with the current request ID,
 * so the consumer's logs can be joined with the HTTP request that caused it.
 * Throws while disconnected. Prefer the outbox for anything that must not be lost.
 */
function publish(queue, payload) {
    const requestId = getRequestId();
    return getChannel().sendToQueue(
        queue,
        Buffer.from(JSON.stringify(payload)),
        messageOptions(requestId ? { [REQUEST_ID_HEADER]: requestId } : {})
    );
}

/*
 * publishConfirmed
 *
 * Sends a persistent JSON message and resolves only when the broker confirms it. Rejects if
 * the channel is down, the broker nacks, the channel closes first, or no confirm arrives within
 * CONFIRM_TIMEOUT_MS. Used by the outbox, which keeps the event and retries on rejection.
 */
async function publishConfirmed(queue, payload, headers = {}) {
    const ch = getChannel();
    return new Promise((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`RabbitMQ did not confirm the message within ${CONFIRM_TIMEOUT_MS} ms`)),
            CONFIRM_TIMEOUT_MS
        );
        try {
            ch.sendToQueue(queue, Buffer.from(JSON.stringify(payload)), messageOptions(headers), (err) => {
                clearTimeout(timer);
                if (err) reject(err instanceof Error ? err : new Error('RabbitMQ rejected the message'));
                else resolve();
            });
        } catch (err) {
            clearTimeout(timer);
            reject(err);
        }
    });
}

module.exports = {
    connectRabbitMQ, startRabbitMQ, registerConsumer, getChannel, isConnected, closeRabbitMQ, publish, publishConfirmed,
};
