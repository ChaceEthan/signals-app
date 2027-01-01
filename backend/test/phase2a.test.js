'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  loadInstruments, findInstrument, toPips, estimatedRoundTripCost,
  isMarketOpen, activeSessions,
} = require('../src/instruments');
const {
  normalizeCandles, deriveH4, assessFreshness, RequestBudget, CandleCache,
  createMarketData,
} = require('../src/marketdata');
const { parseTimeSeries, createTwelveDataProvider } = require('../src/twelvedata');
const { analyze } = require('../src/engine');
const { formatSignal } = require('../src/telegram');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');

const HOUR = 3600000;
// Monday 2026-12-28 15:00 UTC — forex market open.
const MON = Date.UTC(2026, 11, 21, 15, 0, 0);

// Deterministic hourly candles ending with the last completed hour before `now`.
function hourlyCandles({ n = 300, start = 1.08, drift = 0.0004, now = MON } = {}) {
  const out = [];
  let price = start;
  const lastOpen = Math.floor(now / HOUR) * HOUR - HOUR;
  for (let i = 0; i < n; i++) {
    const open = price;
    const close = price + drift + Math.sin(i / 5) * Math.abs(drift) * 0.4;
    const openTime = lastOpen - (n - 1 - i) * HOUR;
    out.push({
      openTime, closeTime: openTime + HOUR - 1, open,
      high: Math.max(open, close) + Math.abs(drift) * 0.3,
      low: Math.min(open, close) - Math.abs(drift) * 0.3,
      close, volume: 10,
    });
    price = close;
  }
  return out;
}

function twelveDataPayload(candles) {
  return {
    meta: { symbol: 'EUR/USD', interval: '1h', currency_base: 'EUR', currency_quote: 'USD', type: 'Physical Currency' },
    values: [...candles].reverse().map(c => ({
      datetime: new Date(c.openTime).toISOString().slice(0, 19).replace('T', ' '),
      open: String(c.open), high: String(c.high), low: String(c.low), close: String(c.close),
    })),
    status: 'ok',
  };
}

test('registry: 25 instruments, wave-1 enabled, crosses+XAG defined but disabled', () => {
  const all = loadInstruments({});
  assert.equal(all.length, 25);
  const byClass = c => all.filter(i => i.assetClass === c);
  assert.equal(byClass('forex').length, 20); // 7 majors + 13 crosses
  assert.equal(byClass('metal').length, 2);
  assert.equal(byClass('crypto').length, 3);
  const enabled = all.filter(i => i.enabled).map(i => i.symbol);
  assert.deepEqual(enabled, [
    'EUR/USD', 'GBP/USD', 'USD/JPY', 'USD/CHF', 'USD/CAD', 'AUD/USD', 'NZD/USD',
    'XAU/USD', 'BTC/USD', 'ETH/USD', 'SOL/USD',
  ]);
  for (const sym of ['EUR/GBP', 'GBP/JPY', 'AUD/NZD', 'EUR/CAD', 'XAG/USD']) {
    assert.equal(findInstrument(all, sym).enabled, false, `${sym} disabled until key test`);
  }
  // Every instrument carries the full metadata set.
  for (const i of all) {
    assert.ok(i.providers.binance || i.providers.twelvedata, i.symbol);
    assert.ok(i.tickSize > 0 && i.contractSize > 0 && i.precision >= 0, i.symbol);
    assert.ok(i.tradingHours && i.sessions.length, i.symbol);
    assert.equal(i.validated, i.assetClass === 'crypto', `${i.symbol} validated flag`);
  }
  assert.equal(findInstrument(all, 'BTCUSDT').symbol, 'BTC/USD'); // alias
});

