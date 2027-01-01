'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const path = require('path');
const { loadInstruments, findInstrument } = require('../src/instruments');
const tools = require('../src/tools');
const registry = loadInstruments({});
const read = p => fs.readFileSync(path.join(__dirname, '..', '..', p), 'utf8');

test('distances: USD/JPY pips + approx $ at 0.01 lot', () => {
  const d = tools.signalLevelDistances({ instrument: findInstrument(registry, 'USD/JPY'),
    entry: 162.982, stopLoss: 162.579, takeProfit1: 163.587, takeProfit2: 163.990 });
  assert.equal(d.stopLoss.pips, 40.3);
  assert.ok(Math.abs(d.stopLoss.usdAt001Lot - 2.47) < 0.02, d.stopLoss.usdAt001Lot);
  assert.equal(d.takeProfit1.pips, 60.5);
});
test('distances: EUR/USD, gold, crypto % (no pip)', () => {
  const eur = tools.signalLevelDistances({ instrument: findInstrument(registry, 'EUR/USD'),
    entry: 1.05418, stopLoss: 1.05818, takeProfit1: 1.04818, takeProfit2: 1.04418 });
  assert.equal(eur.stopLoss.pips, 40); assert.equal(eur.stopLoss.usdAt001Lot, 4);
  const gold = tools.signalLevelDistances({ instrument: findInstrument(registry, 'XAU/USD'),
    entry: 3542.61, stopLoss: 3563.58, takeProfit1: 3515.79, takeProfit2: 3494.03 });
  assert.equal(gold.stopLoss.pips, 209.7); assert.equal(gold.stopLoss.usdAt001Lot, 20.97);
  const btc = tools.signalLevelDistances({ instrument: findInstrument(registry, 'BTC/USD'),
    entry: 51128.10, stopLoss: 50076.55, takeProfit1: 52705.43, takeProfit2: 53756.99 });
  assert.equal(btc.stopLoss.pips, null); assert.ok(btc.stopLoss.pct > 2);
  assert.equal(btc.unitLabel, '0.01 unit');
});
test('guard via approx rate: JPY SKIP small, OK $1000 at 1%', () => {
  const sig = { id: 'j', symbol: 'USD/JPY', instrument: 'USD/JPY', direction: 'BUY', entry: 162.982, stopLoss: 162.579 };
  const rate = 1 / 162.982;
  for (const b of [5, 10, 100]) {
    const r = tools.smallAccountGuard({ balance: b, riskPct: 1, signals: [sig], registry, conversionRate: rate });
    assert.equal(r.rows[0].verdict, 'SKIP', `$${b}`);
  }
  const big = tools.smallAccountGuard({ balance: 1000, riskPct: 1, signals: [sig], registry, conversionRate: rate });
  assert.equal(big.rows[0].verdict, 'OK'); assert.ok(big.rows[0].riskUsd <= 10);
});
test('frontend: axis drag, detail sizer, SW v36', () => {
  const js = read('frontend/redesign.js');
  assert.match(js, /mode = axisTap \? 'axis'/);
  assert.match(js, /chartView\.yScale = Math\.max\(0\.25/);
  assert.match(js, /Drag price scale/);
  assert.match(js, /Your account size \(risk 1%\)/);
  assert.match(js, /small-account-guard/);
  assert.match(read('frontend/sw.js'), /signals-app-v36/);
});
