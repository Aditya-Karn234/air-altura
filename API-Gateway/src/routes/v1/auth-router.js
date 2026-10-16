const { Router } = require('express');
const { register, login, logout } = require('../../controllers/auth-controller');
const { authenticate } = require('../../middlewares/auth-middleware');
const { rateLimiter, authLimiter } = require('../../middlewares/rate-limiter');

const router = Router();

router.post('/register', authLimiter, register);
router.post('/login', authLimiter, login);
router.post('/logout', authenticate, rateLimiter, logout);

module.exports = router;
