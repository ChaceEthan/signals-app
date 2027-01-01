'use strict';
/**
 * Phase 6 commercial tools — pure functions, no I/O, no paid APIs.
 * Trading journal math, position-size calculator, portfolio-risk analytics,
 * market scanner observations, research-lab summary, calendar explanations.
 * Everything here is analytics/education, never a recommendation, and no
 * number is invented: missing inputs produce null + an honest note.
 */
const { findInstrument } = require('./instruments');
const { winRatePresentation } = require('./presentation');
const { overlayLatestWithActiveSignal } = require('./active-signal-state');

const round = (n, d = 4) => (n === null || n === undefined || !Number.isFinite(n)
  ? null : Math.round(n * 10 ** d) / 10 ** d);
const num = v => (v === null || v === undefined || v === '' ? null : Number(v));

/* ---------------- Position size calculator ---------------- */
/**
 * balance, riskPct (%), instrument (registry object), entryPrice (needed for
 * percent SL), slDistance + slUnit ('pips'|'price'|'percent'),
 * conversionRate = account-currency units per 1 quote-currency unit
 * (user-entered; no live FX feed at $0). Default 1 only when account
 * currency == quote currency, otherwise required.
 */
function positionSize({ balance, riskPct, instrument, entryPrice = null,
  slDistance, slUnit = 'pips', accountCurrency = 'USD', conversionRate = null } = {}) {
  const errors = [];
  balance = num(balance); riskPct = num(riskPct); slDistance = num(slDistance);
  entryPrice = num(entryPrice); conversionRate = num(conversionRate);
  if (!instrument) errors.push('Unknown instrument.');
  if (!(balance > 0)) errors.push('Balance must be > 0.');
  if (!(riskPct > 0 && riskPct <= 100)) errors.push('Risk % must be > 0 and <= 100.');
  if (!(slDistance > 0)) errors.push('Stop-loss distance must be > 0.');
  if (!['pips', 'price', 'percent'].includes(slUnit)) errors.push('slUnit must be pips, price or percent.');
  if (errors.length) return { ok: false, errors };

  const quote = instrument.quote || 'USD';
  const sameCcy = String(accountCurrency).toUpperCase() === quote.toUpperCase()
    || (quote === 'USDT' && String(accountCurrency).toUpperCase() === 'USD');
  if (conversionRate === null) {
    if (sameCcy) conversionRate = 1;
    else return { ok: false, errors: [`Enter conversionRate: ${accountCurrency} per 1 ${quote} (no live FX feed; check your broker).`] };
  }
  if (!(conversionRate > 0)) return { ok: false, errors: ['conversionRate must be > 0.'] };

  const pipSize = instrument.pipSize || null;
  const contractSize = instrument.contractSize || 1;
  let slPriceDistance; let slPips = null;
  if (slUnit === 'pips') {
    if (!pipSize) return { ok: false, errors: [`${instrument.symbol} has no pip convention — use price or percent distance.`] };
    slPips = slDistance; slPriceDistance = slDistance * pipSize;
  } else if (slUnit === 'percent') {
    if (!(entryPrice > 0)) return { ok: false, errors: ['entryPrice is required for a percent stop distance.'] };
    slPriceDistance = entryPrice * slDistance / 100;
    if (pipSize) slPips = slPriceDistance / pipSize;
  } else {
    slPriceDistance = slDistance;
    if (pipSize) slPips = slDistance / pipSize;
  }

  const riskAmount = balance * riskPct / 100;
  // Value of 1 pip for 1 lot, in quote currency, then converted.
  const pipValuePerLotQuote = pipSize ? pipSize * contractSize : null;
  const pipValuePerLot = pipValuePerLotQuote === null ? null : pipValuePerLotQuote * conversionRate;
  // Risk per lot (account ccy) = slPriceDistance * contractSize * conversion.
  const riskPerLot = slPriceDistance * contractSize * conversionRate;
  const lots = riskAmount / riskPerLot;
  const units = lots * contractSize;
  return {
    ok: true,
    instrument: instrument.symbol, assetClass: instrument.assetClass,
    accountCurrency: String(accountCurrency).toUpperCase(), quoteCurrency: quote,
    balance, riskPct, riskAmount: round(riskAmount, 2),
    slUnit, slDistance, slPriceDistance: round(slPriceDistance, 8),
    slPips: slPips === null ? null : round(slPips, 1),
    pipSize, contractSize,
    pipValuePerLotQuote: round(pipValuePerLotQuote, 4),
    pipValuePerLot: round(pipValuePerLot, 4),
    conversionRate,
    lots: round(lots, 4), units: round(units, 6),
    notionalQuote: entryPrice > 0 ? round(units * entryPrice, 2) : null,
    warnings: [
      ...(riskPct > 2 ? [`Risk ${riskPct}% per trade is high; many traders cap at 0.5–2%.`] : []),
      ...(lots < 0.01 && instrument.assetClass !== 'crypto'
        ? ['Below 0.01 lot (micro lot): your broker may not accept this size — reduce risk % is not the fix; increase balance or widen account.'] : []),
    ],
    note: 'Arithmetic only, not advice. Assumes stop fills exactly at the stop price; gaps/slippage can lose more. Conversion rate is user-entered (no live FX feed).',
    example: `${instrument.symbol}: risk ${round(riskAmount, 2)} ${String(accountCurrency).toUpperCase()} / (SL ${slPips !== null ? `${round(slPips, 1)} pips × pip value ${round(pipValuePerLot, 4)}` : `${round(slPriceDistance, 8)} price distance × ${contractSize} units × rate ${conversionRate}`}) = ${round(lots, 4)} lots.`,
  };
}


