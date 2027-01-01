'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  overlayLatestWithActiveSignal, detailedActiveSignal, findActiveSignal,
  publishingEligibility, watchlistClassification,
} = require('../src/active-signal-state');
const { scannerRows } = require('../src/tools');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');

const goldSell = {
  id: 'gold-sell-1', symbol: 'XAU/USD', instrument: 'XAU/USD',
  assetClass: 'metal', direction: 'SELL', status: 'active', score: -6,
  entry: 2400, stopLoss: 2420, trailingStop: 2410,
  takeProfit1: 2370, takeProfit2: 2350, bestPrice: 2385,
  createdAt: '2026-12-29T10:00:00.000Z', validated: false,
  sourceCandleCloseTime: Date.parse('2026-12-29T10:00:00.000Z'),
  lastResolutionCandleCloseTime: Date.parse('2026-12-29T12:00:00.000Z'),
};
const goldNoTradeScan = {
  symbol: 'XAU/USD', instrument: 'XAU/USD', assetClass: 'metal',
  direction: 'NO_TRADE', score: -2, entry: 2380,
  stopLoss: null, takeProfit1: null, takeProfit2: null,
  indicators: { adx: 22, rsi: 44, higherTrend: 'down' },
  reasons: ['Confluence score -2/7 is below the ±5 threshold — NO TRADE.'],
  signalCreated: false, createdAt: '2026-12-29T13:00:00.000Z',
  sourceCandleCloseTime: Date.parse('2026-12-29T13:00:00.000Z'),
  validated: false,
  diagnostics: { rejectionCodes: ['CONFLUENCE_TOO_WEAK', 'ADX_TOO_LOW', 'LICENSE_RESTRICTED'] },
};

test('active-signal: Gold ACTIVE SELL remains visible when latest scan is NO_TRADE', () => {
  const view = overlayLatestWithActiveSignal(goldNoTradeScan, [goldSell], {
    publishingAllowed: false,
    signalEvents: [{
      signalId: 'gold-sell-1', type: 'resolution_checked',
      at: '2026-12-29T12:30:00.000Z',
    }],
  });
  // Headline is the active signal; scan decision stays separate.
  assert.equal(view.displayStatus, 'ACTIVE_SELL');
  assert.equal(view.displayLabel, 'ACTIVE SELL');
  assert.equal(view.hasActiveSignal, true);
  assert.equal(view.activeDirection, 'SELL');
  assert.equal(view.scanStatus, 'NO_TRADE');
  assert.equal(view.status, 'NO_TRADE'); // legacy scan status
  assert.equal(view.scanDecision.status, 'NO_TRADE');
  assert.equal(view.scanDecision.approvedSignal, false);
  assert.equal(view.approvedSignal, false);
  // NO_TRADE scan invents no levels at top level...
  assert.equal(view.entry, null);
  assert.equal(view.takeProfit1, null);
  assert.equal(view.stopLoss, null);
  assert.equal(view.referencePrice, 2380);
  // ...while the active signal keeps its real detailed levels.
  const a = view.activeSignal;
  assert.equal(a.id, 'gold-sell-1');
  assert.equal(a.direction, 'SELL');
  assert.equal(a.entry, 2400);
  assert.equal(a.initialStopLoss, 2420);
  assert.equal(a.trailingStop, 2410);
  assert.equal(a.currentTrailingStop, 2410);
  assert.equal(a.takeProfit1, 2370);
  assert.equal(a.takeProfit2, 2350);
  assert.equal(a.referencePrice, 2380);
  assert.equal(a.unrealizedR, 1); // (2400-2380) / |2400-2420|, gross
  assert.match(a.unrealizedRNote, /Gross/);
  assert.equal(a.createdAt, '2026-12-29T10:00:00.000Z');
  assert.equal(a.lastMonitoredAt, '2026-12-29T12:30:00.000Z');
  assert.equal(a.lastMonitoredSource, 'signal_event_ledger');
  assert.equal(a.strategy, 'v2');
  assert.match(a.strategyLabel, /frozen/);
  assert.equal(a.paper, true);
  // Publishing restricted is distinct from having no signal.
  assert.equal(view.publishingRestricted, true);
  assert.equal(view.telegramAllowed, false);
  assert.equal(view.publishingEligibility.status, 'PUBLISHING_RESTRICTED');
  assert.deepEqual(view.publishingEligibility.codes, ['LICENSE_RESTRICTED']);
  assert.match(view.publishingEligibility.reason, /does not cancel or hide/);
  assert.equal(a.publishingRestricted, true);
  // Watchlist classification + passed/failed checks.
  assert.equal(view.watchlistClassification, 'ACTIVE_SIGNAL');
  assert.ok(view.failedChecks.includes('CONFLUENCE'));
  assert.ok(view.failedChecks.includes('ADX'));
  assert.ok(view.failedChecks.includes('NO_ACTIVE_OR_COOLDOWN_BLOCK'));
  assert.ok(view.passedChecks.includes('NEWS'));
  assert.ok(view.passedChecks.includes('FRESH_DATA'));
  assert.ok(view.checks.every(c => ['passed', 'failed', 'unknown'].includes(c.status)));
});

