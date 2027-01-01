'use strict';
/**
 * Notification/PWA icons as real PNG, generated in code (zlib only).
 * Android Chrome ignores SVG notification icons/badges, which can make
 * a delivered push look like nothing arrived; PNG is required there.
 * Generating in code keeps the repo text-only (no binary assets).
 */
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/** Dark rounded-square with the green rising-line mark, size x size. */
function iconPng(size) {
  const s = size / 100;
  const pts = [[12, 72], [34, 50], [48, 60], [72, 28], [88, 38]]
    .map(([x, y]) => [x * s, y * s]);
  const lineHalf = Math.max(1, 4 * s);
  const raw = Buffer.alloc(size * (1 + size * 4));
  const distToSeg = (px, py, [x1, y1], [x2, y2]) => {
    const dx = x2 - x1, dy = y2 - y1;
    const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  };
  for (let y = 0; y < size; y++) {
    const row = y * (1 + size * 4);
    raw[row] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      let r = 11, g = 15, b = 23; // #0b0f17 background
      let d = Infinity;
      for (let i = 0; i < pts.length - 1; i++) d = Math.min(d, distToSeg(x, y, pts[i], pts[i + 1]));
      if (d <= lineHalf) { r = 34; g = 197; b = 94; } // green line
      if (Math.hypot(x - 72 * s, y - 28 * s) <= 6 * s) { r = 232; g = 237; b = 245; }
      const o = row + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Android notification badge: monochrome silhouette on transparency.
 * Android masks the badge by alpha, so an opaque square (the large
 * icon reused) renders as a generic solid square. White chart line +
 * dot, padded so the mask circle never clips it.
 */
function badgePng(size) {
  const s = size / 100;
  const pts = [[20, 70], [37, 50], [49, 60], [67, 33], [80, 42]]
    .map(([x, y]) => [x * s, y * s]);
  const lineHalf = Math.max(1.5, 6 * s);
  const raw = Buffer.alloc(size * (1 + size * 4));
  const distToSeg = (px, py, [x1, y1], [x2, y2]) => {
    const dx = x2 - x1, dy = y2 - y1;
    const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  };
  for (let y = 0; y < size; y++) {
    const row = y * (1 + size * 4);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      let d = Infinity;
      for (let i = 0; i < pts.length - 1; i++) d = Math.min(d, distToSeg(x, y, pts[i], pts[i + 1]));
      d = Math.min(d, Math.max(0, Math.hypot(x - 67 * s, y - 33 * s) - 7 * s));
      const alpha = Math.max(0, Math.min(1, lineHalf + 0.5 - d));
      const o = row + 1 + x * 4;
      raw[o] = 255; raw[o + 1] = 255; raw[o + 2] = 255;
      raw[o + 3] = Math.round(alpha * 255);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const cache = new Map();
const ICON_ROUTES = { '/icon-192.png': 192, '/icon-512.png': 512, '/badge-96.png': 96 };
function iconForRoute(p) {
  const size = ICON_ROUTES[p];
  if (!size) return null;
  if (!cache.has(p)) cache.set(p, p.startsWith('/badge') ? badgePng(size) : iconPng(size));
  return cache.get(p);
}

module.exports = { iconPng, badgePng, iconForRoute, ICON_ROUTES };
