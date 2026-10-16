/*
 * Resilience pieces: the Booking Service's circuit breaker, the readiness checks, and the
 * Flights search cache (invalidation on seat changes, departed flights, single-flight misses,
 * Redis down).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks, servicePath } = require('../helpers/load-with-mocks');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('circuit breaker (Booking → Flights)', () => {
    const { CircuitBreaker } = require(servicePath('Booking-service/src/utils/circuit-breaker.js'));
    const networkError = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const httpError = (status) => Object.assign(new Error(`status ${status}`), { response: { status } });

    it('opens after the threshold of consecutive failures and then fails fast', async () => {
        const breaker = new CircuitBreaker({ name: 'Flights', failureThreshold: 3, resetTimeoutMs: 60000 });
        let calls = 0;
        const failing = async () => { calls++; throw networkError(); };

        for (let i = 0; i < 3; i++) await assert.rejects(breaker.exec(failing), /ECONNREFUSED/);
        assert.equal(breaker.state, 'open');

        await assert.rejects(breaker.exec(failing), { name: 'CircuitOpenError' });
        assert.equal(calls, 3, 'an open circuit does not call the dependency');
    });

    it('does not count 4xx answers as failures', async () => {
        const breaker = new CircuitBreaker({ name: 'Flights', failureThreshold: 2 });
        for (let i = 0; i < 5; i++) await assert.rejects(breaker.exec(async () => { throw httpError(400); }));
        assert.equal(breaker.state, 'closed');
    });

    it('lets one trial through after the reset timeout, and closes on success', async () => {
        const breaker = new CircuitBreaker({ name: 'Flights', failureThreshold: 1, resetTimeoutMs: 20 });
        await assert.rejects(breaker.exec(async () => { throw httpError(503); }));
        assert.equal(breaker.state, 'open');

        await delay(30);
        assert.equal(await breaker.exec(async () => 'ok'), 'ok');
        assert.equal(breaker.state, 'closed');
    });

    it('re-opens if the trial call fails', async () => {
        const breaker = new CircuitBreaker({ name: 'Flights', failureThreshold: 1, resetTimeoutMs: 20 });
        await assert.rejects(breaker.exec(async () => { throw networkError(); }));
        await delay(30);
        await assert.rejects(breaker.exec(async () => { throw networkError(); }));
        assert.equal(breaker.state, 'open');
    });
});

describe('readiness checks', () => {
    const { runChecks } = require(servicePath('Booking-service/src/utils/health.js'));
    const ok = { critical: true, check: async () => {} };

    it('is ready when every check passes', async () => {
        assert.deepEqual(await runChecks({ database: ok }), { status: 'ready', checks: { database: 'ok' } });
    });

    it('is degraded, not down, when only an optional dependency fails', async () => {
        const result = await runChecks({ database: ok, redis: { critical: false, check: async () => { throw new Error('ECONNREFUSED'); } } });
        assert.equal(result.status, 'degraded');
        assert.equal(result.checks.redis, 'down');
    });

    it('is not ready when a critical dependency fails or hangs', async () => {
        const hang = { critical: true, check: () => new Promise(() => {}) };
        const started = Date.now();
        const result = await runChecks({ database: hang });
        assert.equal(result.status, 'not_ready');
        assert.ok(Date.now() - started < 3000, 'a hanging check times out');
    });
});

describe('flight search cache (Flights Service)', () => {
    class FakeRedis {
        constructor() { this.store = new Map(); this.down = false; this.ttls = new Map(); }
        check() { if (this.down) throw new Error('ECONNREFUSED'); }
        async get(key) { this.check(); return this.store.get(key) ?? null; }
        async set(key, value, ex, ttl) { this.check(); this.store.set(key, value); this.ttls.set(key, ttl); return 'OK'; }
        async incr(key) { this.check(); const v = Number(this.store.get(key) || 0) + 1; this.store.set(key, String(v)); return v; }
    }

    function load({ flights }) {
        const redis = new FakeRedis();
        const queries = [];
        class FlightRepository {
            async getAllFlights(...args) {
                queries.push(args);
                await delay(20);
                return flights().map((f) => ({ ...f, toJSON() { const { toJSON, ...rest } = this; return rest; } }));
            }
            async getRoute() { return { departureAirportId: 'BOM', arrivalAirportId: 'DEL' }; }
            async reserveSeats() { return { replayed: false }; }
            async releaseSeats() { return { restored: true }; }
        }
        const FlightService = loadWithMocks('Flights-Service', 'src/services/flight-service.js', [
            [servicePath('Flights-Service/src/repositories/index.js'), { FlightRepository }],
            [servicePath('Flights-Service/src/config/index.js'), { Redis: redis }],
        ]);
        return { FlightService, redis, queries };
    }

    const inHours = (h) => new Date(Date.now() + h * 3600 * 1000).toISOString();
    const route = { trips: 'BOM-DEL', tripDate: inHours(48).slice(0, 10) };

    it('serves a repeated route search from the cache', async () => {
        const { FlightService, queries } = load({ flights: () => [{ id: 1, departureTime: inHours(48), seats: 5 }] });
        await FlightService.getAllFlights({ ...route });
        await FlightService.getAllFlights({ ...route });
        assert.equal(queries.length, 1);
    });

    it('stops serving cached results for a route once a seat on it changes', async () => {
        let seats = 5;
        const { FlightService, queries } = load({ flights: () => [{ id: 1, departureTime: inHours(48), seats }] });

        assert.equal((await FlightService.getAllFlights({ ...route }))[0].seats, 5);
        seats = 4;
        await FlightService.reserveSeats({ bookingId: 1, flightId: 1, seats: 1, seatClass: 'economy' });

        assert.equal((await FlightService.getAllFlights({ ...route }))[0].seats, 4);
        assert.equal(queries.length, 2);
    });

    it('caches searches without a route for 60 s only', async () => {
        const { FlightService, redis } = load({ flights: () => [{ id: 1, departureTime: inHours(48) }] });
        await FlightService.getAllFlights({ travellers: '1' });
        await FlightService.getAllFlights({ ...route });
        assert.deepEqual([...redis.ttls.values()].sort((a, b) => a - b), [60, 4 * 60 * 60]);
    });

    it('drops flights that departed after the result was cached', async () => {
        const { FlightService, redis } = load({ flights: () => [] });
        const key = `flights:search:v0:${JSON.stringify(route, Object.keys(route).sort())}`;
        redis.store.set(key, JSON.stringify([
            { id: 1, departureTime: inHours(-1) },
            { id: 2, departureTime: inHours(3) },
        ]));

        const result = await FlightService.getAllFlights({ ...route });
        assert.deepEqual(result.map((f) => f.id), [2]);
    });

    it('runs one database query for many concurrent misses on the same search', async () => {
        const { FlightService, queries } = load({ flights: () => [{ id: 1, departureTime: inHours(48) }] });
        await Promise.all(Array.from({ length: 10 }, () => FlightService.getAllFlights({ ...route })));
        assert.equal(queries.length, 1);
    });

    it('still answers from the database when Redis is down', async () => {
        const { FlightService, redis, queries } = load({ flights: () => [{ id: 1, departureTime: inHours(48) }] });
        redis.down = true;
        const result = await FlightService.getAllFlights({ ...route });
        assert.equal(result.length, 1);
        assert.equal(queries.length, 1);
    });
});
