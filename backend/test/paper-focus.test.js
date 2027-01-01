'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const {
  telegramAllowlist, telegramAllowed, categoryOf, statsSplit, paperTradingStatus,
} = require('../src/paper-focus');
const { formatSignal, formatResolution } = require('../src/telegram');

const T0 = Date.parse('2026-12-28T20:00:00Z');

test('allowlist default is crypto only; gold+majors suppressed', () => {
  assert.deepEqual(telegramAllowlist({}), ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
  assert.equal(telegramAllowed({ symbol: 'XAU/USD', instrument: 'XAU/USD' }, {}), false);
  assert.equal(telegramAllowed({ symbol: 'BTCUSDT', instrument: 'BTC/USD' }, {}), true);
  assert.equal(telegramAllowed({ symbol: 'ETHUSDT', instrument: 'ETH/USD' }, {}), true);
  assert.equal(telegramAllowed({ symbol: 'SOLUSDT', instrument: 'SOL/USD' }, {}), true);
  for (const m of ['EUR/USD', 'GBP/USD', 'USD/JPY', 'USD/CHF', 'USD/CAD', 'AUD/USD', 'NZD/USD']) {
    assert.equal(telegramAllowed({ symbol: m, instrument: m }, {}), false, m);
  }
});

test('env override replaces allowlist; aliases accepted; empty means default', () => {
  const env = { TELEGRAM_INSTRUMENTS: 'eur/usd, BTC/USD' };
  assert.deepEqual(telegramAllowlist(env), ['EUR/USD', 'BTCUSDT']);
  assert.equal(telegramAllowed({ symbol: 'EUR/USD' }, env), true);
  assert.equal(telegramAllowed({ symbol: 'XAU/USD' }, env), false);
  assert.deepEqual(telegramAllowlist({ TELEGRAM_INSTRUMENTS: '  ' }),
    ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
});

test('flush suppresses pending gold+majors (signal+resolution), sends crypto', async () => {
  const store = createStore(':memory:');
  store.data.signals.push(
    { id: 'eur1', symbol: 'EUR/USD', instrument: 'EUR/USD', assetClass: 'forex', status: 'closed', resultR: -1 },
    { id: 'xau1', symbol: 'XAU/USD', instrument: 'XAU/USD', assetClass: 'metals', status: 'active' },
    { id: 'btc1', symbol: 'BTCUSDT', instrument: 'BTC/USD', assetClass: 'crypto', status: 'active' },
  );
  await store.enqueueTelegram({ dedupeKey: 'signal:eur1', kind: 'signal', signalId: 'eur1', text: 'EUR signal', now: T0 });
  await store.enqueueTelegram({ dedupeKey: 'resolution:eur1', kind: 'resolution', signalId: 'eur1', text: 'EUR resolution', now: T0 });
  await store.enqueueTelegram({ dedupeKey: 'signal:xau1', kind: 'signal', signalId: 'xau1', text: 'XAU signal', now: T0 });
  await store.enqueueTelegram({ dedupeKey: 'resolution:xau1', kind: 'resolution', signalId: 'xau1', text: 'XAU resolution', now: T0 });
  await store.enqueueTelegram({ dedupeKey: 'signal:btc1', kind: 'signal', signalId: 'btc1', text: 'BTC signal', now: T0 });

  const sent = [];
  const app = createApp({
    store,
    env: { TELEGRAM_BOT_TOKEN: 'test-token', TELEGRAM_CHAT_ID: '@chan' },
    nowFn: () => T0 + 60000,
    sendTelegramImpl: async text => { sent.push(text); return { sent: true }; },
  });
  await app.flushTelegramOutbox();
  assert.deepEqual(sent.sort(), ['BTC signal']);
  assert.deepEqual(await store.telegramOutboxCounts(),
    { pending: 0, sent: 1, failed: 0, suppressed: 4 });
  const suppressed = store.data.telegramOutbox.filter(o => o.status === 'suppressed');
  assert.ok(suppressed.every(o => /telegram_allowlist/.test(o.lastError)));
  assert.ok(suppressed.every(o => o.attempts === 0), 'nothing was attempted');
  // Existing gold/majors signals remain in history, resolved honestly.
  assert.equal(store.data.signals.find(s => s.id === 'eur1').status, 'closed');
  app.server.close();
});

test('stats split crypto-telegram/gold-app/majors-research + paper clock', () => {
  const signals = [
    { symbol: 'XAU/USD', assetClass: 'metals', status: 'closed', resultR: 1.5 },
    { symbol: 'XAU/USD', assetClass: 'metals', status: 'active' },
    { symbol: 'BTCUSDT', instrument: 'BTC/USD', assetClass: 'crypto', status: 'closed', resultR: -1 },
    { symbol: 'EUR/USD', assetClass: 'forex', status: 'closed', resultR: -1 },
    { symbol: 'USD/JPY', assetClass: 'forex', status: 'closed', resultR: 0.5 },
  ];
  assert.equal(categoryOf(signals[0]), 'gold');
  assert.equal(categoryOf(signals[2]), 'crypto');
  assert.equal(categoryOf(signals[3]), 'majorsResearch');
  const split = statsSplit(signals);
  assert.equal(split.goldApp.resolved, 1); assert.equal(split.goldApp.totalR, 1.5);
  assert.equal(split.cryptoTelegram.resolved, 1); assert.equal(split.cryptoTelegram.losses, 1);
  assert.equal(split.majorsResearch.resolved, 2); assert.equal(split.majorsResearch.totalR, -0.5);
  assert.equal(split.goldCrypto.resolved, 2);

  const pt = paperTradingStatus(signals, { now: Date.parse('2027-01-27T12:00:00Z'), env: { ADMIN_EMAILS: 'a@b.rw' } });
  assert.equal(pt.startDate, '2026-12-28');
  assert.equal(pt.daysElapsed, 30);
  assert.deepEqual(pt.reviewWindow, { from: '2027-02-26', to: '2027-03-28' });
  assert.equal(pt.cryptoTelegramResolved, 1);
  assert.equal(pt.goldAppResolved, 1);
  assert.match(pt.banner, /Paper trading focus: Crypto signals to Telegram/);
  assert.match(pt.banner, /Gold \+ forex majors: app-only/);
  assert.match(pt.banner, /not sent to Telegram/);
});

test('telegram messages keep PAPER/UNVALIDATED label', () => {
  const sig = {
    symbol: 'XAU/USD', direction: 'SELL', score: 5, confidence: 71, validated: false,
    entry: 3589.34, takeProfit1: 3554.76, takeProfit2: 3531.47, stopLoss: 3612.4,
    riskReward1: 1.5, riskReward2: 2.5, reasons: [], indicators: { adx: 35 },
  };
  assert.match(formatSignal(sig), /Market analysis/);
  assert.match(formatSignal(sig), /Market analysis/);
  assert.match(formatResolution({ ...sig, resultR: -1, resolvedPrice: 3612.4 }),
    /Market analysis/);
});

test('status/stats expose paper focus honestly', async () => {
  const store = createStore(':memory:');
  store.data.signals.push(
    { id: 'x1', symbol: 'XAU/USD', assetClass: 'metals', status: 'closed', resultR: 2 },
    { id: 'e1', symbol: 'EUR/USD', assetClass: 'forex', status: 'closed', resultR: -1 },
  );
  const app = createApp({ store, env: { ADMIN_EMAILS: 'a@b.rw' }, nowFn: () => T0 });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const signup = await fetch(base + '/api/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@b.rw', password: 'password123' }) });
    const cookie = signup.headers.get('set-cookie');
    const status = await (await fetch(base + '/api/status', { headers: { cookie } })).json();
    assert.deepEqual(status.telegramInstruments, ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
    assert.match(status.paperTrading.banner, /app-only research\/paper/);
    assert.equal(status.paperTrading.startDate, '2026-12-28');
    assert.equal(status.paperTrading.goldAppResolved, 1);
    assert.equal(status.paperTrading.cryptoTelegramResolved, 0);
    const stats = await (await fetch(base + '/api/stats', { headers: { cookie } })).json();
    assert.equal(stats.groups.goldApp.totalR, 2);
    assert.equal(stats.groups.majorsResearch.totalR, -1);
    const home = await (await fetch(base + '/')).text();
    assert.match(home, /Paper trading focus: Crypto signals to Telegram/);
    assert.match(home, /not sent to Telegram/);
  } finally { app.server.close(); }
});