test('registry env overrides: enable/disable/add without code change', () => {
  const only = loadInstruments({ INSTRUMENTS_ENABLED: 'EUR/USD,BTCUSDT' });
  assert.deepEqual(only.filter(i => i.enabled).map(i => i.symbol), ['EUR/USD', 'BTC/USD']);

  const disabled = loadInstruments({ INSTRUMENTS_DISABLED: 'USD/CHF,XAU/USD' });
  assert.equal(findInstrument(disabled, 'USD/CHF').enabled, false);
  assert.equal(findInstrument(disabled, 'EUR/USD').enabled, true);

  const added = loadInstruments({
    INSTRUMENTS_JSON: JSON.stringify([{
      symbol: 'USD/SEK', assetClass: 'forex', base: 'USD', quote: 'SEK',
      providers: { twelvedata: 'USD/SEK' }, pipSize: 0.0001, tickSize: 0.00001,
      contractSize: 100000, precision: 5, tradingHours: 'forex_24_5', enabled: true,
    }, { symbol: 'EUR/GBP', enabled: true }]), // override existing: enable a cross
  });
  assert.equal(added.length, 26);
  assert.equal(findInstrument(added, 'USD/SEK').enabled, true);
  assert.equal(findInstrument(added, 'EUR/GBP').enabled, true);
  assert.equal(findInstrument(added, 'EUR/GBP').pipSize, 0.0001); // merged, not replaced

  const legacy = loadInstruments({ SYMBOLS: 'BTCUSDT' });
  assert.deepEqual(legacy.filter(i => i.enabled && i.assetClass === 'crypto').map(i => i.symbol), ['BTC/USD']);

  assert.throws(() => loadInstruments({ INSTRUMENTS_JSON: 'not json' }), /INSTRUMENTS_JSON/);
});

test('pip math incl JPY/XAU/XAG, crypto has no pip; cost model', () => {
  const all = loadInstruments({});
  assert.equal(toPips(findInstrument(all, 'EUR/USD'), 0.0025), 25);
  assert.equal(toPips(findInstrument(all, 'USD/JPY'), 0.25), 25);
  assert.equal(toPips(findInstrument(all, 'GBP/JPY'), 0.25), 25);
  assert.equal(toPips(findInstrument(all, 'XAU/USD'), 2.5), 25); // 1 pip = 0.10 USD
  assert.equal(toPips(findInstrument(all, 'XAG/USD'), 0.25), 25); // 1 pip = 0.01 USD
  assert.equal(toPips(findInstrument(all, 'BTC/USD'), 500), null);

  const eurCost = estimatedRoundTripCost(findInstrument(all, 'EUR/USD'), 1.10);
  assert.equal(eurCost.pips, 1.5); // 1.0 spread + 0.5 slippage assumption
  assert.ok(Math.abs(eurCost.pct - 0.0136) < 0.0002, eurCost.pct);
  const btcCost = estimatedRoundTripCost(findInstrument(all, 'BTC/USD'), 100000);
  assert.equal(btcCost.pips, null);
  assert.equal(btcCost.pct, 0.15); // same assumption as the v2 backtest
});

test('weekend open/closed logic and sessions (UTC approximation)', () => {
  const all = loadInstruments({});
  const eur = findInstrument(all, 'EUR/USD');
  const btc = findInstrument(all, 'BTC/USD');
  assert.equal(isMarketOpen(eur, Date.UTC(2026, 11, 26, 12)), false); // Saturday
  assert.equal(isMarketOpen(eur, Date.UTC(2026, 11, 27, 21, 59)), false); // Sunday pre-open
  assert.equal(isMarketOpen(eur, Date.UTC(2026, 11, 27, 22, 0)), true); // Sunday open
  assert.equal(isMarketOpen(eur, Date.UTC(2027, 0, 1, 12)), false); // Fri Jan 1: New Year holiday
  assert.equal(isMarketOpen(eur, Date.UTC(2027, 0, 8, 21, 59)), true); // ordinary Friday
  assert.equal(isMarketOpen(eur, Date.UTC(2027, 0, 8, 22, 0)), false); // Friday close
  assert.equal(isMarketOpen(btc, Date.UTC(2026, 11, 26, 12)), true); // crypto 24/7
  assert.deepEqual(activeSessions(eur, MON), ['London', 'New York']); // 15:00 UTC overlap
  assert.deepEqual(activeSessions(eur, Date.UTC(2026, 11, 26, 12)), []); // weekend
});

test('Twelve Data response normalization fixture (newest-first, string numbers)', () => {
  const candles = hourlyCandles({ n: 5 });
  const parsed = parseTimeSeries(twelveDataPayload(candles));
  assert.equal(parsed.length, 5);
  assert.ok(parsed[0].openTime < parsed[4].openTime, 'oldest first');
  assert.equal(parsed[4].close, candles[4].close);
  assert.equal(parsed[4].closeTime, parsed[4].openTime + HOUR - 1);
  assert.throws(
    () => parseTimeSeries({ code: 429, message: 'API credits exceeded', status: 'error' }),
    e => e.code === 'rate_limited');
  assert.throws(() => parseTimeSeries({ status: 'ok' }), /no values/);
});

