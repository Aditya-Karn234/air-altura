const Redis = require('ioredis');

// Fail fast when Redis is down: callers treat Redis as optional (cache, idempotency fast path,
// blacklist), so a command should give up after a second instead of queueing through ~20
// reconnect attempts while the request waits.
const FAST_FAIL = { maxRetriesPerRequest: 1, connectTimeout: 2000, commandTimeout: 1000 };
const { REDIS_HOST, REDIS_PORT } = require('./server-config');
const logger = require('./logger-config');

const redis = process.env.REDIS_URL
    ? new Redis(process.env.REDIS_URL, { lazyConnect: true, ...FAST_FAIL })
    : new Redis({
        host: REDIS_HOST,
        port: REDIS_PORT,
        lazyConnect: true,
        ...FAST_FAIL,
    });

redis.on('connect', () => logger.info('Redis connected'));
redis.on('error', (err) => logger.error('Redis error', { err }));

module.exports = redis;
