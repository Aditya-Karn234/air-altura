const jwt = require('jsonwebtoken');
const { StatusCodes } = require('http-status-codes');
const redis = require('../config/redis-config');
const logger = require('../config/logger-config');
const { JWT_SECRET, INTERNAL_SERVICE_SECRET } = require('../config/server-config');
const { setSignedIdentity } = require('../utils/identity');
const Metrics = require('../utils/metrics');

async function authenticate(req, res, next) {
    try {
        const authHeader = req.headers['authorization'];
        const token = authHeader && authHeader.split(' ')[1];

        if (!token) {
            return res.status(StatusCodes.UNAUTHORIZED).json({ message: 'No token provided' });
        }

        try {
            const blacklisted = await redis.get(`blacklist:${token}`);
            if (blacklisted) {
                return res.status(StatusCodes.UNAUTHORIZED).json({ message: 'Token has been invalidated' });
            }
        } catch (err) {
            // Redis down — skip the blacklist check (fail open) so bookings keep working.
            // A logged-out token stays usable until it expires; log it so the outage is visible.
            Metrics.blacklistUnavailable.inc();
            logger.warn('Token blacklist unavailable, skipping logout check', { err });
        }

        const decoded = jwt.verify(token, JWT_SECRET);
        // Forward the verified identity, signed, so services can tell it came from the gateway
        setSignedIdentity(req, INTERNAL_SERVICE_SECRET, { userId: decoded.id, email: decoded.email });
        next();
    } catch (err) {
        if (err.name === 'TokenExpiredError') {
            return res.status(StatusCodes.UNAUTHORIZED).json({ message: 'Token expired' });
        }
        return res.status(StatusCodes.UNAUTHORIZED).json({ message: 'Invalid token' });
    }
}

module.exports = { authenticate };
