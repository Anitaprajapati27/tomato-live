# Architecture

Tomato Live is one deployable (a single Docker container) made of clear modules. Postgres is the source of truth. Redis holds disposable, fast-changing data: rider positions, the dispatch queue, and pub/sub for live tracking.

## 1. Goals and constraints

| Goal | How it is met |
|---|---|
| Assign the nearest free rider within seconds of READY | Event-driven: READY enqueues a job, a worker offers the order immediately |
| No order to two riders, no rider over capacity | Database constraints plus row locks with a fixed lock order (section 6) |
| Customers see the rider move live with an ETA | Redis pub/sub fanned out to Server-Sent Events (section 8) |
| Dispatch never runs inside an HTTP request | BullMQ worker consumes a queue |
| Survive restarts without losing orders | All durable state is in Postgres. Redis can be wiped and rebuilt. |
| Run on free hosting | One container (app plus Redis) on Render, Postgres on Neon |

## 2. System diagram

```mermaid
flowchart LR
  subgraph Clients
    CU["Customer app"]
    RE["Restaurant app"]
    RI["Rider app"]
    PP["Payment provider"]
  end

  subgraph Container["One deployable (Docker, Render)"]
    API["Fastify HTTP API"]
    SSE["SSE tracking gateway"]
    WK["BullMQ dispatch worker"]
    TM["Reaper 1s and offline sweeper 5s"]
    RD[("Redis: GEO set, queue, pub/sub")]
  end

  PG[("PostgreSQL on Neon")]
  LLM["LLM API (optional)"]

  CU -->|"orders, support"| API
  CU -.->|"live updates"| SSE
  RE -->|"status changes"| API
  RI -->|"pings, offers, accept"| API
  PP -->|"signed webhook"| API

  API --> PG
  API --> RD
  SSE --> RD
  WK --> RD
  WK --> PG
  TM --> PG
  TM --> RD
  API -.->|"tool-calling"| LLM
```

## 3. Modules

| Module (`src/modules/`) | Responsibility |
|---|---|
| `auth` | JWT plugin, `requireRole(...)` guard, register and login, admin seed |
| `orders` | State machine rules, the single transition function, create (idempotent) and read |
| `payments` | HMAC verification and the webhook handler |
| `riders` | Redis location store (GEO), pings, nearest-rider query, offline sweeper |
| `dispatch` | Queue, worker, offer creation, accept and decline, reaper |
| `tracking` | SSE route, shared Redis subscriber, ETA calculation |
| `support` | Read-only tools, LLM client with grounding check, rule-based answers, delay classifier |
| `eval` | Test hook that bulk-creates actors (enabled by an env flag) |

## 4. Order lifecycle (sequence)

```mermaid
sequenceDiagram
  participant C as Customer
  participant API as HTTP API
  participant PG as Postgres
  participant R as Redis
  participant W as Dispatch worker
  participant D as Rider

  C->>API: POST /api/orders with Idempotency-Key
  API->>PG: INSERT order PLACED, ON CONFLICT DO NOTHING
  Note over API,PG: Provider sends signed webhook
  API->>PG: Lock order, record payment, PLACED to ACCEPTED
  API->>R: publish status event
  Note over API,PG: Restaurant marks READY
  API->>R: enqueue dispatch job
  R->>W: job
  W->>R: GEOSEARCH nearest online riders
  W->>PG: Lock order and rider, recount load, INSERT offer
  D->>API: GET offers (polling)
  D->>API: POST accept
  API->>PG: Lock order, rider, offer then assign
  API->>R: publish assigned event
  D->>API: POST location every 5s
  API->>R: GEOADD and publish location
  R-->>C: SSE location event with ETA
  D->>API: PICKED_UP then DELIVERED
  API->>R: publish status events
  R-->>C: SSE status events, stream closes
```

## 5. Data model

```mermaid
erDiagram
  USERS ||--o| RIDERS : "rider profile"
  USERS ||--o{ ORDERS : "customer, restaurant, rider"
  ORDERS ||--o{ OFFERS : "offered to riders"
  USERS ||--o{ OFFERS : "receives"
  ORDERS ||--o{ PAYMENTS : "paid by"
  ORDERS ||--o{ ORDER_EVENTS : "audit trail"
```