test('candle validation: dedupe, invalid OHLC dropped, forming candle dropped', () => {
  const good = hourlyCandles({ n: 3 });
  const messy = [
    ...good, good[2], // duplicate openTime
    { ...good[2], openTime: good[2].openTime + HOUR, closeTime: MON + HOUR }, // forming
    { openTime: good[0].openTime - HOUR, open: 1, high: 0.5, low: 0.4, close: 1, closeTime: good[0].openTime - 1 }, // high < open
    { openTime: good[0].openTime - 2 * HOUR, open: NaN, high: 1, low: 1, close: 1, closeTime: good[0].openTime - HOUR - 1 },
  ];
  const normalized = normalizeCandles(messy, { now: MON });
  assert.equal(normalized.length, 3);
  assert.deepEqual(normalized.map(c => c.openTime), good.map(c => c.openTime));
});

test('H4 derivation from H1: complete UTC buckets only', () => {
  const start = Date.UTC(2026, 11, 28, 0);
  const hourly = Array.from({ length: 10 }, (_, i) => ({
    openTime: start + i * HOUR, closeTime: start + (i + 1) * HOUR - 1,
    open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i, volume: 2,
  }));
  const h4 = deriveH4(hourly, { now: start + 10 * HOUR });
  assert.equal(h4.length, 2); // third bucket (08:00) incomplete: only 2 hours, still forming
  assert.equal(h4[0].open, 100);
  assert.equal(h4[0].close, 103.5);
  assert.equal(h4[0].high, 104);
  assert.equal(h4[0].low, 99);
  assert.equal(h4[0].volume, 8);
  // A bucket with a missing hour is dropped, not fabricated.
  const gappy = hourly.filter((_, i) => i !== 5);
  assert.equal(deriveH4(gappy, { now: start + 12 * HOUR }).length, 1); // only the 00:00 bucket survives
});

test('stale detection: old candles while open; weekend/just-opened not stale', () => {
  const all = loadInstruments({});
  const eur = findInstrument(all, 'EUR/USD');
  const fresh = hourlyCandles({ n: 10 });
  assert.equal(assessFreshness(fresh, eur, { now: MON }).stale, false);
  const old = hourlyCandles({ n: 10, now: MON - 10 * HOUR });
  const stale = assessFreshness(old, eur, { now: MON });
  assert.equal(stale.stale, true);
  assert.match(stale.reason, /minutes ago/);
  assert.equal(assessFreshness([], eur, { now: MON }).stale, true);
  // Saturday: market closed, Friday candles are not "stale".
  const sat = Date.UTC(2026, 11, 26, 12);
  assert.equal(assessFreshness(hourlyCandles({ n: 10, now: Date.UTC(2026, 11, 25, 22) }), eur, { now: sat }).stale, false);
});

test('request budget: daily cap, per-minute pacing, 429 cooldown', async () => {
  let now = MON;
  const sleeps = [];
  const budget = new RequestBudget({
    dailyCap: 3, perMinute: 2, nowFn: () => now,
    sleepFn: async ms => { sleeps.push(ms); now += ms; },
  });
  await budget.acquire();
  await budget.acquire();
  await budget.acquire(); // third inside a minute -> paced
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] >= 59000);
  await assert.rejects(() => budget.acquire(), e => e.code === 'budget_exceeded');
  assert.equal(budget.status(now).usedToday, 3);
  now += 24 * HOUR; // next UTC day resets
  await budget.acquire();
  budget.noteRateLimited(60000);
  await assert.rejects(() => budget.acquire(), e => e.code === 'rate_limited');
});

