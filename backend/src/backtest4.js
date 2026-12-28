'use strict';
/**
 * Phase 4 backtest harness — forex/metals validation of the SAME live engine.
 *
 * Honesty rules baked in:
 *  - Signals come from src/engine.js analyze() — no reimplementation.
 *  - No lookahead: signal uses completed H1 candles up to i and completed
 *    derived-H4 candles only; entry is the NEXT candle open (live entry is
 *    the signal close, so this is deliberately more conservative).
 *  - Stop checked before the trailing stop can move on the same candle;
 *    gap-through-stop exits at the worse open price, never at the stop.
 *  - Costs: per-instrument spread+slippage from config/instruments.json
 *    (mid-price data has no bid/ask, so this models it) + a conservative
 *    swap assumption per rollover night held. A 2x-cost sensitivity is
 *    reported alongside.
 *  - Chronological 50/25/25 train/validation/untouched-test split. Any
 *    parameter choice is made on TRAIN only; validation and test are
 *    reported for both the live default config and the train-chosen one.
 *  - News windows (Phase 3 calendar) block entries where calendar history
 *    exists; the seeded calendar covers Dec 2026-2027 only, so earlier
 *    periods are explicitly reported as news-unfiltered.
 */
const { analyze, DEFAULTS } = require('./engine');
const { sessionsAt } = require('./sessions');
const { protectionFor, newsConfig } = require('./calendar');

const HOUR = 3600000;
// Conservative swap (overnight financing) assumption in pips per rollover
// night, adverse direction. Real swaps vary by pair/direction/broker and
// can be positive; assuming always-adverse is the honest direction.
const SWAP_PIPS_PER_NIGHT = { forex: 0.5, metal: 1.0, crypto: 0 };

function deriveBars(candles, hours, minCount = hours) {
  const span = hours * HOUR;
  const buckets = new Map();
  for (const c of candles) {
    const start = Math.floor(c.openTime / span) * span;
    const b = buckets.get(start);
    if (!b) buckets.set(start, { openTime: start, open: c.open, high: c.high, low: c.low, close: c.close, closeTime: start + span - 1, count: 1 });
    else { b.high = Math.max(b.high, c.high); b.low = Math.min(b.low, c.low); b.close = c.close; b.count++; }
  }
  // Only sufficiently-full buckets are trustworthy higher-timeframe candles
  // (H4: all 4 H1 bars; D1: >=16 of ~24, forex days vary around weekends/
  // holidays, and a still-forming day is excluded by the closeTime check
  // in the simulation loop, never by peeking at its close).
  return [...buckets.values()].filter(b => b.count >= minCount).sort((a, b) => a.openTime - b.openTime);
}

function deriveH4(candles) {
  return deriveBars(candles, 4, 4);
}

function splitTimes(candles) {
  const t0 = candles[0].openTime, t1 = candles[candles.length - 1].openTime;
  return { trainEnd: t0 + 0.5 * (t1 - t0), validationEnd: t0 + 0.75 * (t1 - t0) };
}
function periodOf(time, splits) {
  return time < splits.trainEnd ? 'train' : time < splits.validationEnd ? 'validation' : 'test';
}

function rolloverNights(entryTime, exitTime) {
  // Count 22:00 UTC rollovers crossed (approx 17:00 New York).
  let nights = 0;
  const d = new Date(entryTime);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 22);
  if (t <= entryTime) t += 24 * HOUR;
  while (t <= exitTime) { nights++; t += 24 * HOUR; }
  return nights;
}

function costR(instrument, entry, risk, nights, multiplier = 1) {
  const cm = instrument.costModel || {};
  let price = 0;
  if (instrument.pipSize && cm.typicalSpreadPips != null) {
    price += ((cm.typicalSpreadPips || 0) + (cm.slippagePips || 0)) * instrument.pipSize;
    price += (SWAP_PIPS_PER_NIGHT[instrument.assetClass] || 0) * nights * instrument.pipSize;
  }
  if (cm.commissionRoundTripPct) price += entry * cm.commissionRoundTripPct / 100;
  return multiplier * price / risk;
}

