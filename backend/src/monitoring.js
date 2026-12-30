'use strict';
/**
 * Phase 5 PR B — 5-minute monitoring helpers (pure, no I/O).
 *
 * The monitor is a server-side interval job, independent of the PWA: it
 * checks data freshness (from the latest scan), active-signal state/expiry,
 * news protection, the Telegram outbox, and provider failures every
 * MONITOR_INTERVAL_MINUTES (default 5). Entry generation stays with the
 * H1 scan and only on a NEW completed H1 candle (candle dedupe below);
 * the monitor never invents entries.
 *
 * Honest limits baked into every report this module produces:
 *  - Render free sleeps when idle: the monitor only runs while the process
 *    is awake. Heartbeats make the gaps measurable; they do not keep the
 *    host awake and this is NOT 24/7 monitoring.
 *  - Lower-timeframe (5m) resolution polling is crypto-only (Binance public
 *    data). Forex/gold are NOT polled at 5m: Twelve Data free tier is
 *    800 credits/day, so 5m polling 8 instruments would exhaust the quota
 *    (~2,304 credits/day) and starve the H1 scan. Their active signals
 *    resolve on completed H1 candles at scan time, as before.
 *  - Frozen V2 strategy parameters are untouched here.
 */

const DEFAULT_MONITOR_INTERVAL_MINUTES = 5;
const LOWER_TF_LIMITATION = '5m candle resolution is crypto-only (Binance public data). '
  + 'Active forex/gold signals get one Twelve Data /price quote cached 15 min '
  + '(96 credits/day per active instrument) for intraday SL/TP breach checks; '
  + 'full resolution still uses completed H1 candles at scan time.';
const RENDER_FREE_LIMITATION = 'Render free spins down when idle: the 5-minute monitor and the scan '
  + 'scheduler only run while the process is awake. Heartbeat gaps show the sleep; this is not 24/7 monitoring.';

/** MONITOR_INTERVAL_MINUTES: default 5, 0 disables, invalid falls back to 5. */
function monitorIntervalMinutes(env = process.env) {
  const raw = env ? env.MONITOR_INTERVAL_MINUTES : undefined;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_MONITOR_INTERVAL_MINUTES;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_MONITOR_INTERVAL_MINUTES;
  if (n === 0) return 0;
  return Math.min(60, Math.max(1, Math.round(n)));
}

