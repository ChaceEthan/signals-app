'use strict';
/**
 * Postgres backend (Phase 2b) — used only when DATABASE_URL is set.
 *
 * `pg` is an OPTIONAL dependency and is dynamically imported here, only on
 * this path, so JSON mode runs with zero installed dependencies. If
 * DATABASE_URL is set but `pg` cannot be loaded, init() throws a clear
 * fail-closed error (no silent JSON fallback, no connection string in the
 * message). Same if the DB is unreachable or the migration fails.
 *
 * DATABASE_URL lives ONLY in host env (Render/Supabase dashboard) — never
 * in chat, GitHub, logs, or API responses. status() reports mode/connected
 * only.
 *
 * A poolFactory / pgModuleLoader can be injected for unit tests with a fake
 * client (no live DB in CI). The fake must implement pool.query(sql,params)
 * and optionally pool.connect() -> client{query,release}, pool.end().
 */
const { createCoreStore } = require('./store');
const { MIGRATION_SQL } = require('./schema');

function num(v) { return v === null || v === undefined ? null : Number(v); }
function iso(v) { return v === null || v === undefined ? null : new Date(v).toISOString(); }
function ms(v) { return v === null || v === undefined ? null : new Date(v).getTime(); }

function signalFromRow(row) {
  const creation = typeof row.creation === 'string' ? JSON.parse(row.creation) : row.creation;
  return {
    ...creation,
    creation: Object.freeze(JSON.parse(JSON.stringify(creation))),
    status: row.status,
    bestPrice: num(row.best_price),
    trailingStop: num(row.trailing_stop),
    tp1HitAt: iso(row.tp1_hit_at),
    tp2HitAt: iso(row.tp2_hit_at),
    outcome: row.outcome,
    resultR: num(row.result_r),
    grossResultR: num(row.gross_result_r),
    costR: num(row.cost_r),
    resolvedPrice: num(row.resolved_price),
    resolvedAt: iso(row.resolved_at),
    lastResolutionCandleCloseTime: ms(row.last_resolution_candle_close_time),
  };
}
function eventFromRow(row) {
  return {
    id: row.id, seq: Number(row.seq), signalId: row.signal_id,
    type: row.event_type, at: iso(row.event_at), price: num(row.price),
    priceSource: row.price_source,
    details: typeof row.details === 'string' ? JSON.parse(row.details) : (row.details || {}),
  };
}
function outboxFromRow(row) {
  return {
    id: row.id, dedupeKey: row.dedupe_key, kind: row.kind,
    signalId: row.signal_id, text: row.text, status: row.status,
    attempts: Number(row.attempts), nextAttemptAt: ms(row.next_attempt_at),
    lastError: row.last_error, createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at), sentAt: iso(row.sent_at),
  };
}
function backtestJobFromRow(row) {
  const json = v => (typeof v === 'string' ? JSON.parse(v) : v);
  return {
    id: row.id, status: row.status, params: json(row.params) || {},
    progress: json(row.progress) || {}, partial: json(row.partial) || {},
    result: row.result ? json(row.result) : null,
    reportMarkdown: row.report_markdown, error: row.error,
    creditsUsed: Number(row.credits_used || 0),
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
    finishedAt: iso(row.finished_at),
  };
}
function candleCacheFromRow(row, includeCandles = true) {
  const entry = {
    cacheKey: row.cache_key, symbol: row.symbol, interval: row.interval,
    rangeLabel: row.range_label, years: Number(row.years), bars: Number(row.bars),
    rangeStart: iso(row.range_start), rangeEnd: iso(row.range_end),
    fetchedAt: iso(row.fetched_at),
  };
  if (includeCandles) {
    entry.candles = typeof row.candles === 'string' ? JSON.parse(row.candles) : row.candles;
  }
  return entry;
}

