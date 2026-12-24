# Tomato Live

Order dispatch and live tracking backend for a food-delivery platform (Round 2 build).

- **Live API:** https://tomato-live-l7o5.onrender.com
- **Interactive docs (OpenAPI / Swagger):** https://tomato-live-l7o5.onrender.com/docs
- **Health check:** https://tomato-live-l7o5.onrender.com/health
- **Repository:** https://github.com/Anitaprajapati27/tomato-live
- **Design document:** [ARCHITECTURE.md](./ARCHITECTURE.md)

When an order is marked READY, the nearest free rider is offered it. The rider has 30 seconds to accept, otherwise it moves to the next rider. No order can go to two riders and no rider can hold more orders than their capacity, even under parallel dispatch. Customers follow the rider live over Server-Sent Events with an ETA that updates on every location ping.

> The free Render instance sleeps when idle. A monitor pings `/health` every 5 minutes to keep it awake, but the very first request after a long gap can still take up to ~50 seconds.

---

## Quick start for reviewers

**Fastest check (about 20 seconds):** run the end-to-end script against the live server. It walks one order through payment (including a forged and a replayed webhook), dispatch, SSE tracking and AI support.

```bash
node scripts/smoke-live.mjs https://tomato-live-l7o5.onrender.com
```

**By hand in the browser:**

1. Open `/docs`.
2. Run `POST /api/eval/actors` with
   `{"riders":1,"restaurants":1,"customers":1,"near":{"lat":18.52,"lng":73.85},"rider_capacity":2}`.
   It returns ids and JWTs for each actor.
3. Click **Authorize** and paste the customer token, then `POST /api/orders` (an `Idempotency-Key` header is required).
4. Sign and send the payment webhook (see the walkthrough below), mark the order READY with the restaurant token, then accept the offer with the rider token.
5. Stream `GET /api/orders/:id/track` while posting rider locations.

### Test logins

| Role | How to get one |
|---|---|
| admin | email `admin@tomato.test`, password `ChangeMe12345` (the demo value set on the deployment) |
| customer / restaurant / rider | `POST /api/eval/actors` creates any number and returns their tokens. Or `POST /api/auth/register` with `role` set to customer, restaurant or rider. |

Webhook secret on the deployment: `whsec_aiopen_r2_test`.

---

## API contract

All endpoints are under `/api`. Auth is `Authorization: Bearer <jwt>`. Roles: `customer`, `restaurant`, `rider`, `admin`.

| Method and path | Who | Purpose |
|---|---|---|
| `POST /api/orders` | customer | Create an order. Requires an `Idempotency-Key` header. Returns the order JSON (`id`, `status`, `total`, ...). |
| `GET /api/orders/:id` | owner, assigned rider, admin | Read an order |
| `POST /api/orders/:id/status` | restaurant, rider, customer, admin | Move the order through the state machine |
| `GET /api/orders/:id/track` | customer, restaurant, assigned rider, admin | **SSE** live tracking (see below) |
| `POST /api/riders/:id/location` | the rider | Location ping (about every 5 s) |
| `GET /api/riders/:id/offers` | the rider, admin | `{"offers":[{"offer_id","order_id"}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | the rider | Accept an offer (within 30 s) |
| `POST /api/riders/:id/offers/:offerId/decline` | the rider | Decline, order moves to the next rider |
| `POST /api/payments/webhook` | payment provider | Signed webhook, `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` |
| `POST /api/support/ask` | customer, admin | AI support: "where is my order?", "why is it late?" |
| `GET /api/ops/delays` | admin | Delay reasons across all active orders |
| `GET /api/riders/nearby` | admin | Debug: nearest online riders to a point |
| `POST /api/auth/register`, `/login`, `GET /api/auth/me` | public / any | Auth |
| `POST /api/eval/actors` | public (env flag `ENABLE_EVAL=true`) | Test hook: bulk-create riders, restaurants, customers with tokens |
| `GET /health`, `GET /docs` | public | Health and OpenAPI UI |

Every error uses one format:

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "Cannot move order from PLACED to READY", "details": { } } }
```

### Live tracking (SSE)

`GET /api/orders/:id/track` streams these events, all with the same payload shape:

```json
{ "type": "location", "order_id": "...", "status": "READY", "rider_id": "...",
  "rider_location": { "lat": 18.52, "lng": 73.85, "ts": 1766300000000 },
  "eta_seconds": 412, "eta_at": "2026-12-24T10:30:00.000Z", "distance_km": 1.76, "ts": 1766300000123 }
```

| Event | When |
|---|---|
| `snapshot` | First event on every connection (current state) |
| `status` | The order status changed |
| `assigned` | A rider accepted the order |
| `location` | The rider pinged. ETA is recomputed every time. |

The stream closes after `DELIVERED` or `CANCELLED`. Browsers' `EventSource` cannot set headers, so `?access_token=<jwt>` is also accepted.

```bash
curl -N -H "Authorization: Bearer <customer-token>" https://tomato-live-l7o5.onrender.com/api/orders/<order-id>/track
```

---

## Feature status

| ID | Requirement | Status |
|---|---|---|
| M1 | Auth and roles (JWT), input validation, one error format | Done |
| M2 | Order state machine, idempotent order creation | Done |
| M3 | Rider locations in Redis GEO, offline after 60 s of silence | Done |
| M4 | Dispatch: nearest rider, 30 s accept window, safe under parallel dispatch | Done |
| M5 | Live tracking over SSE with an updating ETA | Done |
| M6 | Signed payment webhook, replay-safe, order accepted only after payment | Done |
| M7 | AI support grounded in order data via tool calls, delay classification | Done |
| G1 | Integration tests for dispatch races | Done (`scripts/test-races.mjs`) |
| G2 | Simulator: 100 moving riders, 300 orders | Done (`scripts/simulate.mjs`) |
| Bonus | Batching 2 orders on one route | Not done |
| Bonus | Surge-aware assignment | Not done |
| Bonus | Rate limiting | Done (per user, Redis)  |

### Measured result (live deployment, Render free instance)

`node scripts/simulate.mjs --base <live url> --riders 100 --orders 300 --minutes 2`

| Metric | Result |
|---|---|
| Double assignments, capacity breaches, accept/order mismatches | **0** |
| Orders created / delivered | 300 / 298 (the rest still in flight when the run ended) |
| Server errors (5xx) / network errors | 0 / 0 |
| HTTP latency | p50 100 ms, p95 251 ms |
| READY to accepted | p50 2.2 s. The p95 of about 33 s comes from the simulator deliberately ignoring 10% of offers, which correctly wait the full 30 s window. |

---

## How it works (short version)

```
HTTP API (Fastify) --> PostgreSQL (source of truth)
        |  \--> Redis: rider GEO set, BullMQ queue, pub/sub for SSE
        v
 BullMQ dispatch worker (never inside an HTTP request)
        ^
 Reaper (1 s): expires offers, re-queues READY orders that still need a rider
 Sweeper (5 s): marks silent riders offline
```

- **Dispatch safety is enforced by the database**, not only by application code: a partial unique index allows one live offer per order, and every accept/offer path locks rows in the same order (order, then rider, then offer) and recounts the rider's load inside the lock.
- **Payments:** the HMAC is checked against the raw request bytes in constant time, stale timestamps are rejected, and the event id is a primary key so replays have no second effect.
- **AI support:** an LLM can only call four read-only tools that run under the caller's identity. Its answer is accepted only if the status it claims equals the real status; otherwise a template answer built from the same tool data is returned. See [ARCHITECTURE.md](./ARCHITECTURE.md).

Full design, data model and trade-offs: **[ARCHITECTURE.md](./ARCHITECTURE.md)**.

---

## Walkthrough with curl

