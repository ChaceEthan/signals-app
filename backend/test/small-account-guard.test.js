'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadInstruments } = require('../src/instruments');
const tools = require('../src/tools');
const registry = loadInstruments({});
const gold = { id: 'g1', symbol: 'XAU/USD', instrument: 'XAU/USD', direction: 'SELL', entry: 3542.61, stopLoss: 3563.58 };
const btc = { id: 'b1', symbol: 'BTCUSDT', instrument: 'BTC/USD', direction: 'BUY', entry: 100000, stopLoss: 98000 };

test('guard: gold SKIP at $5/$10/$100 (min lot ~$20.97 > 2% cap)', () => {
  for (const balance of [5, 10, 100]) {
    const r = tools.smallAccountGuard({ balance, riskPct: 1, signals: [gold], registry });
    assert.equal(r.ok, true);
    assert.equal(r.rows[0].verdict, 'SKIP');
    assert.ok(Math.abs(r.rows[0].minLotRiskUsd - 20.97) < 0.01);
  }
});
test('guard: gold OK at $5000, lots rounded down, risk within budget', () => {
  const r = tools.smallAccountGuard({ balance: 5000, riskPct: 1, signals: [gold], registry });
  assert.equal(r.rows[0].verdict, 'OK');
  assert.ok(r.rows[0].riskUsd <= 50);
});
test('guard: risk % hard-capped at 2, daily stop present', () => {
  const r = tools.smallAccountGuard({ balance: 100, riskPct: 10, signals: [], registry });
  assert.equal(r.riskPct, 2); assert.equal(r.riskPctCapped, true);
  assert.equal(r.dailyLossStopUsd, 3);
});
test('guard: crypto fractional spot, notional never exceeds balance', () => {
  const r = tools.smallAccountGuard({ balance: 10, riskPct: 1, signals: [btc], registry });
  assert.equal(r.rows[0].verdict, 'OK');
  assert.ok(r.rows[0].notionalUsd <= 10);
  assert.ok(r.rows[0].riskUsd <= 0.1 + 1e-9);
});
test('guard: non-USD quote without rate is SKIP, never guessed', () => {
  const jpy = { id: 'j1', symbol: 'USD/JPY', instrument: 'USD/JPY', direction: 'BUY', entry: 150, stopLoss: 149 };
  const r = tools.smallAccountGuard({ balance: 100, riskPct: 1, signals: [jpy], registry });
  assert.equal(r.rows[0].verdict, 'SKIP');
});
test('guard: no profit guarantee wording', () => {
  const r = tools.smallAccountGuard({ balance: 5, signals: [gold], registry });
  assert.match(r.note, /No profit guarantee/);
  assert.match(r.guidance, /paper\/demo/);
});
