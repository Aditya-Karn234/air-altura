/*
 * Cron Jobs
 *
 * Defines and schedules all background tasks for the booking service.
 * Exported as a single scheduleCrons() function that is called once in src/index.js
 * after the server has started.
 *
 * Why imported directly in src/index.js and NOT via utils/common/index.js:
 *  - cron-jobs.js requires booking-service, and booking-service requires utils/common.
 *    If cron-jobs were exported through utils/common/index.js, it would create a circular
 *    dependency: booking-service → utils/common → cron-jobs → booking-service.
 *    Node.js would return an empty {} for booking-service at require time, making
 *    BookingService.cancelOldBookings undefined. Importing directly in index.js breaks the cycle.
 *
 * Current jobs:
 *   - Every 5 minutes: cancel unpaid bookings older than the 10-minute payment window
 */

const cron = require('node-cron');
const { randomUUID } = require('node:crypto');
const Logger = require('../../config/logger-config');
const { runWithRequestId } = require('../request-context');

const {BookingService} = require('../../services/');
const IdempotencyRepository = require('../../repositories/idempotency-repository');

function scheduleCrons(){

    /*
     * Abandoned Booking Cleanup — runs every 5 minutes
     *
     * Purpose: act as a "janitor" that releases seats locked by bookings
     * where the user never came back to complete payment.
     *
     * Without this, ghost INITIATED bookings would permanently hold seats,
     * causing available seat counts to drain over time.
     *
     * The 5-minute interval vs 10-minute expiry window means:
     *   worst case: a booking can sit as INITIATED for up to 15 minutes before cleanup.
     *   makePayment independently enforces the hard 10-minute cutoff at payment time,
     *   so no user ever actually gets more than 10 minutes regardless of cron timing.
     */
    const expiry = cron.schedule('*/5 * * * *', () => {
        // Give each tick its own ID so the seat.restoration events it publishes can be traced
        return runWithRequestId(`cron-${randomUUID()}`, async () => {
            const cancelled = await BookingService.cancelOldBookings();
            Logger.info('Abandoned booking cleanup finished', { cancelled });
        });
    });

    /*
     * Expired idempotency keys — hourly. Keys are honoured for 24 h; after that the rows are
     * only clutter (and claim() treats an expired row as free anyway).
     */
    const purge = cron.schedule('17 * * * *', () => {
        return runWithRequestId(`cron-${randomUUID()}`, async () => {
            try {
                const purged = await IdempotencyRepository.purgeExpired();
                if (purged) Logger.info('Purged expired idempotency keys', { purged });
            } catch (err) {
                Logger.error('Idempotency key purge failed', { err });
            }
        });
    });

    // Returned so graceful shutdown can stop them
    return [expiry, purge];
}

module.exports = scheduleCrons;
