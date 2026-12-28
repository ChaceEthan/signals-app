'use strict';
/**
 * Phase 4 forex/metals backtest runner.
 *
 * Data source (legal, $0): Twelve Data free "Basic" tier — the same feed
 * the live app uses. The key is read ONLY from TWELVEDATA_API_KEY in the
 * environment (Isaac's key lives in Render; run this in the Render shell
 * or locally with the key in your own terminal env — never paste it in
 * chat/GitHub). Free tier = own research/paper trading only, no
 * redistribution of data or derived signals (see GAP_ANALYSIS licensing).
 * Alternatives researched and rejected for automated use: Dukascopy
 * (terms: personal non-commercial, no bots/databases — manual export for
 * personal research only, importable via --csv-dir), HistData (no licence
 * published, bulk access is the paid product), Stooq (personal use only,
 * CSV gated, free data ends 2027-01-01).
 *
 * Usage:
 *   TWELVEDATA_API_KEY=... node scripts/backtest-phase4.js [--years 3]
 *   node scripts/backtest-phase4.js --csv-dir ./my-csv   # SYMBOL.csv files
 *   node scripts/backtest-phase4.js --demo-eurusd        # 1 trial request
 *
 * Candles cache in backend/data-cache/ (gitignored — never commit data).
 * Writes docs/BACKTEST_PHASE4.md + docs/backtest-phase4.json.
 * Credit math: 5000 bars/request, ~18,750 H1 bars = 3y forex => 4 credits
 * per instrument, 32 for wave-1 forex+gold. Paced under 8 credits/minute.
 */
const fs = require('fs');
const path = require('path');
const { loadInstruments } = require('../src/instruments');
const { parseTimeSeries } = require('../src/twelvedata');
const { loadCalendar } = require('../src/calendar');
const B = require('../src/backtest4');