test('Twelve Data provider: no key = clear error; cache avoids refetch same hour', async () => {
  const all = loadInstruments({});
  const eur = findInstrument(all, 'EUR/USD');
  const noKey = createTwelveDataProvider({ apiKey: '' });
  assert.equal(noKey.configured, false);
  await assert.rejects(() => noKey.fetchHourlyCandles(eur, { now: MON }),
    e => e.code === 'provider_not_configured' && /TWELVEDATA_API_KEY/.test(e.message));

  let fetches = 0;
  const provider = createTwelveDataProvider({
    apiKey: 'test-key-not-real',
    cache: new CandleCache(),
    fetchImpl: async () => {
      fetches += 1;
      return { ok: true, status: 200, json: async () => twelveDataPayload(hourlyCandles({ n: 300 })) };
    },
  });
  const first = await provider.fetchHourlyCandles(eur, { now: MON });
  const second = await provider.fetchHourlyCandles(eur, { now: MON + 15 * 60000 }); // same UTC hour
  assert.equal(fetches, 1, '15-minute scan interval must not refetch the same hour');
  assert.equal(first.length, 300);
  assert.deepEqual(second, first);
  await provider.fetchHourlyCandles(eur, { now: MON + HOUR }); // next hour refetches
  assert.equal(fetches, 2);
});

test('engine on synthetic forex candles: BUY with pips, cost, unvalidated label', () => {
  const all = loadInstruments({});
  const eur = findInstrument(all, 'EUR/USD');
  const candles = hourlyCandles({});
  const s = analyze({
    symbol: 'EUR/USD', instrument: eur, candles,
    higherCandles: deriveH4(candles, { now: MON }), now: MON,
  });
  assert.equal(s.direction, 'BUY', JSON.stringify(s.reasons));
  assert.equal(s.validated, false);
  assert.match(s.validationLabel, /paper\/unvalidated/);
  assert.ok(s.stopLossPips > 0 && s.takeProfit1Pips > s.stopLossPips);
  assert.ok(s.stopLossPct > 0);
  assert.equal(s.estimatedRoundTripCost.pips, 1.5);
  assert.ok(s.reasons.some(r => /pips away/.test(r)));
  assert.ok(s.reasons.some(r => /unvalidated/.test(r)));

  const btc = analyze({
    symbol: 'BTCUSDT', instrument: findInstrument(all, 'BTC/USD'),
    candles: hourlyCandles({ start: 100, drift: 0.35 }),
    higherCandles: hourlyCandles({ start: 100, drift: 1.2 }), now: MON,
  });
  assert.equal(btc.validated, true);
  assert.equal(btc.stopLossPips, null);
  assert.ok(btc.stopLossPct > 0);
  assert.equal(btc.estimatedRoundTripCost.pct, 0.15);

  const text = formatSignal(s);
  assert.match(text, /Market analysis/);
  assert.match(text, /pips/);
});

// Fake fetch routing Binance + Twelve Data for scan-level tests.
function fakeFetch({ failSymbols = [], staleSymbols = [] } = {}) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.includes('api.twelvedata.com')) {
        const symbol = new URL(url).searchParams.get('symbol');
        if (failSymbols.includes(symbol)) {
          return {
            ok: false, status: 500, statusText: 'Server Error',
            headers: { get: () => null },
            json: async () => ({ code: 500, message: 'boom', status: 'error' }),
          };
        }
        const now = staleSymbols.includes(symbol) ? MON - 10 * HOUR : MON;
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => twelveDataPayload(hourlyCandles({ now })) };
      }
      // Binance klines / ticker
      if (url.includes('/ticker/price')) return { ok: true, json: async () => ({ price: '205' }) };
      const interval = new URL(url).searchParams.get('interval');
      const candles = hourlyCandles({ start: 100, drift: interval === '4h' ? 1.2 : 0.35 });
      return {
        ok: true,
        json: async () => candles.map(c => [c.openTime, c.open, c.high, c.low, c.close, c.volume, c.closeTime]),
      };
    },
  };
}

function scanApp({ env = {}, fetchImpl, nowFn = () => MON, telegramSent = [] }) {
  const registry = loadInstruments(env);
  const marketData = createMarketData({ env, fetchImpl, nowFn });
  return createApp({
    store: createStore(':memory:'), instruments: registry, marketData, env, nowFn,
    sendTelegramImpl: async text => { telegramSent.push(text); return { sent: true }; },
  });
}

test('scan without Twelve Data key: crypto works, forex/metals skipped with clear status', async () => {
  const { fetchImpl, calls } = fakeFetch();
  const app = scanApp({ env: {}, fetchImpl });
  const scan = await app.scan();
  assert.equal(scan.results.length, 3);
  assert.ok(scan.results.every(r => r.assetClass === 'crypto'));
  assert.equal(scan.skipped.length, 8); // 7 majors + XAU
  assert.ok(scan.skipped.every(s => s.status === 'provider_not_configured'));
  assert.equal(calls.filter(u => u.includes('twelvedata')).length, 0, 'no key, no request');
});

