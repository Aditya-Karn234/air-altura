/*
 * Rate limiters (fixed window, counters in Redis so every gateway instance shares them)
 *
 *   rateLimiter  RATE_LIMIT_PER_MINUTE (default 100) per minute.
 *                Keyed by user ID on authenticated routes (run it after authenticate), by
 *                client IP otherwise. Behind a load balancer every client shares the
 *                balancer's IP, so keying signed-in users by IP would put them all in one bucket.
 *   authLimiter  AUTH_RATE_LIMIT_PER_MINUTE (default 20) per minute per IP, for login and
 *                register — a separate, stricter budget against password guessing, which
 *                searches can't use up.
 *
 * req.ip is only the real client address if TRUST_PROXY is set to the number of proxies in
 * front of the gateway (see index.js).
 *
 * passOnStoreError: if Redis is down, requests are let through rather than failing with 500
 * on every route — the same fail-open choice as the rest of the gateway.
 */

const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');
const redis = require('../config/redis-config');

const PER_MINUTE = parseInt(process.env.RATE_LIMIT_PER_MINUTE) || 100;
const AUTH_PER_MINUTE = parseInt(process.env.AUTH_RATE_LIMIT_PER_MINUTE) || 20;
const TOO_MANY = { message: 'Too many requests, please try again later' };

function redisStore(prefix) {
    return new RedisStore({ prefix, sendCommand: (...args) => redis.call(...args) });
}

const rateLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: PER_MINUTE,
    standardHeaders: true,
    legacyHeaders: false,
    passOnStoreError: true,
    // x-user-id can only be present here if authenticate() set it: client copies are stripped
    keyGenerator: (req) => req.headers['x-user-id']
        ? `user:${req.headers['x-user-id']}`
        : `ip:${ipKeyGenerator(req.ip)}`,
    store: redisStore('rl:'),
    message: TOO_MANY,
});

const authLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: AUTH_PER_MINUTE,
    standardHeaders: true,
    legacyHeaders: false,
    passOnStoreError: true,
    store: redisStore('rl-auth:'),
    message: TOO_MANY,
});

module.exports = { rateLimiter, authLimiter };
