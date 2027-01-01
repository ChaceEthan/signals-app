'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore, createStoreFromEnv } = require('../src/store');
const { createPostgresStore } = require('../src/postgres-store');
const { MIGRATION_SQL, TABLES } = require('../src/schema');
const { evaluateResolution } = require('../src/resolution');
const { hashSessionToken } = require('../src/auth');
const { createApp } = require('../src/app');
const { loadInstruments } = require('../src/instruments');

const HOUR = 3600000;
const T0 = Date.UTC(2026, 11, 28, 15, 0, 0); // Monday

function sampleSignal(overrides = {}) {
  return {
    id: 'sig-1', symbol: 'BTCUSDT', instrument: 'BTC/USD', assetClass: 'crypto',
    direction: 'BUY', score: 6, confidence: 86, reasons: ['test reason'],
    entry: 100, stopLoss: 98, takeProfit1: 103, takeProfit2: 105,
    trailingStop: 98, trailDistance: 4, maxHoldHours: 144,
    riskReward1: 1.5, riskReward2: 2.5, indicators: { adx: 40 },
    timeframe: '1h', createdAt: new Date(T0).toISOString(),
    validated: true, validationLabel: 'backtested',
    sourceCandleOpenTime: T0 - HOUR, sourceCandleCloseTime: T0 - 1,
    sourceCandle: { openTime: T0 - HOUR, closeTime: T0 - 1, open: 99, high: 101, low: 98.5, close: 100 },
    costAssumptions: { pips: null, pct: 0.15, basis: 'assumed 0.15% round-trip' },
    estimatedRoundTripCost: { pips: null, pct: 0.15, basis: 'assumed 0.15% round-trip' },
    provider: 'binance',
    ...overrides,
  };
}
function candle(openTime, open, high, low, close) {
  return { openTime, closeTime: openTime + HOUR - 1, open, high, low, close, volume: 1 };
}

// ---------- store contract (JSON fallback) ----------