const CACHE = path.join(__dirname, '..', 'data-cache');
const DOCS = path.join(__dirname, '..', '..', 'docs');
const WAVE1 = ['EUR/USD', 'GBP/USD', 'USD/JPY', 'USD/CHF', 'USD/CAD', 'AUD/USD', 'NZD/USD', 'XAU/USD'];
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchTwelve(symbol, years, apiKey, maxPages = Infinity) {
  const cacheFile = path.join(CACHE, `${symbol.replace('/', '')}-${years}y.json`);
  if (fs.existsSync(cacheFile)) return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  const target = Date.now() - years * 365.25 * 24 * 3600000;
  let endDate = null, all = [], credits = 0;
  while (true) {
    const q = new URLSearchParams({ symbol, interval: '1h', outputsize: '5000', timezone: 'UTC', apikey: apiKey });
    if (endDate) q.set('end_date', endDate);
    const res = await fetch(`https://api.twelvedata.com/time_series?${q}`);
    const json = await res.json();
    credits++;
    const candles = parseTimeSeries(json); // throws on error payload, no key in message
    if (!candles.length) break;
    all = candles.concat(all);
    if (candles[0].openTime <= target || candles.length < 5000 || credits >= maxPages) break;
    endDate = new Date(candles[0].openTime - 3600000).toISOString().slice(0, 19).replace('T', ' ');
    await sleep(8000); // stay under 8 credits/minute
  }
  const seen = new Map(all.map(c => [c.openTime, c]));
  const out = [...seen.values()].filter(c => c.openTime >= target).sort((a, b) => a.openTime - b.openTime);
  fs.mkdirSync(CACHE, { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(out));
  console.log(`${symbol}: ${out.length} bars, ${credits} credits`);
  return out;
}

function readCsvDir(dir, symbol) {
  const file = path.join(dir, `${symbol.replace('/', '')}.csv`);
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
  const head = lines[0].toLowerCase();
  const hasHeader = /date|time/.test(head);
  const candles = [];
  for (const line of lines.slice(hasHeader ? 1 : 0)) {
    const p = line.split(/[,;\t]/).map(s => s.trim());
    if (p.length < 5) continue;
    const t = Date.parse(p[0].includes('T') || p[0].includes('-') ? p[0] : p[0].replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'));
    const [open, high, low, close] = p.slice(1, 5).map(Number);
    if (!Number.isFinite(t) || ![open, high, low, close].every(Number.isFinite)) continue;
    candles.push({ openTime: t, open, high, low, close, closeTime: t + 3599999 });
  }
  return candles.sort((a, b) => a.openTime - b.openTime);
}

function runAll(instruments, dataBySymbol, calendar) {
  const perInstrument = {};
  const portfolio = { train: [], validation: [], test: [] };
  for (const inst of instruments) {
    const candles = dataBySymbol[inst.symbol];
    if (!candles || candles.length < 1000) {
      perInstrument[inst.symbol] = { data: candles ? `${candles.length} bars (too few)` : 'NO DATA', verdict: 'insufficient data' };
      continue;
    }
    const { trades, splits, newsBlocked } = B.simulateInstrument(inst, candles, { calendar });
    const byPeriod = {};
    for (const period of ['train', 'validation', 'test']) {
      byPeriod[period] = B.summarize(trades.filter(t => t.period === period));
      portfolio[period].push(...trades.filter(t => t.period === period));
    }
    const cost2x = B.simulateInstrument(inst, candles, { calendar, costMultiplier: 2 }).trades;
    perInstrument[inst.symbol] = {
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
    };
  }
  return { perInstrument, portfolio: Object.fromEntries(Object.entries(portfolio).map(([k, v]) => [k, B.summarize(v)])) };
}

function gridSearch(instruments, dataBySymbol, calendar) {
  // Train-only selection. Skipped (honestly) when data is too thin.
  const usable = instruments.filter(i => dataBySymbol[i.symbol] && dataBySymbol[i.symbol].length >= 1000);
  if (!usable.length) return null;
  const results = [];
  for (const config of B.CONFIG_GRID) {
    let trainTrades = [];
    for (const inst of usable) {
      trainTrades.push(...B.simulateInstrument(inst, dataBySymbol[inst.symbol], { calendar, config }).trades.filter(t => t.period === 'train'));
    }
    const s = B.summarize(trainTrades);
    results.push({ config, train: s });
  }
  results.sort((a, b) => (b.train.expectancyR ?? -99) - (a.train.expectancyR ?? -99));
  const best = results[0];
  if (!best || best.train.trades < 30) return { note: 'grid skipped: <30 train trades', results };
  const evalPeriods = {};
  for (const period of ['validation', 'test']) {
    let trades = [];
    for (const inst of usable) {
      trades.push(...B.simulateInstrument(inst, dataBySymbol[inst.symbol], { calendar, config: best.config }).trades.filter(t => t.period === period));
    }
    evalPeriods[period] = B.summarize(trades);
  }
  return { chosenOnTrainOnly: best.config, train: best.train, ...evalPeriods, allTrainResults: results };
}

const fmt = s => !s || !s.trades ? '—' :
  `${s.trades} trades, win ${s.winRate}%, exp ${s.expectancyR}R, PF ${s.profitFactor}, total ${s.totalR}R, maxDD ${s.maxDrawdownR}R, CI95 [${s.ci95 ? `${s.ci95.low}, ${s.ci95.high}` : 'n/a'}]`;

function writeReport(report) {
  fs.mkdirSync(DOCS, { recursive: true });
  fs.writeFileSync(path.join(DOCS, 'backtest-phase4.json'), JSON.stringify(report, null, 2));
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
  for (const p of ['train', 'validation', 'test']) L.push(`- ${p}: ${fmt(report.portfolio[p])}`);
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
  L.push('- Full validation requires the 3-year run with the account key (32 credits) — see Reproduce. Until then Phase 4 is NOT complete.');
  L.push('');
  L.push('## Reproduce');
  L.push('```');
  L.push('cd backend');
  L.push('TWELVEDATA_API_KEY=<your key, env only> node scripts/backtest-phase4.js --years 3');
  L.push('# or import manually exported personal-research CSVs:');
  L.push('node scripts/backtest-phase4.js --csv-dir ./my-csv');
  L.push('```');
  L.push('Data caches in `backend/data-cache/` (gitignored). Never commit market data or keys.');
  fs.writeFileSync(path.join(DOCS, 'BACKTEST_PHASE4.md'), L.join('\n') + '\n');
}

async function main() {
  const args = process.argv.slice(2);
  const years = Number((args.find(a => a.startsWith('--years=')) || '--years=3').split('=')[1]) || 3;
  const csvDir = (args.find(a => a.startsWith('--csv-dir=')) || '').split('=')[1];
  const demo = args.includes('--demo-eurusd');
  const instruments = loadInstruments({}).filter(i => WAVE1.includes(i.symbol));
  const dataBySymbol = {};
  let source;
  if (csvDir) {
    source = `CSV import from ${csvDir} (user-supplied personal-research export)`;
    for (const inst of instruments) dataBySymbol[inst.symbol] = readCsvDir(csvDir, inst.symbol);
  } else if (demo) {
    source = 'Twelve Data demo trial symbol EUR/USD, single 5000-bar request (preliminary smoke run only — NOT a validation)';
    dataBySymbol['EUR/USD'] = await fetchTwelve('EUR/USD', 1, 'demo', 1);
  } else {
    const key = process.env.TWELVEDATA_API_KEY;
    if (!key) {
      console.error('Set TWELVEDATA_API_KEY in env (Render shell or your terminal). Never paste it in chat/GitHub.');
      console.error('Or use --csv-dir=<dir> with manually exported CSVs, or --demo-eurusd for a smoke run.');
      process.exit(2);
    }
    source = `Twelve Data free Basic, H1, ${years} years (own research only)`;
    for (const inst of instruments) {
      dataBySymbol[inst.symbol] = await fetchTwelve(inst.providers.twelvedata, years, key);
      await sleep(8000);
    }
  }
  let calendar = null;
  try { calendar = loadCalendar({}); } catch (e) { console.error('calendar unavailable:', e.message); }
  const { perInstrument, portfolio } = runAll(instruments, dataBySymbol, calendar);
  const grid = demo ? null : gridSearch(instruments, dataBySymbol, calendar);
  const report = { generatedAt: new Date().toISOString(), source, perInstrument, portfolio, grid };
  writeReport(report);
  console.log(JSON.stringify({ portfolio, verdicts: Object.fromEntries(Object.entries(perInstrument).map(([k, v]) => [k, v.verdict])) }, null, 2));
  console.log('Wrote docs/BACKTEST_PHASE4.md + docs/backtest-phase4.json');
}

if (require.main === module) main().catch(e => { console.error('Phase 4 backtest failed:', e.message); process.exit(1); });
module.exports = { runAll, gridSearch, readCsvDir, WAVE1 };
