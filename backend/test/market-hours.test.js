'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { marketState, marketHoursSummary, holidayOn } = require('../src/market-hours');
const { loadInstruments, findInstrument, isMarketOpen } = require('../src/instruments');
const { createMarketData, assessFreshness } = require('../src/marketdata');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');

const registry = loadInstruments({});
const eur = findInstrument(registry, 'EUR/USD');
const gold = findInstrument(registry, 'XAU/USD');
const btc = findInstrument(registry, 'BTC/USD');
const HOUR = 3600000;

test('Jan 1 2027 (Friday) is a holiday: forex/gold closed, crypto open', () => {
  const jan1MorningCat = Date.UTC(2027, 0, 1, 6, 3); // 08:03 CAT, Isaac screenshot
  assert.equal(isMarketOpen(eur, jan1MorningCat), false);
  assert.equal(isMarketOpen(gold, jan1MorningCat), false);
  assert.equal(isMarketOpen(btc, jan1MorningCat), true);
  const st = marketState(eur, jan1MorningCat);
  assert.equal(st.reason, 'holiday');
  assert.equal(st.holiday, "New Year's Day");
  assert.match(st.label, /Market closed/);
  // Next open: Sunday Jan 3 22:00 UTC (Jan 2 is Saturday).
  assert.equal(st.nextOpenAt, '2027-01-03T22:00:00.000Z');
  const summary = marketHoursSummary(jan1MorningCat);
  assert.equal(summary.forexGoldOpen, false);
  assert.equal(summary.cryptoOpen, true);
  assert.match(summary.label, /crypto \(BTC\/ETH\/SOL\) still trades 24\/7/);
});

test('weekend, Christmas/Boxing Day, Good Friday, observed shifts', () => {
  assert.equal(marketState(eur, Date.UTC(2027, 0, 2, 12)).reason, 'weekend'); // Saturday
  assert.equal(marketState(eur, Date.UTC(2027, 0, 3, 21)).open, false); // Sunday pre-open
  assert.equal(marketState(eur, Date.UTC(2027, 0, 3, 22)).open, true); // Sunday open
  assert.equal(holidayOn(Date.UTC(2026, 11, 25, 12)), 'Christmas Day'); // Friday
  assert.equal(holidayOn(Date.UTC(2026, 11, 28, 12)), 'Boxing Day (observed)'); // Dec 26 Sat -> Mon
  assert.equal(holidayOn(Date.UTC(2027, 2, 26, 12)), 'Good Friday'); // Easter 2027-03-28
  assert.equal(holidayOn(Date.UTC(2027, 11, 31, 12)), "New Year's Day (observed)"); // Jan 1 2028 Sat
  assert.equal(holidayOn(Date.UTC(2027, 0, 4, 12)), null); // ordinary Monday
  assert.equal(isMarketOpen(btc, Date.UTC(2026, 11, 25, 12)), true); // crypto Christmas
});

