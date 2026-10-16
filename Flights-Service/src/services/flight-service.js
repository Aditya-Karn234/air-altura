
const { FlightRepository } = require('../repositories');

const AppError = require('../utils/errors/app-error');
const { StatusCodes } = require('http-status-codes');
const { compareTime } = require('../utils/helpers/datetime-helpers');
const { Op } = require('sequelize');
const { Redis } = require('../config');
const flightRepository = new FlightRepository();

// Search results cached for 4 hours.
// Results page shows only indicative "from" prices for discovery — seat counts
// and live prices are on FlightDetailPage which always hits the DB directly.
// The only stale "lie" is showing a possibly sold-out flight in results, which
// resolves immediately when the user clicks Select and sees the live detail page.
const CACHE_TTL = 4 * 60 * 60;

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;

// ?limit and ?offset: whole numbers, limit capped at MAX_PAGE_SIZE
function parsePage(filters){
    const limit = filters.limit === undefined ? DEFAULT_PAGE_SIZE : Number(filters.limit);
    const offset = filters.offset === undefined ? 0 : Number(filters.offset);
    if(!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE){
        throw new AppError(`limit must be a whole number between 1 and ${MAX_PAGE_SIZE}`, StatusCodes.BAD_REQUEST);
    }
    if(!Number.isInteger(offset) || offset < 0){
        throw new AppError('offset must be a whole number of 0 or more', StatusCodes.BAD_REQUEST);
    }
    return { limit, offset };
}

/**
 * Validates the departure/arrival times and creates a new flight record in the database.
 * When the request body contains a seatClasses array the repository creates the Flight and
 * all FlightClass rows together in one transaction (v2 path).
 * Without seatClasses the legacy single-row create is used (backward compat).
 *
 * @param {Object}  data             - Flight fields passed from the controller.
 * @param {Array}   [data.seatClasses] - Optional cabin-class array: [{ seatClass, price, totalSeats }].
 * @returns {Promise<Flight>} The newly created Flight instance.
 */
async function createFlight(data){
    try{
        if(compareTime(data.departureTime, data.arrivalTime)){
            throw new AppError('Departure time must be before arrival time', StatusCodes.BAD_REQUEST);
        }
        const flight = data.seatClasses
            ? await flightRepository.createFlightWithClasses(data)
            : await flightRepository.create(data);
        return flight;
    }catch(error){
        if(error instanceof AppError) throw error;
        if(error.name == 'SequelizeValidationError'){
            let explanation = [];
            error.errors.forEach((err) => {
                explanation.push(err.message);
            });
            throw new AppError(explanation, StatusCodes.BAD_REQUEST);
        }
        throw new AppError('Cannot Create a new Flight Object', StatusCodes.INTERNAL_SERVER_ERROR);
    }
}


/**
 * Builds dynamic WHERE and ORDER clauses from URL query parameters, then fetches matching flights.
 *
 * Filters are split into two buckets:
 *  - flightFilter : conditions applied on the Flights table (trips, tripDate).
 *  - classFilter  : conditions applied on the FlightClasses table (price, travellers/seats).
 *    When classFilter is non-empty only flights that have at least one matching FlightClass row
 *    are returned (INNER JOIN behaviour in the repository).
 *
 * Supported query params:
 *  - trips      : "BOM-DEL"           → departureAirportId / arrivalAirportId exact match.
 *  - price      : "500-2000"          → BETWEEN on FlightClasses.price; open ranges supported.
 *  - travellers : "3"                 → FlightClasses.totalSeats >= N.
 *  - tripDate   : "2026-04-15"        → Flights departing on this calendar day.
 *  - sort       : "price_ASC,departureTime_DESC" → comma-separated column_DIRECTION pairs.
 *
 * @param {Object} filters - Parsed req.query object from Express.
 * @returns {Promise<Flight[]>} Array of matching Flight instances with nested associations.
 */
