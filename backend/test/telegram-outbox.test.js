'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { sendTelegram } = require('../src/telegram');

const T0 = Date.parse('2026-12-28T17:12:00Z');

function makeApp(store, sent, nowRef) {
  return createApp({
    store,
    env: { TELEGRAM_BOT_TOKEN: 'test-token', TELEGRAM_CHAT_ID: '@KIGALIFOREXSIGNALS' },
    nowFn: () => nowRef.now,
    sendTelegramImpl: async text => { sent.push(text); return { sent: true }; },
  });
}

test('pending parked as telegram_not_configured flushes once configured, no duplicates', async () => {
  const store = createStore(':memory:');
  const { entry } = await store.enqueueTelegram({
    dedupeKey: 'signal:s1', kind: 'signal', signalId: 's1', text: 'EUR/USD SELL', now: T0,
  });
  // First deploy without Telegram env: parked with 1h backoff.
  await store.markTelegramFailed(entry.id, 'telegram_not_configured', {
    now: T0, maxAttempts: Number.MAX_SAFE_INTEGER, retryDelayMs: 3600000,
  });
  assert.equal((await store.listPendingTelegram(T0 + 600000)).length, 0, 'backoff not due');
  assert.equal(
    (await store.listPendingTelegram(T0 + 600000, { includeNotConfigured: true })).length, 1,
    'configured flush includes not-configured-parked entries',
  );

  const sent = [];
  const nowRef = { now: T0 + 10 * 60000 }; // redeploy 10m later, env now set
  const app = makeApp(store, sent, nowRef);
  await app.flushTelegramOutbox();
  assert.deepEqual(sent, ['EUR/USD SELL']);
  assert.deepEqual(await store.telegramOutboxCounts(), { pending: 0, sent: 1, failed: 0, suppressed: 0 });

  await app.flushTelegramOutbox();
  assert.equal(sent.length, 1, 'second flush must not resend');
  app.server.close();
});

test('stale signal is expired, not sent late as a fresh entry', async () => {
  const store = createStore(':memory:');
  await store.enqueueTelegram({
    dedupeKey: 'signal:old', kind: 'signal', signalId: 'old', text: 'XAU/USD SELL', now: T0,
  });
  const sent = [];
  const nowRef = { now: T0 + 61 * 60000 }; // > 30m default max age
  const app = makeApp(store, sent, nowRef);
  await app.flushTelegramOutbox();
  assert.equal(sent.length, 0, 'stale entry must not be posted');
  assert.deepEqual(await store.telegramOutboxCounts(), { pending: 0, sent: 0, failed: 1, suppressed: 0 });
  const [entry] = store.data.telegramOutbox;
  assert.match(entry.lastError, /stale_signal_not_sent/);
  app.server.close();
});

test('resolution messages still send even when old (history, not an entry)', async () => {
  const store = createStore(':memory:');
  await store.enqueueTelegram({
    dedupeKey: 'resolution:r1', kind: 'resolution', signalId: 'r1', text: 'closed -1R', now: T0,
  });
  const sent = [];
  const nowRef = { now: T0 + 3 * 3600000 };
  const app = makeApp(store, sent, nowRef);
  await app.flushTelegramOutbox();
  assert.deepEqual(sent, ['closed -1R']);
  app.server.close();
});

test('sendTelegram surfaces Telegram description and trims env whitespace', async () => {
  let called = null;
  const fakeFetch = async (url, opts) => {
    called = { url, body: JSON.parse(opts.body) };
    return { ok: false, status: 400, json: async () => ({ description: 'Bad Request: chat not found' }) };
  };
  await assert.rejects(
    sendTelegram('hi', { token: ' TESTTOKEN ', chatId: ' @KIGALIFOREXSIGNALS ', fetchImpl: fakeFetch }),
    /HTTP 400: Bad Request: chat not found/,
  );
  assert.equal(called.body.chat_id, '@KIGALIFOREXSIGNALS');
  assert.match(called.url, /botTESTTOKEN\//);
});
