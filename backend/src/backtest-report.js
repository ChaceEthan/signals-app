'use strict';
/**
 * Shared Phase 4 report building — used by BOTH the CLI script
 * (scripts/backtest-phase4.js) and the admin endpoint job runner
 * (src/backtest-job.js) so the numbers Isaac sees in the app are produced
 * by exactly the same code as the committed docs report.
 */
const B = require('./backtest4');

const WAVE1 = ['EUR/USD', 'GBP/USD', 'USD/JPY', 'USD/CHF', 'USD/CAD', 'AUD/USD', 'NZD/USD', 'XAU/USD'];
const PERIODS = ['train', 'validation', 'test'];
const yieldNow = () => new Promise(r => setImmediate(r));

/** One instrument, live default config. Returns {result, tradesByPeriod}. */
function analyzeInstrument(inst, candles, calendar) {
  if (!candles || candles.length < 1000) {
    return {
      result: { data: candles ? `${candles.length} bars (too few)` : 'NO DATA', verdict: 'insufficient data' },
      tradesByPeriod: { train: [], validation: [], test: [] },
    };
  }
  const { trades, splits, newsBlocked } = B.simulateInstrument(inst, candles, { calendar });
  const byPeriod = {};
  const tradesByPeriod = {};
  for (const period of PERIODS) {
    tradesByPeriod[period] = trades.filter(t => t.period === period);
    byPeriod[period] = B.summarize(tradesByPeriod[period]);
  }
  const cost2x = B.simulateInstrument(inst, candles, { calendar, costMultiplier: 2 }).trades;
  return {
    tradesByPeriod,
    result: {
      bars: candles.length,
      from: new Date(candles[0].openTime).toISOString(),
      to: new Date(candles[candles.length - 1].openTime).toISOString(),
      splitTrainEnd: new Date(splits.trainEnd).toISOString(),
      splitValidationEnd: new Date(splits.validationEnd).toISOString(),
      newsBlockedEntries: newsBlocked,
      buyHoldPct: Math.round((candles[candles.length - 1].close / candles[0].close - 1) * 10000) / 100,
      ...byPeriod,
      testCost2x: B.summarize(cost2x.filter(t => t.period === 'test')),
      testByDirection: B.breakdown(trades.filter(t => t.period === 'test'), 'direction'),
      testBySession: B.breakdown(trades.filter(t => t.period === 'test'), 'session'),
      byYear: B.breakdown(trades, 'year'),
      verdict: B.verdict(byPeriod.test),
    },
  };
}

/** Async twin of analyzeInstrument: yields between simulation chunks so
 * the admin job on Render free keeps API/polling responsive and can
 * heartbeat progress. Identical numbers (same generator core). */
async function analyzeInstrumentAsync(inst, candles, calendar, { onChunk = null } = {}) {
  if (!candles || candles.length < 1000) return analyzeInstrument(inst, candles, calendar);
  const { trades, splits, newsBlocked } = await B.simulateInstrumentAsync(inst, candles, { calendar }, { onChunk });
  const byPeriod = {};
  const tradesByPeriod = {};
  for (const period of PERIODS) {
    tradesByPeriod[period] = trades.filter(t => t.period === period);
    byPeriod[period] = B.summarize(tradesByPeriod[period]);
  }
  const cost2x = (await B.simulateInstrumentAsync(inst, candles, { calendar, costMultiplier: 2 }, { onChunk })).trades;
  return {
    tradesByPeriod,
    result: {
      bars: candles.length,
      from: new Date(candles[0].openTime).toISOString(),
      to: new Date(candles[candles.length - 1].openTime).toISOString(),
      splitTrainEnd: new Date(splits.trainEnd).toISOString(),
      splitValidationEnd: new Date(splits.validationEnd).toISOString(),
      newsBlockedEntries: newsBlocked,
      buyHoldPct: Math.round((candles[candles.length - 1].close / candles[0].close - 1) * 10000) / 100,
      ...byPeriod,
      testCost2x: B.summarize(cost2x.filter(t => t.period === 'test')),
      testByDirection: B.breakdown(trades.filter(t => t.period === 'test'), 'direction'),
      testBySession: B.breakdown(trades.filter(t => t.period === 'test'), 'session'),
      byYear: B.breakdown(trades, 'year'),
      verdict: B.verdict(byPeriod.test),
    },
  };
}

