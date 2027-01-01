'use strict';
/**
 * Twelve Data adapter (Phase 2a) — forex + metals H1 candles.
 *
 * The API key comes ONLY from the TWELVEDATA_API_KEY environment variable
 * (set in Render env by Isaac himself). It is never in code, chat, or
 * GitHub, and error messages never include the request URL (which carries
 * the key). Without a key the provider reports configured:false and forex/
 * metals are disabled with a clear status; crypto (Binance) still works.
 *
 * Free "Basic" tier (verified 2026-12-28, see GAP_ANALYSIS): 800 credits/day,
 * 8 credits/minute, 1 credit per time_series request regardless of bars.
 * We fetch H1 only (300 bars) and derive H4 locally, cache per UTC hour, and
 * enforce a daily budget (default 700) + per-minute pacing in marketdata.js.
 * Licensing: free tier = Isaac's own paper trading / track-record building
 * only. Showing derived signals to other users needs a paid display licence
 * (Venture from $149/mo; confirm Telegram coverage in writing first).
 */
const { MarketDataError, fetchWithTimeout } = require('./fetchutil');

const BASE = 'https://api.twelvedata.com';

/** res.json() with a hard timeout: headers can arrive while the body
 * stalls, and an untimed body read would hang a scan/backtest forever. */
async function readJsonWithTimeout(res, timeoutMs) {
  let timer = null;
  try {
    return await Promise.race([
      res.json(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new MarketDataError(
          `fetch timed out after ${timeoutMs}ms reading response body`, 'timeout')), timeoutMs);
      }),
    ]);
  } finally { clearTimeout(timer); }
}
const HOUR_MS = 3600000;

/**
 * Parse a Twelve Data time_series response into normalized candles
 * (oldest first). Values arrive newest-first with string numbers and
 * "YYYY-MM-DD HH:mm:ss" datetimes; we request timezone=UTC, so a naive
 * datetime is read as UTC. Throws MarketDataError on an error payload.
 */
function parseTimeSeries(json, intervalMs = HOUR_MS) {
  if (!json || typeof json !== 'object') {
    throw new MarketDataError('Twelve Data: empty/invalid response', 'provider_error');
  }
  if (json.status === 'error' || (json.code && json.code !== 200)) {
    const code = Number(json.code) || 0;
    const err = new MarketDataError(
      `Twelve Data error${code ? ` ${code}` : ''}: ${json.message || 'unknown error'}`,
      code === 429 ? 'rate_limited' : 'provider_error');
    err.providerCode = code;
    throw err;
  }
  if (!Array.isArray(json.values)) {
    throw new MarketDataError('Twelve Data: response has no values array', 'provider_error');
  }
  const candles = [];
  for (const v of json.values) {
    const openTime = parseDateTimeUtc(v.datetime);
    if (!Number.isFinite(openTime)) continue;
    candles.push({
      openTime,
      open: Number(v.open), high: Number(v.high), low: Number(v.low), close: Number(v.close),
      volume: v.volume === undefined ? 0 : Number(v.volume),
      closeTime: openTime + intervalMs - 1,
    });
  }
  return candles.sort((a, b) => a.openTime - b.openTime);
}

