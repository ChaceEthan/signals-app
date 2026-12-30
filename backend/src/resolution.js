'use strict';
/**
 * Conservative, auditable live resolution (Phase 2b).
 *
 * Phase 1 audit finding: live resolution sampled price only at scan time,
 * missed intra-interval stop/TP breaches, and recorded exits AT the stop
 * price even on gaps — live resultR could overstate reality vs the
 * backtest. Rules here, in order, per completed candle after the source
 * candle (candles are the primary evidence; a sampled ticker price is only
 * a supplement between candle closes, e.g. crypto):
 *
 *  1. Gap-through-stop: if the candle OPEN is already beyond the current
 *     (trailing) stop, exit at the open — the worse price — never at the
 *     stop. Fill assumption recorded on the event.
 *  2. Same-candle ambiguity: if one candle's range touches both the stop
 *     and a TP milestone (or would move the trail), intra-candle order is
 *     unknowable from OHLC, so assume the stop was hit FIRST: exit at the
 *     stop, do not credit the TP milestone or the favourable extreme.
 *  3. Otherwise update best price from the favourable extreme, ratchet the
 *     trailing stop (never loosens), record TP1/TP2 milestones as events.
 *  4. Time stop at the candle close once maxHoldHours has elapsed (after
 *     that candle's stop check).
 *  5. Sampled price (only if newer than the last processed candle): if it
 *     is beyond the stop, exit at the WORSE of stop vs sampled price.
 *
 * Costs: the per-instrument round-trip cost assumption recorded at signal
 * creation (registry spread+slippage, or crypto 0.15%) is deducted from
 * resultR: resultR = grossResultR - costR, where
 * costR = (costPct% of entry) / initial risk. Stats therefore report net.
 * Every step returns an audit event {type, at, price, priceSource, details}
 * plus the cache patch to apply with it. Pure function — no I/O.
 */

function round(n, d = 4) {
  if (n === null || n === undefined || !Number.isFinite(n)) return null;
  const p = 10 ** d;
  return Math.round(n * p) / p;
}

function costPctOf(signal, fallbackCostPct) {
  const c = signal.costAssumptions || signal.estimatedRoundTripCost;
  if (c && Number.isFinite(c.pct)) return c.pct;
  if (Number.isFinite(fallbackCostPct)) return fallbackCostPct;
  return 0;
}

/**
 * @param signal active signal (creation fields + cache fields)
 * @param candles completed 1h candles (any order; filtered/sorted here)
 * @param opts {now, sampledPrice, sampledPriceSource, sampledAt, costPct}
 * @returns {steps: [{event, patch}], closed: boolean, outcome, patch}
 *   patch = merged cache patch after all steps.
 */
