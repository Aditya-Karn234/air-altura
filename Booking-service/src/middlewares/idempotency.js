/*
 * Idempotency Middleware
 *
 * Protects state-changing endpoints from being executed more than once for the same logical
 * request — a client retry after a timeout, a double-click, or a frontend bug.
 *
 * How it works:
 *  1. The client generates a UUID before the request and sends it as `Idempotency-Key: <uuid>`.
 *  2. Completed responses are cached in Redis; a retry is answered from there when possible.
 *  3. Otherwise the key is claimed in MySQL (IdempotencyKeys, unique per user + endpoint + key):
 *     - claim won              → run the handler and capture its response:
 *                                  2xx  → store { status, body } for 24 h (MySQL, then Redis)
 *                                  else → delete the claim so the client can fix and retry
 *     - another request running → 409 with Retry-After: 1
 *     - already completed       → replay the stored response (X-Request-Cached: true)
 *     - same key, different body → 422
 *
 * Why MySQL and not only Redis:
 *  - With keys only in Redis, a Redis outage meant either refusing payments or running them
 *    unprotected (it used to fail open). MySQL is already required to take a payment, so
 *    storing the key there costs no extra availability. If MySQL is down this middleware
 *    answers 503 — the payment couldn't have been recorded anyway.
 *
 * Why the claim has a short lease (lockedUntil):
 *  - If the process dies mid-request, the claim frees itself after IN_PROGRESS_LEASE_SECONDS
 *    instead of blocking retries for 24 h. A retry after that re-runs the handler, which is
 *    safe because makePayment itself does nothing for an already booked booking.
 *
 * Why the key is scoped by user and endpoint:
 *  - A user who reused another user's key must not be served that user's response, and one
 *    key sent to two endpoints must not collide.
 *
 * Why we intercept res.json:
 *  - Express doesn't expose an "after response" hook, so res.json is wrapped to capture the
 *    status and body at the moment the handler sends them.
 */

const { createHash } = require('node:crypto');
const { RedisClient, Logger } = require('../config');
const IdempotencyRepository = require('../repositories/idempotency-repository');
const Metrics = require('../utils/metrics');

const IN_PROGRESS_LEASE_SECONDS = 60;
const RESULT_TTL_SECONDS = 86400;
const VALID_KEY = /^[A-Za-z0-9._:-]{1,255}$/;

function hashBody(body) {
    return createHash('sha256').update(JSON.stringify(body ?? {})).digest('hex');
}

function replay(res, { statusCode, body }) {
    res.set('X-Request-Cached', 'true');
    return res.status(statusCode).json(body);
}

/*
 * idempotency({ required })
 *   required: true  → requests without Idempotency-Key are rejected (payment)
 *   required: false → requests without one pass through unprotected (booking creation)
 */
function idempotency({ required = true } = {}) {
    return async function idempotencyMiddleware(req, res, next) {
        const key = req.headers['idempotency-key'];

        if (!key) {
            if (!required) return next();
            return res.status(400).json({ message: 'Idempotency-Key header is required for this endpoint' });
        }
        if (!VALID_KEY.test(key)) {
            return res.status(400).json({ message: 'Idempotency-Key must be 1-255 letters, digits, ".", "_", ":" or "-"' });
        }

        const userId = String(req.headers['x-user-id'] || 'anonymous');
        const scope = `${req.method} ${req.baseUrl}${req.path}`;
        const requestHash = hashBody(req.body);
        const ids = { userId, scope, idempotencyKey: key };
        const cacheKey = `idempotency:${userId}:${scope}:${key}`;

        // Fast path: a completed response cached in Redis
        try {
            const cached = await RedisClient.get(cacheKey);
            if (cached) {
                const stored = JSON.parse(cached);
                if (stored.requestHash !== requestHash) {
                    Metrics.idempotency.inc({ outcome: 'mismatch' });
                    return res.status(422).json({ message: 'This Idempotency-Key was already used with a different request' });
                }
                Logger.info('Replaying cached idempotent response', { idempotencyKey: key, statusCode: stored.statusCode, source: 'redis' });
                Metrics.idempotency.inc({ outcome: 'replayed' });
                return replay(res, stored);
            }
        } catch (error) {
            Logger.warn('Idempotency cache unavailable, using the database', { idempotencyKey: key, err: error });
        }

        // Source of truth: the durable claim
        let claim;
        try {
            claim = await IdempotencyRepository.claim({
                ...ids,
                requestHash,
                leaseMs: IN_PROGRESS_LEASE_SECONDS * 1000,
                ttlMs: RESULT_TTL_SECONDS * 1000,
            });
        } catch (error) {
            // Fail closed: without the store we can't promise this request runs once
            Logger.error('Idempotency store unavailable, refusing request', { idempotencyKey: key, err: error });
            Metrics.idempotency.inc({ outcome: 'store_unavailable' });
            res.set('Retry-After', '5');
            return res.status(503).json({ message: 'Service temporarily unavailable, please retry shortly' });
        }

        if (claim.state !== 'claimed') Metrics.idempotency.inc({ outcome: claim.state === 'completed' ? 'replayed' : claim.state === 'in_progress' ? 'conflict' : 'mismatch' });
        else Metrics.idempotency.inc({ outcome: 'claimed' });

        if (claim.state === 'mismatch') {
            return res.status(422).json({ message: 'This Idempotency-Key was already used with a different request' });
        }
        if (claim.state === 'in_progress') {
            Logger.warn('Idempotent request already in progress', { idempotencyKey: key });
            res.set('Retry-After', '1');
            return res.status(409).json({ message: 'A request with this Idempotency-Key is already being processed' });
        }
        if (claim.state === 'completed') {
            Logger.info('Replaying cached idempotent response', { idempotencyKey: key, statusCode: claim.responseStatus, source: 'database' });
            return replay(res, { statusCode: claim.responseStatus, body: claim.responseBody });
        }

        // Claim won — intercept res.json to capture the response
        const originalJson = res.json.bind(res);
        res.json = async (body) => {
            // Snapshot now: controllers reuse shared response objects, which another
            // request could mutate while we await the stores below.
            const snapshot = JSON.parse(JSON.stringify(body ?? null));
            const statusCode = res.statusCode;
            try {
                if (statusCode >= 200 && statusCode < 300) {
                    await IdempotencyRepository.complete({ ...ids, responseStatus: statusCode, responseBody: snapshot });
                    await RedisClient.set(
                        cacheKey,
                        JSON.stringify({ requestHash, statusCode, body: snapshot }),
                        'EX',
                        RESULT_TTL_SECONDS
                    ).catch((error) => Logger.warn('Could not cache idempotent response', { idempotencyKey: key, err: error }));
                } else {
                    await IdempotencyRepository.release(ids);
                }
            } catch (error) {
                // The response still goes out; an unreleased claim expires with its lease
                Logger.error('Failed to store idempotent response', { idempotencyKey: key, err: error });
            }
            return originalJson(snapshot);
        };

        next();
    };
}

module.exports = idempotency;
module.exports.hashBody = hashBody;