/**
 * Simulate one instrument on H1 execution candles. options:
 *  - config: engine config overrides (threshold/adx/ATR multipliers/…)
 *  - calendar: Phase 3 provider|null (news windows block entries)
 *  - cooldownHours, costMultiplier
 *  - timeframeHours: 1 (default, H1 signal + H4 trend, live behaviour) or
 *    4 (Phase 4b: H4 signal bars derived from H1 + D1 trend; a signal is
 *    only evaluated at an H4 close, entry still next H1 open)
 *  - sessionGate: array of session names; entries only while one is active
 *  - signalGate(sig): extra stricter filter on a baseline signal (Phase 4b
 *    ADX>=40 / score>=6 variants — equivalent to raising the engine
 *    threshold because they only ever reject baseline signals)
 *  - signalFn({instrument, candles, higherCandles, config, now}): custom
 *    signal source (Phase 4b mean-reversion) returning the same shape as
 *    engine.analyze(); exits/costs/cooldown stay identical for all variants
 *  - signalCache (Map) + signalCacheKey: reuse deterministic per-bar signal
 *    results across variants that share timeframe/ATR parameters, so a
 *    variant run on Render free does not re-run analyze() ~20k times per
 *    instrument per variant. Caller owns key correctness.
 * Returns trades with period labels.
 */
