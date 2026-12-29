'use strict';
/**
 * Presentation honesty (Priority Fix PR-B).
 *
 * Market bias is not an approved signal, a confluence count is not a
 * probability, and a NO TRADE has no entry/TP/SL to show. This module is
 * the single place that turns a raw scan result into the public/API view:
 *  - distinct statuses: APPROVED_EXPERIMENTAL_SIGNAL, NO_TRADE,
 *    WAIT_FOR_NEWS, DATA_UNAVAILABLE, MARKET_CLOSED
 *  - Reference Price instead of Entry when no signal was approved,
 *    with TP/SL/trailing fields removed (null), never invented
 *  - Confluence shown as "x/7 indicators" + direction; the old
 *    confidence percentage (|score|/7 dressed as %) is stripped
 *  - win rate is N/A with sample size when nothing has resolved
 * Internal scan/storage records keep their raw fields; only the
 * presented view is sanitised here.
 */
const { marketBias } = require('./diagnostics');

const STATUSES = [
  'APPROVED_EXPERIMENTAL_SIGNAL', 'NO_TRADE', 'WAIT_FOR_NEWS',
  'DATA_UNAVAILABLE', 'MARKET_CLOSED',
];

function statusOf(result) {
  if (!result) return 'DATA_UNAVAILABLE';
  if (result.status && STATUSES.includes(result.status)) return result.status;
  const codes = (result.diagnostics && result.diagnostics.rejectionCodes) || [];
  if (result.direction === 'WAIT_FOR_NEWS' || codes.includes('NEWS_BLACKOUT')) return 'WAIT_FOR_NEWS';
  if (result.error === 'market_closed' || result.status === 'market_closed' || codes.includes('MARKET_CLOSED')) return 'MARKET_CLOSED';
  if (result.error || result.status === 'provider_not_configured' || result.stale || codes.includes('MISSING_CANDLES') || codes.includes('STALE_DATA')) {
    return 'DATA_UNAVAILABLE';
  }
  if (['BUY', 'SELL'].includes(result.direction) && result.signalCreated) {
    return 'APPROVED_EXPERIMENTAL_SIGNAL';
  }
  // A BUY/SELL direction that was blocked (active signal, cooldown, stale
  // entry) is a market observation, not an approved signal.
  return 'NO_TRADE';
}

function confluenceOf(result) {
  const score = result && typeof result.score === 'number' ? result.score : null;
  return {
    score,
    maxScore: 7,
    label: score === null ? 'Confluence unavailable' : `Confluence: ${Math.abs(score)}/7 indicators`,
    direction: score === null || score === 0 ? 'neutral' : (score > 0 ? 'bullish' : 'bearish'),
    note: 'Indicator count, not a probability of winning.',
  };
}

/** Public view of a latest-scan result. */
function presentLatest(result) {
  if (!result) return result;
  const status = statusOf(result);
  const approved = status === 'APPROVED_EXPERIMENTAL_SIGNAL';
  const { confidence, ...rest } = result;
  const presented = {
    ...rest,
    status,
    approvedSignal: approved,
    presentationLabel: approved
      ? 'Approved experimental paper signal'
      : 'Market observation — not an approved signal',
    marketBias: marketBias(typeof result.score === 'number' ? result.score : null),
    confluence: confluenceOf(result),
    referencePrice: approved ? null : (result.entry ?? result.referencePrice ?? null),
  };
  if (!approved) {
    // No approved trade => no entry/TP/SL/trailing levels to display.
    presented.entry = null;
    presented.takeProfit1 = null;
    presented.takeProfit2 = null;
    presented.stopLoss = null;
    presented.trailingStop = null;
    presented.riskReward1 = null;
    presented.riskReward2 = null;
    presented.stopLossPips = null;
    presented.takeProfit1Pips = null;
    presented.takeProfit2Pips = null;
    presented.trailPips = null;
    presented.stopLossPct = null;
    presented.takeProfit1Pct = null;
    presented.takeProfit2Pct = null;
  }
  return presented;
}

/** Public view of a stored (approved) signal: strip confidence %. */
function presentSignal(signal) {
  if (!signal) return signal;
  const { confidence, creation, ...rest } = signal;
  return {
    ...rest,
    status: signal.status, // lifecycle: active/closed/...
    signalStatus: 'APPROVED_EXPERIMENTAL_SIGNAL',
    approvedSignal: true,
    presentationLabel: 'Approved experimental paper signal',
    marketBias: marketBias(typeof signal.score === 'number' ? signal.score : null),
    confluence: confluenceOf(signal),
    referencePrice: null,
  };
}

/** Win-rate presentation: N/A (never 0%) when the sample is empty. */
function winRatePresentation({ wins = 0, resolved = 0 } = {}) {
  return {
    winRate: resolved > 0 ? Math.round(wins / resolved * 1000) / 10 : null,
    sampleSize: resolved,
    winRateLabel: resolved > 0
      ? `${Math.round(wins / resolved * 1000) / 10}% (n=${resolved} resolved)`
      : 'N/A (0 resolved)',
  };
}

module.exports = {
  STATUSES, statusOf, confluenceOf, presentLatest, presentSignal, winRatePresentation,
};
