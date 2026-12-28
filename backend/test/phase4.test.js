'use strict';
const test = require('node:test');
const assert = require('node:assert');
const B = require('../src/backtest4');
const { loadInstruments } = require('../src/instruments');

const eurusd = loadInstruments({}).find(i => i.symbol === 'EUR/USD');
const HOUR = 3600000;

// Deterministic uptrend with pullbacks: should produce BUY signals.
function trendCandles(n, startPrice = 1.1, drift = 0.0004) {
  const candles = [];
  let price = startPrice;
  const t0 = Date.UTC(2024, 0, 1);
  for (let i = 0; i < n; i++) {
    const wave = Math.sin(i / 9) * 0.0012;
    const open = price;
    const close = price + drift + wave * 0.1;
    candles.push({
      openTime: t0 + i * HOUR, open,
      high: Math.max(open, close) + 0.0008,
      low: Math.min(open, close) - 0.0008,
      close, closeTime: t0 + i * HOUR + HOUR - 1,
    });
    price = close;
  }
  return candles;
}

test('deriveH4 only emits full 4-candle buckets', () => {
  const h4 = B.deriveH4(trendCandles(10));
  assert.strictEqual(h4.length, 2);
  assert.ok(h4.every(c => c.closeTime - c.openTime === 4 * HOUR - 1));
});

test('split is chronological 50/25/25 and periods are ordered', () => {
  const candles = trendCandles(1000);
  const splits = B.splitTimes(candles);
  assert.ok(splits.trainEnd < splits.validationEnd);
  assert.strictEqual(B.periodOf(candles[10].openTime, splits), 'train');
  assert.strictEqual(B.periodOf(candles[999].openTime, splits), 'test');
});

test('no lookahead: truncating future candles does not change earlier trades', () => {
  const full = trendCandles(1500);
  const a = B.simulateInstrument(eurusd, full, {}).trades;
  const b = B.simulateInstrument(eurusd, full.slice(0, 1100), {}).trades;
  // Trades fully exited before truncation must match exactly (entry/exit/R).
  const cutoff = full[1050].openTime;
  const aEarly = a.filter(t => Date.parse(t.exitTime) < cutoff);
  const bEarly = b.filter(t => Date.parse(t.exitTime) < cutoff);
  assert.ok(aEarly.length > 0, 'fixture should produce trades');
  assert.deepStrictEqual(
    aEarly.map(t => [t.at, t.entry, t.netR]),
    bEarly.map(t => [t.at, t.entry, t.netR]));
});

test('entry is next candle open, costs are deducted, 2x costs hurt more', () => {
  const candles = trendCandles(1200);
  const { trades } = B.simulateInstrument(eurusd, candles, {});
  assert.ok(trades.length > 0);
  for (const t of trades) {
    assert.ok(t.costR > 0, 'spread+slippage cost applied');
    assert.ok(Math.abs(t.netR - (t.grossR - t.costR)) < 1e-9);
    const idx = candles.findIndex(c => c.openTime === t.atMs);
    assert.strictEqual(t.entry, candles[idx + 1].open);
  }
  const doubled = B.simulateInstrument(eurusd, candles, { costMultiplier: 2 }).trades;
  assert.ok(B.summarize(doubled).totalR < B.summarize(trades).totalR);
});

test('gap through stop exits at worse open, not stop price', () => {
  const candles = trendCandles(900);
  // Find a trade, then re-run with a huge gap down right after its entry.
  const first = B.simulateInstrument(eurusd, candles, {}).trades[0];
  assert.ok(first);
  const idx = candles.findIndex(c => c.openTime === first.atMs);
  const gapped = candles.map((c, i) => i === idx + 2
    ? { ...c, open: c.open * 0.9, high: c.open * 0.9, low: c.open * 0.89, close: c.open * 0.9 }
    : c);
  const trade = B.simulateInstrument(eurusd, gapped, {}).trades.find(t => t.atMs === first.atMs);
  assert.strictEqual(trade.outcome, 'gap_stop');
  assert.ok(trade.grossR < -1, 'gap loss exceeds 1R initial risk');
});

test('rollover nights and swap cost grow with holding time', () => {
  const entry = Date.UTC(2024, 0, 1, 10);
  assert.strictEqual(B.rolloverNights(entry, entry + 2 * HOUR), 0);
  assert.strictEqual(B.rolloverNights(entry, entry + 3 * 24 * HOUR), 3);
  const c0 = B.costR(eurusd, 1.1, 0.005, 0);
  const c3 = B.costR(eurusd, 1.1, 0.005, 3);
  assert.ok(c3 > c0);
});

test('verdict requires sample size and CI agreement', () => {
  assert.strictEqual(B.verdict({ trades: 5, expectancyR: 1, ci95: { low: 0.5, high: 1.5 } }), 'insufficient data');
  assert.match(B.verdict({ trades: 100, expectancyR: 0.2, ci95: { low: 0.05, high: 0.35 } }), /edge/);
  assert.match(B.verdict({ trades: 100, expectancyR: -0.2, ci95: { low: -0.35, high: -0.05 } }), /no edge/);
  assert.match(B.verdict({ trades: 100, expectancyR: 0.05, ci95: { low: -0.1, high: 0.2 } }), /inconclusive/);
});

test('bootstrap CI is reproducible with fixed seed', () => {
  const values = Array.from({ length: 50 }, (_, i) => Math.sin(i) * 2);
  assert.deepStrictEqual(B.bootstrapCI(values), B.bootstrapCI(values));
});

test('async simulation yields chunks and matches sync results exactly', async () => {
  const candles = trendCandles(3000);
  const sync = B.simulateInstrument(eurusd, candles, {});
  let chunks = 0;
  const asyncRes = await B.simulateInstrumentAsync(eurusd, candles, {}, { onChunk: () => { chunks++; } });
  assert.ok(chunks > 1);
  assert.deepEqual(asyncRes.trades, sync.trades);
});

test('history pagination no-progress guard stops instead of looping', async () => {
  const { createTwelveDataProvider } = require('../src/twelvedata');
  const xau = loadInstruments({}).find(i => i.symbol === 'XAU/USD');
  // Provider ignores end_date: same full 5000-bar page every time.
  const values = Array.from({ length: 5000 }, (_, i) => ({
    datetime: new Date(Date.UTC(2026, 11, 28) - i * HOUR).toISOString().slice(0, 19).replace('T', ' '),
    open: '2600', high: '2601', low: '2599', close: '2600.5',
  }));
  let calls = 0;
  const provider = createTwelveDataProvider({
    apiKey: 'test-key',
    fetchImpl: async () => { calls++; return { ok: true, status: 200, json: async () => ({ values }) }; },
  });
  await assert.rejects(
    provider.fetchHistory(xau, { years: 3, now: Date.UTC(2026, 11, 28) }),
    /pagination made no progress/);
  assert.equal(calls, 2); // stopped at page 2, not maxPages
});
