/*
 * requireInternalAuth
 *
 * Reads are public. Everything that changes data (POST, PATCH, PUT, DELETE: seat reservations,
 * creating flights, deleting cities) is for other services and operators only, and must carry
 * x-internal-auth: <INTERNAL_SERVICE_SECRET>. The gateway never forwards writes here, and the
 * Booking Service sends the header on its seat reservations.
 *
 * Before this, PATCH /flights/:id/seats and DELETE /cities/:id worked for anyone — through the
 * gateway with no login, or directly on port 3000.
 */

const { timingSafeEqual } = require('node:crypto');
const { StatusCodes } = require('http-status-codes');
const Logger = require('../config/logger-config');

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function matches(given, expected) {
    const a = Buffer.from(String(given ?? ''), 'utf8');
    const b = Buffer.from(String(expected), 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
}

function requireInternalAuth(req, res, next) {
    if (READ_METHODS.has(req.method)) return next();

    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!secret) {
        Logger.error('INTERNAL_SERVICE_SECRET is not set; refusing writes');
        return res.status(StatusCodes.SERVICE_UNAVAILABLE).json({ message: 'Service misconfigured' });
    }
    if (!matches(req.headers['x-internal-auth'], secret)) {
        Logger.warn('Rejected unauthenticated write', { method: req.method, path: req.originalUrl });
        return res.status(StatusCodes.UNAUTHORIZED).json({ message: 'Unauthenticated' });
    }
    next();
}

module.exports = { requireInternalAuth };
