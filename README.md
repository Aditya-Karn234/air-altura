# Air Altura

Air Altura is primarily an advanced airline booking system built as a full-stack microservices monorepo. The React frontend presents the system as a fictional airline website called "Air Altura" so the booking, payment, seat inventory, cancellation, and notification workflows can be tested end to end through a realistic user interface.

The repo includes an API gateway, flights service, booking service, notifications service, database/cache/queue infrastructure, and the Air Altura frontend demo.
## Architecture

<img width="1536" height="1024" alt="design_diagram_altura" src="https://github.com/user-attachments/assets/143767fe-bb07-4563-925c-4362e8a84c7a" />

## Run Locally

The fastest way to run the app is with Docker Compose from the repo root.

### Prerequisites

- Docker Desktop installed and running
- On Windows, use Docker Desktop with the WSL 2 backend enabled
- Git

### Start the app

```bash
git clone https://github.com/tejasganesh04/air-altura.git
cd air-altura
cp .env.docker.example .env.docker
docker compose up --build
```

Then open:

- Frontend: `http://localhost:5173`

The first startup can take a little while because MySQL initializes and the flights seed runs once.

### Windows Docker Desktop / WSL troubleshooting

If Docker Desktop repeatedly shows a popup like:

```text
WSL integration with distro 'Ubuntu' unexpectedly stopped
```

or `docker compose` fails with a Docker Desktop WSL error, the issue is usually Docker Desktop's WSL integration rather than this project.

Try this first:

```powershell
wsl --shutdown
```

Then fully quit and reopen Docker Desktop, wait until it says it is running, and run Docker Compose again from the repo root:

```powershell
docker compose up -d --build
```

If the popup keeps returning, open Docker Desktop and go to **Settings -> Resources -> WSL Integration**. Turn off integration for the affected `Ubuntu` distro and click **Apply & restart**. This project can still be run from PowerShell or Command Prompt without enabling per-distro Ubuntu integration.

### Stop the app

```bash
docker compose down
```

To also remove local Docker volumes and reset all seeded/local data:

```bash
docker compose down -v
```

### What starts

`docker compose up` starts:

- Frontend on `5173`
- API Gateway on `5000`
- Flights Service on `3000` (localhost only)
- Booking Service on `4000` (localhost only)
- MySQL on `3307`, Redis on `6380`, RabbitMQ on `5672`, RabbitMQ Management UI on `15672` (localhost only)
- Two one-shot setup containers: `db-users` (creates a MySQL user per service) and `flights-seeder` (migrations and seed data)

Only the gateway and the frontend listen on all interfaces; everything else binds to `127.0.0.1`, so it is reachable from your machine (for `diagnose.sh`, tests and database tools) but not from the network.

Every host port can be changed if it is taken, e.g. `FLIGHTS_HOST_PORT=3001 docker compose up -d` (also `BOOKING_HOST_PORT`, `GATEWAY_HOST_PORT`, `FRONTEND_HOST_PORT`, `MYSQL_HOST_PORT`, `REDIS_HOST_PORT`, `RABBITMQ_HOST_PORT`, `RABBITMQ_UI_HOST_PORT`).

Optional monitoring: `docker compose --profile monitoring up -d` adds Prometheus on `http://localhost:9090` with the alert rules in `observability/alerts.yml`.

### Local data and tools

All databases and queues run locally in Docker containers.

- MySQL host for local tools: `127.0.0.1`, port `3307`
- MySQL root password: `MYSQL_ROOT_PASSWORD` in `.env.docker`
- Each service connects as its own user, limited to its own database: `auth_svc` (auth_db), `flights_svc` (FLIGHTS), `booking_svc` (bookings_db). Passwords: `AUTH_DB_PASSWORD`, `FLIGHTS_DB_PASSWORD`, `BOOKING_DB_PASSWORD`
- RabbitMQ UI: `http://localhost:15672`, login `guest` / `guest`

MySQL databases created by the stack:

- `auth_db`
- `FLIGHTS`
- `bookings_db`

### Email in local Docker

The app works without email configuration, but confirmation emails will only send if you provide valid Resend credentials.

Update `.env.docker` with:

```env
RESEND_API_KEY=your_resend_api_key
FROM_EMAIL=your_verified_sender@yourdomain.com
```

Then restart the notifications service:

```bash
docker compose up -d notifications-service
```

Notes:

- `onboarding@resend.dev` is only for limited testing.
- To send real emails to real users, use a verified domain in Resend.
- With the placeholder key every send is rejected and the message is moved to the `booking.confirmed.dead` queue, where `diagnose.sh` counts it. Nothing is silently dropped.

## Environment Files

For local Docker, this repo uses:

- `.env.docker.example` as the template
- `.env.docker` as your local working copy (gitignored)

Every container reads `.env.docker`, and `docker-compose.yml` doesn't override those values, so what you set there is what the services use. `diagnose.sh` fails if a required key is missing. Besides the database passwords, `INTERNAL_SERVICE_SECRET` is required: the gateway uses it to sign the user identity it forwards, and the Flights Service to authorise internal writes.

Do not commit real secrets.

## Production Email Setup

If someone deploys this project publicly, they should use their own Resend account and domain.

Required steps:

1. Create a Resend account.
2. Verify a domain or subdomain they control.
3. Generate their own `RESEND_API_KEY`.
4. Set `RESEND_API_KEY`.
5. Set `FROM_EMAIL`.
6. Deploy or restart the notifications service with those environment variables.

Without that setup, the app can still run, but booking confirmation emails will not be delivered.

## Services

| Service | Port | Responsibility |
|---|---:|---|
| Frontend | 5173 | React application |
| API Gateway | 5000 | Auth, signed identity, rate limiting, proxying (read-only for flight data) |
| Flights Service | 3000 (localhost) | Flights, search, seat inventory and reservation ledger |
| Booking Service | 4000 (localhost) | Booking lifecycle, payment flow, booking expiry, event outbox |
| Notifications Service | - | Queue consumer for confirmation emails (health on internal port 9100) |
| MySQL | 3307 (localhost) | Persistent storage, one user per service |
| Redis | 6380 (localhost) | Search cache, token blacklist, rate limits, idempotency response cache |
| RabbitMQ | 5672 (localhost) | Async events, retry and dead-letter queues |
| RabbitMQ UI | 15672 (localhost) | Queue inspection |

Every backend service also serves `/health`, `/ready` and Prometheus metrics on internal port `9101`.

## Main Features

- User registration and login
- Flight search by route, date, travellers, class, stops, and sorting
- Booking creation with reserved seats (never more than are left)
- 10-minute payment window
- Payment confirmation with idempotency protection that survives a Redis outage
- Automatic booking expiry and seat restoration
- Booking history
- Confirmation email after successful payment

## Technical Highlights

- Node.js microservices
- API Gateway as the single public backend entry point, with HMAC-signed identity for the services behind it
- MySQL with Sequelize migrations, a per-booking seat ledger, and a transactional outbox
- Redis for search caching, JWT blacklist, rate limits and replaying idempotent responses
- RabbitMQ for seat restoration and booking confirmation events, with retry and dead-letter queues
- Health/readiness endpoints, graceful shutdown, Prometheus metrics and alert rules
- Docker Compose for one-command local setup

## API Overview

All frontend API traffic goes through the API gateway on `http://localhost:5000/api/v1`.

### Auth

- `POST /auth/register` — limited to 20 requests per minute per IP (shared with login)
- `POST /auth/login`
- `POST /auth/logout`

### Flights (read-only through the gateway)

- `GET /flights` — search; `limit` (default 100, max 200) and `offset` page the results
- `GET /flights/:id`
- `GET /airports`, `/cities`, `/airplanes`

Creating or changing flight data (`POST /flights`, `PATCH /flights/:id/seats`, `DELETE /cities/:id`, ...) is not exposed through the gateway (405). Those routes are for services and operators: call the Flights Service on its internal port with `x-internal-auth: <INTERNAL_SERVICE_SECRET>`.

### Bookings (JWT required)

- `POST /booking` — optional `Idempotency-Key` header (the frontend sends one)
- `POST /booking/payment` — `Idempotency-Key` header required
- `POST /booking/cancel`
- `GET /booking/my-bookings`

## Technical Design

### Seat Inventory & Double-Booking Prevention

Each cabin (`FlightClasses` row) stores `capacity` (seats offered) and `totalSeats` (seats left). Seats are taken with one conditional statement:

```sql
UPDATE FlightClasses SET totalSeats = totalSeats - :seats
WHERE flightId = :flightId AND seatClass = :seatClass AND totalSeats >= :seats
```

