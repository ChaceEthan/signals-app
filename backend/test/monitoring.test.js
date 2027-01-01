let adminCookie='';
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  monitorIntervalMinutes, windowStartFor, missedWindowCount, createJobLock,
  heartbeatGaps, frequencyDiagnostics, staleInstruments, hasEvaluatedCandle,
  LOWER_TF_LIMITATION,
} = require('../src/monitoring');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { loadInstruments } = require('../src/instruments');
const { evaluateResolution } = require('../src/resolution');
const { createMarketData } = require('../src/marketdata');

const HOUR = 3600000;
const MIN = 60000;
const T0 = Date.UTC(2026, 11, 21, 15, 0, 0); // Monday 15:00 UTC

function sampleSignal(overrides = {}) {
  return {
    id: 'sig-1', symbol: 'BTCUSDT', instrument: 'BTC/USD', assetClass: 'crypto',
    direction: 'BUY', score: 6, reasons: ['test reason'],
    entry: 100, stopLoss: 98, takeProfit1: 103, takeProfit2: 105,
    trailingStop: 98, trailDistance: 4, maxHoldHours: 144,
    riskReward1: 1.5, riskReward2: 2.5, indicators: { adx: 40 },
    timeframe: '1h', createdAt: new Date(T0 - HOUR).toISOString(),
    validated: false, validationLabel: 'paper/unvalidated',
    sourceCandleOpenTime: T0 - 2 * HOUR, sourceCandleCloseTime: T0 - HOUR - 1,
    costAssumptions: { pips: null, pct: 0.15, basis: 'assumed 0.15% round-trip' },
    estimatedRoundTripCost: { pips: null, pct: 0.15, basis: 'assumed 0.15% round-trip' },
    provider: 'binance',
    ...overrides,
  };
}
function candle5m(openTime, open, high, low, close) {
  return { openTime, closeTime: openTime + 5 * MIN - 1, open, high, low, close, volume: 1 };
}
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

// ---------- pure helpers ----------

test('monitoring: interval default 5, 0 disables, invalid falls back, windows/missed', () => {
  assert.equal(monitorIntervalMinutes({}), 5);
  assert.equal(monitorIntervalMinutes({ MONITOR_INTERVAL_MINUTES: '0' }), 0);
  assert.equal(monitorIntervalMinutes({ MONITOR_INTERVAL_MINUTES: '10' }), 10);
  assert.equal(monitorIntervalMinutes({ MONITOR_INTERVAL_MINUTES: 'junk' }), 5);
  assert.equal(windowStartFor(T0 + 7 * MIN, 5 * MIN), T0 + 5 * MIN);
  assert.equal(missedWindowCount(T0, T0 + 5 * MIN, 5 * MIN), 0);
  assert.equal(missedWindowCount(T0, T0 + 20 * MIN, 5 * MIN), 3);
  assert.equal(missedWindowCount(null, T0, 5 * MIN), 0);
});

test('monitoring: job lock tryAcquire blocks second owner, acquireWait queues', async () => {
  const lock = createJobLock();
  const release = lock.tryAcquire('monitor', T0);
  assert.ok(release);
  assert.equal(lock.tryAcquire('scan', T0), null);
  assert.equal(lock.status().owner, 'monitor');
  let waited = false;
  const waiting = lock.acquireWait('scan', () => T0).then(r => { waited = true; return r; });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(waited, false);
  release();
  const release2 = await waiting;
  assert.equal(waited, true);
  assert.equal(lock.owner, 'scan');
  release2();
  assert.equal(lock.locked, false);
});

test('monitoring: heartbeat gaps count missed windows + current gap', () => {
  const hb = (offsetMin, status = 'completed') => ({
    source: 'monitor', status,
    at: new Date(T0 + offsetMin * MIN).toISOString(),
    details: { windowStart: new Date(T0 + offsetMin * MIN).toISOString() },
  });
  const out = heartbeatGaps([hb(0), hb(5), hb(25)], { now: T0 + 45 * MIN, intervalMinutes: 5 });
  assert.equal(out.gapCount, 1);
  assert.equal(out.gaps[0].missedWindows, 3); // 10,15,20 missed
  assert.equal(out.currentGap.missedWindowsSoFar, 3); // 30,35,40 missed, now in 45 window
  assert.equal(out.missedWindowsTotal, 6);
});

