/*
 * Booking Service
 *
 * Contains all the core business logic for the booking microservice. It orchestrates two
 * services (booking DB + Flights Service over HTTP) and RabbitMQ events.
 *
 * Rules every function here follows:
 *  - A booking's status is only changed after reading the row with getForUpdate (SELECT ...
 *    FOR UPDATE), so pay, cancel and expire on the same booking take turns instead of all
 *    acting on a stale snapshot.
 *  - Events are written to the outbox in the same transaction as the status change and
 *    published after commit (services/outbox-service). A RabbitMQ outage delays an event; it
 *    no longer loses it.
 *  - Seats are reserved and released per bookingId, which the Flights Service makes
 *    idempotent (SeatReservations), so retries and duplicate events are safe.
 *
 * Transactions are managed: db.sequelize.transaction(async (t) => ...) commits when the
 * callback returns and rolls back when it throws. Every query inside passes { transaction: t }.
 */

const axios = require('axios')

const {BookingRepository} = require('../repositories');

const { ServerConfig, Logger } = require('../config')
const { REQUEST_ID_HEADER, getRequestId } = require('../utils/request-context');
const db = require('../models');
const AppError = require('../utils/errors/app-error');
const { StatusCodes } = require('http-status-codes');
const Outbox = require('./outbox-service');
const { CircuitBreaker } = require('../utils/circuit-breaker');
const Metrics = require('../utils/metrics');

// single shared instance of the repository used across all service functions
const bookingRepository = new BookingRepository()
const { ENUMS } = require('../utils/common')
const {BOOKED,CANCELLED,INITIATED,PENDING} = ENUMS.BOOKING_STATUS;
const { ECONOMY } = ENUMS.SEAT_TYPE;

const PAYMENT_WINDOW_MS = 10 * 60 * 1000;
const MAX_SEATS_PER_BOOKING = parseInt(process.env.MAX_SEATS_PER_BOOKING) || 9;
const FLIGHT_SERVICE_TIMEOUT_MS = parseInt(process.env.FLIGHT_SERVICE_TIMEOUT_MS) || 5000;

// HTTP client for the Flight Service. Forwards the current request ID so the Flight Service's
// logs line up with ours. The timeout stops a slow Flights Service from holding requests
// (and database connections) open indefinitely.
const flightClient = axios.create({ baseURL: ServerConfig.FLIGHT_SERVICE, timeout: FLIGHT_SERVICE_TIMEOUT_MS });
flightClient.interceptors.request.use((config) => {
    const requestId = getRequestId();
    if (requestId) config.headers[REQUEST_ID_HEADER] = requestId;
    // Writes to the Flights Service (seat reservations) are internal-only
    if (process.env.INTERNAL_SERVICE_SECRET) config.headers['x-internal-auth'] = process.env.INTERNAL_SERVICE_SECRET;
    return config;
});


// Opens after 5 consecutive Flights Service failures (network, timeout, 5xx) and refuses calls
// for 30 s, so a broken Flights Service costs bookings a fast 503 instead of a timeout each.
const flightBreaker = new CircuitBreaker({
    name: 'Flights Service',
    failureThreshold: parseInt(process.env.FLIGHT_BREAKER_THRESHOLD) || 5,
    resetTimeoutMs: parseInt(process.env.FLIGHT_BREAKER_RESET_MS) || 30000,
    onStateChange: (state) => {
        Metrics.flightCircuitOpen.set(state === 'open' ? 1 : 0);
        Logger.log(state === 'open' ? 'error' : 'info', 'Flights Service circuit breaker', { state });
    },
});

function isPositiveInteger(value) {
    return Number.isInteger(Number(value)) && Number(value) > 0 && String(value).trim() !== '';
}

// An error the Flights Service answered with 4xx: a definite "no", not worth retrying
function isClientError(error) {
    const status = error.response?.status;
    return status >= 400 && status < 500;
}

function flightServiceMessage(error) {
    const err = error.response?.data?.error;
    return err?.explanation || err?.message || null;
}

/*
 * reserveSeats
 * PATCH /flights/:id/seats with the booking ID. The Flights Service treats a repeat of the
 * same booking as a no-op, so a timeout or connection error is retried once.
 */