```bash
URL=https://tomato-live-l7o5.onrender.com

# 1. Create actors (returns ids and tokens)
curl -s -X POST $URL/api/eval/actors -H "content-type: application/json" \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":18.52,"lng":73.85},"rider_capacity":2}'

# 2. Rider comes online
curl -s -X POST $URL/api/riders/$RIDER_ID/location -H "Authorization: Bearer $RIDER_TOKEN" \
  -H "content-type: application/json" -d '{"lat":18.521,"lng":73.85}'

# 3. Customer places an order (idempotent: repeat with the same key and you get the same order)
curl -s -X POST $URL/api/orders -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Idempotency-Key: demo-1" -H "content-type: application/json" \
  -d "{\"restaurant_id\":\"$REST_ID\",\"items\":[{\"name\":\"Pizza\",\"price\":250,\"qty\":2}]}"

# 4. Payment provider sends a signed webhook (order moves PLACED -> ACCEPTED)
BODY="{\"id\":\"evt_demo_1\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"$ORDER_ID\",\"amount\":500}}"
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "whsec_aiopen_r2_test" | sed 's/^.* //')
curl -s -X POST $URL/api/payments/webhook -H "X-Signature: t=$T,v1=$SIG" \
  -H "content-type: application/json" -d "$BODY"

# 5. Restaurant marks the order READY (this triggers async dispatch)
curl -s -X POST $URL/api/orders/$ORDER_ID/status -H "Authorization: Bearer $REST_TOKEN" \
  -H "content-type: application/json" -d '{"status":"READY"}'

# 6. Rider sees and accepts the offer
curl -s $URL/api/riders/$RIDER_ID/offers -H "Authorization: Bearer $RIDER_TOKEN"
curl -s -X POST $URL/api/riders/$RIDER_ID/offers/$OFFER_ID/accept -H "Authorization: Bearer $RIDER_TOKEN"

# 7. Track live, then ask support
curl -N $URL/api/orders/$ORDER_ID/track -H "Authorization: Bearer $CUSTOMER_TOKEN"
curl -s -X POST $URL/api/support/ask -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "content-type: application/json" -d "{\"question\":\"where is my order?\",\"order_id\":\"$ORDER_ID\"}"
```

On Windows PowerShell use `curl.exe`, or just use Swagger at `/docs`. `scripts/smoke-live.mjs` does all of this automatically.

---
## Rate limiting

Per user (verified JWT), per IP for anonymous requests, in a fixed 60-second window kept in Redis. Over the limit you get `429` with `Retry-After` and `X-RateLimit-*` headers, in the standard error format. If Redis is unavailable the limiter lets requests through. `/health`, `/docs` and `/api/eval/actors` are exempt.

| Endpoint | Limit per minute | Keyed by |
|---|---|---|
| `POST /api/auth/login`, `/register` | 30 | IP |
| `POST /api/support/ask` | 60 | user |
| `POST /api/riders/:id/location` | 300 | user |
| `POST /api/orders` | 1200 | user |
| `GET /api/orders/:id/track` | 120 | user |
| `POST /api/payments/webhook` | 3000 | IP |
| everything else | 6000 (600 if anonymous) | user / IP |

Env: `RATE_LIMIT_ENABLED` (default true), `RATE_LIMIT_SCALE` (multiplies every limit). Try it: send 35 wrong-password logins in a minute and the last ones return 429.

## Run locally

Requirements: Node 20+, PostgreSQL, and Redis 6.2+ (needed for `GEOSEARCH`; Docker is the easiest way).

```bash
git clone https://github.com/Anitaprajapati27/tomato-live.git
cd tomato-live
npm install
cp .env.example .env            # then edit DATABASE_URL and JWT_SECRET
docker compose up -d            # Redis on localhost:6380 (REDIS_URL in .env.example matches)
npm run migrate                 # creates the tables (safe to re-run)
npm run dev                     # http://localhost:3000  (docs at /docs)
```

Production build and container:

```bash
npm run build && npm start
docker build -t tomato-live .   # runs Redis and the app together in one container
```

### Tests and tools

The numbered smoke scripts also talk to Postgres directly (to fake payment or backdate timestamps), so run them against a local server with `DATABASE_URL` set.

```bash
node --env-file=.env scripts/smoke-step3.mjs     # orders, state machine, idempotency
node --env-file=.env scripts/smoke-step4.mjs     # payment webhook: forged, replayed, tampered, stale
node --env-file=.env scripts/smoke-step5.mjs     # rider locations, nearest queries, offline detection
node --env-file=.env scripts/smoke-step6.mjs     # dispatch: nearest, expiry, capacity, 30-order race
node --env-file=.env scripts/smoke-step7.mjs     # SSE tracking and ETA
node --env-file=.env scripts/smoke-step8.mjs     # AI support and delay classification
node --env-file=.env scripts/test-races.mjs      # forced dispatch races (storm accepts, capacity, expiry, cancel)
node --env-file=.env scripts/simulate.mjs --riders 100 --orders 300 --minutes 2   # load simulator
node scripts/smoke-live.mjs https://tomato-live-l7o5.onrender.com                # end to end, any URL
```

