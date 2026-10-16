/*
 * IdempotencyRepository
 *
 * Durable store for Idempotency-Key requests (table IdempotencyKeys). The unique index on
 * (userId, scope, idempotencyKey) is what guarantees that only one request per key runs:
 * the first INSERT wins, every concurrent duplicate hits the index.
 *
 * claim() returns one of:
 *   { state: 'claimed' }                                 run the request
 *   { state: 'in_progress' }                             another request with this key is running
 *   { state: 'completed', responseStatus, responseBody } replay the stored response
 *   { state: 'mismatch' }                                the key was used with a different body
 */

const db = require('../models');

function IdempotencyKey() {
    return db.IdempotencyKey;
}

async function claim({ userId, scope, idempotencyKey, requestHash, leaseMs, ttlMs }) {
    const now = Date.now();
    const fresh = {
        requestHash,
        status: 'in_progress',
        responseStatus: null,
        responseBody: null,
        lockedUntil: new Date(now + leaseMs),
        expiresAt: new Date(now + ttlMs),
    };

    try {
        await IdempotencyKey().create({ userId, scope, idempotencyKey, ...fresh });
        return { state: 'claimed' };
    } catch (error) {
        if (error.name !== 'SequelizeUniqueConstraintError') throw error;
    }

    // The key exists. Decide under a row lock, so two retries can't both take over a stale claim.
    return db.sequelize.transaction(async (transaction) => {
        const row = await IdempotencyKey().findOne({
            where: { userId, scope, idempotencyKey },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        // Deleted in between (its request failed): let the client retry
        if (!row) return { state: 'in_progress' };

        // Expired, or a claim whose request died before finishing: take it over
        const expired = row.expiresAt.getTime() <= now;
        const abandoned = row.status === 'in_progress' && row.lockedUntil.getTime() <= now;
        if (expired || (abandoned && row.requestHash === requestHash)) {
            await row.update(fresh, { transaction });
            return { state: 'claimed' };
        }

        if (row.requestHash !== requestHash) return { state: 'mismatch' };
        if (row.status === 'completed') {
            return { state: 'completed', responseStatus: row.responseStatus, responseBody: row.responseBody };
        }
        return { state: 'in_progress' };
    });
}

async function complete({ userId, scope, idempotencyKey, responseStatus, responseBody }) {
    await IdempotencyKey().update(
        { status: 'completed', responseStatus, responseBody },
        { where: { userId, scope, idempotencyKey } }
    );
}

// A failed request gives its key back, so the client can correct the request and retry with it
async function release({ userId, scope, idempotencyKey }) {
    await IdempotencyKey().destroy({ where: { userId, scope, idempotencyKey, status: 'in_progress' } });
}

async function purgeExpired() {
    const { Op } = require('sequelize');
    return IdempotencyKey().destroy({ where: { expiresAt: { [Op.lt]: new Date() } }, limit: 1000 });
}

module.exports = { claim, complete, release, purgeExpired };
