const CrudRepository = require('./crud-repository.js');
const { Flight, Airplane, Airport, City, FlightClass, FlightStop, SeatReservation } = require('../models/index.js');
const db = require('../models')
const AppError = require('../utils/errors/app-error');
const { StatusCodes } = require('http-status-codes');
const { QueryTypes } = require('sequelize');
const { TAKE_SEATS, RETURN_SEATS } = require('./queries');
const { ENUMS } = require('../utils/common');
const { HELD, RELEASED } = ENUMS.RESERVATION_STATUS;

class FlightRepository extends CrudRepository {
    constructor(){
        super(Flight);
    }

    /**
     * Fetches all flights matching the given filter and sort criteria.
     * Eagerly loads Airplane, departure/arrival Airports (with Cities), all FlightClasses,
     * and FlightStops so the response is self-contained.
     *
     * When classFilter is non-empty an INNER JOIN is applied on FlightClasses, meaning only
     * flights that have at least one class satisfying the filter (price range, seat count) are
     * returned.  When classFilter is empty all FlightClass rows are included (LEFT JOIN).
     *
     * @param {Object} flightFilter - Sequelize WHERE conditions on the Flights table (trips, tripDate).
     * @param {Object} classFilter  - Sequelize WHERE conditions on the FlightClasses table (price, travellers).
     * @param {Array}  sort         - Sequelize ORDER clause (e.g. [['price','ASC'],['departureTime','DESC']]).
     * @returns {Promise<Flight[]>} Array of Flight instances with nested associations.
     */
    async getAllFlights(flightFilter, classFilter, sort, { limit, offset } = {}){
        const hasClassFilter = Object.keys(classFilter).length > 0;

        const response = await Flight.findAll({
            where: flightFilter,
            order: sort,
            limit,
            offset,
            include: [
                {
                    model: Airplane,
                    required: true,
                    as: 'airplaneDetails'
                },
                {
                    model: Airport,
                    required: true,
                    as: 'departureAirport',
                    include: { model: City, required: true }
                },
                {
                    model: Airport,
                    required: true,
                    as: 'arrivalAirport',
                    include: { model: City, required: true }
                },
                {
                    model: FlightClass,
                    as: 'FlightClasses',
                    required: true,   // always INNER JOIN — flights without any class rows are excluded
                    ...(hasClassFilter && { where: classFilter })
                },
                {
                    model: FlightStop,
                    as: 'FlightStops',
                    required: false
                }
            ]
        });
        return response;
    }

    /**
     * Fetches a single flight by primary key with all associations eager-loaded.
     * Used by the Booking Service (via GET /flights/:id) to retrieve cabin-class pricing
     * and seat availability before creating a booking.
     *
     * Overrides the base CrudRepository.get() which returns a bare Flight instance with
     * no includes — insufficient for the booking flow.
     *
     * @param {number} id - Primary key of the flight to fetch.
     * @returns {Promise<Flight>} Flight instance with Airplane, Airports, Cities, FlightClasses, FlightStops.
     * @throws {AppError} NOT_FOUND if no flight exists with this id.
     */
    async getFlight(id){
        const response = await Flight.findByPk(id, {
            include: [
                {
                    model: Airplane,
                    required: true,
                    as: 'airplaneDetails'
                },
                {
                    model: Airport,
                    required: true,
                    as: 'departureAirport',
                    include: { model: City, required: true }
                },
                {
                    model: Airport,
                    required: true,
                    as: 'arrivalAirport',
                    include: { model: City, required: true }
                },
                {
                    model: FlightClass,
                    as: 'FlightClasses',
                    required: false
                },
                {
                    model: FlightStop,
                    as: 'FlightStops',
                    required: false
                }
            ]
        });
        if(!response){
            throw new AppError('Not able to find a resource', StatusCodes.NOT_FOUND);
        }
        return response;
    }

    /**
     * Creates a flight together with its cabin-class inventory rows in a single transaction.
     * Called when the request body contains a seatClasses array (the v2 create path).
     *
     * The economy class price and seat count are mirrored onto the Flight row so that the
     * existing Booking Service HTTP call (which reads flight.price / flight.totalSeats) keeps
     * working until Stage 6 removes those columns.
     *
     * @param {Object}   data             - All flight fields plus a seatClasses array.
     * @param {Array}    data.seatClasses - [{ seatClass, price, totalSeats }, ...] — one entry per cabin.
     * @returns {Promise<Flight>} The newly created Flight instance.
     */
    async createFlightWithClasses(data){
        const transaction = await db.sequelize.transaction();
        try {
            const { seatClasses, ...flightData } = data;

            // Mirror economy values onto the Flight row for backward compatibility
            const economy = seatClasses.find(c => c.seatClass === 'economy');
            if(economy){
                flightData.price      = flightData.price      || economy.price;
                flightData.totalSeats = flightData.totalSeats || economy.totalSeats;
            }

            const flight = await Flight.create(flightData, { transaction });

            const classRows = seatClasses.map(c => ({
                flightId:   flight.id,
                seatClass:  c.seatClass,
                price:      c.price,
                totalSeats: c.totalSeats,
                capacity:   c.totalSeats
            }));
            await FlightClass.bulkCreate(classRows, { transaction });

            await transaction.commit();
            return flight;
        } catch(error) {
            await transaction.rollback();
            throw error;
        }
    }

