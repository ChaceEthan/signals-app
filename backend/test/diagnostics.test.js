let adminCookie='';
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  REJECTION_CODES, deriveRejectionCodes, buildDiagnostics,
  diagnosticsFunnel, telegramHealth,
} = require('../src/diagnostics');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { loadInstruments } = require('../src/instruments');
const { MIGRATION_SQL } = require('../src/schema');

const HOUR = 3600000;
const T0 = Date.UTC(2026, 11, 28, 15, 0, 0); // Monday

test('diagnostics: all spec codes exist in pipeline order', () => {
  assert.deepEqual(new Set(REJECTION_CODES), new Set([
    'ADX_TOO_LOW', 'CONFLUENCE_TOO_WEAK', 'HTF_TREND_CONFLICT', 'NEWS_BLACKOUT',
    'STALE_DATA', 'MISSING_CANDLES', 'MARKET_CLOSED', 'ACTIVE_SIGNAL_EXISTS',
    'RISK_LIMIT_EXCEEDED', 'RESEARCH_ONLY', 'LICENSE_RESTRICTED',
    'TELEGRAM_DELIVERY_FAILED',
  ]));
});

test('diagnostics: weak crypto setup reports confluence + ADX + HTF, first is confluence', () => {
  const codes = deriveRejectionCodes({
    result: {
      direction: 'NO_TRADE', score: 2, assetClass: 'crypto',
      indicators: { adx: 23.8, ema20: 10, ema50: 9, higherTrend: 'down' }, reasons: [],
    },
    decision: 'no_trade',
    instrument: { symbol: 'BTC/USD', assetClass: 'crypto' },
    publishingAllowed: true,
  });
  assert.deepEqual(codes, ['CONFLUENCE_TOO_WEAK', 'ADX_TOO_LOW', 'HTF_TREND_CONFLICT']);
});

test('diagnostics: SELL score -5 passes confluence, ADX gate still reported', () => {
  const codes = deriveRejectionCodes({
    result: {
      direction: 'NO_TRADE', score: -5, assetClass: 'crypto',
      indicators: { adx: 26, ema20: 9, ema50: 10, higherTrend: 'down' }, reasons: [],
    },
    decision: 'no_trade',
    instrument: { symbol: 'SOL/USD', assetClass: 'crypto' },
    publishingAllowed: true,
  });
  assert.deepEqual(codes, ['ADX_TOO_LOW']);
});

test('diagnostics: news, market closed, stale, missing, active, cooldown codes', () => {
  assert.deepEqual(deriveRejectionCodes({
    result: { direction: 'WAIT_FOR_NEWS', score: 0, indicators: {}, reasons: [] },
    decision: 'wait_for_news', instrument: { symbol: 'EUR/USD', assetClass: 'forex' },
    publishingAllowed: false,
  }), ['NEWS_BLACKOUT', 'RESEARCH_ONLY', 'LICENSE_RESTRICTED']);
  assert.deepEqual(deriveRejectionCodes({
    result: null, decision: 'skipped_market_closed',
    instrument: { symbol: 'EUR/USD', assetClass: 'forex' }, publishingAllowed: false,
  }), ['MARKET_CLOSED', 'RESEARCH_ONLY', 'LICENSE_RESTRICTED']);
  assert.ok(deriveRejectionCodes({
    result: { direction: 'NO_TRADE', score: 6, stale: true, indicators: { adx: 40, higherTrend: 'up' }, reasons: [] },
    decision: 'blocked_entry_stale', blockedReason: 'entry_stale',
    instrument: { symbol: 'BTC/USD', assetClass: 'crypto' }, publishingAllowed: true,
  }).includes('STALE_DATA'));
  assert.ok(deriveRejectionCodes({
    result: { direction: 'NO_TRADE', score: 0, indicators: {}, reasons: ['Market data unavailable'] },
    decision: 'provider_error',
    instrument: { symbol: 'BTC/USD', assetClass: 'crypto' }, publishingAllowed: true,
  }).includes('MISSING_CANDLES'));
  assert.ok(deriveRejectionCodes({
    result: { direction: 'BUY', score: 6, indicators: { adx: 40, higherTrend: 'up' }, reasons: [] },
    decision: 'blocked_contradictory', blockedReason: 'contradictory_active_signal',
    instrument: { symbol: 'BTC/USD', assetClass: 'crypto' }, publishingAllowed: true,
  }).includes('ACTIVE_SIGNAL_EXISTS'));
  assert.ok(deriveRejectionCodes({
    result: { direction: 'BUY', score: 6, indicators: { adx: 40, higherTrend: 'up' }, reasons: [] },
    decision: 'blocked_cooldown', blockedReason: 'cooldown',
    instrument: { symbol: 'BTC/USD', assetClass: 'crypto' }, publishingAllowed: true,
  }).includes('RISK_LIMIT_EXCEEDED'));
});