function* simulateInstrumentGen(instrument, candles, options = {}) {
  const config = options.config || {};
  const cfg = { ...DEFAULTS, ...config };
  const cooldownMs = (options.cooldownHours ?? 4) * HOUR;
  const timeframeHours = options.timeframeHours || 1;
  const signalBars = timeframeHours === 1 ? candles : deriveBars(candles, timeframeHours, timeframeHours);
  const higher = timeframeHours === 1 ? deriveH4(candles) : deriveBars(candles, 24, 16);
  const splits = splitTimes(candles);
  const trades = [];
  let openUntilIdx = -1, lastSignalTime = -Infinity, higherIdx = -1, signalIdx = -1;
  let newsBlocked = 0, sessionBlocked = 0, gateBlocked = 0;
  const newsCfg = newsConfig({});
  for (let i = 300; i < candles.length - 1; i++) {
    // Chunk boundary: the async wrapper yields to the event loop here so a
    // long simulation on Render free never blocks API/polling for minutes.
    if (i % 250 === 0) yield i;
    while (higherIdx + 1 < higher.length && higher[higherIdx + 1].closeTime <= candles[i].closeTime) higherIdx++;
    while (signalIdx + 1 < signalBars.length && signalBars[signalIdx + 1].closeTime <= candles[i].closeTime) signalIdx++;
    if (i <= openUntilIdx) continue;
    if (candles[i].closeTime - lastSignalTime < cooldownMs) continue;
    // Higher-timeframe signals exist only at that timeframe's close.
    if (timeframeHours !== 1
      && (signalIdx < 0 || signalBars[signalIdx].closeTime !== candles[i].closeTime)) continue;
    const cacheKey = options.signalCache ? `${options.signalCacheKey || ''}|${i}` : null;
    let sig = cacheKey ? options.signalCache.get(cacheKey) : undefined;
    if (!sig) {
      const signalSlice = timeframeHours === 1
        ? candles.slice(Math.max(0, i - 999), i + 1)
        : signalBars.slice(Math.max(0, signalIdx - 999), signalIdx + 1);
      const higherSlice = higher.slice(Math.max(0, higherIdx - 499), higherIdx + 1);
      sig = options.signalFn
        ? options.signalFn({
          instrument, candles: signalSlice, higherCandles: higherSlice,
          config, now: candles[i].closeTime + 1,
        })
        : analyze({
          symbol: instrument.symbol, instrument,
          candles: signalSlice, higherCandles: higherSlice,
          config, now: candles[i].closeTime + 1,
        });
      if (cacheKey) options.signalCache.set(cacheKey, sig);
    }
    if (sig.direction === 'NO_TRADE') continue;
    if (options.signalGate && !options.signalGate(sig)) { gateBlocked++; continue; }
    if (options.sessionGate && options.sessionGate.length) {
      const active = sessionsAt(candles[i].closeTime).sessions.filter(s => s.active).map(s => s.name);
      if (!active.some(name => options.sessionGate.includes(name))) { sessionBlocked++; continue; }
    }
    if (options.calendar) {
      const p = protectionFor(options.calendar, instrument, candles[i].closeTime, newsCfg);
      if (p.blocked) { newsBlocked++; continue; }
    }
    lastSignalTime = candles[i].closeTime;
    const dir = sig.direction === 'BUY' ? 1 : -1;
    const risk = Math.abs(sig.entry - sig.stopLoss);
    if (!(risk > 0)) continue;
    const entryCandle = candles[i + 1];
    const entry = entryCandle.open; // next open: no same-close fill fantasy
    let stop = entry - dir * risk;
    let best = entry, grossR = null, outcome = 'timeout', exitIdx = Math.min(candles.length - 1, i + 1 + cfg.maxHoldHours);
    let tp1Hit = false;
    for (let j = i + 1; j <= exitIdx; j++) {
      const c = candles[j];
      // Gap through stop: exit at open (worse), never at stop price.
      if ((dir > 0 && c.open <= stop) || (dir < 0 && c.open >= stop)) {
        grossR = dir * (c.open - entry) / risk; outcome = 'gap_stop'; exitIdx = j; break;
      }
      const hitStop = dir > 0 ? c.low <= stop : c.high >= stop;
      if (hitStop) { // SL before TP/trail update on same candle (conservative)
        grossR = dir * (stop - entry) / risk; outcome = stop === entry - dir * risk ? 'stop' : 'trailing_stop'; exitIdx = j; break;
      }
      if (dir * (dir > 0 ? c.high : c.low) >= dir * (entry + dir * cfg.tp1R * risk)) tp1Hit = true;
      best = dir > 0 ? Math.max(best, c.high) : Math.min(best, c.low);
      const trail = best - dir * sig.trailDistance;
      stop = dir > 0 ? Math.max(stop, trail) : Math.min(stop, trail);
    }
    if (grossR === null) grossR = dir * (candles[exitIdx].close - entry) / risk;
    const nights = rolloverNights(entryCandle.openTime, candles[exitIdx].openTime);
    const cR = costR(instrument, entry, risk, nights, options.costMultiplier || 1);
    const sessions = sessionsAt(candles[i].closeTime).sessions.filter(s => s.active).map(s => s.name);
    trades.push({
      symbol: instrument.symbol, direction: sig.direction, score: sig.score,
      at: new Date(candles[i].openTime).toISOString(), atMs: candles[i].openTime,
      period: periodOf(candles[i].openTime, splits),
      year: new Date(candles[i].openTime).getUTCFullYear(),
      session: sessions.length ? sessions.join('+') : 'none',
      entry, exitTime: new Date(candles[exitIdx].openTime).toISOString(),
      outcome, tp1Hit, nights, grossR, costR: cR, netR: grossR - cR,
    });
    openUntilIdx = exitIdx;
  }
  return { trades, splits, newsBlocked, sessionBlocked, gateBlocked };
}

function simulateInstrument(instrument, candles, options = {}) {
  const gen = simulateInstrumentGen(instrument, candles, options);
  let step = gen.next();
  while (!step.done) step = gen.next();
  return step.value;
}

/** Same simulation, yielding to the event loop between chunks. */
async function simulateInstrumentAsync(instrument, candles, options = {}, { onChunk = null } = {}) {
  const gen = simulateInstrumentGen(instrument, candles, options);
  let step = gen.next();
  while (!step.done) {
    if (onChunk) onChunk(step.value);
    await new Promise(r => setImmediate(r));
    step = gen.next();
  }
  return step.value;
}

// Seeded RNG so bootstrap CIs are reproducible.
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

