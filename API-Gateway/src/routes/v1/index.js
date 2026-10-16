const { Router } = require('express');
const { createProxyMiddleware } = require('http-proxy-middleware');
const { authenticate } = require('../../middlewares/auth-middleware');
const { rateLimiter } = require('../../middlewares/rate-limiter');
const authRouter = require('./auth-router');
const { FLIGHTS_SERVICE, BOOKING_SERVICE } = require('../../config/server-config');
const logger = require('../../config/logger-config');
const { stripIdentityHeaders } = require('../../utils/identity');
const Metrics = require('../../utils/metrics');

const router = Router();

// Clients never get to set identity headers; only authenticate() adds them, signed
router.use(stripIdentityHeaders);

router.use('/auth', authRouter);

// Flights data is public to read and changed only service-to-service (seat reservations from
// the Booking Service) or by an operator on the internal network. Before this, POST/PATCH/DELETE
// went through unauthenticated — anyone could change seat counts or delete a city, which
// cascades to every flight touching it.
const READ_METHODS = new Set(['GET', 'HEAD']);
function readOnly(req, res, next) {
    if (READ_METHODS.has(req.method)) return next();
    res.set('Allow', 'GET, HEAD');
    return res.status(405).json({ message: 'Method not allowed' });
}

// Express strips the mounted prefix from req.url before the proxy sees it.
// Reuse the original incoming path so downstream services receive the versioned route.
const restorePath = {
    pathRewrite: (_path, req) => req.originalUrl,
};

// Log upstream failures (service down, connection reset) with the request ID.
// Added as a plugin rather than `on.error`, because `on.error` would disable
// http-proxy-middleware's default 502/504 error response.
function logProxyErrors(target) {
    return {
        plugins: [(proxyServer) => {
            proxyServer.on('error', (err, req) => {
                Metrics.proxyErrors.inc({ target });
                logger.error('Proxy request failed', { requestId: req?.id, target, path: req?.originalUrl, err });
            });
        }],
    };
}

// A service that accepts the connection but never answers must not hold the client forever:
// after PROXY_TIMEOUT_MS the gateway answers 504 (http-proxy-middleware's default handling).
const PROXY_TIMEOUT_MS = parseInt(process.env.PROXY_TIMEOUT_MS) || 10000;
const timeouts = { proxyTimeout: PROXY_TIMEOUT_MS, timeout: PROXY_TIMEOUT_MS };

const flightsProxy = createProxyMiddleware({
    target: FLIGHTS_SERVICE,
    changeOrigin: true,
    ...timeouts,
    ...restorePath,
    ...logProxyErrors(FLIGHTS_SERVICE),
});

router.use('/flights', readOnly, rateLimiter, flightsProxy);
router.use('/airplanes', readOnly, rateLimiter, flightsProxy);
router.use('/airports', readOnly, rateLimiter, flightsProxy);
router.use('/cities', readOnly, rateLimiter, flightsProxy);

const bookingProxy = createProxyMiddleware({
    target: BOOKING_SERVICE,
    changeOrigin: true,
    ...timeouts,
    ...restorePath,
    ...logProxyErrors(BOOKING_SERVICE),
});

// authenticate first, so the limiter can count per user instead of per IP
router.use('/booking', authenticate, rateLimiter, bookingProxy);

module.exports = router;