test('diagnostics: created gold signal is licence-restricted, failed crypto delivery reported', () => {
  const gold = buildDiagnostics({
    now: T0, symbol: 'XAU/USD',
    instrument: { symbol: 'XAU/USD', assetClass: 'metal' },
    result: {
      direction: 'SELL', score: -5, assetClass: 'metal',
      indicators: { adx: 46.6, ema20: 1, ema50: 2, higherTrend: 'down' },
      reasons: [], sourceCandleCloseTime: T0 - 1, provider: 'twelvedata',
    },
    decision: 'signal_created', provider: 'twelvedata',
    telegramStatus: 'suppressed', publishingAllowed: false, sessions: ['London'],
  });
  assert.deepEqual(gold.rejectionCodes, ['LICENSE_RESTRICTED']);
  assert.equal(gold.firstRejectionCode, 'LICENSE_RESTRICTED');
  assert.equal(gold.signalEligible, true);
  assert.equal(gold.publishingEligible, false);
  assert.equal(gold.marketBias, 'bearish');
  assert.equal(gold.confluence.pass, true);
  assert.equal(gold.adx.pass, true);

  const failed = deriveRejectionCodes({
    result: { direction: 'BUY', score: 6, indicators: { adx: 40, higherTrend: 'up' }, reasons: [] },
    decision: 'signal_created',
    instrument: { symbol: 'BTC/USD', assetClass: 'crypto' },
    publishingAllowed: true, telegramStatus: 'failed',
  });
  assert.deepEqual(failed, ['TELEGRAM_DELIVERY_FAILED']);
});

test('diagnostics: funnel aggregates windows per instrument, legacy rows not invented', () => {
  const runs = [
    { scannedAt: new Date(T0).toISOString(), symbol: 'BTCUSDT', instrument: 'BTC/USD', decision: 'no_trade', rejectionCodes: ['CONFLUENCE_TOO_WEAK', 'ADX_TOO_LOW'], firstRejectionCode: 'CONFLUENCE_TOO_WEAK' },
    { scannedAt: new Date(T0 - HOUR).toISOString(), symbol: 'BTCUSDT', instrument: 'BTC/USD', decision: 'signal_created', rejectionCodes: [], firstRejectionCode: null },
    { scannedAt: new Date(T0 - 2 * HOUR).toISOString(), symbol: 'EUR/USD', instrument: 'EUR/USD', decision: 'no_trade' }, // legacy, no codes
    { scannedAt: new Date(T0 - 8 * 24 * HOUR).toISOString(), symbol: 'BTCUSDT', instrument: 'BTC/USD', decision: 'no_trade', rejectionCodes: ['ADX_TOO_LOW'], firstRejectionCode: 'ADX_TOO_LOW' },
  ];
  const day = diagnosticsFunnel(runs, { window: '24h', now: T0 });
  assert.equal(day.totals.scans, 3);
  assert.equal(day.totals.signalsCreated, 1);
  assert.equal(day.totals.firstRejection.CONFLUENCE_TOO_WEAK, 1);
  assert.equal(day.totals.allRejections.ADX_TOO_LOW, 1);
  assert.equal(day.perInstrument['BTC/USD'].scans, 2);
  assert.equal(day.perInstrument['EUR/USD'].scans, 1);
  assert.deepEqual(day.perInstrument['EUR/USD'].allRejections, {});
  const month = diagnosticsFunnel(runs, { window: '30d', now: T0 });
  assert.equal(month.totals.scans, 4);
  assert.equal(month.totals.allRejections.ADX_TOO_LOW, 2);
});

