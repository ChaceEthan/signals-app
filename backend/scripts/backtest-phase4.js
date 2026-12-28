'use strict';
/**
 * Phase 4 forex/metals backtest runner.
 *
 * Data source (legal, $0): Twelve Data free "Basic" tier — the same feed
 * the live app uses. The key is read ONLY from TWELVEDATA_API_KEY in the
 * environment (Isaac's key lives in Render; the normal path is the admin endpoint in
 * the app (POST /api/admin/backtest-phase4), which runs this same code
 * on the server. This CLI is for local runs with the key in your own
 * terminal env — never paste it in chat/GitHub). Free tier = own research/paper trading only, no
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
const { WAVE1, runAll, gridSearch, buildMarkdownReport } = require('../src/backtest-report');

const CACHE = path.join(__dirname, '..', 'data-cache');
const DOCS = path.join(__dirname, '..', '..', 'docs');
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

function writeReport(report) {
  fs.mkdirSync(DOCS, { recursive: true });
  fs.writeFileSync(path.join(DOCS, 'backtest-phase4.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(DOCS, 'BACKTEST_PHASE4.md'), buildMarkdownReport(report));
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
  const grid = demo ? null : await gridSearch(instruments, dataBySymbol, calendar);
  const report = { generatedAt: new Date().toISOString(), source, perInstrument, portfolio, grid };
  writeReport(report);
  console.log(JSON.stringify({ portfolio, verdicts: Object.fromEntries(Object.entries(perInstrument).map(([k, v]) => [k, v.verdict])) }, null, 2));
  console.log('Wrote docs/BACKTEST_PHASE4.md + docs/backtest-phase4.json');
}

if (require.main === module) main().catch(e => { console.error('Phase 4 backtest failed:', e.message); process.exit(1); });
module.exports = { runAll, gridSearch, readCsvDir, WAVE1 };
