'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { loadInstruments } = require('../src/instruments');
const B = require('../src/backtest4');
const {
  VARIANTS, PROMOTION_GATE, meanReversionSignal, variantInstruments,
  selectVariant, promotionVerdict, evaluateVariant,
} = require('../src/backtest4b');
const { candleCacheKey, cacheEntryFresh } = require('../src/backtest-job');

const HOUR = 3600000;
function mkCandles(closes, t0 = Date.UTC(2024, 0, 1)) {
  return closes.map((close, i) => {
    const open = i ? closes[i - 1] : close;
    return {
      openTime: t0 + i * HOUR, open,
      high: Math.max(open, close) + 0.0002,
      low: Math.min(open, close) - 0.0002,
      close, closeTime: t0 + i * HOUR + HOUR - 1,
    };
  });
}
function trendCandles(n = 1500, startPrice = 1.1) {
  const closes = [];
  let price = startPrice;
  for (let i = 0; i < n; i++) {
    price += 0.0004 + Math.sin(i / 9) * 0.00012;
    closes.push(price);
  }
  return mkCandles(closes);
}
function rangeCloses(n, seed = 7) {
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  let p = 1.10;
  const out = [];
  for (let i = 0; i < n; i++) { p += (1.10 - p) * 0.08 + (rnd() - 0.5) * 0.0012; out.push(p); }
  return out;
}
const registry = loadInstruments({});
const eur = registry.find(i => i.symbol === 'EUR/USD');

test('variant set is small, pre-registered, baseline is not a candidate', () => {
  assert.ok(VARIANTS.length <= 8);
  assert.equal(VARIANTS.filter(v => v.candidate).length, 7);
  assert.equal(VARIANTS[0].candidate, false);
  for (const v of VARIANTS) assert.ok(v.hypothesis && v.justification, v.id);
  assert.equal(variantInstruments(VARIANTS.find(v => v.id === 'V6-mean-reversion'), registry).length, 7);
  assert.deepEqual(
    variantInstruments(VARIANTS.find(v => v.id === 'V7-gold-session'), registry).map(i => i.symbol),
    ['XAU/USD']);
});

test('mean-reversion: fires on ranging extremes, never fades a strong trend', () => {
  const closes = rangeCloses(2000, 7);
  let buys = 0, sells = 0, example = null;
  for (let i = 100; i < closes.length; i++) {
    const sig = meanReversionSignal({ instrument: eur, candles: mkCandles(closes.slice(0, i + 1)) });
    if (sig.direction === 'BUY') { buys++; example = example || sig; }
    if (sig.direction === 'SELL') sells++;
  }
  assert.ok(buys > 0 && sells > 0, `buys=${buys} sells=${sells}`);
  assert.ok(example.stopLoss < example.entry && example.trailDistance > 0);
  const trend = mkCandles(Array.from({ length: 300 }, (_, i) => 1.10 + i * 0.001));
  assert.equal(meanReversionSignal({ instrument: eur, candles: trend }).direction, 'NO_TRADE');
  assert.equal(meanReversionSignal({ instrument: eur, candles: trend.slice(0, 50) }).direction, 'NO_TRADE');
});

test('H4 derivation: full buckets only, D1 needs >=16 bars', () => {
  const candles = trendCandles(100);
  assert.equal(B.deriveBars(candles, 4, 4).length, 25);
  assert.equal(B.deriveH4(candles.slice(0, 99)).length, 24); // partial bucket dropped
  const d1 = B.deriveBars(trendCandles(24 * 10), 24, 16);
  assert.equal(d1.length, 10);
  assert.equal(d1[0].count, 24);
});

test('session gate blocks entries outside London+NY', () => {
  const candles = trendCandles(3000);
  const ungated = B.simulateInstrument(eur, candles, {});
  const gated = B.simulateInstrument(eur, candles, { sessionGate: ['London', 'New York'] });
  assert.ok(gated.sessionBlocked > 0, 'some baseline entries fall outside London+NY');
  for (const t of gated.trades) {
    assert.ok(/London|New York/.test(t.session), `trade session ${t.session}`);
  }
  assert.ok(gated.trades.length <= ungated.trades.length);
});

