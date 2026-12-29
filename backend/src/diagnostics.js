'use strict';
/**
 * Signal-filter diagnostics (Priority Fix PR-A).
 *
 * Every scan decision gets structured rejection reason codes so the admin
 * funnel can show exactly where setups die, instead of a bare NO_TRADE.
 * This module only *observes* the frozen V2 decision — it never changes
 * thresholds, direction, or publishing policy (crypto-only Telegram;
 * gold/majors app-only for licensing + no proven edge).
 *
 * Two kinds of codes are recorded together, in pipeline order:
 *  - signal-eligibility codes (why no signal was created), and
 *  - publishing-eligibility codes (RESEARCH_ONLY / LICENSE_RESTRICTED /
 *    TELEGRAM_DELIVERY_FAILED — why a created signal was not published).
 * `firstRejectionCode` is the earliest gate that rejected, following the
 * order the scan actually evaluates gates: market/news first (checked
 * before fetching), then data, then confluence/ADX/HTF, then active/risk,
 * then publishing.
 */
const REJECTION_CODES = [
  'MARKET_CLOSED',
  'NEWS_BLACKOUT',
  'MISSING_CANDLES',
  'STALE_DATA',
  'CONFLUENCE_TOO_WEAK',
  'ADX_TOO_LOW',
  'HTF_TREND_CONFLICT',
  'ACTIVE_SIGNAL_EXISTS',
  'RISK_LIMIT_EXCEEDED',
  'RESEARCH_ONLY',
  'LICENSE_RESTRICTED',
  'TELEGRAM_DELIVERY_FAILED',
];
const CODE_ORDER = new Map(REJECTION_CODES.map((c, i) => [c, i]));

// Frozen V2 parameters, mirrored for display only. The engine owns them;
// diagnostics must never become a second source of truth that drifts, so
// these are the documented frozen values (threshold 5/7, ADX >= 30).
const FROZEN_V2 = { strategyVersion: 'v2', requiredScore: 5, maxScore: 7, adxMinimum: 30 };

function marketBias(score) {
  if (typeof score !== 'number' || !Number.isFinite(score) || score === 0) return 'neutral';
  return score > 0 ? 'bullish' : 'bearish';
}

/**
 * Derive all applicable rejection codes for one scan decision.
 * Inputs are what the scan already knows; nothing is re-fetched.
 *  - result: engine/latest result (may be null for skipped instruments)
 *  - decision / blockedReason: scan decision strings from app.js
 *  - instrument: registry instrument (assetClass drives publishing codes)
 *  - telegramStatus: outbox status after enqueue/flush, when a signal was
 *    created ('sent' | 'pending' | 'failed' | 'suppressed' | null)
 *  - publishingAllowed: telegram allowlist verdict for this instrument
 */