function portfolioFrom(tradesByPeriodList) {
  const portfolio = { train: [], validation: [], test: [] };
  for (const t of tradesByPeriodList) {
    for (const period of PERIODS) portfolio[period].push(...(t[period] || []));
  }
  return Object.fromEntries(PERIODS.map(p => [p, B.summarize(portfolio[p])]));
}

function runAll(instruments, dataBySymbol, calendar) {
  const perInstrument = {};
  const tradesList = [];
  for (const inst of instruments) {
    const { result, tradesByPeriod } = analyzeInstrument(inst, dataBySymbol[inst.symbol], calendar);
    perInstrument[inst.symbol] = result;
    tradesList.push(tradesByPeriod);
  }
  return { perInstrument, portfolio: portfolioFrom(tradesList) };
}

/**
 * Parameter grid, chosen on TRAIN only. Async + yielding between
 * instrument/config chunks so the admin job on Render free does not block
 * the event loop (live scans/API) for minutes at a time.
 */
async function gridSearch(instruments, dataBySymbol, calendar, { onProgress = null, yieldFn = yieldNow } = {}) {
  const usable = instruments.filter(i => dataBySymbol[i.symbol] && dataBySymbol[i.symbol].length >= 1000);
  if (!usable.length) return null;
  const results = [];
  for (let ci = 0; ci < B.CONFIG_GRID.length; ci++) {
    const config = B.CONFIG_GRID[ci];
    const trainTrades = [];
    for (const inst of usable) {
      trainTrades.push(...(await B.simulateInstrumentAsync(inst, dataBySymbol[inst.symbol], { calendar, config }))
        .trades.filter(t => t.period === 'train'));
      if (onProgress) onProgress({ phase: 'grid', configIndex: ci + 1, configTotal: B.CONFIG_GRID.length, instrument: inst.symbol });
      await yieldFn();
    }
    results.push({ config, train: B.summarize(trainTrades) });
    if (onProgress) onProgress({ phase: 'grid', configIndex: ci + 1, configTotal: B.CONFIG_GRID.length });
  }
  results.sort((a, b) => (b.train.expectancyR ?? -99) - (a.train.expectancyR ?? -99));
  const best = results[0];
  if (!best || best.train.trades < 30) return { note: 'grid skipped: <30 train trades', results };
  const evalPeriods = {};
  for (const period of ['validation', 'test']) {
    const trades = [];
    for (const inst of usable) {
      trades.push(...(await B.simulateInstrumentAsync(inst, dataBySymbol[inst.symbol], { calendar, config: best.config }))
        .trades.filter(t => t.period === period));
      await yieldFn();
    }
    evalPeriods[period] = B.summarize(trades);
  }
  return { chosenOnTrainOnly: best.config, train: best.train, ...evalPeriods, allTrainResults: results };
}

const fmt = s => !s || !s.trades ? '—' :
  `${s.trades} trades, win ${s.winRate}%, exp ${s.expectancyR}R, PF ${s.profitFactor}, total ${s.totalR}R, maxDD ${s.maxDrawdownR}R, CI95 [${s.ci95 ? `${s.ci95.low}, ${s.ci95.high}` : 'n/a'}]`;