async function reserveSeats({ bookingId, flightId, seats, seatClass }) {
    const body = { bookingId, seats, seatClass };
    const patch = () => flightBreaker.exec(() => flightClient.patch(`/api/v1/flights/${flightId}/seats`, body));
    try {
        return await patch();
    } catch (error) {
        if (isClientError(error) || error.name === 'CircuitOpenError') throw error;
        Logger.warn('Seat reservation failed, retrying once', { bookingId, err: error });
        return await patch();
    }
}

function restorationEvent(booking) {
    return {
        bookingId: booking.id,
        flightId:  booking.flightId,
        seats:     booking.noOfSeats,
        seatClass: booking.seatClass
    };
}


/*
 * createBooking
 *
 * Receives: { flightId, noofSeats, userId, seatClass }
 *
 * Steps:
 *  1. Validate the input (flightId, a whole number of seats between 1 and MAX_SEATS_PER_BOOKING)
 *  2. GET the flight from the Flights Service; find the cabin; quick availability check
 *     (not authoritative — the reservation in step 4 is)
 *  3. INSERT the booking as 'initiated' and commit it on its own
 *  4. Reserve the seats in the Flights Service, keyed by the booking ID
 *  5. If the reservation is refused or its outcome is unknown, cancel the booking. That
 *     publishes seat.restoration, which gives the seats back if they were taken and is a
 *     no-op if they weren't.
 *
 * Why the booking is committed before the seats are taken:
 *  The two writes are in different databases and can't share a transaction. Previously the
 *  seats were taken while the booking insert was still uncommitted, so a lost response or a
 *  failed commit left seats taken with no booking to ever give them back. Now a booking row
 *  always exists first, and every way out of it (pay, cancel, expire) is accounted for.
 *
 * Returns: the booking
 * Throws:  AppError 400 invalid input / not enough seats, 404 flight or cabin not found,
 *          503 Flights Service unavailable
 */
async function createBooking(data){
    // Step 1: validate
    if(!isPositiveInteger(data.flightId)){
        throw new AppError('flightId must be a positive integer', StatusCodes.BAD_REQUEST);
    }
    if(!isPositiveInteger(data.noofSeats) || Number(data.noofSeats) > MAX_SEATS_PER_BOOKING){
        throw new AppError(`noofSeats must be a whole number between 1 and ${MAX_SEATS_PER_BOOKING}`, StatusCodes.BAD_REQUEST);
    }
    const flightId = Number(data.flightId);
    const seats = Number(data.noofSeats);
    const seatClass = data.seatClass || ECONOMY;
    if(!Object.values(ENUMS.SEAT_TYPE).includes(seatClass)){
        throw new AppError(`seatClass must be one of ${Object.values(ENUMS.SEAT_TYPE).join(', ')}`, StatusCodes.BAD_REQUEST);
    }

    // Step 2: live flight data (Flights Service wraps it as { success, message, data })
    let flightData;
    try {
        const flight = await flightBreaker.exec(() => flightClient.get(`/api/v1/flights/${flightId}`));
        flightData = flight.data.data;
    } catch (error) {
        if (error.response?.status === StatusCodes.NOT_FOUND) {
            throw new AppError('The flight you requested is not present', StatusCodes.NOT_FOUND);
        }
        throw new AppError('Flight information is unavailable right now, please try again', StatusCodes.SERVICE_UNAVAILABLE);
    }

    const flightClass = (flightData.FlightClasses || []).find(fc => fc.seatClass === seatClass);
    if(!flightClass){
        throw new AppError(`Seat class '${seatClass}' is not available on this flight`, StatusCodes.BAD_REQUEST);
    }
    if(seats > flightClass.totalSeats){
        throw new AppError('Not enough seats available', StatusCodes.BAD_REQUEST);
    }

    // Step 3: the booking exists before any seats are taken
    const booking = await bookingRepository.create({
        flightId,
        userId:    data.userId,
        status:    INITIATED,
        totalCost: seats * flightClass.price,
        noOfSeats: seats,
        seatClass
    });

    // Step 4: take the seats
    try {
        await reserveSeats({ bookingId: booking.id, flightId, seats, seatClass });
        Metrics.bookingsCreated.inc();
        return booking;
    } catch (error) {
        // Step 5: refused, or we can't tell whether the seats were taken — cancel either way
        Logger.warn('Seat reservation failed, cancelling booking', { bookingId: booking.id, err: error });
        await cancelBooking(booking.id, 'reservation_failed').catch((cancelError) =>
            Logger.error('Could not cancel booking after failed reservation; the expiry cron will', {
                bookingId: booking.id, err: cancelError,
            }));

        if (isClientError(error)) {
            const status = error.response.status === StatusCodes.NOT_FOUND ? StatusCodes.NOT_FOUND : StatusCodes.BAD_REQUEST;
            throw new AppError(flightServiceMessage(error) || 'Not enough seats available', status);
        }
        throw new AppError('Could not reserve seats right now, please try again', StatusCodes.SERVICE_UNAVAILABLE);
    }
}