test('monitoring: frequency diagnostics expected/completed/missed + rejection rates + telegram', () => {
  const run = (offsetMin, decision, codes = []) => ({
    scannedAt: new Date(T0 + offsetMin * MIN).toISOString(),
    symbol: 'BTCUSDT', instrument: 'BTC/USD', decision, rejectionCodes: codes,
  });
  const runs = [
    run(0, 'no_trade', ['CONFLUENCE_TOO_WEAK', 'ADX_TOO_LOW']),
    run(0, 'wait_for_news', ['NEWS_BLACKOUT', 'LICENSE_RESTRICTED']),
    run(15, 'no_trade', ['HTF_TREND_CONFLICT', 'ADX_TOO_LOW']),
    run(45, 'signal_created', []),
    run(45, 'blocked_duplicate_candle', []),
  ];
  const heartbeats = [0, 5, 15].map(m => ({
    source: 'monitor', status: 'completed',
    at: new Date(T0 + m * MIN).toISOString(),
    details: { windowStart: new Date(T0 + m * MIN).toISOString() },
  }));
  const outbox = [
    { kind: 'signal', status: 'sent', createdAt: new Date(T0 + 46 * MIN).toISOString() },
    { kind: 'tp1', status: 'sent', createdAt: new Date(T0 + 50 * MIN).toISOString() },
    { kind: 'signal', status: 'suppressed', createdAt: new Date(T0 + 46 * MIN).toISOString() },
    { kind: 'signal', status: 'failed', createdAt: new Date(T0 + 46 * MIN).toISOString() },
  ];
  const freq = frequencyDiagnostics({
    scanRuns: runs, heartbeats, outbox,
    now: T0 + HOUR, window: '24h', windowMs: 24 * HOUR,
    scanInterval: 15, monitorInterval: 5,
  });
  assert.equal(freq.coverage.scanRunsInWindow, 5);
  assert.equal(freq.scanWindows.completedWindows, 3); // buckets 0,15,45
  assert.equal(freq.scanWindows.expectedSinceFirstObserved, 5); // 0..60 step15
  assert.equal(freq.scanWindows.missedSinceFirstObserved, 2);
  assert.equal(freq.monitorWindows.completedWindows, 3);
  assert.equal(freq.approved.signalsCreated, 1);
  assert.equal(freq.rejectionRates.adx.count, 2);
  assert.equal(freq.rejectionRates.adx.rate, 0.4);
  assert.equal(freq.rejectionRates.confluence.count, 1);
  assert.equal(freq.rejectionRates.htf.count, 1);
  assert.equal(freq.rejectionRates.news.count, 1);
  assert.equal(freq.rejectionRates.license.count, 1);
  assert.equal(freq.rejectionRates.duplicateCandle.count, 1);
  assert.equal(freq.telegramDeliveries.sent, 2);
  assert.equal(freq.telegramDeliveries.sentByKind.tp1, 1);
  assert.equal(freq.telegramDeliveries.suppressed, 1);
});

test('monitoring: stale instruments from latest rows only', () => {
  const out = staleInstruments([
    { symbol: 'BTCUSDT', instrument: 'BTC/USD', assetClass: 'crypto',
      latest: { direction: 'NO_TRADE', createdAt: new Date(T0 - 10 * MIN).toISOString(), sourceCandleCloseTime: T0 - HOUR } },
    { symbol: 'XAU/USD', instrument: 'XAU/USD', assetClass: 'metal',
      latest: { direction: 'DATA_UNAVAILABLE', error: 'rate_limited', createdAt: new Date(T0 - 10 * MIN).toISOString() } },
    { symbol: 'EUR/USD', instrument: 'EUR/USD', assetClass: 'forex', latest: null },
    { symbol: 'GBP/USD', instrument: 'GBP/USD', assetClass: 'forex',
      latest: { direction: 'WAIT_FOR_NEWS', createdAt: new Date(T0 - 3 * HOUR).toISOString() } },
  ], { now: T0 });
  assert.equal(out.freshCount, 1);
  assert.equal(out.staleCount, 3);
  assert.ok(out.stale.find(x => x.symbol === 'XAU/USD').reasons.join(' ').includes('rate_limited'));
});