/* ---------------- Small Account Guard ---------------- */
/**
 * For $5/$10/$100 accounts: per active paper signal, is the minimum
 * tradable size already risking more than the user's cap? If yes: SKIP.
 * Never promises profit; sizing only limits loss per trade if stop fills.
 * signals: [{id,symbol,instrument,direction,entry,stopLoss}]
 * registry resolves contract size/quote. USD account assumed; non-USD
 * quote needs conversionRate (account ccy per quote unit) or SKIP-unknown.
 */
function smallAccountGuard({ balance, riskPct = 1, dailyLossPct = 3,
  maxOpenRiskPct = 3, signals = [], registry = [], conversionRate = null } = {}) {
  balance = num(balance); riskPct = num(riskPct);
  dailyLossPct = num(dailyLossPct); maxOpenRiskPct = num(maxOpenRiskPct);
  conversionRate = num(conversionRate);
  if (!(balance > 0)) return { ok: false, errors: ['Balance must be > 0.'] };
  if (!(riskPct > 0)) return { ok: false, errors: ['Risk % must be > 0.'] };
  const cappedRiskPct = Math.min(riskPct, 2); // hard max 2%/trade
  const riskBudget = balance * cappedRiskPct / 100;
  const rows = (signals || []).map(sig => {
    const inst = findInstrument(registry, sig.instrument || sig.symbol || '');
    const entry = num(sig.entry); const sl = num(sig.stopLoss ?? sig.initialStopLoss);
    const base = { id: sig.id || null, symbol: sig.symbol || sig.instrument || null,
      direction: sig.direction || null, entry, stopLoss: sl };
    if (!inst || !(entry > 0) || !(sl > 0) || entry === sl) {
      return { ...base, verdict: 'SKIP', reason: 'Missing instrument/entry/stop — cannot size safely.' };
    }
    const quote = inst.quote || 'USD';
    let rate = conversionRate;
    if (rate === null) {
      if (quote === 'USD' || quote === 'USDT') rate = 1;
      else return { ...base, verdict: 'SKIP', reason: `Quote is ${quote}: enter conversion rate first — risk is never guessed.` };
    }
    const dist = Math.abs(entry - sl);
    const riskPerLot = dist * (inst.contractSize || 1) * rate;
    if (inst.assetClass === 'crypto') {
      // Fractional spot, no leverage: notional must fit balance.
      let units = riskBudget / (dist * rate);
      let notional = units * entry * rate;
      let capped = false;
      if (notional > balance) { units = balance / (entry * rate); notional = balance; capped = true; }
      const risk = units * dist * rate;
      return { ...base, verdict: 'OK', assetClass: 'crypto', suggestedUnits: round(units, 8),
        notionalUsd: round(notional, 2), riskUsd: round(risk, 2),
        riskPctOfBalance: round(risk / balance * 100, 2),
        reason: capped ? 'Fractional spot capped at balance (no leverage); risk below budget.'
          : 'Fractional spot size fits risk budget (no leverage).' };
    }
    const minLot = 0.01;
    const minLotRisk = riskPerLot * minLot;
    const rawLots = riskBudget / riskPerLot;
    const lots = Math.floor(rawLots / minLot) * minLot;
    if (lots < minLot) {
      return { ...base, verdict: 'SKIP', assetClass: inst.assetClass,
        minLot, minLotRiskUsd: round(minLotRisk, 2),
        minLotRiskPct: round(minLotRisk / balance * 100, 1),
        reason: `Minimum ${minLot} lot risks $${round(minLotRisk, 2)} (${round(minLotRisk / balance * 100, 1)}% of $${balance}) — over your ${cappedRiskPct}% cap. Skip, use a cent account, or paper only.` };
    }
    const risk = lots * riskPerLot;
    return { ...base, verdict: 'OK', assetClass: inst.assetClass,
      suggestedLots: round(lots, 2), riskUsd: round(risk, 2),
      riskPctOfBalance: round(risk / balance * 100, 2),
      reason: 'Minimum lot fits risk budget; size rounded down.' };
  });
  const okRisk = rows.filter(r => r.verdict === 'OK')
    .reduce((a, r) => a + (r.riskUsd || 0), 0);
  const guidance = balance <= 10
    ? 'Balance $10 or less: paper/demo or fractional crypto spot only. Forex/gold minimum lots can wipe the account in one trade.'
    : balance <= 100
      ? 'Small balance: cent account or fractional crypto spot; forex/gold only when minimum-lot risk fits the cap.'
      : 'Keep risk per trade at or below the cap; size down, never up, after losses.';
  return {
    ok: true, balance, riskPct: cappedRiskPct,
    riskPctCapped: riskPct > 2, riskBudgetUsd: round(riskBudget, 2),
    dailyLossStopUsd: round(balance * Math.min(dailyLossPct || 3, 5) / 100, 2),
    maxOpenRiskUsd: round(balance * Math.min(maxOpenRiskPct || 3, 6) / 100, 2),
    openRiskIfAllOkUsd: round(okRisk, 2),
    openRiskWarning: okRisk > balance * Math.min(maxOpenRiskPct || 3, 6) / 100
      ? 'Taking every OK signal together exceeds max open risk — pick fewer.' : null,
    guidance, rows,
    note: 'No profit guarantee. Signals are paper/unvalidated with no proven edge. Sizing limits loss only if the stop fills near its price; gaps/slippage/fees can lose more. SKIP means the account is too small for that signal, not that the signal is bad.',
  };
}


