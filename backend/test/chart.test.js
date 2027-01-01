'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { createMarketData } = require('../src/marketdata');
const { loadInstruments, findInstrument } = require('../src/instruments');
const read = f => fs.readFileSync(path.join(__dirname, '../../frontend', f), 'utf8');

const HOUR = 3600000;
const NOW = Date.UTC(2026, 11, 30, 12, 30); // Wednesday, market open
function hourly(n, endOpen, base = 1.27) {
  return Array.from({ length: n }, (_, i) => {
    const openTime = endOpen - (n - 1 - i) * HOUR;
    const open = base + i * 0.0001;
    return { openTime, open, high: open + 0.001, low: open - 0.001, close: open + 0.0005, volume: 1, closeTime: openTime + HOUR - 1 };
  });
}

test('chart endpoint: auth-gated, real candles, active levels, honest errors', async () => {
  const store = createStore(':memory:');
  store.data.signals.push({
    id: 's1', symbol: 'GBP/USD', direction: 'SELL', status: 'active',
    entry: 1.26748, stopLoss: 1.27079, trailingStop: 1.27079,
    takeProfit1: 1.26252, takeProfit2: 1.25921,
  });
  const candles = hourly(80, NOW - HOUR - (NOW % HOUR));
  const marketData = {
    providerStatus: () => ({ twelvedata: { configured: true }, binance: { configured: true }, cache: {} }),
    getChartCandles: async (instrument, { timeframe }) => {
      if (instrument.symbol === 'EUR/USD') {
        const e = new Error('budget'); e.code = 'budget_exceeded'; throw e;
      }
      return {
        symbol: instrument.symbol, timeframe, provider: 'twelvedata',
        candles: timeframe === 'H4' ? candles.slice(-20) : candles.slice(-72),
        lastPrice: candles[candles.length - 1].close, changePct: 0.04,
        windowChangePct: 0.5, marketOpen: true,
        freshness: { stale: false, ageMinutes: 31, reason: null },
      };
    },
  };
  const app = createApp({ store, env: {}, marketData, nowFn: () => NOW });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const unauth = await fetch(base + '/api/chart?symbol=GBP%2FUSD');
    assert.equal(unauth.status, 401);
    assert.ok(!(await unauth.text()).includes('1.26748'), 'no levels leak logged out');

    const signup = await fetch(base + '/api/auth/signup', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'chart@b.rw', password: 'password123' }),
    });
    const cookie = signup.headers.get('set-cookie');
    const ok = await (await fetch(base + '/api/chart?symbol=GBP%2FUSD&timeframe=H1', { headers: { cookie } })).json();
    assert.equal(ok.available, true);
    assert.equal(ok.candles.length, 72);
    assert.ok(ok.pairs.includes('GBP/USD') && ok.pairs.includes('BTC/USD') && ok.pairs.includes('XAU/USD'));
    assert.ok(!ok.pairs.includes('EUR/GBP'), 'disabled crosses not offered');
    assert.equal(ok.activeSignal.direction, 'SELL');
    assert.equal(ok.activeSignal.entry, 1.26748);
    assert.equal(ok.activeSignal.takeProfit2, 1.25921);

    const h4 = await (await fetch(base + '/api/chart?symbol=BTC%2FUSD&timeframe=H4', { headers: { cookie } })).json();
    assert.equal(h4.timeframe, 'H4');
    assert.equal(h4.activeSignal, null);

    assert.equal((await fetch(base + '/api/chart?symbol=EUR%2FGBP', { headers: { cookie } })).status, 404);
    assert.equal((await fetch(base + '/api/chart?symbol=GBP%2FUSD&timeframe=M1', { headers: { cookie } })).status, 400);
    const down = await fetch(base + '/api/chart?symbol=EUR%2FUSD', { headers: { cookie } });
    assert.equal(down.status, 503);
    const downBody = await down.json();
    assert.equal(downBody.available, false);
    assert.equal(downBody.candles, undefined, 'unavailable never fabricates candles');
  } finally { app.server.close(); }
});

test('chart data: live forming chart-only, H4 derived, 60s live cache, weekend reuse', async () => {
  const registry = loadInstruments({});
  const gbp = findInstrument(registry, 'GBP/USD');
  let tdCalls = 0;
  const endOpen = Date.UTC(2026, 11, 30, 11);
  const values = [...hourly(100, endOpen),
    // still-forming 12:00 candle: chart-only live candle, never a signal input
    { openTime: Date.UTC(2026, 11, 30, 12), open: 9, high: 9, low: 9, close: 9, volume: 1 }]
    .reverse()
    .map(c => ({
      datetime: new Date(c.openTime).toISOString().slice(0, 19).replace('T', ' '),
      open: String(c.open), high: String(c.high), low: String(c.low), close: String(c.close), volume: '1',
    }));
  const market = createMarketData({
    env: {}, twelvedataApiKey: 'test-key', nowFn: () => NOW,
    fetchImpl: async () => { tdCalls += 1; return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ values }) }; },
  });
  const h1 = await market.getChartCandles(gbp, { now: NOW, timeframe: 'H1' });
  assert.ok(h1.candles.length > 72 && h1.candles.length <= 240, 'history kept for pan/zoom');
  assert.equal(h1.live, true);
  assert.ok(h1.candles.slice(0,-1).every(c => c.closeTime <= NOW), 'all but last completed');
  assert.equal(h1.candles[h1.candles.length-1].forming, true);
  assert.equal(h1.lastPrice, h1.candles[h1.candles.length - 1].close);
  assert.equal(tdCalls, 1);
  const h4 = await market.getChartCandles(gbp, { now: NOW, timeframe: 'H4' });
  assert.ok(h4.candles.length > 10 && h4.candles.length <= 240);
  assert.equal(tdCalls, 1, 'H4 derived from cached H1 — no extra credit');
  await market.getChartCandles(gbp, { now: NOW + 30000, timeframe: 'H1' });
  assert.equal(tdCalls, 1, '60s live cache reused inside the minute');

  // Weekend: market closed, cached candles reused hours later, labelled.
  const sat = Date.UTC(2027, 0, 2, 12, 30); // Saturday
  const closed1 = await market.getChartCandles(gbp, { now: sat, timeframe: 'H1' });
  assert.equal(closed1.marketOpen, false);
  assert.equal(closed1.freshness.stale, true);
  assert.match(closed1.freshness.reason, /market closed/);
  const callsAfterFirst = tdCalls;
  await market.getChartCandles(gbp, { now: sat + 3 * HOUR, timeframe: 'H1' });
  assert.equal(tdCalls, callsAfterFirst, 'weekend chart reuses cache, no hourly credit burn');
});

