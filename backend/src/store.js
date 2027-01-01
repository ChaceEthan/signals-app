'use strict';
/**
 * Storage abstraction (Phase 2b).
 *
 * Two backends behind one async interface:
 *  - Postgres (src/postgres-store.js) when DATABASE_URL is set. Production
 *    path: users/sessions/signals/events survive redeploys. The `pg`
 *    driver is an OPTIONAL dependency, dynamically imported only when
 *    DATABASE_URL is set, so the app runs with zero installed dependencies
 *    for local dev / $0 testing. If DATABASE_URL is set but `pg` is missing
 *    or the DB is unreachable, startup FAILS CLOSED with a clear error —
 *    never a silent fallback to the ephemeral JSON file in production,
 *    because that would silently lose the audit record.
 *  - JSON file when DATABASE_URL is not set. Local dev only: on Render's
 *    free plan the disk is EPHEMERAL and everything is lost on
 *    redeploy/restart. A warning is logged and reported in /api/health.
 *
 * Audit rules enforced by the shared core (both backends):
 *  - Session tokens stored HASHED (sha256), never plaintext. Legacy JSON
 *    sessions with a plaintext `token` are hashed on load, plaintext dropped.
 *  - A signal's creation record is immutable. Lifecycle changes append a
 *    signal_event (append-only; no update/delete API exists) plus update
 *    only whitelisted cache fields. Events are the truth; cache is a view.
 *  - Scan decisions (incl. NO_TRADE/blocked/provider errors) are scan_runs.
 *  - Telegram goes through an outbox: unique dedupe key, attempts, retry.
 *
 * Writes apply to the in-memory read cache, then persist (SQL / file);
 * if persistence throws, the cache change is rolled back and the error
 * propagates. Single-instance app; Postgres is truth across restarts.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { hashSessionToken } = require('./auth');

const IMMUTABLE_SIGNAL_FIELDS = [
  'id', 'symbol', 'instrument', 'assetClass', 'direction', 'score',
  'confidence', 'reasons', 'entry', 'stopLoss', 'takeProfit1', 'takeProfit2',
  'trailDistance', 'maxHoldHours', 'riskReward1', 'riskReward2', 'indicators',
  'timeframe', 'createdAt', 'validated', 'validationLabel', 'provider',
  'sourceCandle', 'sourceCandleOpenTime', 'sourceCandleCloseTime',
  'costAssumptions', 'estimatedRoundTripCost', 'stopLossPips',
  'takeProfit1Pips', 'takeProfit2Pips', 'trailPips', 'stopLossPct',
  'takeProfit1Pct', 'takeProfit2Pct', 'creation',
];
const CACHE_SIGNAL_FIELDS = [
  'status', 'bestPrice', 'trailingStop', 'tp1HitAt', 'tp2HitAt', 'outcome',
  'resultR', 'grossResultR', 'costR', 'resolvedPrice', 'resolvedAt',
  'lastResolutionCandleCloseTime', 'lastMonitoredAt', 'lastQuotePrice', 'lastQuoteAt',
];

function emptyData() {
  return {
    users: [], sessions: [], signals: [], signalEvents: [], scanRuns: [],
    telegramOutbox: [], instrumentOverrides: {}, latest: {}, backtestJobs: [],
    journalTrades: [], userPreferences: {},
    pushSubscriptions: [], passwordResetTokens: [], broadcastLog: [], notifications: [],
    feedback: [], analyticsEvents: [], clientErrors: [],
    backtestCheckpoints: {}, schedulerHeartbeats: [],
  };
}
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function assertCachePatch(patch) {
  for (const key of Object.keys(patch || {})) {
    if (!CACHE_SIGNAL_FIELDS.includes(key)) {
      throw new Error(`signal cache patch may not change '${key}': creation record is immutable, append a signal_event instead`);
    }
  }
}

function createCoreStore({ mode, persistent, hooks = {}, requireInit = false }) {
  let data = emptyData();
  const candleCacheMemory = new Map(); // JSON mode only; Postgres uses hooks
  let initialized = !requireInit;
  let connected = mode === 'json';
  let seq = 0;

  function assertReady() {
    if (!initialized) {
      throw new Error(`storage (${mode}) is not initialized yet — call store.init() at startup (fail-closed: no silent fallback)`);
    }
  }
  async function persist(name, rollback, ...args) {
    if (!hooks[name]) return undefined;
    try { return await hooks[name](...args); }
    catch (e) { rollback(); throw e; }
  }

  const store = {
    mode,
    get data() { return data; },
    status() {
      return {
        mode, persistent, connected, initialized,
        warning: mode === 'json'
          ? 'JSON file storage: EPHEMERAL on Render free (lost on redeploy). Set DATABASE_URL (Supabase/Render env only) for Postgres persistence.'
          : null,
      };
    },
    async init() {
      if (hooks.init) {
        const loaded = await hooks.init();
        if (loaded) store._load(loaded);
      }
      initialized = true;
      connected = true;
      return store.status();
    },
    async close() { if (hooks.close) await hooks.close(); connected = false; },
    _load(loaded) {
      data = { ...emptyData(), ...clone(loaded) };
      seq = data.signalEvents.reduce((m, e) => Math.max(m, e.seq || 0), 0);
    },
    _setConnected(v) { connected = Boolean(v); },

    async findUserByEmail(email) {
      assertReady();
      return data.users.find(u => u.email === email) || null;
    },
    async findUserById(id) {
      assertReady();
      return data.users.find(u => u.id === id) || null;
    },
    async addUser(user) {
      assertReady();
      if (data.users.some(u => u.email === user.email)) throw new Error('user email already exists');
      const record = clone(user);
      data.users.push(record);
      await persist('onAddUser', () => { data.users = data.users.filter(u => u !== record); }, record);
      return record;
    },
    async addSession({ token, tokenHash, userId, expiresAt }) {
      assertReady();
      const record = {
        tokenHash: tokenHash || hashSessionToken(token),
        userId, expiresAt, createdAt: Date.now(),
      };
      const previous = data.sessions;
      data.sessions = [...data.sessions.filter(s => s.tokenHash !== record.tokenHash), record];
      await persist('onAddSession', () => { data.sessions = previous; }, record);
      return record;
    },
    async findSession(token, now = Date.now()) {
      assertReady();
      if (!token) return null;
      const hash = hashSessionToken(token);
      return data.sessions.find(s => s.tokenHash === hash && s.expiresAt > now) || null;
    },
    async removeSession(token) {
      assertReady();
      const hash = hashSessionToken(token);
      const previous = data.sessions;
      data.sessions = data.sessions.filter(s => s.tokenHash !== hash);
      await persist('onRemoveSession', () => { data.sessions = previous; }, hash);
    },
    async updateUserPassword(userId, passwordHash) {
      assertReady();
      const user = data.users.find(u => u.id === userId);
      if (!user) return null;
      const previous = user.passwordHash;
      user.passwordHash = passwordHash;
      await persist('onUpdateUserPassword', () => { user.passwordHash = previous; }, userId, passwordHash);
      return user;
    },
    async removeUserSessions(userId) {
      assertReady();
      const previous = data.sessions;
      data.sessions = data.sessions.filter(s => s.userId !== userId);
      await persist('onRemoveUserSessions', () => { data.sessions = previous; }, userId);
    },

    async setLatest(symbol, result) {
      assertReady();
      const record = clone(result);
      const previous = data.latest[symbol];
      data.latest[symbol] = record;
      await persist('onSetLatest', () => {
        if (previous === undefined) delete data.latest[symbol];
        else data.latest[symbol] = previous;
      }, symbol, record);
      return record;
    },

    async createSignal(input) {
      assertReady();
      const creation = clone(input);
      delete creation.status; delete creation.bestPrice;
      delete creation.trailingStop; delete creation.creation;
      const signal = {
        ...clone(creation),
        creation: Object.freeze(clone(creation)),
        status: 'active',
        bestPrice: creation.entry,
        trailingStop: input.trailingStop ?? creation.stopLoss,
        tp1HitAt: null, tp2HitAt: null, outcome: null,
        resultR: null, grossResultR: null, costR: null,
        resolvedPrice: null, resolvedAt: null,
        lastResolutionCandleCloseTime: creation.sourceCandleCloseTime ?? null,
      };
      const event = {
        id: crypto.randomUUID(), seq: seq + 1, signalId: signal.id,
        type: 'created', at: signal.createdAt || new Date().toISOString(),
        price: signal.entry, priceSource: 'source_candle_close',
        details: {
          direction: signal.direction, score: signal.score,
          validated: signal.validated,
          sourceCandleCloseTime: signal.sourceCandleCloseTime ?? null,
          costAssumptions: signal.costAssumptions ?? signal.estimatedRoundTripCost ?? null,
        },
      };
      const prevSeq = seq;
      seq = event.seq;
      data.signals.push(signal);
      data.signalEvents.push(event);
      await persist('onCreateSignal', () => {
        seq = prevSeq;
        data.signals = data.signals.filter(s => s !== signal);
        data.signalEvents = data.signalEvents.filter(e => e !== event);
      }, signal, event);
      return signal;
    },
    async addSignal(sig) { return store.createSignal(sig); },
    async getSignal(id) {
      assertReady();
      return data.signals.find(s => s.id === id) || null;
    },
    async listSignals() { assertReady(); return [...data.signals]; },
    async listActiveSignals() {
      assertReady();
      return data.signals.filter(s => s.status === 'active');
    },
    /** Append one audit event + whitelisted cache patch. No update/delete exists. */
    async appendSignalEvent(signalId, eventInput, cachePatch = {}) {
      assertReady();
      assertCachePatch(cachePatch);
      if (!eventInput || !eventInput.type) throw new Error('appendSignalEvent: event type is required');
      const signal = data.signals.find(s => s.id === signalId);
      if (!signal) throw new Error(`appendSignalEvent: unknown signal ${signalId}`);
      const event = {
        id: crypto.randomUUID(), seq: seq + 1, signalId,
        type: eventInput.type,
        at: eventInput.at || new Date().toISOString(),
        price: eventInput.price ?? null,
        priceSource: eventInput.priceSource ?? null,
        details: clone(eventInput.details || {}),
      };
      const prevSeq = seq;
      const prevCache = {};
      for (const k of Object.keys(cachePatch)) prevCache[k] = signal[k];
      seq = event.seq;
      data.signalEvents.push(event);
      Object.assign(signal, clone(cachePatch));
      await persist('onAppendSignalEvent', () => {
        seq = prevSeq;
        data.signalEvents = data.signalEvents.filter(e => e !== event);
        Object.assign(signal, prevCache);
      }, signal, event, clone(cachePatch));
      return { event, signal };
    },
    async listSignalEvents(signalId) {
      assertReady();
      return data.signalEvents
        .filter(e => !signalId || e.signalId === signalId)
        .sort((a, b) => a.seq - b.seq)
        .map(clone);
    },

    async recordScanRun(run) {
      assertReady();
      const record = { id: crypto.randomUUID(), ...clone(run) };
      data.scanRuns.push(record);
      await persist('onRecordScanRun', () => {
        data.scanRuns = data.scanRuns.filter(r => r !== record);
      }, record);
      return record;
    },
    async listScanRuns(limit = 200) {
      assertReady();
      return [...data.scanRuns].reverse().slice(0, limit).map(clone);
    },
    /** Diagnostics windows (24h/7d/30d): Postgres queries on demand so a
     * 30-day funnel is not limited to the 1000 rows loaded at init. */
    async listScanRunsSince(sinceMs, limit = 50000) {
      assertReady();
      if (hooks.onListScanRunsSince) return hooks.onListScanRunsSince(sinceMs, limit);
      return data.scanRuns
        .filter(r => Date.parse(r.scannedAt || '') >= sinceMs)
        .slice(-limit).map(clone);
    },

    // Scheduler heartbeat (PR-A diagnostics): one row per scan start /
    // completion / failure, so Render-free sleep gaps are visible as
    // missing heartbeats instead of being guessed at. JSON mode keeps the
    // last 500 in the file; Postgres keeps the table (pruned on read).
    async recordSchedulerHeartbeat(heartbeat) {
      assertReady();
      const record = { id: crypto.randomUUID(), ...clone(heartbeat) };
      if (!Array.isArray(data.schedulerHeartbeats)) data.schedulerHeartbeats = [];
      data.schedulerHeartbeats.push(record);
      if (data.schedulerHeartbeats.length > 500) {
        data.schedulerHeartbeats = data.schedulerHeartbeats.slice(-500);
      }
      await persist('onRecordSchedulerHeartbeat', () => {
        data.schedulerHeartbeats = data.schedulerHeartbeats.filter(h => h !== record);
      }, clone(record));
      return clone(record);
    },
    async listSchedulerHeartbeats(limit = 50) {
      assertReady();
      if (hooks.onListSchedulerHeartbeats) return hooks.onListSchedulerHeartbeats(limit);
      return [...(data.schedulerHeartbeats || [])].reverse().slice(0, limit).map(clone);
    },
    /** Phase 5 PR B monitoring windows: Postgres queries on demand so a
     * 7d/30d heartbeat-gap report is not limited to the last 500 rows.
     * JSON mode keeps only the last 500 heartbeats — coverage is reported
     * honestly by the monitoring endpoint, never assumed. */
    async listSchedulerHeartbeatsSince(sinceMs, limit = 20000) {
      assertReady();
      if (hooks.onListSchedulerHeartbeatsSince) return hooks.onListSchedulerHeartbeatsSince(sinceMs, limit);
      return (data.schedulerHeartbeats || [])
        .filter(h => Date.parse(h.at || h.createdAt || '') >= sinceMs)
        .slice(-limit).map(clone);
    },

    async enqueueTelegram({ dedupeKey, kind, signalId = null, text, now = Date.now() }) {
      assertReady();
      const existing = data.telegramOutbox.find(o => o.dedupeKey === dedupeKey);
      if (existing) return { created: false, entry: clone(existing) };
      const entry = {
        id: crypto.randomUUID(), dedupeKey, kind, signalId, text,
        status: 'pending', attempts: 0, nextAttemptAt: now,
        lastError: null, createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(), sentAt: null,
      };
      data.telegramOutbox.push(entry);
      let inserted;
      try {
        inserted = hooks.onEnqueueTelegram ? await hooks.onEnqueueTelegram(clone(entry)) : undefined;
      } catch (e) {
        data.telegramOutbox = data.telegramOutbox.filter(o => o !== entry);
        throw e;
      }
      if (inserted === false) { // DB unique dedupe_key race (other instance)
        data.telegramOutbox = data.telegramOutbox.filter(o => o !== entry);
        return { created: false, entry: clone(entry) };
      }
      return { created: true, entry: clone(entry) };
    },
    async listPendingTelegram(now = Date.now(), { includeNotConfigured = false } = {}) {
      assertReady();
      return data.telegramOutbox
        .filter(o => o.status === 'pending' && (
          (o.nextAttemptAt ?? 0) <= now
          // Entries parked only because Telegram env was missing must flush
          // immediately once it is configured (startup/scan after redeploy),
          // not wait out the not-configured backoff.
          || (includeNotConfigured && o.lastError === 'telegram_not_configured')
        ))
        .map(clone);
    },
    async _updateTelegram(id, next) {
      const entry = data.telegramOutbox.find(o => o.id === id);
      if (!entry) throw new Error(`telegram outbox: unknown entry ${id}`);
      const previous = clone(entry);
      Object.assign(entry, next);
      await persist('onUpdateTelegram', () => { Object.assign(entry, previous); }, clone(entry));
      return clone(entry);
    },
    async markTelegramSent(id, now = Date.now()) {
      assertReady();
      const entry = data.telegramOutbox.find(o => o.id === id);
      if (!entry) throw new Error(`markTelegramSent: unknown outbox entry ${id}`);
      return store._updateTelegram(id, {
        status: 'sent', attempts: entry.attempts + 1,
        sentAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
        lastError: null, nextAttemptAt: null,
      });
    },
    async markTelegramFailed(id, errorMessage, { now = Date.now(), maxAttempts = 5, retryDelayMs = null } = {}) {
      assertReady();
      const entry = data.telegramOutbox.find(o => o.id === id);
      if (!entry) throw new Error(`markTelegramFailed: unknown outbox entry ${id}`);
      const attempts = entry.attempts + 1;
      const exhausted = attempts >= maxAttempts;
      const delay = retryDelayMs ?? Math.min(60 * 60000, 60000 * 2 ** (attempts - 1));
      return store._updateTelegram(id, {
        attempts,
        status: exhausted ? 'failed' : 'pending',
        nextAttemptAt: exhausted ? null : now + delay,
        lastError: String(errorMessage || 'send failed').slice(0, 500),
        updatedAt: new Date(now).toISOString(),
      });
    },
    async markTelegramExpired(id, reason, now = Date.now()) {
      assertReady();
      const entry = data.telegramOutbox.find(o => o.id === id);
      if (!entry) throw new Error(`markTelegramExpired: unknown outbox entry ${id}`);
      return store._updateTelegram(id, {
        status: 'failed', attempts: entry.attempts + 1, nextAttemptAt: null,
        lastError: String(reason || 'expired_not_sent').slice(0, 500),
        updatedAt: new Date(now).toISOString(),
      });
    },
    async markTelegramSuppressed(id, reason, now = Date.now()) {
      assertReady();
      const entry = data.telegramOutbox.find(o => o.id === id);
      if (!entry) throw new Error(`markTelegramSuppressed: unknown outbox entry ${id}`);
      // Deliberately NOT sent (e.g. majors research-only allowlist).
      // Recorded for audit; attempts stays 0 because nothing was attempted.
      return store._updateTelegram(id, {
        status: 'suppressed', nextAttemptAt: null,
        lastError: String(reason || 'telegram_allowlist').slice(0, 500),
        updatedAt: new Date(now).toISOString(),
      });
    },
    async telegramOutboxCounts() {
      assertReady();
      const counts = { pending: 0, sent: 0, failed: 0, suppressed: 0 };
      for (const o of data.telegramOutbox) if (counts[o.status] !== undefined) counts[o.status] += 1;
      return counts;
    },

    // Phase 4 admin backtest jobs. Partial per-instrument results are
    // saved as each instrument finishes, so a Render free spin-down /
    // restart loses at most the instrument in flight, never everything.
    async createBacktestJob(job) {
      assertReady();
      const record = clone(job);
      data.backtestJobs.push(record);
      await persist('onCreateBacktestJob', () => {
        data.backtestJobs = data.backtestJobs.filter(j => j !== record);
      }, record);
      return clone(record);
    },
    async updateBacktestJob(id, patch) {
      assertReady();
      const job = data.backtestJobs.find(j => j.id === id);
      if (!job) throw new Error(`backtest job: unknown job ${id}`);
      const previous = clone(job);
      Object.assign(job, clone(patch), { updatedAt: new Date().toISOString() });
      await persist('onUpdateBacktestJob', () => { Object.assign(job, previous); }, clone(job));
      return clone(job);
    },
    async getBacktestJob(id) {
      assertReady();
      const job = data.backtestJobs.find(j => j.id === id);
      return job ? clone(job) : null;
    },
    async listBacktestJobs(limit = 20) {
      assertReady();
      return [...data.backtestJobs].reverse().slice(0, limit).map(clone);
    },

    // Phase 4b candle cache. Postgres: durable rows in candle_cache,
    // queried on demand (candles are NOT loaded into memory at startup).
    // JSON/memory mode: process-local only — deliberately not written into
    // the JSON file (tens of thousands of bars would bloat every persist),
    // so the cache is empty after a restart and the job report says so.
    async getCandleCache(cacheKey) {
      assertReady();
      if (hooks.onGetCandleCache) return hooks.onGetCandleCache(cacheKey);
      const entry = candleCacheMemory.get(cacheKey);
      return entry ? clone(entry) : null;
    },
    async putCandleCache(entry) {
      assertReady();
      const record = clone(entry);
      if (hooks.onPutCandleCache) await hooks.onPutCandleCache(record);
      else candleCacheMemory.set(record.cacheKey, record);
      return { cacheKey: record.cacheKey, bars: record.bars, fetchedAt: record.fetchedAt };
    },
    async listCandleCacheMeta() {
      assertReady();
      if (hooks.onListCandleCacheMeta) return hooks.onListCandleCacheMeta();
      return [...candleCacheMemory.values()].map(({ candles, ...meta }) => clone(meta));
    },

    // Phase 4b variant checkpoints: one compact result per
    // variant+instrument pair. Postgres: durable rows queried on demand
    // (never bulk-loaded at init). JSON mode: persisted in the JSON file
    // (checkpoints are kilobytes, unlike candles).
    async getBacktestCheckpoint(checkpointKey) {
      assertReady();
      if (hooks.onGetBacktestCheckpoint) return hooks.onGetBacktestCheckpoint(checkpointKey);
      const entry = (data.backtestCheckpoints || {})[checkpointKey];
      return entry ? clone(entry) : null;
    },
    async putBacktestCheckpoint(entry) {
      assertReady();
      const record = clone(entry);
      if (hooks.onPutBacktestCheckpoint) await hooks.onPutBacktestCheckpoint(record);
      else {
        if (!data.backtestCheckpoints) data.backtestCheckpoints = {};
        const previous = data.backtestCheckpoints[record.checkpointKey];
        data.backtestCheckpoints[record.checkpointKey] = record;
        await persist('onPersistCheckpoint', () => {
          if (previous === undefined) delete data.backtestCheckpoints[record.checkpointKey];
          else data.backtestCheckpoints[record.checkpointKey] = previous;
        }, record);
      }
      return { checkpointKey: record.checkpointKey };
    },
    async listBacktestCheckpoints({ kind = 'phase4b', years = null } = {}) {
      assertReady();
      if (hooks.onListBacktestCheckpoints) return hooks.onListBacktestCheckpoints({ kind, years });
      return Object.values(data.backtestCheckpoints || {})
        .filter(e => e.kind === kind && (years === null || e.years === years))
        .map(clone);
    },


    // Phase 6 trading journal: user-scoped manual trades. Every method
    // filters by userId — one user can never read/edit another's journal.
    async listJournalTrades(userId) {
      assertReady();
      return data.journalTrades.filter(t => t.userId === userId).map(clone);
    },
    async createJournalTrade(userId, trade) {
      assertReady();
      const record = { id: crypto.randomUUID(), userId, ...clone(trade),
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      data.journalTrades.push(record);
      await persist('onCreateJournalTrade', () => {
        data.journalTrades = data.journalTrades.filter(t => t !== record);
      }, clone(record));
      return clone(record);
    },
    async updateJournalTrade(userId, id, trade) {
      assertReady();
      const record = data.journalTrades.find(t => t.id === id && t.userId === userId);
      if (!record) return null;
      const previous = clone(record);
      Object.assign(record, clone(trade), { id, userId, updatedAt: new Date().toISOString() });
      await persist('onUpdateJournalTrade', () => { Object.assign(record, previous); }, clone(record));
      return clone(record);
    },
    async deleteJournalTrade(userId, id) {
      assertReady();
      const record = data.journalTrades.find(t => t.id === id && t.userId === userId);
      if (!record) return false;
      data.journalTrades = data.journalTrades.filter(t => t !== record);
      await persist('onDeleteJournalTrade', () => { data.journalTrades.push(record); }, userId, id);
      return true;
    },
    async getUserPreferences(userId) {
      assertReady();
      return clone(data.userPreferences[userId] || {});
    },
    async setUserPreferences(userId, prefs) {
      assertReady();
      const previous = data.userPreferences[userId];
      data.userPreferences[userId] = clone(prefs);
      await persist('onSetUserPreferences', () => {
        if (previous === undefined) delete data.userPreferences[userId];
        else data.userPreferences[userId] = previous;
      }, userId, clone(prefs));
      return clone(prefs);
    },

    // Web Push subscriptions, per user+device (endpoint is the identity).
    // Stored only for users who opted in on that device; pruned on
    // unsubscribe, logout-device opt-out, or push-service 404/410.
    async addPushSubscription(userId, subscription) {
      assertReady();
      const record = {
        id: crypto.randomUUID(), userId,
        endpoint: subscription.endpoint, keys: clone(subscription.keys),
        createdAt: new Date().toISOString(),
      };
      const previous = data.pushSubscriptions;
      data.pushSubscriptions = [
        ...data.pushSubscriptions.filter(x => x.endpoint !== record.endpoint), record,
      ];
      await persist('onAddPushSubscription', () => { data.pushSubscriptions = previous; }, record);
      return record;
    },
    async removePushSubscription(userId, endpoint) {
      assertReady();
      const previous = data.pushSubscriptions;
      data.pushSubscriptions = data.pushSubscriptions
        .filter(x => !(x.endpoint === endpoint && (userId === null || x.userId === userId)));
      const removed = previous.length - data.pushSubscriptions.length;
      if (removed) {
        await persist('onRemovePushSubscription',
          () => { data.pushSubscriptions = previous; }, endpoint);
      }
      return removed;
    },
    async listPushSubscriptions() {
      assertReady();
      return clone(data.pushSubscriptions);
    },
    async listUserPushSubscriptions(userId) {
      assertReady();
      return clone(data.pushSubscriptions.filter(x => x.userId === userId));
    },

    // Admin broadcast audit log (append-only in app code): every send
    // attempt with counts, so announcements are accountable.
    async addBroadcastLog(entry) {
      assertReady();
      const record = { id: crypto.randomUUID(), at: new Date().toISOString(), ...clone(entry) };
      const previous = data.broadcastLog;
      data.broadcastLog = [...(data.broadcastLog || []), record].slice(-200);
      await persist('onAddBroadcastLog', () => { data.broadcastLog = previous; }, record);
      return record;
    },
    async listBroadcastLog(limit = 20) {
      assertReady();
      return clone((data.broadcastLog || []).slice(-limit).reverse());
    },
    async listUsers() { assertReady(); return clone(data.users); },

    // In-app notification inbox, per user. dedupeKey makes signal
    // lifecycle + broadcast backfill idempotent (no double entries).
    async addNotification(entry) {
      assertReady();
      if (entry.dedupeKey && (data.notifications || []).some(
        n => n.userId === entry.userId && n.dedupeKey === entry.dedupeKey)) return null;
      const record = {
        id: crypto.randomUUID(), userId: entry.userId,
        kind: entry.kind || 'announcement', title: entry.title,
        body: entry.body || '', link: entry.link || '/',
        dedupeKey: entry.dedupeKey || null, readAt: null, deletedAt: null,
        createdAt: entry.createdAt || new Date().toISOString(),
      };
      const previous = data.notifications;
      data.notifications = [...(data.notifications || []), record].slice(-5000);
      await persist('onAddNotification', () => { data.notifications = previous; }, record);
      return clone(record);
    },
    async listNotifications(userId, limit = 50) {
      assertReady();
      return clone((data.notifications || []).filter(n => n.userId === userId && !n.deletedAt)
        .slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .slice(0, limit));
    },
    async unreadNotificationCount(userId) {
      assertReady();
      return (data.notifications || []).filter(n => n.userId === userId && !n.readAt && !n.deletedAt).length;
    },
    async markNotificationRead(userId, id) {
      assertReady();
      const n = (data.notifications || []).find(x => x.id === id && x.userId === userId && !x.deletedAt);
      if (!n) return null;
      if (!n.readAt) {
        n.readAt = new Date().toISOString();
        await persist('onMarkNotificationRead', () => { n.readAt = null; }, userId, id, n.readAt);
      }
      return clone(n);
    },
    async markAllNotificationsRead(userId) {
      assertReady();
      const at = new Date().toISOString(); let count = 0;
      for (const n of data.notifications || []) {
        if (n.userId === userId && !n.readAt && !n.deletedAt) { n.readAt = at; count++; }
      }
      if (count) await persist('onMarkAllNotificationsRead', () => {}, userId, at);
      return count;
    },
    // Soft delete: row + dedupeKey stay as a tombstone so broadcast
    // backfill can never resurrect a deleted notification.
    async deleteNotification(userId, id) {
      assertReady();
      const n = (data.notifications || []).find(x => x.id === id && x.userId === userId && !x.deletedAt);
      if (!n) return null;
      n.deletedAt = new Date().toISOString();
      await persist('onDeleteNotification', () => { n.deletedAt = null; }, userId, id, n.deletedAt);
      return clone(n);
    },
    async deleteAllNotifications(userId) {
      assertReady();
      const at = new Date().toISOString(); let count = 0;
      for (const n of data.notifications || []) {
        if (n.userId === userId && !n.deletedAt) { n.deletedAt = at; count++; }
      }
      if (count) await persist('onDeleteAllNotifications', () => {}, userId, at);
      return count;
    },

    // Feedback / analytics / client errors (privacy-safe, self-hosted).
    async addFeedback(entry) {
      assertReady();
      const record = { id: crypto.randomUUID(), userId: entry.userId, email: entry.email || null,
        category: entry.category, message: entry.message, resolvedAt: null,
        createdAt: entry.createdAt || new Date().toISOString() };
      const previous = data.feedback;
      data.feedback = [...(data.feedback || []), record].slice(-2000);
      await persist('onAddFeedback', () => { data.feedback = previous; }, record);
      return clone(record);
    },
    async listFeedback(limit = 100) {
      assertReady();
      return clone((data.feedback || []).slice().sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit));
    },
    async resolveFeedback(id, resolved = true) {
      assertReady();
      const f = (data.feedback || []).find(x => x.id === id);
      if (!f) return null;
      f.resolvedAt = resolved ? new Date().toISOString() : null;
      await persist('onResolveFeedback', () => {}, id, f.resolvedAt);
      return clone(f);
    },
    async deleteFeedback(id) {
      assertReady();
      const before = (data.feedback || []).length;
      data.feedback = (data.feedback || []).filter(x => x.id !== id);
      if (data.feedback.length === before) return false;
      await persist('onDeleteFeedback', () => {}, id);
      return true;
    },
    async recordAnalyticsEvent(entry) {
      assertReady();
      const record = { id: crypto.randomUUID(), day: entry.day, kind: entry.kind,
        screen: entry.screen || null, userHash: entry.userHash || null,
        createdAt: entry.createdAt || new Date().toISOString() };
      const previous = data.analyticsEvents;
      data.analyticsEvents = [...(data.analyticsEvents || []), record].slice(-20000);
      await persist('onRecordAnalyticsEvent', () => { data.analyticsEvents = previous; }, record);
      return clone(record);
    },
    async listAnalyticsEvents(sinceDay) {
      assertReady();
      return clone((data.analyticsEvents || []).filter(e => !sinceDay || e.day >= sinceDay));
    },
    async addClientError(entry) {
      assertReady();
      const record = { id: crypto.randomUUID(), message: entry.message,
        stack: entry.stack || '', screen: entry.screen || 'other',
        createdAt: entry.createdAt || new Date().toISOString() };
      const previous = data.clientErrors;
      data.clientErrors = [...(data.clientErrors || []), record].slice(-1000);
      await persist('onAddClientError', () => { data.clientErrors = previous; }, record);
      return clone(record);
    },
    async listClientErrors(limit = 100) {
      assertReady();
      return clone((data.clientErrors || []).slice().sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit));
    },
    async deleteClientError(id) {
      assertReady();
      const before = (data.clientErrors || []).length;
      data.clientErrors = (data.clientErrors || []).filter(x => x.id !== id);
      if (data.clientErrors.length === before) return false;
      await persist('onDeleteClientError', () => {}, id);
      return true;
    },

    // Password-reset tokens: only the SHA-256 hash is stored, single-use,
    // 1h expiry enforced by caller via expiresAt. A new request replaces
    // the user's older tokens.
    async addPasswordResetToken({ userId, tokenHash, expiresAt }) {
      assertReady();
      const record = { id: crypto.randomUUID(), userId, tokenHash, expiresAt, createdAt: Date.now(), usedAt: null };
      const previous = data.passwordResetTokens;
      data.passwordResetTokens = [
        ...data.passwordResetTokens.filter(x => x.userId !== userId), record,
      ];
      await persist('onAddPasswordResetToken',
        () => { data.passwordResetTokens = previous; }, record);
      return record;
    },
    async consumePasswordResetToken(tokenHash, now = Date.now()) {
      assertReady();
      const record = data.passwordResetTokens.find(x => x.tokenHash === tokenHash);
      if (!record || record.usedAt || record.expiresAt <= now) return null;
      const previous = data.passwordResetTokens;
      data.passwordResetTokens = data.passwordResetTokens.filter(x => x !== record);
      await persist('onConsumePasswordResetToken',
        () => { data.passwordResetTokens = previous; }, record.id);
      return record;
    },

    async getInstrumentOverrides() {
      assertReady();
      return { ...data.instrumentOverrides };
    },
    async setInstrumentOverride(symbol, enabled) {
      assertReady();
      const previous = data.instrumentOverrides[symbol];
      data.instrumentOverrides[symbol] = Boolean(enabled);
      await persist('onSetInstrumentOverride', () => {
        if (previous === undefined) delete data.instrumentOverrides[symbol];
        else data.instrumentOverrides[symbol] = previous;
      }, symbol, Boolean(enabled));
      return { symbol, enabled: Boolean(enabled) };
    },
  };
  return store;
}