async function getAllFlights(filters){
    let flightFilter = {};
    let classFilter  = {};
    let sortFilter   = [];
    const endingTripTime = "23:59:59";

    // ?trips=BOM-DEL
    if(filters.trips){
        const [departureAirportId, arrivalAirportId] = filters.trips.split("-");
        if(departureAirportId == arrivalAirportId){
            throw new AppError('Departure and arrival airport cannot be the same', StatusCodes.BAD_REQUEST);
        }
        flightFilter.departureAirportId = departureAirportId;
        flightFilter.arrivalAirportId   = arrivalAirportId;
    }

    // ?price=500-2000  |  ?price=-2000 (no lower)  |  ?price=500 (no upper)
    // Price now lives on FlightClasses — filter goes into classFilter.
    if(filters.price){
        const [minPrice, maxPrice] = filters.price.split("-");
        classFilter.price = {
            [Op.between]: [
                (minPrice == '' ? 0 : minPrice),
                (maxPrice == undefined ? 1000000 : maxPrice)
            ]
        };
    }

    // ?travellers=3 — seat count now lives on FlightClasses — filter goes into classFilter.
    if(filters.travellers){
        classFilter.totalSeats = {
            [Op.gte]: filters.travellers
        };
    }

    // ?seatClass=business — exact-match filter on the cabin type, goes into classFilter.
    // When present, only flights that have that specific cabin are returned (INNER JOIN).
    if(filters.seatClass){
        classFilter.seatClass = filters.seatClass;
    }

    // ?stopType=DIRECT | ?stopType=ONE_STOP — exact match on the Flights table ENUM.
    if(filters.stopType){
        flightFilter.stopType = filters.stopType;
    }

    // ?tripDate=2026-04-15 — departure day range filter on the Flights table.
    // Lower bound is max(start of day, now) so past flights on today's date are excluded.
    // When no tripDate is given, still filter out departed flights with a plain > now check.
    if(filters.tripDate){
        const endOfDay   = new Date(filters.tripDate + ' ' + endingTripTime);
        const startOfDay = new Date(filters.tripDate);
        const now        = new Date();
        flightFilter.departureTime = {
            [Op.between]: [startOfDay > now ? startOfDay : now, endOfDay]
        };
    } else {
        flightFilter.departureTime = { [Op.gt]: new Date() };
    }

    // ?limit=50&offset=100 — every search is bounded. Without a limit, a search with no route
    // filter loaded all ~162,000 upcoming flights with their cabins and ran the process out of
    // memory, so one anonymous request could crash the service.
    const page = parsePage(filters);

    // ?sort=price_ASC,departureTime_DESC
    if(filters.sort){
        const params = filters.sort.split(",");
        sortFilter = params.map((param) => param.split("_"));
    }

    try {
        // Cache key: stable JSON of the full filters object so that different param orders
        // produce the same key (?trips=X&tripDate=Y == ?tripDate=Y&trips=X).
        const cacheKey = `flights:search:${JSON.stringify(filters, Object.keys(filters).sort())}`;

        try {
            const cached = await Redis.get(cacheKey);
            if(cached) return JSON.parse(cached);
        } catch {
            // Redis down — fall through to DB
        }

        const flights = await flightRepository.getAllFlights(flightFilter, classFilter, sortFilter, page);

        try {
            await Redis.set(cacheKey, JSON.stringify(flights), 'EX', CACHE_TTL);
        } catch {
            // Redis down — return result anyway
        }

        return flights;
    } catch(error) {
        if(error instanceof AppError) throw error;
        throw new AppError('Cannot Fetch data of all the Flights', StatusCodes.INTERNAL_SERVER_ERROR);
    }
}


/**
 * Fetches a single flight by primary key with all associations (Airplane, Airports, Cities,
 * FlightClasses, FlightStops) eager-loaded.
 * Used by the Booking Service to retrieve cabin pricing and availability before booking.
 *
 * @param {number} id - Primary key of the flight to fetch.
 * @returns {Promise<Flight>} The matching Flight instance with nested associations.
 */
async function getFlight(id){
    try {
        const flight = await flightRepository.getFlight(id);
        return flight;
    } catch(error) {
        if(error.statusCode == StatusCodes.NOT_FOUND){
            throw new AppError('The flight you requested is not present', error.statusCode);
        }
        throw new AppError('Cannot Fetch data of the flight', StatusCodes.INTERNAL_SERVER_ERROR);
    }
}

/**
 * Takes seats for a booking (PATCH /flights/:id/seats, called by the Booking Service).
 * Idempotent per bookingId — see FlightRepository.reserveSeats.
 *
 * @param {Object} data - { bookingId, flightId, seatClass, seats }
 * @returns {Promise<{ reservation, replayed }>}
 */
async function reserveSeats(data){
    try {
        return await flightRepository.reserveSeats(data);
    } catch(error) {
        if(error instanceof AppError) throw error;
        throw new AppError('Cannot update data of the flight', StatusCodes.INTERNAL_SERVER_ERROR);
    }
}

/**
 * Gives back a booking's seats (seat.restoration consumer). Idempotent per bookingId.
 *
 * Errors are rethrown as they are, so the consumer can tell a permanent failure (AppError,
 * e.g. the cabin no longer exists) from a transient one (database unreachable).
 *
 * @param {Object} data - { bookingId, flightId, seatClass, seats }
 * @returns {Promise<{ restored, reason? }>}
 */
async function releaseSeats(data){
    return flightRepository.releaseSeats(data);
}


module.exports = {
    createFlight,
    getAllFlights,
    getFlight,
    reserveSeats,
    releaseSeats
}
