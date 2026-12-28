'use strict';
/**
 * Economic calendar + news protection (Phase 3).
 *
 * Provider abstraction: a calendar provider returns normalized events
 * {id, seriesId, name, currency, impact, at (ISO UTC), timeZone, localTime,
 *  timeIsApproximate, forecast, actual, source, lastVerified,
 *  windowBeforeMinutes, windowAfterMinutes}.
 * The default provider is OfficialScheduleProvider: a curated seed
 * (config/calendar.json) transcribed ONLY from official publisher schedules
 * (Fed, BLS, ECB, BoE, BoJ, RBA, BoC, SNB, RBNZ), each series carrying its
 * source URL + lastVerified date.
 *
 * Honest limits at $0:
 *  - NO Forex Factory / Investing.com data: no official API and their terms
 *    bar redistributing the calendar compilation in an app.
 *  - forecast/actual are always null here: consensus forecasts are a
 *    licensed survey product; we never invent them. The UI shows "—".
 *  - Schedule-only protection: we pause around known release TIMES. We do
 *    not know the surprise, and unscheduled news is not covered (manual
 *    kill switch: NEWS_KILL_SWITCH_UNTIL).
 *  - Curated dates go stale: if the newest lastVerified is >35 days old,
 *    status reports calendarStale=true so the app warns instead of silently
 *    claiming protection. Refresh procedure is in README.
 *
 * News protection: default 30 min before / 30 min after a high-impact event
 * for instruments involving that currency (EUR/USD is blocked by EUR *or*
 * USD events; XAU/USD by USD). Series can widen their own window (FOMC/ECB
 * press conferences +90 min; BoJ decision day +/-5h, no fixed time).
 * Medium-impact events are display-only unless NEWS_BLOCK_MEDIUM=true.
 * Crypto is exempt by default (NEWS_CRYPTO_EXEMPT=false to include it).
 * The decision is WAIT_FOR_NEWS — distinct from NO_TRADE — recorded in
 * scan_runs; no Telegram message is sent for it (no spam), and active
 * signals are flagged news-risk, never auto-closed by the pause.
 */
const fs = require('fs');
const path = require('path');
const { zonedTimeToUtc } = require('./sessions');

const DEFAULT_CONFIG = path.join(__dirname, '..', 'config', 'calendar.json');
const STALE_AFTER_DAYS = 35;

function validateSeries(series, index) {
  const where = `calendar series[${index}]${series && series.id ? ` (${series.id})` : ''}`;
  if (!series || typeof series !== 'object') throw new Error(`${where}: not an object`);
  for (const field of ['id', 'name', 'currency', 'timeZone', 'localTime', 'source', 'lastVerified']) {
    if (!series[field]) throw new Error(`${where}: missing ${field}`);
  }
  if (!['high', 'medium', 'low'].includes(series.impact)) {
    throw new Error(`${where}: impact must be high|medium|low`);
  }
  if (!Array.isArray(series.dates) || !series.dates.length) {
    throw new Error(`${where}: dates must be a non-empty array`);
  }
  for (const d of series.dates) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`${where}: bad date ${d} (want YYYY-MM-DD)`);
  }
  if (!/^\d{2}:\d{2}$/.test(series.localTime)) throw new Error(`${where}: localTime must be HH:MM`);
  return series;
}

/** Expand one curated series into normalized events (UTC instants via tz rules). */
function expandSeries(series) {
  const [hour, minute] = series.localTime.split(':').map(Number);
  return series.dates.map(date => {
    const [year, month, day] = date.split('-').map(Number);
    const atMs = zonedTimeToUtc({ year, month, day, hour, minute }, series.timeZone);
    return {
      id: `${series.id}:${date}`,
      seriesId: series.id,
      name: series.name,
      currency: series.currency,
      impact: series.impact,
      at: new Date(atMs).toISOString(),
      atMs,
      timeZone: series.timeZone,
      localDate: date,
      localTime: series.localTime,
      timeIsApproximate: series.timeIsApproximate === true,
      forecast: null, // licensed data; never invented at $0
      actual: null,
      source: series.source,
      lastVerified: series.lastVerified,
      windowBeforeMinutes: series.windowBeforeMinutes ?? null,
      windowAfterMinutes: series.windowAfterMinutes ?? null,
      note: series.note || null,
    };
  });
}

