'use strict';
/**
 * Provider-independent market data layer (Phase 2a).
 *
 * Normalized candle shape everywhere downstream:
 *   { openTime, open, high, low, close, volume, closeTime }  (ms epoch, UTC)
 *
 * Rules enforced here, for every provider:
 *   - completed candles only (a still-forming candle never reaches the engine)
 *   - validation (finite positive OHLC, high >= max(open,close) >= min >= low)
 *   - de-duplication by openTime, sorted oldest first
 *   - stale detection (last completed candle too old while the market is open)
 *   - H4 derived locally from H1 for Twelve Data (fetch H1 only — see budget
 *     math in README); Binance keeps its native 1h+4h fetches so crypto
 *     behaviour and backtest compatibility are unchanged.
 *   - fetch timeouts, a same-hour candle cache (a 15-minute scan interval
 *     must not refetch the same completed hour), and a request budget for
 *     Twelve Data (daily cap + per-minute pacing + 429 cooldown).
 */
const binance = require('./binance');
const { createTwelveDataProvider } = require('./twelvedata');
const { providerFor, isMarketOpen, hoursSinceWeeklyOpen } = require('./instruments');
const { marketState, closedSinceAt } = require('./market-hours');
const { MarketDataError, fetchWithTimeout } = require('./fetchutil');

const HOUR_MS = 3600000;

function normalizeCandles(raw, { now = Date.now(), intervalMs = HOUR_MS, includeForming = false } = {}) {
  if (!Array.isArray(raw)) return [];
  const byTime = new Map();
  for (const c of raw) {
    if (!c || !Number.isFinite(c.openTime)) continue;
    const open = Number(c.open), high = Number(c.high), low = Number(c.low), close = Number(c.close);
    if (![open, high, low, close].every(v => Number.isFinite(v) && v > 0)) continue;
    if (high < Math.max(open, close) || low > Math.min(open, close) || high < low) continue;
    const closeTime = Number.isFinite(c.closeTime) ? c.closeTime : c.openTime + intervalMs - 1;
    if (closeTime > now && !includeForming) continue; // forming: chart-only, never signal on it
    byTime.set(c.openTime, {
      openTime: c.openTime, open, high, low, close,
      volume: Number.isFinite(Number(c.volume)) ? Number(c.volume) : 0,
      closeTime,
      ...(closeTime > now ? { forming: true } : {}),
    });
  }
  return [...byTime.values()].sort((a, b) => a.openTime - b.openTime);
}

/**
 * Derive H4 candles from H1 by resampling into UTC-aligned 4h buckets
 * (00/04/08/12/16/20 UTC, same alignment Binance uses). A bucket is only
 * emitted when all four hourly slots are present AND the bucket has fully
 * closed — a partial bucket (weekend open/close, missing data) is dropped
 * rather than fabricated.
 */
function deriveH4(hourly, { now = Date.now() } = {}) {
  const buckets = new Map();
  for (const c of hourly || []) {
    const bucketStart = Math.floor(c.openTime / (4 * HOUR_MS)) * 4 * HOUR_MS;
    if (!buckets.has(bucketStart)) buckets.set(bucketStart, []);
    buckets.get(bucketStart).push(c);
  }
  const out = [];
  for (const [start, candles] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
    const slots = new Set(candles.map(c => c.openTime));
    const complete = [0, 1, 2, 3].every(i => slots.has(start + i * HOUR_MS));
    const closeTime = start + 4 * HOUR_MS - 1;
    if (!complete || closeTime > now) continue;
    const sorted = [...candles].sort((a, b) => a.openTime - b.openTime);
    out.push({
      openTime: start,
      open: sorted[0].open,
      high: Math.max(...sorted.map(c => c.high)),
      low: Math.min(...sorted.map(c => c.low)),
      close: sorted[sorted.length - 1].close,
      volume: sorted.reduce((s, c) => s + (c.volume || 0), 0),
      closeTime,
    });
  }
  return out;
}