test('signal gate (ADX>=40 / score>=6) only rejects baseline signals', () => {
  const candles = trendCandles(3000);
  const cache = new Map();
  const base = B.simulateInstrument(eur, candles, { signalCache: cache, signalCacheKey: 'EUR/USD|tf1' });
  const strict = B.simulateInstrument(eur, candles, {
    signalCache: cache, signalCacheKey: 'EUR/USD|tf1',
    signalGate: sig => Math.abs(sig.score) >= 6,
  });
  assert.ok(strict.trades.length <= base.trades.length);
  for (const t of strict.trades) assert.ok(Math.abs(t.score) >= 6);
});

test('split integrity: periods are chronological and disjoint', () => {
  const candles = trendCandles(3000);
  const { trades, splits } = B.simulateInstrument(eur, candles, {});
  for (const t of trades) {
    if (t.period === 'train') assert.ok(t.atMs < splits.trainEnd);
    if (t.period === 'validation') assert.ok(t.atMs >= splits.trainEnd && t.atMs < splits.validationEnd);
    if (t.period === 'test') assert.ok(t.atMs >= splits.validationEnd);
  }
});

function fakeResult(id, { candidate = true, tvExp = 0.1, tvTrades = 200, testExp = 0.1, testTrades = 100, ciLow = 0.01 } = {}) {
  return {
    id, candidate,
    trainValidation: { trades: tvTrades, expectancyR: tvExp },
    pooled: { test: { trades: testTrades, expectancyR: testExp, ci95: { low: ciLow, high: 0.3 } } },
  };
}

test('selection uses train+validation only, never test', () => {
  const results = [
    fakeResult('V1', { tvExp: 0.05, testExp: 0.9 }),
    fakeResult('V2', { tvExp: 0.20, testExp: -0.5 }),
    fakeResult('V0', { candidate: false, tvExp: 0.99 }),
    fakeResult('V3', { tvExp: 0.99, tvTrades: 10 }), // too few: ineligible
  ];
  assert.equal(selectVariant(results), 'V2');
});

test('promotion gate: all conditions required, selected only', () => {
  assert.match(promotionVerdict(fakeResult('V2'), 'V2'), /^PROMOTE/);
  assert.match(promotionVerdict(fakeResult('V2'), 'V1'), /not selected/);
  assert.match(promotionVerdict(fakeResult('V2', { testExp: -0.01 }), 'V2'), /reject/);
  assert.match(promotionVerdict(fakeResult('V2', { ciLow: -0.06 }), 'V2'), /reject/);
  assert.match(promotionVerdict(fakeResult('V2', { tvExp: -0.01 }), 'V2'), /reject/);
  assert.match(promotionVerdict(fakeResult('V2', { testTrades: 49 }), 'V2'), /inconclusive/);
  assert.match(promotionVerdict(fakeResult('V0', { candidate: false }), 'V0'), /control/);
  assert.equal(PROMOTION_GATE.minPooledTestTrades, 50);
});

test('evaluateVariant pools periods and reports breakdowns + Bonferroni CI', async () => {
  const variant = VARIANTS.find(v => v.id === 'V4-london-ny');
  const result = await evaluateVariant(variant, [eur], { 'EUR/USD': trendCandles(3000) }, null);
  assert.equal(result.id, 'V4-london-ny');
  assert.ok(result.pooled.test);
  assert.ok(result.trainValidation.trades >= result.pooled.train.trades);
  assert.ok(result.testByDirection && result.testBySession);
  assert.ok(result.blocked.session > 0);
  if (result.pooled.test.trades >= 5) {
    assert.ok(result.testCiBonferroni.low <= result.pooled.test.ci95.low);
  }
});

test('candle cache store: put/get/meta round-trip, freshness window', async () => {
  const store = createStore(':memory:');
  await store.init();
  const key = candleCacheKey('EUR/USD', 3);
  assert.equal(key, 'EUR/USD|1h|3y');
  assert.equal(await store.getCandleCache(key), null);
  const candles = trendCandles(1200);
  await store.putCandleCache({
    cacheKey: key, symbol: 'EUR/USD', interval: '1h', rangeLabel: '3y', years: 3,
    bars: candles.length,
    rangeStart: new Date(candles[0].openTime).toISOString(),
    rangeEnd: new Date(candles[candles.length - 1].openTime).toISOString(),
    fetchedAt: new Date().toISOString(), candles,
  });
  const hit = await store.getCandleCache(key);
  assert.equal(hit.candles.length, 1200);
  const meta = await store.listCandleCacheMeta();
  assert.equal(meta.length, 1);
  assert.equal(meta[0].candles, undefined, 'meta must not carry candle payloads');
  const now = Date.now();
  assert.ok(cacheEntryFresh(hit, now, 7 * 24 * HOUR));
  assert.ok(!cacheEntryFresh({ fetchedAt: new Date(now - 8 * 24 * HOUR).toISOString() }, now, 7 * 24 * HOUR));
  assert.ok(!cacheEntryFresh(null, now, 7 * 24 * HOUR));
});