class OfficialScheduleProvider {
  constructor(seriesList) {
    this.name = 'official-schedule';
    this.series = seriesList;
    this.events = seriesList.flatMap(expandSeries).sort((a, b) => a.atMs - b.atMs);
  }

  /** Events with atMs in [fromMs, toMs], chronological. */
  eventsBetween(fromMs, toMs) {
    return this.events.filter(e => e.atMs >= fromMs && e.atMs <= toMs);
  }

  upcoming(now, limit = 20) {
    return this.events.filter(e => e.atMs >= now).slice(0, limit);
  }

  coverage() {
    const lastVerified = this.series.map(s => s.lastVerified).sort().at(-1) || null;
    return {
      provider: this.name,
      series: this.series.length,
      events: this.events.length,
      currencies: [...new Set(this.series.map(s => s.currency))].sort(),
      firstEvent: this.events.length ? this.events[0].at : null,
      lastEvent: this.events.length ? this.events.at(-1).at : null,
      lastVerified,
    };
  }
}

function loadCalendar(env = process.env) {
  const configPath = env.CALENDAR_CONFIG || DEFAULT_CONFIG;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    throw new Error(`calendar: cannot read/parse ${configPath}: ${e.message}`);
  }
  const list = Array.isArray(raw) ? raw : raw.series;
  if (!Array.isArray(list) || !list.length) {
    throw new Error(`calendar: ${configPath} has no series array`);
  }
  return new OfficialScheduleProvider(list.map(validateSeries));
}

function newsConfig(env = process.env) {
  const num = (v, dflt) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : dflt;
  };
  return {
    enabled: env.NEWS_PROTECTION_ENABLED !== 'false',
    beforeMinutes: num(env.NEWS_WINDOW_BEFORE_MINUTES, 30),
    afterMinutes: num(env.NEWS_WINDOW_AFTER_MINUTES, 30),
    blockMedium: env.NEWS_BLOCK_MEDIUM === 'true',
    cryptoExempt: env.NEWS_CRYPTO_EXEMPT !== 'false',
    killSwitchUntil: env.NEWS_KILL_SWITCH_UNTIL || null,
  };
}

/** Currencies whose news can move this instrument. XAU/USD -> [XAU, USD]. */
function instrumentCurrencies(instrument) {
  if (!instrument) return [];
  // USDT/USDC quoted crypto still moves on USD news when crypto is not exempt.
  const normalize = c => (c === 'USDT' || c === 'USDC' ? 'USD' : c);
  return [instrument.base, instrument.quote].filter(Boolean).map(normalize);
}

function eventWindow(event, cfg) {
  const before = (event.windowBeforeMinutes ?? cfg.beforeMinutes) * 60000;
  const after = (event.windowAfterMinutes ?? cfg.afterMinutes) * 60000;
  return { startMs: event.atMs - before, endMs: event.atMs + after };
}

function publicEvent(event, cfg, now) {
  const { startMs, endMs } = eventWindow(event, cfg);
  const { atMs, ...rest } = event;
  return {
    ...rest,
    windowStart: new Date(startMs).toISOString(),
    windowEnd: new Date(endMs).toISOString(),
    inWindowNow: now >= startMs && now <= endMs,
  };
}

/**
 * Protection check for one instrument at `now`.
 * Returns {blocked, state: 'WAIT_FOR_NEWS'|'CLEAR', reason, events:[...]}.
 * Boundary: blocked from windowStart through windowEnd inclusive.
 */