The check and the decrement are atomic, so of two requests for the last seat only one updates a row; the other affects 0 rows and gets `400 Not enough seats available`. A `CHECK (totalSeats >= 0)` constraint backs this up in the database itself. An integration test fires 10 concurrent bookings at a 3-seat cabin and asserts exactly 3 succeed.

Every seat change is also recorded in `FLIGHTS.SeatReservations`, one row per booking, written in the same transaction:

- reserving the same booking twice is a no-op; releasing it twice is a no-op
- a release that arrives before its reservation leaves a tombstone, so the late reservation is refused
- seats held = `SUM(seats WHERE status = 'held')`, so `capacity - totalSeats` can be audited against it (`diagnose.sh` does)

### Creating a Booking: Booking First, Then Seats

The booking row and the seat count live in different databases, so they can't share a transaction. `createBooking`:

1. validates the request (1–9 seats, a known cabin) and reads the live flight
2. commits the booking as `initiated`, with `expiresAt` = now + 10 minutes
3. reserves the seats in the Flights Service, keyed by the booking ID (retried once on a timeout — safe, because it is idempotent)
4. if the reservation is refused, or its outcome is unknown, cancels the booking, which publishes a release that gives the seats back if they were taken

A booking row therefore always exists before seats are taken, and every way out of it (pay, cancel, expire) accounts for them. Calls to the Flights Service have a 5 s timeout and a circuit breaker (5 consecutive failures → fail fast for 30 s).

### Seat Expiry: Two Layers

- **Cron janitor** — every 5 minutes, cancels each `initiated` booking past its `expiresAt`, one transaction per booking, and publishes one `seat.restoration` event each.
- **Payment bouncer** — `/payment` refuses a booking past `expiresAt`, cancels it, and returns 400.

Both read the booking with `SELECT ... FOR UPDATE`, as does user cancellation. A payment and the cron can't both act on the same booking, and several Booking replicas running the cron don't double-cancel.

### Idempotency

`POST /booking/payment` requires an `Idempotency-Key` header; `POST /booking` accepts one.

- The key is claimed in MySQL (`bookings_db.IdempotencyKeys`, unique per user + endpoint + key) before the handler runs.
- A duplicate that arrives while the first request is running gets `409` with `Retry-After: 1`; one that arrives after it finished gets the stored response (`X-Request-Cached: true`).
- Completed 2xx responses are kept for 24 hours and also cached in Redis for fast replay. A failed request releases its key so the client can fix the request and retry with it. Reusing a key with a different body gets `422`.
- A claim whose request died is taken over after a 60 s lease.

Because the key lives in MySQL, a Redis outage no longer leaves payments unprotected. If MySQL itself is unreachable the endpoint answers `503` — the payment couldn't have been recorded anyway. Paying a booking that is already `booked` (e.g. after a page reload with a new key) succeeds without confirming it a second time.

### Events: Transactional Outbox, Retries and Dead Letters

`booking.confirmed` and `seat.restoration` are written to `bookings_db.OutboxEvents` in the same transaction as the status change that causes them, then published on a confirm channel. A relay (every 5 s, `FOR UPDATE SKIP LOCKED`) retries anything RabbitMQ hasn't confirmed, so a broker outage delays events instead of losing them. Delivery is at-least-once, and both consumers are idempotent: seat restoration by booking ID (the ledger), emails through Resend's idempotency key `booking-confirmed/<bookingId>`.

Consumers never requeue in a tight loop:

| Queue | Transient failure | Permanent failure |
|---|---|---|
| `seat.restoration` | delay queues 5 s → 30 s → 5 min (up to 20 attempts) | invalid message, unknown cabin → `seat.restoration.dead` |
| `booking.confirmed` | network, rate limit, Resend 5xx: 10 s → 60 s → 5 min (up to 5 attempts) | bad API key, invalid address, malformed message → `booking.confirmed.dead` |

Dead-letter queues are for a person to inspect (`x-last-error` header) and replay; `diagnose.sh` and the alert rules flag them.

Every service that talks to RabbitMQ reconnects on its own (every 5 s, `RABBITMQ_RECONNECT_DELAY_MS`), including when the broker is down at startup, re-asserts its queues and re-subscribes its consumers.

### Structured Logging & Request IDs

All four backend services write one JSON object per line to stdout:

```json
{"level":"info","message":"request completed","method":"POST","path":"/api/v1/booking/payment","status":200,"durationMs":41.2,"requestId":"5f0c…","service":"booking-service","timestamp":"2026-10-13T10:42:33.265Z"}
```