/* ---- SL/TP distance clarity (display only; frozen V2 untouched) ---- */
/**
 * Distance from entry to SL/TP1/TP2 in pips (forex/JPY/gold), % and
 * approx USD at 0.01 lot. Crypto has no pip: % + $ per 0.01 unit.
 * USD conversion: quote USD/USDT = 1; USD-base pairs (USD/JPY etc.)
 * approx 1/entry; anything else null — never guessed. Approx only:
 * broker contract/spread/slippage differ.
 */
function signalLevelDistances({ instrument, entry, stopLoss, takeProfit1, takeProfit2 } = {}) {
  entry = num(entry);
  if (!instrument || !(entry > 0)) return null;
  const quote = instrument.quote || 'USD';
  let rate = null;
  if (quote === 'USD' || quote === 'USDT') rate = 1;
  else if (instrument.base === 'USD') rate = 1 / entry;
  const level = v => {
    v = num(v); if (!(v > 0)) return null;
    const dist = Math.abs(v - entry);
    return {
      price: v, priceDistance: round(dist, 8),
      pips: instrument.pipSize ? round(dist / instrument.pipSize, 1) : null,
      pct: round(dist / entry * 100, 2),
      usdAt001Lot: rate === null ? null
        : round(dist * (instrument.contractSize || 1) * 0.01 * rate, 2),
    };
  };
  return {
    assetClass: instrument.assetClass, pipSize: instrument.pipSize || null,
    contractSize: instrument.contractSize || 1, quoteCurrency: quote,
    conversionRateApprox: rate === null ? null : round(rate, 8),
    unitLabel: instrument.assetClass === 'crypto' ? '0.01 unit' : '0.01 lot',
    stopLoss: level(stopLoss), takeProfit1: level(takeProfit1),
    takeProfit2: level(takeProfit2),
    note: 'Approx at 0.01 lot before spread/fees/slippage; broker contract may differ. SL/TP distance is set by volatility (frozen V2) — account size changes the LOT, not the SL: a tighter SL is hit more often.',
  };
}

/* ---------------- Trading journal ---------------- */
const JOURNAL_FIELDS = ['instrument', 'direction', 'entryPrice', 'exitPrice',
  'stopLoss', 'size', 'sizeUnit', 'contractSize', 'costs', 'openedAt',
  'closedAt', 'notes', 'screenshotUrl', 'followedPlan', 'tags'];

