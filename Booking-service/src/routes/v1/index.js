/*
 * V1 API router.
 *
 * Registers all resource-level routers for version 1 of the API.
 *
 * Current routes:
 *   /api/v1/booking  →  bookingRoutes
 */

const express = require('express');


const bookingRoutes = require('./booking');
const { verifyIdentity } = require('../../middlewares');
const router = express.Router()




// Every booking route acts for the user in x-user-id, so it must carry the gateway's signature
router.use('/booking', verifyIdentity, bookingRoutes);

 
module.exports = router;