function parseDateTimeUtc(value) {
  if (typeof value !== 'string') return NaN;
  // "2026-12-28 14:00:00" (UTC, as requested) or ISO with offset.
  const iso = value.includes('T') ? value : value.replace(' ', 'T');
  const withZone = /(Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`;
  return Date.parse(withZone);
}

function createTwelveDataProvider({
  apiKey = process.env.TWELVEDATA_API_KEY,
  fetchImpl = fetch,
  budget = null,   // RequestBudget from marketdata.js
  cache = null,    // CandleCache from marketdata.js
  timeoutMs = 10000,
  nowFn = Date.now,
  baseUrl = BASE,
} = {}) {
  const configured = Boolean(apiKey && String(apiKey).trim());

  async function fetchCandles(instrument, { interval='1h', intervalMs=HOUR_MS, limit = 300, now = nowFn(), reuseStaleCache = false, fallbackStaleCache = false, cacheBucketMs = HOUR_MS, cacheMaxAgeMs = null } = {}) {
    const symbol = instrument.providers.twelvedata;
    if (!configured) {
      throw new MarketDataError(
        `${instrument.symbol}: Twelve Data not configured (TWELVEDATA_API_KEY not set in host env) — forex/metals disabled, crypto still works`,
        'provider_not_configured');
    }
    const cacheKey = `twelvedata:${symbol}:${interval}:${limit}`;
    if (cache) {
      const cached = cacheMaxAgeMs && cache.getFresh ? cache.getFresh(cacheKey, now, cacheMaxAgeMs) : cache.get(cacheKey, now, cacheBucketMs);
      if (cached) return cached;
      // Market closed (weekend): last completed candles cannot change,
      // so reuse any cached copy instead of spending a credit per hour.
      if (reuseStaleCache && cache.peek) {
        const stale = cache.peek(cacheKey);
        if (stale) return stale;
      }
    }
    try { if (budget) await budget.acquire(); } catch (e) {
      // Live-chart fallback: budget/cooldown must not blank the chart
      // when a cached copy exists (scanner keeps priority on credits).
      const stale = fallbackStaleCache && cache && cache.peek ? cache.peek(cacheKey) : null;
      if (stale) return stale;
      throw e;
    }
    const params = new URLSearchParams({
      symbol, interval, outputsize: String(limit),
      timezone: 'UTC', apikey: String(apiKey),
    });
    let res;
    try {
      res = await fetchWithTimeout(fetchImpl, `${baseUrl}/time_series?${params}`, {
        headers: { accept: 'application/json' },
      }, timeoutMs);
    } catch (e) {
      if (e.code === 'timeout') throw e;
      // Never echo the URL (it contains the key) in an error.
      throw new MarketDataError(`Twelve Data request failed for ${symbol}: ${e.message}`, 'provider_error');
    }
    let json = null;
    try { json = await readJsonWithTimeout(res, timeoutMs); } catch (e) { if (e.code === 'timeout') throw e; /* handled below */ }
    if (!res.ok || (json && json.status === 'error')) {
      const code = (json && Number(json.code)) || res.status;
      if (code === 429 && budget) {
        const retryAfter = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
        budget.noteRateLimited(retryAfter > 0 ? retryAfter * 1000 : 60000);
      }
      throw new MarketDataError(
        `Twelve Data error ${code} for ${symbol}: ${(json && json.message) || res.statusText || 'request failed'}`,
        code === 429 ? 'rate_limited' : 'provider_error');
    }
    const candles = parseTimeSeries(json, intervalMs);
    if (cache) cache.set(cacheKey, candles, now);
    return candles;
  }

  const fetchHourlyCandles = (instrument, opts={}) => fetchCandles(instrument, {...opts, interval:'1h', intervalMs:HOUR_MS});

  /**
   * Paginated H1 history for the Phase 4 backtest (5000 bars/request,
   * 1 credit each). Every page goes through the SAME RequestBudget as live
   * scanning (daily cap + per-minute pacing + 429 cooldown), so a backtest
   * can never silently exceed the free tier or starve the scanner beyond
   * the shared pacing. onPage({symbol, page, creditsUsed, bars}) reports
   * progress. The key stays in env; errors never include the URL.
   */
  async function fetchHistory(instrument, { years = 3, now = nowFn(), onPage = null, maxPages = 10 } = {}) {
    const symbol = instrument.providers.twelvedata;
    if (!configured) {
      throw new MarketDataError(
        `${instrument.symbol}: Twelve Data not configured (TWELVEDATA_API_KEY not set in host env) — backtest cannot fetch history`,
        'provider_not_configured');
    }
    const target = now - years * 365.25 * 24 * HOUR_MS;
    let endDate = null;
    let all = [];
    let credits = 0;
    let prevOldest = Infinity;
    while (credits < maxPages) {
      if (budget) await budget.acquire(); // shared daily cap + pacing
      const params = new URLSearchParams({
        symbol, interval: '1h', outputsize: '5000', timezone: 'UTC', apikey: String(apiKey),
      });
      if (endDate) params.set('end_date', endDate);
      let res;
      try {
        res = await fetchWithTimeout(fetchImpl, `${baseUrl}/time_series?${params}`,
          { headers: { accept: 'application/json' } }, Math.max(timeoutMs, 30000));
      } catch (e) {
        if (e.code === 'timeout') throw e;
        throw new MarketDataError(`Twelve Data history request failed for ${symbol}: ${e.message}`, 'provider_error');
      }
      credits += 1;
      let json = null;
      try { json = await readJsonWithTimeout(res, Math.max(timeoutMs, 30000)); } catch (e) { if (e.code === 'timeout') throw e; /* handled below */ }
      if (!res.ok || (json && json.status === 'error')) {
        const code = (json && Number(json.code)) || res.status;
        if (code === 429 && budget) {
          const retryAfter = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
          budget.noteRateLimited(retryAfter > 0 ? retryAfter * 1000 : 60000);
        }
        throw new MarketDataError(
          `Twelve Data error ${code} for ${symbol}: ${(json && json.message) || res.statusText || 'request failed'}`,
          code === 429 ? 'rate_limited' : 'provider_error');
      }
      const candles = parseTimeSeries(json);
      if (onPage) await onPage({
        symbol, page: credits, creditsUsed: credits, bars: candles.length,
        barsTotal: all.length + candles.length,
        oldest: candles.length ? new Date(candles[0].openTime).toISOString() : null,
      }); // awaited: caller pacing applies between pages
      if (!candles.length) break;
      // No-progress guard: if end_date pagination stops moving backwards
      // (provider ignoring end_date), stop instead of burning credits on
      // the same page until maxPages — recorded, never an infinite loop.
      if (candles[0].openTime >= prevOldest) {
        throw new MarketDataError(
          `Twelve Data history pagination made no progress for ${symbol} at page ${credits} `
          + `(oldest bar ${new Date(candles[0].openTime).toISOString()} did not move backwards)`,
          'provider_error');
      }
      prevOldest = candles[0].openTime;
      all = candles.concat(all);
      if (candles[0].openTime <= target || candles.length < 5000) break;
      endDate = new Date(candles[0].openTime - HOUR_MS).toISOString().slice(0, 19).replace('T', ' ');
    }
    const seen = new Map(all.map(c => [c.openTime, c]));
    const out = [...seen.values()].filter(c => c.openTime >= target).sort((a, b) => a.openTime - b.openTime);
    return { candles: out, creditsUsed: credits };
  }

  async function fetchPrice(instrument, { now = nowFn() } = {}) {
    const symbol = instrument.providers.twelvedata;
    if (!configured) throw new MarketDataError(`${instrument.symbol}: Twelve Data not configured`, 'provider_not_configured');
    if (budget) await budget.acquire();
    const params = new URLSearchParams({ symbol, apikey: String(apiKey) });
    let res;
    try { res = await fetchWithTimeout(fetchImpl, `${baseUrl}/price?${params}`, { headers: { accept: 'application/json' } }, timeoutMs); }
    catch (e) { if (e.code === 'timeout') throw e; throw new MarketDataError(`Twelve Data price failed for ${symbol}: ${e.message}`, 'provider_error'); }
    let json = null; try { json = await readJsonWithTimeout(res, timeoutMs); } catch (e) { if (e.code === 'timeout') throw e; }
    if (!res.ok || (json && json.status === 'error')) {
      const code = (json && Number(json.code)) || res.status;
      if (code === 429 && budget) budget.noteRateLimited(60000);
      throw new MarketDataError(`Twelve Data error ${code} for ${symbol}: ${(json && json.message) || 'request failed'}`, code === 429 ? 'rate_limited' : 'provider_error');
    }
    const price = Number(json && json.price);
    if (!Number.isFinite(price) || price <= 0) throw new MarketDataError(`Twelve Data price missing for ${symbol}`, 'provider_error');
    return price;
  }
  return { name: 'twelvedata', configured, fetchCandles, fetchHourlyCandles, fetchHistory, fetchPrice };
}

module.exports = { createTwelveDataProvider, parseTimeSeries, parseDateTimeUtc };