/*
 * makePayment
 *
 * Mimics a payment gateway. In a real system this would be a separate Payments microservice.
 *
 * Receives: { bookingId, userId, email, totalCost }
 *
 * Under a row lock on the booking:
 *  1. The booking must belong to the user
 *  2. Cancelled → 400 expired
 *  3. Amount must match
 *  4. Already booked → success, and nothing is published again (no second email)
 *  5. Older than the 10-minute window → expired (cancelled after this transaction, then 400)
 *  6. Mark booked and write booking.confirmed to the outbox, in the same transaction
 * After commit, publish the event.
 *
 * Two-layer expiry protection:
 *  - Cron job (janitor): cancels abandoned bookings every 5 minutes
 *  - makePayment (bouncer): hard-enforces the 10-minute limit at the moment of payment
 *  Both hold the booking's row lock, so a payment and the cron can't both win.
 *
 * Returns: nothing meaningful
 * Throws:  AppError 400 for expired/mismatched booking, 404 not found
 */
async function makePayment(data){
    let expired = false;
    let alreadyBooked = false;

    const event = await db.sequelize.transaction(async (transaction) => {
        const booking = await bookingRepository.getForUpdate(data.bookingId, transaction);

        if(String(booking.userId) !== String(data.userId)){
            throw new AppError('The user corresponding to the booking doesnt match',StatusCodes.BAD_REQUEST );
        }
        if(booking.status === CANCELLED){
            throw new AppError('The booking has expired',StatusCodes.BAD_REQUEST);
        }
        if(String(booking.totalCost) !== String(data.totalCost)){
            throw new AppError('The amount of the payment doesnt match',StatusCodes.BAD_REQUEST);
        }
        if(booking.status === BOOKED){
            // Already paid (e.g. a retry with a new Idempotency-Key): same outcome, no new event
            Logger.info('Payment repeated for an already booked booking', { bookingId: booking.id });
            alreadyBooked = true;
            return null;
        }
        if(Date.now() - new Date(booking.createdAt).getTime() > PAYMENT_WINDOW_MS){
            // Cancel after this transaction ends: cancelBooking needs the row lock we hold
            expired = true;
            return null;
        }

        await bookingRepository.update({status:BOOKED},booking.id,transaction);
        return Outbox.enqueue('booking.confirmed', {
            bookingId: booking.id,
            userId:    booking.userId,
            email:     data.email,
            flightId:  booking.flightId,
            totalCost: booking.totalCost,
            seatClass: booking.seatClass,
            noOfSeats: booking.noOfSeats
        }, transaction);
    }).catch((error) => {
        Metrics.payments.inc({ result: 'rejected' });
        throw error;
    });

    if(expired){
        Metrics.payments.inc({ result: 'expired' });
        await cancelBooking(data.bookingId, 'expired');
        throw new AppError('The booking has expired',StatusCodes.BAD_REQUEST);
    }
    if(alreadyBooked){
        Metrics.payments.inc({ result: 'already_booked' });
        return;
    }
    Metrics.payments.inc({ result: 'confirmed' });
    await Outbox.publishNow(event);
}

