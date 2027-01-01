'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { formatPushNotification, pushCategory } = require('../src/push');
const read = p => fs.readFileSync(path.join(__dirname, '../..', p), 'utf8');

const sig = {
  id: 's9', symbol: 'XAU/USD', direction: 'SELL', score: -6,
  entry: 3552.82, stopLoss: 3570.1, takeProfit1: 3526.9, takeProfit2: 3509.6,
  createdAt: new Date(1700000000000).toISOString(),
};

test('signal push: confluence x/7, levels, deep link to detail', () => {
  const n = formatPushNotification('signal', sig, 1700000000000 + 60000);
  assert.match(n.title, /New XAU\/USD SELL signal/);
  assert.match(n.body, /Entry 3,552\.82/);
  assert.match(n.body, /SL 3,570\.10/);
  assert.match(n.body, /TP1 3,526\.90/);
  assert.match(n.body, /Confluence 6\/7 indicators \(not a win probability\)/);
  assert.equal(n.url, '/?signal=XAU%2FUSD&id=s9');
  assert.equal(n.stale, false);
});

test('signal push: stale recovered signal is not announced as new', () => {
  const n = formatPushNotification('signal', sig, 1700000000000 + 3 * 3600000);
  assert.match(n.title, /opened 180m ago/);
  assert.doesNotMatch(n.title, /New/);
  assert.match(n.body, /Check the current price against entry/);
  assert.equal(n.stale, true);
});

test('lifecycle push: trailing distinct from initial SL, categories', () => {
  assert.match(formatPushNotification('trailing', { ...sig, resultR: 1.4 }).title, /trailing stop/);
  assert.match(formatPushNotification('sl', { ...sig, resultR: -1.02 }).title, /SL hit/);
  assert.equal(pushCategory('trailing'), 'pushSlExpired');
  assert.equal(pushCategory('expired'), 'pushSlExpired');
});

test('pwa install: maskable icons, standalone, prompt + fallbacks, SW v53', () => {
  const m = JSON.parse(read('frontend/manifest.webmanifest'));
  assert.equal(m.display, 'standalone');
  assert.equal(m.name, 'ForexWise Signals');
  for (const size of ['192x192', '512x512']) {
    assert.ok(m.icons.some(i => i.sizes === size && i.purpose === 'maskable'), size + ' maskable');
    assert.ok(m.icons.some(i => i.sizes === size && i.purpose === 'any'), size + ' any');
  }
  const redesign = read('frontend/redesign.js');
  assert.match(redesign, /beforeinstallprompt/);
  assert.match(redesign, /Install App/);
  assert.match(redesign, /Add to Home Screen/);
  assert.match(redesign, /address bar/);
  assert.match(redesign, /display-mode: standalone/);
  const app = read('frontend/app.js');
  assert.match(app, /profileInstallBtn/);
  assert.match(app, /URLSearchParams\(location\.search\)/);
  assert.match(app, /openSignalBySymbol\(sym, 'signals'\)/);
  assert.match(read('frontend/index.html'), /apple-touch-icon/);
  assert.match(read('frontend/sw.js'), /signals-app-v53/);
});