function deriveRejectionCodes({
  result = null, decision = null, blockedReason = null,
  instrument = null, telegramStatus = null, publishingAllowed = null,
} = {}) {
  const codes = new Set();
  const ind = (result && result.indicators) || {};
  const score = result && typeof result.score === 'number' ? result.score : null;
  const reasonsText = ((result && result.reasons) || []).join(' ');

  if (decision === 'skipped_market_closed') codes.add('MARKET_CLOSED');
  if (decision === 'wait_for_news' || (result && result.direction === 'WAIT_FOR_NEWS')) {
    codes.add('NEWS_BLACKOUT');
  }
  if (decision === 'provider_error' || decision === 'skipped_provider_not_configured'
    || /not enough completed 1h candle data/i.test(reasonsText)
    || /4h trend data unavailable/i.test(reasonsText)) {
    codes.add('MISSING_CANDLES');
  }
  if ((result && result.stale) || blockedReason === 'entry_stale'
    || decision === 'blocked_entry_stale') {
    codes.add('STALE_DATA');
  }

  // Confluence / ADX / HTF are only meaningful when the engine actually
  // analysed candles (score present, not a news/market/data skip).
  const analysed = score !== null
    && !['wait_for_news', 'provider_error'].includes(decision)
    && !(decision && decision.startsWith('skipped_'));
  if (analysed) {
    if (Math.abs(score) < FROZEN_V2.requiredScore) codes.add('CONFLUENCE_TOO_WEAK');
    const adx = typeof ind.adx === 'number' ? ind.adx : null;
    if (adx === null || adx < FROZEN_V2.adxMinimum) codes.add('ADX_TOO_LOW');
    // HTF conflict: 4h trend opposes the directional bias. Bias comes from
    // the signed score; at score 0 fall back to the 1h EMA ordering so a
    // flat score with a clear 1h trend still reports the conflict.
    let bias = Math.sign(score);
    if (bias === 0 && typeof ind.ema20 === 'number' && typeof ind.ema50 === 'number') {
      bias = Math.sign(ind.ema20 - ind.ema50);
    }
    if ((bias > 0 && ind.higherTrend === 'down') || (bias < 0 && ind.higherTrend === 'up')) {
      codes.add('HTF_TREND_CONFLICT');
    }
    if (/volatility \(atr\) unavailable/i.test(reasonsText)) {
      // No safe stop loss can be sized — a risk gate, not a market call.
      codes.add('RISK_LIMIT_EXCEEDED');
    }
  }

  if (blockedReason === 'active_signal_exists'
    || blockedReason === 'contradictory_active_signal'
    || decision === 'blocked_active_signal_exists'
    || decision === 'blocked_contradictory') {
    codes.add('ACTIVE_SIGNAL_EXISTS');
  }
  if (blockedReason === 'cooldown' || decision === 'blocked_cooldown') {
    // Cooldown is the only portfolio/risk throttle V2 has today; there is
    // no aggregate risk engine yet (Phase 5H), so this code means exactly
    // "risk throttle (cooldown) rejected it" and nothing more.
    codes.add('RISK_LIMIT_EXCEEDED');
  }

  // Publishing eligibility (crypto-only Telegram). Majors are research-only
  // AND licence-restricted; gold is licence-restricted app-only paper.
  const assetClass = instrument ? instrument.assetClass
    : (result && result.assetClass) || null;
  if (publishingAllowed === false) {
    if (assetClass === 'forex') codes.add('RESEARCH_ONLY');
    if (assetClass === 'forex' || assetClass === 'metal') codes.add('LICENSE_RESTRICTED');
  }
  if (telegramStatus === 'failed') codes.add('TELEGRAM_DELIVERY_FAILED');

  return [...codes].sort((a, b) => CODE_ORDER.get(a) - CODE_ORDER.get(b));
}

/** Structured per-scan diagnostics record stored alongside the scan_run. */
function buildDiagnostics({
  now, symbol, instrument = null, result = null, decision = null,
  blockedReason = null, provider = null, freshness = null,
  sessions = [], telegramStatus = null, publishingAllowed = null,
} = {}) {
  const rejectionCodes = deriveRejectionCodes({
    result, decision, blockedReason, instrument, telegramStatus, publishingAllowed,
  });
  const ind = (result && result.indicators) || {};
  const score = result && typeof result.score === 'number' ? result.score : null;
  const adx = typeof ind.adx === 'number' ? ind.adx : null;
  const signalCreated = decision === 'signal_created';
  return {
    strategyVersion: FROZEN_V2.strategyVersion,
    instrument: instrument ? instrument.symbol : symbol,
    symbol,
    scanTimestamp: new Date(now).toISOString(),
    candleTimestamp: result && result.sourceCandleCloseTime
      ? new Date(result.sourceCandleCloseTime).toISOString() : null,
    provider: provider || (result && result.provider) || null,
    dataFreshness: freshness
      ? { stale: Boolean(freshness.stale), ageMs: freshness.ageMs ?? null, reason: freshness.reason || null }
      : (result && result.stale ? { stale: true, ageMs: null, reason: 'stale market data' } : null),
    marketBias: marketBias(score),
    direction: result ? result.direction : null,
    decision,
    adx: { value: adx, threshold: FROZEN_V2.adxMinimum, pass: adx !== null && adx >= FROZEN_V2.adxMinimum },
    confluence: {
      score, requiredScore: FROZEN_V2.requiredScore, maxScore: FROZEN_V2.maxScore,
      pass: score !== null && Math.abs(score) >= FROZEN_V2.requiredScore,
    },
    h4: {
      trend: ind.higherTrend || 'unknown',
      conflict: rejectionCodes.includes('HTF_TREND_CONFLICT'),
    },
    newsStatus: rejectionCodes.includes('NEWS_BLACKOUT') ? 'WAIT_FOR_NEWS' : 'clear',
    marketSession: sessions,
    riskStatus: rejectionCodes.includes('RISK_LIMIT_EXCEEDED')
      ? 'risk_throttle' : 'ok',
    signalEligible: signalCreated
      || (result && ['BUY', 'SELL'].includes(result.direction) && !blockedReason),
    publishingEligible: publishingAllowed,
    telegramStatus,
    rejectionCodes,
    firstRejectionCode: rejectionCodes.length ? rejectionCodes[0] : null,
  };
}