function deriveCandles(candles, bucketMs, baseMs, { now = Date.now() } = {}) {
  const buckets = new Map();
  for (const c of candles || []) {
    const start = Math.floor(c.openTime / bucketMs) * bucketMs;
    if (!buckets.has(start)) buckets.set(start, []);
    buckets.get(start).push(c);
  }
  const need = Math.round(bucketMs / baseMs); const out = [];
  for (const [start, cs] of [...buckets.entries()].sort((a,b)=>a[0]-b[0])) {
    const slots = new Set(cs.map(c=>c.openTime));
    if (!Array.from({length:need},(_,i)=>slots.has(start+i*baseMs)).every(Boolean)) continue;
    const closeTime = start + bucketMs - 1;
    if (closeTime > now) continue;
    const sorted=[...cs].sort((a,b)=>a.openTime-b.openTime);
    out.push({openTime:start,open:sorted[0].open,high:Math.max(...sorted.map(c=>c.high)),low:Math.min(...sorted.map(c=>c.low)),close:sorted[sorted.length-1].close,volume:sorted.reduce((a,c)=>a+(c.volume||0),0),closeTime});
  }
  return out;
}

/** Forming (still-open) bucket derived from partial base candles, chart-only. */
function deriveForming(candles, bucketMs, baseMs, { now = Date.now() } = {}) {
  const start = Math.floor(now / bucketMs) * bucketMs;
  const cs = (candles || []).filter(c => c.openTime >= start && c.openTime < start + bucketMs)
    .sort((a,b)=>a.openTime-b.openTime);
  if (!cs.length) return null;
  return { openTime:start, open:cs[0].open, high:Math.max(...cs.map(c=>c.high)),
    low:Math.min(...cs.map(c=>c.low)), close:cs[cs.length-1].close,
    volume:cs.reduce((a,c)=>a+(c.volume||0),0), closeTime:start+bucketMs-1, forming:true };
}
function medianOf(xs){ if(!xs.length) return 0; const a=[...xs].sort((x,y)=>x-y); return a[Math.floor(a.length/2)]; }
/**
 * Feed-spike wicks: a wick many times the neighbouring median range whose
 * close snaps back near neighbours is a bad tick, not a real move — it
 * must not crush the price scale (2027-01-01 USD/JPY M15 screenshot).
 * Original OHLC is kept; displayHigh/displayLow clamp the wick for
 * drawing/scale and spike:true lets the UI mark it honestly.
 */
function markSpikes(candles) {
  const ranges = candles.map(c => c.high - c.low);
  return candles.map((c, i) => {
    const neigh = ranges.slice(Math.max(0,i-10), i).concat(ranges.slice(i+1, i+11)).filter(r=>r>0);
    const med = medianOf(neigh);
    const bodyTop = Math.max(c.open,c.close), bodyBot = Math.min(c.open,c.close);
    let displayHigh = c.high, displayLow = c.low, spike = false;
    if (med > 0) {
      if (c.high - bodyTop > 6*med && c.high - bodyTop > 3*(bodyTop-bodyBot+med)) {
        displayHigh = bodyTop + 2*med; spike = true;
      }
      if (bodyBot - c.low > 6*med && bodyBot - c.low > 3*(bodyTop-bodyBot+med)) {
        displayLow = bodyBot - 2*med; spike = true;
      }
    }
    return { ...c, displayHigh, displayLow, ...(spike ? { spike:true } : {}) };
  });
}
const CHART_TIMEFRAMES = {
  M5:{ms:5*60000,binance:'5m',td:'5min',slice:240},
  M15:{ms:15*60000,binance:'15m',td:'5min',slice:240},
  M30:{ms:30*60000,binance:'30m',td:'5min',slice:240},
  H1:{ms:HOUR_MS,binance:'1h',td:'1h',slice:240},
  H4:{ms:4*HOUR_MS,binance:'4h',td:'1h',slice:240},
  D1:{ms:24*HOUR_MS,binance:'1d',td:'1day',slice:240},
};
/**
 * Freshness of the last completed candle. Stale = the newest completed 1h
 * candle closed more than `maxAgeMs` ago while the market has been open long
 * enough that a newer completed candle should exist. Right after the Sunday
 * open there is legitimately no new completed candle yet, so that window is
 * not stale; a closed weekend market is never "stale" (scan skips it first).
 */
