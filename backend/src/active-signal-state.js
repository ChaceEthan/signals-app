'use strict';
/**
 * Active-signal state vs latest-scan decision (Phase 5 PR A).
 *
 * Bug fixed here: an already-active paper signal (e.g. Gold SELL) was
 * hidden on the market card whenever the NEXT scan said NO_TRADE,
 * because the card rendered only the latest scan. Those are three
 * different facts and this pure module keeps them separate:
 *
 *  1. scanDecision        — what the latest scan decided about opening
 *                           a NEW signal (NO_TRADE / WAIT_FOR_NEWS /
 *                           DATA_UNAVAILABLE / MARKET_CLOSED /
 *                           APPROVED_EXPERIMENTAL_SIGNAL).
 *  2. activeSignal        — a previously approved signal that is still
 *                           open. A NO_TRADE scan does not close it,
 *                           hide it, or replace its levels.
 *  3. publishingEligibility — whether a signal for this instrument may
 *                           be published to Telegram. Gold/majors are
 *                           publishing-restricted (app-only) yet can
 *                           still have a real active paper signal;
 *                           "restricted" must never read as "no signal".
 *
 * Display only: frozen V2 parameters are mirrored from diagnostics for
 * the passed/failed checklist and are never changed here. No entry,
 * TP, SL or unrealized R is invented — missing inputs stay null with
 * an honest note. Unrealized R, when calculable, is gross (before
 * costs) off the latest scan reference price, not a live tick.
 */
const { presentLatest } = require('./presentation');
const { FROZEN_V2 } = require('./diagnostics');
const { lifecycleOf } = require('./lifecycle');
const { normalizeSymbol } = require('./paper-focus');

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round = (v, d = 3) => (v === null ? null : Math.round(v * 10 ** d) / 10 ** d);

