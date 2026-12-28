'use strict';
/**
 * Instrument registry (Phase 2a).
 *
 * The list of tradable instruments lives in config/instruments.json, NOT in
 * code, so instruments can be enabled/disabled/added without a code change:
 *   - edit config/instruments.json, or point INSTRUMENTS_CONFIG at another
 *     JSON file with the same shape ({ "instruments": [ ... ] } or a bare
 *     array), or
 *   - INSTRUMENTS_ENABLED=EUR/USD,XAU/USD,BTC/USD   (only these enabled)
 *   - INSTRUMENTS_DISABLED=USD/CHF,NZD/USD          (force-disable)
 *   - INSTRUMENTS_JSON='[{"symbol":"USD/SEK", ...}]' (add or override fields
 *     of an existing symbol; merged shallowly, costModel/providers merged too)
 *   - SYMBOLS=BTCUSDT,ETHUSDT (legacy: restricts which crypto pairs scan)
 * Aliases BTCUSDT / BTCUSD / BTC/USD all resolve to the BTC/USD instrument.
 *
 * Pip convention (documented, broker conventions differ):
 *   JPY forex pairs 1 pip = 0.01, other forex 1 pip = 0.0001,
 *   XAU/USD 1 pip = 0.10 USD (some brokers use 0.01), XAG/USD 1 pip = 0.01 USD,
 *   crypto has no pip (distances are reported in %).
 *
 * Trading hours: forex/metals use the standard 24/5 week approximated in UTC
 * as Sunday 22:00 UTC open -> Friday 22:00 UTC close. The real boundary is
 * 17:00 New York time, so during US daylight saving it shifts to 21:00 UTC;
 * the fixed 22:00 UTC approximation can skip the first/last hour in summer.
 * That fails closed (no fetch, no signal) rather than trading on a closed
 * market, which is the safe direction. Session windows below are the usual
 * approximate UTC windows and also shift ~1h with DST.
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_CONFIG = path.join(__dirname, '..', 'config', 'instruments.json');

const SESSIONS_UTC = {
  Sydney: { openUtc: 21, closeUtc: 6 },
  Tokyo: { openUtc: 0, closeUtc: 9 },
  London: { openUtc: 8, closeUtc: 17 },
  'New York': { openUtc: 13, closeUtc: 22 },
};

function aliasKey(symbol) {
  return String(symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function validateInstrument(inst, index) {
  const where = `instruments[${index}]${inst && inst.symbol ? ` (${inst.symbol})` : ''}`;
  if (!inst || typeof inst !== 'object') throw new Error(`${where}: not an object`);
  if (!inst.symbol || typeof inst.symbol !== 'string') throw new Error(`${where}: missing symbol`);
  if (!['forex', 'metal', 'crypto'].includes(inst.assetClass)) {
    throw new Error(`${where}: assetClass must be forex|metal|crypto`);
  }
  if (!inst.providers || (!inst.providers.binance && !inst.providers.twelvedata)) {
    throw new Error(`${where}: needs at least one provider symbol (binance or twelvedata)`);
  }
  if (inst.assetClass !== 'crypto' && !(inst.pipSize > 0)) {
    throw new Error(`${where}: forex/metal instruments need pipSize > 0`);
  }
  if (!(inst.tickSize > 0)) throw new Error(`${where}: tickSize must be > 0`);
  if (!(inst.contractSize > 0)) throw new Error(`${where}: contractSize must be > 0`);
  if (!Number.isInteger(inst.precision) || inst.precision < 0 || inst.precision > 10) {
    throw new Error(`${where}: precision must be an integer 0-10`);
  }
  if (!['forex_24_5', '24_7'].includes(inst.tradingHours)) {
    throw new Error(`${where}: tradingHours must be forex_24_5|24_7`);
  }
  return {
    ...inst,
    enabled: inst.enabled !== false,
    validated: inst.validated === true,
    sessions: Array.isArray(inst.sessions) ? inst.sessions : [],
    costModel: {
      typicalSpreadPips: null, slippagePips: null, commissionRoundTripPct: 0,
      ...(inst.costModel || {}),
    },
  };
}

function mergeInstrument(base, override) {
  return {
    ...base, ...override,
    providers: { ...(base.providers || {}), ...(override.providers || {}) },
    costModel: { ...(base.costModel || {}), ...(override.costModel || {}) },
  };
}

function parseSymbolList(value) {
  return String(value || '').split(',').map(s => s.trim()).filter(Boolean);
}

/**
 * Load the registry. `env` is injectable for tests; defaults to process.env.
 * Throws with a clear message on invalid config — a silently empty registry
 * would look like "no signals" instead of an operator error.
 */
