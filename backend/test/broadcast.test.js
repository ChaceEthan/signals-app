'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { generateVapidKeys } = require('../src/push');
const { validateBroadcast, looksLikeSignal } = require('../src/broadcast');
const read = f => fs.readFileSync(path.join(__dirname, '../../', f), 'utf8');

test('broadcast validation: lengths, in-app link only, signal-like flag', () => {
  assert.equal(validateBroadcast({ title: 'Hi', message: 'New lesson' }).ok, true);
  assert.equal(validateBroadcast({ title: '', message: 'x' }).ok, false);
  assert.equal(validateBroadcast({ title: 'x'.repeat(81), message: 'x' }).ok, false);
  assert.equal(validateBroadcast({ title: 'x', message: 'x'.repeat(241) }).ok, false);
  assert.equal(validateBroadcast({ title: 'x', message: 'y', link: '/learn' }).ok, true);
  assert.equal(validateBroadcast({ title: 'x', message: 'y', link: 'https://evil.example' }).ok, false);
  assert.equal(validateBroadcast({ title: 'x', message: 'y', link: '//evil.example' }).ok, false);
  assert.equal(looksLikeSignal('BUY EUR/USD now', 'entry 1.0850'), true);
  assert.equal(looksLikeSignal('Guaranteed profit', 'join now'), true);
  assert.equal(looksLikeSignal('New lesson', 'Learn risk management today'), false);
});

async function withServer(fn) {
  const keys = generateVapidKeys();
  const store = createStore(':memory:');
  const sentTo = [];
  const app = createApp({
    store,
    env: {
      ADMIN_TOKEN: 'test-admin-token', ADMIN_EMAILS: 'admin@example.com',
      VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey,
      VAPID_SUBJECT: 'mailto:owner@example.com',
    },
    sendPushImpl: async sub => {
      sentTo.push(sub.endpoint);
      return sub.endpoint.includes('dead') ? { dead: true, status: 410 } : { status: 201 };
    },
  });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try { const _su=await fetch(base+'/api/auth/signup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'admin@example.com',password:'password123'})}); admin.cookie=_su.headers.get('set-cookie'); await fn({ base, store, sentTo }); }
  finally { await new Promise(r => app.server.close(r)); }
}
const admin = { 'content-type': 'application/json', 'x-admin-token': 'test-admin-token' };

test('broadcast: admin gate, counts, send+prune+audit, 10/hour limit ignoring failed', async () => {
  await withServer(async ({ base, store, sentTo }) => {
    // 0-device / all-failed attempts never consume the hourly limit.
    for (let i = 0; i < 12; i++) {
      await store.addBroadcastLog({ title: `Failed ${i}`, message: 'x', devices: i % 2 ? 2 : 0, sent: 0, failed: i % 2 ? 2 : 0, pruned: 0 });
    }
    await store.addPushSubscription('u1', { endpoint: 'https://push.example/a', keys: { p256dh: 'x', auth: 'y' } });
    await store.addPushSubscription('u2', { endpoint: 'https://push.example/dead', keys: { p256dh: 'x', auth: 'y' } });

    let res = await fetch(`${base}/api/admin/broadcast`);
    assert.equal(res.status, 403);
    res = await fetch(`${base}/api/admin/broadcast`, { headers: admin });
    let data = await res.json();
    assert.equal(data.devices, 2);
    assert.equal(data.subscribers, 2);

    // No confirm -> refused, nothing sent.
    res = await fetch(`${base}/api/admin/broadcast`, {
      method: 'POST', headers: admin,
      body: JSON.stringify({ title: 'Hello', message: 'New lesson is live' }),
    });
    assert.equal(res.status, 400);
    assert.equal(sentTo.length, 0);

    // Signal-like -> warning until acknowledged.
    res = await fetch(`${base}/api/admin/broadcast`, {
      method: 'POST', headers: admin,
      body: JSON.stringify({ title: 'BUY EUR/USD', message: 'entry 1.0850', confirm: true }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, 'signal_like_warning');
    assert.equal(sentTo.length, 0);

    res = await fetch(`${base}/api/admin/broadcast`, {
      method: 'POST', headers: admin,
      body: JSON.stringify({ title: 'Hello', message: 'New lesson is live', link: '/learn', confirm: true }),
    });
    data = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual([data.devices, data.sent, data.failed, data.pruned], [2, 1, 0, 1]);
    assert.equal((await store.listPushSubscriptions()).length, 1);
    const log = await store.listBroadcastLog(50);
    assert.equal(log.length, 13); // 12 failed seeds + this send
    assert.equal(log[0].title, 'Hello');

    // 10/hour cap on accepted sends: nine more pass, the eleventh is limited.
    for (let i = 0; i < 9; i++) {
      res = await fetch(`${base}/api/admin/broadcast`, {
        method: 'POST', headers: admin,
        body: JSON.stringify({ title: `Update ${i}`, message: 'News', confirm: true }),
      });
      assert.equal(res.status, 200);
    }
    res = await fetch(`${base}/api/admin/broadcast`, {
      method: 'POST', headers: admin,
      body: JSON.stringify({ title: 'One too many', message: 'News', confirm: true }),
    });
    assert.equal(res.status, 429);
    const limited = await res.json();
    assert.match(limited.error, /Broadcast limit reached \(10 per hour\)\. Try again at .* CAT\./);
    assert.ok(limited.retryAt && limited.retryAfterSeconds > 0);
    assert.ok(res.headers.get('retry-after'));
  });
});

test('frontend: broadcast form, preview, instant send no dialog, SW v42', () => {
  const html = read('frontend/index.html');
  const js = read('frontend/app.js');
  assert.match(html, /Broadcast notification \(owner only\)/);
  assert.match(html, /id="broadcastTitle"/);
  assert.match(js, /broadcastPreviewUpdate/);
  assert.match(js, /confirm: true/);
  assert.doesNotMatch(js, /window\.confirm\(`Send this announcement/);
  assert.doesNotMatch(js, /cancelled the confirmation/);
  assert.match(js, /tapping Send broadcast sends immediately/);
  assert.match(read('frontend/index.html'), /sends immediately, no confirmation step/);
  assert.match(read('frontend/index.html'), /Max 10 per hour/);
  assert.match(js, /timeZone: 'Africa\/Kigali'/); // recent log in CAT, not UTC
  assert.match(read('frontend/sw.js'), /signals-app-v42/);
});

test('frontend regression: broadcast wired at top level, result area, plain errors', () => {
  const html = read('frontend/index.html');
  const js = read('frontend/app.js');
  // Wiring must not be nested inside the clear-filter onclick again:
  // that handler closes before the broadcast block starts.
  const clearAt = js.indexOf("clearMarketFilter");
  const broadcastAt = js.indexOf("Admin broadcast: preview");
  assert.ok(clearAt > -1 && broadcastAt > clearAt);
  assert.match(js.slice(clearAt, broadcastAt), /renderMarkets\(\); \};\n\}/);
  assert.doesNotMatch(js.slice(broadcastAt), /renderMarkets\(\); \};\n\}/);
  assert.match(html, /id="broadcastMsg" class="broadcastResult"/);
  assert.match(html, /First enter your admin token at the very top/);
  assert.match(js, /Enter your admin token first/);
  assert.match(js, /Wrong admin token/);
  assert.match(js, /0 subscribers/);
  assert.match(js, /exact retry time in CAT/);
  assert.match(js, /Sending broadcast…/);
  assert.match(js, /Accepted by the push service/);
  assert.match(read('frontend/styles.css'), /\.broadcastResult\.ok/);
});