const WINDOWS = { '24h': 24 * 3600 * 1000, '7d': 7 * 24 * 3600 * 1000, '30d': 30 * 24 * 3600 * 1000 };

function emptyFunnel() {
  return {
    scans: 0, decisions: {}, signalsCreated: 0,
    firstRejection: {}, allRejections: {},
  };
}
function addToFunnel(funnel, run) {
  funnel.scans += 1;
  const decision = run.decision || 'unknown';
  funnel.decisions[decision] = (funnel.decisions[decision] || 0) + 1;
  if (decision === 'signal_created') funnel.signalsCreated += 1;
  // Prefer the stored codes; legacy rows (before PR-A) have none and are
  // counted under decisions only — never back-filled with invented codes.
  const codes = Array.isArray(run.rejectionCodes) ? run.rejectionCodes
    : (run.diagnostics && Array.isArray(run.diagnostics.rejectionCodes)
      ? run.diagnostics.rejectionCodes : []);
  const first = run.firstRejectionCode
    || (run.diagnostics && run.diagnostics.firstRejectionCode) || codes[0] || null;
  if (first) funnel.firstRejection[first] = (funnel.firstRejection[first] || 0) + 1;
  for (const code of codes) {
    funnel.allRejections[code] = (funnel.allRejections[code] || 0) + 1;
  }
}

/**
 * Funnel aggregation for one window. `scanRuns` may be newest-first or
 * oldest-first; filtering is by scannedAt. Coverage is reported honestly:
 * if the oldest run in the window is younger than the window start, the
 * caller can see actual coverage instead of assuming a full window.
 */
function diagnosticsFunnel(scanRuns, { window = '24h', now = Date.now() } = {}) {
  const windowMs = WINDOWS[window] || WINDOWS['24h'];
  const since = now - windowMs;
  const inWindow = (scanRuns || []).filter(r => {
    const t = Date.parse(r.scannedAt || '');
    return Number.isFinite(t) && t >= since && t <= now;
  });
  const totals = emptyFunnel();
  const perInstrument = {};
  let oldest = null; let newest = null;
  for (const run of inWindow) {
    addToFunnel(totals, run);
    const key = run.instrument || run.symbol || 'unknown';
    if (!perInstrument[key]) perInstrument[key] = emptyFunnel();
    addToFunnel(perInstrument[key], run);
    const t = Date.parse(run.scannedAt);
    if (oldest === null || t < oldest) oldest = t;
    if (newest === null || t > newest) newest = t;
  }
  return {
    window,
    windowStart: new Date(since).toISOString(),
    windowEnd: new Date(now).toISOString(),
    coverage: {
      scanRunsInWindow: inWindow.length,
      oldestScanAt: oldest === null ? null : new Date(oldest).toISOString(),
      newestScanAt: newest === null ? null : new Date(newest).toISOString(),
      note: 'Legacy scan_runs recorded before rejection codes existed count under decisions only; codes are never back-filled or invented.',
    },
    totals,
    perInstrument,
  };
}

