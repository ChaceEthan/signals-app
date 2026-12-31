'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  presentLatest, presentSignal, winRatePresentation, statusOf,
} = require('../src/presentation');
const { formatSignal } = require('../src/telegram');
const { analyze } = require('../src/engine');
const { statsFrom } = require('../src/app');
const { scannerRows } = require('../src/tools');

const base = {
  symbol: 'BTCUSDT', instrument: 'BTC/USD', assetClass: 'crypto',
  score: 2, entry: 48670.9, takeProfit1: 49500, takeProfit2: 50100,
  stopLoss: 48100, trailingStop: 48100, riskReward1: 1.5, riskReward2: 2.5,
  stopLossPips: null, indicators: { adx: 23.8, higherTrend: 'up' },
  reasons: [], createdAt: new Date().toISOString(), validated: true,
};

test('presentation: NO_TRADE shows Reference Price, no entry/TP/SL, no confidence %', () => {
  const view = presentLatest({ ...base, direction: 'NO_TRADE', confidence: 29, signalCreated: false });
  assert.equal(view.status, 'NO_TRADE');
  assert.equal(view.approvedSignal, false);
  assert.equal(view.presentationLabel, 'Market observation — not an approved signal');
  assert.equal(view.referencePrice, 48670.9);
  assert.equal(view.entry, null);
  assert.equal(view.takeProfit1, null);
  assert.equal(view.takeProfit2, null);
  assert.equal(view.stopLoss, null);
  assert.equal(view.trailingStop, null);
  assert.equal(view.confidence, undefined);
  assert.equal(view.marketBias, 'bullish');
  assert.equal(view.confluence.label, 'Confluence: 2/7 indicators');
  assert.match(view.confluence.note, /not a probability/);
});

test('presentation: blocked BUY is an observation, not an approved signal', () => {
  const view = presentLatest({
    ...base, direction: 'BUY', score: 6, signalCreated: false, blockedReason: 'cooldown',
  });
  assert.equal(view.status, 'NO_TRADE');
  assert.equal(view.approvedSignal, false);
  assert.equal(view.entry, null);
  assert.equal(view.referencePrice, base.entry);
});

test('presentation: approved signal keeps entry/TP/SL and honest label', () => {
  const view = presentLatest({ ...base, direction: 'BUY', score: 6, signalCreated: true });
  assert.equal(view.status, 'APPROVED_EXPERIMENTAL_SIGNAL');
  assert.equal(view.approvedSignal, true);
  assert.equal(view.presentationLabel, 'Approved experimental paper signal');
  assert.equal(view.entry, base.entry);
  assert.equal(view.takeProfit1, base.takeProfit1);
  assert.equal(view.stopLoss, base.stopLoss);
  assert.equal(view.referencePrice, null);
  assert.equal(view.confluence.label, 'Confluence: 6/7 indicators');
});

test('presentation: distinct DATA_UNAVAILABLE / MARKET_CLOSED / WAIT_FOR_NEWS statuses', () => {
  assert.equal(statusOf({ direction: 'NO_TRADE', error: 'provider_error', score: 0 }), 'DATA_UNAVAILABLE');
  assert.equal(statusOf({ direction: 'NO_TRADE', stale: true, score: 0 }), 'DATA_UNAVAILABLE');
  assert.equal(statusOf({ status: 'market_closed', direction: 'MARKET_CLOSED', score: null }), 'MARKET_CLOSED');
  assert.equal(statusOf({ direction: 'WAIT_FOR_NEWS', score: 0 }), 'WAIT_FOR_NEWS');
  assert.equal(statusOf({ status: 'provider_not_configured', score: null }), 'DATA_UNAVAILABLE');
  const closed = presentLatest({ ...base, direction: 'MARKET_CLOSED', status: 'MARKET_CLOSED', score: null, entry: null });
  assert.equal(closed.status, 'MARKET_CLOSED');
  assert.equal(closed.entry, null);
  assert.equal(closed.takeProfit1, null);
});

