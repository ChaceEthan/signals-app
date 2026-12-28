'use strict';
// Pure indicator functions. Candles: {openTime, open, high, low, close, volume, closeTime}
// RSI/ATR/ADX use Wilder smoothing (v2) — the v1 simple averages reacted too
// fast and overstated momentum at turning points.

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

// Wilder RSI.
function rsi(closes, period = 14) {
  if (closes.length <= period) return null;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  gain /= period; loss /= period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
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

function trueRanges(candles) {
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], prev = candles[i - 1];
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - prev.close), Math.abs(c.low - prev.close)));
  }
  return trs;
}

// Wilder ATR.
function atr(candles, period = 14) {
  if (candles.length <= period) return null;
  const trs = trueRanges(candles);
  let sum = 0;
  for (let i = 0; i < period; i++) sum += trs[i];
  let value = sum / period;
  for (let i = period; i < trs.length; i++) {
    value = (value * (period - 1) + trs[i]) / period;
  }
  return value;
}

// Wilder ADX — trend STRENGTH (not direction). Below ~20 the market is
// chopping sideways and trend signals mostly whipsaw; the v2 engine refuses
// to trade there. Above 30 the trend is strong.
function adx(candles, period = 14) {
  if (candles.length < period * 2 + 1) return null;
  const trs = [], plusDm = [], minusDm = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], prev = candles[i - 1];
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - prev.close), Math.abs(c.low - prev.close)));
    const up = c.high - prev.high;
    const down = prev.low - c.low;
    plusDm.push(up > down && up > 0 ? up : 0);
    minusDm.push(down > up && down > 0 ? down : 0);
  }
  let sumTr = 0, sumPlus = 0, sumMinus = 0;
  for (let i = 0; i < period; i++) { sumTr += trs[i]; sumPlus += plusDm[i]; sumMinus += minusDm[i]; }
  const dxs = [];
  let value = null;
  for (let i = period; i < trs.length; i++) {
    sumTr = sumTr - sumTr / period + trs[i];
    sumPlus = sumPlus - sumPlus / period + plusDm[i];
    sumMinus = sumMinus - sumMinus / period + minusDm[i];
    const plusDi = sumTr ? 100 * sumPlus / sumTr : 0;
    const minusDi = sumTr ? 100 * sumMinus / sumTr : 0;
    const dx = (plusDi + minusDi) ? 100 * Math.abs(plusDi - minusDi) / (plusDi + minusDi) : 0;
    dxs.push(dx);
    if (dxs.length === period) value = dxs.reduce((a, b) => a + b, 0) / period;
    else if (dxs.length > period) value = (value * (period - 1) + dx) / period;
  }
  return value;
}

// Recent swing high/low over the lookback window (structure levels, for display)
function swingLevels(candles, lookback = 40) {
  const slice = candles.slice(-lookback);
  if (!slice.length) return { support: null, resistance: null };
  return {
    support: Math.min(...slice.map(c => c.low)),
    resistance: Math.max(...slice.map(c => c.high)),
  };
}

module.exports = { emaSeries, lastEma, rsi, macd, atr, adx, swingLevels };
