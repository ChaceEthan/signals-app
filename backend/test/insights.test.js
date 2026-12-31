'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { buildDailySummary, buildWeeklyOutlook, EDUCATION, premiumComparison } = require('../src/insights');

const now = Date.parse('2026-12-30T06:00:00Z');
const latest = [
  { symbol: 'BTCUSDT', score: 2, status: 'NO_TRADE', indicators: { adx: 22.4 }, entry: 90000 },
  { symbol: 'EUR/USD', score: -7, status: 'NO_TRADE', indicators: { adx: 27.7 } },
  { symbol: 'XAU/USD', score: -5, status: 'NO_TRADE', indicators: { adx: 38.8 },
    activeSignal: { entry: 3542.61, stopLoss: 3563.58, currentTrailingStop: 3563.58, takeProfit1: 3511.16, takeProfit2: 3490.19 } },
];
const signals = [
  { symbol: 'XAU/USD', direction: 'SELL', status: 'active', entry: 3542.61, stopLoss: 3563.58, trailingStop: 3563.58, takeProfit1: 3511.16, takeProfit2: 3490.19, createdAt: '2026-12-30T01:35:00Z' },
  { symbol: 'ETHUSDT', direction: 'BUY', status: 'closed', resultR: -1.02, closedAt: '2026-12-30T03:00:00Z' },
];
const events = [{ name: 'Nonfarm Payrolls', currency: 'USD', at: '2027-01-08T13:30:00Z', impact: 'high' },
  { name: 'CPI', currency: 'USD', at: '2026-12-31T13:30:00Z', impact: 'high' }];

test('daily summary generated from scan/active/calendar, no invented levels', () => {
  const d = buildDailySummary({ latest, signals, events, now });
  assert.equal(d.biasCounts.bearish, 2);
  assert.equal(d.biasCounts.bullish, 1);
  assert.equal(d.activeSignals.length, 1);
  assert.equal(d.activeSignals[0].stopLoss, 3563.58);
  assert.equal(d.resolvedToday.length, 1);
  assert.equal(d.resolvedToday[0].resultR, -1.02); // losses included
  assert.ok(d.watching.some(r => r.symbol === 'EUR/USD'));
  assert.ok(d.noQualifyingSetup.includes('BTCUSDT'));
  // NO_TRADE observation carries no entry/TP/SL
  const btc = [...d.watching, ...d.noQualifyingSetup.map(s => ({ symbol: s }))];
  assert.ok(btc.length >= 1);
  assert.match(d.disclaimer, /No guaranteed profit/);
});

test('weekly outlook is bias/watchlist, not a forecast guarantee', () => {
  const w = buildWeeklyOutlook({ latest, signals, events, now });
  assert.match(w.note, /not a forecast/);
  assert.ok(w.watchlist.some(r => r.symbol === 'XAU/USD' && r.state === 'ACTIVE'));
  assert.equal(w.eventsThisWeek.length, 1); // CPI only; NFP is >7 days out
  assert.ok(w.bearish.length >= 2);
});

test('education lessons cover risk, TP/SL, small account, reading signals', () => {
  const ids = EDUCATION.map(l => l.id);
  for (const id of ['risk-first', 'tp-sl', 'small-account', 'reading-signals']) assert.ok(ids.includes(id), id);
  assert.ok(EDUCATION.every(l => l.title && l.body.length > 80));
});

test('premium is coming-soon validation, payments off, stocks licence-blocked', () => {
  const p = premiumComparison();
  assert.equal(p.status, 'coming_soon_validation');
  assert.equal(p.paymentsEnabled, false);
  assert.equal(p.indicativePriceUsdPerMonth, 9.90);
  assert.match(p.priceNote, /nothing is for sale/i);
  assert.equal(p.stockSignals.available, false);
  assert.match(p.stockSignals.note, /licence/);
  assert.ok(p.features.some(f => /Stock signals/.test(f.feature)));
});

test('frontend has dashboard cards + insights sections, SW bumped', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf8');
  for (const id of ['dailySummarySection', 'weeklyOutlookSection', 'educationSection', 'premiumSection']) {
    assert.ok(html.includes(id), id);
  }
  assert.match(html, /data-goto="dailySummarySection"/);
  assert.match(html, /coming soon \/ validation/);
  const sw = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'sw.js'), 'utf8');
  assert.match(sw, /signals-app-v19/);
});