test('monitoring: candle dedupe — evaluated candle and created signal block, provider error does not', () => {
  const close = T0 - 1;
  assert.equal(hasEvaluatedCandle({
    scanRuns: [{ symbol: 'BTCUSDT', instrument: 'BTC/USD', decision: 'no_trade', sourceCandleCloseTime: close }],
    symbol: 'BTCUSDT', instrument: 'BTC/USD', sourceCandleCloseTime: close,
  }).duplicate, true);
  assert.equal(hasEvaluatedCandle({
    signals: [{ id: 's1', symbol: 'BTCUSDT', sourceCandleCloseTime: close }],
    symbol: 'BTCUSDT', instrument: 'BTC/USD', sourceCandleCloseTime: close,
  }).reason, 'signal_already_created_for_candle');
  assert.equal(hasEvaluatedCandle({
    scanRuns: [{ symbol: 'BTCUSDT', decision: 'provider_error', sourceCandleCloseTime: null }],
    symbol: 'BTCUSDT', instrument: 'BTC/USD', sourceCandleCloseTime: close,
  }).duplicate, false);
  assert.equal(hasEvaluatedCandle({
    scanRuns: [{ symbol: 'ETHUSDT', decision: 'signal_created', sourceCandleCloseTime: close }],
    symbol: 'BTCUSDT', instrument: 'BTC/USD', sourceCandleCloseTime: close,
  }).duplicate, false);
});

test('monitoring: marketdata 5m is crypto-only, forex/gold throws quota error, cache stats', async () => {
  const registry = loadInstruments({ INSTRUMENTS_ENABLED: 'BTC/USD,XAU/USD' });
  const market = createMarketData({
    env: {}, nowFn: () => T0,
    legacyFetchCandles: async (symbol, interval) => {
      assert.equal(interval, '5m');
      return [candle5m(T0 - 5 * MIN, 100, 101, 99, 100.5)];
    },
  });
  const btc = registry.find(i => i.symbol === 'BTC/USD');
  const gold = registry.find(i => i.symbol === 'XAU/USD');
  const out = await market.getLowerTimeframeCandles(btc, { now: T0 });
  assert.equal(out.interval, '5m');
  assert.equal(out.candles.length, 1);
  await assert.rejects(
    () => market.getLowerTimeframeCandles(gold, { now: T0 }),
    e => e.code === 'lower_tf_not_polled' && /quota/.test(e.message));
  const status = market.providerStatus();
  assert.equal(status.lowerTimeframe.cryptoOnly, true);
  assert.ok(status.cache && typeof status.cache.hits === 'number');
  assert.ok(status.twelvedata.budget.dailyCap > 0);
});

test('monitoring: resolution skips H1 candle already partially evaluated at 5m', () => {
  // Signal last processed a 5m candle closing inside the 15:00 H1 candle;
  // the full H1 range (low 90) must not be re-applied stop-first.
  const sig = sampleSignal({
    createdAt: new Date(T0 - HOUR).toISOString(),
    lastResolutionCandleCloseTime: T0 + 10 * MIN - 1,
  });
  const h1 = { openTime: T0, closeTime: T0 + HOUR - 1, open: 100, high: 110, low: 90, close: 109, volume: 1 };
  const evaluation = evaluateResolution(sig, [h1], { now: T0 + HOUR });
  assert.equal(evaluation.closed, false);
  assert.equal(evaluation.steps.length, 0);
});