/** SCAN_INTERVAL_MINUTES: 0 = scheduler off (existing behaviour). */
function scanIntervalMinutes(env = process.env) {
  const n = Number(env ? env.SCAN_INTERVAL_MINUTES : 0);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/** Start (ms) of the fixed interval window containing `now`. Idempotency key. */
function windowStartFor(now, intervalMs) {
  if (!intervalMs || intervalMs <= 0) return null;
  return Math.floor(now / intervalMs) * intervalMs;
}
function windowKeyFor(now, intervalMs) {
  const start = windowStartFor(now, intervalMs);
  return start === null ? null : new Date(start).toISOString();
}

/**
 * Whole interval windows skipped between the previous run's window and the
 * current one (process asleep/down). Recovery is ONE catch-up run for the
 * current window — missed windows are counted and reported, never replayed
 * (replaying stale windows would duplicate work and stale decisions).
 */
function missedWindowCount(previousWindowStart, currentWindowStart, intervalMs) {
  if (!intervalMs || intervalMs <= 0) return 0;
  if (!Number.isFinite(previousWindowStart) || !Number.isFinite(currentWindowStart)) return 0;
  const steps = Math.round((currentWindowStart - previousWindowStart) / intervalMs);
  return Math.max(0, steps - 1);
}

/**
 * In-process job lock: one scan/monitor job at a time in this process.
 * tryAcquire is for the monitor (skip if busy — the next window retries);
 * acquireWait is for scans (queue behind a short monitor run instead of
 * silently dropping a scheduled/manual scan). Single-instance only:
 * Render free runs one instance; this is not a distributed lock.
 */
function createJobLock() {
  let owner = null;
  let since = null;
  const waiters = [];
  function release() {
    owner = null; since = null;
    const next = waiters.shift();
    if (next) next();
  }
  return {
    get locked() { return owner !== null; },
    get owner() { return owner; },
    get since() { return since; },
    status() {
      return {
        locked: owner !== null, owner,
        since: since === null ? null : new Date(since).toISOString(),
        waiting: waiters.length,
        note: 'in-process lock (single Render instance); not a distributed lock',
      };
    },
    tryAcquire(name, now = Date.now()) {
      if (owner !== null) return null;
      owner = name; since = now;
      let released = false;
      return () => { if (!released) { released = true; release(); } };
    },
    async acquireWait(name, nowFn = Date.now) {
      // eslint-disable-next-line no-await-in-loop
      while (owner !== null) await new Promise(r => waiters.push(r));
      owner = name; since = nowFn();
      let released = false;
      return () => { if (!released) { released = true; release(); } };
    },
  };
}

function heartbeatWindowStart(heartbeat, intervalMs) {
  const detailStart = heartbeat && heartbeat.details && heartbeat.details.windowStart;
  const parsed = detailStart ? Date.parse(detailStart) : NaN;
  if (Number.isFinite(parsed)) return parsed;
  const at = Date.parse((heartbeat && (heartbeat.at || heartbeat.createdAt)) || '');
  return Number.isFinite(at) ? windowStartFor(at, intervalMs) : null;
}

/**
 * Gaps between completed monitor heartbeats (plus the open gap to `now`).
 * A gap > 1.5 intervals means windows were missed (host asleep/down).
 */
function heartbeatGaps(heartbeats = [], { now = Date.now(), intervalMinutes = DEFAULT_MONITOR_INTERVAL_MINUTES, limit = 20 } = {}) {
  const intervalMs = intervalMinutes * 60000;
  if (!intervalMs) return { gaps: [], missedWindowsTotal: 0, note: 'monitor disabled (MONITOR_INTERVAL_MINUTES=0)' };
  const completed = (heartbeats || [])
    .filter(h => h && h.source === 'monitor' && h.status === 'completed')
    .map(h => ({ at: Date.parse(h.at || h.createdAt || ''), windowStart: heartbeatWindowStart(h, intervalMs) }))
    .filter(h => Number.isFinite(h.at))
    .sort((a, b) => a.at - b.at);
  // One entry per window (a forced/manual run in the same window is not a gap).
  const byWindow = [];
  for (const h of completed) {
    if (!byWindow.length || byWindow[byWindow.length - 1].windowStart !== h.windowStart) byWindow.push(h);
  }
  const gaps = [];
  let missedTotal = 0;
  for (let i = 1; i < byWindow.length; i++) {
    const missed = missedWindowCount(byWindow[i - 1].windowStart, byWindow[i].windowStart, intervalMs);
    if (missed > 0) {
      missedTotal += missed;
      gaps.push({
        from: new Date(byWindow[i - 1].at).toISOString(),
        to: new Date(byWindow[i].at).toISOString(),
        gapMinutes: Math.round((byWindow[i].at - byWindow[i - 1].at) / 60000),
        missedWindows: missed,
      });
    }
  }
  let currentGap = null;
  if (byWindow.length) {
    const last = byWindow[byWindow.length - 1];
    const missedSoFar = missedWindowCount(last.windowStart, windowStartFor(now, intervalMs), intervalMs);
    if (now - last.at > intervalMs * 1.5) {
      currentGap = {
        lastCompletedAt: new Date(last.at).toISOString(),
        ageMinutes: Math.round((now - last.at) / 60000),
        missedWindowsSoFar: missedSoFar,
        note: 'no completed monitor heartbeat recently — process likely asleep/down (Render free) or monitor disabled',
      };
      missedTotal += missedSoFar;
    }
  }
  return {
    gaps: gaps.slice(-limit),
    gapCount: gaps.length,
    missedWindowsTotal: missedTotal,
    currentGap,
    completedMonitorHeartbeats: byWindow.length,
    note: 'Gaps are measured from durable monitor heartbeats; windows before the first heartbeat are unknown, not counted as missed.',
  };
}

const REJECTION_CATEGORIES = {
  adx: codes => codes.includes('ADX_TOO_LOW'),
  confluence: codes => codes.includes('CONFLUENCE_TOO_WEAK'),
  htf: codes => codes.includes('HTF_TREND_CONFLICT'),
  active: (codes, run) => codes.includes('ACTIVE_SIGNAL_EXISTS')
    || ['blocked_active_signal_exists', 'blocked_contradictory'].includes(run.decision),
  news: (codes, run) => codes.includes('NEWS_BLACKOUT') || run.decision === 'wait_for_news',
  license: codes => codes.includes('LICENSE_RESTRICTED') || codes.includes('RESEARCH_ONLY'),
  staleData: (codes, run) => codes.includes('STALE_DATA') || run.decision === 'blocked_entry_stale',
  missingCandles: (codes, run) => codes.includes('MISSING_CANDLES') || run.decision === 'provider_error',
  marketClosed: (codes, run) => codes.includes('MARKET_CLOSED') || run.decision === 'skipped_market_closed',
  duplicateCandle: (codes, run) => run.decision === 'blocked_duplicate_candle',
  cooldown: (codes, run) => run.decision === 'blocked_cooldown',
};

function codesOf(run) {
  if (Array.isArray(run.rejectionCodes)) return run.rejectionCodes;
  if (run.diagnostics && Array.isArray(run.diagnostics.rejectionCodes)) return run.diagnostics.rejectionCodes;
  return [];
}
function rate(count, total) {
  return total > 0 ? Math.round((count / total) * 10000) / 10000 : null;
}
function windowStats(timestampsMs, { windowStartMs, windowEndMs, intervalMinutes }) {
  const intervalMs = intervalMinutes * 60000;
  if (!intervalMs) {
    return {
      intervalMinutes: 0, expectedInWindow: null, completedWindows: null,
      expectedSinceFirstObserved: null, missedSinceFirstObserved: null,
      firstObservedAt: null, lastObservedAt: null,
      note: 'scheduler disabled (interval 0); expected/missed windows are not defined',
    };
  }
  const buckets = new Set(timestampsMs.map(t => windowStartFor(t, intervalMs)));
  const sorted = [...timestampsMs].sort((a, b) => a - b);
  const expectedInWindow = Math.max(0, Math.floor((windowEndMs - windowStartMs) / intervalMs));
  let expectedSinceFirst = null;
  let missedSinceFirst = null;
  if (sorted.length) {
    const firstBucket = windowStartFor(sorted[0], intervalMs);
    const lastBucket = windowStartFor(windowEndMs, intervalMs);
    expectedSinceFirst = Math.max(1, Math.round((lastBucket - firstBucket) / intervalMs) + 1);
    missedSinceFirst = Math.max(0, expectedSinceFirst - buckets.size);
  }
  return {
    intervalMinutes,
    expectedInWindow,
    completedWindows: buckets.size,
    expectedSinceFirstObserved: expectedSinceFirst,
    missedSinceFirstObserved: missedSinceFirst,
    firstObservedAt: sorted.length ? new Date(sorted[0]).toISOString() : null,
    lastObservedAt: sorted.length ? new Date(sorted[sorted.length - 1]).toISOString() : null,
    note: 'expectedInWindow assumes the process was awake for the whole window; '
      + 'missedSinceFirstObserved only counts from the first observed run in the window '
      + '(earlier sleep/deploy time is unknown, never invented).',
  };
}

/**
 * Frequency diagnostics from scan_runs + heartbeats + Telegram outbox:
 * expected vs completed vs missed scan/monitor windows, rejection rates
 * (ADX/confluence/HTF/active/news/license/...), approved signals and
 * Telegram deliveries. Coverage is reported, never assumed.
 */
function frequencyDiagnostics({
  scanRuns = [], heartbeats = [], outbox = [],
  now = Date.now(), window = '24h', windowMs = 24 * 3600000,
  scanInterval = 15, monitorInterval = DEFAULT_MONITOR_INTERVAL_MINUTES,
} = {}) {
  const since = now - windowMs;
  const inWindow = (scanRuns || []).filter(r => {
    const t = Date.parse(r.scannedAt || '');
    return Number.isFinite(t) && t >= since && t <= now;
  });
  const decisions = {};
  const categoryCounts = Object.fromEntries(Object.keys(REJECTION_CATEGORIES).map(k => [k, 0]));
  let approved = 0;
  for (const run of inWindow) {
    decisions[run.decision || 'unknown'] = (decisions[run.decision || 'unknown'] || 0) + 1;
    if (run.decision === 'signal_created') approved += 1;
    const codes = codesOf(run);
    for (const [name, test] of Object.entries(REJECTION_CATEGORIES)) {
      if (test(codes, run)) categoryCounts[name] += 1;
    }
  }
  const total = inWindow.length;
  const rejectionRates = {};
  for (const [name, count] of Object.entries(categoryCounts)) {
    rejectionRates[name] = { count, rate: rate(count, total) };
  }
  const scanTimes = inWindow.map(r => Date.parse(r.scannedAt)).filter(Number.isFinite);
  // Distinct scan instants: one scan writes one row per instrument, so
  // window completion is measured on buckets, not raw rows.
  const monitorCompletedTimes = (heartbeats || [])
    .filter(h => h && h.source === 'monitor' && h.status === 'completed')
    .map(h => Date.parse(h.at || h.createdAt || ''))
    .filter(t => Number.isFinite(t) && t >= since && t <= now);
  const outboxInWindow = (outbox || []).filter(o => {
    const t = Date.parse(o.createdAt || '');
    return Number.isFinite(t) && t >= since && t <= now;
  });
  const telegramCounts = { pending: 0, sent: 0, failed: 0, suppressed: 0 };
  const telegramSentByKind = {};
  for (const o of outboxInWindow) {
    if (telegramCounts[o.status] !== undefined) telegramCounts[o.status] += 1;
    if (o.status === 'sent') telegramSentByKind[o.kind || 'unknown'] = (telegramSentByKind[o.kind || 'unknown'] || 0) + 1;
  }
  const oldest = scanTimes.length ? Math.min(...scanTimes) : null;
  const newest = scanTimes.length ? Math.max(...scanTimes) : null;
  return {
    window,
    windowStart: new Date(since).toISOString(),
    windowEnd: new Date(now).toISOString(),
    coverage: {
      scanRunsInWindow: total,
      oldestScanAt: oldest === null ? null : new Date(oldest).toISOString(),
      newestScanAt: newest === null ? null : new Date(newest).toISOString(),
      heartbeatsInWindow: (heartbeats || []).filter(h => {
        const t = Date.parse((h && (h.at || h.createdAt)) || '');
        return Number.isFinite(t) && t >= since && t <= now;
      }).length,
      note: 'Counts cover only rows actually recorded in the window. Legacy scan_runs without '
        + 'rejection codes count under decisions only; codes are never back-filled or invented. '
        + 'A sleeping Render free process records nothing — absence is shown as missed windows, not filled in.',
    },
    scanWindows: windowStats(scanTimes, { windowStartMs: since, windowEndMs: now, intervalMinutes: scanInterval }),
    monitorWindows: windowStats(monitorCompletedTimes, { windowStartMs: since, windowEndMs: now, intervalMinutes: monitorInterval }),
    decisions,
    approved: { signalsCreated: approved, approvalRate: rate(approved, total) },
    rejectionRates,
    telegramDeliveries: {
      ...telegramCounts,
      sentByKind: telegramSentByKind,
      note: 'Outbox entries created in the window. Suppressed = app-only allowlist (gold/majors), recorded, not a failure.',
    },
  };
}

/**
 * Stale-instrument check from the latest scan rows (no provider fetch:
 * freshness monitoring must not burn Twelve Data quota every 5 minutes).
 * entries: [{symbol, instrument, assetClass, latest}]
 */
function staleInstruments(entries = [], { now = Date.now(), maxLatestAgeMs = 2 * 3600000 } = {}) {
  const stale = [];
  const fresh = [];
  for (const entry of entries || []) {
    const latest = entry.latest || null;
    const reasons = [];
    let latestScanAt = null;
    let ageMinutes = null;
    if (!latest) {
      reasons.push('no latest scan recorded yet');
    } else {
      latestScanAt = latest.createdAt || latest.scannedAt || null;
      const t = latestScanAt ? Date.parse(latestScanAt) : NaN;
      if (Number.isFinite(t)) {
        ageMinutes = Math.round((now - t) / 60000);
        if (now - t > maxLatestAgeMs) reasons.push(`latest scan is ${ageMinutes} minutes old`);
      }
      if (latest.stale) reasons.push('latest scan reported stale market data');
      if (latest.direction === 'DATA_UNAVAILABLE' || latest.status === 'DATA_UNAVAILABLE') {
        reasons.push(`latest scan data unavailable (${latest.error || 'provider_error'})`);
      }
      const freshness = latest.diagnostics && latest.diagnostics.dataFreshness;
      if (freshness && freshness.stale) reasons.push('diagnostics dataFreshness.stale=true');
    }
    const row = {
      symbol: entry.symbol, instrument: entry.instrument || null,
      assetClass: entry.assetClass || null,
      latestDirection: latest ? (latest.direction || latest.status || null) : null,
      latestScanAt, ageMinutes,
      sourceCandleCloseTime: latest && latest.sourceCandleCloseTime
        ? new Date(latest.sourceCandleCloseTime).toISOString() : null,
      stale: reasons.length > 0, reasons,
    };
    (row.stale ? stale : fresh).push(row);
  }
  return {
    stale, freshCount: fresh.length, staleCount: stale.length,
    checkedAt: new Date(now).toISOString(),
    note: 'Freshness is read from the latest scan rows only — the 5-minute monitor spends no '
      + 'Twelve Data quota re-fetching candles. A MARKET_CLOSED / WAIT_FOR_NEWS row is only stale if it is old or data was unavailable.',
  };
}

const EVALUATED_DECISIONS = decision => decision === 'signal_created'
  || decision === 'no_trade'
  || (typeof decision === 'string' && decision.startsWith('blocked_'));

/**
 * Entry generation only on a NEW completed H1 candle: if this instrument's
 * source candle was already evaluated (a prior scan_run with the same
 * sourceCandleCloseTime) or already produced a signal, a repeated scan of
 * the same candle must not create a duplicate — even after cooldown expiry
 * or the first signal closing. Provider-error / news-wait rows carry no
 * source candle, so a later retry of the same candle can still create.
 */
function hasEvaluatedCandle({ scanRuns = [], signals = [], symbol = null, instrument = null, sourceCandleCloseTime = null } = {}) {
  if (!sourceCandleCloseTime) return { duplicate: false, reason: null, priorDecision: null, priorSignalId: null };
  const sameInstrument = row => (symbol && row.symbol === symbol)
    || (instrument && (row.instrument === instrument || row.symbol === instrument));
  const priorSignal = (signals || []).find(s => sameInstrument(s)
    && Number(s.sourceCandleCloseTime) === Number(sourceCandleCloseTime));
  if (priorSignal) {
    return {
      duplicate: true, reason: 'signal_already_created_for_candle',
      priorDecision: 'signal_created', priorSignalId: priorSignal.id,
    };
  }
  const priorRun = (scanRuns || []).find(r => sameInstrument(r)
    && Number(r.sourceCandleCloseTime) === Number(sourceCandleCloseTime)
    && EVALUATED_DECISIONS(r.decision));
  if (priorRun) {
    return {
      duplicate: true, reason: 'candle_already_evaluated',
      priorDecision: priorRun.decision, priorSignalId: priorRun.signalId || null,
    };
  }
  return { duplicate: false, reason: null, priorDecision: null, priorSignalId: null };
}

module.exports = {
  DEFAULT_MONITOR_INTERVAL_MINUTES,
  LOWER_TF_LIMITATION, RENDER_FREE_LIMITATION,
  monitorIntervalMinutes, scanIntervalMinutes,
  windowStartFor, windowKeyFor, missedWindowCount,
  createJobLock, heartbeatGaps, frequencyDiagnostics,
  staleInstruments, hasEvaluatedCandle,
};