| Table | Key columns | Notes |
|---|---|---|
| `users` | `id`, `role`, `name`, `email`, `password_hash`, `lat`, `lng` | Customers, restaurants, riders and admins. Restaurant location is the pickup point, customer location is the default drop. |
| `riders` | `user_id`, `capacity`, `status`, `last_seen` | `status` is ONLINE or OFFLINE and only changes on transitions, not on every ping |
| `orders` | `id`, `customer_id`, `restaurant_id`, `rider_id`, `status`, `payment_status`, `total`, `items`, pickup and drop coordinates, `idempotency_key`, `request_hash`, `delay_reason` | `UNIQUE (customer_id, idempotency_key)` |
| `offers` | `id`, `order_id`, `rider_id`, `status`, `expires_at` | OFFERED, ACCEPTED, EXPIRED, DECLINED. Partial unique index on `order_id` where status is OFFERED or ACCEPTED. |
| `payments` | `event_id` (primary key), `order_id`, `amount` | The provider's event id as primary key makes replays impossible to apply twice |
| `order_events` | `order_id`, `type`, `data`, `created_at` | Append-only audit log. It also feeds the delay classifier and support answers. |

Constraints that carry correctness:

- `UNIQUE (customer_id, idempotency_key)` means a retried create returns the same order.
- `UNIQUE (order_id) WHERE status IN ('OFFERED','ACCEPTED')` means an order can never have two live offers or two winners.
- `payments.event_id` primary key makes webhook processing idempotent at the database level.
- `CHECK` constraints on status and role values, `capacity > 0`, `total >= 0`.

## 6. Dispatch and concurrency

### Offer lifecycle

1. The order becomes READY. The status hook enqueues a job with id `dispatch-<orderId>` (a duplicate job for the same order is ignored while one is waiting).
2. The worker finds nearby online riders with Redis `GEOSEARCH`, nearest first, and skips riders who already received this order in the last 90 seconds.
3. For each candidate it tries to create **one** offer in a transaction (below). First success wins, and the loop stops.
4. The rider polls `GET /api/riders/:id/offers` and calls accept within 30 seconds.
5. If the offer expires or is declined, the next dispatch skips that rider and offers the order to the next nearest. Offers are sequential, one rider at a time per order.

### The reaper

A timer runs every second against Postgres (not Redis):

- Marks overdue OFFERED offers as EXPIRED and logs `OFFER_EXPIRED`.
- Finds READY orders with no rider and no live offer, and re-queues them. A Redis `SET NX EX 3` throttle limits this to once per order every 3 seconds, so hundreds of waiting orders cannot flood the queue.

Because it reads Postgres, a Redis restart cannot strand an order.

### Invariants and what enforces them

| Invariant | Mechanism |
|---|---|
| An order never has two live offers | Partial unique index. An insert from a racing worker fails or does nothing. |
| An order is never assigned to two riders | Assignment is `UPDATE orders SET rider_id = $rider WHERE id = $id AND rider_id IS NULL AND status = 'READY'`, executed while the order row is locked |
| A rider never exceeds capacity | The rider row is locked, then load is **recounted inside the lock**: assigned orders in READY or PICKED_UP, plus unexpired pending offers. Checked when creating an offer and again at accept time. |
| Accept vs cancel on one order is consistent | Both lock the order row first, so they run one after the other. Whichever runs second sees the other's result (`ORDER_NOT_AVAILABLE` or a cancelled order). |
| Accept at the exact moment of expiry gives one answer | The offer row is locked and `expires_at <= now()` is evaluated in the database, so the outcome flips once and never back |
| No deadlocks | Every path locks in the same order: **order, then rider, then offer** |

### Capacity accounting

Load counts pending offers as well as assigned orders. A rider with capacity 2 who is holding two unanswered offers is not offered a third. The accept path repeats the check so that even a hand-made over-allocation (the race tests create one) cannot be accepted past capacity: the rider gets `409 AT_CAPACITY`.

## 7. Rider locations

Pings arrive every 5 seconds per rider. One ping is a single Redis transaction (`MULTI`):

- `GEOADD riders:geo` stores the position for radius queries.
- `ZADD riders:lastseen` stores the last-ping time.
- `HSET rider:loc:<id>` stores the latest position and heading.
- `PUBLISH ch:rider:<id>` pushes it to live trackers.

Postgres is **not** touched per ping. It is updated only when a rider flips from offline to online.

**Offline after 60 seconds of silence**, in two layers:

1. Queries ignore stale riders immediately by checking `lastseen` against the cutoff.
2. A sweeper every 5 seconds removes stale riders from the GEO set and marks them OFFLINE in Postgres. A small Lua script re-checks staleness atomically before removing, so a rider who pings at the last instant is not removed by mistake.

On startup the server reconciles Postgres with whatever Redis still knows.

## 8. Live tracking and ETA

