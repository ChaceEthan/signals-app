'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, statsFrom } = require('../src/app');
const { createStore } = require('../src/store');

function candles(drift, start = 100) {
  const out = []; let p = start;
  for (let i = 0; i < 300; i++) {
    const o = p; const c = p + drift + Math.sin(i / 5) * 0.6;
    out.push({
      openTime: Date.now() - (300 - i) * 3600000, closeTime: Date.now() - (299 - i) * 3600000 - 1,
      open: o, high: Math.max(o, c) + 0.12, low: Math.min(o, c) - 0.12, close: c, volume: 1,
    });
    p = c;
  }
  return out;
}

async function withServer(fn, priceImpl = async () => 100) {
  process.env.ADMIN_TOKEN = 'test-admin-token';
  process.env.ADMIN_EMAILS='a@b.rw';
  const telegramSent = [];
  process.env.ADMIN_EMAILS='a@b.rw';
  const app = createApp({
    store: createStore(':memory:'),
    fetchCandlesImpl: async (symbol, interval) => candles(interval === '4h' ? 1.2 : 0.35),
    fetchPriceImpl: priceImpl,
    sendTelegramImpl: async text => { telegramSent.push(text); return { sent: false, reason: 'not_configured' }; },
  });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try { await fn(base, app, telegramSent); } finally { app.server.close(); }
}

test('stats include losses (v2 closed + legacy statuses)', () => {
  const s = statsFrom([
    { status: 'closed', resultR: 2.1 }, { status: 'closed', resultR: -1 },
    { status: 'tp1_hit', resultR: 1.5 }, { status: 'sl_hit', resultR: -1 }, { status: 'active' },
  ]);
  assert.equal(s.wins, 2); assert.equal(s.losses, 2); assert.equal(s.winRate, 50);
  assert.equal(s.totalR, 1.6);
});

test('auth wall: every data API requires login; scan needs admin token', async () => {
  await withServer(async (base) => {
    for (const path of ['/api/history', '/api/stats', '/api/insights', '/api/calendar', '/api/instruments', '/api/sessions', '/api/scan-runs', '/api/tools/research']) {
      assert.equal((await fetch(base + path)).status, 401, path);
    }
    const status = await (await fetch(base + '/api/status')).json();
    assert.equal(status.authRequired, true);
    assert.equal(status.symbols, undefined);
    assert.equal(status.paperTrading, undefined);
    assert.equal((await fetch(base + '/api/signals')).status, 401);
    assert.equal((await fetch(base + '/api/scan', { method: 'POST' })).status, 403);

    const signup = await fetch(base + '/api/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@b.rw', password: 'password123' }) });
    assert.equal(signup.status, 201);
    const cookie = signup.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/);

    const scan = await fetch(base + '/api/scan', { method: 'POST', headers: { 'x-admin-token': 'test-admin-token', cookie } });
    assert.equal(scan.status, 200);
    const scanBody = await scan.json();
    assert.equal(scanBody.results.length, 3);
    assert.ok(scanBody.results.every(r => r.direction === 'BUY'), JSON.stringify(scanBody.results.map(r => [r.direction, r.score, r.indicators.adx])));

    const signals = await fetch(base + '/api/signals', { headers: { cookie } });
    assert.equal(signals.status, 200);
    const body = await signals.json();
    // PR-B: latest includes every enabled instrument; forex/metals without
    // a Twelve Data key (or on a weekend) show DATA_UNAVAILABLE /
    // MARKET_CLOSED instead of vanishing or pretending NO_TRADE.
    assert.equal(body.latest.length, 11);
    assert.equal(body.latest.filter(r => r.approvedSignal).length, 3);
    assert.ok(body.latest.filter(r => !r.approvedSignal)
      .every(r => ['DATA_UNAVAILABLE', 'MARKET_CLOSED'].includes(r.status) && r.entry === null));
    assert.equal(body.active.length, 3);

    // Second scan must dedupe (active signal per symbol+direction), not spam.
    const scan2 = await (await fetch(base + '/api/scan', { method: 'POST', headers: { 'x-admin-token': 'test-admin-token', cookie } })).json();
    assert.ok(scan2.results.every(r => r.signalCreated === false));

    const badLogin = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@b.rw', password: 'wrong-password' }) });
    assert.equal(badLogin.status, 401);
  });
});

test('trailing stop closes a trade and records resultR (win or loss)', async () => {
  let price = 100;
  await withServer(async (base, app) => {
    const _su=await fetch(base+'/api/auth/signup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'a@b.rw',password:'password123'})}); const cookie=_su.headers.get('set-cookie');
    await fetch(base + '/api/scan', { method: 'POST', headers: { 'x-admin-token': 'test-admin-token', cookie } });
    assert.equal(app.store.data.signals.filter(s => s.status === 'active').length, 3);
    price = 1; // crash through every trailing stop
    const resolved = await app.resolveActive();
    assert.equal(resolved.length, 3);
    assert.ok(resolved.every(s => s.status === 'closed' && s.outcome === 'trailing_stop' && s.resultR < 0));
  }, async () => price);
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