The API Gateway reuses the caller's `X-Request-Id` header or generates a UUID, returns it in the response, and forwards it to the downstream service. The booking service passes it on to the Flights Service over HTTP and stores it with every outbox event, so the RabbitMQ message carries it even when the relay sends it later. The Flights and Notifications consumers log under that same ID. Cron-triggered cancellations get their own `cron-<uuid>` ID. When a request fails, the frontend shows the ID as "Reference: …" so a customer can quote it to support.

The ID is held in `AsyncLocalStorage` (`src/utils/request-context.js` in each service), so code calls `Logger.info('…', { bookingId })` and never passes it by hand. Set `LOG_LEVEL` in `.env.docker` to change verbosity (default `info`). Container logs are rotated (5 × 10 MB per container).

To follow one request across services:

```bash
bash scripts/diagnose.sh --trace <request-id>
# or directly:
docker compose logs --no-log-prefix api-gateway booking-service flights-service notifications-service | grep '"requestId":"<request-id>"'
```

### Health, Shutdown and Metrics

- `GET /health` (liveness) and `GET /ready` (readiness) on the gateway, Flights and Booking; Notifications serves them on internal port 9100. Readiness requires the database; Redis, RabbitMQ and the outbox show as `degraded` when they're down. Docker health checks call `/ready`.
- `SIGTERM`/`SIGINT` stop new requests and scheduled work, let in-flight requests finish, and close RabbitMQ (unacked messages are requeued), the database and Redis, within 10 s.
- Prometheus metrics on internal port 9101: request latency by route and status, booking/payment/cancellation outcomes, seat reservations and restorations, email results, outbox backlog, stale unpaid bookings, RabbitMQ connectivity, the circuit breaker, and the count of cabins with a negative seat count (must stay 0). `observability/alerts.yml` turns these into 14 alerts.

### Redis Caching

Flight search results are cached in Redis. The key is a stable JSON serialisation of the query parameters (keys sorted, so `?trips=X&tripDate=Y` and `?tripDate=Y&trips=X` share it) plus the route's cache version:

- a search for one route is cached for 4 hours, and any seat change on a flight of that route bumps the version, so the next search reads live seat counts
- a search without a route is cached for 60 seconds
- flights that departed since a result was cached are dropped on every read
- concurrent misses for the same search share one database query

The flight detail page (used at booking time) always hits the DB directly. Every Redis call times out after 1 s and falls back to the database, never a 500.

### API Gateway Trust Model

The gateway verifies the JWT, strips any identity headers the client sent, and forwards `x-user-id`, `x-user-email` and a timestamp signed with HMAC-SHA256 (`INTERNAL_SERVICE_SECRET`). The Booking Service rejects identities that are unsigned, tampered with, or older than 5 minutes — so a forged `x-user-id` sent straight to the service gets `401`. Flight data is read-only through the gateway; the Flights Service requires `x-internal-auth` for every write. Each service has its own MySQL user with access to its own database only.

On logout, the token is added to a Redis blacklist (`blacklist:<token>`) checked on every authenticated request. If Redis is down that check is skipped (logged and counted in metrics), so bookings keep working.

Rate limits: 100 requests per minute per user on authenticated routes (per IP otherwise), and a separate 20 per minute per IP for login and register. Set `TRUST_PROXY` to the number of proxies in front of the gateway so `req.ip` is the real client. If Redis is down, requests are let through rather than failing.

### Multi-Cabin Schema

Flights have a separate `FlightClasses` table with one row per cabin (`economy`, `premium-economy`, `business`, `first-class`), each with its own `price`, `capacity` and `totalSeats`. Creating a flight requires its cabins and is atomic — if the `FlightClass` bulk insert fails, the parent `Flight` row is rolled back. `Flights.price` is the economy fare, used to sort search results.

---

## Future Scope

Features that are natural extensions to this system but not currently implemented:

**Booking experience**
- **Seat map selection** — individual seat assignment per passenger (requires a `Seats` table with row/column/status per flight, and a seat-hold mechanism similar to the current booking INITIATED state)
- **Round-trip booking** — link two one-way bookings into a single itinerary; calculate combined price and allow cancelling both legs together
- **Multi-city / stopover booking** — chain more than two flights into one reservation
- **Passenger details** — collect and store name, passport/ID, date of birth per traveller rather than just a seat count
- **PNR / boarding pass generation** — generate a unique PNR number and a PDF boarding pass on booking confirmation

