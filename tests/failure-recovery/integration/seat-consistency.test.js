/*
 * Seat inventory consistency against the real stack: concurrent bookings for the last seats,
 * duplicate and malformed restoration messages, and a cancellation made while RabbitMQ is down.
 *
 * Uses one premium-economy cabin whose seat count the test sets directly in MySQL, so the
 * numbers are exact. These tests stop and restart RabbitMQ. Run them against a local stack only.
 *
 * Requires: docker compose up -d --build
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const stack = require('../helpers/stack');

const TIMEOUT = { timeout: 300000 };
const SEATS = 3;
const BUYERS = 10;

describe('seat consistency (integration)', () => {
    let flight;
    let stackWasUp = false;
    const winners = [];  // { user, booking } that got a seat

    const seats = () => stack.getSeats(flight.flightId, flight.seatClass);
    const cabinWhere = () => `flightId = ${Number(flight.flightId)} AND seatClass = '${flight.seatClass}'`;

    // capacity - totalSeats must equal the seats still held in the reservation ledger
    function auditCabin() {
        const [[capacity, available]] = stack.mysqlQuery(
            `SELECT capacity, totalSeats FROM FLIGHTS.FlightClasses WHERE ${cabinWhere()}`);
        const [[held]] = stack.mysqlQuery(
            `SELECT COALESCE(SUM(seats), 0) FROM FLIGHTS.SeatReservations WHERE ${cabinWhere()} AND status = 'held'`);
        return { capacity: Number(capacity), available: Number(available), held: Number(held) };
    }

    before(async () => {
        await stack.assertStackIsUp();
        stackWasUp = true;
        // A cabin no earlier run has touched, so the ledger audit only sees this test's bookings
        const [[flightId]] = stack.mysqlQuery(`
            SELECT fc.flightId FROM FLIGHTS.FlightClasses fc
            JOIN FLIGHTS.Flights f ON f.id = fc.flightId
            LEFT JOIN FLIGHTS.SeatReservations r ON r.flightId = fc.flightId AND r.seatClass = fc.seatClass
            WHERE fc.seatClass = 'premium-economy' AND f.departureTime > NOW() + INTERVAL 1 DAY AND r.bookingId IS NULL
            ORDER BY RAND() LIMIT 1`);
        flight = { flightId: Number(flightId), seatClass: 'premium-economy' };
        stack.mysqlQuery(`UPDATE FLIGHTS.FlightClasses SET totalSeats = ${SEATS}, capacity = ${SEATS} WHERE ${cabinWhere()}`);
    });

    after(() => {
        if (stackWasUp) stack.compose('start', 'rabbitmq');
    });

    it(`lets exactly ${SEATS} of ${BUYERS} concurrent buyers have the last ${SEATS} seats, never going negative`, TIMEOUT, async () => {
        const users = [];
        for (let i = 0; i < BUYERS; i++) users.push(await stack.registerUser());

        const results = await Promise.all(users.map((user) => stack.gateway('POST', '/api/v1/booking', {
            token: user.token,
            body: { flightId: flight.flightId, noofSeats: 1, seatClass: flight.seatClass },
            headers: { 'Idempotency-Key': randomUUID() },
        }).then((res) => ({ user, res }))));

        const statuses = results.map((r) => r.res.status);
        assert.equal(statuses.filter((s) => s === 200).length, SEATS, `statuses: ${statuses}`);
        assert.equal(statuses.filter((s) => s === 400).length, BUYERS - SEATS, `statuses: ${statuses}`);
        for (const r of results.filter((x) => x.res.status === 200)) winners.push({ user: r.user, booking: r.res.body.data });

        assert.equal(await seats(), 0);
        assert.deepEqual(auditCabin(), { capacity: SEATS, available: 0, held: SEATS });
    });

    it('gives a cancelled booking\'s seat back once, even when the restoration is delivered twice', TIMEOUT, async () => {
        const { user, booking } = winners[0];
        const cancel = await stack.gateway('POST', '/api/v1/booking/cancel', { token: user.token, body: { bookingId: booking.id } });
        assert.equal(cancel.status, 200);
        await stack.waitFor(async () => await seats() === 1, { timeoutMs: 60000, intervalMs: 1000, description: 'seat restored' });

        // Redeliver the same event, as a crash before ack or a cron/cancel race would
        await stack.publishRaw('seat.restoration',
            { bookingId: booking.id, flightId: flight.flightId, seats: 1, seatClass: flight.seatClass },
            { 'x-request-id': `duplicate-${randomUUID()}` });
        await stack.waitFor(async () => (await stack.queueStats('seat.restoration')).ready === 0,
            { timeoutMs: 30000, intervalMs: 1000, description: 'duplicate consumed' });
        await new Promise((resolve) => setTimeout(resolve, 2000));

        assert.equal(await seats(), 1, 'the duplicate must not add a second seat');
        assert.deepEqual(auditCabin(), { capacity: SEATS, available: 1, held: SEATS - 1 });
    });

    it('dead-letters a malformed restoration message instead of redelivering it forever', TIMEOUT, async () => {
        const deadBefore = (await stack.queueStats('seat.restoration.dead')).ready;

        await stack.publishRaw('seat.restoration', '{not json');

        await stack.waitFor(async () => (await stack.queueStats('seat.restoration.dead')).ready === deadBefore + 1,
            { timeoutMs: 30000, intervalMs: 1000, description: 'poison message in seat.restoration.dead' });
        assert.equal((await stack.queueStats('seat.restoration')).ready, 0);
    });

    it('delivers a seat restoration from a cancellation made while RabbitMQ was down (outbox)', TIMEOUT, async () => {
        const { user, booking } = winners[1];
        const before = await seats();

        stack.stopService('rabbitmq');
        try {
            const cancel = await stack.gateway('POST', '/api/v1/booking/cancel', { token: user.token, body: { bookingId: booking.id } });
            assert.equal(cancel.status, 200, 'cancelling must not depend on RabbitMQ');

            const pending = stack.mysqlQuery(
                `SELECT status FROM bookings_db.OutboxEvents WHERE queue = 'seat.restoration' AND JSON_EXTRACT(payload, '$.bookingId') = ${Number(booking.id)}`);
            assert.deepEqual(pending, [['pending']], 'the event waits in the outbox');
            assert.equal(await seats(), before);
        } finally {
            stack.startService('rabbitmq');
        }

        await stack.waitFor(async () => {
            try { return await seats() === before + 1; } catch { return false; }
        }, { timeoutMs: 120000, intervalMs: 2000, description: 'outbox relay to publish after RabbitMQ is back' });

        const sent = stack.mysqlQuery(
            `SELECT status FROM bookings_db.OutboxEvents WHERE queue = 'seat.restoration' AND JSON_EXTRACT(payload, '$.bookingId') = ${Number(booking.id)}`);
        assert.deepEqual(sent, [['sent']]);
        assert.deepEqual(auditCabin(), { capacity: SEATS, available: 2, held: SEATS - 2 });
    });
});
