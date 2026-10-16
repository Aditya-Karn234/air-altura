/*
 * Notifications Service — Entry Point
 *
 * A lightweight event-driven microservice with no HTTP server.
 * It connects to RabbitMQ and listens for events published by other services:
 *
 *   booking.confirmed → send booking confirmation email via Resend
 *
 * There is no Express server here — this service is purely a queue consumer.
 * It stays alive as long as the RabbitMQ connection is open.
 */

const { RabbitMQ, Logger } = require('./config');
const { subscribeBookingConfirmed } = require('./subscribers/booking-confirmed');

async function start() {
    // Register the consumer first: it is attached whenever a channel exists, so a broker that
    // is down at startup delays emails instead of stopping the service.
    await subscribeBookingConfirmed();
    await RabbitMQ.startRabbitMQ();

    Logger.info('Notifications Service running');
}

start();
