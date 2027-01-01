'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const {
  generateVapidKeys, pushConfig, encryptPayload, vapidAuthorization,
  validateSubscription, formatPushNotification, pushCategory, b64url, fromB64url,
} = require('../src/push');
const { emailConfig } = require('../src/email');
const read = f => fs.readFileSync(path.join(__dirname, '../../', f), 'utf8');

function fakeSubscription() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    ecdh,
    subscription: {
      endpoint: 'https://push.example.com/send/abc123',
      keys: {
        p256dh: b64url(ecdh.getPublicKey()),
        auth: b64url(crypto.randomBytes(16)),
      },
    },
  };
}

test('push: VAPID keys, config honesty, subscription validation', () => {
  const keys = generateVapidKeys();
  assert.equal(fromB64url(keys.publicKey).length, 65);
  assert.equal(fromB64url(keys.privateKey).length, 32);
  assert.equal(pushConfig({}).configured, false);
  assert.equal(pushConfig({}).publicKey, null);
  const cfg = pushConfig({
    VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey,
    VAPID_SUBJECT: 'mailto:owner@example.com',
  });
  assert.equal(cfg.configured, true);
  assert.equal(pushConfig({
    VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey,
    VAPID_SUBJECT: 'not-a-subject',
  }).configured, false);

  const { subscription } = fakeSubscription();
  assert.deepEqual(validateSubscription(subscription), subscription);
  assert.equal(validateSubscription({ ...subscription, endpoint: 'http://push.example.com/x' }), null);
  assert.equal(validateSubscription({ endpoint: subscription.endpoint, keys: { p256dh: 'AA', auth: 'AA' } }), null);
  assert.equal(validateSubscription(null), null);
});

test('push: aes128gcm payload decrypts back (RFC 8291 receiver side)', () => {
  const { ecdh, subscription } = fakeSubscription();
  const payload = JSON.stringify({ title: 't', body: 'hello push' });
  const body = encryptPayload(subscription, payload);
  // Receiver: parse header salt|rs|idlen|as_public, ECDH, HKDF, decrypt.
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  assert.equal(rs, 4096);
  const secret = ecdh.computeSecret(asPublic);
  const extract = (s, ikm) => crypto.createHmac('sha256', s).update(ikm).digest();
  const expand = (prk, info, len) => {
    const out = []; let t = Buffer.alloc(0);
    for (let i = 1; Buffer.concat(out).length < len; i++) {
      t = crypto.createHmac('sha256', prk).update(Buffer.concat([t, info, Buffer.from([i])])).digest();
      out.push(t);
    }
    return Buffer.concat(out).subarray(0, len);
  };
  const uaPublic = fromB64url(subscription.keys.p256dh);
  const prkKey = extract(fromB64url(subscription.keys.auth), secret);
  const ikm = expand(prkKey, Buffer.concat([
    Buffer.from('WebPush: info\0'), uaPublic, asPublic,
  ]), 32);
  const prk = extract(salt, ikm);
  const cek = expand(prk, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = expand(prk, Buffer.from('Content-Encoding: nonce\0'), 12);
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final(),
  ]);
  assert.equal(plain[plain.length - 1], 2, 'final-record delimiter');
  assert.equal(plain.subarray(0, plain.length - 1).toString(), payload);
});

