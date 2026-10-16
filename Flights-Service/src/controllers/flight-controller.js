const { FlightService } = require('../services');
const {StatusCodes} = require('http-status-codes');
const {newSuccessResponse, newErrorResponse} = require('../utils/common');


/**
 * POST /api/v1/flights
 * Reads all required flight fields from req.body and delegates creation to FlightService.
 * The middleware validateCreateRequest runs before this and guarantees required fields are present.
 *
 * Request body: { flightNumber, airplaneId, departureAirportId, arrivalAirportId,
 *                 departureTime, arrivalTime, boardingGate,
 *                 seatClasses: [{ seatClass, price, totalSeats }, ...] }
 * Response 201: { success: true, data: <Flight> }
 * Response 4xx/5xx: { success: false, error: <AppError> }
 */
async function createFlight(req,res){
    const SuccessResponse = newSuccessResponse();
    const ErrorResponse = newErrorResponse();
    try {
        const flight = await FlightService.createFlight({
            flightNumber:       req.body.flightNumber,
            airplaneId:         req.body.airplaneId,
            departureAirportId: req.body.departureAirportId,
            arrivalAirportId:   req.body.arrivalAirportId,
            arrivalTime:        req.body.arrivalTime,
            departureTime:      req.body.departureTime,
            price:              req.body.price,
            boardingGate:       req.body.boardingGate,
            seatClasses:        req.body.seatClasses   // one entry per cabin offered
        });
        SuccessResponse.data = flight;
        return res.status(
            StatusCodes.CREATED
        ).json(SuccessResponse);
    } catch (error) {
        ErrorResponse.error = error;
        return res.status(error.statusCode).json(ErrorResponse);
    }
}

/**
 * GET /api/v1/flights
 * Passes all query parameters (trips, price, travellers, tripDate, sort) to FlightService.getAllFlights,
 * which builds dynamic WHERE/ORDER clauses before hitting the database.
 *
 * Response 200: { success: true, data: <Flight[]> }
 * Response 4xx/5xx: { success: false, error: <AppError> }
 */
async function getAllFlights(req,res){
    const SuccessResponse = newSuccessResponse();
    const ErrorResponse = newErrorResponse();
    try {
        const flights = await FlightService.getAllFlights(req.query);
        SuccessResponse.data = flights;
        res.status(StatusCodes.OK).json(SuccessResponse);
    } catch (error) {
        ErrorResponse.error = error;
        res.status(error.statusCode).json(ErrorResponse);
    }
}


/**
 * GET /api/v1/flights/:id
 * Fetches a single flight by its primary key from req.params.id.
 * Consumed by the Booking Service to retrieve flight details before confirming a booking.
 *
 * Response 200: { success: true, data: <Flight> }
 * Response 404: flight not found.
 * Response 500: unexpected database error.
 */
async function getFlight(req,res){
    const SuccessResponse = newSuccessResponse();
    const ErrorResponse = newErrorResponse();
    try {
        const id = req.params.id;
        const flight = await FlightService.getFlight(id);
        SuccessResponse.data = flight;
        res.status(StatusCodes.OK).json(SuccessResponse);
    } catch (error) {
         ErrorResponse.error = error;
        res.status(error.statusCode).json(ErrorResponse);
    }
}

/**
 * PATCH /api/v1/flights/:id/seats
 * Takes seats for one booking — called by the Booking Service when a booking is created.
 * Idempotent per bookingId: repeating the call returns the same reservation without taking
 * seats twice. Seats are given back only through the seat.restoration queue.
 *
 * Request body : { bookingId: <int>, seats: <int>, seatClass: <cabin> }
 * Response 200 : { success: true, data: { reservation, replayed } }
 * Response 400 : invalid body, or not enough seats left
 * Response 404 : the flight has no such cabin
 * Response 409 : this booking's seats were already released
 */
async function updateSeats(req,res){
    const SuccessResponse = newSuccessResponse();
    const ErrorResponse = newErrorResponse();
    try {
        const response = await FlightService.reserveSeats({
            bookingId: Number(req.body.bookingId),
            flightId:  Number(req.params.id),
            seats:     Number(req.body.seats),
            seatClass: req.body.seatClass
        });
        SuccessResponse.data= response;
        return res.status(StatusCodes.OK).json(SuccessResponse)
    } catch (error) {
        ErrorResponse.error = error;
        return res.status(error.statusCode || StatusCodes.INTERNAL_SERVER_ERROR).json(ErrorResponse);
    }

}

module.exports = {
    createFlight,
    getAllFlights,
    getFlight,
    updateSeats
}
