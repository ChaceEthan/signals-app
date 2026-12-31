'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { formatSignal, formatResolution, formatMilestone, formatMarketDigest } = require('../src/telegram');

const btc = { symbol: 'BTCUSDT', direction: 'BUY', score: 5, entry: 51128.1,
  takeProfit1: 52705.43167, takeProfit2: 53756.98612, stopLoss: 50076.54555,
  indicators: { adx: 38.14 }, createdAt: '2026-12-31T04:39:00Z' };

test('signal card: friendly, rounded 2dp, Kigali time, no technical fields', () => {
  const t = formatSignal(btc);
  assert.match(t, /🟢 <b>BTCUSDT — BUY<\/b>/);
  assert.match(t, /🎯 Entry: <b>51,128\.10<\/b>/);
  assert.match(t, /✅ TP1: <b>52,705\.43<\/b>/);
  assert.match(t, /🛑 Stop Loss: <b>50,076\.55<\/b>/);
  assert.match(t, /31 Dec, 06:39 CAT/);
  assert.doesNotMatch(t, /52705\.43167|TELEGRAM_|Phase|2026-12-31T/);
  assert.ok(t.split('\n').every(l => l.length < 90), 'short lines');
});

test('sell is red, lifecycle emoji and rounded R', () => {
  assert.match(formatSignal({ ...btc, direction: 'SELL', score: -5 }), /🔴 <b>BTCUSDT — SELL<\/b>/);
  assert.match(formatMilestone({ ...btc, trailingStop: 51000.123 }, 'tp2'), /✅ <b>BTCUSDT BUY — TP2 DONE<\/b>/);
  const sl = formatResolution({ ...btc, resolvedPrice: 50076.54555, resultR: -1.0234, outcome: 'trailing_stop', resolvedAt: '2027-01-01T10:00:00Z' });
  assert.match(sl, /❌ <b>BTCUSDT BUY — SL HIT/);
  assert.match(sl, /Result: <b>-1\.02R<\/b>/);
  assert.match(sl, /1 Jan, 12:00 CAT/);
  assert.match(formatResolution({ ...btc, resolvedPrice: 52000, resultR: 0.5, outcome: 'timeout' }), /⏱ <b>BTCUSDT BUY — EXPIRED<\/b>/);
});

test('digest: concise cards, watching eye, rounded, no env/ISO', () => {
  const t = formatMarketDigest([
    { symbol: 'BTCUSDT', assetClass: 'crypto', marketBias: 'bullish',
      confluence: { label: 'Confluence: 7/7 indicators' }, indicators: { adx: 45.94 },
      activeSignal: { direction: 'BUY', entry: 51128.1, takeProfit1: 52705.43167, takeProfit2: 53756.98612, currentTrailingStop: 50076.54555 } },
    { symbol: 'SOLUSDT', assetClass: 'crypto', marketBias: 'bullish',
      confluence: { label: 'Confluence: 7/7 indicators' }, indicators: { adx: 27.6 },
      watchlistClassification: 'WATCHLIST_NEAR_SETUP', activeSignal: null },
  ], { now: Date.parse('2026-12-31T11:24:01Z'), hours: 4 });
  assert.match(t, /📊 <b>Crypto Market Status<\/b>/);
  assert.match(t, /31 Dec, 13:24 CAT/);
  assert.match(t, /🟢 <b>BTCUSDT — ACTIVE BUY<\/b>/);
  assert.match(t, /52,705\.43/);
  assert.match(t, /SOLUSDT — 👀 WATCHING/);
  assert.doesNotMatch(t, /52705\.43167|TELEGRAM_DIGEST_HOURS|2026-12-31T|Gold\/forex stay/);
});
