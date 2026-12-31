'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { loadInstruments } = require('../src/instruments');
const {
  formatMilestone, formatResolution, formatMarketDigest,
  telegramDigestHours, digestWindowStart,
} = require('../src/telegram');

const T0 = Date.parse('2026-12-30T04:00:00Z');
const sig = {
  symbol: 'BTCUSDT', direction: 'BUY', entry: 100, stopLoss: 98,
  takeProfit1: 103, takeProfit2: 105, trailingStop: 101,
};

test('lifecycle wording: TP1/TP2 done, SL hit, expired are unmistakable', () => {
  assert.match(formatMilestone(sig, 'tp1'), /✅ <b>BTCUSDT BUY — TP1 DONE<\/b>/);
  assert.match(formatMilestone(sig, 'tp2'), /TP2 DONE/);
  assert.match(formatMilestone(sig, 'tp1'), /Market analysis/);
  assert.match(formatResolution({ ...sig, outcome: 'trailing_stop', resultR: -1.02, resolvedPrice: 98 }),
    /❌ <b>BTCUSDT BUY — SL HIT — STOP LOSS HIT<\/b>/);
  assert.match(formatResolution({ ...sig, outcome: 'timeout', resultR: 0.2, resolvedPrice: 100.4 }),
    /⏱ <b>BTCUSDT BUY — EXPIRED<\/b>/);
  assert.match(formatResolution({ ...sig, outcome: 'trailing_stop', resultR: 1.4, resolvedPrice: 102.8, tp1HitAt: 'x' }),
    /TP1 done ✅/);
});