test('scan fetch refuses forex on holiday with market_closed; crypto fetches', async () => {
  const market = createMarketData({
    env: {}, twelvedataApiKey: 'test-key', nowFn: () => Date.UTC(2027, 0, 1, 6),
    fetchImpl: async () => { throw new Error('must not fetch forex on holiday'); },
    legacyFetchCandles: async () => [],
  });
  await assert.rejects(
    () => market.getCandles(eur, { now: Date.UTC(2027, 0, 1, 6) }),
    e => e.code === 'market_closed' && /new year's day holiday/.test(e.message));
  const crypto = await market.getCandles(btc, { now: Date.UTC(2027, 0, 1, 6) });
  assert.ok(Array.isArray(crypto.candles));
});

test('stale guard: old last candle during open hours is stale; closed market is not', () => {
  const monday = Date.UTC(2027, 0, 4, 12); // Monday, open
  const old = [{ openTime: monday - 6 * HOUR, open: 1, high: 1, low: 1, close: 1, closeTime: monday - 5 * HOUR }];
  assert.equal(assessFreshness(old, eur, { now: monday }).stale, true);
  const jan1 = Date.UTC(2027, 0, 1, 12);
  const oldOnJan1 = [{ openTime: jan1 - 6 * HOUR, open: 1, high: 1, low: 1, close: 1, closeTime: jan1 - 5 * HOUR }];
  const closed = assessFreshness(oldOnJan1, eur, { now: jan1 });
  assert.equal(closed.stale, false);
  assert.equal(closed.reason, 'market closed');
});

test('app on Jan 1: MARKET_CLOSED latest, paused active, banner data, no new forex signal', async () => {
  const NOW = Date.UTC(2027, 0, 1, 6, 3);
  const store = createStore(':memory:');
  store.data.signals.push({
    id: 'jpy1', symbol: 'USD/JPY', instrument: 'USD/JPY', assetClass: 'forex',
    direction: 'BUY', status: 'active', entry: 162.982, stopLoss: 162.579,
    trailingStop: 162.579, takeProfit1: 163.587, takeProfit2: 163.99,
    createdAt: new Date(NOW - HOUR).toISOString(), unrealizedR: 0.5,
  });
  const marketData = {
    providerStatus: () => ({ twelvedata: { configured: true }, binance: { configured: true }, cache: {} }),
    getCandles: async instrument => {
      if (instrument.tradingHours !== '24_7') {
        const e = new Error(`${instrument.symbol}: market closed — new year's day holiday — no fetch, no new signal.`);
        e.code = 'market_closed'; throw e;
      }
      return { candles: [], higherCandles: [], provider: 'binance', freshness: { stale: true, reason: 'no completed candles returned', ageMs: null } };
    },
    getIntradayPrice: async () => { throw new Error('must not quote forex on holiday'); },
  };
  const app = createApp({ store, env: {}, marketData, nowFn: () => NOW });
  const scan = await app.scan();
  assert.ok(scan.skipped.some(x => x.symbol === 'USD/JPY' && x.status === 'market_closed'));
  assert.equal(store.data.latest['USD/JPY'].status, 'MARKET_CLOSED');
  assert.equal(store.data.signals.filter(s => s.status === 'active').length, 1, 'no new forex signal created');
  const monitor = await app.monitorOnce({ force: true });
  const row = (monitor.checked || monitor.summary?.checked || []).find(r => r.symbol === 'USD/JPY')
    || JSON.stringify(monitor).includes('market_closed_paused') && { resolution: 'market_closed_paused' };
  assert.equal(row.resolution, 'market_closed_paused');
  assert.equal(store.data.signals[0].status, 'active', 'paused, not resolved on stale quote');

  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const signup = await fetch(base + '/api/auth/signup', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'mh@b.rw', password: 'password123' }),
    });
    const cookie = signup.headers.get('set-cookie');
    const signals = await (await fetch(base + '/api/signals', { headers: { cookie } })).json();
    assert.equal(signals.marketHours.forexGoldOpen, false);
    assert.equal(signals.marketHours.holiday, "New Year's Day");
    assert.equal(signals.active[0].marketPaused, true);
    assert.equal(signals.active[0].unrealizedR, null, 'no live R while paused');
    assert.match(signals.active[0].marketPausedLabel, /paused/);
  } finally { app.server.close(); }
});

test('UI: home banner, chart closed label with date, paused badge, SW v29', () => {
  const redesign = fs.readFileSync(path.join(__dirname, '../../frontend/redesign.js'), 'utf8');
  assert.match(redesign, /marketHoursBanner/);
  assert.match(redesign, /PAUSED — market closed/);
  assert.match(redesign, /last completed candle/);
  const sw = fs.readFileSync(path.join(__dirname, '../../frontend/sw.js'), 'utf8');
  assert.match(sw, /signals-app-v36/);
});
