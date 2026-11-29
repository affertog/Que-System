-- Idempotent schema. Runs on every boot.
CREATE TABLE IF NOT EXISTS exhibitors (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  booth       TEXT NOT NULL DEFAULT '',
  slug        TEXT NOT NULL UNIQUE,
  pin_hash    TEXT NOT NULL,
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  paused      BOOLEAN NOT NULL DEFAULT FALSE,   -- stop new sign-ups (queue still served)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Shown to attendees on the registration counter.
ALTER TABLE exhibitors ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE exhibitors ADD COLUMN IF NOT EXISTS jobs TEXT[] NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS attendees (
  id          SERIAL PRIMARY KEY,
  ticket_no   INTEGER NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  phone       TEXT NOT NULL UNIQUE,             -- E.164
  token       TEXT NOT NULL UNIQUE,             -- for the personal status link
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE SEQUENCE IF NOT EXISTS ticket_seq START 1;
-- Global FIFO ordering for queue entries (also used to push re-queued numbers to the front).
CREATE SEQUENCE IF NOT EXISTS queue_pos_seq START 1000000000;

-- status: waiting -> called -> serving -> done
--                    called -> missed (no-show) -> waiting (re-queued)
--         waiting/called -> cancelled
CREATE TABLE IF NOT EXISTS queue_entries (
  id            BIGSERIAL PRIMARY KEY,
  attendee_id   INTEGER NOT NULL REFERENCES attendees(id) ON DELETE CASCADE,
  exhibitor_id  INTEGER NOT NULL REFERENCES exhibitors(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'waiting'
                CHECK (status IN ('waiting','called','serving','done','missed','cancelled')),
  position      BIGINT NOT NULL DEFAULT nextval('queue_pos_seq'),
  call_count    INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  called_at     TIMESTAMPTZ,
  started_at    TIMESTAMPTZ,
  ended_at      TIMESTAMPTZ,
  missed_at     TIMESTAMPTZ,
  UNIQUE (attendee_id, exhibitor_id)
);
-- v3: when the "1 person ahead of you" message was sent for this time in line.
ALTER TABLE queue_entries ADD COLUMN IF NOT EXISTS near_notified_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS qe_exh_status_pos ON queue_entries (exhibitor_id, status, position);
CREATE INDEX IF NOT EXISTS qe_att_status     ON queue_entries (attendee_id, status);
-- An exhibitor deals with at most one person at a time.
CREATE UNIQUE INDEX IF NOT EXISTS qe_one_active_per_exhibitor
  ON queue_entries (exhibitor_id) WHERE status IN ('called','serving');
-- A person is called/served by at most one exhibitor at a time (hard guarantee behind the skip rule).
CREATE UNIQUE INDEX IF NOT EXISTS qe_one_active_per_attendee
  ON queue_entries (attendee_id) WHERE status IN ('called','serving');

CREATE TABLE IF NOT EXISTS sms_outbox (
  id               BIGSERIAL PRIMARY KEY,
  to_phone         TEXT NOT NULL,
  body             TEXT NOT NULL,
  kind             TEXT NOT NULL DEFAULT 'info',
  priority         INTEGER NOT NULL DEFAULT 5,       -- lower = sooner ('your turn' = 1)
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error       TEXT,
  provider_id      TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at          TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS sms_pending ON sms_outbox (priority, next_attempt_at) WHERE status = 'pending';

-- v2: WhatsApp first, SMS fallback
ALTER TABLE sms_outbox ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'auto';   -- auto | whatsapp | sms
ALTER TABLE sms_outbox ADD COLUMN IF NOT EXISTS wa_template TEXT;                       -- confirm | called | recall
ALTER TABLE sms_outbox ADD COLUMN IF NOT EXISTS wa_vars JSONB;
ALTER TABLE sms_outbox ADD COLUMN IF NOT EXISTS delivery_status TEXT;
ALTER TABLE sms_outbox ADD COLUMN IF NOT EXISTS fallback_sent BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE sms_outbox ADD COLUMN IF NOT EXISTS parent_id BIGINT;
CREATE INDEX IF NOT EXISTS sms_provider ON sms_outbox (provider_id);
CREATE INDEX IF NOT EXISTS sms_wa_pending ON sms_outbox (sent_at)
  WHERE channel = 'whatsapp' AND status = 'sent' AND NOT fallback_sent;

-- What we have learned about each number (skip WhatsApp for numbers without it).
CREATE TABLE IF NOT EXISTS phone_channels (
  phone       TEXT PRIMARY KEY,
  whatsapp    BOOLEAN NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
