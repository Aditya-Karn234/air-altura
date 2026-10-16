// All raw SQL queries are centralised here to avoid raw strings scattered across repositories.
// When a query needs to change, there is exactly one place to update it.
//
// Every value is a named replacement (:flightId), never string interpolation, so request
// data can't change the SQL.

/**
 * Takes `seats` from one cabin only if at least that many are left.
 *
 * The check and the decrement are one atomic statement, so two concurrent bookings for the
 * last seat can't both succeed: the second sees 0 affected rows and is told it is sold out.
 * Replacements: { flightId, seatClass, seats }
 */
const TAKE_SEATS = `
    UPDATE FlightClasses
    SET totalSeats = totalSeats - :seats, updatedAt = NOW()
    WHERE flightId = :flightId AND seatClass = :seatClass AND totalSeats >= :seats`;

/**
 * Gives `seats` back to one cabin. Only called for a reservation that is still held.
 * Replacements: { flightId, seatClass, seats }
 */
const RETURN_SEATS = `
    UPDATE FlightClasses
    SET totalSeats = totalSeats + :seats, updatedAt = NOW()
    WHERE flightId = :flightId AND seatClass = :seatClass`;

module.exports = {
    TAKE_SEATS,
    RETURN_SEATS
}
