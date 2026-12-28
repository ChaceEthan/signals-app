'use strict';
/**
 * Paper-trading focus (Isaac's decision after Phase 4/4b, 2026-12-28).
 *
 * Phase 4 (3y backtest) + Phase 4b (7 pre-registered variants) found NO
 * demonstrated edge on forex majors (all test expectancy negative; every
 * variant rejected by the promotion gate). Gold was ~breakeven
 * (+0.024R, inconclusive) and crypto had a small positive out-of-sample
 * expectancy in earlier testing. So:
 *  - Telegram receives GOLD + CRYPTO paper signals only (allowlist).
 *  - Forex majors keep scanning and are recorded in the app as
 *    research-only (honest forward record), but are never sent to
 *    Telegram; suppressed messages are recorded in the outbox/audit
 *    with reason telegram_allowlist, never silently dropped.
 *  - A 60-90 day paper-trading clock runs from 2026-12-28; the review
 *    needs a meaningful resolved sample of gold+crypto before any
 *    commercial decision. No selling signals before that + licensing.
 */
const DEFAULT_TELEGRAM_INSTRUMENTS = ['XAU/USD', 'BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
const PAPER_TRADING_START = '2026-12-28';
const BANNER = 'Paper trading focus: Gold + Crypto. Forex majors: research only, no edge found in Phase 4/4b, not sent to Telegram.';

// Accept display symbols (BTCUSDT), registry symbols (BTC/USD) and
// case/space variations interchangeably.
function normalizeSymbol(value) {
  const s = String(value || '').trim().toUpperCase().replace(/\s+/g, '');
  const aliases = {
    'BTC/USD': 'BTCUSDT', 'ETH/USD': 'ETHUSDT', 'SOL/USD': 'SOLUSDT',
    XAUUSD: 'XAU/USD', GOLD: 'XAU/USD',
  };
  return aliases[s] || s;
}

function telegramAllowlist(env = process.env) {
  const raw = env.TELEGRAM_INSTRUMENTS;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return [...DEFAULT_TELEGRAM_INSTRUMENTS];
  }
  // Explicit env override (documented in README/.env.example). An empty
  // value means "use the default", never "send everything".
  return String(raw).split(',').map(normalizeSymbol).filter(Boolean);
}

function signalSymbols(signal) {
  return [signal && signal.symbol, signal && signal.instrument]
    .filter(Boolean).map(normalizeSymbol);
}

function telegramAllowed(signal, env = process.env) {
  const allow = new Set(telegramAllowlist(env).map(normalizeSymbol));
  return signalSymbols(signal).some(s => allow.has(s));
}

// Stats categories: gold / crypto / majors-research (forex). Anything
// else (e.g. silver if ever enabled) counts as research, not focus.
function categoryOf(signal) {
  const symbols = signalSymbols(signal);
  if (symbols.includes('XAU/USD')) return 'gold';
  if ((signal && signal.assetClass === 'crypto')
    || symbols.some(s => s.endsWith('USDT'))) return 'crypto';
  return 'majorsResearch';
}

const RESOLVED = ['closed', 'tp1_hit', 'tp2_hit', 'sl_hit'];
function groupStats(signals) {
  const resolved = signals.filter(s => RESOLVED.includes(s.status));
  const wins = resolved.filter(s => (s.resultR || 0) > 0).length;
  const totalR = resolved.reduce((sum, s) => sum + (s.resultR || 0), 0);
  return {
    totalSignals: signals.length,
    active: signals.filter(s => s.status === 'active').length,
    resolved: resolved.length,
    wins,
    losses: resolved.length - wins,
    winRate: resolved.length ? Math.round(wins / resolved.length * 1000) / 10 : null,
    totalR: Math.round(totalR * 100) / 100,
    avgR: resolved.length ? Math.round(totalR / resolved.length * 1000) / 1000 : null,
  };
}

function statsSplit(signals) {
  const groups = { gold: [], crypto: [], majorsResearch: [] };
  for (const s of signals || []) groups[categoryOf(s)].push(s);
  return {
    gold: groupStats(groups.gold),
    crypto: groupStats(groups.crypto),
    majorsResearch: groupStats(groups.majorsResearch),
    goldCrypto: groupStats([...groups.gold, ...groups.crypto]),
    note: 'Gold + crypto are the paper-trading focus sent to Telegram. Majors are research-only (no edge in Phase 4/4b), recorded in-app, never sent to Telegram. Losses included everywhere.',
  };
}

function paperTradingStatus(signals, { now = Date.now(), env = process.env } = {}) {
  const startDate = String(env.PAPER_TRADING_START_DATE || PAPER_TRADING_START).slice(0, 10);
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const daysElapsed = Number.isFinite(startMs)
    ? Math.max(0, Math.floor((now - startMs) / 86400000)) : null;
  const split = statsSplit(signals || []);
  const reviewStart = Number.isFinite(startMs)
    ? new Date(startMs + 60 * 86400000).toISOString().slice(0, 10) : null;
  const reviewEnd = Number.isFinite(startMs)
    ? new Date(startMs + 90 * 86400000).toISOString().slice(0, 10) : null;
  return {
    banner: BANNER,
    focus: ['gold', 'crypto'],
    telegramInstruments: telegramAllowlist(env),
    majorsResearchOnly: true,
    startDate,
    daysElapsed,
    targetDays: '60-90',
    reviewWindow: { from: reviewStart, to: reviewEnd },
    goldCryptoResolved: split.goldCrypto.resolved,
    goldCryptoActive: split.goldCrypto.active,
    stats: split,
    note: 'Review after 60-90 days AND a meaningful resolved gold+crypto sample. No selling signals before forward evidence + data licence + legal review.',
  };
}

module.exports = {
  DEFAULT_TELEGRAM_INSTRUMENTS, PAPER_TRADING_START, BANNER,
  normalizeSymbol, telegramAllowlist, telegramAllowed, categoryOf,
  statsSplit, paperTradingStatus,
};
