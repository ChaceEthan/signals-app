'use strict';
/**
 * Signal engine — estimates DIRECTION PROBABILITY from confluence of indicators.
 * It does NOT know the future and NEVER guarantees profit. When indicators do
 * not agree strongly enough it returns NO_TRADE (most of the time). That
 * honesty is the product: users see wins AND losses in the public history.
 */
const { lastEma, rsi, macd, atr, swingLevels } = require('./indicators');

const DEFAULTS = { threshold: 4, maxScore: 7, atrMultiplier: 1.5, tp1R: 1.5, tp2R: 2.5 };

function round(n, d = 6) {
  if (n === null || n === undefined || !Number.isFinite(n)) return null;
  const p = 10 ** d;
  return Math.round(n * p) / p;
}

function analyze({ symbol, candles, higherCandles = [], config = {} }) {
  const cfg = { ...DEFAULTS, ...config };
  const base = { symbol, direction: 'NO_TRADE', score: 0, confidence: 0, reasons: [], entry: null, stopLoss: null, takeProfit1: null, takeProfit2: null, riskReward1: null, riskReward2: null, indicators: {}, createdAt: new Date().toISOString() };
  if (!Array.isArray(candles) || candles.length < 60) {
    return { ...base, reasons: ['Not enough candle data yet (need at least 60 candles) — no trade.'] };
  }
  const closes = candles.map(c => c.close);
  const entry = closes[closes.length - 1];
  const emaFast = lastEma(closes, 20);
  const emaSlow = lastEma(closes, 50);
  const r = rsi(closes, 14);
  const m = macd(closes);
  const a = atr(candles, 14);
  const { support, resistance } = swingLevels(candles, 40);

  let score = 0;
  const reasons = [];

  // 1) 15m trend (EMA20 vs EMA50) — weight 2
  if (emaFast > emaSlow) { score += 2; reasons.push('15m trend is up: EMA20 is above EMA50 (isoko riri kuzamuka).'); }
  else if (emaFast < emaSlow) { score -= 2; reasons.push('15m trend is down: EMA20 is below EMA50 (isoko riri kumanuka).'); }

  // 2) Price position vs EMA20 — weight 1
  if (entry > emaFast) { score += 1; reasons.push('Price is above EMA20, buyers are in control short-term.'); }
  else if (entry < emaFast) { score -= 1; reasons.push('Price is below EMA20, sellers are in control short-term.'); }

  // 3) MACD momentum — weight 1
  if (m && m.histogram > 0) { score += 1; reasons.push('MACD histogram is positive: upward momentum.'); }
  else if (m && m.histogram < 0) { score -= 1; reasons.push('MACD histogram is negative: downward momentum.'); }

  // 4) RSI zone — weight 1, extremes warn of exhaustion instead of chasing
  if (r !== null) {
    if (r >= 55 && r <= 72) { score += 1; reasons.push(`RSI is ${r.toFixed(0)}: healthy bullish zone, not yet overbought.`); }
    else if (r >= 28 && r <= 45) { score -= 1; reasons.push(`RSI is ${r.toFixed(0)}: bearish zone, not yet oversold.`); }
    else if (r > 72) { score -= 1; reasons.push(`RSI is ${r.toFixed(0)}: overbought, buying here is risky (caution).`); }
    else if (r < 28) { score += 1; reasons.push(`RSI is ${r.toFixed(0)}: oversold, selling here is risky (caution).`); }
    else reasons.push(`RSI is ${r.toFixed(0)}: neutral zone, no edge.`);
  }

  // 5) Higher timeframe (1h) trend filter — weight 2
  let higherTrend = 'unknown';
  if (Array.isArray(higherCandles) && higherCandles.length >= 50) {
    const hc = higherCandles.map(c => c.close);
    const hf = lastEma(hc, 20), hs = lastEma(hc, 50);
    if (hf > hs) { score += 2; higherTrend = 'up'; reasons.push('1h trend agrees: EMA20 above EMA50 on the higher timeframe.'); }
    else if (hf < hs) { score -= 2; higherTrend = 'down'; reasons.push('1h trend is down: EMA20 below EMA50 on the higher timeframe.'); }
  } else {
    reasons.push('1h trend data unavailable, score is weaker.');
  }

  const confidence = Math.min(100, Math.round(Math.abs(score) / cfg.maxScore * 100));
  const indicators = {
    ema20: round(emaFast), ema50: round(emaSlow), rsi: r === null ? null : round(r, 1),
    macdHistogram: m ? round(m.histogram) : null, atr: round(a),
    support: round(support), resistance: round(resistance), higherTrend,
  };

  let direction = 'NO_TRADE';
  if (score >= cfg.threshold) direction = 'BUY';
  else if (score <= -cfg.threshold) direction = 'SELL';

  if (direction === 'NO_TRADE' || !a || a <= 0) {
    if (direction !== 'NO_TRADE') reasons.push('Volatility (ATR) unavailable, so no safe stop loss — no trade.');
    else reasons.push(`Confluence score ${score}/${cfg.maxScore} is below the ±${cfg.threshold} threshold — indicators do not agree enough. NO TRADE is the honest answer.`);
    return { ...base, score, confidence, reasons, entry: round(entry), indicators };
  }

  // Stop loss: ATR distance, widened to just beyond swing structure if that
  // structure is close (within 2.5 ATR); never tighter than 1 ATR.
  let risk = cfg.atrMultiplier * a;
  if (direction === 'BUY' && support !== null && support < entry) {
    const swingRisk = entry - (support - 0.1 * a);
    if (swingRisk > risk && swingRisk <= 2.5 * a) risk = swingRisk;
  }
  if (direction === 'SELL' && resistance !== null && resistance > entry) {
    const swingRisk = (resistance + 0.1 * a) - entry;
    if (swingRisk > risk && swingRisk <= 2.5 * a) risk = swingRisk;
  }
  const dir = direction === 'BUY' ? 1 : -1;
  const stopLoss = entry - dir * risk;
  let tp1 = entry + dir * cfg.tp1R * risk;
  let tp2 = entry + dir * cfg.tp2R * risk;

  // Cap targets at real structure when it sits before the R target but still
  // pays at least 0.8R — price often stalls at support/resistance.
  const barrier = direction === 'BUY' ? resistance : support;
  if (barrier !== null) {
    const barrierR = dir * (barrier - entry) / risk;
    if (barrierR >= 0.8 && barrierR < cfg.tp1R) {
      tp1 = barrier - dir * 0.05 * a;
      reasons.push(`TP1 capped just before ${direction === 'BUY' ? 'resistance' : 'support'} at ${round(barrier)}.`);
    } else if (barrierR >= cfg.tp1R && barrierR < cfg.tp2R) {
      tp2 = barrier - dir * 0.05 * a;
      reasons.push(`TP2 capped just before ${direction === 'BUY' ? 'resistance' : 'support'} at ${round(barrier)}.`);
    }
  }
  if (dir * (tp2 - tp1) <= 0) tp2 = tp1 + dir * 0.5 * risk;

  reasons.push(`Stop loss is ${round(risk / entry * 100, 2)}% away (ATR + swing structure). If price reaches it, the idea is wrong — accept the loss.`);
  return {
    ...base, direction, score, confidence, reasons,
    entry: round(entry), stopLoss: round(stopLoss),
    takeProfit1: round(tp1), takeProfit2: round(tp2),
    riskReward1: round(Math.abs(tp1 - entry) / risk, 2),
    riskReward2: round(Math.abs(tp2 - entry) / risk, 2),
    indicators,
  };
}

module.exports = { analyze, DEFAULTS };
