'use strict';
/**
 * Phase 4b — evidence-based algorithm improvement research.
 *
 * Why this exists: the Phase 4 three-year backtest (untouched test period)
 * showed the live v2 trend engine has NO demonstrated edge on forex majors
 * (all seven negative expectancy; USD/JPY and NZD/USD CI below zero) and is
 * roughly breakeven/inconclusive on gold (XAU/USD +0.024R, CI spans zero).
 * Phase 4b asks whether a SMALL, pre-registered set of changes does better
 * — without data-mining until something looks good.
 *
 * Anti-overfitting rules baked in:
 *  - The variant list below is fixed in code BEFORE any Phase 4b run and
 *    documented in docs/BACKTEST_PHASE4B.md. Adding variants after seeing
 *    results invalidates the test period; a new hypothesis needs a new
 *    untouched period (future paper trading) to confirm.
 *  - Selection (which candidate is "the" Phase 4b hypothesis) uses
 *    train+validation pooled expectancy ONLY. The test period is reported
 *    once per variant; only the selected candidate can be promoted, other
 *    variants' test numbers are exploratory.
 *  - Promotion gate (defined upfront, see PROMOTION_GATE): pooled test
 *    trades >= 50, test expectancy > 0, bootstrap CI95 lower bound > -0.05R,
 *    AND train+validation expectancy > 0. Anything else = no promotion.
 *  - Multiple testing: 7 candidates are compared, so a Bonferroni-adjusted
 *    CI (alpha 0.05/7) is reported next to the plain CI95. The gate uses
 *    the plain CI as pre-registered; the adjusted CI is the honest caution.
 *  - Same exits, costs, cooldown, news windows and 50/25/25 chronological
 *    split as Phase 4 for every variant, so variants differ only in the
 *    one thing each hypothesis names.
 *  - NOTHING here changes live signal config. Even a promoted variant is
 *    only a candidate for Isaac's explicit decision + paper-trading period.
 */
const B = require('./backtest4');
const { rsi, atr, adx, lastEma } = require('./indicators');
const { WAVE1, fmt } = require('./backtest-report');

const MAJORS = WAVE1.filter(s => s !== 'XAU/USD');
const PERIODS = ['train', 'validation', 'test'];

const PROMOTION_GATE = {
  minPooledTestTrades: 50,
  minTestExpectancyR: 0,        // strictly greater than this
  minTestCi95LowR: -0.05,       // strictly greater than this
  requireTrainValidationPositive: true,
};

/**
 * Mean-reversion signal for ranging majors (variant V6). Documented rules,
 * fixed before running:
 *  - Regime: ADX(14) < 25 (sideways/weak trend; trend engine's worst bucket in v1/v2
 *    diagnosis was chop, which is exactly where fading extremes belongs.
 *    Thresholds were sanity-checked on synthetic ranging data BEFORE any
 *    real run: ADX<20+RSI30+1.5ATR almost never co-occur (the extreme move
 *    itself lifts ADX), which would guarantee an insufficient-data verdict
 *    rather than test the hypothesis.)
 *  - Stretch: close at least 1.0xATR(14) away from EMA50.
 *  - Extreme: RSI(14) <= 35 (oversold -> BUY) or >= 65 (overbought -> SELL),
 *    and the stretch must agree with the extreme (below mean + oversold).
 *  - Risk: initial stop 1.5xATR, trailing stop 2xATR (mean reversion should
 *    snap back quickly or be wrong), time stop 72h (config.maxHoldHours).
 * Returns the same shape the simulation loop needs from engine.analyze().
 */