// ---------- monitor service integration ----------

function monitorApp({ store, nowRef, fetchCandlesImpl, price = 100, env = {}, sent = [] }) {
  const registry = loadInstruments({ INSTRUMENTS_ENABLED: 'BTC/USD', ...env });
  return createApp({
    store, instruments: registry,
    env: { ADMIN_TOKEN: 'test-admin-token', ADMIN_EMAILS: 'admin@example.com', TELEGRAM_BOT_TOKEN: 'fake-token', TELEGRAM_CHAT_ID: '@TEST', ...env },
    nowFn: () => nowRef.now,
    fetchCandlesImpl,
    fetchPriceImpl: async () => price,
    sendTelegramImpl: async text => { sent.push(text); return { sent: true }; },
  });
}

test('monitor: crypto 5m stop closes signal, telegram resolution sent, heartbeat + duplicate window skip', async () => {
  const store = createStore(':memory:');
  await store.createSignal(sampleSignal());
  const sent = [];
  const nowRef = { now: T0 + 12 * MIN };
  const app = monitorApp({
    store, nowRef, sent, price: 97,
    fetchCandlesImpl: async (symbol, interval) => {
      assert.equal(interval, '5m');
      return [
        candle5m(T0, 100, 100.5, 99.5, 100.2),
        candle5m(T0 + 5 * MIN, 100.2, 100.4, 97.5, 98.5), // touches stop 98 and no TP
      ];
    },
  });
  await app.init();
  const out = await app.monitorOnce();
  assert.equal(out.status, 'completed');
  assert.equal(out.missedWindows, 0);
  assert.equal(out.activeChecked, 1);
  assert.equal(out.resolved.length, 1);
  assert.equal(store.data.signals[0].status, 'closed');
  const resolutionEntry = store.data.telegramOutbox.find(o => o.kind === 'resolution');
  assert.ok(resolutionEntry && resolutionEntry.status === 'sent');
  assert.ok(sent.some(t => /STOP LOSS HIT|TRAILING STOP/.test(t)));
  const heartbeats = await store.listSchedulerHeartbeats();
  assert.equal(heartbeats[0].source, 'monitor');
  assert.equal(heartbeats[0].status, 'completed');
  assert.equal(heartbeats[0].details.windowStart, new Date(T0 + 10 * MIN).toISOString());
  assert.match(heartbeats[0].details.lowerTimeframeLimitation, /crypto-only/);
  // Same 5-minute window again: idempotent skip, no duplicate telegram.
  const again = await app.monitorOnce();
  assert.equal(again.skipped, true);
  assert.equal(again.reason, 'duplicate_window');
  assert.equal(store.data.telegramOutbox.filter(o => o.kind === 'resolution').length, 1);
  app.server.close();
});

test('monitor: TP1 milestone enqueues telegram update once (crypto), signal stays active', async () => {
  const store = createStore(':memory:');
  await store.createSignal(sampleSignal());
  const sent = [];
  const nowRef = { now: T0 + 7 * MIN };
  const app = monitorApp({
    store, nowRef, sent, price: 103.2,
    fetchCandlesImpl: async () => [candle5m(T0, 100, 103.4, 99.8, 103.2)],
  });
  await app.init();
  const out = await app.monitorOnce();
  assert.equal(out.milestones.length, 1);
  assert.equal(store.data.signals[0].status, 'active');
  assert.ok(store.data.signals[0].tp1HitAt);
  const tp1 = store.data.telegramOutbox.filter(o => o.kind === 'tp1');
  assert.equal(tp1.length, 1);
  assert.equal(tp1[0].status, 'sent');
  assert.ok(sent.some(t => /TP1 DONE/.test(t)));
  app.server.close();
});

