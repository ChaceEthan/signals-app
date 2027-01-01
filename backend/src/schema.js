'use strict';
/**
 * Postgres schema (Phase 2b). Idempotent: safe to run on every startup.
 *
 * Design rules encoded here, not just in app code:
 *  - signals.creation is the immutable creation record (entry/SL/TP/trailing
 *    params, score/reasons, validated flag, source candle, cost assumptions).
 *    A trigger rejects UPDATEs that change any creation column; only the
 *    cached lifecycle columns (status/best/trailing/result...) may change,
 *    and the app only changes those inside the same transaction that appends
 *    the signal_event explaining why. Events are the truth; cache is a view.
 *  - signal_events is append-only: a trigger rejects UPDATE and DELETE.
 *  - sessions store token_hash only — never a plaintext session token.
 *  - telegram_outbox.dedupe_key is UNIQUE so a signal/resolution message can
 *    be enqueued once and retried safely without double-sending on enqueue.
 */
const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions(user_id);

CREATE TABLE IF NOT EXISTS signals (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  instrument TEXT,
  asset_class TEXT,
  direction TEXT NOT NULL CHECK (direction IN ('BUY','SELL')),
  entry NUMERIC NOT NULL,
  stop_loss NUMERIC NOT NULL,
  take_profit1 NUMERIC,
  take_profit2 NUMERIC,
  trail_distance NUMERIC,
  max_hold_hours INTEGER,
  score NUMERIC,
  confidence NUMERIC,
  reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  indicators JSONB NOT NULL DEFAULT '{}'::jsonb,
  validated BOOLEAN NOT NULL DEFAULT false,
  timeframe TEXT NOT NULL DEFAULT '1h',
  source_candle_open_time TIMESTAMPTZ,
  source_candle_close_time TIMESTAMPTZ,
  cost_assumptions JSONB,
  creation JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  best_price NUMERIC,
  trailing_stop NUMERIC,
  tp1_hit_at TIMESTAMPTZ,
  tp2_hit_at TIMESTAMPTZ,
  outcome TEXT,
  result_r NUMERIC,
  gross_result_r NUMERIC,
  cost_r NUMERIC,
  resolved_price NUMERIC,
  resolved_at TIMESTAMPTZ,
  last_resolution_candle_close_time TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS signals_status_idx ON signals(status);
CREATE INDEX IF NOT EXISTS signals_symbol_created_idx ON signals(symbol, created_at DESC);

CREATE TABLE IF NOT EXISTS signal_events (
  seq BIGSERIAL UNIQUE,
  id TEXT PRIMARY KEY,
  signal_id TEXT NOT NULL REFERENCES signals(id),
  event_type TEXT NOT NULL,
  event_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  price NUMERIC,
  price_source TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS signal_events_signal_seq_idx ON signal_events(signal_id, seq);

CREATE TABLE IF NOT EXISTS scan_runs (
  id TEXT PRIMARY KEY,
  scanned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  symbol TEXT NOT NULL,
  instrument TEXT,
  asset_class TEXT,
  direction TEXT,
  decision TEXT NOT NULL,
  score NUMERIC,
  provider TEXT,
  source_candle_close_time TIMESTAMPTZ,
  signal_id TEXT REFERENCES signals(id),
  details JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS scan_runs_scanned_idx ON scan_runs(scanned_at DESC);
CREATE INDEX IF NOT EXISTS scan_runs_symbol_idx ON scan_runs(symbol, scanned_at DESC);
-- PR-A diagnostics (additive): structured rejection codes + per-scan
-- diagnostics record. Legacy rows keep NULL/empty — codes are never
-- back-filled with invented values.
ALTER TABLE scan_runs ADD COLUMN IF NOT EXISTS rejection_codes JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE scan_runs ADD COLUMN IF NOT EXISTS first_rejection_code TEXT;
ALTER TABLE scan_runs ADD COLUMN IF NOT EXISTS diagnostics JSONB NOT NULL DEFAULT '{}'::jsonb;

-- PR-A scheduler heartbeat (additive): scan start/complete/fail rows so
-- hosting sleep gaps are measurable. Details never contain secrets.
CREATE TABLE IF NOT EXISTS scheduler_heartbeats (
  id TEXT PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  source TEXT,
  status TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS scheduler_heartbeats_at_idx ON scheduler_heartbeats(at DESC);

CREATE TABLE IF NOT EXISTS telegram_outbox (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  signal_id TEXT REFERENCES signals(id),
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','suppressed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS telegram_outbox_status_idx ON telegram_outbox(status, next_attempt_at);
-- Paper-focus allowlist: existing deployments have the old 3-status CHECK.
-- Widen it idempotently so suppressed (research-only majors) rows persist.
DO $$
BEGIN
  ALTER TABLE telegram_outbox DROP CONSTRAINT IF EXISTS telegram_outbox_status_check;
  ALTER TABLE telegram_outbox ADD CONSTRAINT telegram_outbox_status_check
    CHECK (status IN ('pending','sent','failed','suppressed'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS instrument_overrides (
  symbol TEXT PRIMARY KEY,
  enabled BOOLEAN NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS latest_results (
  symbol TEXT PRIMARY KEY,
  result JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Phase 4 admin backtest jobs (additive). Partial per-instrument results
-- are written as each instrument completes so a restart/spin-down keeps
-- finished work; a job still 'running' at startup is marked interrupted.
CREATE TABLE IF NOT EXISTS backtest_jobs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','completed','failed','interrupted')),
  params JSONB NOT NULL DEFAULT '{}'::jsonb,
  progress JSONB NOT NULL DEFAULT '{}'::jsonb,
  partial JSONB NOT NULL DEFAULT '{}'::jsonb,
  result JSONB,
  report_markdown TEXT,
  error TEXT,
  credits_used INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS backtest_jobs_created_idx ON backtest_jobs(created_at DESC);

-- Phase 4b candle cache (additive). Historical H1 candles fetched once from
-- Twelve Data are stored here so repeated variant/research runs do not burn
-- API credits refetching identical history. Research data only (own paper
-- trading/backtesting under the free tier); never redistributed.
CREATE TABLE IF NOT EXISTS candle_cache (
  cache_key TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  interval TEXT NOT NULL,
  range_label TEXT NOT NULL,
  years INTEGER NOT NULL,
  bars INTEGER NOT NULL,
  range_start TIMESTAMPTZ,
  range_end TIMESTAMPTZ,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  candles JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS candle_cache_symbol_idx ON candle_cache(symbol, interval);

-- Phase 4b variant checkpoints (additive). One row per variant+instrument
-- pair, written as soon as that pair finishes simulating, so a Render free
-- restart/OOM mid-run loses at most the pair in flight and the next run
-- resumes by skipping checkpointed pairs. Result holds per-period
-- summaries + compact trade rows ([atMs, netR, direction, session,
-- period]) + a capped sample — kilobytes, never candles or full trades.
CREATE TABLE IF NOT EXISTS backtest_checkpoints (
  checkpoint_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  years INTEGER NOT NULL,
  data_fingerprint TEXT,
  result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS backtest_checkpoints_kind_idx
  ON backtest_checkpoints(kind, years, variant_id);

-- Phase 6 trading journal + per-user preferences (additive). Journal rows
-- are the user's own manual trades (not signals): editable/deletable by
-- their owner only; user_id FK + app-level scoping on every query.
CREATE TABLE IF NOT EXISTS journal_trades (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  trade JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS journal_trades_user_idx ON journal_trades(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS user_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  prefs JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);


-- Web Push subscriptions (additive): one row per user device that opted
-- in. Endpoint is the identity; rows are pruned on unsubscribe or when
-- the push service answers 404/410. Keys are the browser's public
-- subscription keys (p256dh/auth), not server secrets.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  keys JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions(user_id);

-- Password-reset tokens (additive): SHA-256 hash only, single-use
-- (deleted on consume), 1h expiry. Raw token exists only in the email.
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx ON password_reset_tokens(user_id);

-- Admin broadcast audit log (additive): one row per announcement send.
CREATE TABLE IF NOT EXISTS broadcast_log (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  link TEXT NOT NULL DEFAULT '/',
  signal_like BOOLEAN NOT NULL DEFAULT false,
  devices INTEGER NOT NULL DEFAULT 0,
  sent INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  pruned INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE broadcast_log ADD COLUMN IF NOT EXISTS telegram_requested BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE broadcast_log ADD COLUMN IF NOT EXISTS telegram_status TEXT;

-- In-app notification inbox (additive): per-user entries so an
-- announcement/signal is visible in the app even when the phone push
-- is not displayed. dedupe_key makes backfill/retries idempotent.
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'announcement',
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '/',
  dedupe_key TEXT,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications(user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS notifications_dedupe_idx
  ON notifications(user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

-- Feedback + privacy-safe analytics + client errors (additive).
-- Analytics rows hold only a daily-rotating user hash: no user id,
-- email, IP address or device fingerprint is ever stored.
CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  email TEXT,
  category TEXT NOT NULL DEFAULT 'other',
  message TEXT NOT NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS analytics_events (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  screen TEXT,
  user_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS analytics_events_day_idx ON analytics_events(day);
CREATE TABLE IF NOT EXISTS client_errors (
  id TEXT PRIMARY KEY,
  message TEXT NOT NULL,
  stack TEXT NOT NULL DEFAULT '',
  screen TEXT NOT NULL DEFAULT 'other',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION signals_reject_creation_update() RETURNS trigger AS $$
BEGIN
  IF NEW.creation IS DISTINCT FROM OLD.creation
     OR NEW.symbol IS DISTINCT FROM OLD.symbol
     OR NEW.instrument IS DISTINCT FROM OLD.instrument
     OR NEW.direction IS DISTINCT FROM OLD.direction
     OR NEW.entry IS DISTINCT FROM OLD.entry
     OR NEW.stop_loss IS DISTINCT FROM OLD.stop_loss
     OR NEW.take_profit1 IS DISTINCT FROM OLD.take_profit1
     OR NEW.take_profit2 IS DISTINCT FROM OLD.take_profit2
     OR NEW.trail_distance IS DISTINCT FROM OLD.trail_distance
     OR NEW.score IS DISTINCT FROM OLD.score
     OR NEW.reasons IS DISTINCT FROM OLD.reasons
     OR NEW.validated IS DISTINCT FROM OLD.validated
     OR NEW.source_candle_close_time IS DISTINCT FROM OLD.source_candle_close_time
     OR NEW.cost_assumptions IS DISTINCT FROM OLD.cost_assumptions
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'signals creation record is immutable (signal %)', OLD.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS signals_immutable_creation ON signals;
CREATE TRIGGER signals_immutable_creation
  BEFORE UPDATE ON signals
  FOR EACH ROW EXECUTE FUNCTION signals_reject_creation_update();

CREATE OR REPLACE FUNCTION signal_events_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'signal_events is append-only: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS signal_events_no_update ON signal_events;
CREATE TRIGGER signal_events_no_update
  BEFORE UPDATE ON signal_events
  FOR EACH ROW EXECUTE FUNCTION signal_events_append_only();

DROP TRIGGER IF EXISTS signal_events_no_delete ON signal_events;
CREATE TRIGGER signal_events_no_delete
  BEFORE DELETE ON signal_events
  FOR EACH ROW EXECUTE FUNCTION signal_events_append_only();
`;

const TABLES = [
  'users', 'sessions', 'signals', 'signal_events', 'scan_runs',
  'telegram_outbox', 'instrument_overrides', 'latest_results', 'backtest_jobs',
  'candle_cache', 'backtest_checkpoints', 'journal_trades', 'user_preferences',
  'scheduler_heartbeats', 'push_subscriptions', 'password_reset_tokens', 'broadcast_log', 'notifications',
  'feedback', 'analytics_events', 'client_errors',
];

module.exports = { MIGRATION_SQL, TABLES };
