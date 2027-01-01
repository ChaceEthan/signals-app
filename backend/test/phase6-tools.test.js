'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { loadInstruments, findInstrument } = require('../src/instruments');
const tools = require('../src/tools');

const registry = loadInstruments({});
const inst = s => findInstrument(registry, s);

test('calculator: EUR/USD pips, JPY conversion, gold, BTC percent', () => {
  // $1000, 1% = $10 risk, 50 pip SL, pip value $10/lot -> 0.02 lots
  let r = tools.positionSize({ balance: 1000, riskPct: 1, instrument: inst('EUR/USD'), slDistance: 50, slUnit: 'pips', accountCurrency: 'USD' });
  assert.equal(r.ok, true); assert.equal(r.lots, 0.02); assert.equal(r.pipValuePerLot, 10);
  // USD/JPY: pip value 1000 JPY/lot; rate USD per JPY = 1/150; 50 pips, $10 risk
  r = tools.positionSize({ balance: 1000, riskPct: 1, instrument: inst('USD/JPY'), slDistance: 50, slUnit: 'pips', accountCurrency: 'USD', conversionRate: 1 / 150 });
  assert.equal(r.ok, true);
  assert.ok(Math.abs(r.pipValuePerLot - 6.6667) < 0.001);
  assert.ok(Math.abs(r.lots - 0.03) < 0.001);
  // Gold: pip 0.10 x 100 oz = $10/lot; $100 risk, 100 pips ($10 move) -> 0.1 lot
  r = tools.positionSize({ balance: 10000, riskPct: 1, instrument: inst('XAU/USD'), slDistance: 100, slUnit: 'pips', accountCurrency: 'USD' });
  assert.equal(r.lots, 0.1); assert.equal(r.pipValuePerLot, 10);
  // BTC percent: entry 100000, 2% SL = 2000 distance, $100 risk -> 0.05 BTC
  r = tools.positionSize({ balance: 10000, riskPct: 1, instrument: inst('BTC/USD'), entryPrice: 100000, slDistance: 2, slUnit: 'percent', accountCurrency: 'USD' });
  assert.equal(r.ok, true); assert.equal(r.units, 0.05);
  // Missing conversion for non-USD quote is an error, never assumed
  r = tools.positionSize({ balance: 1000, riskPct: 1, instrument: inst('USD/JPY'), slDistance: 50, slUnit: 'pips', accountCurrency: 'USD' });
  assert.equal(r.ok, false);
  // Pips on crypto rejected with guidance
  r = tools.positionSize({ balance: 1000, riskPct: 1, instrument: inst('BTC/USD'), slDistance: 50, slUnit: 'pips', accountCurrency: 'USD' });
  assert.equal(r.ok, false);
});

test('journal R/P&L: with stop, without stop (R null), costs deducted', () => {
  const { trade } = tools.validateJournalTrade({
    instrument: 'EUR/USD', direction: 'BUY', entryPrice: 1.10, exitPrice: 1.11,
    stopLoss: 1.095, size: 0.1, sizeUnit: 'lots', costs: 5,
    openedAt: '2026-12-01T10:00:00Z', closedAt: '2026-12-01T16:00:00Z', followedPlan: true,
  }, registry);
  const r = tools.journalTradeResult(trade);
  // units 10000, gross 0.01*10000=100, pnl 95, risk 0.005*10000=50 -> 1.9R
  assert.equal(r.pnl, 95); assert.equal(r.realizedR, 1.9);
  const noStop = { ...trade, stopLoss: null };
  assert.equal(tools.journalTradeResult(noStop).realizedR, null);
  const stats = tools.journalStats([trade, noStop]);
  assert.equal(stats.closedTrades, 2);
  assert.equal(stats.tradesWithR, 1);
  assert.equal(stats.expectancyR, 1.9);
  assert.equal(stats.discipline.adherencePct, 100);
});

test('journal CSV round-trip + row errors', () => {
  const { trade } = tools.validateJournalTrade({
    instrument: 'BTC/USD', direction: 'SELL', entryPrice: 100000, exitPrice: 98000,
    stopLoss: 101000, size: 0.05, sizeUnit: 'units', costs: 10,
    notes: 'plan, executed', tags: ['breakout'],
  }, registry);
  const csv = tools.journalToCsv([trade]);
  const back = tools.journalFromCsv(csv, registry);
  assert.equal(back.errors.length, 0);
  assert.equal(back.trades[0].notes, 'plan, executed');
  const bad = tools.journalFromCsv(
    'instrument,direction,entryPrice,size\nEUR/USD,HOLD,1.1,0.1\nEUR/USD,BUY,1.1,0.1\n', registry);
  assert.equal(bad.trades.length, 1);
  assert.equal(bad.errors.length, 1);
  assert.equal(bad.errors[0].row, 2);
});