test('monitor: concurrent run is skipped by job lock; missed windows counted after sleep', async () => {
  const store = createStore(':memory:');
  await store.createSignal(sampleSignal());
  const nowRef = { now: T0 + 2 * MIN };
  let releaseFetch;
  const gate = new Promise(r => { releaseFetch = r; });
  const app = monitorApp({
    store, nowRef, price: 100,
    fetchCandlesImpl: async () => { await gate; return [candle5m(T0, 100, 100.5, 99.5, 100.1)]; },
  });
  await app.init();
  const first = app.monitorOnce();
  await new Promise(r => setTimeout(r, 20));
  const second = await app.monitorOnce();
  assert.equal(second.skipped, true);
  assert.equal(second.reason, 'job_locked');
  releaseFetch();
  assert.equal((await first).status, 'completed');
  // Host sleeps 25 minutes: next run reports the missed windows, one catch-up.
  nowRef.now = T0 + 27 * MIN;
  const afterSleep = await app.monitorOnce();
  assert.equal(afterSleep.status, 'completed');
  assert.equal(afterSleep.missedWindows, 4); // windows 05,10,15,20 missed; now in 25
  const heartbeats = await store.listSchedulerHeartbeats();
  assert.equal(heartbeats[0].details.missedWindows, 4);
  app.server.close();
});

test('monitor: gold active gets intraday quote check (15m cache), no key = stale not invented exit', async () => {
  const store = createStore(':memory:');
  await store.createSignal(sampleSignal({
    id: 'gold-1', symbol: 'XAU/USD', instrument: 'XAU/USD', assetClass: 'metal',
    direction: 'SELL', entry: 2400, stopLoss: 2420, takeProfit1: 2370, takeProfit2: 2350,
    trailingStop: 2420, trailDistance: 20, maxHoldHours: 1,
    createdAt: new Date(T0 - 2 * HOUR).toISOString(), provider: 'twelvedata',
  }));
  const registry = loadInstruments({ INSTRUMENTS_ENABLED: 'XAU/USD' });
  let fetchCalls = 0;
  const app = createApp({
    store, instruments: registry,
    env: { ADMIN_TOKEN: 'test-admin-token', ADMIN_EMAILS: 'admin@example.com' },
    nowFn: () => T0 + 2 * MIN,
    fetchCandlesImpl: async () => { fetchCalls += 1; return []; },
    fetchPriceImpl: async () => { fetchCalls += 1; return 2400; },
    sendTelegramImpl: async () => ({ sent: true }),
  });
  await app.init();
  const out = await app.monitorOnce();
  assert.equal(out.status, 'completed');
  assert.equal(fetchCalls, 0, 'legacy fetch not used; quote needs Twelve Data key');
  assert.deepEqual(out.lowerTfSkipped, []);
  assert.equal(out.active[0].resolution, 'quote_unavailable_stale');
  assert.equal(out.expiryDue.length, 1);
  assert.equal(store.data.signals[0].status, 'active', 'no invented exit price');
  assert.match(out.lowerTimeframeLimitation, /Twelve Data/);
  app.server.close();
});

test('monitor: provider failure is recorded in summary + heartbeat, run still completes', async () => {
  const store = createStore(':memory:');
  await store.createSignal(sampleSignal());
  const nowRef = { now: T0 + 2 * MIN };
  const app = monitorApp({
    store, nowRef, price: 100,
    fetchCandlesImpl: async () => { throw Object.assign(new Error('Binance down'), { code: 'provider_error' }); },
  });
  await app.init();
  const out = await app.monitorOnce();
  assert.equal(out.status, 'completed');
  assert.equal(out.providerFailures.length, 1);
  assert.equal(out.providerFailures[0].task, 'fetch_5m_candles');
  const heartbeats = await store.listSchedulerHeartbeats();
  assert.equal(heartbeats[0].details.providerFailures.length, 1);
  app.server.close();
});

