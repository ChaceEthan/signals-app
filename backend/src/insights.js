'use strict';
/**
 * Competitor-gap insights (DailyForex Premium feature parity, honest).
 *
 * Everything here is GENERATED from data the app already has (latest
 * scan, active paper signals, official calendar) — no copied articles,
 * no invented forecasts, no stock signals without a data licence, and
 * no payments: Premium is "coming soon / validation" until the paper
 * record, data licensing and legal review pass. Bias is an observation,
 * confluence is an indicator count, neither is a prediction.
 */
const { presentLatest } = require('./presentation');
const { lifecycleOf } = require('./lifecycle');

const DISCLAIMER = 'Market analysis for education. Bias is an observation, not a prediction. '
  + 'Confluence is an indicator count (x/7), not a probability of winning. Trading involves risk; '
  + 'past performance does not guarantee future results and no profit is guaranteed.';

function rows(latest) {
  return (Array.isArray(latest) ? latest : Object.values(latest || {}))
    .filter(Boolean).map(r => (r.confluence ? r : presentLatest(r)));
}
function biasOf(r) {
  if (r.marketBias) return r.marketBias;
  const s = r.confluence && r.confluence.score;
  return s > 0 ? 'bullish' : s < 0 ? 'bearish' : 'neutral';
}
function adxOf(r) {
  const v = r.indicators && r.indicators.adx;
  return typeof v === 'number' ? Math.round(v * 10) / 10 : null;
}
function watchState(r, activeSymbols) {
  if (activeSymbols.has(r.symbol) || r.activeSignal) return 'ACTIVE';
  if (r.status === 'WAIT_FOR_NEWS') return 'WAIT_FOR_NEWS';
  if (r.status === 'DATA_UNAVAILABLE' || r.status === 'MARKET_CLOSED') return r.status;
  const score = Math.abs((r.confluence && r.confluence.score) || 0);
  const adx = adxOf(r);
  // Near the frozen gate (5/7 + ADX 30) = watching; far = no setup.
  return score >= 4 || (score >= 3 && adx !== null && adx >= 25)
    ? 'WATCHING' : 'NO_QUALIFYING_SETUP';
}
function summariseRow(r, activeSymbols) {
  return {
    symbol: r.symbol, bias: biasOf(r),
    confluence: r.confluence ? r.confluence.label : null,
    score: r.confluence ? r.confluence.score : null,
    adx: adxOf(r), state: watchState(r, activeSymbols),
    status: r.status || null,
    // Never invent levels for a non-approved observation.
    entry: r.activeSignal ? r.activeSignal.entry : null,
    stopLoss: r.activeSignal ? (r.activeSignal.currentTrailingStop ?? r.activeSignal.stopLoss) : null,
    takeProfit1: r.activeSignal ? r.activeSignal.takeProfit1 : null,
    takeProfit2: r.activeSignal ? r.activeSignal.takeProfit2 : null,
  };
}

function buildDailySummary({ latest = [], signals = [], events = [], now = Date.now() } = {}) {
  const active = signals.filter(s => s.status === 'active');
  const activeSymbols = new Set(active.map(s => s.symbol));
  const all = rows(latest).map(r => summariseRow(r, activeSymbols));
  const counts = { bullish: 0, bearish: 0, neutral: 0 };
  for (const r of all) counts[r.bias] = (counts[r.bias] || 0) + 1;
  const dayStart = new Date(now); dayStart.setUTCHours(0, 0, 0, 0);
  const resolvedToday = signals.filter(s => s.status !== 'active'
    && (s.resolvedAt || s.closedAt) && Date.parse(s.resolvedAt || s.closedAt) >= dayStart.getTime());
  const upcoming = events.filter(e => Date.parse(e.time || e.at || 0) >= now)
    .slice(0, 5).map(e => ({ name: e.name, currency: e.currency || null, time: e.time || e.at, impact: e.impact || null }));
  return {
    generatedAt: new Date(now).toISOString(),
    title: 'Daily Market Summary',
    source: 'Generated from the latest scheduled scan, active paper signals and the official economic calendar. No extra provider budget spent.',
    biasCounts: counts,
    instrumentsScanned: all.length,
    watching: all.filter(r => r.state === 'WATCHING'),
    activeSignals: active.map(s => ({
      symbol: s.symbol, direction: s.direction, entry: s.entry,
      stopLoss: s.trailingStop ?? s.stopLoss,
      takeProfit1: s.takeProfit1, takeProfit2: s.takeProfit2,
      lifecycle: lifecycleOf(s),
      createdAt: s.createdAt || null, paper: true,
    })),
    resolvedToday: resolvedToday.map(s => ({
      symbol: s.symbol, direction: s.direction, resultR: s.resultR ?? null,
      lifecycle: lifecycleOf(s), closedAt: s.resolvedAt || s.closedAt || null,
    })),
    upcomingEvents: upcoming,
    noQualifyingSetup: all.filter(r => r.state === 'NO_QUALIFYING_SETUP').map(r => r.symbol),
    disclaimer: DISCLAIMER,
  };
}