- **Transport: SSE.** Plain HTTP, easy to test, automatic reconnection in browsers.
- **Fan-out:** each service instance keeps one Redis subscriber shared by all SSE connections. Order status and assignment events go to `ch:order:<id>`, rider pings to `ch:rider:<id>`.
- **No missed events:** the handler subscribes first, then reads the order from Postgres, then sends a `snapshot`. Events are processed one at a time, and a forward-only status rank ignores duplicates and anything older than the snapshot.
- **Reconnects** always start with a fresh snapshot, so messages lost while disconnected do not matter.
- **Lifecycle:** a 15-second heartbeat keeps proxies from closing idle streams, and the stream ends after DELIVERED or CANCELLED.
- **Access:** same rules as reading the order. `?access_token=` is accepted for browser `EventSource`.

**ETA** (recomputed on every ping):

| Status | Formula |
|---|---|
| READY with a rider | rider to restaurant, plus restaurant to customer |
| PICKED_UP | rider to customer |
| DELIVERED | 0 |
| No rider, cancelled, or location stale (over 60 s) | `null`, never a guess |

Distance is the haversine straight line multiplied by 1.3 (road factor), divided by 20 km/h (configurable).

## 9. Payments

Order flow: an order is created PLACED and unpaid. The `payment.succeeded` webhook marks it PAID and moves it to ACCEPTED in the same transaction, so a restaurant cannot accept before payment (`409 PAYMENT_REQUIRED`).

Webhook checks, in this order:

1. **Raw body:** the route uses its own body parser that keeps the exact bytes, because the HMAC covers `"<t>.<raw body>"`. Re-serialised JSON would not match.
2. **Signature:** HMAC-SHA256 with `timingSafeEqual` (constant time). Failure gives `401`. Nothing in the body is read before this passes.
3. **Timestamp:** within 5 minutes, checked after the signature is proven authentic, which blocks captured-and-resent old requests.
4. **Apply atomically:** lock the order row, check that the amount equals the order total (`422` otherwise), insert into `payments` with the event id as primary key. A conflict means a replay, which returns `200` with `duplicate: true` and no second effect.
5. The same event id used for a different order gives `409`.

## 10. AI support

`POST /api/support/ask` answers "where is my order?" and "why is it late?" from real data.

