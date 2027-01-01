'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createMarketData } = require('../src/marketdata');
const { closedSinceAt, marketState } = require('../src/market-hours');
const { loadInstruments, findInstrument } = require('../src/instruments');
const read = f => fs.readFileSync(path.join(__dirname, '../../frontend', f), 'utf8');

test('closedSinceAt: holiday, holiday+weekend, weekend, open', () => {
  // Fri 2027-01-01 08:31 CAT = 06:31 UTC, New Year's Day
  assert.equal(new Date(closedSinceAt(Date.UTC(2027, 0, 1, 6, 31))).toISOString(),
    '2027-01-01T00:00:00.000Z');
  // Sat Jan 2: closure still started Jan 1 00:00 UTC (holiday into weekend)
  assert.equal(new Date(closedSinceAt(Date.UTC(2027, 0, 2, 12))).toISOString(),
    '2027-01-01T00:00:00.000Z');
  // Ordinary Saturday 2027-01-09: weekend started Fri 22:00 UTC
  assert.equal(new Date(closedSinceAt(Date.UTC(2027, 0, 9, 12))).toISOString(),
    '2027-01-08T22:00:00.000Z');
  // Wednesday open
  assert.equal(closedSinceAt(Date.UTC(2026, 11, 30, 12)), null);
  const st = marketState({ tradingHours: 'forex_24_5' }, Date.UTC(2027, 0, 1, 6, 31));
  assert.equal(st.closedSince, '2027-01-01T00:00:00.000Z');
});

test('closed forex chart trims holiday ticks; crypto never trimmed', async () => {
  const registry = loadInstruments({});
  const jpy = findInstrument(registry, 'USD/JPY');
  const btc = findInstrument(registry, 'BTC/USD');
  const now = Date.UTC(2027, 0, 1, 6, 31); // Jan 1 holiday, 08:31 CAT
  const step = 15 * 60000;
  // M15 base 5min feed incl. fake holiday candles closing after 00:00 UTC
  // (screenshot showed one closing 08:29 CAT = 06:29 UTC).
  const mk5 = () => {
    const out = [];
    for (let t = Date.UTC(2026, 11, 31, 12); t < now; t += 5 * 60000) {
      const open = 162.9 + (t % 3600000) / 3600000 * 0.01;
      out.push({ openTime: t, open, high: open + 0.02, low: open - 0.02,
        close: open + 0.005, volume: 1, closeTime: t + 5 * 60000 - 1 });
    }
    return out;
  };
  const market = createMarketData({ env: {}, twelvedataApiKey: 'k', nowFn: () => now,
    fetchImpl: async () => {
      const values = mk5().reverse().map(c => ({
        datetime: new Date(c.openTime).toISOString().slice(0, 19).replace('T', ' '),
        open: String(c.open), high: String(c.high), low: String(c.low),
        close: String(c.close), volume: '1' }));
      return { ok: true, status: 200, headers: { get: () => null },
        json: async () => ({ values }) };
    },
    legacyFetchCandles: async (symbol, interval) => {
      const ms = { '15m': step }[interval] || step;
      const out = [];
      for (let t = now - 100 * ms; t + ms <= now; t += ms) {
        out.push({ openTime: t, open: 50000, high: 50100, low: 49900,
          close: 50050, volume: 1, closeTime: t + ms - 1 });
      }
      return out;
    } });
  const fx = await market.getChartCandles(jpy, { now, timeframe: 'M15' });
  assert.equal(fx.marketOpen, false);
  assert.ok(fx.trimmedClosedCandles > 0, 'holiday ticks trimmed');
  const last = fx.candles[fx.candles.length - 1];
  assert.ok(last.closeTime < Date.UTC(2027, 0, 1),
    'last candle is before the Jan 1 close, got ' + new Date(last.closeTime).toISOString());
  assert.equal(fx.lastPrice, last.close);
  assert.equal(fx.marketState.closedSince, '2027-01-01T00:00:00.000Z');

  const crypto = await market.getChartCandles(btc, { now, timeframe: 'M15' });
  assert.equal(crypto.marketOpen, true);
  assert.equal(crypto.trimmedClosedCandles, 0);
  assert.ok(crypto.candles[crypto.candles.length - 1].closeTime > Date.UTC(2027, 0, 1),
    'crypto trades through the holiday');
});

test('interactive chart UI: pinch, pan, crosshair, zoom buttons, fullscreen', () => {
  const js = read('redesign.js');
  const css = read('redesign.css');
  for (const id of ['chartZoomIn', 'chartZoomOut', 'chartReset', 'chartExpand', 'chartReadout']) {
    assert.match(js, new RegExp('id="' + id + '"'), id);
  }
  assert.match(js, /pointerdown/);
  assert.match(js, /pointermove/);
  assert.match(js, /pointers\.size === 2/, 'pinch with two pointers');
  assert.match(js, /mode = 'pinch'/);
  assert.match(js, /mode = 'cross'/, 'long-press crosshair');
  assert.match(js, /350\)/, 'long-press delay');
  assert.match(js, /chartView\.offset = startOffset/, 'drag pan');
  assert.match(js, /lastTapAt/, 'double-tap reset');
  assert.match(js, /dblclick/);
  assert.match(js, /'wheel'/, 'mouse wheel zoom');
  assert.match(js, /requestFullscreen/, 'fullscreen expand');
  assert.match(js, /chartFullscreen/);
  assert.match(js, /OHLC|O \$\{f\(c\.open\)\} H/, 'OHLC readout');
  assert.match(js, /requestAnimationFrame/, 'smooth redraw');
  assert.match(js, /\['Entry'/); assert.match(js, /\['SL'/);
  assert.match(js, /\['TP1'/); assert.match(js, /\['TP2'/);
  assert.match(js, /last real candle/, 'closed label names pre-close candle');
  // touch-action none scoped to canvas only: page scroll not trapped
  assert.match(css, /#chartCanvas\{[^}]*touch-action:none/);
  assert.ok(!/body\{[^}]*touch-action:none/.test(css));
  assert.match(css, /\.chartCard\.chartFullscreen\{position:fixed;inset:0/);
  assert.match(css, /\.chartToolBtn\{width:44px;height:44px/);
  assert.match(read('sw.js'), /signals-app-v46/);
});