function loadInstruments(env = process.env) {
  let raw;
  const configPath = env.INSTRUMENTS_CONFIG || DEFAULT_CONFIG;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    throw new Error(`instrument registry: cannot read/parse ${configPath}: ${e.message}`);
  }
  let list = Array.isArray(raw) ? raw : raw.instruments;
  if (!Array.isArray(list) || !list.length) {
    throw new Error(`instrument registry: ${configPath} has no instruments array`);
  }
  list = list.map((inst, i) => validateInstrument(inst, i));

  if (env.INSTRUMENTS_JSON) {
    let extra;
    try { extra = JSON.parse(env.INSTRUMENTS_JSON); }
    catch (e) { throw new Error(`INSTRUMENTS_JSON is not valid JSON: ${e.message}`); }
    if (!Array.isArray(extra)) throw new Error('INSTRUMENTS_JSON must be a JSON array of instruments');
    for (const override of extra) {
      const idx = list.findIndex(i => aliasKey(i.symbol) === aliasKey(override.symbol));
      if (idx >= 0) list[idx] = validateInstrument(mergeInstrument(list[idx], override), idx);
      else list.push(validateInstrument(override, list.length));
    }
  }

  const seen = new Set();
  for (const inst of list) {
    const key = aliasKey(inst.symbol);
    if (seen.has(key)) throw new Error(`instrument registry: duplicate symbol ${inst.symbol}`);
    seen.add(key);
  }

  // Legacy SYMBOLS env (crypto pairs, e.g. BTCUSDT,ETHUSDT): restricts crypto.
  if (env.SYMBOLS) {
    const wanted = new Set(parseSymbolList(env.SYMBOLS).map(aliasKey));
    for (const inst of list) {
      if (inst.assetClass === 'crypto') {
        inst.enabled = inst.enabled && (wanted.has(aliasKey(inst.symbol)) || wanted.has(aliasKey(inst.providers.binance)));
      }
    }
  }
  if (env.INSTRUMENTS_ENABLED) {
    const wanted = new Set(parseSymbolList(env.INSTRUMENTS_ENABLED).map(aliasKey));
    for (const inst of list) {
      inst.enabled = wanted.has(aliasKey(inst.symbol)) || wanted.has(aliasKey(inst.providers.binance));
    }
  }
  if (env.INSTRUMENTS_DISABLED) {
    const unwanted = new Set(parseSymbolList(env.INSTRUMENTS_DISABLED).map(aliasKey));
    for (const inst of list) {
      if (unwanted.has(aliasKey(inst.symbol)) || unwanted.has(aliasKey(inst.providers.binance))) inst.enabled = false;
    }
  }
  return list;
}

function findInstrument(instruments, symbol) {
  const key = aliasKey(symbol);
  return instruments.find(i =>
    aliasKey(i.symbol) === key ||
    aliasKey(i.providers.binance) === key ||
    aliasKey(i.providers.twelvedata) === key) || null;
}

// Preferred provider: Binance for crypto (free, no key, backtest-compatible),
// Twelve Data for forex/metals.
function providerFor(instrument) {
  if (instrument.providers.binance) return 'binance';
  if (instrument.providers.twelvedata) return 'twelvedata';
  return null;
}

/** Price distance -> pips (null for crypto, which has no pip). */
function toPips(instrument, distance) {
  if (!instrument || !instrument.pipSize || !Number.isFinite(distance)) return null;
  return Math.round(Math.abs(distance) / instrument.pipSize * 10) / 10;
}

