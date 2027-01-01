'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { broadcastPayload } = require('../src/broadcast');
const read = f => fs.readFileSync(path.join(__dirname, '../../', f), 'utf8');

test('broadcast payload: unique tag per send, kind/id marked', () => {
  const a = broadcastPayload({ title: 'Hi', message: 'News', link: '/' });
  const b = broadcastPayload({ title: 'Hi', message: 'News', link: '/' });
  assert.notEqual(a.tag, b.tag); // same tag replaces silently on Android
  assert.match(a.tag, /^forexwise-announcement-/);
  assert.equal(a.kind, 'broadcast');
  assert.ok(a.id && a.tag.endsWith(a.id));
});

test('SW push: always shows, renotify+vibrate, PNG icon/badge, dedupe by tag', () => {
  const sw = read('frontend/sw.js');
  assert.match(sw, /signals-app-v46/);
  assert.match(sw, /showNotification/);
  assert.match(sw, /renotify: true/);
  assert.match(sw, /silent: false/);
  assert.match(sw, /vibrate: \[200, 100, 200\]/);
  assert.match(sw, /icon: '\/icon-192\.png'/);
  assert.match(sw, /badge: '\/badge-96\.png'/);
  assert.doesNotMatch(sw, /icon: '\/icon\.svg'/);
  assert.match(sw, /getNotifications\(\{ tag \}\)/);
  // PNG icons are generated in code (repo stays text-only) and valid
  const { iconPng, iconForRoute } = require('../src/png-icon');
  for (const [route, size] of [['/icon-192.png', 192], ['/icon-512.png', 512], ['/badge-96.png', 96]]) {
    const buf = iconForRoute(route);
    assert.deepEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], route);
    assert.equal(buf.readUInt32BE(16), size, route);
    assert.equal(buf.readUInt32BE(20), size, route);
  }
  assert.equal(iconForRoute('/nope.png'), null);
  assert.ok(iconPng(96).length > 100);
  assert.match(read('frontend/manifest.webmanifest'), /icon-192\.png/);
  assert.match(read('backend/src/app.js'), /'\.png': 'image\/png'/);
});

test('frontend: honest accepted wording + admin copy with same tag', () => {
  const js = read('frontend/app.js');
  assert.match(js, /Accepted by the push service/);
  assert.match(js, /Check the notification shade/);
  assert.doesNotMatch(js, /\$\{data\.sent\} delivered/);
  assert.match(js, /Your broadcast —/);
  assert.match(js, /tag: data\.tag/);
  assert.match(js, /broadcast-admin-copy/);
});

test('backend: broadcast includes sender, ignores category prefs, returns tag', () => {
  const app = read('backend/src/app.js');
  const at = app.indexOf("p === '/api/admin/broadcast' && req.method === 'POST'");
  const block = app.slice(at, at + 6000);
  assert.match(block, /senderDevices/);
  assert.match(block, /senderIncluded/);
  assert.match(block, /broadcastId: payloadObj\.id, tag: payloadObj\.tag/);
  assert.doesNotMatch(block, /pushNewSignals|pushTpUpdates|pushSlExpired/);
});

test('frontend: Settings test shows local copy with same tag; SW dedupes', () => {
  const js = read('frontend/redesign.js');
  assert.match(js, /pushTestBtn/);
  assert.match(js, /showNotification\(data\.title/);
  assert.match(js, /tag: data\.tag/);
  assert.match(js, /test-local-copy/);
  assert.match(read('backend/src/app.js'), /tag: testPayload\.tag/);
  assert.match(read('frontend/sw.js'), /getNotifications\(\{ tag \}\)/);
});
