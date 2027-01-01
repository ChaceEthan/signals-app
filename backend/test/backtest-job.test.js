'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { estimatedCredits, validateParams } = require('../src/backtest-job');
const { loadInstruments } = require('../src/instruments');

const HOUR = 3600000;
function trendCandles(n = 1500, startPrice = 1.1) {
  const candles = [];
  let price = startPrice;
  const t0 = Date.UTC(2024, 0, 1);
  for (let i = 0; i < n; i++) {
    const open = price;
    const close = price + 0.0004 + Math.sin(i / 9) * 0.00012;
    candles.push({
      openTime: t0 + i * HOUR, open,
      high: Math.max(open, close) + 0.0008,
      low: Math.min(open, close) - 0.0008,
      close, closeTime: t0 + i * HOUR + HOUR - 1,
    });
    price = close;
  }
  return candles;
}

async function withApp(fn, { env = {}, fetchImpl = null } = {}) {
  const store = createStore(':memory:');
  const app = createApp({
    store,
    env: { ADMIN_TOKEN: 'test-admin-token', ADMIN_EMAILS: 'admin@example.com', BACKTEST_PACE_MS: '0', ...env },
    backtestFetchImpl: fetchImpl || (async () => ({ candles: trendCandles(), creditsUsed: 4 })),
    sendTelegramImpl: async () => ({ sent: false }),
  });
  await app.init();
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try { const _su=await fetch(base+'/api/auth/signup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'admin@example.com',password:'password123'})}); admin.cookie=_su.headers.get('set-cookie'); await fn(base, app, store); } finally { app.server.close(); }
}
const admin = { 'content-type': 'application/json', 'x-admin-token': 'test-admin-token' };

async function waitForJob(base, id, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${base}/api/admin/backtest-phase4/${id}`, { headers: admin });
    const { job } = await res.json();
    if (['completed', 'failed', 'interrupted'].includes(job.status)) return job;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('job did not finish in time');
}

test('credit estimate matches live evidence: 3y x 8 = ~40, one instrument ~5', () => {
  // Live 2026-12-28: 7 instruments used 35 credits (5 pages each, 3y).
  assert.equal(estimatedCredits(3, 8), 40);
  assert.equal(estimatedCredits(3, 1), 5);
  assert.equal(estimatedCredits(1, 8), 16);
  assert.equal(estimatedCredits(5, 8), 56);
});

test('params bounded: years 1-5, wave-1 instruments only', () => {
  const registry = loadInstruments({});
  assert.ok(validateParams({ years: 9 }, registry).error);
  assert.ok(validateParams({ years: 0 }, registry).error);
  assert.ok(validateParams({ instruments: ['EUR/GBP'] }, registry).error); // cross not allowed yet
  assert.ok(validateParams({ instruments: [] }, registry).error);
  const ok = validateParams({}, registry);
  assert.equal(ok.params.years, 3);
  assert.equal(ok.params.instruments.length, 8);
});

test('auth required: no token / wrong token = 401, token never echoed', async () => {
  await withApp(async (base) => {
    const noToken = await fetch(`${base}/api/admin/backtest-phase4`, { method: 'POST', body: '{}' });
    assert.equal(noToken.status, 403);
    const wrong = await fetch(`${base}/api/admin/backtest-phase4`, {
      method: 'POST', headers: { 'x-admin-token': 'wrong' }, body: '{}',
    });
    assert.equal(wrong.status, 403);
    const wrongGet = await fetch(`${base}/api/admin/backtest-phase4/some-id`, {
      headers: { 'x-admin-token': 'wrong' },
    });
    assert.equal(wrongGet.status, 403);
    assert.ok(!(await wrong.text()).includes('test-admin-token'));
  });
});

test('job lifecycle: 202, partials saved, completed with JSON + markdown verdicts', async () => {
  await withApp(async (base, app, store) => {
    const res = await fetch(`${base}/api/admin/backtest-phase4`, {
      method: 'POST', headers: admin,
      body: JSON.stringify({ years: 3, instruments: ['EUR/USD', 'XAU/USD'], includeGrid: false }),
    });
    assert.equal(res.status, 202);
    const { job } = await res.json();
    assert.ok(job.id);
    const done = await waitForJob(base, job.id);
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    assert.equal(done.creditsUsed, 8);
    assert.ok(done.result.perInstrument['EUR/USD'].test);
    assert.ok(done.result.perInstrument['XAU/USD'].verdict);
    assert.ok(done.result.portfolio.test);
    assert.match(done.reportMarkdown, /Phase 4 — Forex\/Metals Backtests/);
    assert.match(done.reportMarkdown, /EUR\/USD/);
    assert.match(done.reportMarkdown, /Verdict/);
    // Persisted in store (Postgres in prod, JSON/memory here + warning).
    const saved = await store.getBacktestJob(job.id);
    assert.equal(saved.status, 'completed');
    assert.ok(saved.partial.perInstrument['EUR/USD']);
    assert.match(done.storageWarning, /EPHEMERAL/);
  });
});

test('one at a time: second POST while running = 409', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  await withApp(async (base) => {
    const first = await fetch(`${base}/api/admin/backtest-phase4`, {
      method: 'POST', headers: admin,
      body: JSON.stringify({ instruments: ['EUR/USD'], includeGrid: false }),
    });
    assert.equal(first.status, 202);
    const { job } = await first.json();
    const second = await fetch(`${base}/api/admin/backtest-phase4`, {
      method: 'POST', headers: admin, body: '{}',
    });
    assert.equal(second.status, 409);
    const dup = await second.json();
    // Duplicate tap returns the running job so the UI can follow it
    // instead of sitting on 'Starting…' forever.
    assert.match(dup.error, /already running/);
    assert.equal(dup.job.id, job.id);
    release();
    const done = await waitForJob(base, job.id);
    assert.equal(done.status, 'completed');
  }, {
    fetchImpl: async () => { await gate; return { candles: trendCandles(), creditsUsed: 4 }; },
  });
});

test('budget abort: recorded failed job, scanner budget untouched', async () => {
  // Daily cap 100, reserve 150 -> estimate 32 + 150 > 100 remaining.
  await withApp(async (base, app, store) => {
    const res = await fetch(`${base}/api/admin/backtest-phase4`, {
      method: 'POST', headers: admin, body: JSON.stringify({ years: 3 }),
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.match(body.error, /budget insufficient/);
    assert.equal(body.job.status, 'failed');
    const saved = await store.getBacktestJob(body.job.id);
    assert.equal(saved.status, 'failed');
    assert.match(saved.error, /reserve for live scanning/);
  }, { env: { TWELVEDATA_DAILY_BUDGET: '100' } });
});

test('fetch failure per instrument is recorded, other instruments still complete', async () => {
  await withApp(async (base) => {
    const res = await fetch(`${base}/api/admin/backtest-phase4`, {
      method: 'POST', headers: admin,
      body: JSON.stringify({ instruments: ['EUR/USD', 'GBP/USD'], includeGrid: false }),
    });
    const { job } = await res.json();
    const done = await waitForJob(base, job.id);
    assert.equal(done.status, 'completed');
    assert.match(done.result.perInstrument['GBP/USD'].data, /FETCH FAILED/);
    assert.equal(done.result.perInstrument['GBP/USD'].verdict, 'insufficient data');
    assert.ok(done.result.perInstrument['EUR/USD'].test);
  }, {
    fetchImpl: async (inst) => {
      if (inst.symbol === 'GBP/USD') throw new Error('provider_error: boom');
      return { candles: trendCandles(), creditsUsed: 4 };
    },
  });
});

test('startup marks a still-running job interrupted, partials intact', async () => {
  const store = createStore(':memory:');
  await store.createBacktestJob({
    id: 'job-stale', status: 'running', params: { years: 3, instruments: ['EUR/USD'] },
    progress: { phase: 'fetching' }, partial: { perInstrument: { 'EUR/USD': { verdict: 'insufficient data' } } },
    result: null, reportMarkdown: null, error: null, creditsUsed: 4,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), finishedAt: null,
  });
  const app = createApp({
    store, env: { ADMIN_TOKEN: 'test-admin-token', ADMIN_EMAILS: 'admin@example.com' },
    backtestFetchImpl: async () => ({ candles: trendCandles(), creditsUsed: 4 }),
    sendTelegramImpl: async () => ({ sent: false }),
  });
  await app.init();
  const job = await store.getBacktestJob('job-stale');
  assert.equal(job.status, 'interrupted');
  assert.equal(job.partial.perInstrument['EUR/USD'].verdict, 'insufficient data');
  app.server.close();
});

test('fetch timeout per instrument is recorded, job continues and completes', async () => {
  await withApp(async (base) => {
    const res = await fetch(`${base}/api/admin/backtest-phase4`, {
      method: 'POST', headers: admin,
      body: JSON.stringify({ instruments: ['XAU/USD', 'EUR/USD'], includeGrid: false }),
    });
    const { job } = await res.json();
    const done = await waitForJob(base, job.id);
    assert.equal(done.status, 'completed');
    assert.match(done.result.perInstrument['XAU/USD'].data, /FETCH FAILED.*timed out/);
    assert.ok(done.result.perInstrument['EUR/USD'].test);
    assert.ok(done.progress.heartbeatAt);
    assert.equal(done.progress.detail, 'completed');
  }, {
    env: { BACKTEST_FETCH_TIMEOUT_MS: '50' },
    fetchImpl: async (inst) => {
      if (inst.symbol === 'XAU/USD') await new Promise(r => setTimeout(r, 5000));
      return { candles: trendCandles(), creditsUsed: 5 };
    },
  });
});

test('fetch page progress heartbeats are persisted (page, bars, detail)', async () => {
  const seen = [];
  await withApp(async (base, app, store) => {
    const origUpdate = store.updateBacktestJob.bind(store);
    store.updateBacktestJob = async (id, patch) => {
      if (patch.progress) seen.push(patch.progress);
      return origUpdate(id, patch);
    };
    const res = await fetch(`${base}/api/admin/backtest-phase4`, {
      method: 'POST', headers: admin,
      body: JSON.stringify({ instruments: ['XAU/USD'], includeGrid: false }),
    });
    const { job } = await res.json();
    const done = await waitForJob(base, job.id);
    assert.equal(done.status, 'completed');
    const pageProgress = seen.find(p => /page 1 done/.test(p.detail || ''));
    assert.ok(pageProgress, JSON.stringify(seen.map(p => p.detail)));
    assert.equal(pageProgress.fetchPage, 1);
    assert.equal(pageProgress.barsSoFar, 5000);
    assert.ok(pageProgress.heartbeatAt);
    assert.ok(seen.every(p => p.heartbeatAt));
    // Latest-job list (UI refresh recovery) returns this job first.
    const list = await (await fetch(`${base}/api/admin/backtest-phase4`, { headers: admin })).json();
    assert.equal(list.jobs[0].id, job.id);
    assert.ok(list.jobs[0].partial.perInstrument['XAU/USD']);
  }, {
    fetchImpl: async (inst, years, { onPage }) => {
      await onPage({ symbol: inst.symbol, page: 1, creditsUsed: 1, bars: 5000, barsTotal: 5000, oldest: '2026-01-01T00:00:00.000Z' });
      return { candles: trendCandles(), creditsUsed: 5 };
    },
  });
});

test('stale heartbeat warning on a running job with old heartbeat', async () => {
  const { createBacktestJobRunner } = require('../src/backtest-job');
  const store = createStore(':memory:');
  const runner = createBacktestJobRunner({
    store, registry: loadInstruments({}), market: null,
    fetchHistoryImpl: async () => ({ candles: trendCandles(), creditsUsed: 5 }),
    nowFn: () => Date.parse('2026-12-28T21:00:00Z'),
  });
  const pub = runner.publicJob({
    id: 'j1', status: 'running',
    progress: { phase: 'fetching', heartbeatAt: '2026-12-28T20:40:00Z', detail: 'fetching XAU/USD' },
  });
  assert.equal(pub.heartbeatAgeSeconds, 1200);
  assert.match(pub.staleWarning, /No heartbeat for 20 min/);
  assert.match(pub.staleWarning, /Render dashboard/);
});
