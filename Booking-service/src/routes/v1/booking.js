/*
 * Booking resource routes.
 * Base path: /api/v1/booking
 *
 * POST /              → createBooking
 *   Body: { flightId, noofSeats }
 *   userId injected by API Gateway from JWT.
 *   Creates a new booking in INITIATED state and reserves seats on the flight service.
 *
 * POST /payment       → makePayment
 *   Body: { bookingId, totalCost }
 *   userId injected by API Gateway from JWT.
 *   Validates and confirms payment, marking booking as BOOKED.
 *
 * POST /cancel        → cancelUserBooking
 *   Body: { bookingId }
 *   userId injected by API Gateway from JWT.
 *   User-initiated cancellation — verifies ownership, cancels, restores seats via RabbitMQ.
 *
 * GET /my-bookings    → getMyBookings
 *   No body needed.
 *   Returns all bookings for the authenticated user, newest first.
 */

const express = require('express');
const { BookingController } = require('../../controllers');
const { idempotency } = require('../../middlewares');
const router = express.Router();

// Booking creation accepts an optional Idempotency-Key, so a double-click on "Book"
// creates one booking instead of two that both hold seats
router.post('/', idempotency({ required: false }), BookingController.createBooking);

// makePayment requires a unique Idempotency-Key header (UUID) with every payment request
router.post('/payment', idempotency({ required: true }), BookingController.makePayment);

router.post('/cancel', BookingController.cancelUserBooking);

router.get('/my-bookings', BookingController.getMyBookings);

module.exports = router;