function buildMarkdownReport(report) {
  const L = [];
  L.push('# Phase 4 — Forex/Metals Backtests', '');
  L.push(`Generated ${report.generatedAt} · source: ${report.source} · engine v2 live config (threshold 5/7, ADX>=30, SL 2xATR, trail 4xATR) unless stated.`);
  L.push('');
  L.push('## Methodology (honest limits)');
  L.push('- Same `src/engine.js` as live; completed H1 candles, H4 derived locally (full buckets only); entry at NEXT candle open.');
  L.push('- Chronological 50/25/25 train/validation/untouched-test. Parameter grid chosen on train only.');
  L.push('- Costs: config spread+slippage per instrument (mid-price data, no bid/ask) + adverse swap assumption 0.5 pips/night forex, 1.0 gold; 2x-cost sensitivity shown.');
  L.push('- Gap-through-stop exits at worse open; SL checked before TP/trail move on same candle; one open trade per instrument; 4h cooldown.');
  L.push('- News windows applied only where Phase 3 calendar history exists (seeded Dec 2026–2027); earlier periods are news-unfiltered — live trading has protection the backtest mostly lacks, direction of bias unknown.');
  L.push('- Past performance does not guarantee future results. Small samples = wide CIs; verdicts require >=30 test trades.');
  L.push('');
  L.push('## Per-instrument (live default config)');
  L.push('');
  L.push('| Instrument | Bars / range | Train | Validation | Test (untouched) | Test @2x cost | Buy&hold | Verdict |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const [sym, r] of Object.entries(report.perInstrument)) {
    if (!r.bars) { L.push(`| ${sym} | ${r.data} | — | — | — | — | — | ${r.verdict} |`); continue; }
    L.push(`| ${sym} | ${r.bars} (${r.from.slice(0, 10)}→${r.to.slice(0, 10)}) | ${fmt(r.train)} | ${fmt(r.validation)} | ${fmt(r.test)} | ${fmt(r.testCost2x)} | ${r.buyHoldPct}% | **${r.verdict}** |`);
  }
  L.push('');
  L.push('## Portfolio (all instruments with data, live default)');
  for (const p of PERIODS) L.push(`- ${p}: ${fmt(report.portfolio[p])}`);
  L.push('');
  if (report.grid) {
    L.push('## Parameter grid (chosen on train only)');
    if (report.grid.chosenOnTrainOnly) {
      L.push(`- Chosen: ${JSON.stringify(report.grid.chosenOnTrainOnly)} — train ${fmt(report.grid.train)}`);
      L.push(`- Validation: ${fmt(report.grid.validation)} · Test: ${fmt(report.grid.test)}`);
      L.push('- Recommendation rule: adopt only if validation AND test agree with train; otherwise keep live default. See verdict in PR discussion.');
    } else L.push(`- ${report.grid.note}`);
    L.push('');
  }
  L.push('## Breakdowns (test period, per instrument)');
  for (const [sym, r] of Object.entries(report.perInstrument)) {
    if (!r.bars) continue;
    L.push(`### ${sym}`);
    L.push(`- By direction: ${Object.entries(r.testByDirection).map(([k, v]) => `${k}: ${fmt(v)}`).join(' · ') || '—'}`);
    L.push(`- By session: ${Object.entries(r.testBySession).map(([k, v]) => `${k}: ${fmt(v)}`).join(' · ') || '—'}`);
    L.push(`- By year (all periods): ${Object.entries(r.byYear).map(([k, v]) => `${k}: ${fmt(v)}`).join(' · ') || '—'}`);
    L.push(`- News-blocked entries in covered calendar range: ${r.newsBlockedEntries}`);
  }
  L.push('');
  L.push('## Recommendation');
  L.push('- Instruments with NO DATA or <30 test trades: verdict is insufficient data — keep paper/unvalidated, do not enable crosses/XAG, do not sell signals.');
  L.push('- Disable an instrument only on a full-data no-edge verdict; a preliminary/demo run must not drive live config changes.');
  L.push('- Full validation requires the 3-year run with the account key (32 credits). Until then Phase 4 is NOT complete.');
  L.push('');
  L.push('## Reproduce');
  L.push('In the app: Admin section at the bottom of the home page → enter ADMIN_TOKEN (the one you invented, stored only in Render env) → Run Phase 4 backtest. The key never leaves Render.');
  L.push('Or locally, with the key only in your own terminal env:');
  L.push('```');
  L.push('cd backend');
  L.push('TWELVEDATA_API_KEY=<your key, env only> node scripts/backtest-phase4.js --years 3');
  L.push('# or import manually exported personal-research CSVs:');
  L.push('node scripts/backtest-phase4.js --csv-dir ./my-csv');
  L.push('```');
  L.push('Data caches in `backend/data-cache/` (gitignored). Never commit market data or keys.');
  return L.join('\n') + '\n';
}

module.exports = { WAVE1, PERIODS, analyzeInstrument, analyzeInstrumentAsync, portfolioFrom, runAll, gridSearch, buildMarkdownReport, fmt };
