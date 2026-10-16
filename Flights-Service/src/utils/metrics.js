/*
 * Metrics (Prometheus, prom-client)
 *
 * Served by startMetricsServer() on METRICS_PORT (default 9101) — an internal port that is not
 * published, so only Prometheus inside the Docker network can scrape it.
 *
 * Every metric carries service="flights-service". Alert rules: observability/alerts.yml.
 */

const http = require('node:http');
const client = require('prom-client');

const registry = new client.Registry();
registry.setDefaultLabels({ service: 'flights-service' });

const httpDuration = new client.Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request duration by route and status',
    labelNames: ['method', 'route', 'status'],
    buckets: [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
});

const seatReservations = new client.Counter({
    name: 'seat_reservations_total',
    help: 'Seat reservation requests by result (reserved, replayed, sold_out, not_found, conflict, error)',
    labelNames: ['result'],
    registers: [registry],
});

const seatRestorations = new client.Counter({
    name: 'seat_restorations_total',
    help: 'seat.restoration messages by result (restored, skipped, retry, dead_letter, requeue)',
    labelNames: ['result'],
    registers: [registry],
});

const searchCache = new client.Counter({
    name: 'search_cache_requests_total',
    help: 'Flight searches by cache result (hit, miss, bypass)',
    labelNames: ['result'],
    registers: [registry],
});

// Gauges read at scrape time. index.js supplies the readers, so this module doesn't depend on
// the database or RabbitMQ (and stays cheap to load in tests).
const collectors = {};
function gauge(name, help) {
    return new client.Gauge({
        name,
        help,
        registers: [registry],
        async collect() {
            const read = collectors[name];
            if (!read) return;
            try {
                this.set(await read());
            } catch {
                // A failed reading leaves the last value; readiness reports the dependency
            }
        },
    });
}
gauge('flightclasses_negative_seats', 'Cabins with a negative seat count — must always be 0 (overbooking)');
gauge('rabbitmq_connected', '1 while the RabbitMQ channel is up');
function setCollector(name, read) {
    collectors[name] = read;
}

// Route label: the matched Express route, never the raw URL (IDs would explode cardinality)
function routeOf(req) {
    const route = `${req.baseUrl || ''}${req.route?.path || ''}`;
    return route || 'unmatched';
}

function observeRequest(req, statusCode, durationMs) {
    httpDuration.labels(req.method, routeOf(req), String(statusCode)).observe(durationMs / 1000);
}

function startMetricsServer(port = parseInt(process.env.METRICS_PORT) || 9101) {
    client.collectDefaultMetrics({ register: registry });
    const server = http.createServer(async (req, res) => {
        if (req.url !== '/metrics') {
            res.writeHead(404);
            return res.end();
        }
        res.writeHead(200, { 'Content-Type': registry.contentType });
        res.end(await registry.metrics());
    });
    server.listen(port);
    return server;
}

module.exports = {
    registry,
    seatReservations,
    seatRestorations,
    searchCache,
    setCollector,
    observeRequest,
    startMetricsServer,
};
