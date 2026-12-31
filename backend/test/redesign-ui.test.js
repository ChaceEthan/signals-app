'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '..');
const js = fs.readFileSync(path.join(root, 'frontend', 'redesign.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'frontend', 'redesign.css'), 'utf8');
const html = fs.readFileSync(path.join(root, 'frontend', 'index.html'), 'utf8');
const sw = fs.readFileSync(path.join(root, 'frontend', 'sw.js'), 'utf8');

test('bottom nav Home/Signals/News/Tools, journal reachable via drawer', () => {
  for (const label of ['Home', 'Signals', 'News', 'Tools']) assert.ok(js.includes(label), label);
  assert.match(js, /data-drawer="\$\{k\}"/);
  assert.ok(js.includes("'journal', '📓 Journal'"));
  assert.match(css, /\.tabNav\.nav4\{grid-template-columns:repeat\(4/);
});

test('home stats honest: win rate with sample n, confluence not possibility', () => {
  assert.match(js, /Paper win rate, losses incl\./);
  assert.match(js, /n=' \+ resolved\.length/);
  assert.match(js, /never a win probability/);
  assert.doesNotMatch(js, /Possibility/);
});

test('detail checklist has only the 2 real targets, share and favorite', () => {
  assert.match(js, /2 targets/);
  assert.doesNotMatch(js, /TP 3|TP3/);
  assert.match(js, /Share Signal/);
  assert.match(js, /signalsFavs/);
});

test('tools working calculators, sessions Kigali, strength derived labelled', () => {
  for (const t of ['Pip Calculator', 'Lot Size Calculator', 'Risk Calculator', 'Trading Sessions', 'Currency Strength'])
    assert.ok(js.includes(t), t);
  assert.match(js, /Africa\/Kigali/);
  assert.match(js, /Derived from our latest scan bias/);
  assert.match(js, /not a real-time strength feed/);
});

test('no fake news, ads, broker or paid VIP; premium payments off', () => {
  assert.match(js, /do not scrape or invent news/);
  assert.doesNotMatch(js, /Remove Ads|Watch Ad|Top Broker|Subscribe Now/);
  assert.match(js, /Premium — coming soon \(payments off\)/);
});

test('settings toggles, language, loaded and cached by service worker v16', () => {
  assert.match(js, /Notification\.requestPermission/);
  assert.match(js, /Kinyarwanda/);
  assert.match(html, /redesign\.css/);
  assert.match(html, /redesign\.js/);
  assert.match(sw, /signals-app-v16/);
  assert.match(sw, /redesign\.js/);
});