function meanReversionSignal({ instrument, candles, config = {} }) {
  const noTrade = { direction: 'NO_TRADE', score: 0, entry: null, stopLoss: null, trailDistance: null };
  if (!candles || candles.length < 80) return noTrade;
  const closes = candles.map(c => c.close);
  const entry = closes[closes.length - 1];
  const a = atr(candles, 14);
  const adxValue = adx(candles, 14);
  const r = rsi(closes, 14);
  const ema50 = lastEma(closes, 50);
  if (!a || a <= 0 || adxValue === null || r === null || ema50 === null) return noTrade;
  if (adxValue >= 25) return noTrade; // trending: do not fade it
  const stretch = (entry - ema50) / a; // in ATR units
  let direction = 'NO_TRADE';
  if (r <= 35 && stretch <= -1.0) direction = 'BUY';
  else if (r >= 65 && stretch >= 1.0) direction = 'SELL';
  if (direction === 'NO_TRADE') return noTrade;
  const dir = direction === 'BUY' ? 1 : -1;
  const risk = 1.5 * a;
  return {
    direction,
    score: dir * Math.round(Math.abs(stretch) * 2),
    entry,
    stopLoss: entry - dir * risk,
    trailDistance: 2 * a,
    indicators: { rsi: Math.round(r * 10) / 10, adx: Math.round(adxValue * 10) / 10, atr: a, stretchAtr: Math.round(stretch * 100) / 100 },
    symbol: instrument ? instrument.symbol : null,
  };
}

/**
 * Pre-registered variants. `scope` limits instruments; `gate` names a
 * stricter post-filter on baseline signals; `config` overrides engine
 * parameters; `timeframeHours`/`sessionGate`/`signalFn` map to the
 * simulation options in backtest4.js. Baseline (V0) is the control and is
 * never a promotion candidate.
 */
const VARIANTS = [
  {
    id: 'V0-baseline', name: 'Baseline (live v2)', candidate: false, scope: 'wave1',
    hypothesis: 'Control: live config exactly as Phase 4 measured it.',
    justification: 'Every variant must beat this on train+validation to be selected; its test numbers should reproduce Phase 4.',
    config: {},
  },
  {
    id: 'V1-h4-d1', name: 'H4 signals + D1 trend', candidate: true, scope: 'wave1',
    hypothesis: 'Majors whipsaw on H1; slower H4 signals with D1 confirmation trade less chop and costs weigh less per trade.',
    justification: 'Phase 4 diagnosis: trend-following entries on H1 majors repeatedly entered/exited sideways moves.',
    config: {}, timeframeHours: 4,
  },
  {
    id: 'V2-adx40', name: 'ADX >= 40', candidate: true, scope: 'wave1',
    hypothesis: 'Only very strong trends overcome spread/swap on majors; ADX 30 admits too many marginal trends.',
    justification: 'Single-parameter tightening of the existing regime filter; implemented as a stricter gate on baseline signals.',
    config: {}, gate: 'adx40',
  },
  {
    id: 'V3-score6', name: 'Score >= 6/7', candidate: true, scope: 'wave1',
    hypothesis: 'Near-unanimous confluence is required on forex; 5/7 is crypto-tuned and too permissive here.',
    justification: 'Single-parameter tightening of confluence; stricter gate on baseline signals.',
    config: {}, gate: 'score6',
  },
  {
    id: 'V4-london-ny', name: 'London+NY sessions only', candidate: true, scope: 'wave1',
    hypothesis: 'Entries during London/New York liquidity trend more cleanly and face tighter spreads than Asian-session entries.',
    justification: 'Phase 3 recorded sessions precisely so this could be measured instead of assumed.',
    config: {}, sessionGate: ['London', 'New York'],
  },
  {
    id: 'V5-wide-stop-trail', name: 'SL 2.5xATR, trail 6xATR', candidate: true, scope: 'wave1',
    hypothesis: 'Majors retrace deeper within trends; a wider stop/trail avoids being shaken out before the move pays.',
    justification: 'Exit-geometry change only; entry rules identical to baseline.',
    config: { atrMultiplier: 2.5, trailAtrMultiplier: 6 },
  },
  {
    id: 'V6-mean-reversion', name: 'Mean reversion (majors)', candidate: true, scope: 'majors',
    hypothesis: 'Majors range more than they trend: fading RSI extremes in ADX<25 regimes fits the instrument better than trend-following.',
    justification: 'Different strategy family for the regime where v2 loses; rules documented in meanReversionSignal, fixed before running. Gold excluded (it trends).',
    config: { maxHoldHours: 72 }, signalFn: 'meanReversion',
  },
  {
    id: 'V7-gold-session', name: 'Gold only, London+NY', candidate: true, scope: 'gold',
    hypothesis: 'Gold was the only non-negative instrument; restricting it to liquid sessions may turn breakeven into a real edge.',
    justification: 'Focuses on the one instrument Phase 4 did not reject, with the session filter from V4.',
    config: {}, sessionGate: ['London', 'New York'],
  },
];

