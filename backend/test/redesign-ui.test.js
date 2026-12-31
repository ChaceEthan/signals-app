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
const appJs = fs.readFileSync(path.join(root, 'frontend', 'app.js'), 'utf8');
const telegram = fs.readFileSync(path.join(root, 'backend', 'src', 'telegram.js'), 'utf8');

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

test('settings toggles, English only, loaded and cached by service worker v17', () => {
  assert.match(js, /Notification\.requestPermission/);
  assert.doesNotMatch(js + html + telegram, /Kinyarwanda|Ururimi|Ahabanza|Amakuru|Ibikoresho|Nta nyungu|Paper gusa/);
  assert.match(js, /English only/);
  assert.match(telegram, /No profit guarantee\. Paper only/);
  assert.match(html, /redesign\.css/);
  assert.match(html, /redesign\.js/);
  assert.match(sw, /signals-app-v17/);
  assert.match(sw, /redesign\.js/);
});

test('auth respected everywhere with exact return destination', () => {
  // One bridge from app.js; redesign never bypasses it.
  assert.match(appJs, /window\.SignalsAuth/);
  assert.match(appJs, /GATED_TABS = \['signals', 'journal', 'calendar', 'more'\]/);
  assert.match(appJs, /signals:pending-intent/);
  assert.match(appJs, /pendingIntent \|\| lastDestination/); // session expiry
  assert.match(js, /gated\(\{ tab: 'more', tool: name \}\)/);
  assert.match(js, /gated\(\{ tab: 'more', section: 'settingsSection' \}\)/);
  assert.match(js, /gated\(\{ tab: 'signals' \}\)/);
  assert.match(js, /signals:pending-intent/);
  assert.match(js, /openTool\(intent\.tool\)/);
});

test('each tool opens own full-screen view or sheet, Back returns to Tools', () => {
  assert.match(js, /toolView/);
  assert.match(js, /aria-modal/);
  assert.match(js, /name === 'sessionsTool' \|\| name === 'strengthTool'/);
  assert.match(js, /← Back/);
  assert.match(js, /closeTool/);
  assert.doesNotMatch(js, /id="toolBody"><\/div>`;\s*toolsPanel/);
  assert.doesNotMatch(js, /scrollIntoView\(\{ behavior: 'smooth', block: 'nearest' \}\)/);
  // Labeled inputs + result card like competitor.
  for (const label of ['Currency Pair', 'Lot Size', 'Number of Pips', 'Account Balance (USD)',
    'Risk (%)', 'Stop Loss (Pips)', 'Recommended Lot Size', 'Pip Value', 'Risk Amount'])
    assert.ok(js.includes(label), label);
  assert.match(css, /\.toolView\{position:fixed;inset:0/);
  assert.match(css, /\.toolView\.sheet/);
  assert.match(css, /\.resultCard/);
});
