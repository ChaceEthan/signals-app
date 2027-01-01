'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { adsConfig, adsTxt, contentSecurityPolicy } = require('../src/adsense');
const read = f => fs.readFileSync(path.join(__dirname, '../..', f), 'utf8');

async function withApp(env, fn) {
  const store = createStore(':memory:');
  store.data.signals.push({ id: 's1', symbol: 'USD/JPY', direction: 'BUY', entry: 162.802, status: 'active' });
  const app = createApp({ store, env });
  await new Promise(r => app.server.listen(0, r));
  try { await fn(`http://127.0.0.1:${app.server.address().port}`); }
  finally { app.server.close(); }
}

test('ads off by default: ads.txt 404, CSP has no Google, config disabled', async () => {
  assert.equal(adsTxt({}), null);
  assert.doesNotMatch(contentSecurityPolicy({}), /google|doubleclick/);
  assert.equal(adsConfig({}, { id: 'u1' }).enabled, false);
  await withApp({}, async base => {
    assert.equal((await fetch(base + '/ads.txt')).status, 404);
    const home = await fetch(base + '/');
    assert.doesNotMatch(home.headers.get('content-security-policy'), /googlesyndication/);
    // Logged out: ads config is behind the auth wall.
    assert.equal((await fetch(base + '/api/ads/config')).status, 401);
  });
});

test('public SEO pages logged-out, no signal leak; robots+sitemap', async () => {
  await withApp({ APP_BASE_URL: 'https://example.com' }, async base => {
    for (const p of ['/about', '/contact', '/privacy', '/terms', '/learn',
      '/learn/risk-management', '/learn/reading-signals', '/learn/no-trade']) {
      const res = await fetch(base + p);
      assert.equal(res.status, 200, p);
      const html = await res.text();
      assert.match(html, /ForexWise Signals/);
      assert.match(html, /Trading involves risk/);
      assert.ok(!html.includes('162.802') && !html.includes('USD/JPY'), p + ' leaks signal');
    }
    const robots = await (await fetch(base + '/robots.txt')).text();
    assert.match(robots, /Sitemap: https:\/\/example\.com\/sitemap\.xml/);
    const sitemap = await (await fetch(base + '/sitemap.xml')).text();
    assert.match(sitemap, /https:\/\/example\.com\/learn\/risk-management/);
    const landing = await (await fetch(base + '/')).text();
    assert.match(landing, /name="description"/);
    assert.match(landing, /href="\/learn"/);
  });
});

test('ads on only with env + logged-in free user; premium removes', async () => {
  const env = { ADSENSE_PUBLISHER_ID: 'ca-pub-1234567890123456',
    ADSENSE_SLOT_HOME: '1111111111', ADSENSE_SLOT_NEWS: '2222222222' };
  assert.equal(adsTxt(env), 'google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0\n');
  assert.match(contentSecurityPolicy(env), /pagead2\.googlesyndication\.com/);
  assert.equal(adsConfig(env, null).enabled, false);
  assert.equal(adsConfig(env, { id: 'u', premium: true }).enabled, false);
  const cfg = adsConfig(env, { id: 'u' });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.premiumRemoveAds, true);
  assert.equal(cfg.interstitials, false);
  await withApp(env, async base => {
    assert.match(await (await fetch(base + '/ads.txt')).text(), /pub-1234567890123456/);
    const signup = await fetch(base + '/api/auth/signup', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ads@b.rw', password: 'password123' }),
    });
    const cookie = signup.headers.get('set-cookie');
    const got = await (await fetch(base + '/api/ads/config', { headers: { cookie } })).json();
    assert.equal(got.enabled, true);
    assert.equal(got.slots.home, '1111111111');
  });
});

test('frontend: placements below chart + News, no interstitial/fake ads', () => {
  const ads = read('frontend/ads.js');
  assert.match(ads, /homeChart/);
  assert.match(ads, /panel-calendar/);
  assert.match(ads, /auth-locked/);
  assert.doesNotMatch(ads, /window\.open|data-ad-format', 'interstitial/);
  assert.match(read('frontend/index.html'), /\/ads\.js/);
  assert.match(read('frontend/sw.js'), /signals-app-v47/);
  const { premiumComparison } = require('../src/insights');
  assert.match(JSON.stringify(premiumComparison()), /Remove ads/);
  assert.match(read('docs/MONETIZATION.md'), /Custom domain/);
});