/** Legacy JSON migration: hash plaintext session tokens; freeze legacy signals. */
function migrateLegacyData(raw) {
  const data = { ...emptyData(), ...(raw || {}) };
  data.sessions = (data.sessions || []).map(s => {
    if (s.tokenHash) return s;
    if (s.token) {
      const { token, ...rest } = s;
      return { ...rest, tokenHash: hashSessionToken(token) };
    }
    return s;
  }).filter(s => s.tokenHash);
  data.signals = (data.signals || []).map(s => (s.creation ? s : {
    ...s,
    creation: Object.freeze(clone(s)),
    lastResolutionCandleCloseTime: s.lastResolutionCandleCloseTime ?? s.sourceCandleCloseTime ?? null,
  }));
  return data;
}

/**
 * JSON file store (local dev / no DATABASE_URL). `:memory:` for tests.
 * Corrupt file FAILS CLOSED (Phase 1 audit: silently resetting to empty
 * destroyed the record without a trace); the file is left untouched.
 */
function createStore(file = process.env.DATA_FILE || path.join(__dirname, '..', 'data', 'store.json')) {
  let initial = emptyData();
  if (file !== ':memory:' && fs.existsSync(file)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new Error(`store: ${file} exists but is not valid JSON (${e.message}). Refusing to silently reset it to empty — inspect/fix or move the file, then restart.`);
    }
    initial = migrateLegacyData(parsed);
  }
  if (file !== ':memory:') {
    console.warn('storage: JSON file mode (no DATABASE_URL) — EPHEMERAL on Render free, data lost on redeploy. Set DATABASE_URL in host env for Postgres.');
  }
  let storeRef = null;
  function save() {
    if (file === ':memory:') return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(storeRef.data, null, 2));
    fs.renameSync(tmp, file);
  }
  const persistHook = async () => { save(); };
  const hooks = {
    onAddUser: persistHook, onAddSession: persistHook, onRemoveSession: persistHook,
    onUpdateUserPassword: persistHook, onRemoveUserSessions: persistHook,
    onSetLatest: persistHook, onCreateSignal: persistHook,
    onAppendSignalEvent: persistHook, onRecordScanRun: persistHook,
    onRecordSchedulerHeartbeat: persistHook,
    onEnqueueTelegram: persistHook, onUpdateTelegram: persistHook,
    onSetInstrumentOverride: persistHook,
    onCreateBacktestJob: persistHook, onUpdateBacktestJob: persistHook,
    onCreateJournalTrade: persistHook, onUpdateJournalTrade: persistHook,
    onAddPushSubscription: persistHook, onRemovePushSubscription: persistHook,
    onAddBroadcastLog: persistHook,
    onAddPasswordResetToken: persistHook, onConsumePasswordResetToken: persistHook,
    onDeleteJournalTrade: persistHook, onSetUserPreferences: persistHook,
    onPersistCheckpoint: persistHook,
  };
  // persistent=false: JSON file does not survive a Render redeploy.
  storeRef = createCoreStore({ mode: 'json', persistent: false, hooks });
  storeRef._load(initial);
  storeRef.save = save;
  storeRef.file = file;
  return storeRef;
}

/** DATABASE_URL set -> Postgres (fail-closed). Not set -> JSON + warning. */
function createStoreFromEnv(env = process.env, opts = {}) {
  if (env.DATABASE_URL) {
    const { createPostgresStore } = require('./postgres-store');
    return createPostgresStore({ databaseUrl: env.DATABASE_URL, env, ...opts });
  }
  return createStore(opts.file || env.DATA_FILE || undefined);
}

module.exports = {
  createStore, createStoreFromEnv, createCoreStore, migrateLegacyData,
  IMMUTABLE_SIGNAL_FIELDS, CACHE_SIGNAL_FIELDS, emptyData,
};
