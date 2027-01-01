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
  assert.match(sw, /signals-app-v52/);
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
  assert.match(js, /In-app inbox/);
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

test('badge PNG: transparent background, white chart silhouette (Android alpha mask)', () => {
  const zlib = require('node:zlib');
  const { iconForRoute, badgePng } = require('../src/png-icon');
  const buf = iconForRoute('/badge-96.png');
  assert.ok(buf.equals(badgePng(96)));
  // decode IDAT (filter none per row in our generator)
  let off = 8; const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off); const type = buf.toString('ascii', off + 4, off + 8);
    if (type === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const size = 96, stride = 1 + size * 4;
  const px = (x, y) => { const o = y * stride + 1 + x * 4; return [raw[o], raw[o + 1], raw[o + 2], raw[o + 3]]; };
  assert.equal(px(0, 0)[3], 0, 'corner transparent');
  assert.equal(px(95, 95)[3], 0, 'corner transparent');
  assert.equal(px(48, 5)[3], 0, 'top padding transparent');
  let opaque = 0, total = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const [r, g, b, a] = px(x, y); total++;
    if (a > 200) { opaque++; assert.deepEqual([r, g, b], [255, 255, 255], 'silhouette is white'); }
  }
  assert.ok(opaque > 200 && opaque < total * 0.35, `line only, not solid square (${opaque}/${total})`);
  // large icon unchanged: still opaque dark square with green line
  const icon = iconForRoute('/icon-192.png');
  assert.ok(!icon.equals(buf));
  // every notification path uses the badge
  assert.match(read('frontend/sw.js'), /badge: '\/badge-96\.png'/);
  assert.match(read('frontend/app.js'), /badge: '\/badge-96\.png'/);
  assert.match(read('frontend/redesign.js'), /badge: '\/badge-96\.png'/);
});
