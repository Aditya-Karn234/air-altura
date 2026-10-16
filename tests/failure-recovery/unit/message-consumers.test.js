/*
 * RabbitMQ message processing — how each consumer acks, retries or discards messages
 * when its downstream dependency fails, and whether the request ID survives the hop.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks, servicePath, createRecordingLogger } = require('../helpers/load-with-mocks');

function fakeChannel({ sendFails = false } = {}) {
    const acks = [];
    const nacks = [];
    const sent = [];
    return {
        acks,
        nacks,
        sent,
        ack: (msg) => acks.push(msg),
        nack: (msg, allUpTo, requeue) => nacks.push({ msg, requeue }),
        sendToQueue: (queue, content, options) => {
            if (sendFails) throw new Error('Channel closed');
            sent.push({ queue, payload: content.toString(), headers: options.headers, persistent: options.persistent });
            return true;
        },
    };
}

function message(payload, { requestId, redelivered = false, attempt } = {}) {
    const content = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
    const headers = {};
    if (requestId) headers['x-request-id'] = requestId;
    if (attempt) headers['x-attempt'] = attempt;
    return {
        content,
        fields: { redelivered },
        properties: { headers, contentType: 'application/json' },
    };
}

describe('seat.restoration consumer (Flights Service)', () => {
    function load(releaseSeats) {
        const { getRequestId } = require(servicePath('Flights-Service/src/utils/request-context.js'));
        const logger = createRecordingLogger(getRequestId);
        const { handleSeatRestoration } = loadWithMocks('Flights-Service', 'src/subscribers/seat-restoration.js', [
            [servicePath('Flights-Service/src/config/index.js'), { RabbitMQ: {}, Logger: logger }],
            [servicePath('Flights-Service/src/services/index.js'), { FlightService: { releaseSeats } }],
            [servicePath('Flights-Service/src/utils/request-context.js'), require(servicePath('Flights-Service/src/utils/request-context.js'))],
        ]);
        // Same module instance the subscriber loaded, so instanceof checks line up
        const AppError = require(servicePath('Flights-Service/src/utils/errors/app-error.js'));
        return { handleSeatRestoration, logger, AppError };
    }

    const event = { bookingId: 7, flightId: 3, seats: 2, seatClass: 'economy' };

    it('releases the booking\'s seats and acks', async () => {
        const calls = [];
        const { handleSeatRestoration } = load(async (data) => { calls.push(data); return { restored: true }; });
        const channel = fakeChannel();

        await handleSeatRestoration(channel, message(event));

        assert.deepEqual(calls, [event]);
        assert.equal(channel.acks.length, 1);
        assert.equal(channel.nacks.length, 0);
        assert.equal(channel.sent.length, 0);
    });

    it('acks a duplicate that the ledger says was already released', async () => {
        const { handleSeatRestoration, logger } = load(async () => ({ restored: false, reason: 'already_released' }));
        const channel = fakeChannel();

        await handleSeatRestoration(channel, message(event, { redelivered: true }));

        assert.equal(channel.acks.length, 1);
        assert.ok(logger.records.some((r) => r.message === 'Seat restoration skipped' && r.meta.reason === 'already_released'));
    });

    it('sends the message to a delay queue when the database is down, and succeeds when it comes back', async () => {
        let dbUp = false;
        const restored = [];
        const { handleSeatRestoration } = load(async (data) => {
            if (!dbUp) throw new Error('ConnectionRefusedError: connect ECONNREFUSED mysql:3306');
            restored.push(data);
            return { restored: true };
        });
        const channel = fakeChannel();

        await handleSeatRestoration(channel, message(event, { requestId: 'req-1' }));
        assert.equal(channel.nacks.length, 0, 'no tight requeue loop');
        assert.equal(channel.acks.length, 1, 'the original is acked once a copy is parked for retry');
        assert.equal(channel.sent[0].queue, 'seat.restoration.retry.1');
        assert.equal(channel.sent[0].headers['x-attempt'], 1);
        assert.equal(channel.sent[0].headers['x-request-id'], 'req-1', 'retries keep the original request ID');
        assert.equal(channel.sent[0].persistent, true);

        // The delay queue dead-letters the copy back to seat.restoration
        dbUp = true;
        await handleSeatRestoration(channel, message(event, { attempt: 1 }));
        assert.equal(restored.length, 1);
        assert.equal(channel.acks.length, 2);
    });

    it('backs off further on each attempt, reusing the longest delay', async () => {
        const { handleSeatRestoration } = load(async () => { throw new Error('ECONNREFUSED'); });
        const channel = fakeChannel();

        await handleSeatRestoration(channel, message(event, { attempt: 1 }));
        await handleSeatRestoration(channel, message(event, { attempt: 5 }));

        assert.deepEqual(channel.sent.map((s) => s.queue), ['seat.restoration.retry.2', 'seat.restoration.retry.3']);
    });

    it('dead-letters a message once it runs out of attempts', async () => {
        const { handleSeatRestoration } = load(async () => { throw new Error('ECONNREFUSED'); });
        const channel = fakeChannel();

        await handleSeatRestoration(channel, message(event, { attempt: 20 }));

        assert.equal(channel.sent[0].queue, 'seat.restoration.dead');
        assert.equal(channel.acks.length, 1);
    });

    it('dead-letters malformed JSON instead of redelivering it forever', async () => {
        const { handleSeatRestoration } = load(async () => assert.fail('must not touch seats'));
        const channel = fakeChannel();

        await handleSeatRestoration(channel, message('{not json'));

        assert.equal(channel.sent[0].queue, 'seat.restoration.dead');
        assert.match(channel.sent[0].headers['x-last-error'], /not valid JSON/);
        assert.equal(channel.acks.length, 1);
    });

    it('dead-letters an event without a cabin (the legacy Flights.totalSeats fallback is gone)', async () => {
        const { handleSeatRestoration } = load(async () => assert.fail('must not touch seats'));
        const channel = fakeChannel();

        await handleSeatRestoration(channel, message({ bookingId: 7, flightId: 3, seats: 2 }));

        assert.equal(channel.sent[0].queue, 'seat.restoration.dead');
    });

    it('dead-letters an event whose cabin no longer exists', async () => {
        let AppErrorClass;
        const loaded = load(async () => { throw new AppErrorClass('No economy class found for flight 3', 404); });
        AppErrorClass = loaded.AppError;
        const channel = fakeChannel();

        await loaded.handleSeatRestoration(channel, message(event));

        assert.equal(channel.sent[0].queue, 'seat.restoration.dead');
    });

    it('leaves the message with RabbitMQ if the retry copy cannot be sent', async () => {
        const { handleSeatRestoration } = load(async () => { throw new Error('ECONNREFUSED'); });
        const channel = fakeChannel({ sendFails: true });

        await handleSeatRestoration(channel, message(event));

        assert.deepEqual(channel.nacks.map((n) => n.requeue), [true]);
        assert.equal(channel.acks.length, 0);
    });

    it('logs under the request ID carried in the message headers', async () => {
        const { handleSeatRestoration, logger } = load(async () => ({ restored: true }));

        await handleSeatRestoration(fakeChannel(), message(event, { requestId: 'req-from-booking' }));

        assert.ok(logger.records.length > 0);
        for (const record of logger.records) assert.equal(record.requestId, 'req-from-booking');
    });

    it('generates a request ID for messages published before IDs existed', async () => {
        const { handleSeatRestoration, logger } = load(async () => ({ restored: true }));

        await handleSeatRestoration(fakeChannel(), message(event));

        assert.match(logger.records[0].requestId, /^[0-9a-f-]{36}$/);
    });
});

describe('booking.confirmed consumer (Notifications Service)', () => {
    function load(sendEmail) {
        const requestContext = require(servicePath('Notifications-Service/src/utils/request-context.js'));
        const logger = createRecordingLogger(requestContext.getRequestId);
        const sends = [];
        class Resend {
            constructor() {
                this.emails = {
                    send: async (email, options) => {
                        sends.push({ email, options });
                        return sendEmail(email, options);
                    },
                };
            }
        }
        const mod = loadWithMocks('Notifications-Service', 'src/subscribers/booking-confirmed.js', [
            ['resend', { Resend }],
            [servicePath('Notifications-Service/src/config/index.js'), {
                ServerConfig: { RESEND_API_KEY: 're_test', FROM_EMAIL: 'test@example.com' },
                RabbitMQ: {},
                Logger: logger,
            }],
            [servicePath('Notifications-Service/src/utils/request-context.js'), requestContext],
        ]);
        return { ...mod, logger, sends };
    }

    const event = { bookingId: 9, userId: 1, email: 'user@example.com', flightId: 3, totalCost: 4500, seatClass: 'business', noOfSeats: 2 };
    const ok = async () => ({ data: { id: 'e1' }, error: null });
    const resendError = (name, statusCode, message = name) => async () => ({ data: null, error: { name, statusCode, message } });

    it('sends the email with a per-booking idempotency key, and acks', async () => {
        const { handleBookingConfirmed, sends } = load(ok);
        const channel = fakeChannel();

        await handleBookingConfirmed(channel, message(event));

        assert.equal(sends.length, 1);
        assert.equal(sends[0].email.to, 'user@example.com');
        assert.deepEqual(sends[0].options, { idempotencyKey: 'booking-confirmed/9' },
            'a redelivered or re-published event must not send a second email');
        assert.match(sends[0].email.html, /Business/);
        assert.match(sends[0].email.html, /Seats:<\/strong> 2/);
        assert.equal(channel.acks.length, 1);
        assert.equal(channel.sent.length, 0);
    });

    it('escapes values in the email HTML', async () => {
        const { handleBookingConfirmed, sends } = load(ok);

        await handleBookingConfirmed(fakeChannel(), message({ ...event, bookingId: '<img src=x onerror=alert(1)>' }));

        assert.ok(!sends[0].email.html.includes('<img'));
        assert.match(sends[0].email.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    });

    it('dead-letters a malformed message instead of dropping it', async () => {
        const { handleBookingConfirmed } = load(async () => assert.fail('must not send'));
        const channel = fakeChannel();

        await handleBookingConfirmed(channel, message('{not json'));

        assert.equal(channel.sent[0].queue, 'booking.confirmed.dead');
        assert.equal(channel.acks.length, 1);
        assert.equal(channel.nacks.length, 0);
    });

    it('dead-letters a message with no email address', async () => {
        const { handleBookingConfirmed } = load(async () => assert.fail('must not send'));
        const channel = fakeChannel();

        await handleBookingConfirmed(channel, message({ ...event, email: undefined }));

        assert.equal(channel.sent[0].queue, 'booking.confirmed.dead');
    });

    it('retries a network failure with backoff instead of discarding it', async () => {
        const { handleBookingConfirmed } = load(async () => { throw new Error('fetch failed'); });
        const channel = fakeChannel();

        await handleBookingConfirmed(channel, message(event, { requestId: 'req-pay' }));

        assert.equal(channel.sent[0].queue, 'booking.confirmed.retry.1');
        assert.equal(channel.sent[0].headers['x-attempt'], 1);
        assert.equal(channel.sent[0].headers['x-request-id'], 'req-pay');
        assert.equal(channel.acks.length, 1);
    });

    it('retries rate limits and Resend 5xx / unreachable errors', async () => {
        for (const send of [resendError('rate_limit_exceeded', 429), resendError('internal_server_error', 500), resendError('application_error', null)]) {
            const { handleBookingConfirmed } = load(send);
            const channel = fakeChannel();
            await handleBookingConfirmed(channel, message(event));
            assert.equal(channel.sent[0].queue, 'booking.confirmed.retry.1');
        }
    });

    it('dead-letters permanent Resend errors (bad API key, invalid address) at once', async () => {
        for (const send of [resendError('invalid_api_key', 403, 'API key is invalid'), resendError('validation_error', 422)]) {
            const { handleBookingConfirmed } = load(send);
            const channel = fakeChannel();
            await handleBookingConfirmed(channel, message(event));
            assert.equal(channel.sent[0].queue, 'booking.confirmed.dead');
            assert.match(channel.sent[0].headers['x-last-error'], /invalid_api_key|validation_error/);
        }
    });

    it('dead-letters after the last allowed attempt', async () => {
        const { handleBookingConfirmed } = load(async () => { throw new Error('fetch failed'); });
        const channel = fakeChannel();

        await handleBookingConfirmed(channel, message(event, { attempt: 5 }));

        assert.equal(channel.sent[0].queue, 'booking.confirmed.dead');
    });

    it('logs under the request ID of the payment that published the event', async () => {
        const { handleBookingConfirmed, logger } = load(ok);

        await handleBookingConfirmed(fakeChannel(), message(event, { requestId: 'req-payment-1' }));

        assert.ok(logger.records.length > 0);
        for (const record of logger.records) assert.equal(record.requestId, 'req-payment-1');
    });

    it('does not write the customer\'s email address into the logs or the dead-letter headers', async () => {
        const { handleBookingConfirmed, logger } = load(resendError('validation_error', 422, 'Invalid `to` field: user@example.com'));
        const channel = fakeChannel();

        await handleBookingConfirmed(channel, message(event));

        assert.ok(!JSON.stringify(logger.records).includes('user@example.com'));
        assert.ok(!channel.sent[0].headers['x-last-error'].includes('user@example.com'));
    });
});