/**
 * Estimated round-trip trading cost from the registry cost model.
 * Forex/metals: (typical spread + slippage) in pips, converted to % of the
 * entry price, plus any commission %. Crypto: the flat commission % (0.15%,
 * the same assumption the v2 backtest used). This is an ASSUMPTION for
 * reporting — Twelve Data's free tier has no bid/ask, so there is no live
 * spread to measure yet.
 */
function estimatedRoundTripCost(instrument, entryPrice) {
  const cm = (instrument && instrument.costModel) || {};
  let pips = null;
  if (instrument && instrument.pipSize && cm.typicalSpreadPips !== null && cm.typicalSpreadPips !== undefined) {
    pips = Math.round(((cm.typicalSpreadPips || 0) + (cm.slippagePips || 0)) * 10) / 10;
  }
  let pct = cm.commissionRoundTripPct || 0;
  if (pips !== null && entryPrice > 0) pct += (pips * instrument.pipSize / entryPrice) * 100;
  return {
    pips,
    pct: Math.round(pct * 10000) / 10000,
    basis: pips !== null
      ? `assumed spread ${cm.typicalSpreadPips} pips + slippage ${cm.slippagePips || 0} pips (no live bid/ask on free tier)`
      : `assumed ${pct}% round-trip fees+slippage (same as v2 backtest)`,
  };
}

/** Is the market open for this instrument at `now` (ms epoch)? See header for the UTC approximation. */
function isMarketOpen(instrument, now = Date.now()) {
  if (!instrument || instrument.tradingHours === '24_7') return true;
  const d = new Date(now);
  const day = d.getUTCDay(); // 0 Sun .. 6 Sat
  const hour = d.getUTCHours();
  if (day === 6) return false;               // Saturday: closed all day
  if (day === 0 && hour < 22) return false;  // Sunday before 22:00 UTC open
  if (day === 5 && hour >= 22) return false; // Friday from 22:00 UTC close
  return true;
}

/** Hours since the weekly open (forex_24_5), or Infinity for 24/7 / mid-week. */
function hoursSinceWeeklyOpen(instrument, now = Date.now()) {
  if (!instrument || instrument.tradingHours === '24_7') return Infinity;
  const d = new Date(now);
  const day = d.getUTCDay();
  if (day === 0) return d.getUTCHours() - 22; // negative before open
  if (day === 1) return 2 + d.getUTCHours();  // opened Sun 22:00
  return Infinity;
}

function activeSessions(instrument, now = Date.now()) {
  if (!instrument) return [];
  if (instrument.tradingHours === '24_7') return ['24/7'];
  if (!isMarketOpen(instrument, now)) return [];
  const hour = new Date(now).getUTCHours();
  return (instrument.sessions || []).filter(name => {
    const s = SESSIONS_UTC[name];
    if (!s) return false;
    return s.openUtc <= s.closeUtc
      ? hour >= s.openUtc && hour < s.closeUtc
      : hour >= s.openUtc || hour < s.closeUtc;
  });
}

/** Public (secret-free) view of an instrument for /api/instruments. */
function publicInstrument(instrument, now = Date.now()) {
  return {
    symbol: instrument.symbol,
    assetClass: instrument.assetClass,
    base: instrument.base, quote: instrument.quote,
    provider: providerFor(instrument),
    providerSymbols: instrument.providers,
    pipSize: instrument.pipSize, tickSize: instrument.tickSize,
    contractSize: instrument.contractSize, precision: instrument.precision,
    tradingHours: instrument.tradingHours,
    marketOpen: isMarketOpen(instrument, now),
    sessions: instrument.sessions,
    activeSessions: activeSessions(instrument, now),
    typicalSpreadPips: instrument.costModel.typicalSpreadPips,
    enabled: instrument.enabled,
    validated: instrument.validated,
    validationLabel: instrument.validated
      ? 'backtested (crypto v2, see README) — still not a guarantee'
      : 'paper/unvalidated — Phase 4/4b: no forex edge; crypto-only Telegram, gold+majors app-only',
  };
}

module.exports = {
  loadInstruments, findInstrument, providerFor, toPips,
  estimatedRoundTripCost, isMarketOpen, hoursSinceWeeklyOpen,
  activeSessions, publicInstrument, aliasKey, SESSIONS_UTC,
};
