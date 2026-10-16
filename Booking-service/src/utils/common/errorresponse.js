/*
 * A new error body per request. Validators used to set ErrorResponse.message on a shared
 * module-level object, and that message then stuck to every later error response.
 */
function newErrorResponse() {
    return {
        success: false,
        message: 'Something went wrong',
        data: {},
        error: {}
    };
}
module.exports = newErrorResponse;