function variantInstruments(variant, instruments) {
  if (variant.scope === 'majors') return instruments.filter(i => MAJORS.includes(i.symbol));
  if (variant.scope === 'gold') return instruments.filter(i => i.symbol === 'XAU/USD');
  return instruments;
}

function signalGateFor(variant) {
  if (variant.gate === 'adx40') return sig => sig.indicators && sig.indicators.adx >= 40;
  if (variant.gate === 'score6') return sig => Math.abs(sig.score) >= 6;
  return null;
}

/** Cache key: variants sharing timeframe + ATR geometry + signal source
 * share per-bar signal results (gates/session filters only reject). */
function signalCacheKeyFor(variant, symbol) {
  const cfg = variant.config || {};
  return [symbol, `tf${variant.timeframeHours || 1}`,
    `atr${cfg.atrMultiplier || 2}`, `trail${cfg.trailAtrMultiplier || 4}`,
    variant.signalFn || 'engine'].join('|');
}

/**
 * Compact trade row kept in checkpoints: [atMs, netR, direction, session,
 * period]. Pooled summaries/breakdowns/bootstrap need exactly these fields,
 * so pooled results assembled from checkpoints are IDENTICAL to a single
 * in-memory run, while a checkpoint stays a few KB instead of full trade
 * objects. A capped sample (first 20) is kept for display/debug only.
 */
const TRADE_SAMPLE_CAP = 20;
function compactTrade(t) { return [t.atMs, t.netR, t.direction, t.session, t.period]; }
function expandTrade(row) {
  return { atMs: row[0], netR: row[1], direction: row[2], session: row[3], period: row[4] };
}

/**
 * Evaluate ONE variant on ONE instrument — the checkpoint unit. The job
 * runner persists this result to Postgres as soon as it returns, so a
 * Render free restart/OOM loses at most the pair in flight and the next
 * run resumes by skipping checkpointed pairs.
 */
async function evaluateVariantInstrument(variant, inst, candles, calendar, { signalCache = new Map(), onProgress = null } = {}) {
  if (!candles || candles.length < 1000) {
    return {
      symbol: inst.symbol, bars: candles ? candles.length : 0,
      data: candles ? `${candles.length} bars (too few)` : 'NO DATA',
      verdict: 'insufficient data', tradeRows: [], sample: [],
      blocked: { news: 0, session: 0, gate: 0 },
    };
  }
  const { trades, newsBlocked, sessionBlocked, gateBlocked } = await B.simulateInstrumentAsync(
    inst, candles, {
      calendar,
      config: variant.config || {},
      timeframeHours: variant.timeframeHours || 1,
      sessionGate: variant.sessionGate || null,
      signalGate: signalGateFor(variant),
      signalFn: variant.signalFn === 'meanReversion' ? meanReversionSignal : null,
      signalCache,
      signalCacheKey: signalCacheKeyFor(variant, inst.symbol),
    },
    { onChunk: onProgress ? (i) => onProgress({ variant: variant.id, instrument: inst.symbol, bar: i, bars: candles.length }) : null },
  );
  const byPeriod = {};
  for (const period of PERIODS) {
    byPeriod[period] = B.summarize(trades.filter(t => t.period === period));
  }
  return {
    symbol: inst.symbol, bars: candles.length, ...byPeriod,
    verdict: B.verdict(byPeriod.test),
    tradeRows: trades.map(compactTrade),
    sample: trades.slice(0, TRADE_SAMPLE_CAP).map(t => ({
      at: t.at, direction: t.direction, period: t.period, netR: Math.round(t.netR * 1000) / 1000,
    })),
    blocked: { news: newsBlocked || 0, session: sessionBlocked || 0, gate: gateBlocked || 0 },
  };
}

/**
 * Assemble a variant result from per-instrument checkpoint results
 * (freshly computed and/or resumed). Pure aggregation over compact rows —
 * no candles, no simulation — so it is cheap and memory-light.
 */
