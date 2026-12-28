'use strict';
/**
 * Signal engine v2 — estimates DIRECTION PROBABILITY from confluence of
 * indicators on COMPLETED 1h candles, confirmed by the 4h trend, and only
 * when trend strength (ADX) says the market is actually trending.
 * It does NOT know the future and NEVER guarantees profit. When conditions
 * are not strong enough it returns NO_TRADE (most of the time).
 *
 * What changed from v1, and why (see README backtest for the numbers):
 *  - 15m -> 1h signals: on 15m the stop distance was so small that realistic
 *    fees/slippage (~0.15% round trip) ate ~0.4R of every trade.
 *  - Score threshold 4 -> 5 of 7, plus ADX >= 30 regime filter: v1 traded
 *    chop (ADX<20 was its worst bucket) and chased weak confluence.
 *  - Fixed TP1 exit -> trailing stop (4xATR from best price): letting trend
 *    trades run was the single biggest expectancy improvement in tuning.
 *    TP1/TP2 are still shown as reference milestones (1.5R / 2.5R).
 *  - Wilder RSI/ATR instead of simple averages; incomplete (still-forming)
 *    candles are dropped so a signal never uses a candle that has not closed.
 *  - Initial stop = 2xATR (v1 swing-widened stops made risk unpredictable).
 */
const { lastEma, rsi, macd, atr, adx, swingLevels } = require('./indicators');
const { loadInstruments, findInstrument, toPips, estimatedRoundTripCost } = require('./instruments');

// Registry lookup for callers that pass only a symbol (backtest, old tests).
// Loaded once; the app passes its instrument explicitly.
let registryCache = null;
function instrumentForSymbol(symbol) {
  if (!registryCache) {
    try { registryCache = loadInstruments({}); } catch { registryCache = []; }
  }
  return findInstrument(registryCache, symbol);
}

const DEFAULTS = {
  threshold: 5, maxScore: 7,
  adxMinimum: 30,
  atrMultiplier: 2,        // initial stop distance
  trailAtrMultiplier: 4,   // trailing stop distance from best price
  tp1R: 1.5, tp2R: 2.5,   // reference milestones, not hard exits
  maxHoldHours: 144,       // 6 days, then close at market (time stop)
};

function round(n, d = 6) {
  if (n === null || n === undefined || !Number.isFinite(n)) return null;
  const p = 10 ** d;
  return Math.round(n * p) / p;
}

// Only completed candles may produce a signal. Binance returns the forming
// candle last; using it means the "close" can still change (v1 bug).
function completed(candles, now = Date.now()) {
  if (!Array.isArray(candles)) return [];
  return candles.filter(c => !c.closeTime || c.closeTime <= now);
}