function bootstrapCI(values, iterations = 2000, seed = 42, alpha = 0.05) {
  if (values.length < 5) return null;
  const rnd = mulberry32(seed);
  const means = [];
  for (let k = 0; k < iterations; k++) {
    let s = 0;
    for (let n = 0; n < values.length; n++) s += values[Math.floor(rnd() * values.length)];
    means.push(s / values.length);
  }
  means.sort((a, b) => a - b);
  const lo = Math.min(iterations - 1, Math.floor((alpha / 2) * iterations));
  const hi = Math.min(iterations - 1, Math.floor((1 - alpha / 2) * iterations));
  return { low: round3(means[lo]), high: round3(means[hi]) };
}
const round3 = n => Math.round(n * 1000) / 1000;
const round2 = n => Math.round(n * 100) / 100;

function summarize(trades) {
  if (!trades.length) return { trades: 0, winRate: null, totalR: 0, expectancyR: null, profitFactor: null, maxDrawdownR: 0, sharpePerTrade: null, ci95: null };
  const sorted = [...trades].sort((a, b) => a.atMs - b.atMs);
  const totalR = sorted.reduce((s, t) => s + t.netR, 0);
  const wins = sorted.filter(t => t.netR > 0);
  const grossWin = wins.reduce((s, t) => s + t.netR, 0);
  const grossLoss = Math.abs(sorted.filter(t => t.netR <= 0).reduce((s, t) => s + t.netR, 0));
  let equity = 0, peak = 0, maxDD = 0;
  for (const t of sorted) { equity += t.netR; peak = Math.max(peak, equity); maxDD = Math.max(maxDD, peak - equity); }
  const mean = totalR / sorted.length;
  const sd = Math.sqrt(sorted.reduce((s, t) => s + (t.netR - mean) ** 2, 0) / Math.max(1, sorted.length - 1));
  const years = Math.max(0.01, (sorted[sorted.length - 1].atMs - sorted[0].atMs) / (365.25 * 24 * HOUR));
  return {
    trades: sorted.length,
    winRate: round2(wins.length / sorted.length * 100),
    totalR: round2(totalR),
    expectancyR: round3(mean),
    profitFactor: grossLoss > 0 ? round2(grossWin / grossLoss) : null,
    maxDrawdownR: round2(maxDD),
    sharpePerTrade: sd > 0 ? round3(mean / sd) : null,
    sharpeAnnualizedApprox: sd > 0 ? round2(mean / sd * Math.sqrt(sorted.length / years)) : null,
    ci95: bootstrapCI(sorted.map(t => t.netR)),
  };
}

function breakdown(trades, key) {
  const groups = {};
  for (const t of trades) (groups[t[key]] = groups[t[key]] || []).push(t);
  return Object.fromEntries(Object.entries(groups).sort().map(([k, v]) => [k, summarize(v)]));
}

function verdict(testSummary) {
  if (!testSummary || testSummary.trades < 30) return 'insufficient data';
  if (testSummary.expectancyR > 0 && testSummary.ci95 && testSummary.ci95.low > 0) return 'edge (test CI above zero)';
  if (testSummary.expectancyR < 0 && testSummary.ci95 && testSummary.ci95.high < 0) return 'no edge (test CI below zero)';
  return 'inconclusive (CI spans zero)';
}

// Small, pre-declared grid. Chosen on TRAIN portfolio expectancy only,
// minimum 30 train trades per instrument-set; never on validation/test.
const CONFIG_GRID = [];
for (const threshold of [5, 6]) for (const adxMinimum of [25, 30, 35]) for (const trailAtrMultiplier of [3, 4, 5]) {
  CONFIG_GRID.push({ threshold, adxMinimum, trailAtrMultiplier });
}

module.exports = {
  deriveH4, deriveBars, splitTimes, periodOf, rolloverNights, costR, simulateInstrument, simulateInstrumentAsync,
  summarize, breakdown, verdict, bootstrapCI, CONFIG_GRID, SWAP_PIPS_PER_NIGHT,
};
