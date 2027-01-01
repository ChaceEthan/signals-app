'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path');
const read = f => fs.readFileSync(path.join(__dirname, '../../', f), 'utf8');

// Regression: NAV became [icon, label] arrays (icons PR) but the
// language-reset code still called NAV[tab].split(' '), throwing and
// killing everything after it in redesign.js — including the screen
// system. Drawer Admin then did nothing and Signals stacked
// Performance + History below the list.
test('admin nav: no stale NAV string split; screen system reachable', () => {
  const red = read('frontend/redesign.js');
  assert.ok(!/NAV\[b\.dataset\.tab\]\.split/.test(red), 'NAV entries are arrays, not strings');
  assert.match(red, /const NAV = \{ markets: \['home', 'Home'\]/);
  // Drawer Admin opens its own screen; guard keeps normal users out.
  assert.match(red, /\['admin', 'shield', 'Admin \(owner only\)'\]/);
  assert.match(red, /k === 'insights' \|\| k === 'research' \|\| k === 'admin' \|\| k === 'privacy' || k === 'feedback'\) openScreenLater\(k\)/);
  assert.match(red, /admin: \{ title: 'Admin \(owner only\)', tab: 'more', nodes: \[\$\('adminSection'\)\] \}/);
  assert.match(red, /name==='admin'.*isAdmin\(\)/);
  assert.match(red, /window\.SignalsScreens = \{/);
  // Broadcast lives inside the Admin section/screen.
  const html = read('frontend/index.html');
  const admin = html.slice(html.indexOf('id="adminSection"'));
  assert.match(admin, /Broadcast notification \(owner only\)/);
  assert.match(admin, /id="broadcastSendBtn"/);
  // Signals tab: list only, Performance/History are screen entries.
  assert.match(red, /performance: \{ title: 'Performance', tab: 'signals', nodes: \[signalsSections\[1\]\] \}/);
  assert.match(red, /history: \{ title: 'History', tab: 'signals', nodes: \[signalsSections\[2\]\] \}/);
  assert.match(red, /data-open-screen="performance"/);
  assert.match(red, /data-open-screen="history"/);
  assert.match(read('frontend/sw.js'), /signals-app-v53/);
});