function checkpointFromRow(row) {
  return {
    checkpointKey: row.checkpoint_key, kind: row.kind, variantId: row.variant_id,
    symbol: row.symbol, years: row.years, dataFingerprint: row.data_fingerprint,
    result: typeof row.result === 'string' ? JSON.parse(row.result) : row.result,
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
  };
}
function scanRunFromRow(row) {
  const details = typeof row.details === 'string' ? JSON.parse(row.details) : (row.details || {});
  const json = v => (typeof v === 'string' ? JSON.parse(v) : v);
  return {
    id: row.id, scannedAt: iso(row.scanned_at), symbol: row.symbol,
    instrument: row.instrument, assetClass: row.asset_class,
    direction: row.direction, decision: row.decision, score: num(row.score),
    provider: row.provider,
    sourceCandleCloseTime: ms(row.source_candle_close_time),
    signalId: row.signal_id, ...details,
    // PR-A diagnostics columns win over anything in details JSON.
    rejectionCodes: json(row.rejection_codes) || [],
    firstRejectionCode: row.first_rejection_code || null,
    diagnostics: json(row.diagnostics) || {},
  };
}
function heartbeatFromRow(row) {
  return {
    id: row.id, at: iso(row.at), source: row.source, status: row.status,
    details: typeof row.details === 'string' ? JSON.parse(row.details) : (row.details || {}),
  };
}

const CACHE_COLUMN = {
  status: 'status', bestPrice: 'best_price', trailingStop: 'trailing_stop',
  tp1HitAt: 'tp1_hit_at', tp2HitAt: 'tp2_hit_at', outcome: 'outcome',
  resultR: 'result_r', grossResultR: 'gross_result_r', costR: 'cost_r',
  resolvedPrice: 'resolved_price', resolvedAt: 'resolved_at',
  lastResolutionCandleCloseTime: 'last_resolution_candle_close_time',
};
function cacheValue(key, value) {
  if (value === null || value === undefined) return null;
  if (key === 'lastResolutionCandleCloseTime') return new Date(value).toISOString();
  return value;
}

function sslFor(databaseUrl, env) {
  if (env.DATABASE_SSL === 'disable') return false;
  if (env.DATABASE_SSL === 'require') return { rejectUnauthorized: false };
  try {
    const host = new URL(databaseUrl).hostname;
    if (host === 'localhost' || host === '127.0.0.1') return false;
  } catch { /* invalid URL: let pg report it, without echoing it here */ }
  // Supabase/Render hosted Postgres expects SSL. Certificate verification is
  // relaxed because pooler endpoints present provider-managed certs; the
  // connection is still encrypted. Set DATABASE_SSL=disable only for local.
  return { rejectUnauthorized: false };
}

