'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');

async function withApp(fn, { sendImpl, nowFn } = {}) {
  const store = createStore(':memory:');
  const app = createApp({
    store,
    env: {
      ADMIN_TOKEN: 'test-admin-token', ADMIN_EMAILS: 'admin@example.com',
      TELEGRAM_BOT_TOKEN: 'fake-bot-token-for-tests',
      TELEGRAM_CHAT_ID: '@TESTCHANNEL',
    },
    sendTelegramImpl: sendImpl || (async () => ({ sent: true })),
    ...(nowFn ? { nowFn } : {}),
  });
  await app.init();
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try { const _su=await fetch(base+'/api/auth/signup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'admin@example.com',password:'password123'})}); admin.cookie=_su.headers.get('set-cookie'); await fn(base, app, store); } finally { app.server.close(); }
}
const admin = { 'content-type': 'application/json', 'x-admin-token': 'test-admin-token' };
const post = (base, headers = admin) => fetch(`${base}/api/admin/telegram-test`, {
  method: 'POST', headers, body: '{}',
});

test('telegram test: auth required (401 no/wrong token, nothing sent)', async () => {
  let calls = 0;
  await withApp(async (base) => {
    assert.equal((await post(base, { 'content-type': 'application/json' })).status, 403);
    assert.equal((await post(base, { 'content-type': 'application/json', 'x-admin-token': 'wrong' })).status, 403);
    assert.equal(calls, 0);
  }, { sendImpl: async () => { calls += 1; return { sent: true }; } });
});

test('telegram test: success sends one labelled message via outbox, recorded sent', async () => {
  const sent = [];
  await withApp(async (base, app, store) => {
    const res = await post(base);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.sent, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0], 'SYSTEM TEST — NOT A TRADING SIGNAL.');
    const entry = store.data.telegramOutbox.find(o => o.id === body.outboxId);
    assert.equal(entry.kind, 'test');
    assert.equal(entry.signalId, null);
    assert.equal(entry.status, 'sent');
    assert.ok(entry.sentAt);
    assert.ok(!JSON.stringify(body).includes('fake-bot-token-for-tests'));
  }, { sendImpl: async (text) => { sent.push(text); return { sent: true }; } });
});

test('telegram test: failure recorded in outbox with Telegram description, no token leaked', async () => {
  await withApp(async (base, app, store) => {
    const res = await post(base);
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.sent, false);
    assert.match(body.error, /chat not found/);
    assert.ok(!JSON.stringify(body).includes('fake-bot-token-for-tests'));
    const entry = store.data.telegramOutbox.find(o => o.id === body.outboxId);
    assert.equal(entry.kind, 'test');
    assert.equal(entry.attempts, 1);
    assert.match(entry.lastError, /chat not found/);
  }, {
    sendImpl: async () => {
      throw new Error('Telegram sendMessage -> HTTP 400: chat not found');
    },
  });
});

test('telegram test: rate limit max 1 per 5 minutes', async () => {
  let calls = 0;
  let now = Date.UTC(2026, 11, 28, 18, 0, 0);
  await withApp(async (base) => {
    assert.equal((await post(base)).status, 200);
    const second = await post(base);
    assert.equal(second.status, 429);
    assert.ok(Number(second.headers.get('retry-after')) > 0);
    assert.equal(calls, 1);
    now += 5 * 60000 + 1000; // after the window it works again
    assert.equal((await post(base)).status, 200);
    assert.equal(calls, 2);
  }, {
    sendImpl: async () => { calls += 1; return { sent: true }; },
    nowFn: () => now,
  });
});
