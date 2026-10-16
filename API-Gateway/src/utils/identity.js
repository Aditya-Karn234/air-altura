/*
 * Identity forwarding
 *
 * After verifying the JWT, the gateway tells downstream services who the user is with headers:
 *   x-user-id, x-user-email   the identity
 *   x-identity-ts             when the gateway signed it (ms since epoch)
 *   x-identity-signature      HMAC-SHA256 of the three values above, keyed with
 *                             INTERNAL_SERVICE_SECRET (shared only with the services)
 *
 * Services reject identity headers that are unsigned, tampered with, or older than a few
 * minutes, so reaching a service directly with a forged x-user-id no longer works.
 * Any identity headers a client sends are stripped before the gateway adds its own.
 */

const { createHmac } = require('node:crypto');

const IDENTITY_HEADERS = ['x-user-id', 'x-user-email', 'x-identity-ts', 'x-identity-signature'];

function signIdentity(secret, { userId, email, ts }) {
    return createHmac('sha256', secret).update(`${userId}\n${email}\n${ts}`).digest('hex');
}

function stripIdentityHeaders(req, res, next) {
    for (const header of IDENTITY_HEADERS) delete req.headers[header];
    next();
}

function setSignedIdentity(req, secret, { userId, email }) {
    const ts = String(Date.now());
    req.headers['x-user-id'] = String(userId);
    req.headers['x-user-email'] = email;
    req.headers['x-identity-ts'] = ts;
    req.headers['x-identity-signature'] = signIdentity(secret, { userId, email, ts });
}

module.exports = { IDENTITY_HEADERS, signIdentity, stripIdentityHeaders, setSignedIdentity };