test('digest: crypto only, NO_TRADE invents no TP/SL, active shows real levels', () => {
  const rows = [
    { symbol: 'BTCUSDT', assetClass: 'crypto', marketBias: 'bearish', score: 0,
      confluence: { label: 'Confluence: 0/7 indicators' }, indicators: { adx: 22.4 },
      scanStatus: 'NO_TRADE', watchlistClassification: 'WATCHLIST_NO_TRADE', activeSignal: null },
    { symbol: 'ETHUSDT', assetClass: 'crypto', marketBias: 'bearish', score: -2,
      confluence: { label: 'Confluence: 2/7 indicators' }, indicators: { adx: 18.3 },
      scanStatus: 'NO_TRADE', watchlistClassification: 'WATCHLIST_NO_TRADE',
      activeSignal: { direction: 'SELL', entry: 10, takeProfit1: 9, takeProfit2: 8, currentTrailingStop: 11 } },
    { symbol: 'XAU/USD', assetClass: 'metal', marketBias: 'bearish', score: -5,
      confluence: { label: 'Confluence: 5/7 indicators' }, indicators: { adx: 38.8 },
      scanStatus: 'NO_TRADE', activeSignal: { direction: 'SELL', entry: 3542.61, takeProfit1: 3511.16, takeProfit2: 3490.19, currentTrailingStop: 3563.58 } },
  ];
  const text = formatMarketDigest(rows, { now: T0, hours: 4 });
  assert.match(text, /BTCUSDT.*NO QUALIFYING SETUP/);
  assert.match(text, /ADX 22\.4/);
  assert.match(text, /ETHUSDT.*ACTIVE SELL/);
  assert.doesNotMatch(text, /3542/, 'gold levels never enter Telegram digest');
  assert.doesNotMatch(text.split('\n').find(l => l.includes('BTCUSDT')), /TP1|SL\//);
  assert.match(text, /Market observation/);
  assert.match(text, /Past performance does not guarantee\s+future results/);
});

test('digest config: default 4h, 0 off, window aligned', () => {
  assert.equal(telegramDigestHours({}), 4);
  assert.equal(telegramDigestHours({ TELEGRAM_DIGEST_HOURS: '0' }), 0);
  assert.equal(telegramDigestHours({ TELEGRAM_DIGEST_HOURS: 'junk' }), 4);
  assert.equal(digestWindowStart(T0 + 3 * 3600000 + 5 * 60000, 4), T0);
});

function digestApp(store, sent, nowRef, env = {}) {
  return createApp({
    store,
    instruments: loadInstruments({ INSTRUMENTS_ENABLED: 'BTC/USD,ETH/USD,SOL/USD,XAU/USD' }),
    env: { TELEGRAM_BOT_TOKEN: 'test-token', TELEGRAM_CHAT_ID: '@TEST', ...env },
    nowFn: () => nowRef.now,
    sendTelegramImpl: async text => { sent.push(text); return { sent: true }; },
  });
}
function seedLatest(store) {
  for (const [symbol, score, adx] of [['BTCUSDT', 0, 22.4], ['ETHUSDT', -2, 18.3], ['SOLUSDT', 0, 16.5]]) {
    store.data.latest[symbol] = {
      symbol, instrument: symbol.replace('USDT', '/USD'), assetClass: 'crypto',
      direction: 'NO_TRADE', status: 'NO_TRADE', score, entry: 100,
      indicators: { adx }, reasons: [], createdAt: new Date(T0).toISOString(),
    };
  }
  store.data.latest['XAU/USD'] = {
    symbol: 'XAU/USD', instrument: 'XAU/USD', assetClass: 'metal',
    direction: 'NO_TRADE', status: 'NO_TRADE', score: -5, entry: 3554.39,
    indicators: { adx: 38.8 }, reasons: [], createdAt: new Date(T0).toISOString(),
  };
}

test('digest enqueues once per 4h window via outbox, gold excluded, next window sends again', async () => {
  const store = createStore(':memory:'); seedLatest(store);
  const sent = []; const nowRef = { now: T0 + 5 * 60000 };
  const app = digestApp(store, sent, nowRef);
  const first = await app.maybeEnqueueTelegramDigest(nowRef.now);
  assert.equal(first.status, 'sent');
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Crypto Market Status/);
  assert.doesNotMatch(sent[0], /3554/);
  const again = await app.maybeEnqueueTelegramDigest(nowRef.now + 3600000);
  assert.equal(again.status, 'duplicate_window');
  assert.equal(sent.length, 1, 'no spam inside the window');
  const next = await app.maybeEnqueueTelegramDigest(T0 + 4 * 3600000 + 60000);
  assert.equal(next.status, 'sent');
  assert.equal(sent.length, 2);
  assert.equal(store.data.telegramOutbox.filter(o => o.kind === 'digest').length, 2);
  app.server.close();
});

test('digest off / not configured / no scan: skipped, nothing queued', async () => {
  const store = createStore(':memory:'); seedLatest(store);
  const sent = []; const nowRef = { now: T0 };
  const off = digestApp(store, sent, nowRef, { TELEGRAM_DIGEST_HOURS: '0' });
  assert.equal((await off.maybeEnqueueTelegramDigest(T0)).status, 'disabled');
  off.server.close();
  const empty = createStore(':memory:');
  const noScan = digestApp(empty, sent, nowRef);
  assert.equal((await noScan.maybeEnqueueTelegramDigest(T0)).status, 'skipped_no_crypto_scan');
  noScan.server.close();
  assert.equal(sent.length, 0);
  assert.equal(store.data.telegramOutbox.length, 0);
});

test('stale digest expires instead of posting late', async () => {
  const store = createStore(':memory:');
  await store.enqueueTelegram({
    dedupeKey: 'digest:old', kind: 'digest', signalId: null, text: 'old status', now: T0,
  });
  const sent = []; const nowRef = { now: T0 + 2 * 3600000 };
  const app = digestApp(store, sent, nowRef);
  await app.flushTelegramOutbox(nowRef.now);
  assert.equal(sent.length, 0);
  assert.match(store.data.telegramOutbox[0].lastError, /stale_digest_not_sent/);
  app.server.close();
});
