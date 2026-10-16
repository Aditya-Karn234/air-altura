// Backoff for failed seat.restoration messages: one delay queue per entry (see message-retry).
// Kept apart from the subscriber so rabbitmq-config can declare the queues without a require cycle.
module.exports = {
    RETRY_DELAYS_MS: [5000, 30000, 300000],
};