function assessFreshness(candles, instrument, { now = Date.now(), maxAgeMs = 2 * HOUR_MS } = {}) {
  if (!candles || !candles.length) {
    return { stale: true, lastCloseTime: null, ageMs: null, reason: 'no completed candles returned' };
  }
  const last = candles[candles.length - 1];
  const ageMs = now - last.closeTime;
  if (ageMs <= maxAgeMs) return { stale: false, lastCloseTime: last.closeTime, ageMs, reason: null };
  if (instrument && !isMarketOpen(instrument, now)) {
    return { stale: false, lastCloseTime: last.closeTime, ageMs, reason: 'market closed' };
  }
  if (instrument && hoursSinceWeeklyOpen(instrument, now) * HOUR_MS <= maxAgeMs) {
    return { stale: false, lastCloseTime: last.closeTime, ageMs, reason: 'just after weekly open, no new completed candle yet' };
  }
  return {
    stale: true, lastCloseTime: last.closeTime, ageMs,
    reason: `last completed 1h candle closed ${Math.round(ageMs / 60000)} minutes ago while the market is open`,
  };
}

/**
 * Request budget for a metered provider (Twelve Data free tier: 800/day,
 * 8/minute). Default cap 700/day keeps headroom under 800. The counter is
 * in-memory: it resets on restart/redeploy (Render free sleeps), which is
 * why the cap leaves headroom and the same-hour cache does the real work.
 * Persisting the counter belongs with Phase 2b Postgres.
 */