/**
 * Telegram health from the outbox + signals + scheduler heartbeat.
 * Never includes the bot token or chat id — only configured/not.
 */
function telegramHealth({
  outbox = [], signals = [], heartbeats = [], configured = false,
  allowlist = [], now = Date.now(),
} = {}) {
  const counts = { pending: 0, sent: 0, failed: 0, suppressed: 0 };
  for (const o of outbox) if (counts[o.status] !== undefined) counts[o.status] += 1;
  const byTime = (a, b, field) => Date.parse(b[field] || '') - Date.parse(a[field] || '');
  const sent = outbox.filter(o => o.status === 'sent').sort((a, b) => byTime(a, b, 'sentAt'));
  const failed = outbox.filter(o => o.status === 'failed').sort((a, b) => byTime(a, b, 'updatedAt'));
  const pending = outbox.filter(o => o.status === 'pending')
    .sort((a, b) => Date.parse(a.createdAt || '') - Date.parse(b.createdAt || ''));
  const publishedSignals = sent.filter(o => o.kind === 'signal');
  const signalById = new Map((signals || []).map(s => [s.id, s]));
  const lastGenerated = [...(signals || [])]
    .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''))[0] || null;
  const lastPublishedEntry = publishedSignals[0] || null;
  const lastPublishedSignal = lastPublishedEntry && lastPublishedEntry.signalId
    ? signalById.get(lastPublishedEntry.signalId) : null;
  const lastHeartbeat = [...(heartbeats || [])]
    .sort((a, b) => Date.parse(b.at || b.createdAt || '') - Date.parse(a.at || a.createdAt || ''))[0] || null;
  const brief = (entry, extra = {}) => (entry ? {
    kind: entry.kind, status: entry.status,
    createdAt: entry.createdAt || null, sentAt: entry.sentAt || null,
    updatedAt: entry.updatedAt || null, attempts: entry.attempts ?? null,
    lastError: entry.lastError || null, ...extra,
  } : null);
  return {
    configured: Boolean(configured),
    allowlist,
    counts,
    pendingDeliveries: counts.pending,
    oldestPendingAt: pending.length ? pending[0].createdAt : null,
    lastSuccessfulMessage: brief(sent[0]),
    lastFailedMessage: brief(failed[0]),
    lastGeneratedSignal: lastGenerated ? {
      symbol: lastGenerated.symbol, direction: lastGenerated.direction,
      createdAt: lastGenerated.createdAt, status: lastGenerated.status,
    } : null,
    lastPublishedSignal: lastPublishedEntry ? {
      symbol: lastPublishedSignal ? lastPublishedSignal.symbol : null,
      direction: lastPublishedSignal ? lastPublishedSignal.direction : null,
      sentAt: lastPublishedEntry.sentAt || null,
    } : null,
    lastSchedulerHeartbeat: lastHeartbeat ? {
      at: lastHeartbeat.at || lastHeartbeat.createdAt || null,
      source: lastHeartbeat.source || null,
      status: lastHeartbeat.status || null,
      ageSeconds: Math.max(0, Math.round(
        (now - Date.parse(lastHeartbeat.at || lastHeartbeat.createdAt || '')) / 1000)),
      details: lastHeartbeat.details || {},
    } : null,
    recentErrors: failed.slice(0, 5).map(o => ({
      kind: o.kind, at: o.updatedAt || o.createdAt || null,
      attempts: o.attempts ?? null, error: o.lastError || null,
    })),
    note: 'Bot token/chat id are never shown. Crypto-only publishing; gold/majors suppressed by allowlist are recorded, not failures.',
  };
}

module.exports = {
  REJECTION_CODES, FROZEN_V2, WINDOWS,
  marketBias, deriveRejectionCodes, buildDiagnostics,
  diagnosticsFunnel, telegramHealth,
};
