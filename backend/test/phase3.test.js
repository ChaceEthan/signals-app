'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadCalendar, newsConfig, protectionFor, calendarStatus } = require('../src/calendar');
const { sessionsAt, zonedTimeToUtc } = require('../src/sessions');
const { loadInstruments, findInstrument } = require('../src/instruments');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { createMarketData } = require('../src/marketdata');

const provider = loadCalendar({});
const registry = loadInstruments({});
const inst = sym => findInstrument(registry, sym);
const cfg = newsConfig({});
// NFP Fri 2027-01-08 08:30 ET = 13:30 UTC (EST). CPI Wed 2027-01-13 08:30 ET.
const NFP = Date.UTC(2027, 0, 8, 13, 30);

test('calendar seed: official series, sources, no invented forecast/actual', () => {
  const cov = provider.coverage();
  assert.equal(cov.series, 11);
  assert.ok(cov.events >= 100, `events=${cov.events}`);
  for (const s of provider.series) {
    assert.match(s.source, /^https:\/\//);
    assert.equal(s.lastVerified, '2026-12-28');
  }
  for (const e of provider.events) {
    assert.equal(e.forecast, null);
    assert.equal(e.actual, null);
  }
  // FOMC Oct 2027 strategy meeting (no decision) must NOT be an event.
  assert.ok(!provider.events.some(e => e.seriesId === 'fed-fomc' && e.localDate.startsWith('2027-10')));
  // Next events after Dec 28 2026: NFP Jan 8, CPI Jan 13, PPI Jan 14.
  const up = provider.upcoming(Date.UTC(2026, 11, 28, 18, 0), 3);
  assert.deepEqual(up.map(e => e.seriesId), ['bls-nfp', 'bls-cpi', 'bls-ppi']);
});

test('release times convert with DST (EST vs EDT, CET vs CEST)', () => {
  const nfpWinter = provider.events.find(e => e.id === 'bls-nfp:2027-01-08');
  assert.equal(nfpWinter.at, '2027-01-08T13:30:00.000Z'); // 08:30 EST
  const nfpSummer = provider.events.find(e => e.id === 'bls-nfp:2027-07-02');
  assert.equal(nfpSummer.at, '2027-07-02T12:30:00.000Z'); // 08:30 EDT
  const ecbWinter = provider.events.find(e => e.id === 'ecb:2027-02-04');
  assert.equal(ecbWinter.at, '2027-02-04T13:15:00.000Z'); // 14:15 CET
  const ecbSummer = provider.events.find(e => e.id === 'ecb:2027-07-22');
  assert.equal(ecbSummer.at, '2027-07-22T12:15:00.000Z'); // 14:15 CEST
  const fomc = provider.events.find(e => e.id === 'fed-fomc:2027-06-09');
  assert.equal(fomc.at, '2027-06-09T18:00:00.000Z'); // 14:00 EDT
});

test('news window edges: 30 before / 30 after, inclusive boundaries', () => {
  const eur = inst('EUR/USD');
  assert.equal(protectionFor(provider, eur, NFP - 31 * 60000, cfg).blocked, false);
  assert.equal(protectionFor(provider, eur, NFP - 30 * 60000, cfg).blocked, true);
  assert.equal(protectionFor(provider, eur, NFP, cfg).state, 'WAIT_FOR_NEWS');
  assert.equal(protectionFor(provider, eur, NFP + 30 * 60000, cfg).blocked, true);
  assert.equal(protectionFor(provider, eur, NFP + 31 * 60000, cfg).blocked, false);
});

test('currency mapping: EUR/USD blocked by EUR and USD; XAU by USD; unrelated clear', () => {
  const ecb = Date.parse(provider.events.find(e => e.id === 'ecb:2027-02-04').at);
  assert.equal(protectionFor(provider, inst('EUR/USD'), ecb, cfg).blocked, true);
  assert.equal(protectionFor(provider, inst('GBP/USD'), ecb, cfg).blocked, false);
  assert.equal(protectionFor(provider, inst('XAU/USD'), NFP, cfg).blocked, true);
  assert.equal(protectionFor(provider, inst('USD/JPY'), NFP, cfg).blocked, true);
  const boj = Date.parse(provider.events.find(e => e.id === 'boj:2027-01-22').at);
  assert.equal(protectionFor(provider, inst('USD/JPY'), boj, cfg).blocked, true);
  assert.equal(protectionFor(provider, inst('EUR/USD'), boj, cfg).blocked, false);
  // BoJ wide window: 4h before nominal time still blocked.
  assert.equal(protectionFor(provider, inst('USD/JPY'), boj - 4 * 3600000, cfg).blocked, true);
  assert.equal(protectionFor(provider, inst('USD/JPY'), boj - 6 * 3600000, cfg).blocked, false);
});

test('medium impact display-only by default; crypto exempt by default; both configurable', () => {
  const ppi = Date.parse(provider.events.find(e => e.id === 'bls-ppi:2027-01-14').at);
  assert.equal(protectionFor(provider, inst('EUR/USD'), ppi, cfg).blocked, false);
  assert.equal(protectionFor(provider, inst('EUR/USD'), ppi, newsConfig({ NEWS_BLOCK_MEDIUM: 'true' })).blocked, true);
  assert.equal(protectionFor(provider, inst('BTC/USD'), NFP, cfg).blocked, false);
  assert.equal(protectionFor(provider, inst('BTC/USD'), NFP, newsConfig({ NEWS_CRYPTO_EXEMPT: 'false' })).blocked, true);
  assert.equal(protectionFor(provider, inst('EUR/USD'), NFP, newsConfig({ NEWS_PROTECTION_ENABLED: 'false' })).blocked, false);
  // Wider custom window.
  const wide = newsConfig({ NEWS_WINDOW_BEFORE_MINUTES: '60', NEWS_WINDOW_AFTER_MINUTES: '45' });
  assert.equal(protectionFor(provider, inst('EUR/USD'), NFP - 45 * 60000, wide).blocked, true);
  assert.equal(protectionFor(provider, inst('EUR/USD'), NFP + 40 * 60000, wide).blocked, true);
});

test('manual kill switch blocks everything incl. crypto until expiry', () => {
  const ks = newsConfig({ NEWS_KILL_SWITCH_UNTIL: '2027-01-08T20:00:00Z' });
  const during = Date.UTC(2027, 0, 8, 19, 0);
  assert.equal(protectionFor(provider, inst('EUR/USD'), during, ks).blocked, true);
  assert.equal(protectionFor(provider, inst('BTC/USD'), during, ks).blocked, true);
  assert.equal(protectionFor(provider, inst('EUR/USD'), Date.UTC(2027, 0, 8, 21, 0), ks).blocked, false);
});

test('calendar staleness guard warns instead of silently claiming protection', () => {
  const fresh = calendarStatus(provider, cfg, Date.UTC(2026, 11, 28));
  assert.equal(fresh.calendarStale, false);
  const stale = calendarStatus(provider, cfg, Date.UTC(2027, 2, 1));
  assert.equal(stale.calendarStale, true);
  assert.match(stale.staleWarning, /outdated/);
});

test('sessions: DST-correct London/New York, overlaps, Tokyo fixed', () => {
  // Winter: 2027-01-08 14:00 UTC = London 14:00 GMT, New York 09:00 EST.
  const winter = sessionsAt(Date.UTC(2027, 0, 8, 14, 0));
  assert.ok(winter.active.includes('London') && winter.active.includes('New York'));
  assert.ok(winter.overlaps.includes('London+New York'));
  const nyWinter = winter.sessions.find(s => s.name === 'New York');
  assert.equal(nyWinter.openUtc, '2027-01-08T13:00:00.000Z'); // 08:00 EST
  // Summer: 2027-07-02 12:30 UTC = London 13:30 BST, New York 08:30 EDT.
  const summer = sessionsAt(Date.UTC(2027, 6, 2, 12, 30));
  assert.ok(summer.active.includes('London') && summer.active.includes('New York'));
  assert.equal(summer.sessions.find(s => s.name === 'New York').openUtc, '2027-07-02T12:00:00.000Z'); // 08:00 EDT
  assert.equal(summer.sessions.find(s => s.name === 'London').openUtc, '2027-07-02T07:00:00.000Z'); // 08:00 BST
  // Tokyo 09:00-18:00 JST = 00:00-09:00 UTC all year.
  const tokyo = sessionsAt(Date.UTC(2027, 0, 8, 3, 0));
  assert.ok(tokyo.active.includes('Tokyo'));
  assert.equal(tokyo.sessions.find(s => s.name === 'Tokyo').openUtc, '2027-01-08T00:00:00.000Z');
  // Sydney DST: AEDT (UTC+11) in Jan, AEST (UTC+10) in Jul.
  assert.equal(zonedTimeToUtc({ year: 2027, month: 1, day: 8, hour: 7 }, 'Australia/Sydney'),
    Date.UTC(2027, 0, 7, 20, 0));
  assert.equal(zonedTimeToUtc({ year: 2027, month: 7, day: 2, hour: 7 }, 'Australia/Sydney'),
    Date.UTC(2027, 6, 1, 21, 0));
});

test('scan during NFP: WAIT_FOR_NEWS recorded, no fetch, no telegram, crypto still scans', async () => {
  const store = createStore(':memory:');
  const telegramSent = [];
  let fetches = 0;
  const fetchImpl = async () => { fetches++; throw new Error('should not fetch forex during news window'); };
  const env = { TWELVEDATA_API_KEY: 'test-key-not-real', TELEGRAM_BOT_TOKEN: 'x', TELEGRAM_CHAT_ID: '@test' };
  const marketData = createMarketData({ env, fetchImpl, nowFn: () => NFP });
  const app = createApp({
    store, instruments: loadInstruments({ INSTRUMENTS_ENABLED: 'EUR/USD,XAU/USD' }),
    marketData, env, nowFn: () => NFP,
    sendTelegramImpl: async text => { telegramSent.push(text); return { sent: true }; },
  });
  await app.init();
  const scan = await app.scan();
  assert.equal(fetches, 0);
  assert.equal(scan.results.length, 2);
  assert.ok(scan.results.every(r => r.direction === 'WAIT_FOR_NEWS' && !r.signalCreated));
  assert.equal(telegramSent.length, 0); // no WAIT spam
  const runs = await store.listScanRuns(10);
  assert.equal(runs.filter(r => r.decision === 'wait_for_news').length, 2);
  assert.ok(Array.isArray(runs[0].sessions)); // sessions recorded per scan run
  assert.equal(store.data.signals.length, 0);
  assert.equal(store.data.latest['EUR/USD'].direction, 'WAIT_FOR_NEWS');
});
