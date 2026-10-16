/*
 * A new success body per request. Controllers used to share one module-level object and mutate
 * it, so a field set for one request (e.g. a message) leaked into the next response.
 */
function newSuccessResponse() {
    return {
        success: true,
        message: 'Successfully completed the request',
        data: {},
        error: {}
    };
}
module.exports = newSuccessResponse;
