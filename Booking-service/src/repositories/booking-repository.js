/*
 * BookingRepository
 *
 * Extends CrudRepository with Booking-specific data access methods.
 * Overrides get and update from the base class to add transaction support,
 * since the booking flow requires multiple queries to be atomic.
 *
 * getForUpdate takes a row lock on the booking. Every status change (pay, cancel, expire)
 * reads the booking through it, so the status it checks is the status it changes — two
 * concurrent actions on one booking queue instead of both acting on a stale snapshot.
 */

const {StatusCodes} = require('http-status-codes')
const AppError = require('../utils/errors/app-error');
const {Booking} = require('../models');
const CrudRepository = require('./crud-repository');
const {Op} = require('sequelize');
const { ENUMS } = require('../utils/common')
const {INITIATED} = ENUMS.BOOKING_STATUS;


class BookingRepository extends CrudRepository{
    constructor(){
        super(Booking);
    }

    /*
     * get (override)
     * Fetches a booking by primary key, optionally bound to a transaction.
     * A plain read: inside a REPEATABLE READ transaction it sees a snapshot, so don't decide
     * a status change from it — use getForUpdate.
     *
     * Throws: AppError 404 if not found
     */
    async get(data,transaction){
            const response = await this.model.findByPk(data,{transaction:transaction});
            if(!response){
                throw new AppError('Not able to find a resource',StatusCodes.NOT_FOUND);
            }
            return response;
    }

    /*
     * getForUpdate
     * Fetches a booking with SELECT ... FOR UPDATE inside the given transaction. Returns the
     * latest committed row and blocks other writers to it until the transaction ends.
     *
     * Throws: AppError 404 if not found
     */
    async getForUpdate(id, transaction){
        const response = await this.model.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
        if(!response){
            throw new AppError('Not able to find a resource',StatusCodes.NOT_FOUND);
        }
        return response;
    }

    /*
     * update (override)
     * Updates a booking row by id, bound to a transaction.
     *
     * Throws: AppError 404 if no row was updated
     */
    async update(data, id, transaction) {
        const response = await this.model.update(data, {
            where: { id: id },
            transaction: transaction
        });
        if(response[0] == 0) {
            throw new AppError('Resource to be updated not found', StatusCodes.NOT_FOUND);
        }
        return response;
    }

    /*
     * getOldBookings
     * Unpaid bookings whose payment window ended before `now` — the expiry cron's candidates
     * (index idx_bookings_status_expires). A plain read; the cron re-checks each one under a
     * row lock before cancelling it.
     */
    async getOldBookings(now) {
        return await Booking.findAll({
            where: {
                status: INITIATED,
                expiresAt: { [Op.lt]: now }
            },
            order: [['id', 'ASC']]
        });
    }

    /*
     * getBookingsByUserId
     * Fetches all bookings for a given user, ordered newest first.
     * Used by the GET /my-bookings endpoint.
     */
    async getBookingsByUserId(userId) {
        return await Booking.findAll({
            where: { userId },
            order: [['createdAt', 'DESC']]
        });
    }
}


module.exports = BookingRepository;
