const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = f => fs.readFileSync(path.join(__dirname, '../../frontend', f), 'utf8');

test('boot splash: splash first, Login only after /api/me says unauthenticated, SW v47', () => {
  const html = read('index.html'), app = read('app.js'), css = read('redesign.css');
  assert.match(html, /<body class="auth-locked boot-checking">/);
  assert.match(html, /id="bootSplash"/);
  assert.match(html, /id="bootRetry" class="hidden"/);
  assert.ok(html.indexOf('id="bootSplash"') < html.indexOf('id="authWall"'), 'splash before auth wall');
  // While boot-checking, auth wall + app chrome are hidden; only splash shows.
  assert.match(css, /body\.boot-checking #authWall/);
  assert.match(css, /body\.boot-checking #bootSplash \{[^}]*display: flex/);
  assert.match(css, /#bootSplash \{ display: none; \}/);
  // Boot network failure -> retry splash, not Login; session confirmed -> endBoot.
  assert.match(app, /if \(!bootResolved\) \{ showBootRetry\(\); return null; \}/);
  assert.match(app, /document\.body\.classList\.add\('authed'\);\s*\n\s*endBoot\(\);/);
  assert.match(app, /function showAuthWall\(\) \{\s*\n\s*endBoot\(\);/);
  assert.doesNotMatch(app, /refreshAuth\(\)\.catch\(\(\) => showAuthWall\(\)\)/);
  assert.match(read('sw.js'), /signals-app-v52/);
});

test('boot states DOM simulation: checking -> retry -> resolved hides splash', () => {
  const app = read('app.js');
  const seg = app.slice(app.indexOf('let bootResolved'), app.indexOf('function showAuthWall()'));
  const classes = new Set(['auth-locked', 'boot-checking']);
  const els = {
    bootMsg: { textContent: 'Loading…' },
    bootRetry: { _l: null, classList: { _s: new Set(['hidden']),
      add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
      addEventListener(ev, fn) { this._l = fn; } },
  };
  let refreshCalls = 0;
  const ctx = {
    $: id => els[id] || null,
    document: { body: { classList: {
      add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) } } },
    refreshAuth: () => { refreshCalls++; return Promise.resolve(null); },
  };
  vm.createContext(ctx);
  vm.runInContext(seg, ctx);
  // Boot: splash state, auth wall hidden by CSS class.
  assert.ok(classes.has('boot-checking'));
  // Network failure during boot: retry shown, still boot-checking (no Login).
  ctx.showBootRetry();
  assert.ok(classes.has('boot-checking'));
  assert.equal(els.bootRetry.classList.contains('hidden'), false);
  assert.match(els.bootMsg.textContent, /login is not lost/);
  // Retry tap re-runs the session check.
  els.bootRetry._l();
  assert.equal(refreshCalls, 1);
  // Session resolved (either way): splash ends.
  ctx.endBoot();
  assert.equal(classes.has('boot-checking'), false);
});