test('push: VAPID JWT verifies with the public key', () => {
  const keys = generateVapidKeys();
  const auth = vapidAuthorization('https://push.example.com/send/x', {
    ...keys, subject: 'mailto:owner@example.com',
  });
  const m = auth.match(/^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=(.+)$/);
  assert.ok(m, auth);
  assert.equal(m[2], keys.publicKey);
  const [h, c, sig] = m[1].split('.');
  const claims = JSON.parse(fromB64url(c).toString());
  assert.equal(claims.aud, 'https://push.example.com');
  assert.equal(claims.sub, 'mailto:owner@example.com');
  assert.ok(claims.exp > Date.now() / 1000);
  const pub = fromB64url(keys.publicKey);
  const keyObj = crypto.createPublicKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33, 65)) },
  });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${c}`),
    { key: keyObj, dsaEncoding: 'ieee-p1363' }, fromB64url(sig)));
});

test('push: notification copy per kind, risk line kept, categories', () => {
  const sig = {
    id: 's1', symbol: 'BTCUSDT', direction: 'BUY', entry: 51128.1,
    stopLoss: 50076.55, takeProfit1: 52705.43, takeProfit2: 53756.99, resultR: -1.74,
  };
  assert.match(formatPushNotification('signal', sig).title, /BTCUSDT BUY/);
  assert.match(formatPushNotification('signal', sig).body, /Trading involves risk/);
  assert.match(formatPushNotification('tp1', sig).title, /TP1 done/);
  assert.match(formatPushNotification('tp2', sig).title, /TP2 done/);
  assert.match(formatPushNotification('sl', sig).body, /-1\.74R/);
  assert.match(formatPushNotification('expired', sig).title, /expired/);
  assert.equal(pushCategory('signal'), 'pushNewSignals');
  assert.equal(pushCategory('tp2'), 'pushTpUpdates');
  assert.equal(pushCategory('sl'), 'pushSlExpired');
  assert.equal(pushCategory('expired'), 'pushSlExpired');
});

async function startApp(opts) {
  const app = createApp(opts);
  await new Promise(r => app.server.listen(0, r));
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}
async function signup(base, email) {
  const res = await fetch(base + '/api/auth/signup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123' }),
  });
  assert.equal(res.status, 201);
  return res.headers.get('set-cookie').split(';')[0];
}

test('push api: unconfigured is honest; configured subscribe/notify/prune/prefs', async () => {
  // Unconfigured: config says so, subscribe 503, no fake success.
  {
    const { app, base } = await startApp({ store: createStore(':memory:'), env: {} });
    try {
      const cookie = await signup(base, 'push@b.rw');
      const cfg = await (await fetch(base + '/api/push/config', { headers: { cookie } })).json();
      assert.equal(cfg.configured, false);
      assert.equal(cfg.publicKey, null);
      assert.match(cfg.note, /not configured/);
      const { subscription } = fakeSubscription();
      const res = await fetch(base + '/api/push/subscribe', {
        method: 'POST', headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ subscription }),
      });
      assert.equal(res.status, 503);
      // Auth wall: logged-out push APIs are 401.
      assert.equal((await fetch(base + '/api/push/config')).status, 401);
    } finally { app.server.close(); }
  }

  const keys = generateVapidKeys();
  const sent = [];
  let deadNext = false;
  const env = {
    VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey,
    VAPID_SUBJECT: 'mailto:owner@example.com',
  };
  const { app, base } = await startApp({
    store: createStore(':memory:'), env,
    sendPushImpl: async (sub, payload) => {
      sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
      return deadNext ? { status: 410, dead: true } : { status: 201, dead: false };
    },
  });
  try {
    const cookie = await signup(base, 'push2@b.rw');
    const cfg = await (await fetch(base + '/api/push/config', { headers: { cookie } })).json();
    assert.equal(cfg.configured, true);
    assert.equal(cfg.publicKey, keys.publicKey);
    assert.equal(cfg.subscriptionCount, 0);

    const { subscription } = fakeSubscription();
    const sub = await fetch(base + '/api/push/subscribe', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ subscription }),
    });
    assert.equal(sub.status, 201);
    assert.equal((await sub.json()).subscriptionCount, 1);

    const sig = {
      id: 'sig1', symbol: 'EUR/USD', direction: 'SELL', entry: 1.06687,
      stopLoss: 1.07, takeProfit1: 1.06252, takeProfit2: 1.05963,
    };
    let r = await app.notifyPush('signal', sig);
    assert.deepEqual([r.sent, r.pruned], [1, 0]);
    assert.match(sent[0].payload.title, /EUR\/USD SELL/);

    // Category pref off -> TP update not sent; other categories still send.
    await fetch(base + '/api/tools/preferences', {
      method: 'PUT', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ pushTpUpdates: false }),
    });
    r = await app.notifyPush('tp1', sig);
    assert.equal(r.sent, 0);
    r = await app.notifyPush('sl', { ...sig, resultR: -1.02 });
    assert.equal(r.sent, 1);

    // Same transition again: persisted dedupe -> no second push.
    r = await app.notifyPush('signal', sig);
    assert.equal(r.sent, 0);
    // Dead subscription (410) is pruned (new signal, so not deduped).
    deadNext = true;
    r = await app.notifyPush('signal', { ...sig, id: 'sig2' });
    assert.deepEqual([r.sent, r.pruned], [0, 1]);
    const cfg2 = await (await fetch(base + '/api/push/config', { headers: { cookie } })).json();
    assert.equal(cfg2.subscriptionCount, 0);

    // Test endpoint with no subscription is honest, not fake-sent.
    const testRes = await fetch(base + '/api/push/test', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{}',
    });
    assert.equal(testRes.status, 400);
  } finally { app.server.close(); }
});

test('email reset: unconfigured honest + enumeration-safe', async () => {
  assert.equal(emailConfig({}).configured, false);
  const { app, base } = await startApp({ store: createStore(':memory:'), env: {} });
  try {
    await signup(base, 'real@b.rw');
    const bodies = [];
    for (const email of ['real@b.rw', 'ghost@b.rw', 'not-an-email']) {
      const res = await fetch(base + '/api/auth/forgot-password', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      assert.equal(res.status, 200);
      bodies.push(await res.json());
    }
    assert.deepEqual(bodies[0], bodies[1]);
    assert.deepEqual(bodies[1], bodies[2]);
    assert.equal(bodies[0].emailConfigured, false);
    assert.match(bodies[0].message, /not configured yet/);
  } finally { app.server.close(); }
});

test('email reset: configured flow, single-use, sessions invalidated, expiry', async () => {
  const mails = [];
  let now = Date.now();
  const env = {
    RESEND_API_KEY: 'test-key', EMAIL_FROM: 'ForexWise <no-reply@example.com>',
    APP_BASE_URL: 'https://app.example.com',
  };
  const { app, base } = await startApp({
    store: createStore(':memory:'), env, nowFn: () => now,
    sendEmailImpl: async mail => { mails.push(mail); return { sent: true }; },
  });
  try {
    const cookie = await signup(base, 'reset@b.rw');
    // Existing vs non-existing: identical response, mail only for real user.
    const r1 = await (await fetch(base + '/api/auth/forgot-password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'reset@b.rw' }),
    })).json();
    const r2 = await (await fetch(base + '/api/auth/forgot-password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ghost@b.rw' }),
    })).json();
    assert.deepEqual(r1, r2);
    assert.equal(r1.emailConfigured, true);
    assert.equal(mails.length, 1);
    assert.equal(mails[0].to, 'reset@b.rw');
    const token = new URL(mails[0].text.match(/https:\/\/\S+/)[0]).searchParams.get('token');
    assert.ok(token);
    // Raw token is never stored.
    assert.ok(!JSON.stringify(app.store.data.passwordResetTokens).includes(token));

    const reset = await fetch(base + '/api/auth/reset-password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, newPassword: 'newpassword456' }),
    });
    assert.equal(reset.status, 200);
    // Single-use: second attempt fails.
    const again = await fetch(base + '/api/auth/reset-password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, newPassword: 'anotherpass789' }),
    });
    assert.equal(again.status, 400);
    // Old session invalidated; new password logs in, old does not.
    const me = await (await fetch(base + '/api/me', { headers: { cookie } })).json();
    assert.equal(me.user, null);
    const login = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'reset@b.rw', password: 'newpassword456' }),
    });
    assert.equal(login.status, 200);

    // Expired token (issued, then clock +2h) is rejected.
    await fetch(base + '/api/auth/forgot-password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'reset@b.rw' }),
    });
    const token2 = new URL(mails[1].text.match(/https:\/\/\S+/)[0]).searchParams.get('token');
    now += 2 * 3600 * 1000;
    const expired = await fetch(base + '/api/auth/reset-password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: token2, newPassword: 'whateverpass1' }),
    });
    assert.equal(expired.status, 400);
  } finally { app.server.close(); }
});

test('frontend: SW push handlers, Settings real toggle, forgot + reset page', async () => {
  const sw = read('frontend/sw.js');
  assert.match(sw, /signals-app-v53/);
  assert.match(sw, /addEventListener\('push'/);
  assert.match(sw, /notificationclick/);
  assert.match(sw, /showNotification/);
  const redesign = read('frontend/redesign.js');
  assert.match(redesign, /pushManager\.subscribe/);
  assert.match(redesign, /\/api\/push\/config/);
  assert.match(redesign, /data-push-cat/);
  assert.ok(!redesign.includes('background push needs a push server (not built yet)'));
  assert.match(read('frontend/index.html'), /forgotBtn/);
  assert.match(read('frontend/app.js'), /forgot-password/);

  const { app, base } = await startApp({ store: createStore(':memory:'), env: {} });
  try {
    const page = await fetch(base + '/reset-password?token=abc');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Choose a new password/);
  } finally { app.server.close(); }
});