function assembleVariant(variant, instruments, perInstrumentResults) {
  const scoped = variantInstruments(variant, instruments);
  const perInstrument = {};
  const pooled = { train: [], validation: [], test: [] };
  let newsBlocked = 0, sessionBlocked = 0, gateBlocked = 0;
  for (const inst of scoped) {
    const r = perInstrumentResults[inst.symbol];
    if (!r) {
      perInstrument[inst.symbol] = { data: 'NO DATA', verdict: 'insufficient data' };
      continue;
    }
    newsBlocked += r.blocked ? r.blocked.news || 0 : 0;
    sessionBlocked += r.blocked ? r.blocked.session || 0 : 0;
    gateBlocked += r.blocked ? r.blocked.gate || 0 : 0;
    if (!r.tradeRows || (!r.bars || r.bars < 1000)) {
      perInstrument[inst.symbol] = { data: r.data || 'NO DATA', verdict: 'insufficient data' };
      continue;
    }
    for (const row of r.tradeRows) {
      const t = expandTrade(row);
      if (pooled[t.period]) pooled[t.period].push(t);
    }
    const { tradeRows, sample, blocked, symbol, ...summary } = r;
    perInstrument[inst.symbol] = summary;
  }
  const pooledSummary = Object.fromEntries(PERIODS.map(p => [p, B.summarize(pooled[p])]));
  const trainValidationTrades = [...pooled.train, ...pooled.validation];
  const testNetR = pooled.test.map(t => t.netR);
  return {
    id: variant.id, name: variant.name, candidate: variant.candidate, scope: variant.scope,
    hypothesis: variant.hypothesis,
    instruments: scoped.map(i => i.symbol),
    perInstrument,
    pooled: pooledSummary,
    trainValidation: B.summarize(trainValidationTrades),
    testCiBonferroni: B.bootstrapCI(testNetR, 2000, 42, 0.05 / 7),
    testByDirection: B.breakdown(pooled.test, 'direction'),
    testBySession: B.breakdown(pooled.test, 'session'),
    blocked: { news: newsBlocked, session: sessionBlocked, gate: gateBlocked },
  };
}

/**
 * Evaluate one variant across its instruments, one instrument at a time
 * (candles for other instruments are never required simultaneously by
 * this function; the job runner streams them from the candle cache).
 */
async function evaluateVariant(variant, instruments, dataBySymbol, calendar, { signalCache = new Map(), onProgress = null } = {}) {
  const scoped = variantInstruments(variant, instruments);
  const perInstrumentResults = {};
  for (const inst of scoped) {
    perInstrumentResults[inst.symbol] = await evaluateVariantInstrument(
      variant, inst, dataBySymbol[inst.symbol], calendar, { signalCache, onProgress });
    if (onProgress) onProgress({ variant: variant.id, instrument: inst.symbol, done: true });
  }
  return assembleVariant(variant, instruments, perInstrumentResults);
}

/**
 * Selection uses train+validation ONLY: highest pooled expectancy among
 * candidates with at least 50 train+validation trades. Test numbers play
 * no part in choosing. Returns the selected variant id or null.
 */
function selectVariant(results) {
  const eligible = results.filter(r => r.candidate
    && r.trainValidation && r.trainValidation.trades >= 50
    && r.trainValidation.expectancyR !== null);
  if (!eligible.length) return null;
  eligible.sort((a, b) => b.trainValidation.expectancyR - a.trainValidation.expectancyR);
  return eligible[0].id;
}

/** Apply the pre-registered promotion gate to one evaluated variant. */
function promotionVerdict(result, selectedId) {
  const test = result.pooled && result.pooled.test;
  if (!result.candidate) return 'control (not a candidate)';
  if (!test || test.trades < PROMOTION_GATE.minPooledTestTrades || !test.ci95) {
    return 'inconclusive (insufficient pooled test trades)';
  }
  const gatePasses = test.expectancyR > PROMOTION_GATE.minTestExpectancyR
    && test.ci95.low > PROMOTION_GATE.minTestCi95LowR
    && (!PROMOTION_GATE.requireTrainValidationPositive
      || (result.trainValidation && result.trainValidation.expectancyR > 0));
  if (!gatePasses) return 'reject (promotion gate not met)';
  if (result.id !== selectedId) {
    return 'reject (gate met but not selected on train+validation — exploratory only, needs fresh confirmation)';
  }
  return 'PROMOTE candidate (gate met + selected on train+validation; live config changes only by Isaac decision after paper trading)';
}