function evaluateResolution(signal, candles = [], opts = {}) {
  const now = opts.now ?? Date.now();
  const buy = signal.direction === 'BUY';
  const dir = buy ? 1 : -1;
  const risk = Math.abs(signal.entry - signal.stopLoss);
  const costPct = costPctOf(signal, opts.costPct);
  const costR = risk > 0 ? round((costPct / 100 * signal.entry) / risk, 4) : 0;

  const state = {
    bestPrice: signal.bestPrice ?? signal.entry,
    trailingStop: signal.trailingStop ?? signal.stopLoss,
    tp1HitAt: signal.tp1HitAt ?? null,
    tp2HitAt: signal.tp2HitAt ?? null,
    lastResolutionCandleCloseTime: signal.lastResolutionCandleCloseTime
      ?? signal.sourceCandleCloseTime ?? null,
  };
  const steps = [];
  let closed = null; // {outcome, exitPrice, at, priceSource, details}

  const beyondStop = (price, stop) => (buy ? price <= stop : price >= stop);
  const worseExit = (a, b) => (buy ? Math.min(a, b) : Math.max(a, b));

  function closeStep(outcome, exitPrice, at, priceSource, details, extraPatch = {}) {
    const grossResultR = risk > 0 ? round(dir * (exitPrice - signal.entry) / risk, 4) : 0;
    const resultR = round(grossResultR - costR, 4);
    const patch = {
      ...extraPatch,
      status: 'closed', outcome, grossResultR, costR, resultR,
      resolvedPrice: exitPrice, resolvedAt: at,
      bestPrice: state.bestPrice, trailingStop: state.trailingStop,
      tp1HitAt: state.tp1HitAt, tp2HitAt: state.tp2HitAt,
      lastResolutionCandleCloseTime: state.lastResolutionCandleCloseTime,
    };
    steps.push({
      event: {
        type: outcome === 'timeout' ? 'closed_timeout' : 'closed_trailing_stop',
        at, price: exitPrice, priceSource,
        details: {
          ...details, outcome, grossResultR, costR, costPct, resultR,
          entry: signal.entry, initialStopLoss: signal.stopLoss,
          trailingStopAtExit: state.trailingStop,
          fillAssumption: details.fillAssumption
            || 'exit at recorded price; round-trip cost assumption deducted in resultR',
        },
      },
      patch,
    });
    closed = { outcome, exitPrice, at, priceSource, resultR, grossResultR, costR };
  }

  const sorted = [...(candles || [])]
    .filter(c => c && Number.isFinite(c.closeTime) && c.closeTime <= now)
    // Phase 5 PR B: a candle that STARTED before the last processed close
    // was already partially evaluated at a lower timeframe (crypto 5m
    // monitor inside the H1 candle). Re-evaluating the whole H1 range
    // would apply same-candle stop-first to a sequence the 5m candles
    // already ordered, and could close on an adverse extreme that
    // chronologically preceded a trailing-stop ratchet. Skip it: the
    // remainder of that hour is covered by the 5m monitor / sampled
    // price, and the next full candle is processed normally.
    .filter(c => state.lastResolutionCandleCloseTime === null
      || !Number.isFinite(c.openTime)
      || c.openTime >= state.lastResolutionCandleCloseTime)
    .filter(c => state.lastResolutionCandleCloseTime === null
      || c.closeTime > state.lastResolutionCandleCloseTime)
    // Never resolve on the source candle itself: entry is its close.
    .filter(c => !signal.sourceCandleCloseTime || c.closeTime > signal.sourceCandleCloseTime)
    .sort((a, b) => a.openTime - b.openTime);

  const createdMs = new Date(signal.createdAt).getTime();
  const deadlineMs = signal.maxHoldHours ? createdMs + signal.maxHoldHours * 3600000 : null;

  for (const candle of sorted) {
    if (closed) break;
    const candleAt = new Date(candle.closeTime).toISOString();
    const stop = state.trailingStop;
    const adverse = buy ? candle.low : candle.high;
    const favourable = buy ? candle.high : candle.low;
    state.lastResolutionCandleCloseTime = candle.closeTime;

    // 1. Gap through stop at the open: exit at the worse open price.
    if (beyondStop(candle.open, stop)) {
      closeStep('trailing_stop', candle.open, candleAt, 'candle_open_gap', {
        candle: { openTime: candle.openTime, closeTime: candle.closeTime, open: candle.open, high: candle.high, low: candle.low, close: candle.close },
        stopAtGap: stop,
        fillAssumption: 'gap-through-stop: candle opened beyond the stop, exit at candle open (worse than stop), not at the stop price',
      });
      break;
    }

    const stopTouched = beyondStop(adverse, stop);
    const tp1Touched = !state.tp1HitAt && signal.takeProfit1 !== null && signal.takeProfit1 !== undefined
      && (buy ? favourable >= signal.takeProfit1 : favourable <= signal.takeProfit1);
    const tp2Touched = !state.tp2HitAt && signal.takeProfit2 !== null && signal.takeProfit2 !== undefined
      && (buy ? favourable >= signal.takeProfit2 : favourable <= signal.takeProfit2);

    // 2. Same-candle TP+SL ambiguity: conservative, stop first.
    if (stopTouched) {
      closeStep('trailing_stop', stop, candleAt, 'candle_range_stop', {
        candle: { openTime: candle.openTime, closeTime: candle.closeTime, open: candle.open, high: candle.high, low: candle.low, close: candle.close },
        ambiguousSameCandle: Boolean(tp1Touched || tp2Touched),
        fillAssumption: (tp1Touched || tp2Touched)
          ? 'same candle touched both TP milestone and stop; intra-candle order unknowable, assumed stop first and TP not credited (conservative)'
          : 'candle range touched the stop; exit at stop price (open was not beyond it)',
      });
      break;
    }

    // 3. Favourable extreme: best price, trailing ratchet, TP milestones.
    const patch = { lastResolutionCandleCloseTime: candle.closeTime };
    const newBest = buy ? Math.max(state.bestPrice, favourable) : Math.min(state.bestPrice, favourable);
    if (newBest !== state.bestPrice) {
      state.bestPrice = newBest;
      patch.bestPrice = newBest;
    }
    if (signal.trailDistance) {
      const trailed = state.bestPrice - dir * signal.trailDistance;
      const ratcheted = buy
        ? Math.max(state.trailingStop, trailed)
        : Math.min(state.trailingStop, trailed);
      if (ratcheted !== state.trailingStop) {
        state.trailingStop = ratcheted;
        patch.trailingStop = ratcheted;
      }
    }
    const milestoneEvents = [];
    if (tp1Touched) {
      state.tp1HitAt = candleAt;
      patch.tp1HitAt = candleAt;
      milestoneEvents.push({ type: 'tp1_hit', price: signal.takeProfit1 });
    }
    if (tp2Touched) {
      state.tp2HitAt = candleAt;
      patch.tp2HitAt = candleAt;
      milestoneEvents.push({ type: 'tp2_hit', price: signal.takeProfit2 });
    }
    if (milestoneEvents.length) {
      for (const m of milestoneEvents) {
        steps.push({
          event: {
            type: m.type, at: candleAt, price: m.price, priceSource: 'candle_range',
            details: {
              candle: { openTime: candle.openTime, closeTime: candle.closeTime, high: candle.high, low: candle.low },
              note: 'TP milestone reached (reference level, not an exit; trailing stop governs the close)',
              bestPrice: state.bestPrice, trailingStop: state.trailingStop,
            },
          },
          patch: { ...patch },
        });
      }
    } else if (Object.keys(patch).length > 1) {
      steps.push({
        event: {
          type: 'trailing_stop_updated', at: candleAt, price: favourable,
          priceSource: 'candle_range',
          details: { bestPrice: state.bestPrice, trailingStop: state.trailingStop },
        },
        patch: { ...patch },
      });
    } else {
      // Still record progress so the same candle is never reprocessed.
      steps.push({
        event: {
          type: 'resolution_checked', at: candleAt, price: candle.close,
          priceSource: 'candle_close',
          details: { bestPrice: state.bestPrice, trailingStop: state.trailingStop },
        },
        patch: { ...patch },
      });
    }

    // 4. Time stop at candle close.
    if (deadlineMs !== null && candle.closeTime >= deadlineMs) {
      closeStep('timeout', candle.close, candleAt, 'candle_close_timeout', {
        candle: { openTime: candle.openTime, closeTime: candle.closeTime, close: candle.close },
        fillAssumption: 'time stop: exit at completed candle close after maxHoldHours',
      });
      break;
    }
  }

  // 5. Sampled price supplement (e.g. crypto ticker between candle closes).
  const sampledPrice = opts.sampledPrice;
  const sampledAt = opts.sampledAt ?? now;
  const sampledIsNewer = state.lastResolutionCandleCloseTime === null
    || sampledAt > state.lastResolutionCandleCloseTime;
  if (!closed && Number.isFinite(sampledPrice) && sampledPrice > 0 && sampledIsNewer) {
    const at = new Date(sampledAt).toISOString();
    const source = opts.sampledPriceSource || 'sampled_price';
    const stop = state.trailingStop;
    if (beyondStop(sampledPrice, stop)) {
      closeStep('trailing_stop', worseExit(stop, sampledPrice), at, source, {
        sampledPrice, stopAtSample: stop,
        fillAssumption: 'sampled price beyond stop between candle closes; exit at worse of stop vs sampled price',
      });
    } else if (deadlineMs !== null && sampledAt >= deadlineMs) {
      closeStep('timeout', sampledPrice, at, source, {
        sampledPrice,
        fillAssumption: 'time stop: exit at sampled price after maxHoldHours (no newer completed candle)',
      });
    } else {
      const newBest = buy ? Math.max(state.bestPrice, sampledPrice) : Math.min(state.bestPrice, sampledPrice);
      const patch = {};
      if (newBest !== state.bestPrice) { state.bestPrice = newBest; patch.bestPrice = newBest; }
      if (signal.trailDistance) {
        const trailed = state.bestPrice - dir * signal.trailDistance;
        const ratcheted = buy ? Math.max(state.trailingStop, trailed) : Math.min(state.trailingStop, trailed);
        if (ratcheted !== state.trailingStop) { state.trailingStop = ratcheted; patch.trailingStop = ratcheted; }
      }
      if (!state.tp1HitAt && signal.takeProfit1 != null
        && (buy ? sampledPrice >= signal.takeProfit1 : sampledPrice <= signal.takeProfit1)) {
        state.tp1HitAt = at; patch.tp1HitAt = at;
        steps.push({
          event: { type: 'tp1_hit', at, price: signal.takeProfit1, priceSource: source, details: { sampledPrice } },
          patch: { ...patch },
        });
      } else if (!state.tp2HitAt && signal.takeProfit2 != null
        && (buy ? sampledPrice >= signal.takeProfit2 : sampledPrice <= signal.takeProfit2)) {
        state.tp2HitAt = at; patch.tp2HitAt = at;
        steps.push({
          event: { type: 'tp2_hit', at, price: signal.takeProfit2, priceSource: source, details: { sampledPrice } },
          patch: { ...patch },
        });
      } else if (Object.keys(patch).length) {
        steps.push({
          event: {
            type: 'trailing_stop_updated', at, price: sampledPrice, priceSource: source,
            details: { bestPrice: state.bestPrice, trailingStop: state.trailingStop },
          },
          patch,
        });
      }
    }
  }

  const mergedPatch = {};
  for (const s of steps) Object.assign(mergedPatch, s.patch);
  return { steps, closed: Boolean(closed), outcome: closed ? closed.outcome : null, patch: mergedPatch, costR, costPct };
}

module.exports = { evaluateResolution };