function validateJournalTrade(input, registry = []) {
  const errors = [];
  const t = {};
  t.instrument = String(input.instrument || '').trim().toUpperCase();
  if (!t.instrument) errors.push('instrument is required');
  t.direction = String(input.direction || '').trim().toUpperCase();
  if (!['BUY', 'SELL'].includes(t.direction)) errors.push('direction must be BUY or SELL');
  t.entryPrice = num(input.entryPrice);
  if (!(t.entryPrice > 0)) errors.push('entryPrice must be > 0');
  t.exitPrice = num(input.exitPrice);
  if (t.exitPrice !== null && !(t.exitPrice > 0)) errors.push('exitPrice must be > 0 when given');
  t.stopLoss = num(input.stopLoss);
  if (t.stopLoss !== null && !(t.stopLoss > 0)) errors.push('stopLoss must be > 0 when given');
  if (t.stopLoss !== null && t.entryPrice > 0 && t.stopLoss === t.entryPrice) {
    errors.push('stopLoss cannot equal entryPrice (zero risk distance)');
  }
  t.size = num(input.size);
  if (!(t.size > 0)) errors.push('size must be > 0');
  t.sizeUnit = ['lots', 'units'].includes(input.sizeUnit) ? input.sizeUnit : 'units';
  const inst = registry.length ? findInstrument(registry, t.instrument) : null;
  t.contractSize = num(input.contractSize) || (inst ? inst.contractSize : null);
  if (t.sizeUnit === 'lots' && !(t.contractSize > 0)) {
    errors.push('sizeUnit=lots needs a known instrument or an explicit contractSize');
  }
  t.costs = num(input.costs) ?? 0;
  if (t.costs < 0) errors.push('costs cannot be negative');
  t.openedAt = input.openedAt ? new Date(input.openedAt).toISOString() : null;
  if (input.openedAt && Number.isNaN(Date.parse(input.openedAt))) errors.push('openedAt is not a valid date');
  t.closedAt = input.closedAt ? new Date(input.closedAt).toISOString() : null;
  if (input.closedAt && Number.isNaN(Date.parse(input.closedAt))) errors.push('closedAt is not a valid date');
  if (t.openedAt && t.closedAt && t.closedAt < t.openedAt) errors.push('closedAt is before openedAt');
  if (t.exitPrice !== null && !t.closedAt) t.closedAt = t.openedAt; // closed trade, date = open if unknown
  t.notes = String(input.notes || '').slice(0, 2000);
  t.screenshotUrl = String(input.screenshotUrl || '').trim().slice(0, 500);
  if (t.screenshotUrl && !/^https?:\/\//i.test(t.screenshotUrl)) {
    errors.push('screenshotUrl must be an http(s) link (upload storage is not built yet)');
  }
  t.followedPlan = input.followedPlan === true || input.followedPlan === 'true' ? true
    : input.followedPlan === false || input.followedPlan === 'false' ? false : null;
  t.tags = Array.isArray(input.tags)
    ? input.tags.map(x => String(x).trim()).filter(Boolean).slice(0, 10)
    : String(input.tags || '').split(';').map(x => x.trim()).filter(Boolean).slice(0, 10);
  return { errors, trade: errors.length ? null : t };
}

/** Realized P&L (quote currency) and R. R is null without a stop — never invented. */
function journalTradeResult(t) {
  const units = t.sizeUnit === 'lots' ? t.size * (t.contractSize || 1) : t.size;
  const closed = t.exitPrice !== null && t.exitPrice !== undefined;
  if (!closed) return { status: 'open', units: round(units, 6), pnl: null, realizedR: null };
  const dir = t.direction === 'BUY' ? 1 : -1;
  const gross = dir * (t.exitPrice - t.entryPrice) * units;
  const pnl = gross - (t.costs || 0);
  let realizedR = null;
  if (t.stopLoss) {
    const risk = Math.abs(t.entryPrice - t.stopLoss) * units;
    if (risk > 0) realizedR = pnl / risk;
  }
  return {
    status: 'closed', units: round(units, 6),
    grossPnl: round(gross, 2), costs: t.costs || 0,
    pnl: round(pnl, 2), realizedR: round(realizedR, 3),
  };
}