function isoOf(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function symbolKeys(record) {
  if (!record) return [];
  return [record.symbol, record.instrument]
    .filter(Boolean).map(normalizeSymbol);
}

/** True when two records (latest scan / signal) are the same instrument. */
function sameInstrument(a, b) {
  const keysB = new Set(symbolKeys(b));
  return symbolKeys(a).some(k => keysB.has(k));
}

/** The still-open signal for an instrument, or null. Closed never counts. */
function findActiveSignal(latestOrSymbol, signals = []) {
  const probe = typeof latestOrSymbol === 'string'
    ? { symbol: latestOrSymbol } : latestOrSymbol;
  if (!probe) return null;
  return (signals || []).find(s => s && s.status === 'active'
    && ['BUY', 'SELL'].includes(s.direction)
    && sameInstrument(probe, s)) || null;
}

/**
 * Publishing eligibility, distinct from signal existence.
 * `allowed` is the Telegram allowlist verdict from the caller
 * (paper-focus telegramAllowed); null means "not evaluated".
 */
function publishingEligibility({ allowed = null, assetClass = null } = {}) {
  if (allowed === null || allowed === undefined) {
    return {
      telegramAllowed: null, publishingRestricted: null,
      status: 'UNKNOWN', label: 'Publishing eligibility unknown',
      codes: [],
      reason: 'Telegram allowlist was not evaluated for this view.',
    };
  }
  if (allowed) {
    return {
      telegramAllowed: true, publishingRestricted: false,
      status: 'TELEGRAM_ELIGIBLE', label: 'Telegram eligible (crypto paper)',
      codes: [],
      reason: 'On the Telegram allowlist; an approved paper signal may be published.',
    };
  }
  const codes = assetClass === 'forex'
    ? ['RESEARCH_ONLY', 'LICENSE_RESTRICTED']
    : assetClass === 'metal' ? ['LICENSE_RESTRICTED'] : [];
  return {
    telegramAllowed: false, publishingRestricted: true,
    status: 'PUBLISHING_RESTRICTED',
    label: 'Publishing restricted — app-only paper (not sent to Telegram)',
    codes,
    reason: assetClass === 'metal'
      ? 'Gold is app-only research/paper (Twelve Data free-tier licensing). '
        + 'Restricted publishing does not cancel or hide an active signal.'
      : assetClass === 'forex'
        ? 'Forex majors are app-only research (licensing + no proven edge in Phase 4/4b). '
          + 'Restricted publishing does not cancel or hide an active signal.'
        : 'Not on the Telegram allowlist. Restricted publishing does not '
          + 'cancel or hide an active signal.',
  };
}

/**
 * Passed/failed checklist for the latest scan's NEW-signal decision.
 * Publishing is deliberately not a scan check (see above). A check is
 * 'unknown' (passed: null) when the scan recorded no evidence for it,
 * never silently passed.
 */
function scanChecks(latest, { activeSignal = null } = {}) {
  const presented = latest && latest.confluence ? latest : presentLatest(latest || {});
  const codes = (latest && latest.diagnostics
    && latest.diagnostics.rejectionCodes) || [];
  const ind = (latest && latest.indicators) || {};
  const score = num(latest && latest.score);
  const adx = num(ind.adx);
  const status = presented ? presented.status : 'DATA_UNAVAILABLE';
  const check = (code, label, passed, detail) => ({
    code, label,
    status: passed === null ? 'unknown' : passed ? 'passed' : 'failed',
    passed, detail,
  });
  const checks = [
    check('CONFLUENCE', `Confluence at least ${FROZEN_V2.requiredScore}/${FROZEN_V2.maxScore} indicators`,
      score === null ? null : Math.abs(score) >= FROZEN_V2.requiredScore,
      score === null ? 'No confluence score recorded for this scan.'
        : `${Math.abs(score)}/${FROZEN_V2.maxScore} indicators (count, not a probability).`),
    check('ADX', `ADX at least ${FROZEN_V2.adxMinimum}`,
      adx === null ? null : adx >= FROZEN_V2.adxMinimum,
      adx === null ? 'ADX unavailable for this scan.' : `ADX ${adx}.`),
    check('HTF_TREND', 'H4 trend confirmation',
      codes.includes('HTF_TREND_CONFLICT') ? false
        : (!ind.higherTrend || ind.higherTrend === 'unknown' || !score) ? null : true,
      ind.higherTrend ? `H4 trend: ${ind.higherTrend}.` : 'H4 trend unknown.'),
    check('NEWS', 'No news blackout',
      !(status === 'WAIT_FOR_NEWS' || codes.includes('NEWS_BLACKOUT')),
      status === 'WAIT_FOR_NEWS' ? 'Inside a WAIT FOR NEWS window.' : 'No news blackout at scan time.'),
    check('FRESH_DATA', 'Fresh completed candles',
      !(status === 'DATA_UNAVAILABLE' || (latest && latest.stale)
        || codes.includes('STALE_DATA') || codes.includes('MISSING_CANDLES')),
      status === 'DATA_UNAVAILABLE' ? 'Market data unavailable or stale.'
        : 'Completed-candle data was fresh at scan time.'),
    check('MARKET_OPEN', 'Market open',
      !(status === 'MARKET_CLOSED' || codes.includes('MARKET_CLOSED')),
      status === 'MARKET_CLOSED' ? 'Market closed at scan time.' : 'Market open at scan time.'),
    check('NO_ACTIVE_OR_COOLDOWN_BLOCK', 'No active/cooldown block for a NEW signal',
      !(activeSignal || codes.includes('ACTIVE_SIGNAL_EXISTS')
        || codes.includes('RISK_LIMIT_EXCEEDED')),
      activeSignal
        ? `An active ${activeSignal.direction} signal already exists; a new signal is blocked, the active one stays open.`
        : codes.includes('RISK_LIMIT_EXCEEDED')
          ? 'Cooldown/risk throttle blocked a new signal.'
          : 'No active-signal or cooldown block recorded.'),
  ];
  return {
    checks,
    passedChecks: checks.filter(c => c.passed === true).map(c => c.code),
    failedChecks: checks.filter(c => c.passed === false).map(c => c.code),
    unknownChecks: checks.filter(c => c.passed === null).map(c => c.code),
  };
}

/**
 * Watchlist classification for display. ACTIVE_SIGNAL always wins over
 * the latest scan; WATCHLIST_NEAR_SETUP is a display bucket only
 * (|score| >= 4, one indicator short of frozen V2) and never lowers
 * the signal threshold.
 */
function watchlistClassification({ scanStatus, score = null, activeSignal = null } = {}) {
  if (activeSignal) {
    return {
      classification: 'ACTIVE_SIGNAL',
      label: `Active ${activeSignal.direction} paper signal`,
    };
  }
  if (scanStatus === 'APPROVED_EXPERIMENTAL_SIGNAL') {
    return { classification: 'APPROVED_SIGNAL', label: 'Approved experimental paper signal' };
  }
  if (['WAIT_FOR_NEWS', 'DATA_UNAVAILABLE', 'MARKET_CLOSED'].includes(scanStatus)) {
    return {
      classification: scanStatus,
      label: scanStatus.replace(/_/g, ' '),
    };
  }
  if (typeof score === 'number' && Math.abs(score) >= FROZEN_V2.requiredScore - 1) {
    return {
      classification: 'WATCHLIST_NEAR_SETUP',
      label: 'Watchlist — near setup, not a signal (frozen V2 still requires '
        + `${FROZEN_V2.requiredScore}/${FROZEN_V2.maxScore} + ADX >= ${FROZEN_V2.adxMinimum})`,
    };
  }
  return { classification: 'WATCHLIST_NO_TRADE', label: 'Watchlist — NO TRADE' };
}

/** Latest monitoring event time for a signal, if events were recorded. */
function lastMonitoredFromEvents(signal, signalEvents = []) {
  if (!signal || !Array.isArray(signalEvents)) return null;
  const monitored = signalEvents
    .filter(e => e && e.signalId === signal.id
      && ['resolution_checked', 'trailing_stop_updated', 'tp1_hit', 'tp2_hit',
        'contradictory_signal_blocked'].includes(e.type))
    .map(e => isoOf(e.at))
    .filter(Boolean)
    .sort();
  return monitored.length ? monitored[monitored.length - 1] : null;
}

/**
 * Detailed public view of one active signal. Every level comes from
 * the stored signal record; referencePrice/unrealizedR come from the
 * latest scan when available and stay null otherwise.
 */
function detailedActiveSignal(signal, {
  referencePrice = null, referencePriceAt = null, referencePriceSource = null,
  lastMonitoredAt = null, lastMonitoredSource = null, publishing = null, now = null,
} = {}) {
  if (!signal || signal.status !== 'active'
    || !['BUY', 'SELL'].includes(signal.direction)) return null;
  const entry = num(signal.entry);
  const initialStopLoss = num(signal.stopLoss);
  const ref = num(referencePrice);
  const risk = entry !== null && initialStopLoss !== null
    ? Math.abs(entry - initialStopLoss) : null;
  const stopOnRiskSide = risk !== null && risk > 0
    && (signal.direction === 'BUY' ? initialStopLoss < entry : initialStopLoss > entry);
  const unrealizedR = ref !== null && stopOnRiskSide
    ? round((signal.direction === 'BUY' ? ref - entry : entry - ref) / risk)
    : null;
  const monitoredAt = isoOf(lastMonitoredAt) || isoOf(signal.lastMonitoredAt)
    || isoOf(signal.lastResolutionCandleCloseTime);
  const lc = lifecycleOf(signal, { referencePrice: ref, referencePriceAt, lastMonitoredAt: monitoredAt, now: now ? new Date(now).toISOString() : null });
  const ageMin = monitoredAt ? Math.max(0, Math.round(((now || Date.now()) - Date.parse(monitoredAt)) / 60000)) : null;
  return {
    id: signal.id || null,
    symbol: signal.symbol || null,
    instrument: signal.instrument || signal.symbol || null,
    assetClass: signal.assetClass || null,
    direction: signal.direction,
    status: 'active',
    lifecycleStatus: 'active',
    displayStatus: lc.code === 'SL_BREACHED' ? 'SL_BREACHED' : `ACTIVE_${signal.direction}`,
    displayLabel: lc.code === 'SL_BREACHED' ? 'SL BREACHED ❌' : `ACTIVE ${signal.direction}`,
    entry,
    initialStopLoss,
    stopLoss: initialStopLoss,
    trailingStop: num(signal.trailingStop) ?? initialStopLoss,
    currentTrailingStop: num(signal.trailingStop) ?? initialStopLoss,
    takeProfit1: num(signal.takeProfit1),
    takeProfit2: num(signal.takeProfit2),
    tp1: num(signal.takeProfit1),
    tp2: num(signal.takeProfit2),
    lifecycle: lc,
    stale: Boolean(lc.stale), dataAgeMinutes: ageMin,
    staleWarning: lc.stale ? `⚠️ Stale data: last monitored ${ageMin} min ago — do not enter on this card until it refreshes.` : null,
    tp1HitAt: isoOf(signal.tp1HitAt),
    tp2HitAt: isoOf(signal.tp2HitAt),
    bestPrice: num(signal.bestPrice),
    referencePrice: ref,
    referencePriceAt: isoOf(referencePriceAt),
    referencePriceSource: ref === null ? null
      : (referencePriceSource || 'latest_scan_reference_price'),
    unrealizedR,
    unrealizedRNote: unrealizedR === null
      ? 'Unrealized R unavailable: no usable latest-scan reference price or initial stop distance. Not invented.'
      : 'Gross unrealized R from the latest scan reference price (not a live tick, before costs).',
    createdAt: isoOf(signal.createdAt),
    lastMonitoredAt: monitoredAt,
    lastMonitoredSource: monitoredAt === null ? null
      : (lastMonitoredSource
        || (signal.lastMonitoredAt ? 'signal_record' : 'last_resolution_candle_close')),
    strategy: signal.strategyVersion || signal.strategy || 'v2',
    strategyLabel: 'Strategy v2 (frozen)',
    paper: true,
    paperLabel: 'Experimental paper signal — not real-money advice',
    validated: Boolean(signal.validated),
    score: num(signal.score),
    publishingEligibility: publishing,
    publishingRestricted: publishing ? publishing.publishingRestricted : null,
  };
}

/**
 * Overlay one latest-scan record with the active signal (if any) for
 * the same instrument. Top-level scan fields keep their meaning: a
 * NO_TRADE scan still has entry/TP/SL null at top level, while the
 * active signal's real levels live under `activeSignal`.
 */
function overlayLatestWithActiveSignal(latest, signals = [], {
  publishingAllowed = null, signalEvents = [], now = null,
} = {}) {
  if (!latest) return latest;
  const presented = presentLatest(latest);
  const active = findActiveSignal(latest, signals);
  const publishing = publishingEligibility({
    allowed: publishingAllowed,
    assetClass: latest.assetClass || (active && active.assetClass) || null,
  });
  const referencePrice = num(presented.referencePrice) ?? num(presented.entry);
  const referencePriceAt = isoOf(latest.sourceCandleCloseTime) || isoOf(latest.createdAt);
  const eventMonitoredAt = active
    ? lastMonitoredFromEvents(active, signalEvents) : null;
  const activeSignal = active ? detailedActiveSignal(active, {
    referencePrice,
    referencePriceAt,
    referencePriceSource: presented.referencePrice !== null
      && presented.referencePrice !== undefined
      ? 'latest_scan_reference_price' : 'latest_scan_entry_price',
    lastMonitoredAt: eventMonitoredAt,
    lastMonitoredSource: eventMonitoredAt ? 'signal_event_ledger' : null,
    publishing, now,
  }) : null;
  const { checks, passedChecks, failedChecks, unknownChecks } = scanChecks(
    { ...latest, status: presented.status }, { activeSignal: active });
  const watchlist = watchlistClassification({
    scanStatus: presented.status, score: num(latest.score), activeSignal,
  });
  const scanDecision = {
    status: presented.status,
    direction: latest.direction || null,
    approvedSignal: presented.approvedSignal,
    signalCreated: Boolean(latest.signalCreated),
    blockedReason: latest.blockedReason || null,
    score: num(latest.score),
    confluence: presented.confluence,
    marketBias: presented.marketBias,
    referencePrice: num(presented.referencePrice),
    reasons: latest.reasons || [],
    rejectionCodes: (latest.diagnostics && latest.diagnostics.rejectionCodes) || [],
    createdAt: isoOf(latest.createdAt),
    checks, passedChecks, failedChecks, unknownChecks,
    note: 'Latest scan decision about opening a NEW signal. It does not close or hide an already-active signal.',
  };
  return {
    ...presented,
    // Legacy `status` stays the scan status for existing clients; the
    // card headline must use displayStatus so ACTIVE SELL survives a
    // NO_TRADE scan.
    scanStatus: presented.status,
    scanDirection: latest.direction || null,
    scanDecision,
    activeSignal,
    hasActiveSignal: Boolean(activeSignal),
    activeDirection: activeSignal ? activeSignal.direction : null,
    displayStatus: activeSignal ? activeSignal.displayStatus : presented.status,
    displayLabel: activeSignal ? activeSignal.displayLabel
      : presented.status.replace(/_/g, ' '),
    watchlistClassification: watchlist.classification,
    watchlistLabel: watchlist.label,
    checks, passedChecks, failedChecks, unknownChecks,
    publishingEligibility: publishing,
    publishingRestricted: publishing.publishingRestricted,
    telegramAllowed: publishing.telegramAllowed,
  };
}

module.exports = {
  sameInstrument, findActiveSignal, publishingEligibility, scanChecks,
  watchlistClassification, detailedActiveSignal, lastMonitoredFromEvents,
  overlayLatestWithActiveSignal,
};
