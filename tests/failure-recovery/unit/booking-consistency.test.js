/*
 * Booking consistency — the booking service's status changes, the outbox, and the
 * booking-first seat reservation, run against in-memory fakes of the database, the outbox
 * and the Flights Service.
 *
 * The fake transaction snapshots the store and restores it if the callback throws, and
 * refuses to nest, which is how a self-deadlock (cancelling a booking while still holding
 * its row lock) would show up here.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks, servicePath, createRecordingLogger } = require('../helpers/load-with-mocks');

function fakeDatabase() {
    const db = {
        bookings: new Map(),
        outbox: [],
        nextId: 1,
        openTransactions: 0,
        failGetForUpdate: new Set(),
    };

    db.sequelize = {
        async transaction(fn) {
            if (db.openTransactions > 0) throw new Error('nested transaction: would deadlock on the row lock');
            const snapshot = {
                bookings: new Map([...db.bookings].map(([id, b]) => [id, { ...b }])),
                outbox: db.outbox.map((e) => ({ ...e })),
            };
            db.openTransactions++;
            try {
                return await fn({ LOCK: { UPDATE: 'UPDATE' } });
            } catch (err) {
                db.bookings = snapshot.bookings;
                db.outbox = snapshot.outbox;
                throw err;
            } finally {
                db.openTransactions--;
            }
        },
    };

    db.addBooking = (fields) => {
        const createdAt = fields.createdAt || new Date();
        const booking = {
            id: db.nextId++, flightId: 3, userId: 1, status: 'initiated', totalCost: 9000,
            noOfSeats: 2, seatClass: 'economy', createdAt,
            expiresAt: new Date(createdAt.getTime() + 10 * 60 * 1000), ...fields,
        };
        db.bookings.set(booking.id, booking);
        return booking;
    };

    return db;
}

function load({ flightClient } = {}) {
    const db = fakeDatabase();
    const logger = createRecordingLogger();
    const published = [];

    const AppErrorPath = servicePath('Booking-service/src/utils/errors/app-error.js');
    class BookingRepository {
        async create(data) {
            assert.ok(data.expiresAt instanceof Date, 'a booking is created with its payment deadline');
            return db.addBooking({ ...data, createdAt: new Date() });
        }
        async get(id) {
            const b = db.bookings.get(Number(id));
            if (!b) { const AppError = require(AppErrorPath); throw new AppError('Not able to find a resource', 404); }
            return { ...b };
        }
        async getForUpdate(id, transaction) {
            assert.ok(transaction, 'getForUpdate must run inside a transaction');
            if (db.failGetForUpdate.has(Number(id))) throw new Error('Deadlock found when trying to get lock');
            return this.get(id);
        }
        async update(data, id) {
            Object.assign(db.bookings.get(Number(id)), data);
        }
        async getOldBookings(now) {
            return [...db.bookings.values()].filter((b) => b.status === 'initiated' && b.expiresAt < now);
        }
    }

    const Outbox = {
        async enqueue(queue, payload, transaction) {
            assert.ok(transaction, 'events must be written inside the status-change transaction');
            const event = { id: db.outbox.length + 1, queue, payload, status: 'pending' };
            db.outbox.push(event);
            return event;
        },
        async publishNow(event) {
            assert.equal(db.openTransactions, 0, 'publish only after commit');
            published.push(event);
            return true;
        },
    };

    const client = flightClient || fakeFlightClient();
    const axios = { create: () => client };

    const BookingService = loadWithMocks('Booking-service', 'src/services/booking-service.js', [
        ['axios', axios],
        [servicePath('Booking-service/src/repositories/index.js'), { BookingRepository }],
        [servicePath('Booking-service/src/config/index.js'), { ServerConfig: { FLIGHT_SERVICE: 'http://flights' }, Logger: logger }],
        [servicePath('Booking-service/src/models/index.js'), db],
        [servicePath('Booking-service/src/services/outbox-service.js'), Outbox],
    ]);
    return { BookingService, db, published, logger, client };
}

function httpError(status, explanation) {
    const err = new Error(`Request failed with status code ${status}`);
    err.response = { status, data: { error: { explanation } } };
    return err;
}

function timeoutError() {
    const err = new Error('timeout of 5000ms exceeded');
    err.code = 'ECONNABORTED';
    return err;
}

// Flights Service stand-in: one cabin with `available` seats; patch() can be scripted per call
function fakeFlightClient({ available = 10, price = 4500, patchResults = [] } = {}) {
    const calls = { get: [], patch: [] };
    return {
        calls,
        interceptors: { request: { use() {} } },
        async get(url) {
            calls.get.push(url);
            if (url.endsWith('/404')) throw httpError(404, 'not found');
            return { data: { data: { FlightClasses: [{ seatClass: 'economy', price, totalSeats: available }] } } };
        },
        async patch(url, body) {
            calls.patch.push({ url, body });
            const next = patchResults.shift();
            if (next instanceof Error) throw next;
            return { data: { data: { replayed: false } } };
        },
    };
}

const statusOf = (db, id) => db.bookings.get(id).status;
const queued = (db, queue) => db.outbox.filter((e) => e.queue === queue);

describe('makePayment', () => {
    it('books the booking and writes booking.confirmed to the outbox in the same transaction', async () => {
        const { BookingService, db, published } = load();
        const b = db.addBooking({});

        await BookingService.makePayment({ bookingId: b.id, userId: '1', email: 'a@example.com', totalCost: 9000 });

        assert.equal(statusOf(db, b.id), 'booked');
        const [event] = queued(db, 'booking.confirmed');
        assert.deepEqual(event.payload, {
            bookingId: b.id, userId: 1, email: 'a@example.com', flightId: 3, totalCost: 9000, seatClass: 'economy', noOfSeats: 2,
        });
        assert.equal(published.length, 1);
    });

    it('does not publish a second confirmation for an already booked booking (new Idempotency-Key)', async () => {
        const { BookingService, db, published } = load();
        const b = db.addBooking({ status: 'booked' });

        await BookingService.makePayment({ bookingId: b.id, userId: '1', email: 'a@example.com', totalCost: 9000 });

        assert.equal(statusOf(db, b.id), 'booked');
        assert.equal(db.outbox.length, 0);
        assert.equal(published.length, 0);
    });

    it('cancels an expired booking after releasing its row lock, then returns 400', async () => {
        const { BookingService, db } = load();
        const b = db.addBooking({ createdAt: new Date(Date.now() - 11 * 60 * 1000) });

        await assert.rejects(
            BookingService.makePayment({ bookingId: b.id, userId: '1', email: 'a@example.com', totalCost: 9000 }),
            (err) => err.statusCode === 400 && /expired/.test(err.message)
        );
        assert.equal(statusOf(db, b.id), 'cancelled');
        assert.equal(queued(db, 'seat.restoration').length, 1);
        assert.equal(queued(db, 'booking.confirmed').length, 0);
    });

    it('rejects another user\'s booking without changing it', async () => {
        const { BookingService, db } = load();
        const b = db.addBooking({ createdAt: new Date(Date.now() - 11 * 60 * 1000) });

        await assert.rejects(
            BookingService.makePayment({ bookingId: b.id, userId: '2', email: 'x@example.com', totalCost: 9000 }),
            /user corresponding to the booking/
        );
        assert.equal(statusOf(db, b.id), 'initiated', 'a stranger cannot trigger the expiry cancel');
        assert.equal(db.outbox.length, 0);
    });

    it('rejects a wrong amount and a cancelled booking', async () => {
        const { BookingService, db } = load();
        const b = db.addBooking({});
        const c = db.addBooking({ status: 'cancelled' });

        await assert.rejects(BookingService.makePayment({ bookingId: b.id, userId: '1', totalCost: 1 }), /amount/);
        await assert.rejects(BookingService.makePayment({ bookingId: c.id, userId: '1', totalCost: 9000 }), /expired/);
        assert.equal(statusOf(db, b.id), 'initiated');
        assert.equal(db.outbox.length, 0);
    });
});

describe('cancellation', () => {
    it('cancelBooking is idempotent: one seat.restoration however many times it runs', async () => {
        const { BookingService, db } = load();
        const b = db.addBooking({});

        assert.equal(await BookingService.cancelBooking(b.id), true);
        assert.equal(await BookingService.cancelBooking(b.id), false);

        const events = queued(db, 'seat.restoration');
        assert.equal(events.length, 1);
        assert.deepEqual(events[0].payload, { bookingId: b.id, flightId: 3, seats: 2, seatClass: 'economy' });
    });

    it('the expiry cron does not cancel (or restore seats for) a booking that was paid meanwhile', async () => {
        const { BookingService, db } = load();
        const b = db.addBooking({ status: 'booked', createdAt: new Date(Date.now() - 11 * 60 * 1000) });

        assert.equal(await BookingService.cancelExpiredBooking(b.id), false);
        assert.equal(statusOf(db, b.id), 'booked');
        assert.equal(db.outbox.length, 0);
    });

    it('the expiry cron cancels each expired booking and keeps going when one fails', async () => {
        const { BookingService, db } = load();
        const old = new Date(Date.now() - 11 * 60 * 1000);
        const a = db.addBooking({ createdAt: old });
        const b = db.addBooking({ createdAt: old });
        const c = db.addBooking({ createdAt: old });
        const fresh = db.addBooking({});
        db.failGetForUpdate.add(b.id);

        const cancelled = await BookingService.cancelOldBookings();

        assert.equal(cancelled, 2);
        assert.equal(statusOf(db, a.id), 'cancelled');
        assert.equal(statusOf(db, b.id), 'initiated', 'the failed one is left for the next run');
        assert.equal(statusOf(db, c.id), 'cancelled');
        assert.equal(statusOf(db, fresh.id), 'initiated');
        assert.deepEqual(queued(db, 'seat.restoration').map((e) => e.payload.bookingId), [a.id, c.id]);
    });
});

describe('createBooking (booking first, then seats)', () => {
    for (const noofSeats of [0, -1, 1.5, '2abc', 10]) {
        it(`rejects noofSeats=${JSON.stringify(noofSeats)} before calling the Flights Service`, async () => {
            const { BookingService, db, client } = load();
            await assert.rejects(
                BookingService.createBooking({ flightId: 3, noofSeats, userId: '1' }),
                (err) => err.statusCode === 400
            );
            assert.equal(client.calls.get.length, 0);
            assert.equal(db.bookings.size, 0);
        });
    }

    it('rejects an unknown seat class', async () => {
        const { BookingService } = load();
        await assert.rejects(
            BookingService.createBooking({ flightId: 3, noofSeats: 1, seatClass: 'cargo', userId: '1' }),
            (err) => err.statusCode === 400
        );
    });

    it('commits the booking first, then reserves seats under its ID', async () => {
        const { BookingService, db, client } = load();

        const booking = await BookingService.createBooking({ flightId: 3, noofSeats: 2, userId: '1' });

        assert.equal(statusOf(db, booking.id), 'initiated');
        assert.equal(booking.totalCost, 9000);
        assert.deepEqual(client.calls.patch[0].body, { bookingId: booking.id, seats: 2, seatClass: 'economy' });
        assert.equal(db.outbox.length, 0);
    });

    it('cancels the booking and returns 400 when the Flights Service says sold out', async () => {
        const client = fakeFlightClient({ patchResults: [httpError(400, 'Not enough seats available')] });
        const { BookingService, db } = load({ flightClient: client });

        await assert.rejects(
            BookingService.createBooking({ flightId: 3, noofSeats: 2, userId: '1' }),
            (err) => err.statusCode === 400 && /Not enough seats/.test(err.message)
        );
        const [booking] = db.bookings.values();
        assert.equal(booking.status, 'cancelled');
        assert.equal(client.calls.patch.length, 1, 'a definite no is not retried');
        assert.equal(queued(db, 'seat.restoration').length, 1, 'a release is published; Flights ignores it if no seats were taken');
    });

    it('retries a timed-out reservation once, and keeps the booking if the retry succeeds', async () => {
        const client = fakeFlightClient({ patchResults: [timeoutError()] });
        const { BookingService, db } = load({ flightClient: client });

        const booking = await BookingService.createBooking({ flightId: 3, noofSeats: 1, userId: '1' });

        assert.equal(client.calls.patch.length, 2);
        assert.equal(statusOf(db, booking.id), 'initiated');
    });

    it('cancels and returns 503 when the reservation outcome stays unknown', async () => {
        const client = fakeFlightClient({ patchResults: [timeoutError(), timeoutError()] });
        const { BookingService, db } = load({ flightClient: client });

        await assert.rejects(
            BookingService.createBooking({ flightId: 3, noofSeats: 1, userId: '1' }),
            (err) => err.statusCode === 503
        );
        const [booking] = db.bookings.values();
        assert.equal(booking.status, 'cancelled');
        assert.equal(queued(db, 'seat.restoration').length, 1, 'seats are released in case the timed-out call took them');
    });

    it('returns 404 for an unknown flight without creating a booking', async () => {
        const { BookingService, db } = load();
        await assert.rejects(
            BookingService.createBooking({ flightId: 404, noofSeats: 1, userId: '1' }),
            (err) => err.statusCode === 404
        );
        assert.equal(db.bookings.size, 0);
    });
});

describe('outbox relay', () => {
    function loadOutbox({ failQueue } = {}) {
        const rows = [];
        const publishes = [];
        const requestContext = require(servicePath('Booking-service/src/utils/request-context.js'));
        const { getRequestId } = requestContext;

        const OutboxEvent = {
            async create(data) { const row = { id: rows.length + 1, attempts: 0, createdAt: new Date(0), ...data }; rows.push(row); return row; },
            async update(data, { where }) {
                for (const row of rows.filter((r) => r.id === where.id && (!where.status || r.status === where.status))) {
                    for (const [k, v] of Object.entries(data)) row[k] = v?.val === 'attempts + 1' ? row.attempts + 1 : v;
                }
            },
            async findAll({ where }) {
                return rows.filter((r) => where.id.includes(r.id)).map((r) => Object.assign(r, { save: async () => {} }));
            },
        };
        const db = {
            OutboxEvent,
            sequelize: {
                literal: (val) => ({ val }),
                async transaction(fn) { return fn({}); },
                async query() { return rows.filter((r) => r.status === 'pending').map((r) => ({ id: r.id })); },
            },
        };
        const RabbitMQ = {
            async publishConfirmed(queue, payload, headers) {
                publishes.push({ queue, payload, headers, requestIdInContext: getRequestId() });
                if (queue === failQueue) throw new Error('RabbitMQ channel not initialized');
            },
        };
        const Outbox = loadWithMocks('Booking-service', 'src/services/outbox-service.js', [
            [servicePath('Booking-service/src/models/index.js'), db],
            [servicePath('Booking-service/src/config/index.js'), { RabbitMQ, Logger: createRecordingLogger() }],
            [servicePath('Booking-service/src/utils/request-context.js'), requestContext],
        ]);
        return { Outbox, rows, publishes, requestContext };
    }

    it('publishNow marks the event sent once RabbitMQ confirms it', async () => {
        const { Outbox, rows } = loadOutbox();
        const event = await Outbox.enqueue('booking.confirmed', { bookingId: 1 }, {});

        assert.equal(await Outbox.publishNow(event), true);
        assert.equal(rows[0].status, 'sent');
    });

    it('publishNow leaves the event pending (and does not throw) when RabbitMQ is down', async () => {
        const { Outbox, rows } = loadOutbox({ failQueue: 'seat.restoration' });
        const event = await Outbox.enqueue('seat.restoration', { bookingId: 2 }, {});

        assert.equal(await Outbox.publishNow(event), false);
        assert.equal(rows[0].status, 'pending');
        assert.equal(rows[0].attempts, 1);
        assert.match(rows[0].lastError, /not initialized/);
    });

    it('the relay sends pending events in order under their original request ID, and stops at the first failure', async () => {
        const { Outbox, rows, publishes, requestContext } = loadOutbox({ failQueue: 'seat.restoration' });
        const { runWithRequestId } = requestContext;
        await runWithRequestId('req-pay', () => Outbox.enqueue('booking.confirmed', { bookingId: 1 }, {}));
        await Outbox.enqueue('seat.restoration', { bookingId: 2 }, {});
        await Outbox.enqueue('booking.confirmed', { bookingId: 3 }, {});

        const sent = await Outbox.relayPending();

        assert.equal(sent, 1);
        assert.deepEqual(rows.map((r) => r.status), ['sent', 'pending', 'pending']);
        assert.equal(rows[1].attempts, 1);
        assert.equal(publishes[0].requestIdInContext, 'req-pay');
        assert.equal(publishes[0].headers['x-request-id'], 'req-pay');
        assert.equal(publishes.length, 2, 'stops after the failed publish instead of hammering a dead broker');
    });
});
