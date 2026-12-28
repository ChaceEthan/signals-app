'use strict';
// Binance PUBLIC market data — no API key, no account, free.
// Default host is the public data mirror (works in regions where
// api.binance.com is restricted). Override with BINANCE_BASE_URL.
const BASE = (process.env.BINANCE_BASE_URL || 'https://data-api.binance.vision').replace(/\/$/, '');

async function fetchJson(path, fetchImpl = fetch) {
  const res = await fetchImpl(BASE + path, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`Binance ${path} -> HTTP ${res.status}`);
  return res.json();
}

function parseKlines(rows) {
  return rows.map(r => ({
    openTime: r[0], open: Number(r[1]), high: Number(r[2]), low: Number(r[3]),
    close: Number(r[4]), volume: Number(r[5]), closeTime: r[6],
  }));
}

async function fetchCandles(symbol, interval = '15m', limit = 200, fetchImpl = fetch) {
  const rows = await fetchJson(`/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}`, fetchImpl);
  return parseKlines(rows);
}

async function fetchPrice(symbol, fetchImpl = fetch) {
  const d = await fetchJson(`/api/v3/ticker/price?symbol=${encodeURIComponent(symbol)}`, fetchImpl);
  return Number(d.price);
}

module.exports = { fetchCandles, fetchPrice, parseKlines, BASE };
