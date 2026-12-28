'use strict';
/**
 * Trading-session engine (Phase 3).
 *
 * Sessions are defined in LOCAL time of each financial centre and converted
 * with Intl timeZone rules, so daylight-saving shifts are handled by the
 * platform tz database — no hardcoded UTC offsets (the classic DST bug).
 *
 * Local windows are the usual approximate conventions (brokers differ):
 *   Sydney 07:00-16:00 Australia/Sydney, Tokyo 09:00-18:00 Asia/Tokyo,
 *   London 08:00-17:00 Europe/London, New York 08:00-17:00 America/New_York.
 *
 * Phase 3 use is RECORD + DISPLAY only: every scan run stores the active
 * sessions/overlaps so Phase 4 backtests can measure per-session behaviour.
 * There is deliberately NO session gate on signals yet — gating on a session
 * without out-of-sample evidence would be inventing an edge. A gate can be
 * added later (env-configured, off by default) once Phase 4 measures it.
 */

const SESSION_DEFS = [
  { name: 'Sydney', timeZone: 'Australia/Sydney', open: '07:00', close: '16:00' },
  { name: 'Tokyo', timeZone: 'Asia/Tokyo', open: '09:00', close: '18:00' },
  { name: 'London', timeZone: 'Europe/London', open: '08:00', close: '17:00' },
  { name: 'New York', timeZone: 'America/New_York', open: '08:00', close: '17:00' },
];

const dtfCache = new Map();
function formatter(timeZone) {
  if (!dtfCache.has(timeZone)) {
    dtfCache.set(timeZone, new Intl.DateTimeFormat('en-US', {
      timeZone, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }));
  }
  return dtfCache.get(timeZone);
}

/** Wall-clock parts of instant `ms` in `timeZone`. */
function zonedParts(ms, timeZone) {
  const parts = {};
  for (const p of formatter(timeZone).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  // Some ICU builds report midnight as hour 24.
  if (parts.hour === 24) parts.hour = 0;
  return parts;
}

/**
 * Convert a local wall-clock date/time in `timeZone` to a UTC epoch ms.
 * Standard two-pass offset correction; exact except inside the repeated /
 * skipped hour on DST transition days, where it lands within that hour —
 * acceptable for session windows and release times (none are scheduled in
 * the 02:00-03:00 transition hour).
 */
function zonedTimeToUtc({ year, month, day, hour = 0, minute = 0 }, timeZone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const offsetAt = ms => {
    const p = zonedParts(ms, timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms;
  };
  let utc = guess - offsetAt(guess);
  const refined = guess - offsetAt(utc);
  if (refined !== utc) utc = refined;
  return utc;
}

function parseHm(hm) {
  const [h, m] = String(hm).split(':').map(Number);
  return { hour: h, minute: m || 0 };
}

/** UTC open/close instants of one session on the local date containing `now`. */
function sessionWindowUtc(def, now) {
  const local = zonedParts(now, def.timeZone);
  const open = zonedTimeToUtc({ ...local, ...parseHm(def.open) }, def.timeZone);
  let close = zonedTimeToUtc({ ...local, ...parseHm(def.close) }, def.timeZone);
  if (close <= open) close += 24 * 3600 * 1000; // overnight definition guard
  return { open, close };
}

/**
 * Session state at `now` (ms epoch).
 * Returns per-session {name, timeZone, localOpen, localClose, openUtc,
 * closeUtc, active} plus activeNames and overlaps (pairs both active).
 * Note: forex weekend closure is handled by isMarketOpen in instruments.js;
 * this reports clock sessions, and callers combine the two.
 */
function sessionsAt(now = Date.now()) {
  const sessions = SESSION_DEFS.map(def => {
    // A session that opened on the previous local date can still be active
    // after local midnight only for overnight windows; ours close same-day,
    // but check both today's and yesterday's window to stay correct if a
    // definition is ever changed to overnight.
    let window = sessionWindowUtc(def, now);
    if (now < window.open) {
      const yesterday = sessionWindowUtc(def, now - 24 * 3600 * 1000);
      if (now >= yesterday.open && now < yesterday.close) window = yesterday;
    }
    return {
      name: def.name,
      timeZone: def.timeZone,
      localOpen: def.open,
      localClose: def.close,
      openUtc: new Date(window.open).toISOString(),
      closeUtc: new Date(window.close).toISOString(),
      active: now >= window.open && now < window.close,
    };
  });
  const activeNames = sessions.filter(s => s.active).map(s => s.name);
  const overlaps = [];
  for (let i = 0; i < activeNames.length; i++) {
    for (let j = i + 1; j < activeNames.length; j++) {
      overlaps.push(`${activeNames[i]}+${activeNames[j]}`);
    }
  }
  return { at: new Date(now).toISOString(), sessions, active: activeNames, overlaps };
}

module.exports = { SESSION_DEFS, sessionsAt, zonedParts, zonedTimeToUtc };
