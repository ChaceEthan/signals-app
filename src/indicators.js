'use strict';
// Pure indicator functions. Candles: {openTime, open, high, low, close, volume}

function emaSeries(values, period) {
  if (!values.length || period < 1) return [];
  const k = 2 / (period + 1);
  const out = new Array(values.length).fill(null);
  let ema = values[0];
  out[0] = ema;
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function lastEma(values, period) {
  const s = emaSeries(values, period);
  return s.length ? s[s.length - 1] : null;
}

function rsi(closes, period = 14) {
  if (closes.length <= period) return null;
  let gain = 0, loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = (gain / period) / (loss / period);
  return 100 - 100 / (1 + rs);
}

function macd(closes, fast = 12, slow = 26, signalPeriod = 9) {
  if (closes.length < slow + signalPeriod) return null;
  const fastE = emaSeries(closes, fast);
  const slowE = emaSeries(closes, slow);
  const line = closes.map((_, i) => fastE[i] - slowE[i]);
  const signal = emaSeries(line, signalPeriod);
  const i = closes.length - 1;
  return { macd: line[i], signal: signal[i], histogram: line[i] - signal[i] };
}

function atr(candles, period = 14) {
  if (candles.length <= period) return null;
  let sum = 0;
  for (let i = candles.length - period; i < candles.length; i++) {
    const c = candles[i], prev = candles[i - 1];
    const tr = Math.max(c.high - c.low, Math.abs(c.high - prev.close), Math.abs(c.low - prev.close));
    sum += tr;
  }
  return sum / period;
}

// Recent swing high/low over the lookback window (excluding nothing: structure levels)
function swingLevels(candles, lookback = 40) {
  const slice = candles.slice(-lookback);
  if (!slice.length) return { support: null, resistance: null };
  return {
    support: Math.min(...slice.map(c => c.low)),
    resistance: Math.max(...slice.map(c => c.high)),
  };
}

module.exports = { emaSeries, lastEma, rsi, macd, atr, swingLevels };
