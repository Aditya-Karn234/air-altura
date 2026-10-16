/*
 * Enums
 *
 * Centralised constants used across the booking service.
 * Using string enums instead of magic strings prevents typos and makes
 * status values easy to search/refactor across the codebase.
 *
 * SEAT_TYPE    — types of seats on a flight (used by flight service, defined here for shared reference)
 * BOOKING_STATUS — all possible states a booking can be in during its lifecycle
 */

/*
 * BOOKING_STATUS lifecycle:
 *
 *   INITIATED → booking created and its seats reserved; payment not made yet.
 *               The user has until expiresAt (10 minutes) to pay.
 *
 *   BOOKED    → payment confirmed; the booking is complete.
 *
 *   CANCELLED → cancelled by the user, by a payment that arrived after expiresAt, by the
 *               expiry cron (every 5 minutes), or because the seat reservation failed.
 *               Its seats are given back through seat.restoration.
 *               Cancelled bookings are never deleted — kept for audit and analytics.
 *
 * ('pending' was a placeholder for a real payment gateway and was never used; it was removed
 *  by migration 20261017000003.)
 */
const BOOKING_STATUS = {
    BOOKED : 'booked',
    CANCELLED: 'cancelled',
    INITIATED: 'initiated'
}

/*
 * SEAT_TYPE — seat categories on a flight
 * Currently defined here for reference; actively used by the Flight Service.
 */
const SEAT_TYPE = {
    BUSINESS: 'business',
    ECONOMY : 'economy',
    FIRST_CLASS:'first-class',
    PREMIUM_ECONOMY:'premium-economy'
}


module.exports = {
    SEAT_TYPE,
    BOOKING_STATUS
}
