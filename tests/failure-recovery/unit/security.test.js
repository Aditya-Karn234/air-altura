/*
 * Trust boundaries — what can reach the services, and who they believe the user is.
 *
 * Runs the real gateway router (real http-proxy-middleware) in front of a fake upstream that
 * uses the Booking Service's real verifyIdentity and the Flights Service's real
 * requireInternalAuth, so the gateway's signature is checked by the code that checks it in
 * production. Auth controllers, Redis and the rate limiter are stubbed.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks, servicePath, createRecordingLogger } = require('../helpers/load-with-mocks');

const SECRET = 'test-internal-secret';
const JWT_SECRET = 'test-jwt-secret';

const gatewayExpress = require(require.resolve('express', { paths: [servicePath('API-Gateway')] }));
const jwt = require(require.resolve('jsonwebtoken', { paths: [servicePath('API-Gateway')] }));

function listen(app) {
    return new Promise((resolve) => {
        const server = app.listen(0, '127.0.0.1', () => resolve({
            url: `http://127.0.0.1:${server.address().port}`,
            close: () => new Promise((r) => server.close(r)),
        }));
    });
}

describe('gateway → services trust boundary', () => {
    let upstream;
    let gateway;
    const seen = [];
    let prevSecret;

    before(async () => {
        prevSecret = process.env.INTERNAL_SERVICE_SECRET;
        process.env.INTERNAL_SERVICE_SECRET = SECRET;

        // Upstream: records what arrives; booking routes behind Booking's verifyIdentity
        const { verifyIdentity } = loadWithMocks('Booking-service', 'src/middlewares/verify-identity.js', [
            [servicePath('Booking-service/src/config/logger-config.js'), createRecordingLogger()],
        ]);
        const app = gatewayExpress();
        app.use((req, res, next) => { seen.push({ method: req.method, url: req.originalUrl, headers: { ...req.headers } }); next(); });
        app.use('/api/v1/booking', verifyIdentity, (req, res) => res.json({ userId: req.headers['x-user-id'] }));
        app.use((req, res) => res.json({ ok: true }));
        upstream = await listen(app);

        const logger = createRecordingLogger();
        const passThrough = (req, res, next) => next();
        const router = loadWithMocks('API-Gateway', 'src/routes/v1/index.js', [
            [servicePath('API-Gateway/src/config/server-config.js'), {
                FLIGHTS_SERVICE: upstream.url, BOOKING_SERVICE: upstream.url,
                JWT_SECRET, INTERNAL_SERVICE_SECRET: SECRET,
            }],
            [servicePath('API-Gateway/src/config/logger-config.js'), logger],
            [servicePath('API-Gateway/src/config/redis-config.js'), { get: async () => null }],
            [servicePath('API-Gateway/src/middlewares/rate-limiter.js'), { rateLimiter: passThrough, authLimiter: passThrough }],
            [servicePath('API-Gateway/src/controllers/auth-controller.js'), {
                register: (req, res) => res.json({}), login: (req, res) => res.json({}), logout: (req, res) => res.json({}),
            }],
        ]);
        const gw = gatewayExpress();
        gw.use('/api/v1', router);
        gateway = await listen(gw);
    });

    after(async () => {
        await gateway.close();
        await upstream.close();
        if (prevSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
        else process.env.INTERNAL_SERVICE_SECRET = prevSecret;
    });

    const token = (id = 7, email = 'u7@example.com') => jwt.sign({ id, email }, JWT_SECRET, { expiresIn: '1h' });

    for (const [method, path] of [
        ['PATCH', '/api/v1/flights/3/seats'],
        ['POST', '/api/v1/flights'],
        ['DELETE', '/api/v1/cities/1'],
        ['DELETE', '/api/v1/airports/1'],
        ['PATCH', '/api/v1/airplanes/1'],
    ]) {
        it(`refuses ${method} ${path} without forwarding it`, async () => {
            const before = seen.length;
            const res = await fetch(gateway.url + path, { method, headers: { 'Content-Type': 'application/json' }, body: '{"seats":100}' });
            assert.equal(res.status, 405);
            assert.equal(seen.length, before, 'nothing reached the Flights Service');
        });
    }

    it('still proxies flight reads', async () => {
        const res = await fetch(`${gateway.url}/api/v1/flights?limit=1`);
        assert.equal(res.status, 200);
        assert.equal(seen.at(-1).method, 'GET');
    });

    it('strips identity headers a client sends on public routes', async () => {
        await fetch(`${gateway.url}/api/v1/flights?limit=1`, {
            headers: { 'x-user-id': '1', 'x-user-email': 'admin@example.com', 'x-identity-signature': 'forged', 'x-identity-ts': '1' },
        });
        const { headers } = seen.at(-1);
        assert.equal(headers['x-user-id'], undefined);
        assert.equal(headers['x-identity-signature'], undefined);
    });

    it('forwards a signed identity that the Booking Service accepts', async () => {
        const res = await fetch(`${gateway.url}/api/v1/booking/my-bookings`, { headers: { Authorization: `Bearer ${token(7)}` } });
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { userId: '7' });
    });

    it('replaces a forged x-user-id with the one from the token', async () => {
        const res = await fetch(`${gateway.url}/api/v1/booking/my-bookings`, {
            headers: { Authorization: `Bearer ${token(7)}`, 'x-user-id': '1' },
        });
        assert.deepEqual(await res.json(), { userId: '7' });
    });

    it('rejects a booking request without a token at the gateway', async () => {
        const res = await fetch(`${gateway.url}/api/v1/booking/my-bookings`);
        assert.equal(res.status, 401);
    });

    describe('Booking Service called directly (bypassing the gateway)', () => {
        const direct = (headers) => fetch(`${upstream.url}/api/v1/booking/my-bookings`, { headers });
        const { signIdentity } = require(servicePath('Booking-service/src/middlewares/verify-identity.js'));

        it('rejects a forged x-user-id with no signature', async () => {
            assert.equal((await direct({ 'x-user-id': '7' })).status, 401);
        });

        it('rejects a signature made with the wrong secret', async () => {
            const ts = String(Date.now());
            const sig = signIdentity('wrong-secret', { userId: '7', email: 'a@b.c', ts });
            assert.equal((await direct({ 'x-user-id': '7', 'x-user-email': 'a@b.c', 'x-identity-ts': ts, 'x-identity-signature': sig })).status, 401);
        });

        it('rejects a valid signature whose user ID was changed', async () => {
            const ts = String(Date.now());
            const sig = signIdentity(SECRET, { userId: '7', email: 'a@b.c', ts });
            assert.equal((await direct({ 'x-user-id': '8', 'x-user-email': 'a@b.c', 'x-identity-ts': ts, 'x-identity-signature': sig })).status, 401);
        });

        it('rejects a replayed signature older than five minutes', async () => {
            const ts = String(Date.now() - 6 * 60 * 1000);
            const sig = signIdentity(SECRET, { userId: '7', email: 'a@b.c', ts });
            assert.equal((await direct({ 'x-user-id': '7', 'x-user-email': 'a@b.c', 'x-identity-ts': ts, 'x-identity-signature': sig })).status, 401);
        });
    });
});

describe('Flights Service internal writes', () => {
    let server;
    let prevSecret;
    const flightsExpress = require(require.resolve('express', { paths: [servicePath('Flights-Service')] }));

    before(async () => {
        prevSecret = process.env.INTERNAL_SERVICE_SECRET;
        process.env.INTERNAL_SERVICE_SECRET = SECRET;
        const { requireInternalAuth } = loadWithMocks('Flights-Service', 'src/middlewares/internal-auth.js', [
            [servicePath('Flights-Service/src/config/logger-config.js'), createRecordingLogger()],
        ]);
        const app = flightsExpress();
        app.use(requireInternalAuth);
        app.use((req, res) => res.json({ ok: true }));
        server = await listen(app);
    });

    after(async () => {
        await server.close();
        if (prevSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
        else process.env.INTERNAL_SERVICE_SECRET = prevSecret;
    });

    it('allows reads without a secret', async () => {
        assert.equal((await fetch(`${server.url}/api/v1/flights`)).status, 200);
    });

    it('refuses writes without the internal secret', async () => {
        assert.equal((await fetch(`${server.url}/api/v1/cities/1`, { method: 'DELETE' })).status, 401);
        assert.equal((await fetch(`${server.url}/api/v1/flights/3/seats`, { method: 'PATCH', headers: { 'x-internal-auth': 'guess' } })).status, 401);
    });

    it('allows writes with the internal secret', async () => {
        assert.equal((await fetch(`${server.url}/api/v1/flights/3/seats`, { method: 'PATCH', headers: { 'x-internal-auth': SECRET } })).status, 200);
    });
});
