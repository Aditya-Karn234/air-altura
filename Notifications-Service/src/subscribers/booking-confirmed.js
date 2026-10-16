const { Resend } = require('resend');
const { ServerConfig, RabbitMQ, Logger } = require('../config');
const { REQUEST_ID_HEADER, resolveRequestId, runWithRequestId } = require('../utils/request-context');
const { retryOrDeadLetter, attemptOf } = require('../utils/message-retry');
const { RETRY_DELAYS_MS } = require('../utils/retry-delays');
const Metrics = require('../utils/metrics');

const resend = new Resend(ServerConfig.RESEND_API_KEY);

const QUEUE = 'booking.confirmed';
const MAX_ATTEMPTS = parseInt(process.env.EMAIL_MAX_ATTEMPTS) || 5;
const PREFETCH = parseInt(process.env.NOTIFICATIONS_PREFETCH) || 5;

// Resend errors that a later attempt can fix. Anything else (bad API key, invalid address,
// quota used up) goes straight to booking.confirmed.dead for a person to look at.
const TRANSIENT_RESEND_ERRORS = new Set([
    'rate_limit_exceeded',
    'concurrent_idempotent_requests',
    'application_error',
    'internal_server_error',
]);

class EmailSendError extends Error {
    constructor(resendError) {
        super(resendError.message || 'Unknown Resend error');
        this.name = 'EmailSendError';
        this.code = resendError.name;
        this.statusCode = resendError.statusCode;
        this.transient = TRANSIENT_RESEND_ERRORS.has(resendError.name)
            || resendError.statusCode == null
            || resendError.statusCode >= 500;
    }
}

class InvalidMessageError extends Error {}

function redact(text, email) {
    const value = String(text ?? '');
    return email ? value.split(email).join('[email]') : value;
}

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

const CABIN_LABELS = {
    'economy': 'Economy',
    'premium-economy': 'Premium Economy',
    'business': 'Business',
    'first-class': 'First Class',
};

function renderConfirmation({ bookingId, flightId, totalCost, seatClass, noOfSeats }) {
    const rows = [
        ['Booking ID', bookingId],
        ['Flight ID', flightId],
        seatClass ? ['Cabin', CABIN_LABELS[seatClass] || seatClass] : null,
        noOfSeats ? ['Seats', noOfSeats] : null,
        ['Amount Paid', `₹${totalCost}`],
    ].filter(Boolean);

    // Every value is escaped: the payload comes off a queue, so treat it as untrusted text
    return `
        <h2>Booking Confirmed</h2>
        <p>Hi, your flight booking has been confirmed.</p>
        <ul>
            ${rows.map(([label, value]) => `<li><strong>${label}:</strong> ${escapeHtml(value)}</li>`).join('\n            ')}
        </ul>
        <p>Have a great flight!</p>
    `;
}

/*
 * subscribeBookingConfirmed
 *
 * Consumes messages from the 'booking.confirmed' queue, published (through the Booking
 * Service's outbox) after a successful payment. For each message:
 *
 *  1. Parse and validate { bookingId, email, flightId, totalCost, seatClass?, noOfSeats? }
 *  2. Send the confirmation through Resend with the idempotency key booking-confirmed/<bookingId>,
 *     so a redelivered or re-published event does not send a second email (Resend keeps the
 *     key for 24 hours)
 *  3. ack on success
 *
 * On failure, nothing is silently discarded any more:
 *  - invalid message or a permanent Resend error → booking.confirmed.dead
 *  - network error, rate limit, Resend 5xx       → retried after 10 s, 60 s, then every 5 min,
 *                                                  up to EMAIL_MAX_ATTEMPTS, then dead-lettered
 *
 * prefetch: up to NOTIFICATIONS_PREFETCH sends in flight per instance (default 5).
 */
async function subscribeBookingConfirmed() {
    // registerConsumer runs this on every (re)connect, including a connect that happens later
    await RabbitMQ.registerConsumer(async (channel) => {
        await channel.prefetch(PREFETCH);

        await channel.consume(QUEUE, (msg) => {
            if (!msg) return;
            return handleBookingConfirmed(channel, msg);
        });

        Logger.info('Subscribed to booking.confirmed queue');
    });
}

/*
 * handleBookingConfirmed
 *
 * Processes one message. Runs inside the request ID carried in the message headers,
 * so these logs share an ID with the payment request that published the event.
 */
function handleBookingConfirmed(channel, msg) {
    const requestId = resolveRequestId(msg.properties.headers?.[REQUEST_ID_HEADER]);
    return runWithRequestId(requestId, () => processBookingConfirmed(channel, msg));
}

function parseEvent(msg) {
    let payload;
    try {
        payload = JSON.parse(msg.content.toString());
    } catch {
        throw new InvalidMessageError('message is not valid JSON');
    }
    if (!payload?.email) throw new InvalidMessageError('booking.confirmed has no email');
    if (!payload.bookingId) throw new InvalidMessageError('booking.confirmed has no bookingId');
    return payload;
}

async function processBookingConfirmed(channel, msg) {
    let payload;
    try {
        payload = parseEvent(msg);

        const result = await resend.emails.send({
            from: ServerConfig.FROM_EMAIL,
            to: payload.email,
            subject: 'Your booking is confirmed!',
            html: renderConfirmation(payload),
        }, { idempotencyKey: `booking-confirmed/${payload.bookingId}` });

        // Resend reports API errors in the result instead of throwing
        if (result?.error) throw new EmailSendError(result.error);

        Logger.info('Confirmation email sent', { bookingId: payload.bookingId, attempt: attemptOf(msg) });
        Metrics.emails.inc({ result: 'sent' });
        channel.ack(msg);
    } catch (err) {
        const transient = !(err instanceof InvalidMessageError) && (!(err instanceof EmailSendError) || err.transient);
        // Never log the address — only the booking ID. Provider messages can echo it, so strip it.
        const message = redact(err.message, payload?.email);
        const outcome = retryOrDeadLetter(channel, msg, {
            queue: QUEUE,
            delaysMs: RETRY_DELAYS_MS,
            maxAttempts: MAX_ATTEMPTS,
            permanent: !transient,
            reason: err.code ? `${err.code}: ${message}` : message,
        });
        Metrics.emails.inc({ result: outcome.action.replace('-', '_') });
        Logger.log(outcome.action === 'retry' ? 'warn' : 'error', `Failed to send confirmation email (${outcome.action})`, {
            bookingId: payload?.bookingId,
            attempt: outcome.attempt,
            target: outcome.target,
            err: { name: err.name, code: err.code, statusCode: err.statusCode, message },
        });
    }
}

module.exports = { subscribeBookingConfirmed, handleBookingConfirmed, escapeHtml, renderConfirmation };
