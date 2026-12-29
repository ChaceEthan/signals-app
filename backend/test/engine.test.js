'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze, completed } = require('../src/engine');
const { emaSeries, rsi, atr, adx } = require('../src/indicators');

// Deterministic synthetic 1h candles with a drift + small wave.
function makeCandles({ n = 300, start = 100, drift = 0, wave = 0.1, phase = 0 }) {
  const candles = [];
  let price = start;
  for (let i = 0; i < n; i++) {
    const open = price;
    const close = price + drift + Math.sin(i / 5 + phase) * wave;
    candles.push({
      openTime: i * 3600000, closeTime: (i + 1) * 3600000 - 1,
      open, high: Math.max(open, close) + wave * 0.3,
      low: Math.min(open, close) - wave * 0.3, close, volume: 1,
    });
    price = close;
  }
  return candles;
}
function makeFlat({ n = 300, start = 100 } = {}) {
  const candles = [];
  for (let i = 0; i < n; i++) {
    const close = start + Math.sin(i / 3) * 2;
    candles.push({
      openTime: i * 3600000, closeTime: (i + 1) * 3600000 - 1,
      open: close, high: close + 0.3, low: close - 0.3, close, volume: 1,
    });
  }
  return candles;
}
const NOW = 300 * 3600000;

test('indicators: EMA follows trend, Wilder RSI extremes, ATR/ADX positive', () => {
  const up = Array.from({ length: 60 }, (_, i) => 100 + i);
  const ema = emaSeries(up, 20);
  assert.ok(ema[59] > ema[30]);
  assert.equal(rsi(up, 14), 100);
  const trend = makeCandles({ drift: 0.35 });
  assert.ok(atr(trend, 14) > 0);
  assert.ok(adx(trend, 14) > 30, `strong drift should give ADX>30, got ${adx(trend, 14)}`);
  const flat = makeFlat();
  assert.ok(adx(flat, 14) < 30, `flat market should give ADX<30, got ${adx(flat, 14)}`);
});

test('strong uptrend on 1h+4h with ADX>=30 -> BUY, trailing stop, ordered TP/SL', () => {
  const s = analyze({
    symbol: 'BTCUSDT',
    candles: makeCandles({ drift: 0.35 }),
    higherCandles: makeCandles({ drift: 1.2 }),
    now: NOW,
  });
  assert.equal(s.direction, 'BUY', JSON.stringify(s));
  assert.ok(s.stopLoss < s.entry && s.entry < s.takeProfit1 && s.takeProfit1 < s.takeProfit2);
  assert.equal(s.riskReward1, 1.5);
  assert.equal(s.riskReward2, 2.5);
  assert.equal(s.trailingStop, s.stopLoss);
  assert.ok(s.trailDistance > Math.abs(s.entry - s.stopLoss), 'trail (4xATR) wider than initial stop (2xATR)');
  assert.ok(s.indicators.adx >= 30);
  assert.ok(Math.abs(s.score) >= 5 && s.reasons.length >= 4);
  assert.equal(s.confidence, undefined, 'confidence % removed (PR-B presentation honesty)');
});

test('strong downtrend on 1h+4h -> SELL with ordered TP/SL', () => {
  const s = analyze({
    symbol: 'ETHUSDT',
    candles: makeCandles({ start: 300, drift: -0.35, phase: 2 }),
    higherCandles: makeCandles({ start: 500, drift: -1.2, phase: 2 }),
    now: NOW,
  });
  assert.equal(s.direction, 'SELL', JSON.stringify(s));
  assert.ok(s.takeProfit2 < s.takeProfit1 && s.takeProfit1 < s.entry && s.entry < s.stopLoss);
});

test('flat/choppy market -> NO_TRADE (ADX regime filter)', () => {
  const s = analyze({
    symbol: 'SOLUSDT',
    candles: makeFlat(),
    higherCandles: makeFlat(),
    now: NOW,
  });
  assert.equal(s.direction, 'NO_TRADE', JSON.stringify(s));
  assert.equal(s.stopLoss, null);
});

test('weak confluence (score 4) no longer trades: threshold is 5', () => {
  // 1h up but 4h down cancels the higher-timeframe weight.
  const s = analyze({
    symbol: 'BTCUSDT',
    candles: makeCandles({ drift: 0.35 }),
    higherCandles: makeCandles({ start: 500, drift: -1.2 }),
    now: NOW,
  });
  assert.equal(s.direction, 'NO_TRADE', JSON.stringify(s));
});

test('incomplete (still-forming) candle is ignored', () => {
  const candles = makeCandles({ drift: 0.35 });
  const forming = { ...candles[candles.length - 1], closeTime: NOW + 3600000, close: 1 };
  assert.equal(completed([...candles, forming], NOW).length, candles.length);
  const s = analyze({
    symbol: 'BTCUSDT', candles: [...candles, forming],
    higherCandles: makeCandles({ drift: 1.2 }), now: NOW,
  });
  assert.equal(s.direction, 'BUY', JSON.stringify(s));
  assert.ok(s.entry > 100, 'entry must come from the last completed candle, not the forming one');
});

test('not enough data -> NO_TRADE, never a fake signal', () => {
  const s = analyze({ symbol: 'BTCUSDT', candles: makeCandles({ n: 10 }), higherCandles: [], now: NOW });
  assert.equal(s.direction, 'NO_TRADE');
});
