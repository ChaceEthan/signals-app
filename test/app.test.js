'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, statsFrom } = require('../src/app');
const { createStore } = require('../src/store');

function candles(drift, start = 100) {
  const out = []; let p = start;
  for (let i = 0; i < 200; i++) { const o = p; const c = p + drift + Math.sin(i / 5) * 0.6; out.push({ openTime: i * 900000, open: o, high: Math.max(o, c) + 0.12, low: Math.min(o, c) - 0.12, close: c, volume: 1 }); p = c; }
  return out;
}

async function withServer(fn) {
  process.env.ADMIN_TOKEN = 'test-admin-token';
  const telegramSent = [];
  const app = createApp({
    store: createStore(':memory:'),
    fetchCandlesImpl: async (symbol, interval) => candles(interval === '1h' ? 1.2 : 0.35),
    fetchPriceImpl: async () => 100,
    sendTelegramImpl: async text => { telegramSent.push(text); return { sent: false, reason: 'not_configured' }; },
  });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try { await fn(base, app, telegramSent); } finally { app.server.close(); }
}

test('stats include losses', () => {
  const s = statsFrom([
    { status: 'tp1_hit', resultR: 1.5 }, { status: 'sl_hit', resultR: -1 }, { status: 'active' },
  ]);
  assert.equal(s.wins, 1); assert.equal(s.losses, 1); assert.equal(s.winRate, 50); assert.equal(s.totalR, 0.5);
});

test('auth gate: signals require login; history/stats public; scan needs admin token', async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(base + '/api/history')).status, 200);
    assert.equal((await fetch(base + '/api/stats')).status, 200);
    assert.equal((await fetch(base + '/api/signals')).status, 401);
    assert.equal((await fetch(base + '/api/scan', { method: 'POST' })).status, 401);

    const signup = await fetch(base + '/api/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@b.rw', password: 'password123' }) });
    assert.equal(signup.status, 201);
    const cookie = signup.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/);

    const scan = await fetch(base + '/api/scan', { method: 'POST', headers: { 'x-admin-token': 'test-admin-token' } });
    assert.equal(scan.status, 200);
    const scanBody = await scan.json();
    assert.equal(scanBody.results.length, 3);
    assert.ok(scanBody.results.every(r => r.direction === 'BUY'));

    const signals = await fetch(base + '/api/signals', { headers: { cookie } });
    assert.equal(signals.status, 200);
    const body = await signals.json();
    assert.equal(body.latest.length, 3);
    assert.equal(body.active.length, 3);

    // Second scan must dedupe (active signal per symbol+direction), not spam.
    const scan2 = await (await fetch(base + '/api/scan', { method: 'POST', headers: { 'x-admin-token': 'test-admin-token' } })).json();
    assert.ok(scan2.results.every(r => r.signalCreated === false));

    const badLogin = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@b.rw', password: 'wrong-password' }) });
    assert.equal(badLogin.status, 401);
  });
});

test('landing page and PWA files are served', async () => {
  await withServer(async (base) => {
    const home = await (await fetch(base + '/')).text();
    assert.match(home, /no guaranteed profit/i);
    assert.equal((await fetch(base + '/manifest.webmanifest')).status, 200);
    assert.equal((await fetch(base + '/sw.js')).status, 200);
    assert.equal((await fetch(base + '/../server.js')).status, 404);
  });
});