test('active-signal: no active signal -> watchlist classification, near setup is display only', () => {
  const near = overlayLatestWithActiveSignal(
    { ...goldNoTradeScan, score: -4, indicators: { adx: 35, higherTrend: 'down' } },
    [], { publishingAllowed: false });
  assert.equal(near.hasActiveSignal, false);
  assert.equal(near.activeSignal, null);
  assert.equal(near.displayStatus, 'NO_TRADE');
  assert.equal(near.watchlistClassification, 'WATCHLIST_NEAR_SETUP');
  assert.match(near.watchlistLabel, /not a signal/);
  assert.match(near.watchlistLabel, /5\/7/);
  const quiet = overlayLatestWithActiveSignal(goldNoTradeScan, [],
    { publishingAllowed: false });
  assert.equal(quiet.watchlistClassification, 'WATCHLIST_NO_TRADE');
  assert.equal(watchlistClassification({ scanStatus: 'WAIT_FOR_NEWS' }).classification,
    'WAIT_FOR_NEWS');
});

test('active-signal: crypto ACTIVE BUY is Telegram eligible, gold/majors restricted', () => {
  const btcBuy = {
    id: 'btc-1', symbol: 'BTCUSDT', instrument: 'BTC/USD',
    assetClass: 'crypto', direction: 'BUY', status: 'active',
    entry: 100, stopLoss: 98, trailingStop: 99,
    takeProfit1: 103, takeProfit2: 105,
    createdAt: '2026-12-29T10:00:00.000Z', validated: true,
  };
  const view = overlayLatestWithActiveSignal({
    symbol: 'BTCUSDT', instrument: 'BTC/USD', assetClass: 'crypto',
    direction: 'NO_TRADE', score: 1, entry: 101,
    indicators: { adx: 20, higherTrend: 'up' }, reasons: [],
    signalCreated: false, createdAt: '2026-12-29T11:00:00.000Z',
  }, [btcBuy], { publishingAllowed: true });
  assert.equal(view.displayStatus, 'ACTIVE_BUY');
  assert.equal(view.activeSignal.unrealizedR, 0.5);
  assert.equal(view.publishingRestricted, false);
  assert.equal(view.publishingEligibility.status, 'TELEGRAM_ELIGIBLE');
  assert.deepEqual(
    publishingEligibility({ allowed: false, assetClass: 'forex' }).codes,
    ['RESEARCH_ONLY', 'LICENSE_RESTRICTED']);
  assert.equal(publishingEligibility({ allowed: null }).status, 'UNKNOWN');
});

test('active-signal: closed/other-instrument signals never overlay; symbol aliases match', () => {
  assert.equal(findActiveSignal(goldNoTradeScan,
    [{ ...goldSell, status: 'closed' }]), null);
  assert.equal(findActiveSignal(goldNoTradeScan,
    [{ ...goldSell, symbol: 'EUR/USD', instrument: 'EUR/USD' }]), null);
  const btc = {
    id: 'btc-2', symbol: 'BTCUSDT', instrument: 'BTC/USD',
    direction: 'BUY', status: 'active',
  };
  assert.equal(findActiveSignal({ symbol: 'BTC/USD' }, [btc]).id, 'btc-2');
  assert.equal(detailedActiveSignal({ ...goldSell, status: 'closed' }), null);
});

test('active-signal: DATA_UNAVAILABLE scan still shows active, unrealized R null not invented', () => {
  const view = overlayLatestWithActiveSignal({
    ...goldNoTradeScan, direction: 'NO_TRADE', status: 'DATA_UNAVAILABLE',
    score: 0, entry: null, error: 'provider_error', indicators: {},
  }, [goldSell], { publishingAllowed: false });
  assert.equal(view.displayStatus, 'ACTIVE_SELL');
  assert.equal(view.scanStatus, 'DATA_UNAVAILABLE');
  assert.equal(view.activeSignal.referencePrice, null);
  assert.equal(view.activeSignal.unrealizedR, null);
  assert.match(view.activeSignal.unrealizedRNote, /Not invented/);
  assert.equal(view.activeSignal.lastMonitoredAt, '2026-12-29T12:00:00.000Z');
  assert.ok(view.failedChecks.includes('FRESH_DATA'));
});