test('portfolio risk: USD concentration + crypto grouping warnings', () => {
  const r = tools.portfolioRisk({
    openJournal: [
      { instrument: 'EUR/USD', direction: 'SELL' },
      { instrument: 'GBP/USD', direction: 'SELL' },
      { instrument: 'AUD/USD', direction: 'SELL' },
    ],
    activeSignals: [
      { instrument: 'BTC/USD', direction: 'BUY' },
      { instrument: 'ETH/USD', direction: 'BUY' },
    ],
    registry, riskPctPerTrade: 2,
  });
  assert.equal(r.currencyExposure.USD, 3);
  assert.equal(r.aggregateRiskPct, 10);
  assert.ok(r.warnings.some(w => w.includes('USD exposure')));
  assert.ok(r.warnings.some(w => w.includes('crypto')));
});

async function withServer(fn) {
  const app = createApp({
    store: createStore(':memory:'),
    env: { ...process.env, ADMIN_TOKEN: 'test-admin-token', ADMIN_EMAILS: 'a@b.rw' },
    sendTelegramImpl: async () => ({ sent: false }),
  });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try { await fn(base, app); } finally { app.server.close(); }
}
async function signup(base, email) {
  const res = await fetch(base + '/api/auth/signup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123' }),
  });
  assert.equal(res.status, 201);
  return res.headers.get('set-cookie').split(';')[0];
}

test('journal API: auth required, user scoping (no cross-user leak), CRUD, CSV', async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(base + '/api/journal')).status, 401);
    const cookieA = await signup(base, 'a@b.rw');
    const cookieB = await signup(base, 'b@b.rw');
    const create = await fetch(base + '/api/journal', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: cookieA },
      body: JSON.stringify({
        instrument: 'XAU/USD', direction: 'BUY', entryPrice: 3500, exitPrice: 3550,
        stopLoss: 3475, size: 0.1, sizeUnit: 'lots', costs: 2,
      }),
    });
    assert.equal(create.status, 201);
    const { trade } = await create.json();
    assert.equal(trade.result.pnl, 498); // 50 x 10oz - 2
    assert.equal(trade.result.realizedR, 1.992);

    const listB = await (await fetch(base + '/api/journal', { headers: { cookie: cookieB } })).json();
    assert.equal(listB.trades.length, 0);
    const delB = await fetch(base + '/api/journal/' + trade.id, { method: 'DELETE', headers: { cookie: cookieB } });
    assert.equal(delB.status, 404); // B cannot delete A's trade

    const csv = await (await fetch(base + '/api/journal/export.csv', { headers: { cookie: cookieA } })).text();
    assert.match(csv, /XAU\/USD/);
    const imp = await (await fetch(base + '/api/journal/import', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: cookieB },
      body: JSON.stringify({ csv: 'instrument,direction,entryPrice,size,sizeUnit\nEUR/USD,BUY,1.1,0.1,lots\nBAD,HOLD,x,y,lots\n' }),
    })).json();
    assert.equal(imp.imported, 1);
    assert.equal(imp.errors.length, 1);

    // Calculator + research + scanner + risk + preferences
    const calc = await (await fetch(base + '/api/tools/position-size', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: cookieA },
      body: JSON.stringify({ balance: 1000, riskPct: 1, instrument: 'EUR/USD', slDistance: 50, slUnit: 'pips' }),
    })).json();
    assert.equal(calc.lots, 0.02);
    const research = await (await fetch(base + '/api/tools/research', { headers: { cookie: cookieA } })).json();
    assert.equal(research.hypotheses.length, 5);
    assert.ok(research.hypotheses.some(h => h.id === 'H02' && h.status === 'BLOCKED'));
    const scanner = await (await fetch(base + '/api/tools/scanner', { headers: { cookie: cookieA } })).json();
    assert.ok(scanner.rows.length >= 11);
    assert.ok(scanner.rows.every(r => r.available === false)); // no scan run in test
    const risk = await (await fetch(base + '/api/tools/portfolio-risk', { headers: { cookie: cookieA } })).json();
    assert.equal(risk.positionCount, 0); // A's trade is closed
    await fetch(base + '/api/tools/preferences', {
      method: 'PUT', headers: { 'content-type': 'application/json', cookie: cookieA },
      body: JSON.stringify({ calendarCurrencies: ['usd'], notifyInApp: true }),
    });
    const prefs = await (await fetch(base + '/api/tools/preferences', { headers: { cookie: cookieA } })).json();
    assert.deepEqual(prefs.preferences.calendarCurrencies, ['USD']);
    const pub = await fetch(base + '/api/admin/publishing');
    assert.equal(pub.status, 403);
    const pubOk = await (await fetch(base + '/api/admin/publishing',
      { headers: { 'x-admin-token': 'test-admin-token', cookie: cookieA } })).json();
    assert.ok(pubOk.telegramInstruments.every(s => /BTC|ETH|SOL/.test(s)));
  });
});