function buildPhase4bMarkdown(report) {
  const L = [];
  L.push('# Phase 4b — Evidence-Based Algorithm Improvement', '');
  L.push(`Generated ${report.generatedAt} · source: ${report.source}`);
  if (report.checkpoints) L.push(`Checkpoints: ${report.checkpoints.resumed} variant/instrument pair(s) resumed from Postgres, ${report.checkpoints.computed} computed this run.`);
  L.push(`Candle cache: ${report.cache ? report.cache.summary : 'n/a'} · Twelve Data credits used this run: ${report.creditsUsed}`);
  L.push('');
  L.push('## Pre-registered design (fixed before running)');
  L.push('- 8 variants (V0 baseline control + 7 candidates), listed below with hypotheses. No variant was added/tuned after seeing results.');
  L.push('- Selection on train+validation pooled expectancy only; test period reported once per variant; only the selected candidate can be promoted.');
  L.push(`- Promotion gate: pooled test trades >= ${PROMOTION_GATE.minPooledTestTrades}, test expectancy > 0R, CI95 lower bound > ${PROMOTION_GATE.minTestCi95LowR}R, train+validation expectancy > 0.`);
  L.push('- Multiple testing: 7 candidates compared; Bonferroni-adjusted CI (alpha 0.05/7) shown next to plain CI95.');
  L.push('- Same exits/costs/cooldown/news windows/50-25-25 split as Phase 4. Live signal config is NOT changed by this run.');
  L.push('');
  L.push('## Variants');
  for (const v of VARIANTS) L.push(`- **${v.id} — ${v.name}** (${v.scope}): ${v.hypothesis}`);
  L.push('');
  L.push(`Selected on train+validation: **${report.selectedVariantId || 'none (no candidate had >=50 train+validation trades)'}**`);
  L.push('');
  L.push('## Results (pooled across each variant\'s instruments)');
  L.push('');
  L.push('| Variant | Train+Validation | Test (untouched) | Test CI Bonferroni | Verdict |');
  L.push('|---|---|---|---|---|');
  for (const r of report.variants) {
    const bonf = r.testCiBonferroni ? `[${r.testCiBonferroni.low}, ${r.testCiBonferroni.high}]` : 'n/a';
    L.push(`| ${r.id} ${r.name} | ${fmt(r.trainValidation)} | ${fmt(r.pooled.test)} | ${bonf} | **${r.verdict}** |`);
  }
  L.push('');
  for (const r of report.variants) {
    L.push(`### ${r.id} — ${r.name}`);
    L.push(`- Train: ${fmt(r.pooled.train)} · Validation: ${fmt(r.pooled.validation)} · Test: ${fmt(r.pooled.test)}`);
    L.push(`- Test by direction: ${Object.entries(r.testByDirection).map(([k, v]) => `${k}: ${fmt(v)}`).join(' · ') || '—'}`);
    L.push(`- Test by session: ${Object.entries(r.testBySession).map(([k, v]) => `${k}: ${fmt(v)}`).join(' · ') || '—'}`);
    L.push(`- Blocked entries: news ${r.blocked.news}, session ${r.blocked.session}, gate ${r.blocked.gate}`);
    for (const [sym, s] of Object.entries(r.perInstrument)) {
      L.push(s.bars
        ? `- ${sym}: test ${fmt(s.test)} — ${s.verdict}`
        : `- ${sym}: ${s.data} — ${s.verdict}`);
    }
    L.push('');
  }
  L.push('## Honest conclusion rule');
  L.push('- If no variant is PROMOTE: live stays paper/unvalidated, forex majors should be considered for disabling from the Telegram channel (they lose in backtest), and the next confirmation must come from future paper trading — not from re-tuning on this same test period.');
  L.push('- If a variant is PROMOTE: it is a candidate for Isaac\'s decision and a paper-trading period first. It is not proof of future profit and not a licence to sell signals (data licensing + legal review still apply).');
  L.push('- Past performance does not guarantee future results.');
  return L.join('\n') + '\n';
}

module.exports = {
  VARIANTS, MAJORS, PROMOTION_GATE, meanReversionSignal,
  variantInstruments, signalGateFor, signalCacheKeyFor,
  evaluateVariant, evaluateVariantInstrument, assembleVariant,
  compactTrade, expandTrade, TRADE_SAMPLE_CAP, selectVariant, promotionVerdict, buildPhase4bMarkdown,
};