function journalStats(trades) {
  const closed = trades.map(t => ({ t, r: journalTradeResult(t) }))
    .filter(x => x.r.status === 'closed')
    .sort((a, b) => String(a.t.closedAt || '').localeCompare(String(b.t.closedAt || '')));
  const withR = closed.filter(x => x.r.realizedR !== null);
  const wins = closed.filter(x => x.r.pnl > 0).length;
  const totalR = withR.reduce((s, x) => s + x.r.realizedR, 0);
  const grossWin = closed.filter(x => x.r.pnl > 0).reduce((s, x) => s + x.r.pnl, 0);
  const grossLoss = Math.abs(closed.filter(x => x.r.pnl < 0).reduce((s, x) => s + x.r.pnl, 0));
  // Max drawdown of cumulative R equity curve.
  let equity = 0; let peak = 0; let maxDD = 0;
  for (const x of withR) {
    equity += x.r.realizedR; peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, peak - equity);
  }
  const holds = closed.filter(x => x.t.openedAt && x.t.closedAt)
    .map(x => (Date.parse(x.t.closedAt) - Date.parse(x.t.openedAt)) / 3600000);
  const opened = trades.filter(t => t.openedAt).map(t => Date.parse(t.openedAt)).filter(Number.isFinite);
  const spanWeeks = opened.length > 1
    ? Math.max(1 / 7, (Math.max(...opened) - Math.min(...opened)) / (7 * 24 * 3600000)) : null;
  const tagged = trades.filter(t => t.followedPlan !== null && t.followedPlan !== undefined);
  return {
    totalTrades: trades.length,
    openTrades: trades.length - closed.length,
    closedTrades: closed.length,
    wins, losses: closed.length - wins,
    ...winRatePresentation({ wins, resolved: closed.length }),
    totalPnl: round(closed.reduce((s, x) => s + x.r.pnl, 0), 2),
    tradesWithR: withR.length,
    totalR: withR.length ? round(totalR, 2) : null,
    expectancyR: withR.length ? round(totalR / withR.length, 3) : null,
    profitFactor: grossLoss > 0 ? round(grossWin / grossLoss, 2) : null,
    maxDrawdownR: withR.length ? round(maxDD, 2) : null,
    avgHoldHours: holds.length ? round(holds.reduce((a, b) => a + b, 0) / holds.length, 1) : null,
    tradesPerWeek: spanWeeks ? round(trades.length / spanWeeks, 2) : null,
    discipline: {
      tagged: tagged.length,
      followedPlan: tagged.filter(t => t.followedPlan).length,
      adherencePct: tagged.length
        ? round(tagged.filter(t => t.followedPlan).length / tagged.length * 100, 1) : null,
      note: 'Self-tagged by you; the app cannot verify discipline.',
    },
    note: 'P&L in quote currency per trade (mixed currencies are summed as-is — keep one account currency for clean totals). R needs a stopLoss; trades without one are excluded from R stats, never guessed.',
  };
}

/* CSV: simple RFC4180-ish parser (quotes, commas, newlines in quotes). */
function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let inQ = false;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') inQ = false;
      else cell += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some(x => x.trim() !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some(x => x.trim() !== '')) rows.push(row);
  return rows;
}
const csvCell = v => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const JOURNAL_CSV_COLUMNS = [...JOURNAL_FIELDS, 'pnl', 'realizedR'];
function journalToCsv(trades) {
  const lines = [JOURNAL_CSV_COLUMNS.join(',')];
  for (const t of trades) {
    const r = journalTradeResult(t);
    lines.push(JOURNAL_CSV_COLUMNS.map(c => csvCell(
      c === 'pnl' ? r.pnl : c === 'realizedR' ? r.realizedR
        : c === 'tags' ? (t.tags || []).join(';') : t[c])).join(','));
  }
  return lines.join('\n') + '\n';
}
function journalFromCsv(text, registry = []) {
  const rows = parseCsv(text);
  if (!rows.length) return { trades: [], errors: [{ row: 0, error: 'Empty CSV' }] };
  const header = rows[0].map(h => h.trim());
  const missing = ['instrument', 'direction', 'entryPrice', 'size'].filter(c => !header.includes(c));
  if (missing.length) {
    return { trades: [], errors: [{ row: 1, error: `Missing required columns: ${missing.join(', ')}` }] };
  }
  const trades = []; const errors = [];
  rows.slice(1).forEach((cells, i) => {
    const input = {};
    header.forEach((h, j) => { if (JOURNAL_FIELDS.includes(h)) input[h] = cells[j]; });
    const { errors: errs, trade } = validateJournalTrade(input, registry);
    if (errs.length) errors.push({ row: i + 2, error: errs.join('; ') });
    else trades.push(trade);
  });
  return { trades, errors };
}