function analyze({ symbol, candles, higherCandles = [], config = {}, now = Date.now(), instrument = null }) {
  const cfg = { ...DEFAULTS, ...config };
  // Phase 2a: the same v2 logic runs per instrument. Forex/metals results
  // are labelled paper/unvalidated — the parameters were backtested on
  // crypto only and Phase 4 per-instrument backtests have not been done.
  const inst = instrument || instrumentForSymbol(symbol);
  const pricePrecision = inst ? Math.max(inst.precision, 2) : 6;
  const roundPrice = n => round(n, inst && inst.assetClass === 'crypto' ? 6 : pricePrecision);
  const validated = inst ? inst.validated : false;
  const base = {
    symbol, direction: 'NO_TRADE', score: 0, confidence: 0, reasons: [],
    entry: null, stopLoss: null, takeProfit1: null, takeProfit2: null,
    trailingStop: null, trailDistance: null, maxHoldHours: cfg.maxHoldHours,
    riskReward1: null, riskReward2: null, indicators: {},
    timeframe: '1h', createdAt: new Date(now).toISOString(),
    instrument: inst ? inst.symbol : symbol,
    assetClass: inst ? inst.assetClass : null,
    validated,
    validationLabel: validated
      ? 'backtested (crypto v2, see README) — still not a guarantee'
      : 'paper/unvalidated — Phase 4/4b found no edge on forex majors; crypto-only Telegram, gold+majors app-only; do not trade real money on this',
    // Distances: pips for forex/metals, % for crypto (both reported when known).
    stopLossPips: null, takeProfit1Pips: null, takeProfit2Pips: null, trailPips: null,
    stopLossPct: null, takeProfit1Pct: null, takeProfit2Pct: null,
    estimatedRoundTripCost: null,
    // Phase 2b audit fields, filled from the source candle below.
    sourceCandle: null, sourceCandleOpenTime: null, sourceCandleCloseTime: null,
    costAssumptions: null,
  };
  const done = completed(candles, now);
  if (done.length) {
    const last = done[done.length - 1];
    base.sourceCandle = {
      openTime: last.openTime ?? null,
      closeTime: last.closeTime ?? (last.openTime ? last.openTime + 3600000 - 1 : null),
      open: last.open, high: last.high, low: last.low, close: last.close,
    };
    base.sourceCandleOpenTime = base.sourceCandle.openTime;
    base.sourceCandleCloseTime = base.sourceCandle.closeTime;
  }
  const higherDone = completed(higherCandles, now);
  if (done.length < 80) {
    return { ...base, reasons: ['Not enough completed 1h candle data yet (need at least 80) — no trade.',
      ...(validated ? [] : [`${base.validationLabel}.`])] };
  }
  const closes = done.map(c => c.close);
  const entry = closes[closes.length - 1];
  const emaFast = lastEma(closes, 20);
  const emaSlow = lastEma(closes, 50);
  const r = rsi(closes, 14);
  const m = macd(closes);
  const a = atr(done, 14);
  const adxValue = adx(done, 14);
  const { support, resistance } = swingLevels(done, 40);

  let score = 0;
  const reasons = [];

  if (emaFast > emaSlow) { score += 2; reasons.push('1h trend is up: EMA20 is above EMA50 (isoko riri kuzamuka).'); }
  else if (emaFast < emaSlow) { score -= 2; reasons.push('1h trend is down: EMA20 is below EMA50 (isoko riri kumanuka).'); }

  if (entry > emaFast) { score += 1; reasons.push('Price is above EMA20, buyers are in control.'); }
  else if (entry < emaFast) { score -= 1; reasons.push('Price is below EMA20, sellers are in control.'); }

  if (m && m.histogram > 0) { score += 1; reasons.push('MACD histogram is positive: upward momentum.'); }
  else if (m && m.histogram < 0) { score -= 1; reasons.push('MACD histogram is negative: downward momentum.'); }

  if (r !== null) {
    if (r >= 55 && r <= 72) { score += 1; reasons.push(`RSI is ${r.toFixed(0)}: healthy bullish zone, not yet overbought.`); }
    else if (r >= 28 && r <= 45) { score -= 1; reasons.push(`RSI is ${r.toFixed(0)}: bearish zone, not yet oversold.`); }
    else if (r > 72) { score -= 1; reasons.push(`RSI is ${r.toFixed(0)}: overbought, buying here is risky (caution).`); }
    else if (r < 28) { score += 1; reasons.push(`RSI is ${r.toFixed(0)}: oversold, selling here is risky (caution).`); }
    else reasons.push(`RSI is ${r.toFixed(0)}: neutral zone, no edge.`);
  }

  let higherTrend = 'unknown';
  if (higherDone.length >= 50) {
    const hc = higherDone.map(c => c.close);
    const hf = lastEma(hc, 20), hs = lastEma(hc, 50);
    if (hf > hs) { score += 2; higherTrend = 'up'; reasons.push('4h trend agrees: EMA20 above EMA50 on the higher timeframe.'); }
    else if (hf < hs) { score -= 2; higherTrend = 'down'; reasons.push('4h trend is down: EMA20 below EMA50 on the higher timeframe.'); }
  } else {
    reasons.push('4h trend data unavailable, score is weaker.');
  }

  if (adxValue !== null) {
    reasons.push(adxValue >= cfg.adxMinimum
      ? `ADX is ${adxValue.toFixed(0)}: trend is strong enough to trade (minimum ${cfg.adxMinimum}).`
      : `ADX is ${adxValue.toFixed(0)}: market is chopping sideways, trend signals whipsaw here.`);
  }

  const confidence = Math.min(100, Math.round(Math.abs(score) / cfg.maxScore * 100));
  const indicators = {
    ema20: round(emaFast), ema50: round(emaSlow), rsi: r === null ? null : round(r, 1),
    macdHistogram: m ? round(m.histogram) : null, atr: round(a),
    adx: adxValue === null ? null : round(adxValue, 1),
    support: roundPrice(support), resistance: roundPrice(resistance), higherTrend,
  };

  let direction = 'NO_TRADE';
  if (score >= cfg.threshold) direction = 'BUY';
  else if (score <= -cfg.threshold) direction = 'SELL';

  if (direction !== 'NO_TRADE' && (adxValue === null || adxValue < cfg.adxMinimum)) {
    reasons.push(`Confluence is ${score}/${cfg.maxScore} but ADX is below ${cfg.adxMinimum} — no strong trend, NO TRADE.`);
    direction = 'NO_TRADE';
  }
  if (direction === 'NO_TRADE' || !a || a <= 0) {
    if (direction !== 'NO_TRADE') reasons.push('Volatility (ATR) unavailable, so no safe stop loss — no trade.');
    else if (!reasons.some(x => x.includes('NO TRADE'))) {
      reasons.push(`Confluence score ${score}/${cfg.maxScore} is below the ±${cfg.threshold} threshold — indicators do not agree enough. NO TRADE is the honest answer.`);
    }
    if (!validated) reasons.push(`${base.validationLabel}.`);
    return {
      ...base, score, confidence, reasons, entry: roundPrice(entry), indicators,
      estimatedRoundTripCost: inst ? estimatedRoundTripCost(inst, entry) : null,
      costAssumptions: inst ? estimatedRoundTripCost(inst, entry) : null,
    };
  }

  const dir = direction === 'BUY' ? 1 : -1;
  const risk = cfg.atrMultiplier * a;
  const stopLoss = entry - dir * risk;
  const tp1 = entry + dir * cfg.tp1R * risk;
  const tp2 = entry + dir * cfg.tp2R * risk;
  const cost = inst ? estimatedRoundTripCost(inst, entry) : null;
  const slPips = toPips(inst, risk);
  reasons.push(slPips !== null
    ? `Initial stop loss is ${slPips} pips away (2xATR, ${round(risk / entry * 100, 3)}% of price). It then trails ${cfg.trailAtrMultiplier}xATR (${toPips(inst, cfg.trailAtrMultiplier * a)} pips) behind the best price, so a winning trend can run past TP2; TP1/TP2 are reference milestones.`
    : `Initial stop loss is ${round(risk / entry * 100, 2)}% away (2xATR). It then trails ${cfg.trailAtrMultiplier}xATR behind the best price, so a winning trend can run past TP2; TP1/TP2 are reference milestones.`);
  if (cost) {
    reasons.push(`Estimated round-trip cost: ${cost.pips !== null ? `${cost.pips} pips / ` : ''}${cost.pct}% (${cost.basis}). Deducted from live resultR when the signal closes (Phase 2b).`);
  }
  reasons.push(`Time stop: if neither stop is hit within ${cfg.maxHoldHours}h the trade closes at market.`);
  if (!validated) reasons.push(`${base.validationLabel}.`);
  return {
    ...base, direction, score, confidence, reasons,
    entry: roundPrice(entry), stopLoss: roundPrice(stopLoss),
    takeProfit1: roundPrice(tp1), takeProfit2: roundPrice(tp2),
    trailingStop: roundPrice(stopLoss), trailDistance: round(cfg.trailAtrMultiplier * a, 8),
    riskReward1: cfg.tp1R, riskReward2: cfg.tp2R,
    stopLossPips: slPips,
    takeProfit1Pips: toPips(inst, cfg.tp1R * risk),
    takeProfit2Pips: toPips(inst, cfg.tp2R * risk),
    trailPips: toPips(inst, cfg.trailAtrMultiplier * a),
    stopLossPct: round(risk / entry * 100, 3),
    takeProfit1Pct: round(cfg.tp1R * risk / entry * 100, 3),
    takeProfit2Pct: round(cfg.tp2R * risk / entry * 100, 3),
    estimatedRoundTripCost: cost,
    costAssumptions: cost,
    indicators,
  };
}

module.exports = { analyze, completed, DEFAULTS };
