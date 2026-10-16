/*
 * Message retry — what a consumer does with a message it could not process.
 *
 * Queues for a main queue Q (declared by retryTopology, asserted in rabbitmq-config):
 *   Q              the main queue. Its arguments are unchanged, so an existing broker keeps working.
 *   Q.retry.<n>    holds a message for a fixed delay (x-message-ttl), then dead-letters it back
 *                  to Q through the default exchange. One queue per delay, because RabbitMQ only
 *                  expires the message at the head of a queue.
 *   Q.dead         messages that cannot be processed. Nothing consumes it: a person inspects and
 *                  replays them (diagnose.sh reports how many are waiting).
 *
 * Transient failure (database down, timeout)  → copy to the next retry queue, ack the original.
 * Permanent failure (bad JSON, invalid fields) → copy to Q.dead, ack the original.
 * Out of attempts                              → Q.dead.
 * If the copy itself cannot be sent, the original is nacked with requeue so nothing is lost.
 *
 * The attempt count travels in the x-attempt header. The original headers (x-request-id) are
 * kept, so retried attempts still log under the request that caused them.
 */

const ATTEMPT_HEADER = 'x-attempt';

function retryQueueName(queue, index) {
    return `${queue}.retry.${index + 1}`;
}

function deadLetterQueueName(queue) {
    return `${queue}.dead`;
}

// [{ name, options }] for the retry queues and the dead-letter queue of `queue`
function retryTopology(queue, delaysMs) {
    return [
        ...delaysMs.map((ttl, i) => ({
            name: retryQueueName(queue, i),
            options: {
                durable: true,
                arguments: {
                    'x-message-ttl': ttl,
                    'x-dead-letter-exchange': '',
                    'x-dead-letter-routing-key': queue,
                },
            },
        })),
        { name: deadLetterQueueName(queue), options: { durable: true } },
    ];
}

function attemptOf(message) {
    return Number(message.properties.headers?.[ATTEMPT_HEADER]) || 0;
}

/*
 * Moves a failed message on, and acks the original.
 *
 * options:
 *   queue        main queue name
 *   delaysMs     retry delays; attempts beyond the list reuse the last (longest) delay
 *   maxAttempts  retries allowed before the message is dead-lettered
 *   permanent    true when retrying cannot help
 *   reason       short error description, stored in x-last-error
 *
 * Returns { action: 'retry' | 'dead-letter' | 'requeue', target? }.
 */
function retryOrDeadLetter(channel, message, { queue, delaysMs, maxAttempts, permanent, reason }) {
    const attempt = attemptOf(message) + 1;
    const deadLetter = permanent || attempt > maxAttempts;
    const target = deadLetter
        ? deadLetterQueueName(queue)
        : retryQueueName(queue, Math.min(attempt, delaysMs.length) - 1);

    try {
        channel.sendToQueue(target, message.content, {
            persistent: true,
            contentType: message.properties.contentType || 'application/json',
            headers: {
                ...(message.properties.headers || {}),
                [ATTEMPT_HEADER]: attempt,
                'x-last-error': String(reason || '').slice(0, 500),
                'x-original-queue': queue,
            },
        });
        channel.ack(message);
        return { action: deadLetter ? 'dead-letter' : 'retry', target, attempt };
    } catch {
        // The channel is unusable; leave the original with RabbitMQ to redeliver
        channel.nack(message, false, true);
        return { action: 'requeue' };
    }
}

module.exports = { ATTEMPT_HEADER, retryTopology, retryQueueName, deadLetterQueueName, attemptOf, retryOrDeadLetter };