/* ---------------- Portfolio risk analytics ---------------- */
function exposureFor(symbol, direction, registry) {
  const inst = registry.length ? findInstrument(registry, symbol) : null;
  const dir = direction === 'BUY' ? 1 : -1;
  if (!inst) return { group: 'other', currencies: {} };
  const currencies = {};
  if (inst.base) currencies[inst.base] = dir;
  if (inst.quote && inst.assetClass === 'forex') currencies[inst.quote] = -dir;
  const group = inst.assetClass === 'crypto' ? 'crypto'
    : inst.assetClass === 'metal' ? 'metals'
      : (inst.base === 'USD' || inst.quote === 'USD') ? 'usd-majors' : 'forex-crosses';
  return { group, currencies, assetClass: inst.assetClass };
}

/**
 * openJournal: user's open journal trades; activeSignals: app paper signals.
 * riskPctPerTrade: assumed risk per position for aggregate estimate.
 */
function portfolioRisk({ openJournal = [], activeSignals = [], registry = [], riskPctPerTrade = 1 } = {}) {
  const positions = [
    ...openJournal.map(t => ({ source: 'journal', symbol: t.instrument, direction: t.direction })),
    ...activeSignals.map(s => ({ source: 'app-signal', symbol: s.instrument || s.symbol, direction: s.direction })),
  ];
  const currencyExposure = {}; const groups = {};
  for (const p of positions) {
    const e = exposureFor(p.symbol, p.direction, registry);
    p.group = e.group;
    groups[e.group] = (groups[e.group] || 0) + 1;
    for (const [ccy, v] of Object.entries(e.currencies)) {
      currencyExposure[ccy] = (currencyExposure[ccy] || 0) + v;
    }
  }
  const warnings = [];
  for (const [ccy, v] of Object.entries(currencyExposure)) {
    if (Math.abs(v) >= 3) warnings.push(`${ccy} exposure is ${v > 0 ? 'long' : 'short'} ×${Math.abs(v)} positions — one ${ccy} move hits all of them together.`);
  }
  if ((groups.crypto || 0) >= 2) warnings.push(`${groups.crypto} crypto positions: BTC/ETH/SOL usually fall together; count them as roughly one bet, not ${groups.crypto} independent ones.`);
  if ((groups['usd-majors'] || 0) >= 3) warnings.push(`${groups['usd-majors']} USD-major positions share the USD leg; they are correlated, not independent.`);
  const aggregateRiskPct = round(positions.length * (num(riskPctPerTrade) || 0), 2);
  if (aggregateRiskPct > 6) warnings.push(`Aggregate open risk ≈ ${aggregateRiskPct}% if every stop hits (at ${riskPctPerTrade}% per trade). Above ~6% one bad day hurts badly.`);
  return {
    positions, positionCount: positions.length,
    currencyExposure, groups,
    riskPctPerTrade: num(riskPctPerTrade),
    aggregateRiskPct,
    warnings,
    note: 'Analytics only, not a recommendation. Exposure counts positions (not money-weighted; journal sizes differ). App signals are paper/unvalidated. Correlation here is structural (shared currency legs), not a measured rolling correlation — that needs price history per position and is listed as missing.',
  };
}

/* ---------------- Market scanner / watchlist ----------------
 * Rows separate (Phase 5 PR A): latest scan decision, any still-active
 * paper signal, and publishing eligibility. A NO_TRADE scan must not
 * hide an ACTIVE BUY/SELL, and publishing-restricted (gold/majors
 * app-only) must not read as "no signal". */