function createPostgresStore({
  databaseUrl, env = process.env, poolFactory = null, pgModuleLoader = null,
} = {}) {
  if (!databaseUrl && !poolFactory) {
    throw new Error('postgres store: DATABASE_URL is not set');
  }
  let pool = null;

  async function loadPool() {
    if (pool) return pool;
    if (poolFactory) { pool = await poolFactory(); return pool; }
    let pg;
    try {
      pg = pgModuleLoader ? await pgModuleLoader() : await import('pg');
    } catch (e) {
      const err = new Error(
        'DATABASE_URL is set but the optional `pg` driver could not be loaded ' +
        `(${e.code || e.message}). Refusing to fall back to ephemeral JSON storage. ` +
        'Fix: run `npm install` (do not use --omit=optional) so the optional ' +
        'dependency is installed, or unset DATABASE_URL for local JSON dev mode.');
      err.code = 'pg_missing';
      throw err;
    }
    const Pool = pg.Pool || (pg.default && pg.default.Pool);
    if (!Pool) {
      const err = new Error('DATABASE_URL is set but the `pg` driver has no Pool export. Refusing to fall back to ephemeral JSON storage.');
      err.code = 'pg_missing';
      throw err;
    }
    pool = new Pool({
      connectionString: databaseUrl,
      ssl: sslFor(databaseUrl, env),
      max: Number(env.DATABASE_POOL_MAX || 5),
      connectionTimeoutMillis: Number(env.DATABASE_CONNECT_TIMEOUT_MS || 10000),
    });
    return pool;
  }

  async function withTransaction(fn) {
    const p = await loadPool();
    if (typeof p.connect !== 'function') return fn(p);
    const client = await p.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch { /* keep original error */ }
      throw e;
    } finally {
      if (client.release) client.release();
    }
  }

  const hooks = {
    async init() {
      const p = await loadPool();
      try {
        await p.query(MIGRATION_SQL);
      } catch (e) {
        const err = new Error(
          `Postgres migration failed (${e.code || 'error'}: ${e.message}). ` +
          'Check DATABASE_URL in host env (value not shown) and that the database is reachable. ' +
          'Refusing to fall back to ephemeral JSON storage.');
        err.code = 'postgres_unavailable';
        throw err;
      }
      const [users, sessions, signals, events, scanRuns, outbox, overrides, latest, backtestJobs, journal, prefs, pushSubs, resetTokens, broadcastRows, notifRows, feedbackRows, analyticsRows, errorRows] = await Promise.all([
        p.query('SELECT id, email, password_hash, created_at FROM users ORDER BY created_at'),
        p.query('SELECT token_hash, user_id, expires_at, created_at FROM sessions WHERE expires_at > now()'),
        p.query('SELECT * FROM signals ORDER BY created_at'),
        p.query('SELECT * FROM signal_events ORDER BY seq'),
        p.query('SELECT * FROM scan_runs ORDER BY scanned_at DESC LIMIT 1000'),
        p.query('SELECT * FROM telegram_outbox ORDER BY created_at'),
        p.query('SELECT symbol, enabled FROM instrument_overrides'),
        p.query('SELECT symbol, result FROM latest_results'),
        p.query('SELECT * FROM backtest_jobs ORDER BY created_at DESC LIMIT 50'),
        p.query('SELECT id, user_id, trade, created_at, updated_at FROM journal_trades ORDER BY created_at'),
        p.query('SELECT user_id, prefs FROM user_preferences'),
        p.query('SELECT id, user_id, endpoint, keys, created_at FROM push_subscriptions ORDER BY created_at'),
        p.query('SELECT id, user_id, token_hash, expires_at, created_at FROM password_reset_tokens WHERE expires_at > now()'),
        p.query('SELECT * FROM broadcast_log ORDER BY created_at DESC LIMIT 200'),
        p.query('SELECT * FROM notifications ORDER BY created_at DESC LIMIT 5000'),
        p.query('SELECT * FROM feedback ORDER BY created_at DESC LIMIT 2000'),
        p.query('SELECT * FROM analytics_events ORDER BY created_at DESC LIMIT 20000'),
        p.query('SELECT * FROM client_errors ORDER BY created_at DESC LIMIT 1000'),
      ]);
      return {
        users: users.rows.map(r => ({
          id: r.id, email: r.email, passwordHash: r.password_hash, createdAt: iso(r.created_at),
        })),
        sessions: sessions.rows.map(r => ({
          tokenHash: r.token_hash, userId: r.user_id,
          expiresAt: ms(r.expires_at), createdAt: ms(r.created_at),
        })),
        signals: signals.rows.map(signalFromRow),
        signalEvents: events.rows.map(eventFromRow),
        scanRuns: scanRuns.rows.map(scanRunFromRow).reverse(),
        telegramOutbox: outbox.rows.map(outboxFromRow),
        instrumentOverrides: Object.fromEntries(overrides.rows.map(r => [r.symbol, r.enabled])),
        latest: Object.fromEntries(latest.rows.map(r => [
          r.symbol, typeof r.result === 'string' ? JSON.parse(r.result) : r.result,
        ])),
        backtestJobs: backtestJobs.rows.map(backtestJobFromRow).reverse(),
        journalTrades: journal.rows.map(r => ({
          ...(typeof r.trade === 'string' ? JSON.parse(r.trade) : r.trade),
          id: r.id, userId: r.user_id,
          createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
        })),
        userPreferences: Object.fromEntries(prefs.rows.map(r => [
          r.user_id, typeof r.prefs === 'string' ? JSON.parse(r.prefs) : r.prefs,
        ])),
        pushSubscriptions: pushSubs.rows.map(r => ({
          id: r.id, userId: r.user_id, endpoint: r.endpoint,
          keys: typeof r.keys === 'string' ? JSON.parse(r.keys) : r.keys,
          createdAt: iso(r.created_at),
        })),
        broadcastLog: broadcastRows.rows.map(r => ({
          id: r.id, at: iso(r.created_at), title: r.title, message: r.message,
          link: r.link, signalLike: Boolean(r.signal_like), devices: r.devices,
          sent: r.sent, failed: r.failed, pruned: r.pruned,
          telegramRequested: Boolean(r.telegram_requested), telegramStatus: r.telegram_status || null,
        })).reverse(),
        notifications: notifRows.rows.map(r => ({
          id: r.id, userId: r.user_id, kind: r.kind, title: r.title,
          body: r.body, link: r.link, dedupeKey: r.dedupe_key,
          readAt: r.read_at ? iso(r.read_at) : null, deletedAt: r.deleted_at ? iso(r.deleted_at) : null, createdAt: iso(r.created_at),
        })).reverse(),
        feedback: feedbackRows.rows.map(r => ({
          id: r.id, userId: r.user_id, email: r.email, category: r.category,
          message: r.message, resolvedAt: r.resolved_at ? iso(r.resolved_at) : null,
          createdAt: iso(r.created_at),
        })).reverse(),
        analyticsEvents: analyticsRows.rows.map(r => ({
          id: r.id, day: r.day, kind: r.kind, screen: r.screen,
          userHash: r.user_hash, createdAt: iso(r.created_at),
        })).reverse(),
        clientErrors: errorRows.rows.map(r => ({
          id: r.id, message: r.message, stack: r.stack, screen: r.screen,
          createdAt: iso(r.created_at),
        })).reverse(),
        passwordResetTokens: resetTokens.rows.map(r => ({
          id: r.id, userId: r.user_id, tokenHash: r.token_hash,
          expiresAt: ms(r.expires_at), createdAt: ms(r.created_at), usedAt: null,
        })),
      };
    },
    async close() { if (pool && pool.end) await pool.end(); pool = null; },

    async onAddUser(user) {
      const p = await loadPool();
      await p.query(
        'INSERT INTO users (id, email, password_hash, created_at) VALUES ($1,$2,$3,$4)',
        [user.id, user.email, user.passwordHash, user.createdAt || new Date().toISOString()]);
    },
    async onAddSession(s) {
      const p = await loadPool();
      await p.query(
        `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2,$3)
         ON CONFLICT (token_hash) DO UPDATE SET user_id = EXCLUDED.user_id, expires_at = EXCLUDED.expires_at`,
        [s.tokenHash, s.userId, new Date(s.expiresAt).toISOString()]);
    },
    async onRemoveSession(tokenHash) {
      const p = await loadPool();
      await p.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
    },
    async onUpdateUserPassword(userId, passwordHash) {
      const p = await loadPool();
      await p.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, passwordHash]);
    },
    async onRemoveUserSessions(userId) {
      const p = await loadPool();
      await p.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
    },
    async onSetLatest(symbol, result) {
      const p = await loadPool();
      await p.query(
        `INSERT INTO latest_results (symbol, result, updated_at) VALUES ($1,$2,now())
         ON CONFLICT (symbol) DO UPDATE SET result = EXCLUDED.result, updated_at = now()`,
        [symbol, JSON.stringify(result)]);
    },
    async onCreateSignal(signal, event) {
      await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO signals (
             id, symbol, instrument, asset_class, direction, entry, stop_loss,
             take_profit1, take_profit2, trail_distance, max_hold_hours, score,
             confidence, reasons, indicators, validated, timeframe,
             source_candle_open_time, source_candle_close_time, cost_assumptions,
             creation, status, best_price, trailing_stop,
             last_resolution_candle_close_time, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)`,
          [
            signal.id, signal.symbol, signal.instrument || null,
            signal.assetClass || null, signal.direction, signal.entry,
            signal.stopLoss, signal.takeProfit1, signal.takeProfit2,
            signal.trailDistance, signal.maxHoldHours, signal.score,
            signal.confidence, JSON.stringify(signal.reasons || []),
            JSON.stringify(signal.indicators || {}), Boolean(signal.validated),
            signal.timeframe || '1h',
            signal.sourceCandleOpenTime ? new Date(signal.sourceCandleOpenTime).toISOString() : null,
            signal.sourceCandleCloseTime ? new Date(signal.sourceCandleCloseTime).toISOString() : null,
            JSON.stringify(signal.costAssumptions ?? signal.estimatedRoundTripCost ?? null),
            JSON.stringify(signal.creation), signal.status, signal.bestPrice,
            signal.trailingStop,
            signal.lastResolutionCandleCloseTime ? new Date(signal.lastResolutionCandleCloseTime).toISOString() : null,
            signal.createdAt || new Date().toISOString(),
          ]);
        await client.query(
          `INSERT INTO signal_events (id, signal_id, event_type, event_at, price, price_source, details)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [event.id, event.signalId, event.type, event.at, event.price,
            event.priceSource, JSON.stringify(event.details || {})]);
      });
    },
    async onAppendSignalEvent(signal, event, cachePatch) {
      await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO signal_events (id, signal_id, event_type, event_at, price, price_source, details)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [event.id, event.signalId, event.type, event.at, event.price,
            event.priceSource, JSON.stringify(event.details || {})]);
        const keys = Object.keys(cachePatch).filter(k => CACHE_COLUMN[k]);
        if (keys.length) {
          const sets = keys.map((k, i) => `${CACHE_COLUMN[k]} = $${i + 2}`).join(', ');
          await client.query(
            `UPDATE signals SET ${sets} WHERE id = $1`,
            [signal.id, ...keys.map(k => cacheValue(k, cachePatch[k]))]);
        }
      });
    },
    async onRecordScanRun(run) {
      const p = await loadPool();
      const { id, scannedAt, symbol, instrument, assetClass, direction, decision,
        score, provider, sourceCandleCloseTime, signalId,
        rejectionCodes, firstRejectionCode, diagnostics, ...details } = run;
      await p.query(
        `INSERT INTO scan_runs (id, scanned_at, symbol, instrument, asset_class,
           direction, decision, score, provider, source_candle_close_time, signal_id, details,
           rejection_codes, first_rejection_code, diagnostics)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [id, scannedAt || new Date().toISOString(), symbol, instrument || null,
          assetClass || null, direction || null, decision, score ?? null,
          provider || null,
          sourceCandleCloseTime ? new Date(sourceCandleCloseTime).toISOString() : null,
          signalId || null, JSON.stringify(details),
          JSON.stringify(rejectionCodes || []), firstRejectionCode || null,
          JSON.stringify(diagnostics || {})]);
    },
    // PR-A diagnostics: window query on demand (init loads only 1000 rows).
    async onListScanRunsSince(sinceMs, limit = 50000) {
      const p = await loadPool();
      const result = await p.query(
        `SELECT * FROM scan_runs WHERE scanned_at >= $1
         ORDER BY scanned_at DESC LIMIT $2`,
        [new Date(sinceMs).toISOString(), limit]);
      return result.rows.map(scanRunFromRow).reverse();
    },
    async onRecordSchedulerHeartbeat(heartbeat) {
      const p = await loadPool();
      await p.query(
        `INSERT INTO scheduler_heartbeats (id, at, source, status, details)
         VALUES ($1,$2,$3,$4,$5)`,
        [heartbeat.id, heartbeat.at || new Date().toISOString(),
          heartbeat.source || null, heartbeat.status || 'unknown',
          JSON.stringify(heartbeat.details || {})]);
    },
    async onListSchedulerHeartbeats(limit = 50) {
      const p = await loadPool();
      const result = await p.query(
        'SELECT * FROM scheduler_heartbeats ORDER BY at DESC LIMIT $1', [limit]);
      return result.rows.map(heartbeatFromRow);
    },
    async onListSchedulerHeartbeatsSince(sinceMs, limit = 20000) {
      const p = await loadPool();
      const result = await p.query(
        `SELECT * FROM scheduler_heartbeats WHERE at >= $1
         ORDER BY at ASC LIMIT $2`,
        [new Date(sinceMs).toISOString(), limit]);
      return result.rows.map(heartbeatFromRow);
    },
    async onEnqueueTelegram(entry) {
      const p = await loadPool();
      const result = await p.query(
        `INSERT INTO telegram_outbox (id, dedupe_key, kind, signal_id, text, status,
           attempts, next_attempt_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,'pending',0,$6,$7,$7)
         ON CONFLICT (dedupe_key) DO NOTHING`,
        [entry.id, entry.dedupeKey, entry.kind, entry.signalId, entry.text,
          entry.nextAttemptAt ? new Date(entry.nextAttemptAt).toISOString() : null,
          entry.createdAt]);
      return !result || result.rowCount !== 0;
    },
    async onUpdateTelegram(entry) {
      const p = await loadPool();
      await p.query(
        `UPDATE telegram_outbox SET status=$2, attempts=$3, next_attempt_at=$4,
           last_error=$5, updated_at=$6, sent_at=$7 WHERE id=$1`,
        [entry.id, entry.status, entry.attempts,
          entry.nextAttemptAt ? new Date(entry.nextAttemptAt).toISOString() : null,
          entry.lastError, entry.updatedAt, entry.sentAt]);
    },
    async onCreateBacktestJob(job) {
      const p = await loadPool();
      await p.query(
        `INSERT INTO backtest_jobs (id, status, params, progress, partial, result,
           report_markdown, error, credits_used, created_at, updated_at, finished_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [job.id, job.status, JSON.stringify(job.params || {}),
          JSON.stringify(job.progress || {}), JSON.stringify(job.partial || {}),
          job.result ? JSON.stringify(job.result) : null, job.reportMarkdown || null,
          job.error || null, job.creditsUsed || 0,
          job.createdAt || new Date().toISOString(),
          job.updatedAt || new Date().toISOString(), job.finishedAt || null]);
    },
    async onUpdateBacktestJob(job) {
      const p = await loadPool();
      await p.query(
        `UPDATE backtest_jobs SET status=$2, params=$3, progress=$4, partial=$5,
           result=$6, report_markdown=$7, error=$8, credits_used=$9,
           updated_at=$10, finished_at=$11 WHERE id=$1`,
        [job.id, job.status, JSON.stringify(job.params || {}),
          JSON.stringify(job.progress || {}), JSON.stringify(job.partial || {}),
          job.result ? JSON.stringify(job.result) : null, job.reportMarkdown || null,
          job.error || null, job.creditsUsed || 0,
          job.updatedAt || new Date().toISOString(), job.finishedAt || null]);
    },
    // Phase 4b candle cache: queried on demand, never bulk-loaded at init.
    async onGetCandleCache(cacheKey) {
      const p = await loadPool();
      const result = await p.query('SELECT * FROM candle_cache WHERE cache_key = $1', [cacheKey]);
      return result.rows.length ? candleCacheFromRow(result.rows[0]) : null;
    },
    async onPutCandleCache(entry) {
      const p = await loadPool();
      await p.query(
        `INSERT INTO candle_cache (cache_key, symbol, interval, range_label, years,
           bars, range_start, range_end, fetched_at, candles)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (cache_key) DO UPDATE SET bars = EXCLUDED.bars,
           range_start = EXCLUDED.range_start, range_end = EXCLUDED.range_end,
           fetched_at = EXCLUDED.fetched_at, candles = EXCLUDED.candles`,
        [entry.cacheKey, entry.symbol, entry.interval, entry.rangeLabel, entry.years,
          entry.bars, entry.rangeStart, entry.rangeEnd, entry.fetchedAt,
          JSON.stringify(entry.candles)]);
    },
    async onListCandleCacheMeta() {
      const p = await loadPool();
      const result = await p.query(
        `SELECT cache_key, symbol, interval, range_label, years, bars,
           range_start, range_end, fetched_at FROM candle_cache ORDER BY symbol`);
      return result.rows.map(row => candleCacheFromRow(row, false));
    },
    // Phase 4b checkpoints: queried on demand, never bulk-loaded at init.
    async onGetBacktestCheckpoint(checkpointKey) {
      const p = await loadPool();
      const result = await p.query(
        'SELECT * FROM backtest_checkpoints WHERE checkpoint_key = $1', [checkpointKey]);
      return result.rows.length ? checkpointFromRow(result.rows[0]) : null;
    },
    async onPutBacktestCheckpoint(entry) {
      const p = await loadPool();
      await p.query(
        `INSERT INTO backtest_checkpoints (checkpoint_key, kind, variant_id, symbol,
           years, data_fingerprint, result, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
         ON CONFLICT (checkpoint_key) DO UPDATE SET
           data_fingerprint = EXCLUDED.data_fingerprint,
           result = EXCLUDED.result, updated_at = EXCLUDED.updated_at`,
        [entry.checkpointKey, entry.kind, entry.variantId, entry.symbol,
          entry.years, entry.dataFingerprint || null,
          JSON.stringify(entry.result || {}),
          entry.createdAt || new Date().toISOString()]);
    },
    async onListBacktestCheckpoints({ kind = 'phase4b', years = null } = {}) {
      const p = await loadPool();
      const result = years === null
        ? await p.query('SELECT * FROM backtest_checkpoints WHERE kind = $1', [kind])
        : await p.query(
          'SELECT * FROM backtest_checkpoints WHERE kind = $1 AND years = $2', [kind, years]);
      return result.rows.map(checkpointFromRow);
    },

    // Phase 6 journal + preferences. user_id scoping in every statement.
    async onCreateJournalTrade(record) {
      const p = await loadPool();
      const { id, userId, createdAt, updatedAt, ...trade } = record;
      await p.query(
        'INSERT INTO journal_trades (id, user_id, trade, created_at, updated_at) VALUES ($1,$2,$3,$4,$5)',
        [id, userId, JSON.stringify(trade), createdAt, updatedAt]);
    },
    async onUpdateJournalTrade(record) {
      const p = await loadPool();
      const { id, userId, createdAt, updatedAt, ...trade } = record;
      await p.query(
        'UPDATE journal_trades SET trade=$3, updated_at=$4 WHERE id=$1 AND user_id=$2',
        [id, userId, JSON.stringify(trade), updatedAt]);
    },
    async onDeleteJournalTrade(userId, id) {
      const p = await loadPool();
      await p.query('DELETE FROM journal_trades WHERE id=$1 AND user_id=$2', [id, userId]);
    },
    async onSetUserPreferences(userId, prefs) {
      const p = await loadPool();
      await p.query(
        `INSERT INTO user_preferences (user_id, prefs, updated_at) VALUES ($1,$2,now())
         ON CONFLICT (user_id) DO UPDATE SET prefs = EXCLUDED.prefs, updated_at = now()`,
        [userId, JSON.stringify(prefs || {})]);
    },

    async onAddPushSubscription(record) {
      const p = await loadPool();
      // A new request for the same endpoint replaces the old owner/keys.
      await p.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [record.endpoint]);
      await p.query(
        'INSERT INTO push_subscriptions (id, user_id, endpoint, keys, created_at) VALUES ($1,$2,$3,$4,$5)',
        [record.id, record.userId, record.endpoint, JSON.stringify(record.keys), record.createdAt]);
    },
    async onRemovePushSubscription(endpoint) {
      const p = await loadPool();
      await p.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
    },
    async onAddPasswordResetToken(record) {
      const p = await loadPool();
      await p.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [record.userId]);
      await p.query(
        'INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at) VALUES ($1,$2,$3,$4)',
        [record.id, record.userId, record.tokenHash, new Date(record.expiresAt).toISOString()]);
    },
    async onAddBroadcastLog(record) {
      const p = await loadPool();
      await p.query(
        `INSERT INTO broadcast_log (id, title, message, link, signal_like, devices, sent, failed, pruned, telegram_requested, telegram_status, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [record.id, record.title, record.message, record.link || '/',
         Boolean(record.signalLike), record.devices || 0, record.sent || 0,
         record.failed || 0, record.pruned || 0, Boolean(record.telegramRequested),
         record.telegramStatus || null, record.at]);
    },
    async onAddNotification(record) {
      const p = await loadPool();
      await p.query(
        `INSERT INTO notifications (id, user_id, kind, title, body, link, dedupe_key, read_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
        [record.id, record.userId, record.kind, record.title, record.body,
         record.link || '/', record.dedupeKey, record.readAt, record.createdAt]);
    },
    async onMarkNotificationRead(userId, id, readAt) {
      const p = await loadPool();
      await p.query('UPDATE notifications SET read_at=$3 WHERE id=$1 AND user_id=$2 AND read_at IS NULL',
        [id, userId, readAt]);
    },
    async onMarkAllNotificationsRead(userId, readAt) {
      const p = await loadPool();
      await p.query('UPDATE notifications SET read_at=$2 WHERE user_id=$1 AND read_at IS NULL',
        [userId, readAt]);
    },
    async onDeleteNotification(userId, id, deletedAt) {
      const p = await loadPool();
      await p.query('UPDATE notifications SET deleted_at=$3 WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL',
        [id, userId, deletedAt]);
    },
    async onDeleteAllNotifications(userId, deletedAt) {
      const p = await loadPool();
      await p.query('UPDATE notifications SET deleted_at=$2 WHERE user_id=$1 AND deleted_at IS NULL',
        [userId, deletedAt]);
    },
    async onAddFeedback(record) {
      const p = await loadPool();
      await p.query('INSERT INTO feedback (id, user_id, email, category, message, resolved_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [record.id, record.userId, record.email, record.category, record.message, record.resolvedAt, record.createdAt]);
    },
    async onResolveFeedback(id, resolvedAt) {
      const p = await loadPool();
      await p.query('UPDATE feedback SET resolved_at=$2 WHERE id=$1', [id, resolvedAt]);
    },
    async onDeleteFeedback(id) {
      const p = await loadPool();
      await p.query('DELETE FROM feedback WHERE id=$1', [id]);
    },
    async onRecordAnalyticsEvent(record) {
      const p = await loadPool();
      await p.query('INSERT INTO analytics_events (id, day, kind, screen, user_hash, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
        [record.id, record.day, record.kind, record.screen, record.userHash, record.createdAt]);
    },
    async onAddClientError(record) {
      const p = await loadPool();
      await p.query('INSERT INTO client_errors (id, message, stack, screen, created_at) VALUES ($1,$2,$3,$4,$5)',
        [record.id, record.message, record.stack, record.screen, record.createdAt]);
    },
    async onDeleteClientError(id) {
      const p = await loadPool();
      await p.query('DELETE FROM client_errors WHERE id=$1', [id]);
    },
    async onConsumePasswordResetToken(id) {
      const p = await loadPool();
      await p.query('DELETE FROM password_reset_tokens WHERE id = $1', [id]);
    },
    async onSetInstrumentOverride(symbol, enabled) {
      const p = await loadPool();
      await p.query(
        `INSERT INTO instrument_overrides (symbol, enabled, updated_at) VALUES ($1,$2,now())
         ON CONFLICT (symbol) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
        [symbol, enabled]);
    },
  };

  return createCoreStore({ mode: 'postgres', persistent: true, hooks, requireInit: true });
}

module.exports = { createPostgresStore, signalFromRow, eventFromRow, outboxFromRow, backtestJobFromRow, candleCacheFromRow, checkpointFromRow, scanRunFromRow, heartbeatFromRow };
