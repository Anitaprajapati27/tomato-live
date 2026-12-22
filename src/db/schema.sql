CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role        TEXT NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name        TEXT NOT NULL,
  lat         DOUBLE PRECISION,
  lng         DOUBLE PRECISION,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS riders (
  user_id    UUID PRIMARY KEY REFERENCES users(id),
  capacity   INT NOT NULL DEFAULT 2 CHECK (capacity > 0),
  status     TEXT NOT NULL DEFAULT 'OFFLINE' CHECK (status IN ('ONLINE','OFFLINE')),
  last_seen  TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS orders (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     UUID NOT NULL REFERENCES users(id),
  restaurant_id   UUID NOT NULL REFERENCES users(id),
  rider_id        UUID REFERENCES users(id),
  status          TEXT NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status  TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING','PAID','FAILED')),
  total           NUMERIC(10,2) NOT NULL CHECK (total >= 0),
  items           JSONB NOT NULL DEFAULT '[]',
  pickup_lat      DOUBLE PRECISION NOT NULL,
  pickup_lng      DOUBLE PRECISION NOT NULL,
  drop_lat        DOUBLE PRECISION NOT NULL,
  drop_lng        DOUBLE PRECISION NOT NULL,
  idempotency_key TEXT NOT NULL,
  delay_reason    TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (customer_id, idempotency_key)          -- no duplicate orders on retry
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_rider_active ON orders(rider_id)
  WHERE status IN ('READY','PICKED_UP');           -- fast "how loaded is this rider"

CREATE TABLE IF NOT EXISTS offers (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    UUID NOT NULL REFERENCES orders(id),
  rider_id    UUID NOT NULL REFERENCES users(id),
  status      TEXT NOT NULL DEFAULT 'OFFERED'
              CHECK (status IN ('OFFERED','ACCEPTED','EXPIRED','DECLINED')),
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Never two live offers / winners for one order:
CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_offer_per_order
  ON offers(order_id) WHERE status IN ('OFFERED','ACCEPTED');
-- Never offer the same order to the same rider twice:


CREATE TABLE IF NOT EXISTS payments (
  event_id    TEXT PRIMARY KEY,                  -- webhook id => replay-proof
  order_id    UUID NOT NULL REFERENCES orders(id),
  amount      NUMERIC(10,2) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS order_events (          -- audit trail, also feeds the AI support feature
  id          BIGSERIAL PRIMARY KEY,
  order_id    UUID NOT NULL REFERENCES orders(id),
  type        TEXT NOT NULL,
  data        JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_events_order ON order_events(order_id, created_at);

ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_users_email ON users (lower(email)) WHERE email IS NOT NULL;

ALTER TABLE orders ADD COLUMN IF NOT EXISTS request_hash TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_reason TEXT;

DROP INDEX IF EXISTS uniq_offer_order_rider;
CREATE INDEX IF NOT EXISTS idx_offers_rider_status ON offers(rider_id, status);
CREATE INDEX IF NOT EXISTS idx_offers_order ON offers(order_id);
CREATE INDEX IF NOT EXISTS idx_offers_expiry ON offers(expires_at) WHERE status = 'OFFERED';