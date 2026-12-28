'use strict';
/**
 * Walk-forward backtest of the SAME engine used live. No lookahead:
 * signal is computed from candles up to candle i close, then subsequent
 * candles are checked for TP1 vs SL. If both are inside one candle, it
 * counts as a LOSS (conservative — we cannot know which came first).
 * Past performance does NOT guarantee future results.
 *
 * Usage: node scripts/backtest.js [SYMBOL] [15m candle limit]
 */
const { analyze } = require('../src/engine');
const { fetchCandles } = require('../src/binance');

async function backtest(symbol = 'BTCUSDT', limit = 1000, fetchImpl = fetchCandles) {
  const candles = await fetchImpl(symbol, '15m', limit);
  const higher = await fetchImpl(symbol, '1h', 1000);
  const trades = [];
  let openUntil = -1;
  for (let i = 60; i < candles.length - 1; i++) {
    if (i <= openUntil) continue; // one trade at a time per symbol
    const slice = candles.slice(0, i + 1);
    const higherSlice = higher.filter(c => c.openTime <= candles[i].openTime);
    const sig = analyze({ symbol, candles: slice, higherCandles: higherSlice });
    if (sig.direction === 'NO_TRADE') continue;
    const buy = sig.direction === 'BUY';
    const risk = Math.abs(sig.entry - sig.stopLoss);
    let resultR = null, exitIndex = null, outcome = 'timeout';
    const maxHold = Math.min(candles.length - 1, i + 96); // 24h of 15m candles
    for (let j = i + 1; j <= maxHold; j++) {
      const c = candles[j];
      const hitSl = buy ? c.low <= sig.stopLoss : c.high >= sig.stopLoss;
      const hitTp = buy ? c.high >= sig.takeProfit1 : c.low <= sig.takeProfit1;
      if (hitSl) { resultR = -1; outcome = 'sl'; exitIndex = j; break; } // ambiguous same-candle = loss
      if (hitTp) { resultR = sig.riskReward1; outcome = 'tp1'; exitIndex = j; break; }
    }
    if (resultR === null) {
      exitIndex = maxHold;
      resultR = (buy ? 1 : -1) * (candles[maxHold].close - sig.entry) / risk;
    }
    trades.push({ symbol, direction: sig.direction, entry: sig.entry, stopLoss: sig.stopLoss, takeProfit1: sig.takeProfit1, score: sig.score, outcome, resultR: Math.round(resultR * 100) / 100, at: new Date(candles[i].openTime).toISOString() });
    openUntil = exitIndex;
  }
  const wins = trades.filter(t => t.resultR > 0).length;
  const totalR = trades.reduce((s, t) => s + t.resultR, 0);
  let peak = 0, equity = 0, maxDrawdownR = 0;
  for (const t of trades) { equity += t.resultR; peak = Math.max(peak, equity); maxDrawdownR = Math.max(maxDrawdownR, peak - equity); }
  return {
    symbol, candles: candles.length,
    from: candles.length ? new Date(candles[0].openTime).toISOString() : null,
    to: candles.length ? new Date(candles[candles.length - 1].openTime).toISOString() : null,
    trades: trades.length, wins, losses: trades.length - wins,
    winRate: trades.length ? Math.round(wins / trades.length * 1000) / 10 : null,
    totalR: Math.round(totalR * 100) / 100,
    avgR: trades.length ? Math.round(totalR / trades.length * 100) / 100 : null,
    maxDrawdownR: Math.round(maxDrawdownR * 100) / 100,
    detail: trades,
  };
}

if (require.main === module) {
  const symbol = (process.argv[2] || 'BTCUSDT').toUpperCase();
  const limit = Number(process.argv[3] || 1000);
  backtest(symbol, limit)
    .then(r => { const { detail, ...summary } = r; console.log(JSON.stringify(summary, null, 2)); console.log('Last trades:', JSON.stringify(detail.slice(-5), null, 2)); })
    .catch(e => { console.error('Backtest failed (network?):', e.message); process.exit(1); });
}

module.exports = { backtest };