async function withApp(fn, { env = {}, fetchImpl = null } = {}) {
  const store = createStore(':memory:');
  const app = createApp({
    store,
    env: { ADMIN_TOKEN: 'test-admin-token', ADMIN_EMAILS: 'admin@example.com', BACKTEST_PACE_MS: '0', ...env },
    backtestFetchImpl: fetchImpl || (async () => ({ candles: trendCandles(3000), creditsUsed: 5 })),
    sendTelegramImpl: async () => ({ sent: false }),
  });
  await app.init();
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try { const _su=await fetch(base+'/api/auth/signup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'admin@example.com',password:'password123'})}); admin.cookie=_su.headers.get('set-cookie'); await fn(base, app, store); } finally { app.server.close(); }
}
const admin = { 'content-type': 'application/json', 'x-admin-token': 'test-admin-token' };

async function waitFor4bJob(base, id, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${base}/api/admin/backtest-phase4b/${id}`, { headers: admin });
    const { job } = await res.json();
    if (['completed', 'failed', 'interrupted'].includes(job.status)) return job;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('phase4b job did not finish in time');
}

test('phase4b endpoint: auth required, lifecycle, variants + verdicts + cache', async () => {
  let fetches = 0;
  await withApp(async (base) => {
    const noToken = await fetch(`${base}/api/admin/backtest-phase4b`, { method: 'POST', body: '{}' });
    assert.equal(noToken.status, 403);

    const res = await fetch(`${base}/api/admin/backtest-phase4b`, {
      method: 'POST', headers: admin,
      body: JSON.stringify({ years: 3, instruments: ['EUR/USD', 'XAU/USD'] }),
    });
    assert.equal(res.status, 202);
    const { job } = await res.json();
    assert.equal(job.params.kind, 'phase4b');
    const done = await waitFor4bJob(base, job.id);
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    assert.equal(done.creditsUsed, 10); // 2 instruments fetched, cache was empty
    assert.equal(done.result.variants.length, VARIANTS.length);
    for (const v of done.result.variants) assert.ok(v.verdict, v.id);
    assert.ok('selectedVariantId' in done.result);
    assert.match(done.reportMarkdown, /Phase 4b/);
    assert.match(done.reportMarkdown, /Promotion gate|promotion gate/);
    assert.equal(fetches, 2);

    // Second run: candle cache hits, zero fetches, zero credits.
    const res2 = await fetch(`${base}/api/admin/backtest-phase4b`, {
      method: 'POST', headers: admin,
      body: JSON.stringify({ years: 3, instruments: ['EUR/USD', 'XAU/USD'] }),
    });
    assert.equal(res2.status, 202);
    const done2 = await waitFor4bJob(base, (await res2.json()).job.id);
    assert.equal(done2.status, 'completed', JSON.stringify(done2.error));
    assert.equal(done2.creditsUsed, 0);
    assert.equal(fetches, 2, 'cache hit must not refetch');
    assert.deepEqual(done2.result.cache.hits.sort(), ['EUR/USD', 'XAU/USD']);
    assert.match(done2.result.cache.summary, /2 hit/);

    // forceRefresh bypasses the cache.
    const res3 = await fetch(`${base}/api/admin/backtest-phase4b`, {
      method: 'POST', headers: admin,
      body: JSON.stringify({ years: 3, instruments: ['EUR/USD'], forceRefresh: true }),
    });
    const done3 = await waitFor4bJob(base, (await res3.json()).job.id);
    assert.equal(done3.status, 'completed', JSON.stringify(done3.error));
    assert.equal(fetches, 3);
    assert.equal(done3.creditsUsed, 5);
  }, {
    fetchImpl: async () => { fetches++; return { candles: trendCandles(3000), creditsUsed: 5 }; },
  });
});