/*
 * cancelBooking
 *
 * Cancels a booking and arranges for its seats to be given back. Idempotent.
 * Used for user cancellation, late payment, and a failed seat reservation.
 *
 * Under a row lock: if already cancelled, do nothing; otherwise mark cancelled and write
 * seat.restoration to the outbox in the same transaction. Publish after commit.
 *
 * Returns: true if this call cancelled it, false if it was already cancelled
 */
async function cancelBooking(bookingId, reason = 'user'){
    const event = await db.sequelize.transaction(async (transaction) => {
        const booking = await bookingRepository.getForUpdate(bookingId, transaction);
        if(booking.status === CANCELLED) return null;

        await bookingRepository.update({status: CANCELLED}, booking.id, transaction);
        return Outbox.enqueue('seat.restoration', restorationEvent(booking), transaction);
    });

    if(!event) return false;
    Metrics.bookingsCancelled.inc({ reason });
    await Outbox.publishNow(event);
    return true;
}

/*
 * cancelExpiredBooking
 *
 * The cron's version of cancelBooking: re-checks, under the row lock, that the booking is
 * still unpaid and still past the cutoff. If a payment got there first, it does nothing —
 * previously the cron published a seat restoration for every booking it had selected, even
 * one that had just been paid.
 *
 * Returns: true if cancelled
 */
async function cancelExpiredBooking(bookingId, cutoff){
    const event = await db.sequelize.transaction(async (transaction) => {
        const booking = await bookingRepository.getForUpdate(bookingId, transaction);
        const unpaid = booking.status === INITIATED || booking.status === PENDING;
        if(!unpaid || new Date(booking.createdAt) >= cutoff) return null;

        await bookingRepository.update({status: CANCELLED}, booking.id, transaction);
        return Outbox.enqueue('seat.restoration', restorationEvent(booking), transaction);
    });

    if(!event) return false;
    Metrics.bookingsCancelled.inc({ reason: 'expired' });
    await Outbox.publishNow(event);
    return true;
}

/*
 * cancelOldBookings
 *
 * Called by the cron job every 5 minutes. Cancels each unpaid booking older than the
 * 10-minute payment window, one transaction per booking. A failure on one booking is logged
 * and the rest still run. Safe with several Booking replicas: the row lock makes the second
 * replica see the booking already cancelled.
 *
 * Returns: the number of bookings this run cancelled
 */
async function cancelOldBookings(){
    const cutoff = new Date(Date.now() - PAYMENT_WINDOW_MS);
    let cancelled = 0;
    try {
        const candidates = await bookingRepository.getOldBookings(cutoff);
        for (const booking of candidates) {
            try {
                if (await cancelExpiredBooking(booking.id, cutoff)) cancelled++;
            } catch (error) {
                Logger.error('Failed to cancel expired booking', { bookingId: booking.id, err: error });
            }
        }
        if (cancelled > 0) Logger.info('Cancelled expired bookings', { count: cancelled });
    } catch (error) {
        Logger.error('cancelOldBookings cron error', { err: error });
    }
    return cancelled;
}


/*
 * cancelUserBooking
 *
 * User-initiated cancellation. Verifies ownership before delegating to cancelBooking.
 *
 * Throws:  AppError 404 if booking not found, AppError 403 if userId mismatch
 */
async function cancelUserBooking(data) {
    const booking = await bookingRepository.get(data.bookingId);

    if (String(booking.userId) !== String(data.userId)) {
        throw new AppError('You are not authorised to cancel this booking', StatusCodes.FORBIDDEN);
    }

    await cancelBooking(data.bookingId);
}


/*
 * getBookingsByUser
 *
 * Returns all bookings for a given user, newest first.
 * No pagination — acceptable for this project scope.
 */
async function getBookingsByUser(userId) {
    return await bookingRepository.getBookingsByUserId(userId);
}


module.exports = {
createBooking,
makePayment,
cancelBooking,
cancelExpiredBooking,
cancelOldBookings,
cancelUserBooking,
getBookingsByUser,
PAYMENT_WINDOW_MS,
MAX_SEATS_PER_BOOKING,
flightBreaker
}
