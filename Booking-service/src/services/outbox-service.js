/*
 * Outbox Service
 *
 * Makes "the database changed" and "the event was published" agree.
 *
 *   enqueue(queue, payload, transaction)
 *       Write the event inside the same transaction as the booking change. If the change
 *       commits, the event exists; if it rolls back, so does the event.
 *
 *   publishNow(event)
 *       Called right after commit, so in the normal case the event goes out immediately.
 *       A failure (RabbitMQ down, no confirm) is logged and left for the relay.
 *
 *   relayPending()
 *       Runs every OUTBOX_RELAY_INTERVAL_MS. Publishes pending events older than
 *       OUTBOX_RELAY_GRACE_MS (so it doesn't race publishNow), oldest first, and marks each
 *       one sent only after RabbitMQ confirms it. Rows are claimed with
 *       SELECT ... FOR UPDATE SKIP LOCKED, so several Booking replicas never publish the
 *       same event at the same time.
 *
 * Delivery is at-least-once: if the process dies between the confirm and marking the row
 * sent, the event is published again. Both consumers are idempotent for that reason
 * (seat restoration per bookingId in Flights; the email per bookingId via Resend's
 * idempotency key).
 */

const { QueryTypes, Op } = require('sequelize');
const db = require('../models');
const { RabbitMQ, Logger } = require('../config');
const { REQUEST_ID_HEADER, getRequestId, runWithRequestId } = require('../utils/request-context');
const Metrics = require('../utils/metrics');

const RELAY_INTERVAL_MS = parseInt(process.env.OUTBOX_RELAY_INTERVAL_MS) || 5000;
const RELAY_GRACE_MS = parseInt(process.env.OUTBOX_RELAY_GRACE_MS) || 5000;
const RELAY_BATCH_SIZE = parseInt(process.env.OUTBOX_RELAY_BATCH_SIZE) || 50;
const SENT_RETENTION_DAYS = parseInt(process.env.OUTBOX_SENT_RETENTION_DAYS) || 7;

const CLAIM_PENDING = `
    SELECT id FROM OutboxEvents
    WHERE status = 'pending' AND createdAt < :cutoff
    ORDER BY id
    LIMIT :limit
    FOR UPDATE SKIP LOCKED`;

function OutboxEvent() {
    return db.OutboxEvent;
}

/*
 * enqueue
 * Stores an event in the caller's transaction, stamped with the current request ID so the
 * consumer still logs under the request that caused it, even if the relay sends it later.
 */
async function enqueue(queue, payload, transaction) {
    const requestId = getRequestId();
    return OutboxEvent().create({
        queue,
        payload,
        headers: requestId ? { [REQUEST_ID_HEADER]: requestId } : {},
        status: 'pending',
    }, { transaction });
}

function shortError(err) {
    return String(err?.message || err).slice(0, 1000);
}

/*
 * publishNow
 * Best effort, never throws: the event is already safe in the outbox.
 */
async function publishNow(event) {
    try {
        await RabbitMQ.publishConfirmed(event.queue, event.payload, event.headers || {});
        await OutboxEvent().update(
            { status: 'sent', sentAt: new Date() },
            { where: { id: event.id, status: 'pending' } }
        );
        Logger.info(`Published ${event.queue}`, { outboxId: event.id, bookingId: event.payload?.bookingId });
        return true;
    } catch (err) {
        Metrics.outboxPublishFailures.inc({ queue: event.queue });
        Logger.warn(`Publish of ${event.queue} deferred to the outbox relay`, {
            outboxId: event.id, bookingId: event.payload?.bookingId, err,
        });
        await OutboxEvent().update(
            { attempts: db.sequelize.literal('attempts + 1'), lastError: shortError(err) },
            { where: { id: event.id } }
        ).catch(() => {});
        return false;
    }
}

/*
 * relayPending
 * Publishes one batch of pending events. Stops at the first failure, since RabbitMQ being
 * unreachable will fail the rest too; they are retried on the next tick.
 * Returns the number of events sent.
 */
async function relayPending() {
    return db.sequelize.transaction(async (transaction) => {
        const claimed = await db.sequelize.query(CLAIM_PENDING, {
            replacements: { cutoff: new Date(Date.now() - RELAY_GRACE_MS), limit: RELAY_BATCH_SIZE },
            type: QueryTypes.SELECT,
            transaction,
        });
        if (claimed.length === 0) return 0;

        const events = await OutboxEvent().findAll({
            where: { id: claimed.map((row) => row.id) },
            order: [['id', 'ASC']],
            transaction,
        });

        let sent = 0;
        for (const event of events) {
            const requestId = event.headers?.[REQUEST_ID_HEADER] || `outbox-${event.id}`;
            try {
                await runWithRequestId(requestId, () =>
                    RabbitMQ.publishConfirmed(event.queue, event.payload, event.headers || {}));
                event.status = 'sent';
                event.sentAt = new Date();
                await event.save({ transaction });
                sent++;
                runWithRequestId(requestId, () => Logger.info(`Relayed ${event.queue}`, {
                    outboxId: event.id, bookingId: event.payload?.bookingId, attempts: event.attempts,
                }));
            } catch (err) {
                Metrics.outboxPublishFailures.inc({ queue: event.queue });
                event.attempts += 1;
                event.lastError = shortError(err);
                await event.save({ transaction });
                Logger.warn('Outbox relay could not publish, will retry', {
                    outboxId: event.id, queue: event.queue, attempts: event.attempts, err,
                });
                break;
            }
        }
        return sent;
    });
}

// Sent events are only kept for troubleshooting; they also hold customer emails, so expire them
async function purgeSent() {
    return OutboxEvent().destroy({
        where: {
            status: 'sent',
            sentAt: { [Op.lt]: new Date(Date.now() - SENT_RETENTION_DAYS * 24 * 60 * 60 * 1000) },
        },
        limit: 1000,
    });
}

// All events not yet confirmed by RabbitMQ (metrics)
async function countPending() {
    return OutboxEvent().count({ where: { status: 'pending' } });
}

// Pending events older than a minute — the relay should have sent them (readiness)
async function countStalePending() {
    return OutboxEvent().count({
        where: { status: 'pending', createdAt: { [Op.lt]: new Date(Date.now() - 60 * 1000) } },
    });
}

/*
 * startRelay
 * Schedules relayPending (and an hourly purge). Ticks never overlap. Returns a stop function
 * for graceful shutdown.
 */
function startRelay() {
    let running = false;
    let lastPurge = 0;

    const tick = async () => {
        if (running) return;
        running = true;
        try {
            await runWithRequestId(`outbox-relay-${Date.now()}`, async () => {
                await relayPending();
                if (Date.now() - lastPurge > 60 * 60 * 1000) {
                    lastPurge = Date.now();
                    await purgeSent();
                }
            });
        } catch (err) {
            Logger.error('Outbox relay tick failed', { err });
        } finally {
            running = false;
        }
    };

    const timer = setInterval(tick, RELAY_INTERVAL_MS);
    Logger.info('Outbox relay started', { intervalMs: RELAY_INTERVAL_MS });
    return () => clearInterval(timer);
}

module.exports = { enqueue, publishNow, relayPending, purgeSent, countPending, countStalePending, startRelay };