    // The flight's route (airport codes), used to invalidate cached searches for it
    async getRoute(flightId){
        return Flight.findByPk(flightId, { attributes: ['departureAirportId', 'arrivalAirportId'] });
    }

    /**
     * Takes seats for one booking. Idempotent per bookingId.
     *
     * In one transaction:
     *  1. INSERT the SeatReservations row (bookingId is the primary key). A second request for
     *     the same booking hits the key: if the seats are still held it is a replay and returns
     *     without touching the count; if they were already released it is refused.
     *  2. A single conditional UPDATE takes the seats only if enough are left. Zero rows
     *     affected means sold out (or no such cabin), and the transaction rolls back, so the
     *     reservation row disappears too. No separate lock or read is needed: the UPDATE is
     *     atomic, and the CHECK constraint backs it up.
     *
     * @returns {{ reservation: SeatReservation, replayed: boolean }}
     * @throws {AppError} 400 not enough seats, 404 no such cabin, 409 booking already released
     */
    async reserveSeats({ bookingId, flightId, seatClass, seats }){
        return db.sequelize.transaction(async (transaction) => {
            try {
                await SeatReservation.create(
                    { bookingId, flightId, seatClass, seats, status: HELD },
                    { transaction }
                );
            } catch (error) {
                if (error.name !== 'SequelizeUniqueConstraintError') throw error;
                const existing = await SeatReservation.findByPk(bookingId, { transaction });
                if (existing && existing.status === HELD) {
                    return { reservation: existing, replayed: true };
                }
                throw new AppError('The seats for this booking were already released', StatusCodes.CONFLICT);
            }

            const [, affectedRows] = await db.sequelize.query(TAKE_SEATS, {
                replacements: { flightId, seatClass, seats },
                type: QueryTypes.UPDATE,
                transaction,
            });

            if (affectedRows === 0) {
                const cabin = await FlightClass.findOne({ where: { flightId, seatClass }, transaction });
                if (!cabin) {
                    throw new AppError(`No ${seatClass} class found for flight ${flightId}`, StatusCodes.NOT_FOUND);
                }
                throw new AppError('Not enough seats available', StatusCodes.BAD_REQUEST);
            }

            const reservation = await SeatReservation.findByPk(bookingId, { transaction });
            return { reservation, replayed: false };
        });
    }

    /**
     * Gives back the seats held by one booking. Idempotent per bookingId.
     *
     * The amount, flight and cabin come from the reservation row, not from the caller, so a
     * duplicate or malformed restoration message cannot add seats that were never taken.
     *  - held      → increment the cabin and mark it released
     *  - released  → already done (duplicate delivery, cancel racing the cron): no-op
     *  - no row    → the seats were never taken (the reservation failed, or has not arrived
     *                yet). Write a 'released' tombstone so a late reservation is refused.
     *
     * @returns {{ restored: boolean, reason?: string }}
     */
    async releaseSeats({ bookingId, flightId, seatClass, seats }){
        return db.sequelize.transaction(async (transaction) => {
            const existing = await SeatReservation.findByPk(bookingId, {
                transaction,
                lock: transaction.LOCK.UPDATE,
            });

            if (!existing) {
                await SeatReservation.create(
                    { bookingId, flightId, seatClass, seats, status: RELEASED },
                    { transaction }
                );
                return { restored: false, reason: 'not_reserved' };
            }
            if (existing.status === RELEASED) {
                return { restored: false, reason: 'already_released' };
            }

            const [, affectedRows] = await db.sequelize.query(RETURN_SEATS, {
                replacements: { flightId: existing.flightId, seatClass: existing.seatClass, seats: existing.seats },
                type: QueryTypes.UPDATE,
                transaction,
            });
            if (affectedRows === 0) {
                throw new AppError(
                    `No ${existing.seatClass} class found for flight ${existing.flightId}`,
                    StatusCodes.NOT_FOUND
                );
            }

            existing.status = RELEASED;
            await existing.save({ transaction });
            return { restored: true };
        });
    }
}

module.exports = FlightRepository;
