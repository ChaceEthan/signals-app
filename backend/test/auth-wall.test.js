'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const read = f => fs.readFileSync(path.join(__dirname, '../../frontend', f), 'utf8');

test('auth wall: logged out gets landing only and every data API is 401', async () => {
  const store = createStore(':memory:');
  store.data.signals.push({ id: 's1', symbol: 'USD/JPY', direction: 'BUY', entry: 162.802, status: 'active' });
  const app = createApp({ store, env: {} });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    for (const p of ['/api/signals', '/api/history', '/api/history/s1/events',
      '/api/insights', '/api/calendar', '/api/sessions', '/api/instruments',
      '/api/scan-runs', '/api/stats', '/api/journal', '/api/tools/research',
      '/api/tools/scanner', '/api/tools/portfolio-risk']) {
      const res = await fetch(base + p);
      assert.equal(res.status, 401, p);
      assert.ok(!(await res.text()).includes('162.802'), p + ' must not leak entry');
    }
    const calc = await fetch(base + '/api/tools/position-size', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(calc.status, 401);
    const health = await (await fetch(base + '/api/health')).json();
    assert.deepEqual(Object.keys(health).sort(), ['authRequired', 'ok', 'paper', 'service', 'time']);
    const status = await (await fetch(base + '/api/status')).json();
    assert.equal(status.authRequired, true);
    assert.equal(status.symbols, undefined);
    assert.equal(status.paperTrading, undefined);
    assert.ok(!JSON.stringify(status).includes('USD/JPY'));
    // Keep-awake change detection: hash only, no signal detail/counts.
    assert.match(status.signalChangeHash, /^[0-9a-f]{64}$/);
    for (const leak of ['USD/JPY', 'BUY', '162.802', 's1', 'active']) {
      assert.ok(!JSON.stringify(status).includes(leak), 'status must not leak ' + leak);
    }
    const again = await (await fetch(base + '/api/status')).json();
    assert.equal(again.signalChangeHash, status.signalChangeHash, 'stable when unchanged');
    store.data.signals[0].tp1HitAt = new Date().toISOString();
    const milestone = await (await fetch(base + '/api/status')).json();
    assert.notEqual(milestone.signalChangeHash, status.signalChangeHash, 'TP1 milestone changes hash');
    store.data.signals[0].status = 'closed';
    store.data.signals[0].resolvedAt = new Date().toISOString();
    const closed = await (await fetch(base + '/api/status')).json();
    assert.notEqual(closed.signalChangeHash, milestone.signalChangeHash, 'close changes hash');
    store.data.signals.push({ id: 's2', symbol: 'EUR/USD', direction: 'SELL', entry: 1.1, status: 'active' });
    const added = await (await fetch(base + '/api/status')).json();
    assert.notEqual(added.signalChangeHash, closed.signalChangeHash, 'new signal changes hash');
    assert.ok(!JSON.stringify(added).includes('EUR/USD'));

    // Register -> full app APIs open; logout -> wall again.
    const signup = await fetch(base + '/api/auth/signup', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'wall@b.rw', password: 'password123' }),
    });
    assert.equal(signup.status, 201);
    const cookie = signup.headers.get('set-cookie');
    assert.equal((await fetch(base + '/api/history', { headers: { cookie } })).status, 200);
    assert.equal((await fetch(base + '/api/insights', { headers: { cookie } })).status, 200);
    const full = await (await fetch(base + '/api/status', { headers: { cookie } })).json();
    assert.ok(Array.isArray(full.symbols));
    await fetch(base + '/api/auth/logout', { method: 'POST', headers: { cookie } });
    assert.equal((await fetch(base + '/api/history', { headers: { cookie } })).status, 401);
  } finally { app.server.close(); }
});

test('auth wall UI: landing first, no protected fetch before login, logout clears', () => {
  const html = read('index.html');
  const app = read('app.js');
  const redesign = read('redesign.js');
  const css = read('redesign.css');
  const sw = read('sw.js');
  assert.match(html, /<body class="auth-locked boot-checking">/);
  assert.match(html, /id="authWall"/);
  assert.match(html, /Welcome to ForexWise Signals/);
  assert.match(html, /Risk disclosure/);
  assert.match(css, /body\.auth-locked main/);
  assert.match(app, /function showAuthWall\(\)/);
  assert.match(app, /function clearRenderedData\(\)/);
  assert.match(app, /clearCaches\(\)/);
  assert.match(app, /signals:logout/);
  // Protected loaders run only from loadProtectedData (after login).
  assert.doesNotMatch(app, /^loadHistory\(\);/m);
  assert.doesNotMatch(app, /^loadInsights\(\);/m);
  assert.doesNotMatch(redesign, /^\s+loadHome\(\);/m);
  assert.match(redesign, /signals:login', loadHome/);
  assert.match(redesign, /historyCache = \[\]/);
  // English only on the landing/app shell.
  assert.doesNotMatch(html, /Isoko|ifite|Kinyarwanda/);
  assert.match(sw, /signals-app-v49/);
});