function scannerRows({
  registry = [], latest = {}, sessions = null, now = Date.now(),
  activeSignals = [], signalEvents = [], publishingAllowedFor = null,
} = {}) {
  return registry.filter(i => i.enabled).map(inst => {
    const key = inst.assetClass === 'crypto' ? inst.providers.binance : inst.symbol;
    const l = latest[key] || latest[inst.symbol] || null;
    const publishingAllowed = publishingAllowedFor
      ? publishingAllowedFor(inst) : null;
    if (!l) {
      // No scan yet: still surface an active signal for this instrument
      // rather than pretending nothing exists.
      const presented = overlayLatestWithActiveSignal({
        symbol: key, instrument: inst.symbol, assetClass: inst.assetClass,
        direction: 'NO_TRADE', status: 'DATA_UNAVAILABLE', score: null,
        entry: null, reasons: ['No scan result yet.'], indicators: {},
        signalCreated: false, createdAt: null,
      }, activeSignals, { publishingAllowed, signalEvents });
      return {
        symbol: inst.symbol, assetClass: inst.assetClass, available: false,
        status: 'DATA_UNAVAILABLE', scanStatus: 'DATA_UNAVAILABLE',
        displayStatus: presented.displayStatus,
        displayLabel: presented.displayLabel,
        approvedSignal: false,
        activeSignal: presented.activeSignal,
        hasActiveSignal: presented.hasActiveSignal,
        activeDirection: presented.activeDirection,
        scanDecision: presented.scanDecision,
        watchlistClassification: presented.watchlistClassification,
        watchlistLabel: presented.watchlistLabel,
        checks: presented.checks,
        passedChecks: presented.passedChecks,
        failedChecks: presented.failedChecks,
        publishingEligibility: presented.publishingEligibility,
        publishingRestricted: presented.publishingRestricted,
        presentationLabel: 'Market observation — not an approved signal',
        condition: 'unavailable — no scan result yet (scanner reuses the last scheduled scan; it never burns extra provider budget)',
        validated: inst.validated,
      };
    }
    const ind = l.indicators || {};
    const ageMin = l.createdAt ? Math.round((now - Date.parse(l.createdAt)) / 60000) : null;
    const trend = ind.ema20 && ind.ema50
      ? (ind.ema20 > ind.ema50 ? 'EMA20 above EMA50 (up)' : 'EMA20 below EMA50 (down)') : 'unknown';
    const presented = overlayLatestWithActiveSignal(
      { ...l, assetClass: l.assetClass || inst.assetClass },
      activeSignals, { publishingAllowed, signalEvents });
    const refPrice = presented.approvedSignal ? l.entry : presented.referencePrice;
    const volatility = ind.atr && refPrice
      ? `${round(ind.atr / refPrice * 100, 2)}% ATR(14) of price` : 'unknown';
    const condition = presented.scanStatus === 'WAIT_FOR_NEWS' ? 'news window — WAIT FOR NEWS'
      : presented.scanStatus === 'MARKET_CLOSED' ? 'market closed'
        : presented.scanStatus === 'DATA_UNAVAILABLE' ? 'data unavailable'
          : ind.adx === null || ind.adx === undefined ? 'unknown'
            : ind.adx >= 30 ? `trending (ADX ${ind.adx})` : `ranging/chop (ADX ${ind.adx})`;
    return {
      symbol: inst.symbol, assetClass: inst.assetClass, available: true,
      // `status` stays the latest-scan status; `displayStatus` is the
      // headline (ACTIVE_BUY/SELL wins over a NO_TRADE scan).
      status: presented.scanStatus, scanStatus: presented.scanStatus,
      displayStatus: presented.displayStatus,
      displayLabel: presented.displayLabel,
      approvedSignal: presented.approvedSignal,
      activeSignal: presented.activeSignal,
      hasActiveSignal: presented.hasActiveSignal,
      activeDirection: presented.activeDirection,
      scanDecision: presented.scanDecision,
      watchlistClassification: presented.watchlistClassification,
      watchlistLabel: presented.watchlistLabel,
      checks: presented.checks,
      passedChecks: presented.passedChecks,
      failedChecks: presented.failedChecks,
      publishingEligibility: presented.publishingEligibility,
      publishingRestricted: presented.publishingRestricted,
      presentationLabel: presented.presentationLabel,
      marketBias: presented.marketBias, confluence: presented.confluence,
      referencePrice: presented.referencePrice,
      lastScanDirection: l.direction, score: l.score ?? null,
      trend, higherTrend: ind.higherTrend || 'unknown',
      condition, volatility, rsi: ind.rsi ?? null,
      sessionsActive: sessions ? sessions.active : (l.sessions || []),
      dataAgeMinutes: ageMin,
      stale: Boolean(l.stale) || (ageMin !== null && ageMin > 120),
      validated: inst.validated,
      label: inst.assetClass === 'crypto'
        ? 'paper observation' : 'app-only research/paper observation (licensing + no proven edge)',
    };
  });
}

/* ---------------- Calendar explanations ---------------- */
const EVENT_EXPLANATIONS = [
  [/employment|nfp|nonfarm/i, 'US jobs report. Moves USD and gold hard; the surprise vs forecast matters, not the headline alone. We show schedule only — forecast/actual are licensed data.'],
  [/cpi|consumer price/i, 'US inflation. Hotter inflation usually pushes rate-cut expectations back (USD up, gold pressured); cooler does the opposite. Schedule only here.'],
  [/ppi|producer price/i, 'US producer inflation — an early hint for CPI. Medium impact. Schedule only here.'],
  [/fomc|federal reserve/i, 'Fed rate decision + press conference. The statement wording and presser often move markets more than the rate itself.'],
  [/ecb/i, 'ECB rate decision + press conference. EUR and EUR pairs react to guidance on future cuts/hikes.'],
  [/bank of england|boe|mpc/i, 'BoE rate decision. GBP reacts to the vote split and guidance.'],
  [/bank of japan|boj/i, 'BoJ decision, no fixed statement time — wide protection window. JPY can gap on policy shifts.'],
  [/bank of canada|boc/i, 'BoC rate decision. CAD also reacts to oil.'],
  [/rba/i, 'RBA rate decision. AUD reacts to guidance and China/commodity tone.'],
  [/rbnz/i, 'RBNZ rate decision. NZD is thinly traded; moves can be sharp.'],
  [/snb/i, 'SNB rate decision. CHF is a safe-haven; surprises move it fast.'],
];
function explainEvent(name) {
  for (const [re, text] of EVENT_EXPLANATIONS) if (re.test(name || '')) return text;
  return 'Scheduled official release. We show the schedule only; forecast/actual values are licensed data and are never invented here.';
}