test('home chart UI: chips, canvas, levels, unavailable state, above Latest Signals', () => {
  const redesign = read('redesign.js');
  const css = read('redesign.css');
  assert.ok(redesign.indexOf('id="homeChart"') < redesign.indexOf('Latest Signals'),
    'chart sits above Latest Signals on Home');
  assert.match(redesign, /id="pairChips"/);
  for (const tf of ['M5','M15','M30','H1','H4','D1']) assert.match(redesign, new RegExp('data-tf="'+tf+'"'));
  assert.match(redesign, /Signals use H1\/H4/);
  assert.match(css, /\.tfToggle\{[^}]*overflow-x:auto/);
  assert.match(redesign, /<canvas id="chartCanvas"/);
  assert.match(redesign, /\/api\/chart\?symbol=/);
  assert.match(redesign, /activeSignal/);
  assert.match(redesign, /\['Entry'/);
  assert.match(redesign, /\['SL'/);
  assert.match(redesign, /\['TP1'/);
  assert.match(redesign, /Chart unavailable right now — no data is invented/);
  assert.match(redesign, /last completed candle/);
  assert.match(redesign, /signals:login', loadChart/);
  assert.match(css, /#chartCanvas\{display:block;width:100%/);
  assert.match(css, /\.pairChips\{display:flex;gap:8px;overflow-x:auto/);
});

test('chart timeframes M5-D1: forex derived/cached, crypto native, live forming last', async () => {
  const registry = loadInstruments({});
  const gbp = findInstrument(registry, 'GBP/USD');
  const btc = findInstrument(registry, 'BTC/USD');
  const urls = [];
  const mk = (step, n, endOpen) => Array.from({length:n},(_,i)=>{
    const openTime=endOpen-(n-1-i)*step, open=1.27+i*0.00001;
    return {openTime,open,high:open+0.001,low:open-0.001,close:open+0.0005,volume:1,closeTime:openTime+step-1};
  });
  const market = createMarketData({ env:{}, twelvedataApiKey:'k', nowFn:()=>NOW,
    fetchImpl: async (url) => { urls.push(String(url));
      const u=new URL(url); const interval=u.searchParams.get('interval');
      const step = interval==='5min'?300000:interval==='1day'?86400000:HOUR;
      const end = Math.floor(NOW/step)*step-step;
      const values = mk(step, interval==='5min'?900:100, end).reverse().map(c=>({
        datetime:new Date(c.openTime).toISOString().slice(0,19).replace('T',' '),
        open:String(c.open),high:String(c.high),low:String(c.low),close:String(c.close),volume:'1'}));
      return {ok:true,status:200,headers:{get:()=>null},json:async()=>({values})};
    },
    legacyFetchCandles: async (symbol, interval) => {
      urls.push('binance:'+interval);
      const step={'5m':300000,'15m':900000,'30m':1800000,'1h':HOUR,'4h':4*HOUR,'1d':86400000}[interval];
      return mk(step,100,Math.floor(NOW/step)*step-step);
    }});
  for (const tf of ['M5','M15','M30','H1','H4','D1']) {
    const c = await market.getChartCandles(gbp,{now:NOW,timeframe:tf});
    assert.equal(c.timeframe,tf); assert.ok(c.candles.length>10,tf);
    assert.ok(c.candles.slice(0,-1).every(x=>x.closeTime<=NOW),tf+' completed except live forming');
    assert.equal(c.strategyTimeframe,'H1/H4');
  }
  const td5 = urls.filter(u=>u.includes('interval=5min')).length;
  assert.equal(td5,1,'M15/M30 derived from one cached 5min fetch');
  await market.getChartCandles(gbp,{now:NOW+30000,timeframe:'M15'});
  assert.equal(urls.filter(u=>u.includes('interval=5min')).length,1,'60s live cache');
  for (const tf of ['M5','M15','M30','H1','H4','D1']) {
    const c = await market.getChartCandles(btc,{now:NOW,timeframe:tf});
    assert.ok(c.candles.length>10,'crypto '+tf);
  }
  assert.ok(urls.includes('binance:30m') && urls.includes('binance:1d'));
  await assert.rejects(()=>market.getChartCandles(gbp,{now:NOW,timeframe:'M1'}),/Unsupported/);
  const sat = Date.UTC(2027,0,2,12,30);
  const closed = await market.getChartCandles(gbp,{now:sat,timeframe:'M5'});
  assert.equal(closed.marketOpen,false); assert.match(closed.freshness.reason,/market closed/);
});
