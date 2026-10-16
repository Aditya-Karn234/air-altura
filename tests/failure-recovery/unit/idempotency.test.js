/*
 * Booking idempotency — failure and retry behaviour of the Idempotency-Key middleware.
 *
 * Runs the real middleware inside a real Express server. Redis (the response cache) and the
 * MySQL-backed key store are replaced by in-memory fakes that can be told to fail. The fake
 * store follows the same claim rules as repositories/idempotency-repository.js.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks, servicePath, createRecordingLogger } = require('../helpers/load-with-mocks');

const express = require(require.resolve('express', { paths: [servicePath('Booking-service')] }));

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeRedis {
    constructor() {
        this.store = new Map();
        this.ttls = new Map();
        this.down = false;            // every command fails, like a lost connection
    }

    async tick() {
        await new Promise((resolve) => setImmediate(resolve));
        if (this.down) throw new Error('connect ECONNREFUSED 127.0.0.1:6379');
    }

    async set(key, value, ...args) {
        await this.tick();
        this.store.set(key, value);
        const ex = args.indexOf('EX');
        if (ex !== -1) this.ttls.set(key, args[ex + 1]);
        return 'OK';
    }

    async get(key) {
        await this.tick();
        return this.store.has(key) ? this.store.get(key) : null;
    }
}

// In-memory stand-in for the IdempotencyKeys table
class FakeKeyStore {
    constructor() {
        this.rows = new Map();
        this.down = false;          // MySQL unreachable
        this.failComplete = false;  // only storing the result fails
    }

    id({ userId, scope, idempotencyKey }) {
        return `${userId}|${scope}|${idempotencyKey}`;
    }

    async tick() {
        await new Promise((resolve) => setImmediate(resolve));
        if (this.down) throw new Error('ConnectionRefusedError: connect ECONNREFUSED mysql:3306');
    }

    async claim({ requestHash, leaseMs, ttlMs, ...ids }) {
        await this.tick();
        const now = Date.now();
        const fresh = { requestHash, status: 'in_progress', lockedUntil: now + leaseMs, expiresAt: now + ttlMs, leaseMs, ttlMs };
        const row = this.rows.get(this.id(ids));
        if (!row) { this.rows.set(this.id(ids), fresh); return { state: 'claimed' }; }
        const expired = row.expiresAt <= now;
        const abandoned = row.status === 'in_progress' && row.lockedUntil <= now;
        if (expired || (abandoned && row.requestHash === requestHash)) { this.rows.set(this.id(ids), fresh); return { state: 'claimed' }; }
        if (row.requestHash !== requestHash) return { state: 'mismatch' };
        if (row.status === 'completed') return { state: 'completed', responseStatus: row.responseStatus, responseBody: row.responseBody };
        return { state: 'in_progress' };
    }

    async complete({ responseStatus, responseBody, ...ids }) {
        await this.tick();
        if (this.failComplete) throw new Error('Lock wait timeout exceeded');
        Object.assign(this.rows.get(this.id(ids)), { status: 'completed', responseStatus, responseBody });
    }

    async release(ids) {
        await this.tick();
        const row = this.rows.get(this.id(ids));
        if (row?.status === 'in_progress') this.rows.delete(this.id(ids));
    }
}

// Stand-in for the payment handler: fails on a wrong amount, otherwise "charges" once per call
function startServer(redis, keys) {
    const logger = createRecordingLogger();
    const idempotency = loadWithMocks('Booking-service', 'src/middlewares/idempotency.js', [
        [servicePath('Booking-service/src/config/index.js'), { RedisClient: redis, Logger: logger }],
        [servicePath('Booking-service/src/repositories/idempotency-repository.js'), keys],
    ]);

    const charges = [];
    const bookings = [];
    const app = express();
    app.use(express.json());
    app.post('/payment', idempotency({ required: true }), async (req, res) => {
        await delay(req.body.delayMs || 0);
        if (req.body.totalCost !== 100) {
            return res.status(400).json({ success: false, message: 'The amount of the payment doesnt match' });
        }
        charges.push({ bookingId: req.body.bookingId, userId: req.headers['x-user-id'] });
        return res.status(200).json({ success: true, data: { bookingId: req.body.bookingId, chargeNo: charges.length } });
    });
    app.post('/booking', idempotency({ required: false }), async (req, res) => {
        await delay(req.body.delayMs || 0);
        bookings.push(req.body);
        return res.status(200).json({ success: true, data: { id: bookings.length } });
    });

    return new Promise((resolve) => {
        const server = app.listen(0, '127.0.0.1', () => {
            const url = `http://127.0.0.1:${server.address().port}`;
            resolve({ url, charges, bookings, logger, close: () => new Promise((r) => server.close(r)) });
        });
    });
}

async function post(url, path, { key, userId = '1', body = {} } = {}) {
    const headers = { 'Content-Type': 'application/json', 'x-user-id': userId };
    if (key) headers['Idempotency-Key'] = key;
    const res = await fetch(`${url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: res.status, cached: res.headers.get('x-request-cached') === 'true', body: await res.json() };
}

const pay = (url, { body = {}, ...opts } = {}) => post(url, '/payment', { ...opts, body: { bookingId: 42, totalCost: 100, ...body } });

describe('payment idempotency middleware', () => {
    let redis;
    let keys;
    let server;

    beforeEach(async () => {
        redis = new FakeRedis();
        keys = new FakeKeyStore();
        server = await startServer(redis, keys);
    });

    afterEach(async () => {
        await server.close();
    });

    it('rejects a payment without an Idempotency-Key', async () => {
        const res = await pay(server.url);
        assert.equal(res.status, 400);
        assert.equal(server.charges.length, 0);
    });

    it('rejects a malformed Idempotency-Key', async () => {
        const res = await pay(server.url, { key: 'bad key with spaces' });
        assert.equal(res.status, 400);
    });

    it('replays the original response when a client retries after a timeout', async () => {
        const first = await pay(server.url, { key: 'retry-1' });
        const retry = await pay(server.url, { key: 'retry-1' });

        assert.equal(first.status, 200);
        assert.equal(retry.status, 200);
        assert.equal(retry.cached, true);
        assert.deepEqual(retry.body, first.body);
        assert.equal(server.charges.length, 1, 'payment must run exactly once');
    });

    it('lets only one of several concurrent duplicates through (double-click)', async () => {
        const results = await Promise.all(
            Array.from({ length: 5 }, () => pay(server.url, { key: 'double-click', body: { delayMs: 100 } }))
        );

        assert.equal(server.charges.length, 1, 'payment must run exactly once');
        assert.equal(results.filter((r) => r.status === 200).length, 1);
        assert.equal(results.filter((r) => r.status === 409).length, 4);

        // Once the first finishes, a retry gets the stored result instead of a 409
        const later = await pay(server.url, { key: 'double-click', body: { delayMs: 100 } });
        assert.equal(later.status, 200);
        assert.equal(later.cached, true);
    });

    it('does not keep a failed payment, so the same key can be retried after fixing it', async () => {
        const failed = await pay(server.url, { key: 'fix-and-retry', body: { totalCost: 99 } });
        assert.equal(failed.status, 400);

        const fixed = await pay(server.url, { key: 'fix-and-retry' });
        assert.equal(fixed.status, 200);
        assert.equal(fixed.cached, false);
        assert.equal(server.charges.length, 1);
    });

    it('refuses a key reused with a different request body (422)', async () => {
        await pay(server.url, { key: 'reused', body: { bookingId: 1 } });
        const other = await pay(server.url, { key: 'reused', body: { bookingId: 2 } });

        assert.equal(other.status, 422);
        assert.equal(server.charges.length, 1);
    });

    it('does not serve one user\'s cached response to another user reusing the key', async () => {
        await pay(server.url, { key: 'shared-key', userId: '1' });
        const other = await pay(server.url, { key: 'shared-key', userId: '2' });

        assert.equal(other.cached, false);
        assert.deepEqual(server.charges.map((c) => c.userId), ['1', '2']);
    });

    it('gives an in-progress claim a short lease, and the stored result 24 h', async () => {
        const pending = pay(server.url, { key: 'lease', body: { delayMs: 50 } });
        await delay(15);
        const row = keys.rows.get('1|POST /payment|lease');
        assert.equal(row.status, 'in_progress');
        assert.equal(row.leaseMs, 60000);
        assert.equal(row.ttlMs, 86400000);
        await pending;
        assert.equal(redis.ttls.get('idempotency:1:POST /payment:lease'), 86400);
    });

    it('lets a retry through once a crashed request\'s lease has expired', async () => {
        await pay(server.url, { key: 'crashed' });
        const row = keys.rows.get('1|POST /payment|crashed');
        Object.assign(row, { status: 'in_progress', lockedUntil: Date.now() - 1 });  // died before completing
        redis.store.clear();

        const retry = await pay(server.url, { key: 'crashed' });
        assert.equal(retry.status, 200);
        assert.equal(retry.cached, false);
    });

    it('stays protected when Redis is down: retries are answered from the database', async () => {
        redis.down = true;

        const first = await pay(server.url, { key: 'redis-down' });
        const retry = await pay(server.url, { key: 'redis-down' });
        const concurrent = await Promise.all(
            Array.from({ length: 3 }, () => pay(server.url, { key: 'redis-down-burst', body: { delayMs: 50 } }))
        );

        assert.equal(first.status, 200);
        assert.equal(retry.status, 200);
        assert.equal(retry.cached, true);
        assert.equal(concurrent.filter((r) => r.status === 200).length, 1);
        assert.equal(server.charges.length, 2, 'one charge per key, even with Redis down');
    });

    it('fails closed (503, handler not run) when the key store is down', async () => {
        keys.down = true;

        const res = await pay(server.url, { key: 'db-down' });

        assert.equal(res.status, 503);
        assert.equal(server.charges.length, 0);
        assert.ok(server.logger.records.some((r) => r.level === 'error' && /refusing request/.test(r.message)));
    });

    it('still returns the payment response if storing it fails', async () => {
        keys.failComplete = true;
        const res = await pay(server.url, { key: 'store-fails' });

        assert.equal(res.status, 200);
        assert.equal(res.body.success, true);
        assert.ok(server.logger.records.some((r) => /Failed to store idempotent response/.test(r.message)));
    });
});

describe('booking creation idempotency (optional key)', () => {
    let server;

    beforeEach(async () => { server = await startServer(new FakeRedis(), new FakeKeyStore()); });
    afterEach(async () => { await server.close(); });

    it('creates one booking for a double-clicked "Book" that carries a key', async () => {
        const results = await Promise.all(
            Array.from({ length: 3 }, () => post(server.url, '/booking', { key: 'book-once', body: { flightId: 3, delayMs: 80 } }))
        );
        const retry = await post(server.url, '/booking', { key: 'book-once', body: { flightId: 3, delayMs: 80 } });

        assert.equal(server.bookings.length, 1);
        assert.equal(results.filter((r) => r.status === 200).length, 1);
        assert.equal(retry.cached, true);
    });

    it('still accepts a booking without a key', async () => {
        const res = await post(server.url, '/booking', { body: { flightId: 3 } });
        assert.equal(res.status, 200);
        assert.equal(server.bookings.length, 1);
    });
});