function buildWeeklyOutlook({ latest = [], signals = [], events = [], now = Date.now() } = {}) {
  const activeSymbols = new Set(signals.filter(s => s.status === 'active').map(s => s.symbol));
  const all = rows(latest).map(r => summariseRow(r, activeSymbols));
  const weekEvents = events
    .filter(e => { const t = Date.parse(e.time || e.at || 0); return t >= now && t <= now + 7 * 864e5; })
    .map(e => ({ name: e.name, currency: e.currency || null, time: e.time || e.at, impact: e.impact || null }));
  return {
    generatedAt: new Date(now).toISOString(),
    title: 'Weekly Outlook',
    note: 'Current bias and watchlist only — this is not a forecast of next week and guarantees nothing. '
      + 'New paper signals still need the frozen gate (confluence 5/7 + ADX 30 + 4h trend) on a completed H1 candle.',
    bullish: all.filter(r => r.bias === 'bullish'),
    bearish: all.filter(r => r.bias === 'bearish'),
    neutral: all.filter(r => r.bias === 'neutral').map(r => r.symbol),
    watchlist: all.filter(r => ['WATCHING', 'ACTIVE', 'WAIT_FOR_NEWS'].includes(r.state)),
    eventsThisWeek: weekEvents,
    disclaimer: DISCLAIMER,
  };
}

const EDUCATION = [
  { id: 'risk-first', title: 'Risk first: position size before direction',
    body: 'Decide the money you can lose on one trade before looking at BUY or SELL. '
      + 'A common cap is 0.5–1% of balance per trade (never above 2% in this app). '
      + 'Lot size = risk money ÷ stop-loss distance value. If the minimum lot already risks more than your cap, skip the trade — the Small Account Guard checks this for you.' },
  { id: 'tp-sl', title: 'TP, SL and R: reading a signal honestly',
    body: 'Entry is where the paper signal opened, SL is where it is wrong, TP1/TP2 are milestones (≈1.5R / 2.5R). '
      + 'R is your risk unit: +1R means profit equal to the amount risked, −1R means the stop was hit. '
      + 'A trailing stop can lock in part of a move, but gaps and slippage mean the real fill can be worse than the level shown.' },
  { id: 'small-account', title: 'Small accounts ($5 / $10 / $100)',
    body: 'With $5–$10, one minimum-lot gold/forex trade can risk more than the whole account — use paper/demo or fractional crypto spot without leverage. '
      + 'With $100, a cent account or fractional crypto keeps 1% risk ($1) possible. No signal can promise a small account will not lose money; sizing only limits each loss.' },
  { id: 'reading-signals', title: 'Reading this app: bias, confluence, NO TRADE',
    body: 'Market bias (bullish/bearish) is an observation. Confluence x/7 counts agreeing indicators — it is not a win probability. '
      + 'An approved experimental signal additionally passed ADX ≥ 30 and the 4h trend on a completed 1h candle. '
      + 'NO TRADE and WAIT FOR NEWS are normal, honest answers; most scans produce no signal.' },
  { id: 'news', title: 'News risk: why signals pause',
    body: 'Around NFP, CPI, FOMC and other high-impact releases, spreads widen and price can jump through stops. '
      + 'This app pauses NEW signals 30 minutes before/after such events (WAIT FOR NEWS) and flags open ones. '
      + 'Forecast/actual numbers are licensed data and are never invented here.' },
  { id: 'paper-record', title: 'Why paper trading first',
    body: 'Backtests can flatter a strategy. This app runs a public forward paper record (wins and losses, costs included) '
      + 'before any paid product is considered. Until that record, data licensing and legal review pass, signals stay free, paper and unvalidated.' },
];

function premiumComparison() {
  return {
    status: 'coming_soon_validation',
    paymentsEnabled: false,
    indicativePriceUsdPerMonth: 9.90,
    priceNote: 'Premium is coming soon, focused on advanced analysis, tools and alerts. '
      + 'Payments are off for now; the indicative price is not a checkout price.',
    features: [
      { feature: 'Crypto signals (Telegram + app)', free: 'Included', premium: 'Included' },
      { feature: 'Daily Market Summary + Weekly Outlook', free: 'Included', premium: 'Included' },
      { feature: 'Education lessons + risk tools (Small Account Guard)', free: 'Included', premium: 'Included' },
      { feature: 'Transparent history incl. losses + research lab', free: 'Included', premium: 'Included' },
      { feature: 'Advanced analysis deep-dives', free: 'Not included', premium: 'Planned' },
      { feature: 'Stock signals', free: 'Not available — data licence required', premium: 'Planned only if licensed' },
      { feature: 'Priority alerts / dashboard extras', free: 'Not included', premium: 'Planned' },
      { feature: 'Remove ads', free: 'Ads may show (when enabled)', premium: 'Planned — ad-free' },
    ],
    stockSignals: {
      available: false,
      note: 'No stock signals are published: equity market data needs a display/redistribution licence we do not hold. '
        + 'This section is an honest placeholder, not a feed.',
    },
    disclaimer: DISCLAIMER,
  };
}

function buildInsights(input = {}) {
  return {
    dailySummary: buildDailySummary(input),
    weeklyOutlook: buildWeeklyOutlook(input),
    education: EDUCATION,
    premium: premiumComparison(),
  };
}

module.exports = { buildDailySummary, buildWeeklyOutlook, EDUCATION, premiumComparison, buildInsights, DISCLAIMER };
