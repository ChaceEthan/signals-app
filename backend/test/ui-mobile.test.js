'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const css = fs.readFileSync(path.join(root, 'frontend', 'styles.css'), 'utf8');
const app = fs.readFileSync(path.join(root, 'frontend', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'frontend', 'index.html'), 'utf8');
const sw = fs.readFileSync(path.join(root, 'frontend', 'sw.js'), 'utf8');

test('mobile: no horizontal overflow sources remain', () => {
  assert.match(css, /overflow-x:clip/);
  assert.match(css, /\.tabPanel\{grid-template-columns:minmax\(0,1fr\)\}/);
  assert.match(css, /min-width:0;max-width:100%/);
  assert.match(css, /overflow-wrap:anywhere/);
  assert.doesNotMatch(css, /min-width:720px/);
  // Tables stack as label:value cards on phones instead of clipping.
  assert.match(css, /@media\(max-width:700px\)/);
  assert.match(css, /thead\{display:none\}/);
  assert.match(css, /td::before\{content:attr\(data-label\)/);
  assert.match(app, /function labelTables\(\)/);
  assert.match(app, /MutationObserver/);
});

test('prices format per instrument precision, never raw floats', () => {
  const start = app.indexOf('function fmtPrice');
  const end = app.indexOf('let currentUser');
  const fmtPrice = vm.runInNewContext(app.slice(start, end) + '; fmtPrice');
  assert.equal(fmtPrice('EUR/USD', 1.0678841399999999), '1.06788');
  assert.equal(fmtPrice('USD/JPY', 163.1524999), '163.152');
  assert.equal(fmtPrice('XAU/USD', 3542.61), '3,542.61');
  assert.equal(fmtPrice('ETHUSDT', 1539.111), '1,539.11');
  assert.equal(fmtPrice('BTCUSDT', 97000.123456), '97,000.12');
  assert.equal(fmtPrice('EUR/USD', null), '-');
  // Insights must not print raw entry/SL/TP numbers any more.
  assert.doesNotMatch(app, /Entry \$\{esc\((r|s)\.entry\)\}/);
  assert.match(app, /fmtPrice\(r\.symbol, r\.entry\)/);
  assert.match(app, /fmtPrice\(s\.symbol, s\.entry\)/);
});

test('every signal/market card is fully tappable into detail with Back', () => {
  assert.match(app, /class="marketCard[^"]*" data-open-symbol=/);
  assert.match(app, /signalCard" role="button" tabindex="0" data-open-symbol=/);
  assert.match(app, /historyRow" data-open-symbol=/);
  assert.match(app, /linkBtn" data-open-symbol=/); // insights rows
  assert.match(app, /closest\('\[data-open-symbol\]'\)/);
  assert.match(app, /← Back/);
  assert.match(css, /#panel-markets\.detail-open>\*:not\(#marketDetail\)\{display:none\}/);
  assert.match(app, /function closeMarketDetail\(\)/);
  assert.match(app, /detailReturnTab/);
});

test('auth: unauthenticated taps go to login and return to the intent', () => {
  assert.match(app, /function requireAuth\(intent\)/);
  assert.match(app, /pendingIntent = intent/);
  assert.match(app, /function runPendingIntent\(\)/);
  assert.match(app, /runPendingIntent\(\);/); // after successful login
  assert.match(app, /headerLoginBtn/);
  // Personal-tool controls are guarded, not dead ends.
  for (const guard of ["requireAuth({ tab: 'journal' })",
    "requireAuth({ tab: 'more', section: 'guardSection' })",
    "requireAuth({ tab: 'more', section: 'riskSection' })",
    "requireAuth({ tab: 'more', section: 'scannerSection' })",
    "requireAuth({ tab: 'calendar' })"]) {
    assert.ok(app.includes(guard), guard);
  }
  // Export is a real button with a handler, not a nested dead link.
  assert.match(html, /id="exportCsvBtn"/);
  assert.doesNotMatch(html, /<a href="\/api\/journal\/export\.csv"><button/);
  assert.match(app, /exportBtn\.onclick/);
  // Session expiry (401) routes to login too, admin token errors do not.
  assert.match(app, /res\.status === 401 && !path\.startsWith\('\/api\/auth'\)/);
});

test('service worker bumped for the new UI', () => {
  assert.match(sw, /signals-app-v11/);
});