test('presentation: stored signal view strips confidence, keeps lifecycle status', () => {
  const view = presentSignal({
    ...base, direction: 'SELL', score: -5, confidence: 71,
    status: 'closed', resultR: -1.015, creation: { confidence: 71 },
  });
  assert.equal(view.confidence, undefined);
  assert.equal(view.creation, undefined);
  assert.equal(view.status, 'closed');
  assert.equal(view.signalStatus, 'APPROVED_EXPERIMENTAL_SIGNAL');
  assert.equal(view.marketBias, 'bearish');
  assert.equal(view.confluence.label, 'Confluence: 5/7 indicators');
  assert.equal(view.entry, base.entry);
});

test('presentation: win rate N/A with sample size at zero resolved, never 0%', () => {
  assert.deepEqual(winRatePresentation({ wins: 0, resolved: 0 }),
    { winRate: null, sampleSize: 0, winRateLabel: 'N/A (0 resolved)' });
  assert.equal(winRatePresentation({ wins: 1, resolved: 4 }).winRateLabel, '25% (n=4 resolved)');
  const empty = statsFrom([]);
  assert.equal(empty.winRate, null);
  assert.equal(empty.winRateLabel, 'N/A (0 resolved)');
  assert.equal(empty.sampleSize, 0);
  const oneLoss = statsFrom([{ status: 'closed', resultR: -1.015 }]);
  assert.equal(oneLoss.winRate, 0);
  assert.equal(oneLoss.winRateLabel, '0% (n=1 resolved)');
});

test('presentation: Telegram confluence is x/7 indicators, no percentage', () => {
  const text = formatSignal({
    symbol: 'BTCUSDT', direction: 'BUY', score: 6, confidence: 86,
    entry: 100, takeProfit1: 103, takeProfit2: 105, stopLoss: 98,
    riskReward1: 1.5, riskReward2: 2.5, indicators: { adx: 40 }, reasons: [],
  });
  assert.match(text, /Confluence: 6\/7 indicators · direction BUY/);
  assert.match(text, /not a probability of winning/i);
  assert.ok(!/86%/.test(text));
  assert.ok(!/confidence/i.test(text));
});

test('presentation: engine no longer emits confidence', () => {
  const candles = [];
  let p = 100;
  const now = Date.UTC(2026, 11, 28, 15, 0, 0);
  for (let i = 0; i < 200; i++) {
    const openTime = now - (200 - i) * 3600000;
    candles.push({
      openTime, closeTime: openTime + 3599999,
      open: p, high: p + 0.5, low: p - 0.2, close: p + 0.3, volume: 1,
    });
    p += 0.3;
  }
  const result = analyze({ symbol: 'BTCUSDT', candles, higherCandles: candles, now });
  assert.equal(result.confidence, undefined);
  assert.equal(typeof result.score, 'number');
});

test('presentation: scanner rows carry status/bias/confluence, observation label', () => {
  const registry = [{
    symbol: 'BTC/USD', assetClass: 'crypto', enabled: true, validated: true,
    providers: { binance: 'BTCUSDT' },
  }];
  const rows = scannerRows({
    registry,
    latest: { BTCUSDT: { ...base, direction: 'NO_TRADE', signalCreated: false } },
    now: Date.now(),
  });
  assert.equal(rows[0].status, 'NO_TRADE');
  assert.equal(rows[0].approvedSignal, false);
  assert.equal(rows[0].marketBias, 'bullish');
  assert.equal(rows[0].confluence.label, 'Confluence: 2/7 indicators');
  assert.equal(rows[0].referencePrice, base.entry);
  const empty = scannerRows({ registry, latest: {}, now: Date.now() });
  assert.equal(empty[0].status, 'DATA_UNAVAILABLE');
});

test('presentation: frontend has Reference Price, N/A win rate, no confidence %', () => {
  const appJs = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'app.js'), 'utf8');
  const index = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf8');
  assert.match(appJs, /Reference Price/);
  assert.match(appJs, /not an approved signal/);
  assert.match(appJs, /N\/A \(0 resolved\)/);
  assert.ok(!/confidence/.test(appJs), 'frontend must not render confidence %');
  assert.ok(!/Confidence is a confluence/.test(index));
  assert.match(index, /not a probability of winning/);
});