/* ---------------- Research laboratory ---------------- */
function researchLab({ hypotheses = [], paperTrading = null, stats = null } = {}) {
  return {
    strategyVersions: [
      { version: 'v1 (retired)', summary: '15m confluence. Backtest: BTC +0.24R total, ETH −6.30R, SOL −9.48R over ~10 days. Retired: stops too small, fees ate expectancy.' },
      { version: 'v2 (frozen, live paper)', summary: '1h EMA20/50 + 4h trend, ADX ≥30, score ≥5/7, SL 2×ATR, trail 4×ATR, TP milestones 1.5R/2.5R, 144h time stop, news protection. Frozen during forward paper test — parameters do not change silently.' },
    ],
    phase4: {
      summary: '3-year H1 backtest, 50/25/25 train/validation/untouched test, costs included.',
      forexMajorsTestExpectancyR: {
        'EUR/USD': -0.271, 'GBP/USD': -0.28, 'USD/JPY': -0.389, 'USD/CHF': -0.267,
        'USD/CAD': -0.145, 'AUD/USD': -0.325, 'NZD/USD': -0.528,
      },
      gold: '+0.024R over 87 test trades — inconclusive, CI spans zero. Not proven profitable.',
      crypto: '+0.032R/trade out-of-sample historically, max drawdown 47.88R. Small, fragile, not proven.',
      pooledBaseline: '603 test trades, −0.269R, CI95 [−0.388, −0.147].',
    },
    phase4b: {
      summary: '7 pre-registered variants, ALL rejected by the promotion gate defined before running. None promoted; live config unchanged; test period is consumed research data and will not be re-tuned on.',
      variants: [
        'V1 H4+D1: test +0.001R — breakeven, not an edge',
        'V2 ADX≥40: −0.337R', 'V3 score≥6/7: −0.194R',
        'V4 London+NY only: −0.300R', 'V5 wide stop/trail: −0.162R',
        'V6 mean-reversion majors: −0.150R',
        'V7 gold London+NY: train+validation +0.517R but test −0.008R (likely overfit)',
      ],
    },
    hypotheses: hypotheses.map(h => ({
      id: h.id, name: h.name, status: h.status,
      rationale: h.rationale, horizon: h.horizon,
      references: h.references, researchCost: h.researchCost,
      limitations: h.limitations,
    })),
    promotionGate: 'Net expectancy ≥ +0.10R, multiple-testing-adjusted CI lower bound > 0, profit factor ≥ 1.20, positive at 1.5× costs, ≥3/4 walk-forward folds positive, DSR ≥ 95% where applicable, ≥90 days forward paper, verified data licensing + regulatory review. No automatic commercial promotion.',
    paperTrading, stats,
    methodology: 'Chronological splits only, completed candles, next-open entry in backtests, conservative same-candle SL-first resolution, gap-through-stop at worse price, costs deducted, immutable signal ledger, losses public.',
    limitations: [
      'No bid/ask history: mid-price + assumed spread/slippage.',
      'Live entry = signal candle close; real fills differ (scan interval, hosting sleep, Telegram latency).',
      'Twelve Data free tier: own paper/research only, no redistribution — gold/majors stay app-only.',
      'Calendar is official schedules only; no forecast/actual surprise data at $0.',
      'No statistically defensible edge has been found yet. Signals are experimental/paper and are not sold.',
    ],
  };
}

module.exports = {
  positionSize, smallAccountGuard, signalLevelDistances, validateJournalTrade, journalTradeResult, journalStats,
  parseCsv, journalToCsv, journalFromCsv, JOURNAL_CSV_COLUMNS, JOURNAL_FIELDS,
  portfolioRisk, scannerRows, explainEvent, researchLab,
};
