'use strict';
// Binance PUBLIC market data — no API key, no account, free.
// Default host is the public data mirror (works in regions where
// api.binance.com is restricted). Override with BINANCE_BASE_URL.
const BASE = (process.env.BINANCE_BASE_URL || 'https://data-api.binance.vision').replace(/\/$/, '');
const { fetchWithTimeout } = require('./fetchutil');
const INTERVAL_MS = { '5m': 300000, '15m': 900000, '30m': 1800000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };

async function fetchJson(path, fetchImpl = fetch, timeoutMs = 10000) {
  const res = await fetchWithTimeout(fetchImpl, BASE + path, { headers: { accept: 'application/json' } }, timeoutMs);
  if (!res.ok) throw new Error(`Binance ${path} -> HTTP ${res.status}`);
  return res.json();
}

function parseKlines(rows) {
  return rows.map(r => ({
    openTime: r[0], open: Number(r[1]), high: Number(r[2]), low: Number(r[3]),
    close: Number(r[4]), volume: Number(r[5]), closeTime: r[6],
  }));
}

async function fetchCandles(symbol, interval = '1h', limit = 300, fetchImpl = fetch, timeoutMs = 10000) {
  const rows = await fetchJson(`/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}`, fetchImpl, timeoutMs);
  return parseKlines(rows);
}

// Paginated history for backtests (Binance caps one request at 1000 candles).
// Returns completed candles only, oldest first, de-duplicated.
async function fetchCandlesRange(symbol, interval = '1h', days = 1095, fetchImpl = fetch, now = Date.now()) {
  const step = INTERVAL_MS[interval];
  if (!step) throw new Error(`Unsupported interval ${interval}`);
  const start = now - days * 86400000;
  const byTime = new Map();
  let cursor = start;
  while (cursor < now) {
    const rows = await fetchJson(
      `/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=1000&startTime=${cursor}&endTime=${now}`,
      fetchImpl);
    if (!rows.length) break;
    for (const candle of parseKlines(rows)) {
      if (candle.closeTime <= now) byTime.set(candle.openTime, candle);
    }
    cursor = rows[rows.length - 1][0] + step;
    if (rows.length < 1000) break;
  }
  return [...byTime.values()].sort((a, b) => a.openTime - b.openTime);
}

async function fetchPrice(symbol, fetchImpl = fetch, timeoutMs = 10000) {
  const d = await fetchJson(`/api/v3/ticker/price?symbol=${encodeURIComponent(symbol)}`, fetchImpl, timeoutMs);
  return Number(d.price);
}

module.exports = { fetchCandles, fetchCandlesRange, fetchPrice, parseKlines, BASE };
