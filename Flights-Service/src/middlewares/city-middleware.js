const {StatusCodes} = require('http-status-codes');
const {newSuccessResponse, newErrorResponse} = require('../utils/common');
const AppError = require('../utils/errors/app-error');
/**
 * Middleware: validateCreateRequest (Cities)
 * Guards the POST /cities route by verifying that name is present in req.body.
 * Responds 400 BAD_REQUEST if missing; calls next() to proceed to the controller otherwise.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
function validateCreateRequest(req,res,next){
    const ErrorResponse = newErrorResponse();
    if(!req.body.name){
        ErrorResponse.message = 'Something went wrong while creating city';
        ErrorResponse.error = new AppError('name not found in the oncoming request',StatusCodes.BAD_REQUEST)
        
        return res.status(StatusCodes.BAD_REQUEST).json(ErrorResponse);
    }
    next();
}

module.exports = {validateCreateRequest};