function protectionFor(provider, instrument, now, cfg) {
  if (!cfg.enabled) return { blocked: false, state: 'CLEAR', reason: 'news protection disabled by env', events: [] };
  if (cfg.killSwitchUntil) {
    const untilMs = Date.parse(cfg.killSwitchUntil);
    if (Number.isFinite(untilMs) && now <= untilMs) {
      return {
        blocked: true, state: 'WAIT_FOR_NEWS', events: [],
        reason: `Manual news kill switch active until ${new Date(untilMs).toISOString()} (unscheduled news)`,
        killSwitchUntil: new Date(untilMs).toISOString(),
      };
    }
  }
  if (instrument && instrument.assetClass === 'crypto' && cfg.cryptoExempt) {
    return { blocked: false, state: 'CLEAR', reason: 'crypto exempt from news protection (NEWS_CRYPTO_EXEMPT)', events: [] };
  }
  const currencies = instrumentCurrencies(instrument);
  // Search a generous span; per-event windows decide the exact boundary.
  const candidates = provider.eventsBetween(now - 24 * 3600 * 1000, now + 24 * 3600 * 1000);
  const blocking = candidates.filter(event => {
    if (!currencies.includes(event.currency)) return false;
    if (event.impact === 'medium' && !cfg.blockMedium) return false;
    if (event.impact === 'low') return false;
    const { startMs, endMs } = eventWindow(event, cfg);
    return now >= startMs && now <= endMs;
  });
  if (!blocking.length) return { blocked: false, state: 'CLEAR', reason: null, events: [] };
  const names = blocking.map(e => `${e.currency} ${e.name} at ${e.at}`).join('; ');
  return {
    blocked: true,
    state: 'WAIT_FOR_NEWS',
    reason: `News protection window: ${names}. No new signal until the window ends; existing signals are NOT auto-closed.`,
    events: blocking.map(e => publicEvent(e, cfg, now)),
  };
}

/** Calendar status for /api/status + /api/calendar (honest limits included). */
function calendarStatus(provider, cfg, now = Date.now()) {
  const coverage = provider.coverage();
  const verifiedMs = coverage.lastVerified ? Date.parse(`${coverage.lastVerified}T00:00:00Z`) : NaN;
  const stale = !Number.isFinite(verifiedMs) || (now - verifiedMs) > STALE_AFTER_DAYS * 24 * 3600 * 1000;
  const upcoming = provider.upcoming(now, 10).map(e => publicEvent(e, cfg, now));
  const activeWindows = provider
    .eventsBetween(now - 24 * 3600 * 1000, now + 24 * 3600 * 1000)
    .map(e => publicEvent(e, cfg, now))
    .filter(e => e.inWindowNow && (e.impact === 'high' || (e.impact === 'medium' && cfg.blockMedium)));
  return {
    ...coverage,
    calendarStale: stale,
    staleWarning: stale
      ? `Calendar last verified ${coverage.lastVerified} (> ${STALE_AFTER_DAYS} days ago): dates may be outdated — re-verify official schedules (README refresh procedure) before trusting news protection.`
      : null,
    protection: {
      enabled: cfg.enabled,
      windowBeforeMinutes: cfg.beforeMinutes,
      windowAfterMinutes: cfg.afterMinutes,
      blockMedium: cfg.blockMedium,
      cryptoExempt: cfg.cryptoExempt,
      killSwitchUntil: cfg.killSwitchUntil,
      activeWindows,
    },
    upcoming,
    limits: 'Official release schedules only (Fed/BLS/ECB/BoE/BoJ/RBA/BoC/SNB/RBNZ). No Forex Factory/Investing data, no forecast/actual values at $0 (shown as null), unscheduled news not covered except manual kill switch. Impact ratings are our own judgement.',
  };
}

module.exports = {
  loadCalendar, OfficialScheduleProvider, expandSeries, validateSeries,
  newsConfig, protectionFor, instrumentCurrencies, calendarStatus, publicEvent,
  STALE_AFTER_DAYS,
};