test('store: sessions are hashed, never plaintext; legacy plaintext migrated', async () => {
  const store = createStore(':memory:');
  await store.addUser({ id: 'u1', email: 'a@b.rw', passwordHash: 'scrypt:x:y', createdAt: new Date(T0).toISOString() });
  await store.addSession({ token: 'raw-secret-token', userId: 'u1', expiresAt: Date.now() + 60000 });
  const raw = JSON.stringify(store.data);
  assert.ok(!raw.includes('raw-secret-token'), 'plaintext token must not be stored');
  assert.equal(store.data.sessions[0].tokenHash, hashSessionToken('raw-secret-token'));
  assert.equal((await store.findSession('raw-secret-token')).userId, 'u1');
  assert.equal(await store.findSession('wrong-token'), null);
  await store.removeSession('raw-secret-token');
  assert.equal(await store.findSession('raw-secret-token'), null);

  // Legacy JSON file with plaintext token: hashed on load, still works.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signals-2b-'));
  const file = path.join(dir, 'store.json');
  fs.writeFileSync(file, JSON.stringify({
    users: [{ id: 'u1', email: 'a@b.rw', passwordHash: 'x' }],
    sessions: [{ token: 'legacy-token', userId: 'u1', expiresAt: Date.now() + 60000 }],
    signals: [], latest: {},
  }));
  const legacy = createStore(file);
  assert.ok(!JSON.stringify(legacy.data).includes('legacy-token'));
  assert.equal((await legacy.findSession('legacy-token')).userId, 'u1');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('store: corrupt JSON file fails closed instead of silently resetting', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signals-2b-'));
  const file = path.join(dir, 'store.json');
  fs.writeFileSync(file, '{not json');
  assert.throws(() => createStore(file), /Refusing to silently reset/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{not json', 'file left untouched');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('store: signal creation immutable, events append-only and ordered', async () => {
  const store = createStore(':memory:');
  const sig = await store.createSignal(sampleSignal());
  assert.equal(sig.status, 'active');
  assert.equal(sig.creation.entry, 100);
  assert.ok(Object.isFrozen(sig.creation));
  // Cache patch may not touch creation fields.
  await assert.rejects(
    store.appendSignalEvent(sig.id, { type: 'x' }, { entry: 1 }),
    /creation record is immutable/);
  await assert.rejects(
    store.appendSignalEvent(sig.id, { type: 'x' }, { reasons: [] }),
    /creation record is immutable/);
  const { event } = await store.appendSignalEvent(sig.id,
    { type: 'tp1_hit', price: 103, priceSource: 'candle_range' }, { tp1HitAt: new Date(T0).toISOString() });
  assert.equal(event.seq, 2);
  const events = await store.listSignalEvents(sig.id);
  assert.deepEqual(events.map(e => e.type), ['created', 'tp1_hit']);
  assert.deepEqual(events.map(e => e.seq), [1, 2]);
  // Returned events are copies: mutating them does not rewrite the ledger.
  events[0].type = 'hacked';
  assert.equal((await store.listSignalEvents(sig.id))[0].type, 'created');
  // No update/delete surface for events.
  assert.equal(store.updateSignalEvent, undefined);
  assert.equal(store.deleteSignalEvent, undefined);
  assert.equal(store.updateSignal, undefined);
});

test('store: scan runs recorded incl NO_TRADE; outbox dedupe + retry states', async () => {
  const store = createStore(':memory:');
  await store.recordScanRun({
    scannedAt: new Date(T0).toISOString(), symbol: 'EUR/USD', instrument: 'EUR/USD',
    direction: 'NO_TRADE', decision: 'no_trade', score: 2, provider: 'twelvedata',
  });
  const runs = await store.listScanRuns();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].decision, 'no_trade');

  const first = await store.enqueueTelegram({ dedupeKey: 'signal:sig-1', kind: 'signal', signalId: 'sig-1', text: 'hi', now: T0 });
  const dupe = await store.enqueueTelegram({ dedupeKey: 'signal:sig-1', kind: 'signal', signalId: 'sig-1', text: 'hi again', now: T0 });
  assert.equal(first.created, true);
  assert.equal(dupe.created, false);
  assert.equal(store.data.telegramOutbox.length, 1);

  // Failure: attempts++, backoff, still pending; exhaust -> failed.
  let entry = await store.markTelegramFailed(first.entry.id, 'HTTP 500', { now: T0, maxAttempts: 2 });
  assert.equal(entry.status, 'pending');
  assert.equal(entry.attempts, 1);
  assert.ok(entry.nextAttemptAt > T0);
  assert.equal((await store.listPendingTelegram(T0)).length, 0, 'backoff not yet due');
  entry = await store.markTelegramFailed(first.entry.id, 'HTTP 500', { now: T0 + 120000, maxAttempts: 2 });
  assert.equal(entry.status, 'failed');
  assert.equal(entry.attempts, 2);

  const second = await store.enqueueTelegram({ dedupeKey: 'resolution:sig-1', kind: 'resolution', signalId: 'sig-1', text: 'done', now: T0 });
  entry = await store.markTelegramSent(second.entry.id, T0 + 1000);
  assert.equal(entry.status, 'sent');
  assert.ok(entry.sentAt);
  assert.deepEqual(await store.telegramOutboxCounts(), { pending: 0, sent: 1, failed: 1, suppressed: 0 });
});

test('store: instrument overrides round-trip', async () => {
  const store = createStore(':memory:');
  await store.setInstrumentOverride('EUR/USD', false);
  await store.setInstrumentOverride('XAG/USD', true);
  assert.deepEqual(await store.getInstrumentOverrides(), { 'EUR/USD': false, 'XAG/USD': true });
});

// ---------- schema / Postgres (fake client, no live DB) ----------

test('schema: idempotent migration covers all tables + append-only triggers', () => {
  for (const table of TABLES) {
    assert.match(MIGRATION_SQL, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`), table);
  }
  assert.match(MIGRATION_SQL, /token_hash TEXT PRIMARY KEY/);
  assert.doesNotMatch(MIGRATION_SQL, /\btoken TEXT\b/, 'no plaintext token column');
  assert.match(MIGRATION_SQL, /dedupe_key TEXT NOT NULL UNIQUE/);
  assert.match(MIGRATION_SQL, /signal_events is append-only/);
  assert.match(MIGRATION_SQL, /signals creation record is immutable/);
  assert.match(MIGRATION_SQL, /BEFORE UPDATE ON signal_events/);
  assert.match(MIGRATION_SQL, /BEFORE DELETE ON signal_events/);
  assert.doesNotMatch(MIGRATION_SQL, /DROP TABLE/);
});

test('postgres: DATABASE_URL set but pg missing -> fail closed, no URL leak, no JSON fallback', async () => {
  const store = createPostgresStore({
    databaseUrl: 'postgres://user:secretpass@db.example.com:5432/db',
    pgModuleLoader: async () => { const e = new Error("Cannot find module 'pg'"); e.code = 'MODULE_NOT_FOUND'; throw e; },
  });
  assert.equal(store.status().mode, 'postgres');
  assert.equal(store.status().connected, false);
  await assert.rejects(store.init(), (e) => {
    assert.equal(e.code, 'pg_missing');
    assert.match(e.message, /Refusing to fall back to ephemeral JSON/);
    assert.ok(!e.message.includes('secretpass'), 'connection string must never leak');
    return true;
  });
  // Operations before init also fail closed.
  await assert.rejects(store.findUserByEmail('a@b.rw'), /not initialized/);
});

test('postgres: fake client init runs migration, loads cache, writes parameterized SQL', async () => {
  const queries = [];
  const fakePool = {
    async query(sql, params) {
      queries.push({ sql: String(sql), params });
      if (/FROM users/.test(sql)) return { rows: [{ id: 'u1', email: 'a@b.rw', password_hash: 'h', created_at: new Date(T0) }] };
      if (/FROM instrument_overrides/.test(sql)) return { rows: [{ symbol: 'EUR/USD', enabled: false }] };
      return { rows: [], rowCount: 1 };
    },
    async connect() {
      return {
        query: (sql, params) => fakePool.query(sql, params),
        release() {},
      };
    },
    async end() {},
  };
  const store = createPostgresStore({ databaseUrl: 'postgres://x', poolFactory: async () => fakePool });
  const status = await store.init();
  assert.deepEqual(
    { mode: status.mode, connected: status.connected, persistent: status.persistent },
    { mode: 'postgres', connected: true, persistent: true });
  assert.ok(queries.some(q => q.sql.includes('CREATE TABLE IF NOT EXISTS signals')), 'migration ran');
  assert.equal((await store.findUserByEmail('a@b.rw')).id, 'u1');
  assert.deepEqual(await store.getInstrumentOverrides(), { 'EUR/USD': false });

  const sig = await store.createSignal(sampleSignal());
  const insert = queries.find(q => /INSERT INTO signals/.test(q.sql));
  assert.ok(insert, 'signal insert issued');
  assert.match(insert.sql, /\$1/);
  assert.ok(!insert.sql.includes('BTCUSDT'), 'values are parameters, not interpolated');
  assert.ok(queries.some(q => /INSERT INTO signal_events/.test(q.sql)), 'created event inserted');
  assert.ok(queries.some(q => q.sql === 'BEGIN') && queries.some(q => q.sql === 'COMMIT'), 'transaction used');

  await store.appendSignalEvent(sig.id,
    { type: 'closed_trailing_stop', price: 97, priceSource: 'candle_open_gap' },
    { status: 'closed', outcome: 'trailing_stop', resultR: -1.575, resolvedPrice: 97 });
  const update = queries.find(q => /UPDATE signals SET/.test(q.sql));
  assert.ok(update);
  assert.match(update.sql, /status = \$2/);
  assert.doesNotMatch(update.sql, /entry =/, 'creation columns never updated');

  const enq = await store.enqueueTelegram({ dedupeKey: 'signal:sig-1', kind: 'signal', signalId: 'sig-1', text: 'hi', now: T0 });
  assert.equal(enq.created, true);
  assert.ok(queries.some(q => /ON CONFLICT \(dedupe_key\) DO NOTHING/.test(q.sql)));
  await store.close();
});

test('store selection: no DATABASE_URL -> JSON with warning; set -> postgres', () => {
  const json = createStoreFromEnv({}, { file: ':memory:' });
  assert.equal(json.status().mode, 'json');
  assert.match(json.status().warning, /EPHEMERAL/);
  const pg = createStoreFromEnv({ DATABASE_URL: 'postgres://user:pass@host/db' });
  assert.equal(pg.status().mode, 'postgres');
  assert.ok(!JSON.stringify(pg.status()).includes('pass'), 'status never leaks connection string');
});

// ---------- conservative resolution ----------

test('resolution: gap-through-stop exits at worse candle open, cost deducted', () => {
  const sig = { ...sampleSignal(), status: 'active', bestPrice: 100, trailingStop: 98, tp1HitAt: null, tp2HitAt: null, lastResolutionCandleCloseTime: T0 - 1 };
  // Next candle gaps open at 96, below the 98 stop.
  const candles = [candle(T0, 96, 97, 95, 96.5)];
  const r = evaluateResolution(sig, candles, { now: T0 + HOUR });
  assert.equal(r.closed, true);
  assert.equal(r.patch.resolvedPrice, 96, 'exit at open, not at stop 98');
  // gross = (96-100)/2 = -2R; costR = 0.15% of 100 / 2 = 0.075R; net -2.075R
  assert.equal(r.patch.grossResultR, -2);
  assert.equal(r.patch.costR, 0.075);
  assert.equal(r.patch.resultR, -2.075);
  const ev = r.steps[r.steps.length - 1].event;
  assert.equal(ev.priceSource, 'candle_open_gap');
  assert.match(ev.details.fillAssumption, /gap-through-stop/);
});

test('resolution: same-candle TP+SL ambiguity is conservative (stop first, TP not credited)', () => {
  const sig = { ...sampleSignal(), status: 'active', bestPrice: 100, trailingStop: 98, tp1HitAt: null, tp2HitAt: null, lastResolutionCandleCloseTime: T0 - 1 };
  // Range 97..104 touches both stop 98 and TP1 103.
  const candles = [candle(T0, 100, 104, 97, 101)];
  const r = evaluateResolution(sig, candles, { now: T0 + HOUR });
  assert.equal(r.closed, true);
  assert.equal(r.patch.resolvedPrice, 98);
  assert.equal(r.patch.tp1HitAt, null, 'TP milestone not credited in ambiguous candle');
  assert.equal(r.patch.resultR, -1.075); // -1R gross - 0.075R cost
  const ev = r.steps[r.steps.length - 1].event;
  assert.equal(ev.details.ambiguousSameCandle, true);
  assert.match(ev.details.fillAssumption, /stop first/);
});

test('resolution: intra-candle breach caught from high/low even if close recovers; TP + trail otherwise', () => {
  const sig = { ...sampleSignal(), status: 'active', bestPrice: 100, trailingStop: 98, tp1HitAt: null, tp2HitAt: null, lastResolutionCandleCloseTime: T0 - 1 };
  // Low 97.5 breaches stop intra-candle although close is 102 (sampled close would miss it).
  const breach = evaluateResolution(sig, [candle(T0, 100, 102, 97.5, 102)], { now: T0 + HOUR });
  assert.equal(breach.closed, true);
  assert.equal(breach.patch.resolvedPrice, 98);

  // Clean favourable candle: TP1 hit, best/trail ratchet, still active.
  const run = evaluateResolution(sig, [candle(T0, 100, 104, 99.5, 103.5)], { now: T0 + HOUR });
  assert.equal(run.closed, false);
  assert.ok(run.patch.tp1HitAt);
  assert.equal(run.patch.bestPrice, 104);
  assert.equal(run.patch.trailingStop, 100); // 104 - trailDistance 4, ratcheted up from 98
  assert.ok(run.steps.some(s => s.event.type === 'tp1_hit' && s.event.priceSource === 'candle_range'));
});

test('resolution: sampled price beyond stop exits at worse price; SELL mirror', () => {
  const sig = { ...sampleSignal(), status: 'active', bestPrice: 100, trailingStop: 98, tp1HitAt: null, tp2HitAt: null, lastResolutionCandleCloseTime: T0 - 1 };
  const r = evaluateResolution(sig, [], {
    now: T0 + 60000, sampledPrice: 95, sampledAt: T0 + 60000, sampledPriceSource: 'binance_ticker_sampled',
  });
  assert.equal(r.closed, true);
  assert.equal(r.patch.resolvedPrice, 95);
  assert.equal(r.steps[0].event.priceSource, 'binance_ticker_sampled');

  const sell = {
    ...sampleSignal({ direction: 'SELL', stopLoss: 102, takeProfit1: 97, takeProfit2: 95, trailingStop: 102 }),
    status: 'active', bestPrice: 100, trailingStop: 102, tp1HitAt: null, tp2HitAt: null,
    lastResolutionCandleCloseTime: T0 - 1,
  };
  const gap = evaluateResolution(sell, [candle(T0, 104, 105, 103, 104)], { now: T0 + HOUR });
  assert.equal(gap.closed, true);
  assert.equal(gap.patch.resolvedPrice, 104, 'SELL gap exits at worse open above stop');
  assert.equal(gap.patch.resultR, -2.075);
});

// ---------- app-level: contradictory block, entry freshness, health, rate limit ----------

function trendingCandles(now, drift = 0.35) {
  const out = [];
  let p = 100;
  const lastOpen = Math.floor(now / HOUR) * HOUR - HOUR;
  for (let i = 0; i < 300; i++) {
    const o = p; const c = p + drift + Math.sin(i / 5) * 0.6;
    const openTime = lastOpen - (299 - i) * HOUR;
    out.push({ openTime, closeTime: openTime + HOUR - 1, open: o, high: Math.max(o, c) + 0.12, low: Math.min(o, c) - 0.12, close: c, volume: 1 });
    p = c;
  }
  return out;
}

function testApp({ env = {}, nowFn = () => T0, fetchCandlesImpl = null, store = createStore(':memory:'), price = 100000 } = {}) {
  const registry = loadInstruments({ INSTRUMENTS_ENABLED: 'BTC/USD', ...env });
  return createApp({
    store, instruments: registry, env, nowFn,
    fetchCandlesImpl: fetchCandlesImpl || (async (symbol, interval) => trendingCandles(T0, interval === '4h' ? 1.2 : 0.35)),
    fetchPriceImpl: async () => price, // default far above BUY entry: no sampled close
    sendTelegramImpl: async () => ({ sent: true }),
  });
}

test('app: contradictory opposite signal is blocked and logged, existing stays active', async () => {
  const store = createStore(':memory:');
  // Pre-existing active SELL for BTCUSDT; scan will want BUY (uptrend).
  await store.createSignal(sampleSignal({
    id: 'existing-sell', direction: 'SELL', entry: 230, stopLoss: 250,
    takeProfit1: 200, takeProfit2: 185, trailingStop: 250, trailDistance: 20,
    createdAt: new Date(T0 - HOUR).toISOString(),
    sourceCandleOpenTime: T0 - 2 * HOUR, sourceCandleCloseTime: T0 - HOUR - 1,
  }));
  const app = testApp({ store, price: 200 }); // below existing SELL stop 250: stays active
  const scan = await app.scan();
  const btc = scan.results.find(r => r.symbol === 'BTCUSDT');
  assert.equal(btc.direction, 'BUY');
  assert.equal(btc.signalCreated, false);
  assert.equal(btc.blockedReason, 'contradictory_active_signal');
  const actives = store.data.signals.filter(s => s.status === 'active');
  assert.equal(actives.length, 1);
  assert.equal(actives[0].direction, 'SELL');
  const events = await store.listSignalEvents('existing-sell');
  assert.ok(events.some(e => e.type === 'contradictory_signal_blocked'));
  const runs = await store.listScanRuns();
  assert.ok(runs.some(r => r.decision === 'blocked_contradictory'));
});

test('app: stale entry candle blocks signal creation (downgraded to NO_TRADE)', async () => {
  // Candles end 3h before T0; freshness gate in marketdata uses its own
  // clock — here nowFn is T0 so data is stale AND entry is old. Use a
  // tighter entry-age limit with fresh-enough data instead:
  const store = createStore(':memory:');
  const app = testApp({ store, env: { SIGNAL_MAX_ENTRY_AGE_MINUTES: '0' } });
  const scan = await app.scan();
  const btc = scan.results.find(r => r.symbol === 'BTCUSDT');
  assert.equal(btc.signalCreated, false);
  assert.equal(btc.blockedReason, 'entry_stale');
  assert.equal(btc.direction, 'NO_TRADE');
  assert.equal(btc.originalDirection, 'BUY');
  assert.equal(store.data.signals.length, 0);
  const runs = await store.listScanRuns();
  assert.ok(runs.some(r => r.decision === 'blocked_entry_stale'));
});

test('app: scan records NO_TRADE scan_run and enqueues telegram via outbox', async () => {
  const store = createStore(':memory:');
  const app = testApp({ store });
  const scan = await app.scan();
  assert.equal(scan.results[0].signalCreated, true);
  const runs = await store.listScanRuns();
  assert.ok(runs.some(r => r.decision === 'signal_created' && r.signalId));
  assert.equal(store.data.telegramOutbox.length, 1);
  assert.equal(store.data.telegramOutbox[0].status, 'sent');
  assert.match(store.data.telegramOutbox[0].dedupeKey, /^signal:/);
  const sig = store.data.signals[0];
  assert.ok(sig.sourceCandleCloseTime, 'source candle recorded on creation');
  assert.ok(sig.costAssumptions && sig.costAssumptions.pct > 0, 'cost assumptions recorded');
  const events = await store.listSignalEvents(sig.id);
  assert.equal(events[0].type, 'created');
});

test('app: health/status report storage mode without secrets; auth rate limited', async () => {
  const app = testApp({ env: { AUTH_RATE_LIMIT_MAX: '3', DATABASE_URL: 'postgres://user:secretpass@host/db', ADMIN_EMAILS: 'owner@b.rw' } });
  // Note: store injected is JSON :memory:, so health must say json even
  // though env carries a DATABASE_URL (and must not echo it).
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const health = await (await fetch(base + '/api/health')).json();
    assert.equal(health.ok, true);
    assert.equal(health.storage, undefined); // minimal logged-out health
    const signup = await fetch(base + '/api/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@b.rw', password: 'password123' }) });
    const cookie = signup.headers.get('set-cookie');
    const statusText = await (await fetch(base + '/api/status', { headers: { cookie } })).text();
    assert.ok(!statusText.includes('secretpass'));
    const status = JSON.parse(statusText);
    assert.equal(status.storage.mode, 'json');
    assert.deepEqual(status.telegramOutbox, { pending: 0, sent: 0, failed: 0, suppressed: 0 });

    let lastStatus = 0;
    for (let i = 0; i < 4; i++) {
      const res = await fetch(base + '/api/auth/login', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'a@b.rw', password: 'wrong-password' }),
      });
      lastStatus = res.status;
      if (i === 3) assert.ok(res.headers.get('retry-after'));
    }
    assert.equal(lastStatus, 429);
  } finally {
    app.server.close();
  }
});

test('app: DB instrument override applied at init (enabled flag)', async () => {
  const store = createStore(':memory:');
  await store.setInstrumentOverride('BTC/USD', false);
  const app = testApp({ store });
  await app.init();
  const btc = app.instruments.find(i => i.symbol === 'BTC/USD');
  assert.equal(btc.enabled, false);
});
