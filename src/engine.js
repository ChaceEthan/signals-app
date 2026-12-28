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

function analyze({ symbol, candles, higherCandles = [], config = {}, now = Date.now() }) {
  const cfg = { ...DEFAULTS, ...config };
  const base = {
    symbol, direction: 'NO_TRADE', score: 0, confidence: 0, reasons: [],
    entry: null, stopLoss: null, takeProfit1: null, takeProfit2: null,
    trailingStop: null, trailDistance: null, maxHoldHours: cfg.maxHoldHours,
    riskReward1: null, riskReward2: null, indicators: {},
    timeframe: '1h', createdAt: new Date(now).toISOString(),
  };
  const done = completed(candles, now);
  const higherDone = completed(higherCandles, now);
  if (done.length < 80) {
    return { ...base, reasons: ['Not enough completed 1h candle data yet (need at least 80) — no trade.'] };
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
    support: round(support), resistance: round(resistance), higherTrend,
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
    return { ...base, score, confidence, reasons, entry: round(entry), indicators };
  }

  const dir = direction === 'BUY' ? 1 : -1;
  const risk = cfg.atrMultiplier * a;
  const stopLoss = entry - dir * risk;
  const tp1 = entry + dir * cfg.tp1R * risk;
  const tp2 = entry + dir * cfg.tp2R * risk;
  reasons.push(`Initial stop loss is ${round(risk / entry * 100, 2)}% away (2xATR). It then trails ${cfg.trailAtrMultiplier}xATR behind the best price, so a winning trend can run past TP2; TP1/TP2 are reference milestones.`);
  reasons.push(`Time stop: if neither stop is hit within ${cfg.maxHoldHours}h the trade closes at market.`);
  return {
    ...base, direction, score, confidence, reasons,
    entry: round(entry), stopLoss: round(stopLoss),
    takeProfit1: round(tp1), takeProfit2: round(tp2),
    trailingStop: round(stopLoss), trailDistance: round(cfg.trailAtrMultiplier * a),
    riskReward1: cfg.tp1R, riskReward2: cfg.tp2R,
    indicators,
  };
}

module.exports = { analyze, completed, DEFAULTS };