**Payment**
- **Real payment gateway** — replace the simulated payment with Stripe or Razorpay; handle webhooks for async payment confirmation
- **Refund processing** — issue refunds on cancellation rather than only restoring seats; track refund status

**Inventory & scheduling**
- **Waitlisting** — queue users when a cabin is full; auto-confirm when a seat becomes available
- **Flight status** — track delays, gate changes, and cancellations; push notifications to affected passengers
- **Fare classes within a cabin** — multiple price tiers (saver, flexible, fully refundable) within the same cabin class

**User features**
- **Frequent flyer / loyalty points** — accrue and redeem miles per booking
- **Saved travellers** — store passenger profiles for faster repeat booking
- **Price alerts** — notify users when a watched route drops below a target price
- **Check-in flow** — online check-in window (e.g. 24 hours before departure), seat confirmation, digital boarding card

**Admin**
- **Admin UI** — a dashboard for creating flights, viewing bookings, and managing inventory (currently flight creation is API-only)
- **Analytics** — load factor per flight, revenue per route, cancellation rate

**Auth**
- **Social login** — OAuth with Google or GitHub (currently email/password only)
- **Email verification** — confirm email address on registration before allowing bookings

---

## Development Notes

- The notifications service has no API; its only HTTP server answers health checks on internal port 9100.
- The flights dataset is seeded through a one-time `flights-seeder` service. The seeders are safe to re-run after a partial failure (a partly seeded day is redone, complete days are skipped).
- On Windows, `.gitattributes` keeps shell scripts checked out with LF line endings; a CRLF entrypoint would stop every container from starting.
- The frontend is served from nginx in Docker, not the Vite dev server.

## Diagnostics

`scripts/diagnose.sh` checks the running Docker stack and reports `PASS` / `WARN` / `FAIL` for each item:

```bash
bash scripts/diagnose.sh               # all checks
bash scripts/diagnose.sh --since 1h    # scan a longer window of logs for errors
bash scripts/diagnose.sh --trace <id>  # every log line for one request ID, in time order
```

| Area | What it checks |
|---|---|
| Docker | daemon reachable, compose v2, `.env.docker` present with every required setting |
| Containers | each service running and healthy, `db-users` and seeder completed, restart counts (crash loops), OOM kills |
| HTTP | flight search through the gateway, frontend, each service's `/ready` (and which dependencies are down), notifications readiness, gateway returns `X-Request-Id` |
| MySQL | server up, all three databases exist, applied migrations vs files in the repo, upcoming flights left, unpaid bookings the cron should have cancelled, outbox events stuck over a minute, negative seat counts, seat ledger audit, connection usage |
| Redis | `PING`, memory and eviction, failed background saves, key counts per prefix |
| RabbitMQ | node up, memory/disk alarms, each queue's consumers / backlog / durability, dead-letter queue counts, messages waiting to be retried, client connection count |
| Logs | error lines per service in the window, with the request ID of the latest ones |

It needs only Docker and `curl` on the host; database commands run inside the containers. It exits `1` if any check fails, so it can be used in CI or a deploy script.

## Failure-Recovery Tests

`tests/failure-recovery` covers booking consistency, idempotency, messaging, trust boundaries and resilience under failure. The tests use Node's built-in test runner, so there's nothing extra to install. They do need each service's dependencies installed (`npm install` in each service folder).

**Unit tests** need no Docker. They run the real service code against fakes of the database, Redis, RabbitMQ, Resend and the Flights Service that can be made to fail:

```bash
node --test "tests/failure-recovery/unit/*.test.js"
```

- Booking consistency: booking-first reservation, sold-out and timed-out reservations cancel the booking, seat-count validation, payment under a row lock (no second confirmation, expiry handled after the lock is released), idempotent cancellation, the cron skipping a booking paid meanwhile, the outbox and its relay.
- Idempotency: replays, concurrent duplicates → one charge and `409`s, failed requests retryable, per-user keys, `422` on a reused key, abandoned claims, still protected with Redis down, `503` when the key store is down, booking creation with a key.
- Consumers: retry with backoff, dead-letter queues for poison messages and permanent errors, idempotent restoration, Resend idempotency key, HTML escaping, no customer emails in logs, request IDs carried over.
- Connections: broker restart and broker down at startup, reconnects once, re-registers consumers, retry/dead-letter queue topology, publisher confirms, graceful close.
- Trust boundaries: the real gateway router in front of the real Booking and Flights checks — writes refused, client identity headers stripped, forged/tampered/stale identities rejected.
- Resilience: circuit breaker, readiness checks, search cache invalidation, departed flights, single-flight misses, Redis down.

