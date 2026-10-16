// Backoff for failed booking.confirmed messages: one delay queue per entry (see message-retry).
// Kept apart from the subscriber so rabbitmq-config can declare the queues without a require cycle.
module.exports = {
    RETRY_DELAYS_MS: [10000, 60000, 300000],
};