class RequestBudget {
  constructor({ dailyCap = 700, perMinute = 8, nowFn = Date.now, sleepFn = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
    this.dailyCap = dailyCap;
    this.perMinute = perMinute;
    this.nowFn = nowFn;
    this.sleepFn = sleepFn;
    this.dayKey = null;
    this.usedToday = 0;
    this.recent = []; // timestamps inside the last minute
    this.cooldownUntil = 0;
  }

  _rollDay(now) {
    const key = new Date(now).toISOString().slice(0, 10); // UTC day
    if (key !== this.dayKey) { this.dayKey = key; this.usedToday = 0; }
  }

  status(now = this.nowFn()) {
    this._rollDay(now);
    return {
      dailyCap: this.dailyCap, usedToday: this.usedToday,
      remainingToday: Math.max(0, this.dailyCap - this.usedToday),
      perMinute: this.perMinute,
      cooldownUntil: this.cooldownUntil > now ? new Date(this.cooldownUntil).toISOString() : null,
      note: 'in-memory counter; resets on restart (cap keeps headroom under the 800/day free limit)',
    };
  }

  /** Provider said 429: stop asking for a while instead of hammering. */
  noteRateLimited(retryAfterMs = 60000) {
    this.cooldownUntil = Math.max(this.cooldownUntil, this.nowFn() + retryAfterMs);
  }

  async acquire() {
    let now = this.nowFn();
    this._rollDay(now);
    if (this.cooldownUntil > now) {
      throw new MarketDataError(
        `provider rate-limit cooldown until ${new Date(this.cooldownUntil).toISOString()} — skipping fetch`,
        'rate_limited');
    }
    if (this.usedToday >= this.dailyCap) {
      throw new MarketDataError(
        `daily request budget exhausted (${this.usedToday}/${this.dailyCap}) — skipping fetch until tomorrow (UTC)`,
        'budget_exceeded');
    }
    // Per-minute pacing: wait for the oldest request in the window to age out.
    this.recent = this.recent.filter(t => now - t < 60000);
    if (this.recent.length >= this.perMinute) {
      const waitMs = 60000 - (now - this.recent[0]) + 50;
      await this.sleepFn(waitMs);
      now = this.nowFn();
      this._rollDay(now);
      if (this.usedToday >= this.dailyCap) {
        throw new MarketDataError(
          `daily request budget exhausted (${this.usedToday}/${this.dailyCap}) — skipping fetch until tomorrow (UTC)`,
          'budget_exceeded');
      }
      this.recent = this.recent.filter(t => now - t < 60000);
    }
    this.usedToday += 1;
    this.recent.push(now);
  }
}

/**
 * Same-hour candle cache: completed 1h candles only change once an hour, so
 * scans inside the same UTC hour reuse the previous fetch. This is what
 * makes a 15-minute scan interval affordable on an 800-request/day budget.
 */
class CandleCache {
  constructor() { this.entries = new Map(); this.hits = 0; this.misses = 0; this.sets = 0; }
  get(key, now = Date.now(), bucketMs = HOUR_MS) {
    const entry = this.entries.get(key);
    if (!entry) { this.misses += 1; return null; }
    if (Math.floor(entry.fetchedAt / bucketMs) !== Math.floor(now / bucketMs)) { this.misses += 1; return null; }
    this.hits += 1;
    return entry.candles;
  }
  set(key, candles, now = Date.now()) {
    this.sets += 1;
    this.entries.set(key, { candles, fetchedAt: now });
  }
  /** Entry younger than maxAgeMs (live chart refresh throttle). */
  getFresh(key, now = Date.now(), maxAgeMs = 8000) {
    const entry = this.entries.get(key);
    if (!entry || now - entry.fetchedAt > maxAgeMs) { this.misses += 1; return null; }
    this.hits += 1; return entry.candles;
  }
  /** Any cached entry regardless of hour (market-closed chart reuse). */
  peek(key) {
    const entry = this.entries.get(key);
    return entry ? entry.candles : null;
  }
  clear() { this.entries.clear(); }
  /** Admin monitoring: cache size/freshness + hit/miss counters (keys are symbols only, no secrets). */
  stats(now = Date.now()) {
    let freshEntries = 0;
    for (const entry of this.entries.values()) {
      if (Math.floor(entry.fetchedAt / HOUR_MS) === Math.floor(now / HOUR_MS)) freshEntries += 1;
    }
    return {
      entries: this.entries.size, freshEntries,
      hits: this.hits, misses: this.misses, sets: this.sets,
      keys: [...this.entries.keys()],
      note: 'same-UTC-hour candle cache (in-memory; empties on restart/sleep)',
    };
  }
}

/**
 * The provider layer the app scans through. Options are injectable for tests
 * (fake fetch, fake clock/sleep, pre-built providers, legacy candle/price
 * functions from the pre-Phase-2a app tests).
 */
function createMarketData({
  env = process.env,
  fetchImpl = fetch,
  nowFn = Date.now,
  sleepFn,
  twelvedataApiKey,
  legacyFetchCandles = null, // pre-2a injection: (symbol, interval, limit) => candles
  legacyFetchPrice = null,   // pre-2a injection: (symbol) => price
  timeoutMs = Number(env.MARKET_DATA_TIMEOUT_MS || 10000),
} = {}) {
  const budget = new RequestBudget({
    dailyCap: Number(env.TWELVEDATA_DAILY_BUDGET || 700),
    perMinute: Number(env.TWELVEDATA_PER_MINUTE || 8),
    nowFn, sleepFn,
  });
  const cache = new CandleCache();
  const twelvedata = createTwelveDataProvider({
    apiKey: twelvedataApiKey !== undefined ? twelvedataApiKey : env.TWELVEDATA_API_KEY,
    fetchImpl, budget, cache, timeoutMs, nowFn,
  });

  function providerStatus() {
    return {
      binance: { configured: true, note: 'public API, no key needed (crypto)' },
      cache: cache.stats(nowFn()),
      lowerTimeframe: {
        interval: '5m', cryptoOnly: true,
        note: '5m resolution polling is Binance/crypto only. Forex/gold are not polled at 5m '
          + '(Twelve Data free-tier quota); they resolve on completed H1 candles at scan time.',
      },
      twelvedata: {
        configured: twelvedata.configured,
        note: twelvedata.configured
          ? 'TWELVEDATA_API_KEY is set (value never shown)'
          : 'TWELVEDATA_API_KEY not set — forex/metals disabled, crypto still works. Set it in Render env only, never in chat/GitHub.',
        budget: budget.status(nowFn()),
      },
    };
  }

  /**
   * Candles for one instrument: { candles (1h), higherCandles (4h), provider,
   * freshness }. Throws MarketDataError with a .code the scan can report
   * (provider_not_configured / market_closed / budget_exceeded /
   * rate_limited / timeout / provider_error). One instrument throwing must
   * never abort the whole scan — the caller catches per instrument.
   */
  async function getCandles(instrument, { now = nowFn(), limit = 300, allowClosed = false } = {}) {
    const provider = providerFor(instrument);
    const closed = instrument.tradingHours !== '24_7' && !isMarketOpen(instrument, now);
    if (closed && !allowClosed) {
      const st = marketState(instrument, now);
      throw new MarketDataError(
        `${instrument.symbol}: ${st.label.toLowerCase()} — no fetch, no new signal. Next open ${st.nextOpenAt || 'unknown'}.`,
        'market_closed');
    }
    if (provider === 'twelvedata') {
      const hourly = await twelvedata.fetchHourlyCandles(instrument, { limit, now, reuseStaleCache: closed });
      const candles = normalizeCandles(hourly, { now });
      return {
        candles, higherCandles: deriveH4(candles, { now }), provider,
        freshness: assessFreshness(candles, instrument, { now }),
      };
    }
    // Binance (crypto): native 1h + 4h, exactly as before Phase 2a, so the
    // live engine sees the same 4h series the backtest used.
    const symbol = instrument.providers.binance;
    let hourly, higher;
    if (legacyFetchCandles) {
      [hourly, higher] = await Promise.all([
        legacyFetchCandles(symbol, '1h', limit),
        legacyFetchCandles(symbol, '4h', 200),
      ]);
    } else {
      const cached = cache.get(`binance:${symbol}`, now);
      if (cached) {
        ({ hourly, higher } = cached);
      } else {
        [hourly, higher] = await Promise.all([
          binance.fetchCandles(symbol, '1h', limit, fetchImpl, timeoutMs),
          binance.fetchCandles(symbol, '4h', 200, fetchImpl, timeoutMs),
        ]);
        cache.set(`binance:${symbol}`, { hourly, higher }, now);
      }
    }
    const candles = normalizeCandles(hourly, { now });
    const higherCandles = normalizeCandles(higher, { now, intervalMs: 4 * HOUR_MS });
    return {
      candles, higherCandles, provider,
      freshness: assessFreshness(candles, instrument, { now }),
    };
  }

  /**
   * Home chart candles: completed H1 (or H4 derived from the same H1
   * fetch — no extra provider request) reusing the scan's same-hour
   * cache and the shared Twelve Data budget. Completed candles only,
   * never fabricated; a closed weekend market reuses cached candles
   * and is labelled as such instead of refetching every hour.
   */
  async function getChartCandles(instrument, { now = nowFn(), timeframe = 'H1' } = {}) {
    const tf = String(timeframe || 'H1').toUpperCase();
    const spec = CHART_TIMEFRAMES[tf];
    if (!spec) throw new MarketDataError(`Unsupported chart timeframe ${timeframe} (M5, M15, M30, H1, H4 or D1)`, 'bad_timeframe');
    const state = marketState(instrument, now);
    const marketOpen = state.open;
    const closed = !marketOpen;
    const crypto = providerFor(instrument) === 'binance';
    let completed, forming = null, provider;
    // Live forming candle (chart only — signals still use completed
    // candles). Crypto refreshes ~10s (Binance public, 8s server cache);
    // forex/gold ~60s through a shared 60s-bucket cache + budget, with
    // stale-cache fallback when the daily budget is exhausted, so one
    // viewer costs at most 1 credit/min and never starves the scanner
    // beyond the shared cap. Closed market: no live candle, no refresh.
    const tdOpts = { now, reuseStaleCache: closed, fallbackStaleCache: true,
      cacheBucketMs: closed ? spec.ms : 60000 };
    if (crypto) {
      provider = 'binance';
      const symbol = instrument.providers.binance;
      const key = `binance-chart:${symbol}:${spec.binance}`;
      let raw = legacyFetchCandles ? null : cache.getFresh(key, now, 8000);
      if (!raw) {
        raw = legacyFetchCandles
          ? await legacyFetchCandles(symbol, spec.binance, 300)
          : await binance.fetchCandles(symbol, spec.binance, 300, fetchImpl, timeoutMs);
        if (!legacyFetchCandles) cache.set(key, raw, now);
      }
      const all = normalizeCandles(raw, { now, intervalMs: spec.ms, includeForming: marketOpen });
      forming = all.length && all[all.length-1].forming ? all[all.length-1] : null;
      completed = forming ? all.slice(0,-1) : all;
    } else if (tf === 'M5' || tf === 'M15' || tf === 'M30') {
      provider = 'twelvedata';
      const raw = await twelvedata.fetchCandles(instrument, {
        interval: '5min', intervalMs: 5*60000, limit: 900, ...tdOpts,
        cacheBucketMs: 5*60000, cacheMaxAgeMs: closed ? null : 55000,
      });
      const baseAll = normalizeCandles(raw, { now, intervalMs: 5*60000, includeForming: marketOpen });
      const base = baseAll.filter(c => !c.forming);
      completed = tf === 'M5' ? base : deriveCandles(base, spec.ms, 5*60000, { now });
      if (marketOpen) forming = tf === 'M5'
        ? (baseAll.length && baseAll[baseAll.length-1].forming ? baseAll[baseAll.length-1] : null)
        : deriveForming(baseAll, spec.ms, 5*60000, { now });
    } else if (tf === 'D1') {
      provider = 'twelvedata';
      const raw = await twelvedata.fetchCandles(instrument, {
        interval: '1day', intervalMs: 24*HOUR_MS, limit: 240, ...tdOpts,
        cacheBucketMs: 24*HOUR_MS, cacheMaxAgeMs: closed ? null : 55000,
      });
      const all = normalizeCandles(raw, { now, intervalMs: 24*HOUR_MS, includeForming: marketOpen });
      forming = all.length && all[all.length-1].forming ? all[all.length-1] : null;
      completed = forming ? all.slice(0,-1) : all;
    } else {
      provider = 'twelvedata';
      const raw = await twelvedata.fetchCandles(instrument, {
        interval: '1h', intervalMs: HOUR_MS, limit: 300, ...tdOpts,
        cacheBucketMs: HOUR_MS, cacheMaxAgeMs: closed ? null : 55000,
      });
      const hourlyAll = normalizeCandles(raw, { now, includeForming: marketOpen });
      const hourly = hourlyAll.filter(c => !c.forming);
      completed = tf === 'H4' ? deriveH4(hourly, { now }) : hourly;
      if (marketOpen) forming = tf === 'H4'
        ? deriveForming(hourlyAll, 4*HOUR_MS, HOUR_MS, { now })
        : (hourlyAll.length && hourlyAll[hourlyAll.length-1].forming ? hourlyAll[hourlyAll.length-1] : null);
    }
    // Closed forex/gold: trim candles closing at/after closure start
    // (holiday indicative ticks must not read as live data).
    let trimmedClosedCandles = 0;
    if (closed && instrument.tradingHours !== '24_7') {
      const since = closedSinceAt(now);
      if (since !== null) {
        const before = completed.length;
        completed = completed.filter(c => c.closeTime < since);
        trimmedClosedCandles = before - completed.length;
      }
      forming = null;
    }
    if (forming && completed.length && forming.openTime <= completed[completed.length-1].openTime) forming = null;
    const sliced = completed.slice(-(spec.slice - (forming ? 1 : 0)));
    const candles = markSpikes(forming ? [...sliced, forming] : sliced);
    if (!candles.length) throw new MarketDataError(`${instrument.symbol}: no completed ${tf} candles returned`, 'no_data');
    const formingCandle = forming ? candles[candles.length-1] : null;
    const lastCompleted = sliced[sliced.length-1] || null;
    const last = candles[candles.length - 1];
    const prev = lastCompleted && forming ? lastCompleted
      : (candles.length > 1 ? candles[candles.length - 2] : null);
    const pct = (a,b) => (a && b ? Math.round(((a-b)/b)*10000)/100 : null);
    const ageMs = lastCompleted ? now - lastCompleted.closeTime : null;
    const stale = !marketOpen || (ageMs !== null && ageMs > 2 * spec.ms);
    return {
      symbol: instrument.symbol, timeframe: tf, provider, candles,
      formingCandle, live: Boolean(marketOpen && formingCandle),
      refreshMs: marketOpen ? (crypto ? 10000 : 60000) : null,
      serverNow: now,
      candleCloseAt: formingCandle ? formingCandle.closeTime + 1 : null,
      lastPrice: last.close, changePct: pct(last.close, prev && prev.close),
      windowChangePct: pct(last.close, candles[0].open),
      marketOpen, marketState: state, trimmedClosedCandles,
      freshness: { stale, lastCloseTime: lastCompleted ? lastCompleted.closeTime : null, ageMs,
        ageMinutes: ageMs === null ? null : Math.round(ageMs/60000),
        reason: !marketOpen ? `${state.label.charAt(0).toLowerCase()}${state.label.slice(1)} — last completed candles`
          : stale ? `last completed ${tf} candle is old` : null },
      strategyTimeframe: 'H1/H4',
      note: 'Live forming candle shown for the chart only; signals use completed H1/H4 candles. Spike wicks are clamped for display and marked.',
    };
  }

  // Phase 5 PR B: completed 5m candles for CRYPTO active-signal resolution
  // checks by the 5-minute monitor. Binance public data only — forex/gold
  // deliberately throw 'lower_tf_not_polled' instead of spending Twelve
  // Data credits every 5 minutes (8 instruments x 288/day = 2,304 credits,
  // far over the 800/day free tier; the H1 scan would starve).
  const FIVE_MIN_MS = 5 * 60000;
  const lowerTfCache = new Map(); // symbol -> {candles, windowStart}
  async function getLowerTimeframeCandles(instrument, { now = nowFn(), limit = 100 } = {}) {
    const provider = providerFor(instrument);
    if (provider !== 'binance') {
      throw new MarketDataError(
        `${instrument.symbol}: 5m polling is crypto-only (Twelve Data free-tier quota) — forex/gold resolve on completed H1 candles at scan time`,
        'lower_tf_not_polled');
    }
    const symbol = instrument.providers.binance;
    const windowStart = Math.floor(now / FIVE_MIN_MS) * FIVE_MIN_MS;
    const cached = lowerTfCache.get(symbol);
    if (cached && cached.windowStart === windowStart && !legacyFetchCandles) {
      return { candles: cached.candles, provider, interval: '5m', fromCache: true };
    }
    const raw = legacyFetchCandles
      ? await legacyFetchCandles(symbol, '5m', limit)
      : await binance.fetchCandles(symbol, '5m', limit, fetchImpl, timeoutMs);
    const candles = normalizeCandles(raw, { now, intervalMs: FIVE_MIN_MS });
    lowerTfCache.set(symbol, { candles, windowStart });
    return { candles, provider, interval: '5m', fromCache: false };
  }

  /**
   * Latest price for resolving active signals. Crypto: Binance ticker (as
   * before). Forex/metals: last completed 1h close from the cached candles —
   * a separate quote request every scan would blow the free-tier budget, and
   * live resolution is already sampled at scan time (documented limit).
   */
  async function getPrice(instrument, { now = nowFn() } = {}) {
    const provider = providerFor(instrument);
    if (provider === 'binance') {
      if (legacyFetchPrice) return legacyFetchPrice(instrument.providers.binance);
      return binance.fetchPrice(instrument.providers.binance, fetchImpl, timeoutMs);
    }
    const { candles } = await getCandles(instrument, { now });
    if (!candles.length) throw new MarketDataError(`${instrument.symbol}: no completed candles for price`, 'no_data');
    return candles[candles.length - 1].close;
  }

  const quoteCache = new Map(); // symbol -> {price, windowStart}
  // Intraday quote for ACTIVE forex/gold signals only, cached 15 min:
  // 96 credits/day per active instrument (3 active = 288) + ~192 H1 scan
  // credits stays under the 700/day app cap. Never poll all instruments.
  async function getIntradayPrice(instrument, { now = nowFn() } = {}) {
    const provider = providerFor(instrument);
    if (provider === 'binance') return { price: await getPrice(instrument, { now }), source: 'binance_ticker_sampled', cached: false };
    const windowStart = Math.floor(now / (15 * 60000)) * (15 * 60000);
    const hit = quoteCache.get(instrument.symbol);
    if (hit && hit.windowStart === windowStart) return { price: hit.price, source: 'twelvedata_price_15m_cache', cached: true };
    const price = await twelvedata.fetchPrice(instrument, { now });
    quoteCache.set(instrument.symbol, { price, windowStart });
    return { price, source: 'twelvedata_price', cached: false };
  }
  return { getCandles, getChartCandles, getLowerTimeframeCandles, getPrice, getIntradayPrice, providerStatus, budget, cache, twelvedata };
}

module.exports = {
  normalizeCandles, deriveH4, deriveCandles, deriveForming, markSpikes, CHART_TIMEFRAMES, assessFreshness, RequestBudget, CandleCache,
  fetchWithTimeout, createMarketData, MarketDataError, HOUR_MS,
};
