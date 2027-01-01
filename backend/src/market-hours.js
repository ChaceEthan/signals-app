'use strict';
/**
 * Market-hours realism: when is forex/gold actually trading?
 *
 * Crypto (tradingHours '24_7') is always open. Forex/metals trade 24/5:
 * Sunday 22:00 UTC -> Friday 22:00 UTC (approximation of 17:00 New York;
 * shifts 1h in US daylight saving, fails closed — see instruments.js).
 *
 * On top of the weekend, major holidays close the forex/gold market even
 * on a weekday. Isaac caught this on Fri 2027-01-01 (New Year's Day):
 * the app created a USD/JPY signal at 08:03 CAT and showed a EUR/USD
 * candle closing 07:59 CAT as if the market were live. It was not.
 *
 * Holiday calendar (conservative, documented — full-day closures only):
 *   - New Year's Day        Jan 1
 *   - Good Friday           computed from Easter (Western)
 *   - Christmas Day         Dec 25
 *   - Boxing Day            Dec 26
 * Fixed-date holidays use observed shifts: Saturday -> closed the Friday
 * before, Sunday -> closed the Monday after (standard bank practice).
 * Thin-but-open days (Jul 4, Thanksgiving, Dec 24/31) are NOT closed
 * here; the stale-data guard in marketdata.js covers a feed that stops
 * printing fresh completed candles on those days.
 *
 * A holiday closes the whole UTC day. That is deliberately conservative
 * (some centres reopen late on Jan 1 / Dec 26): failing closed means no
 * signal on a dead market, which is the safe direction for paper signals
 * people might copy.
 */

const HOUR_MS = 3600000;

/** Western Easter Sunday for a year (Anonymous Gregorian computus). */
function easterSunday(year) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31); // 3=Mar, 4=Apr
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return Date.UTC(year, month - 1, day);
}

function utcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Holiday name for a UTC calendar day, or null. Checks the day itself
 * plus observed shifts of fixed-date holidays in adjacent years
 * (e.g. Jan 1 2028 is a Saturday -> Fri Dec 31 2027 is the observed
 * New Year's closure).
 */
function holidayOn(ms) {
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  const key = utcDayKey(ms);
  for (const y of [year - 1, year, year + 1]) {
    const fixed = [
      [Date.UTC(y, 0, 1), "New Year's Day"],
      [Date.UTC(y, 11, 25), 'Christmas Day'],
      [Date.UTC(y, 11, 26), 'Boxing Day'],
    ];
    const fixedKeys = new Set(fixed.map(([ms]) => utcDayKey(ms)));
    for (const [dayMs, name] of fixed) {
      const dow = new Date(dayMs).getUTCDay();
      // Saturday -> Friday before, unless that Friday is itself a
      // holiday (Boxing Day Sat after Christmas Fri -> Monday).
      const observed = dow === 6
        ? (fixedKeys.has(utcDayKey(dayMs - 24 * HOUR_MS))
          ? dayMs + 2 * 24 * HOUR_MS : dayMs - 24 * HOUR_MS)
        : dow === 0 ? dayMs + 24 * HOUR_MS : dayMs;
      if (utcDayKey(observed) === key) {
        return observed === dayMs ? name : `${name} (observed)`;
      }
    }
    const goodFriday = easterSunday(y) - 2 * 24 * HOUR_MS;
    if (utcDayKey(goodFriday) === key) return 'Good Friday';
  }
  return null;
}

/** Weekend rule only (no holidays): Fri 22:00 UTC -> Sun 22:00 UTC closed. */
function weekendClosed(now) {
  const d = new Date(now);
  const day = d.getUTCDay(); // 0 Sun .. 6 Sat
  const hour = d.getUTCHours();
  if (day === 6) return true;
  if (day === 0 && hour < 22) return true;
  if (day === 5 && hour >= 22) return true;
  return false;
}

/**
 * Full market state for an instrument at `now` (ms epoch):
 * { open, reason: 'open'|'24_7'|'weekend'|'holiday', holiday,
 *   label, nextOpenAt (ISO, when closed) }
 */
function marketState(instrument, now = Date.now()) {
  if (!instrument || instrument.tradingHours === '24_7') {
    return { open: true, reason: '24_7', holiday: null, label: 'Open 24/7 (crypto)', nextOpenAt: null };
  }
  const holiday = holidayOn(now);
  if (holiday) {
    return {
      open: false, reason: 'holiday', holiday,
      label: `Market closed — ${holiday} holiday`,
      nextOpenAt: nextOpenAt(now),
      closedSince: new Date(closedSinceAt(now)).toISOString(),
    };
  }
  if (weekendClosed(now)) {
    return {
      open: false, reason: 'weekend', holiday: null,
      label: 'Market closed — weekend',
      nextOpenAt: nextOpenAt(now),
      closedSince: new Date(closedSinceAt(now)).toISOString(),
    };
  }
  return { open: true, reason: 'open', holiday: null, label: 'Market open', nextOpenAt: null };
}

function isOpenAt(now) {
  return !holidayOn(now) && !weekendClosed(now);
}

/**
 * Start of the current closure (ms), or null when open. Closure
 * boundaries are hour-aligned (Fri 22:00 UTC weekend, 00:00 UTC
 * holiday), so walk back hour by hour to the first closed instant.
 * Chart candles at/after this instant are not real trading — a feed
 * may keep printing indicative ticks on a holiday (Isaac's screenshot
 * 2027-01-01 showed a USD/JPY M15 candle closing 08:29 CAT on New
 * Year's Day) and those must be trimmed, never shown as live.
 */
function closedSinceAt(now) {
  if (isOpenAt(now)) return null;
  let t = Math.floor(now / HOUR_MS) * HOUR_MS;
  for (let i = 0; i < 24 * 14; i++, t -= HOUR_MS) {
    if (isOpenAt(t - 1)) return t;
  }
  return t;
}

/** Next forex/gold open after `now`, scanning hour boundaries up to 10 days. */
function nextOpenAt(now) {
  let t = Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS;
  for (let i = 0; i < 24 * 10; i++, t += HOUR_MS) {
    if (isOpenAt(t)) return new Date(t).toISOString();
  }
  return null;
}

/** Summary for API/Home banner: forex+gold state + crypto always open. */
function marketHoursSummary(now = Date.now()) {
  const fx = marketState({ tradingHours: 'forex_24_5' }, now);
  return {
    forexGoldOpen: fx.open,
    forexGoldReason: fx.reason,
    holiday: fx.holiday,
    label: fx.open
      ? 'Forex & gold market open · Crypto open 24/7'
      : `${fx.label}. Forex & gold signals are paused — crypto (BTC/ETH/SOL) still trades 24/7.`,
    nextOpenAt: fx.nextOpenAt,
    cryptoOpen: true,
  };
}

module.exports = {
  marketState, marketHoursSummary, holidayOn, weekendClosed, easterSunday, closedSinceAt, isOpenAt,
};