test('active-signal: scanner/watchlist row keeps ACTIVE SELL over NO_TRADE', () => {
  const registry = [{
    symbol: 'XAU/USD', assetClass: 'metal', enabled: true, validated: false,
    providers: { twelvedata: 'XAU/USD' },
  }];
  const rows = scannerRows({
    registry, latest: { 'XAU/USD': goldNoTradeScan },
    activeSignals: [goldSell], publishingAllowedFor: () => false,
    now: Date.parse('2026-12-29T13:05:00.000Z'),
  });
  assert.equal(rows[0].displayStatus, 'ACTIVE_SELL');
  assert.equal(rows[0].scanStatus, 'NO_TRADE');
  assert.equal(rows[0].status, 'NO_TRADE');
  assert.equal(rows[0].watchlistClassification, 'ACTIVE_SIGNAL');
  assert.equal(rows[0].activeSignal.entry, 2400);
  assert.equal(rows[0].publishingRestricted, true);
  assert.ok(rows[0].failedChecks.includes('CONFLUENCE'));
  assert.ok(rows[0].passedChecks.includes('MARKET_OPEN'));
});

test('active-signal: /api/signals overlays latest + detailed active (Gold SELL + NO_TRADE)', async () => {
  const store = createStore(':memory:');
  const app = createApp({
    store, env: { ...process.env, TELEGRAM_INSTRUMENTS: 'BTCUSDT,ETHUSDT,SOLUSDT' },
    sendTelegramImpl: async () => ({ sent: false, reason: 'not_configured' }),
    nowFn: () => Date.UTC(2026, 11, 30, 12), // ordinary Wednesday, market open
  });
  await store.createSignal({ ...goldSell, trailingStop: 2410 });
  // createSignal resets trailingStop from input; restore the trailed value
  // through the cache the way resolution would.
  store.data.signals[0].trailingStop = 2410;
  await store.setLatest('XAU/USD', goldNoTradeScan);
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const signup = await fetch(base + '/api/auth/signup', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'gold@b.rw', password: 'password123' }),
    });
    assert.equal(signup.status, 201);
    const cookie = signup.headers.get('set-cookie');
    const body = await (await fetch(base + '/api/signals', { headers: { cookie } })).json();
    const gold = body.latest.find(r => r.symbol === 'XAU/USD');
    assert.ok(gold, 'gold latest row present');
    assert.equal(gold.displayStatus, 'ACTIVE_SELL');
    assert.equal(gold.scanDecision.status, 'NO_TRADE');
    assert.equal(gold.activeSignal.id, 'gold-sell-1');
    assert.equal(gold.activeSignal.initialStopLoss, 2420);
    assert.equal(gold.publishingRestricted, true);
    assert.equal(body.active.length, 1);
    const active = body.active[0];
    assert.equal(active.displayStatus, 'ACTIVE_SELL');
    assert.equal(active.entry, 2400);
    assert.equal(active.initialStopLoss, 2420);
    assert.equal(active.trailingStop, 2410);
    assert.equal(active.takeProfit1, 2370);
    assert.equal(active.takeProfit2, 2350);
    assert.equal(active.referencePrice, 2380);
    assert.equal(active.unrealizedR, 1);
    assert.equal(active.paper, true);
    assert.equal(active.latestScanDecision.status, 'NO_TRADE');
    // Scanner endpoint carries the same separation.
    const scanner = await (await fetch(base + '/api/tools/scanner',
      { headers: { cookie } })).json();
    const row = scanner.rows.find(r => r.symbol === 'XAU/USD');
    assert.equal(row.displayStatus, 'ACTIVE_SELL');
    assert.equal(row.scanStatus, 'NO_TRADE');
    assert.equal(row.publishingRestricted, true);
  } finally { app.server.close(); }
});

test('active-signal: frontend shows ACTIVE + latest scan separately, SW bumped', () => {
  const appJs = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'app.js'), 'utf8');
  const sw = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'sw.js'), 'utf8');
  assert.match(appJs, /ACTIVE \$\{active\.direction\}/);
  assert.match(appJs, /Latest scan:/);
  assert.match(appJs, /<h3>Latest scan<\/h3>/); // in Analysis screen, separate from main detail
  assert.match(appJs, /id="detailAnalysis"/);
  assert.doesNotMatch(appJs, /Publishing restricted — app-only/);
  assert.match(appJs, /Initial SL/);
  assert.match(appJs, /Trailing stop/);
  assert.match(appJs, /Unrealized R/);
  assert.match(sw, /signals-app-v40/);
});
