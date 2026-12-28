'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze } = require('../src/engine');
const { emaSeries, rsi, atr } = require('../src/indicators');

// Deterministic synthetic candles with a drift + small wave.
function makeCandles({ n = 200, start = 100, drift = 0, wave = 0.4 }) {
  const candles = [];
  let price = start;
  for (let i = 0; i < n; i++) {
    const open = price;
    const close = price + drift + Math.sin(i / 5) * wave * 1.5;
    candles.push({ openTime: i * 900000, open, high: Math.max(open, close) + wave * 0.3, low: Math.min(open, close) - wave * 0.3, close, volume: 1 });
    price = close;
  }
  return candles;
}

test('indicators: EMA follows trend, RSI extremes, ATR positive', () => {
  const up = Array.from({ length: 60 }, (_, i) => 100 + i);
  const ema = emaSeries(up, 20);
  assert.ok(ema[59] > ema[30]);
  assert.equal(rsi(up, 14), 100);
  assert.ok(atr(makeCandles({ drift: 0.2 }), 14) > 0);
});

test('strong uptrend on both timeframes -> BUY with ordered TP/SL and R:R', () => {
  const candles = makeCandles({ drift: 0.35 });
  const higher = makeCandles({ drift: 1.2 });
  const s = analyze({ symbol: 'BTCUSDT', candles, higherCandles: higher });
  assert.equal(s.direction, 'BUY', JSON.stringify(s));
  assert.ok(s.stopLoss < s.entry && s.entry < s.takeProfit1 && s.takeProfit1 < s.takeProfit2);
  assert.ok(s.riskReward1 >= 0.8 && s.riskReward2 > s.riskReward1);
  assert.ok(s.confidence > 50 && s.reasons.length >= 4);
});

test('strong downtrend on both timeframes -> SELL with ordered TP/SL', () => {
  const candles = makeCandles({ start: 300, drift: -0.35 });
  const higher = makeCandles({ start: 500, drift: -1.2 });
  const s = analyze({ symbol: 'ETHUSDT', candles, higherCandles: higher });
  assert.equal(s.direction, 'SELL', JSON.stringify(s));
  assert.ok(s.takeProfit2 < s.takeProfit1 && s.takeProfit1 < s.entry && s.entry < s.stopLoss);
});

test('flat market -> NO_TRADE (honesty: no edge, no signal)', () => {
  const candles = makeCandles({ drift: 0, wave: 0.6 });
  const higher = makeCandles({ drift: 0, wave: 0.6 });
  const s = analyze({ symbol: 'SOLUSDT', candles, higherCandles: higher });
  assert.equal(s.direction, 'NO_TRADE', JSON.stringify(s));
  assert.equal(s.stopLoss, null);
});

test('timeframe disagreement weakens score below threshold', () => {
  const candles = makeCandles({ drift: 0.35 });       // 15m up
  const higher = makeCandles({ start: 500, drift: -1.2 }); // 1h down
  const s = analyze({ symbol: 'BTCUSDT', candles, higherCandles: higher });
  assert.equal(s.direction, 'NO_TRADE', JSON.stringify(s));
});

test('not enough data -> NO_TRADE, never a fake signal', () => {
  const s = analyze({ symbol: 'BTCUSDT', candles: makeCandles({ n: 10 }), higherCandles: [] });
  assert.equal(s.direction, 'NO_TRADE');
});
