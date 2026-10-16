const {StatusCodes} = require('http-status-codes');
const {newSuccessResponse, newErrorResponse, ENUMS} = require('../utils/common');
const { SEAT_TYPE } = ENUMS;
const AppError = require('../utils/errors/app-error');
/**
 * Middleware: validateCreateRequest (Flights)
 * Guards the POST /flights route by checking that all required fields are present in req.body.
 *
 * Required: flightNumber, airplaneId, departureAirportId, arrivalAirportId, arrivalTime,
 *           departureTime, and seatClasses — one entry per cabin with price and totalSeats.
 *           (The legacy flight-level price/totalSeats shape is gone: seats live on the cabins.)
 * Responds 400 BAD_REQUEST immediately with a descriptive message if any field is missing.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
function validateCreateRequest(req, res, next){
    const ErrorResponse = newErrorResponse();
    if(!req.body.flightNumber){
        ErrorResponse.message = 'Something went wrong while creating flight';
        ErrorResponse.error = new AppError('Flight number not found in the oncoming request', StatusCodes.BAD_REQUEST);
        return res.status(StatusCodes.BAD_REQUEST).json(ErrorResponse);
    }
    if(!req.body.airplaneId){
        ErrorResponse.message = 'Something went wrong while creating flight';
        ErrorResponse.error = new AppError('Airplane ID not found in the oncoming request', StatusCodes.BAD_REQUEST);
        return res.status(StatusCodes.BAD_REQUEST).json(ErrorResponse);
    }
    if(!req.body.departureAirportId){
        ErrorResponse.message = 'Something went wrong while creating flight';
        ErrorResponse.error = new AppError('Departure airport ID not found in the oncoming request', StatusCodes.BAD_REQUEST);
        return res.status(StatusCodes.BAD_REQUEST).json(ErrorResponse);
    }
    if(!req.body.arrivalAirportId){
        ErrorResponse.message = 'Something went wrong while creating flight';
        ErrorResponse.error = new AppError('Arrival airport ID not found in the oncoming request', StatusCodes.BAD_REQUEST);
        return res.status(StatusCodes.BAD_REQUEST).json(ErrorResponse);
    }
    if(!req.body.arrivalTime){
        ErrorResponse.message = 'Something went wrong while creating flight';
        ErrorResponse.error = new AppError('Arrival time not found in the oncoming request', StatusCodes.BAD_REQUEST);
        return res.status(StatusCodes.BAD_REQUEST).json(ErrorResponse);
    }
    if(!req.body.departureTime){
        ErrorResponse.message = 'Something went wrong while creating flight';
        ErrorResponse.error = new AppError('Departure time not found in the oncoming request', StatusCodes.BAD_REQUEST);
        return res.status(StatusCodes.BAD_REQUEST).json(ErrorResponse);
    }
    // Seat inventory lives on the cabins: at least one, each with a known class, a price and seats
    const cabins = req.body.seatClasses;
    const validCabin = (c) => c && Object.values(SEAT_TYPE).includes(c.seatClass)
        && Number.isInteger(c.price) && c.price > 0
        && Number.isInteger(c.totalSeats) && c.totalSeats > 0;
    if(!Array.isArray(cabins) || cabins.length === 0 || !cabins.every(validCabin)
        || new Set(cabins.map(c => c.seatClass)).size !== cabins.length){
        ErrorResponse.message = 'Something went wrong while creating flight';
        ErrorResponse.error = new AppError('seatClasses must list each cabin once, with a positive integer price and totalSeats', StatusCodes.BAD_REQUEST);
        return res.status(StatusCodes.BAD_REQUEST).json(ErrorResponse);
    }
    next();
}


/**
 * Middleware: validateUpdateSeatsRequest (Flights)
 * Guards PATCH /flights/:id/seats. Every seat change must name the booking it belongs to
 * (that is what makes it idempotent and auditable) and the cabin it applies to.
 *
 * Required: :id, bookingId and seats as positive integers; seatClass one of the four cabins.
 * Responds 400 BAD_REQUEST with the first problem found; calls next() otherwise.
 */
function validateUpdateSeatsRequest(req,res,next){
    const ErrorResponse = newErrorResponse();
    const isPositiveInt = (v) => Number.isInteger(Number(v)) && Number(v) > 0 && String(v).trim() !== '';
    const problem =
        !isPositiveInt(req.params.id) ? 'flight id must be a positive integer' :
        !isPositiveInt(req.body.bookingId) ? 'bookingId must be a positive integer' :
        !isPositiveInt(req.body.seats) ? 'seats must be a positive integer' :
        !Object.values(SEAT_TYPE).includes(req.body.seatClass) ? `seatClass must be one of ${Object.values(SEAT_TYPE).join(', ')}` :
        null;

    if(problem){
        ErrorResponse.message = 'Something went wrong while updating flight';
        ErrorResponse.error = new AppError(problem, StatusCodes.BAD_REQUEST);
        return res.status(StatusCodes.BAD_REQUEST).json(ErrorResponse);
    }

    next();
}


module.exports = {validateCreateRequest,validateUpdateSeatsRequest};