`simulate.mjs` and `smoke-live.mjs` use only the public API and accept `--base <url>`.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | required | Postgres connection string (use a pooled URL on Neon) |
| `JWT_SECRET` | required | At least 16 characters |
| `REDIS_URL` | `redis://localhost:6379` | In the container it points to the bundled Redis |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC secret for the payment webhook |
| `WEBHOOK_TOLERANCE_SECONDS` | 300 | Max age of a webhook timestamp |
| `ENABLE_EVAL` | false | Enables `POST /api/eval/actors` |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | unset | Seeds an admin user at startup |
| `OFFER_TTL_SECONDS` | 30 | Accept window |
| `RIDER_OFFLINE_SECONDS` | 60 | Silence before a rider is offline |
| `DISPATCH_RADIUS_KM` | 5 | Search radius around the restaurant |
| `DISPATCH_CONCURRENCY` | 10 | Parallel dispatch jobs per instance |
| `REAPER_INTERVAL_MS` / `DISPATCH_RETRY_SECONDS` | 1000 / 3 | Offer expiry sweep and re-queue throttle |
| `SWEEP_INTERVAL_SECONDS` | 5 | Offline-rider sweep |
| `RIDER_AVG_SPEED_KMH` | 20 | Used for ETA |
| `PG_POOL_MAX` | 20 | Postgres pool size |
| `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` | unset | Optional OpenAI-compatible endpoint for AI support. Without them, support runs in `rules` mode. |
| `LLM_TIMEOUT_MS`, `SUPPORT_MODE` | 10000, `auto` | `SUPPORT_MODE=rules` disables the LLM |

---

## Project layout

```
src/
  app.ts, server.ts, config.ts, errors.ts, redis.ts
  db/            schema.sql, migrate.ts, pool.ts
  modules/
    auth/        JWT plugin, roles, register/login, admin seed
    orders/      state machine, service (transitions), routes, hooks
    payments/    HMAC verification, webhook route
    riders/      Redis location store, ping and nearby routes
    dispatch/    BullMQ queue and worker, dispatcher (offers), reaper, offer routes
    tracking/    SSE route, Redis pub/sub hub, ETA
    support/     tools, LLM client, rule-based answers, delay classifier, routes
    eval/        test-hook route
scripts/         smoke tests, race tests, simulator
Dockerfile, docker-entrypoint.sh, docker-compose.yml
```

---

## Known limitations and what I would do next

- **A rider who goes silent after accepting keeps the order.** I would unassign after a grace period and re-dispatch.
- **ETA is straight-line distance x 1.3 at a fixed speed.** A routing engine (OSRM) plus smoothing from observed speed would be the next step.
- **Redis is bundled in the container and is disposable.** Postgres holds all durable state and the reaper rebuilds dispatch work from it, but a managed Redis is the right call once there is more than one instance.
- **Riders poll for offers** (the required `GET /offers` hook). Pushing offers over SSE would cut latency and load.
- **Fixed delay thresholds** in support/ops. Per-restaurant prep times and a quoted delivery ETA would make them meaningful.
- - **No refunds, JWTs live 7 days with no revocation,** and SSE accepts a token in the query string (it can appear in logs).
- **Bonus features (batching, surge-aware assignment) are not implemented.**

---

## AI usage log

<!-- EDIT THIS SECTION so it exactly matches what you did. Keep it honest. -->

I used AI assistance on this project and want to be explicit about how.

| Tool | Used for |
|---|---|
| Claude (Anthropic) | Planning the architecture and build order, drafting module code and the test and simulator scripts step by step, and diagnosing setup and deployment errors (Docker/WSL, Neon, Render). |
| Google Gemini API | At runtime only: powers the optional `llm` mode of `POST /api/support/ask`. It was not used to write code. |

What I did myself: set up the environment and accounts, ran every test script locally and against the live deployment, debugged the problems that came up along the way (for example a misplaced folder, missing migrations, a wrong database URL on Render, and a missing `/health` route), and made the deployment decisions.
