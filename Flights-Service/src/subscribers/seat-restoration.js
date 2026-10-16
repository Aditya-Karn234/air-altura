/*
 * Seat Restoration Subscriber
 *
 * Listens to the 'seat.restoration' queue. The Booking Service publishes one event whenever a
 * booking is cancelled (by the user, by a late payment, by the expiry cron, or because its
 * seat reservation failed).
 *
 * For each message:
 *  1. Parse and validate { bookingId, flightId, seats, seatClass }
 *  2. FlightService.releaseSeats — idempotent per bookingId (SeatReservations ledger), so a
 *     duplicate delivery, or a cancel racing the cron, cannot give the same seats back twice
 *  3. ack
 *
 * On failure:
 *  - invalid message, or the cabin no longer exists → seat.restoration.dead (permanent; a
 *    person has to look at it)
 *  - anything else (database down, deadlock) → retried after 5 s, 30 s, then every 5 min,
 *    up to MAX_ATTEMPTS, then dead-lettered. Unlike the old requeue-forever, a poison message
 *    can't loop, and a database outage doesn't spin in a tight redelivery loop.
 *
 * Why a queue instead of an HTTP call from Booking: if this service is down, the events
 * wait durably and are applied when it comes back.
 */

const { RabbitMQ, Logger } = require('../config');
const { FlightService } = require('../services');
const AppError = require('../utils/errors/app-error');
const { SEAT_TYPE } = require('../utils/common/enums');
const { REQUEST_ID_HEADER, resolveRequestId, runWithRequestId } = require('../utils/request-context');
const { retryOrDeadLetter, attemptOf } = require('../utils/message-retry');
const Metrics = require('../utils/metrics');
const { RETRY_DELAYS_MS } = require('../utils/retry-delays');

const QUEUE = 'seat.restoration';
const MAX_ATTEMPTS = parseInt(process.env.SEAT_RESTORATION_MAX_ATTEMPTS) || 20;
const PREFETCH = parseInt(process.env.SEAT_RESTORATION_PREFETCH) || 10;

class InvalidMessageError extends Error {}

function parseEvent(message) {
    let event;
    try {
        event = JSON.parse(message.content.toString());
    } catch {
        throw new InvalidMessageError('message is not valid JSON');
    }
    const isPositiveInt = (v) => Number.isInteger(v) && v > 0;
    if (!event || !isPositiveInt(event.bookingId) || !isPositiveInt(event.flightId) || !isPositiveInt(event.seats)) {
        throw new InvalidMessageError('bookingId, flightId and seats must be positive integers');
    }
    if (!Object.values(SEAT_TYPE).includes(event.seatClass)) {
        throw new InvalidMessageError(`seatClass must be one of ${Object.values(SEAT_TYPE).join(', ')}`);
    }
    return event;
}

/*
 * handleSeatRestoration
 *
 * Processes one message. Runs inside the request ID carried in the message headers,
 * so these logs share an ID with the booking request that cancelled the seats.
 */
async function handleSeatRestoration(channel, message) {
    const requestId = resolveRequestId(message.properties.headers?.[REQUEST_ID_HEADER]);

    return runWithRequestId(requestId, async () => {
        let event;
        try {
            event = parseEvent(message);
            const { bookingId, flightId, seats, seatClass } = event;
            Logger.info('Restoring seats', {
                bookingId, flightId, seats, seatClass,
                attempt: attemptOf(message), redelivered: message.fields.redelivered,
            });

            const result = await FlightService.releaseSeats(event);
            Metrics.seatRestorations.inc({ result: result.restored ? 'restored' : 'skipped' });
            if (!result.restored) {
                Logger.info('Seat restoration skipped', { bookingId, reason: result.reason });
            }
            channel.ack(message);
        } catch (error) {
            const permanent = error instanceof InvalidMessageError || error instanceof AppError;
            const outcome = retryOrDeadLetter(channel, message, {
                queue: QUEUE,
                delaysMs: RETRY_DELAYS_MS,
                maxAttempts: MAX_ATTEMPTS,
                permanent,
                reason: error.message,
            });
            Metrics.seatRestorations.inc({ result: outcome.action.replace('-', '_') });
            const level = outcome.action === 'retry' ? 'warn' : 'error';
            Logger.log(level, `Seat restoration failed (${outcome.action})`, {
                bookingId: event?.bookingId, attempt: outcome.attempt, target: outcome.target, err: error,
            });
        }
    });
}

async function subscribeSeatRestoration() {
    // registerConsumer runs this on every (re)connect, including a connect that happens later
    await RabbitMQ.registerConsumer(async (channel) => {
        await channel.prefetch(PREFETCH);
        await channel.consume(QUEUE, (message) => {
            if (!message) return;
            return handleSeatRestoration(channel, message);
        });
        Logger.info('Seat restoration subscriber active');
    });
}

module.exports = subscribeSeatRestoration;
module.exports.handleSeatRestoration = handleSeatRestoration;