test('scan resilience: one instrument failure + one stale do not abort the scan', async () => {
  const telegramSent = [];
  const { fetchImpl } = fakeFetch({ failSymbols: ['GBP/USD'], staleSymbols: ['USD/JPY'] });
  const app = scanApp({
    env: { TWELVEDATA_API_KEY: 'test-key-not-real', INSTRUMENTS_ENABLED: 'EUR/USD,GBP/USD,USD/JPY,BTC/USD' },
    fetchImpl, telegramSent,
  });
  const scan = await app.scan();
  const bySymbol = Object.fromEntries(scan.results.map(r => [r.symbol, r]));
  assert.equal(bySymbol['EUR/USD'].direction, 'BUY');
  assert.equal(bySymbol['EUR/USD'].validated, false);
  assert.equal(bySymbol['GBP/USD'].direction, 'NO_TRADE');
  assert.equal(bySymbol['GBP/USD'].error, 'provider_error');
  assert.equal(bySymbol['USD/JPY'].direction, 'NO_TRADE');
  assert.equal(bySymbol['USD/JPY'].stale, true);
  assert.equal(bySymbol['USD/JPY'].signalCreated, false);
  assert.equal(bySymbol['BTCUSDT'].direction, 'BUY');
  // Paper focus: EUR/USD major is research-only — recorded in-app but
  // NOT sent to Telegram (suppressed in outbox); BTC crypto still sends.
  assert.ok(!telegramSent.some(t => /EUR\/USD/.test(t)), 'majors must not reach Telegram');
  assert.ok(telegramSent.some(t => /BTCUSDT/.test(t) && /Market analysis/.test(t)));
  const suppressed = app.store.data.telegramOutbox.filter(o => o.status === 'suppressed');
  assert.equal(suppressed.length, 1);
  assert.match(suppressed[0].lastError, /telegram_allowlist/);
  // Only real signals were stored (EUR/USD paper + BTC), failures were not.
  assert.deepEqual(app.store.data.signals.map(s => s.symbol).sort(), ['BTCUSDT', 'EUR/USD']);
});

test('weekend scan: forex fetches skipped when market closed, crypto still scans', async () => {
  const saturday = Date.UTC(2026, 11, 26, 12);
  const { fetchImpl, calls } = fakeFetch();
  const app = scanApp({
    env: { TWELVEDATA_API_KEY: 'test-key-not-real' }, fetchImpl, nowFn: () => saturday,
  });
  const scan = await app.scan();
  assert.equal(scan.skipped.length, 8);
  assert.ok(scan.skipped.every(s => s.status === 'market_closed'));
  assert.equal(calls.filter(u => u.includes('twelvedata')).length, 0);
  assert.equal(scan.results.length, 3); // crypto 24/7
});

test('status + instruments endpoints: providers reported, secret never shown', async () => {
  const { fetchImpl } = fakeFetch();
  const app = scanApp({ env: { TWELVEDATA_API_KEY: 'super-secret-test-value', ADMIN_EMAILS: 'a@b.rw' }, fetchImpl });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const signup = await fetch(base + '/api/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@b.rw', password: 'password123' }) });
    const cookie = signup.headers.get('set-cookie');
    const status = await (await fetch(base + '/api/status', { headers: { cookie } })).json();
    assert.equal(status.twelvedataConfigured, true);
    assert.equal(status.instrumentsDefined, 25);
    assert.equal(status.instrumentsEnabled, 11);
    assert.equal(status.providers.twelvedata.budget.dailyCap, 700);
    const instruments = await (await fetch(base + '/api/instruments', { headers: { cookie } })).json();
    assert.equal(instruments.instruments.length, 25);
    const xau = instruments.instruments.find(i => i.symbol === 'XAU/USD');
    assert.equal(xau.pipSize, 0.1);
    assert.equal(xau.validated, false);
    assert.equal(xau.providerConfigured, true);
    const raw = JSON.stringify(status) + JSON.stringify(instruments);
    assert.ok(!raw.includes('super-secret-test-value'), 'API key must never appear in API output');
  } finally {
    app.server.close();
  }
});