**Integration tests** run against the live Docker stack and **stop and restart containers**. Run them on a local stack only:

```bash
docker compose up -d --build
node --test --test-concurrency=1 "tests/failure-recovery/integration/*.test.js"
```

- Retried, concurrent, rejected-then-fixed and cross-user payments, counting the `booking.confirmed` messages actually queued.
- 10 concurrent buyers for the last 3 seats → exactly 3 bookings, seat count never negative, ledger balanced.
- A duplicate `seat.restoration` doesn't give seats back twice; a malformed one is dead-lettered.
- A cancellation made while RabbitMQ is down waits in the outbox and is delivered when it comes back.
- Flights Service down during a cancellation → restoration waits in the queue and seats come back when it restarts.
- RabbitMQ restart → persistent messages survive; every service reconnects without Docker restarting it, and a payment + cancellation flow end to end afterwards.

Override endpoints with `GATEWAY_URL`, `FLIGHTS_URL`, `RABBITMQ_API_URL` and `RABBITMQ_API_CREDENTIALS` (`user:pass`) if needed (e.g. `FLIGHTS_URL=http://localhost:3001` when the stack runs with `FLIGHTS_HOST_PORT=3001`).

## k6 Performance Testing

The `k6` project was used to benchmark the performance of the Flights Service under various configurations. The goal was to measure and optimize the latency and throughput of the `GET /api/v1/flights` endpoint, which is critical for the flight search functionality.

### Thought Process

1. **Stage 1 — No indexes, no cache (worst-case baseline):**
   - Dropped all foreign key constraints and composite indexes.
   - Flushed Redis to ensure no cached results.
   - Measured raw database performance under worst-case conditions.

2. **Stage 2 — All indexes, no cache:**
   - Recreated all necessary indexes and foreign key constraints.
   - Flushed Redis to ensure no cached results.
   - Measured the impact of indexing on database query performance.

3. **Stage 3 — Indexes + cache ceiling:**
   - Kept indexes in place.
   - Measured the best-case performance with a single cache key (pure cache-hit scenario).

4. **Stage 4 — Indexes + cache (realistic Pareto 80/20):**
   - Flushed Redis to start with a cold cache.
   - Simulated realistic traffic: 80% of requests targeting popular routes (cache hits) and 20% targeting random routes (cache misses).

### Results

Measured 2026-05-10 with 20 virtual users, before search results were paginated (they are now capped at 200 per page), so these numbers have not been re-measured since.

| Stage | Avg Latency | P95 Latency | Max Latency | Requests/sec |
|---|---|---|---|---|
| **1. No indexes, no cache** | 2590ms | 3180ms | 3520ms | 6.8 |
| **2. All indexes, no cache** | 84ms | 139ms | 296ms | 205 |
| **3. Indexes + cache ceiling** | 13ms | 19ms | 70ms | 1267 |
| **4. Indexes + cache (realistic)** | 27ms | 62ms | 256ms | 626 |

### Key Insights

- **Indexes:** Adding composite indexes reduced p95 latency from 3.18s to 139ms, a 22x improvement.
- **Redis Cache:** Leveraging a 4-hour TTL cache further reduced p95 latency to 62ms under realistic traffic.
- **Throughput:** The system achieved 626 requests per second under realistic traffic, with 80% of requests served from cache.

### Running the Tests

The `k6` tests are located in the `k6/` directory. To run the tests:

1. Install `k6`:
   ```bash
   choco install k6
   ```

2. Navigate to the `k6/` directory:
   ```bash
   cd k6
   ```

3. Run the desired test script:
   - **Stage 1:**
     ```bash
     k6 run bench-db.js
     ```
   - **Stage 2:**
     ```bash
     k6 run bench-db.js
     ```
   - **Stage 3:**
     ```bash
     k6 run bench-cache.js
     ```
   - **Stage 4:**
     ```bash
     k6 run bench-realistic.js
     ```

4. View the results in `k6/results.md` for detailed metrics and insights.