test('scan: repeated scan of same H1 candle cannot duplicate a signal (cooldown 0)', async () => {
  const store = createStore(':memory:');
  const nowRef = { now: T0 };
  const app = monitorApp({
    store, nowRef, price: 100000,
    env: { SIGNAL_COOLDOWN_HOURS: '0' },
    fetchCandlesImpl: async (symbol, interval) => trendingCandles(T0, interval === '4h' ? 1.2 : 0.35),
  });
  await app.init();
  const first = await app.scan({ source: 'scheduler' });
  assert.equal(first.results[0].signalCreated, true);
  assert.equal(store.data.signals.length, 1);
  // Close the first signal so active/cooldown guards cannot be the reason.
  const sig = store.data.signals[0];
  await store.appendSignalEvent(sig.id,
    { type: 'closed_trailing_stop', at: new Date(T0).toISOString(), price: sig.entry, priceSource: 'test', details: {} },
    { status: 'closed', outcome: 'trailing_stop', resultR: 0, resolvedPrice: sig.entry, resolvedAt: new Date(T0).toISOString() });
  const second = await app.scan({ source: 'scheduler' });
  assert.equal(second.results[0].signalCreated, false);
  assert.equal(second.results[0].blockedReason, 'duplicate_candle');
  assert.equal(store.data.signals.length, 1, 'no duplicate signal from the same candle');
  const runs = await store.listScanRuns();
  const dupRun = runs.find(r => r.decision === 'blocked_duplicate_candle');
  assert.ok(dupRun);
  assert.equal(dupRun.candleDedupe.duplicate, true);
  assert.ok(dupRun.candleDedupe.sourceCandleCloseTime);
  app.server.close();
});

test('admin monitoring endpoint: auth, scheduler/quota/cache/stale/frequency/limitations', async () => {
  const store = createStore(':memory:');
  await store.createSignal(sampleSignal());
  const nowRef = { now: T0 + 2 * MIN };
  const app = monitorApp({
    store, nowRef, price: 100,
    fetchCandlesImpl: async () => [candle5m(T0, 100, 100.5, 99.5, 100.1)],
  });
  await app.init();
  await app.monitorOnce();
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const _su=await fetch(base+'/api/auth/signup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'admin@example.com',password:'password123'})}); adminCookie=_su.headers.get('set-cookie');
    assert.equal((await fetch(base + '/api/admin/monitoring')).status, 403);
    const res = await fetch(base + '/api/admin/monitoring?window=24h', {
      headers: { 'x-admin-token': 'test-admin-token', cookie: adminCookie },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.scheduler.monitorIntervalMinutes, 5);
    assert.equal(body.scheduler.monitorEnabled, true);
    assert.ok(body.scheduler.nextMonitorWindowStart);
    assert.ok(body.providers.twelvedata.budget);
    assert.ok(body.providers.cache);
    assert.ok(Array.isArray(body.staleInstruments));
    assert.ok(body.frequency.rejectionRates.adx);
    assert.ok(body.frequency.scanWindows);
    assert.ok(body.heartbeatGaps);
    assert.equal(body.activeSignals[0].lowerTfPolling, '5m_binance');
    assert.match(body.lowerTimeframeLimitation, /crypto-only/);
    assert.match(body.renderFreeLimitation, /not 24\/7/);
    assert.equal(body.telegram.marketDigest.status, 'enabled');
    assert.equal(body.telegram.marketDigest.intervalHours, 4);
    assert.ok(!JSON.stringify(body).includes('fake-token'));
    const bad = await fetch(base + '/api/admin/monitoring?window=1y', {
      headers: { 'x-admin-token': 'test-admin-token', cookie: adminCookie },
    });
    assert.equal(bad.status, 400);
    // Manual monitor run in the same window is an idempotent skip.
    const manual = await fetch(base + '/api/admin/monitor', {
      method: 'POST', headers: { 'x-admin-token': 'test-admin-token', 'content-type': 'application/json', cookie: adminCookie },
      body: '{}',
    });
    assert.equal(manual.status, 200);
    assert.equal((await manual.json()).reason, 'duplicate_window');
  } finally {
    app.server.close();
  }
});

test('monitoring limitation text is explicit about quota and sleep', () => {
  assert.match(LOWER_TF_LIMITATION, /96 credits\/day per active instrument/);
});