test('diagnostics: telegram health shows last sent/failed/published/heartbeat, no secrets', () => {
  const health = telegramHealth({
    configured: true, allowlist: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'], now: T0,
    outbox: [
      { id: '1', kind: 'signal', signalId: 's1', status: 'sent', attempts: 1, createdAt: new Date(T0 - HOUR).toISOString(), sentAt: new Date(T0 - HOUR + 1000).toISOString(), updatedAt: new Date(T0 - HOUR + 1000).toISOString(), lastError: null },
      { id: '2', kind: 'signal', signalId: 's2', status: 'failed', attempts: 5, createdAt: new Date(T0 - 2 * HOUR).toISOString(), sentAt: null, updatedAt: new Date(T0 - 30 * 60000).toISOString(), lastError: 'Telegram sendMessage -> HTTP 400: chat not found' },
      { id: '3', kind: 'resolution', signalId: 's1', status: 'pending', attempts: 0, createdAt: new Date(T0 - 60000).toISOString(), sentAt: null, updatedAt: new Date(T0 - 60000).toISOString(), lastError: null },
      { id: '4', kind: 'signal', signalId: 's3', status: 'suppressed', attempts: 0, createdAt: new Date(T0 - 60000).toISOString(), sentAt: null, updatedAt: new Date(T0 - 60000).toISOString(), lastError: 'telegram_allowlist' },
    ],
    signals: [
      { id: 's1', symbol: 'BTCUSDT', direction: 'BUY', createdAt: new Date(T0 - HOUR).toISOString(), status: 'active' },
      { id: 's2', symbol: 'ETHUSDT', direction: 'SELL', createdAt: new Date(T0 - 2 * HOUR).toISOString(), status: 'active' },
    ],
    heartbeats: [{ at: new Date(T0 - 60000).toISOString(), source: 'scheduler', status: 'completed', details: {} }],
  });
  assert.equal(health.pendingDeliveries, 1);
  assert.equal(health.lastPublishedSignal.symbol, 'BTCUSDT');
  assert.equal(health.lastGeneratedSignal.symbol, 'BTCUSDT');
  assert.match(health.lastFailedMessage.lastError, /chat not found/);
  assert.equal(health.lastSchedulerHeartbeat.ageSeconds, 60);
  assert.ok(!JSON.stringify(health).includes('fake-token'));
});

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

test('diagnostics: scan stores codes + heartbeat; admin endpoint auth + funnel + health', async () => {
  const store = createStore(':memory:');
  const registry = loadInstruments({ INSTRUMENTS_ENABLED: 'BTC/USD' });
  const app = createApp({
    store, instruments: registry,
    env: { ADMIN_TOKEN: 'test-admin-token', ADMIN_EMAILS: 'admin@example.com', TELEGRAM_BOT_TOKEN: 'fake-token', TELEGRAM_CHAT_ID: '@TEST' },
    nowFn: () => T0,
    fetchCandlesImpl: async (symbol, interval) => trendingCandles(T0, interval === '4h' ? 1.2 : 0.35),
    fetchPriceImpl: async () => 100000,
    sendTelegramImpl: async () => ({ sent: true }),
  });
  await app.init();
  const scan = await app.scan({ source: 'scheduler' });
  assert.equal(scan.results[0].signalCreated, true);
  const runs = await store.listScanRuns();
  assert.equal(runs.length, 1);
  assert.ok(Array.isArray(runs[0].rejectionCodes));
  assert.equal(runs[0].diagnostics.strategyVersion, 'v2');
  assert.equal(runs[0].diagnostics.telegramStatus, 'sent');
  const heartbeats = await store.listSchedulerHeartbeats();
  assert.deepEqual(heartbeats.map(h => h.status), ['completed', 'started']);
  assert.equal(heartbeats[0].source, 'scheduler');

  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const _su=await fetch(base+'/api/auth/signup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'admin@example.com',password:'password123'})}); adminCookie=_su.headers.get('set-cookie');
    assert.equal((await fetch(base + '/api/admin/diagnostics')).status, 403);
    const res = await fetch(base + '/api/admin/diagnostics?window=7d', {
      headers: { 'x-admin-token': 'test-admin-token', cookie: adminCookie },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.funnel.window, '7d');
    assert.equal(body.funnel.totals.signalsCreated, 1);
    assert.equal(body.telegramHealth.lastPublishedSignal.symbol, 'BTCUSDT');
    assert.equal(body.telegramHealth.configured, true);
    assert.ok(!JSON.stringify(body).includes('fake-token'));
    const bad = await fetch(base + '/api/admin/diagnostics?window=1y', {
      headers: { 'x-admin-token': 'test-admin-token', cookie: adminCookie },
    });
    assert.equal(bad.status, 400);
    const healthRes = await fetch(base + '/api/admin/telegram-health', {
      headers: { 'x-admin-token': 'test-admin-token', cookie: adminCookie },
    });
    assert.equal(healthRes.status, 200);
  } finally {
    app.server.close();
  }
});

test('diagnostics: schema migration is additive for scan_runs + heartbeats', () => {
  assert.match(MIGRATION_SQL, /ALTER TABLE scan_runs ADD COLUMN IF NOT EXISTS rejection_codes/);
  assert.match(MIGRATION_SQL, /ALTER TABLE scan_runs ADD COLUMN IF NOT EXISTS first_rejection_code/);
  assert.match(MIGRATION_SQL, /ALTER TABLE scan_runs ADD COLUMN IF NOT EXISTS diagnostics/);
  assert.match(MIGRATION_SQL, /CREATE TABLE IF NOT EXISTS scheduler_heartbeats/);
});
