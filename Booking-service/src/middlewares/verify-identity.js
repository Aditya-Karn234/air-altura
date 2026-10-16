/*
 * verifyIdentity
 *
 * Booking routes act on behalf of the user named in x-user-id. Only the API Gateway may set it:
 * after verifying the JWT it signs x-user-id, x-user-email and x-identity-ts with
 * HMAC-SHA256 (INTERNAL_SERVICE_SECRET) into x-identity-signature.
 *
 * This middleware recomputes the signature and rejects the request with 401 if the headers are
 * missing, the signature doesn't match, or the timestamp is more than MAX_AGE_MS old. Before
 * this, anyone who could reach port 4000 could send x-user-id: 7 and read or cancel user 7's
 * bookings with no token at all.
 */

const { createHmac, timingSafeEqual } = require('node:crypto');
const { StatusCodes } = require('http-status-codes');
const Logger = require('../config/logger-config');

const MAX_AGE_MS = 5 * 60 * 1000;

function signIdentity(secret, { userId, email, ts }) {
    return createHmac('sha256', secret).update(`${userId}\n${email}\n${ts}`).digest('hex');
}

function sameSignature(a, b) {
    const left = Buffer.from(String(a), 'utf8');
    const right = Buffer.from(String(b), 'utf8');
    return left.length === right.length && timingSafeEqual(left, right);
}

function verifyIdentity(req, res, next) {
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!secret) {
        Logger.error('INTERNAL_SERVICE_SECRET is not set; cannot verify identities');
        return res.status(StatusCodes.SERVICE_UNAVAILABLE).json({ message: 'Service misconfigured' });
    }

    const userId = req.headers['x-user-id'];
    const email = req.headers['x-user-email'] ?? '';
    const ts = req.headers['x-identity-ts'];
    const signature = req.headers['x-identity-signature'];

    const reject = (reason) => {
        Logger.warn('Rejected request with unverified identity', { reason });
        return res.status(StatusCodes.UNAUTHORIZED).json({ message: 'Unauthenticated' });
    };

    if (!userId || !ts || !signature) return reject('missing identity headers');
    const age = Date.now() - Number(ts);
    if (!Number.isFinite(age) || age < -60 * 1000 || age > MAX_AGE_MS) return reject('identity timestamp out of range');
    if (!sameSignature(signature, signIdentity(secret, { userId, email, ts }))) return reject('bad identity signature');

    next();
}

module.exports = { verifyIdentity, signIdentity, MAX_AGE_MS };
