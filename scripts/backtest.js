'use strict';
/**
 * Honest backtest of the SAME v2 engine used live.
 *
 * Method (this is the method behind the README numbers):
 *  - 3 years of Binance 1h candles (+4h trend), paginated, completed only.
 *  - Time-ordered split: first 60% = tuning period, last 40% = out-of-sample.
 *    The v2 config was chosen on the tuning period only.
 *  - No lookahead: signal from candles up to candle i close (4h candles only
 *    if already closed), entry at that close, exits on later candles.
 *  - Exit = trailing stop 4xATR behind best price (updated from completed
 *    candles), initial stop 2xATR, time stop 144h. TP1/TP2 are milestones.
 *  - One open trade per symbol. Costs: 0.15% of entry price round trip
 *    (fees + slippage) subtracted from every trade, converted to R.
 *  - Past performance does NOT guarantee future results.
 *
 * Usage: node scripts/backtest.js [days] [SYMBOL,SYMBOL]
 *   e.g. node scripts/backtest.js 1095 BTCUSDT,ETHUSDT,SOLUSDT
 */
const { analyze, DEFAULTS } = require('../src/engine');
const { fetchCandlesRange } = require('../src/binance');

const COST_PCT = 0.0015;

function summarize(trades) {
  if (!trades.length) return { trades: 0, winRate: null, totalR: 0, avgR: null, maxDrawdownR: 0 };
  const totalR = trades.reduce((s, t) => s + t.netR, 0);
  let equity = 0, peak = 0, maxDrawdownR = 0;
  for (const t of trades) {
    equity += t.netR; peak = Math.max(peak, equity);
    maxDrawdownR = Math.max(maxDrawdownR, peak - equity);
  }
  const wins = trades.filter(t => t.netR > 0).length;
  return {
    trades: trades.length,
    winRate: Math.round(wins / trades.length * 1000) / 10,
    totalR: Math.round(totalR * 100) / 100,
    avgR: Math.round(totalR / trades.length * 1000) / 1000,
    maxDrawdownR: Math.round(maxDrawdownR * 100) / 100,
  };
}

function simulate(symbol, candles, higher, splitTime, period) {
  const trades = [];
  let openUntil = -1;
  let higherIdx = -1;
  for (let i = 300; i < candles.length - 1; i++) {
    while (higherIdx + 1 < higher.length && higher[higherIdx + 1].closeTime <= candles[i].closeTime) higherIdx++;
    if (i <= openUntil) continue;
    const inPeriod = period === 'tuning'
      ? candles[i].openTime >= candles[0].openTime + 10 * 86400000 && candles[i].openTime < splitTime
      : candles[i].openTime >= splitTime;
    if (!inPeriod) continue;
    const sig = analyze({
      symbol,
      candles: candles.slice(Math.max(0, i - 999), i + 1),
      higherCandles: higher.slice(Math.max(0, higherIdx - 499), higherIdx + 1),
      now: candles[i].closeTime + 1,
    });
    if (sig.direction === 'NO_TRADE') continue;
    const dir = sig.direction === 'BUY' ? 1 : -1;
    const entry = sig.entry;
    const risk = Math.abs(entry - sig.stopLoss);
    let stop = sig.stopLoss;
    let best = entry;
    let grossR = null, outcome = 'timeout';
    const maxHold = Math.min(candles.length - 1, i + DEFAULTS.maxHoldHours);
    let exitIndex = maxHold;
    for (let j = i + 1; j <= maxHold; j++) {
      const c = candles[j];
      const trail = best - dir * sig.trailDistance;
      stop = dir > 0 ? Math.max(stop, trail) : Math.min(stop, trail);
      const hitStop = dir > 0 ? c.low <= stop : c.high >= stop;
      if (hitStop) { grossR = dir * (stop - entry) / risk; outcome = 'trailing_stop'; exitIndex = j; break; }
      best = dir > 0 ? Math.max(best, c.high) : Math.min(best, c.low);
    }
    if (grossR === null) grossR = dir * (candles[maxHold].close - entry) / risk;
    const costR = COST_PCT * entry / risk;
    trades.push({
      symbol, direction: sig.direction, score: sig.score, outcome,
      grossR, netR: grossR - costR,
      at: new Date(candles[i].openTime).toISOString(),
    });
    openUntil = exitIndex;
  }
  return trades;
}

async function backtest(days = 1095, symbols = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'], fetchImpl = fetchCandlesRange) {
  const report = { days, costPctRoundTrip: COST_PCT, config: DEFAULTS, periods: {} };
  const all = { tuning: [], oos: [] };
  for (const symbol of symbols) {
    const [candles, higher] = await Promise.all([
      fetchImpl(symbol, '1h', days),
      fetchImpl(symbol, '4h', days),
    ]);
    const splitTime = candles[0].openTime + 0.6 * (candles[candles.length - 1].openTime - candles[0].openTime);
    report.from = new Date(candles[0].openTime).toISOString();
    report.to = new Date(candles[candles.length - 1].openTime).toISOString();
    report.split = new Date(splitTime).toISOString();
    for (const period of ['tuning', 'oos']) {
      const trades = simulate(symbol, candles, higher, splitTime, period);
      all[period].push(...trades);
      report.periods[period] = report.periods[period] || {};
      report.periods[period][symbol] = summarize(trades);
    }
  }
  for (const period of ['tuning', 'oos']) {
    all[period].sort((a, b) => a.at.localeCompare(b.at));
    report.periods[period].ALL = summarize(all[period]);
  }
  return report;
}

if (require.main === module) {
  const days = Number(process.argv[2] || 1095);
  const symbols = (process.argv[3] || 'BTCUSDT,ETHUSDT,SOLUSDT').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  backtest(days, symbols)
    .then(r => console.log(JSON.stringify(r, null, 2)))
    .catch(e => { console.error('Backtest failed (network?):', e.message); process.exit(1); });
}

module.exports = { backtest, simulate, summarize, COST_PCT };
