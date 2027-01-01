'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createMarketData, markSpikes } = require('../src/marketdata');
const { loadInstruments, findInstrument } = require('../src/instruments');
const read = f => fs.readFileSync(path.join(__dirname, '../../frontend', f), 'utf8');

test('markSpikes clamps a bad-tick wick, keeps OHLC, leaves real moves', () => {
  const base = Array.from({ length: 30 }, (_, i) => ({
    openTime: i * 900000, open: 162.9, high: 162.93, low: 162.87, close: 162.91, volume: 1, closeTime: i * 900000 + 899999,
  }));
  base[15] = { ...base[15], low: 162.0 }; // screenshot-style spike wick
  base[20] = { ...base[20], open: 162.9, close: 163.2, high: 163.25, low: 162.88 }; // real move
  const out = markSpikes(base);
  assert.equal(out[15].spike, true);
  assert.equal(out[15].low, 162.0, 'original OHLC preserved');
  assert.ok(out[15].displayLow > 162.7, 'display wick clamped near body');
  assert.notEqual(out[20].spike, true, 'real breakout not flagged');
});

test('live forming candle: crypto ~10s, forex ~60s, closed = none', async () => {
  const registry = loadInstruments({});
  const btc = findInstrument(registry, 'BTC/USD');
  const jpy = findInstrument(registry, 'USD/JPY');
  // Wed 2026-12-30 12:07:30 UTC — forex open, mid-M15 candle
  const now = Date.UTC(2026, 11, 30, 12, 7, 30);
  const mk = (step, price) => {
    const out = [];
    for (let t = now - 100 * step; t <= now; t += step) {
      const start = Math.floor(t / step) * step;
      if (out.length && out[out.length - 1].openTime === start) continue;
      out.push({ openTime: start, open: price, high: price + 0.02, low: price - 0.02,
        close: price + 0.01, volume: 1, closeTime: start + step - 1 });
    }
    return out;
  };
  let tdCalls = 0;
  const market = createMarketData({ env: {}, twelvedataApiKey: 'k', nowFn: () => now,
    fetchImpl: async () => {
      tdCalls += 1;
      const values = mk(5 * 60000, 162.9).reverse().map(c => ({
        datetime: new Date(c.openTime).toISOString().slice(0, 19).replace('T', ' '),
        open: String(c.open), high: String(c.high), low: String(c.low),
        close: String(c.close), volume: '1' }));
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ values }) };
    },
    legacyFetchCandles: async (symbol, interval) => mk({ '15m': 900000 }[interval] || 900000, 50000) });

  const crypto = await market.getChartCandles(btc, { now, timeframe: 'M15' });
  assert.equal(crypto.live, true);
  assert.equal(crypto.refreshMs, 10000);
  assert.ok(crypto.formingCandle && crypto.formingCandle.forming);
  assert.equal(crypto.candles[crypto.candles.length - 1].forming, true);
  assert.ok(crypto.candleCloseAt > now);

  const fx = await market.getChartCandles(jpy, { now, timeframe: 'M15' });
  assert.equal(fx.live, true);
  assert.equal(fx.refreshMs, 60000);
  assert.ok(fx.formingCandle, 'forex forming M15 derived from 5min');
  assert.equal(fx.formingCandle.openTime, Date.UTC(2026, 11, 30, 12, 0));
  const callsAfterFirst = tdCalls;
  await market.getChartCandles(jpy, { now: now + 30000, timeframe: 'M15' });
  assert.equal(tdCalls, callsAfterFirst, '60s shared cache: no extra credit inside the minute');

  // Jan 1 holiday: no live candle, no refresh, last real candle only
  const holiday = Date.UTC(2027, 0, 1, 6, 31);
  const closed = await market.getChartCandles(jpy, { now: holiday, timeframe: 'M15' });
  assert.equal(closed.live, false);
  assert.equal(closed.refreshMs, null);
  assert.equal(closed.formingCandle, null);
  assert.ok(!closed.candles.some(c => c.forming));
});

test('chart quality UI: dashed grid, EMA toggle, live dot/countdown, de-overlapped tags', () => {
  const js = read('redesign.js');
  const css = read('redesign.css');
  assert.match(js, /setLineDash\(\[4, 4\]\)/); // MT5 dashed grid
  assert.match(js, /chartEma/);
  assert.match(js, /EMA 20/);
  assert.match(js, /liveDot|LIVE/);
  assert.match(js, /chartCountdown/);
  assert.match(js, /document\.hidden/); // no background quota burn
  assert.match(js, /loadChart\(true\)/); // silent live refresh
  assert.match(js, /levelTags/); // TP1/TP2 tag de-overlap
  assert.match(js, /lastRight \+ 8/); // time labels never overlap
  assert.match(js, /data spike — wick clamped/);
  assert.match(js, /displayHigh/);
  assert.match(css, /livePulse/);
  assert.match(read('sw.js'), /signals-app-v36/);
});