**Tools** (read-only, all run under the caller's identity, so a customer can only reach their own orders): `list_my_orders`, `get_order_status`, `get_order_timeline`, `get_delay_analysis`.

**Two modes, same tools:**

- **`llm` mode** (when `LLM_*` is configured): an OpenAI-compatible tool-calling loop. The model must reply with JSON `{answer, order_id, status}`. The answer is accepted only if the model actually called `get_order_status`, the `order_id` was one it fetched, and the `status` it states equals the real status. For "why is it late" it must also have called `get_delay_analysis`.
- **`rules` mode** (no key, timeout, rate limit, or failed check): the same tools are called by code and the answer is built from templates over their output.

Further guards: the customer's text is treated as untrusted data in the prompt, ETA is `null` when the rider's location is stale, and the response always includes the real `facts` and the list of `tools_used` so any answer can be checked.

**Delay classification** is deterministic code (it feeds both support and `GET /api/ops/delays`), with the result saved to `orders.delay_reason`:

| Code | Condition |
|---|---|
| `PAYMENT_PENDING` | PLACED and unpaid for over 5 minutes |
| `RESTAURANT_PREP_DELAY` | ACCEPTED for over 25 minutes |
| `NO_RIDERS_NEARBY` | READY over 3 minutes, no rider, none online nearby |
| `RIDER_NOT_ACCEPTING` | same, offers were expired or declined |
| `ALL_RIDERS_BUSY` | same, riders nearby but none free |
| `RIDER_SLOW_TO_PICKUP` | rider assigned over 12 minutes ago, not yet picked up |
| `RIDER_UNREACHABLE` | rider assigned or carrying, no location for over 60 seconds |
| `DELIVERY_TAKING_LONG` | PICKED_UP for over 35 minutes |

## 11. Auth, validation, errors

- JWT with roles `customer`, `restaurant`, `rider`, `admin`. `requireRole(...)` runs in `onRequest`, so authentication happens before body validation (an unauthenticated request with a bad body gets `401`, not `400`).
- Ownership checks live in the service layer (a restaurant can only change its own orders, a rider only the order assigned to them).
- Input is validated with JSON Schema (Fastify) and zod. Every failure uses `{ "error": { "code", "message", "details" } }`. Error handlers are registered before any route so every route inherits them.
- Rate limiting runs as a global `onRequest` hook: per verified user (anonymous requests per IP), one atomic Redis Lua call per request, fail-open if Redis is down.

## 12. Deployment topology

```
Render free web service (one Docker container, started by tini)
  |- redis-server  (127.0.0.1 only, no persistence)
  |- node dist/db/migrate.js   (idempotent schema, runs on every boot)
  '- node dist/server.js       (HTTP + worker + reaper + sweeper)

Neon Postgres (pooled connection string)   <- durable state
UptimeRobot pings /health every 5 minutes   <- keeps the free instance awake
```

## 13. Trade-offs and alternatives

| Decision | Chosen | Alternative | Why |
|---|---|---|---|
| Deployable | One container (monolith with modules) | Separate API, worker, tracking services | The brief allows it, it is simpler to run, and the module boundaries keep a later split easy |
| Concurrency control | Postgres row locks plus unique indexes | Redis distributed locks | The invariants live next to the data, so they hold even if Redis is wiped or a worker crashes mid-way |
| Offering | One rider at a time per order, nearest first | Broadcast to several riders, first accept wins | Matches the brief ("moves to the next rider") and makes "never two riders" trivial. Cost: slower when riders ignore offers. |
| Rider location store | Redis GEO plus last-seen ZSET | PostGIS | Pings are high frequency and short-lived, and Redis writes are cheap. Postgres sees none of them. |
| Realtime | SSE | WebSocket | One-way data, plain HTTP, reconnects for free, no extra library needed to test |
| Redis hosting | Inside the container | Managed Redis (Upstash and similar) | Free managed tiers cap daily commands far below what 100 riders pinging every 5 s needs. Redis here only holds disposable data. |
| Offer delivery | Rider polls `GET /offers` (required hook) | Push over SSE or WebSocket | The test contract specifies the polling endpoint. Push would reduce load and latency. |
| Offer expiry | 1-second reaper over Postgres | Delayed queue jobs per offer | The reaper is self-healing and does not depend on Redis surviving, at the cost of up to 1 second of timing slack |
| Payment acceptance | Webhook moves PLACED to ACCEPTED automatically | Restaurant accepts after payment | "Accept only after payment succeeds" is enforced by the system, and the restaurant's own accept call stays a harmless no-op |
| Support answers | LLM with verification, rules as fallback | LLM only | Free LLM tiers are rate limited, and a wrong status is worse than a plain one |
| ETA | Straight line x 1.3 at fixed speed | Routing engine | No external dependency, always available, clearly labelled as an estimate |
| Rate limiting | Fixed window in Redis, per user | Sliding window or token bucket | Simplest atomic implementation. A client can burst up to 2x the limit across a window boundary, which is acceptable for abuse protection. |

## 14. Failure modes

| Failure | Effect | Recovery |
|---|---|---|
| Redis restarts | Locations and queued jobs are lost | Riders re-ping within 5 s. The reaper re-queues READY orders from Postgres. Open SSE clients reconnect and get a snapshot. |
| App restarts | In-flight HTTP requests fail | Orders, offers and payments are in Postgres. Timers and the worker restart with the process. |
| Worker crashes mid-dispatch | A transaction rolls back, so no half-created offer | The reaper re-queues the order within seconds |
| Duplicate webhook or order retry | No second effect | Database uniqueness (event id, idempotency key) |
| Rider stops pinging | Excluded from new offers immediately, marked offline within about 5 s | Resumes on the next ping. Orders already held are not reassigned (known gap). |
| LLM down or rate limited | Support runs in `rules` mode | Automatic, per request |
| Instance asleep (free tier) | First request is slow | Monitor pings `/health` every 5 minutes |

## 15. Scale: 50,000 orders a day in one city

Rough estimates, not measurements:

- 50,000 orders a day is about 0.6 orders per second on average. Even at 10x for lunch and dinner peaks that is about 6 orders per second, well inside what one instance with one Postgres handles.
- 5,000 riders pinging every 5 seconds is about 1,000 writes per second. These go to Redis only (one pipelined transaction each).
- The live test (100 riders, 300 orders in 2 minutes, on a free shared CPU) ran with zero invariant violations and HTTP p95 of about 250 ms.

What changes first as load grows:

1. Run several app instances. The queue, pub/sub, row locks and unique indexes already work across instances, but Redis must move out of the container to a managed instance.
2. Split the dispatch worker into its own process and scale it by `DISPATCH_CONCURRENCY`.
3. Add a Postgres read replica for tracking and ops queries, and partition or archive `order_events`.
4. Move offers to push delivery, and reduce polling.
5. Shard dispatch by geographic cell so each worker only considers nearby riders.

## 16. Next steps

- Reassign orders when a rider goes silent after accepting.
- Batching two orders on one route and surge-aware assignment (the bonus items).
- Routing-engine ETAs and per-restaurant prep-time baselines for delay detection.
- JWT revocation, and a short-lived token for SSE instead of a query-string token.
