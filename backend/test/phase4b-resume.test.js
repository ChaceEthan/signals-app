'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { loadInstruments } = require('../src/instruments');
const {
  VARIANTS, evaluateVariant, evaluateVariantInstrument, assembleVariant,
} = require('../src/backtest4b');
const {
  createBacktestJobRunner, checkpointKey, dataFingerprint, MAX_AUTO_RESUMES,
} = require('../src/backtest-job');

const HOUR = 3600000;
function trendCandles(n = 3000, startPrice = 1.1) {
  const closes = [];
  let price = startPrice;
  for (let i = 0; i < n; i++) {
    price += 0.0004 + Math.sin(i / 9) * 0.00012;
    closes.push(price);
  }
  return closes.map((close, i) => {
    const open = i ? closes[i - 1] : close;
    return {
      openTime: Date.UTC(2024, 0, 1) + i * HOUR, open,
      high: Math.max(open, close) + 0.0002,
      low: Math.min(open, close) - 0.0002,
      close, closeTime: Date.UTC(2024, 0, 1) + i * HOUR + HOUR - 1,
    };
  });
}
const registry = loadInstruments({});
const eur = registry.find(i => i.symbol === 'EUR/USD');

async function waitJob(store, id, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await store.getBacktestJob(id);
    if (job && ['completed', 'failed', 'interrupted'].includes(job.status)) return job;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('job did not finish');
}
function mkRunner(store, fetchImpl) {
  return createBacktestJobRunner({
    store, registry, market: null, calendar: null,
    env: { BACKTEST_PACE_MS: '0' },
    fetchHistoryImpl: fetchImpl || (async () => ({ candles: trendCandles(3000), creditsUsed: 5 })),
  });
}

test('checkpoint store: put/get/list round-trip', async () => {
  const store = createStore(':memory:');
  await store.init();
  const key = checkpointKey({ years: 3, variantId: 'V1-h4-d1', symbol: 'EUR/USD', dataFingerprint: '3000:1:2' });
  assert.equal(await store.getBacktestCheckpoint(key), null);
  await store.putBacktestCheckpoint({
    checkpointKey: key, kind: 'phase4b', variantId: 'V1-h4-d1', symbol: 'EUR/USD',
    years: 3, dataFingerprint: '3000:1:2',
    result: { symbol: 'EUR/USD', bars: 3000, tradeRows: [[1, 0.5, 'BUY', 'London', 'test']] },
    createdAt: new Date().toISOString(),
  });
  const hit = await store.getBacktestCheckpoint(key);
  assert.equal(hit.result.tradeRows.length, 1);
  assert.equal((await store.listBacktestCheckpoints({ kind: 'phase4b', years: 3 })).length, 1);
  assert.equal((await store.listBacktestCheckpoints({ kind: 'phase4b', years: 5 })).length, 0);
  // Fingerprint change = different checkpoint (never reuse on other data).
  assert.notEqual(key, checkpointKey({ years: 3, variantId: 'V1-h4-d1', symbol: 'EUR/USD', dataFingerprint: '3001:1:2' }));
  assert.equal(dataFingerprint(trendCandles(10)).split(':')[0], '10');
});

test('memory-light assembly from checkpoints equals in-memory evaluateVariant', async () => {
  const variant = VARIANTS.find(v => v.id === 'V4-london-ny');
  const candles = trendCandles(3000);
  const direct = await evaluateVariant(variant, [eur], { 'EUR/USD': candles }, null);
  const pair = await evaluateVariantInstrument(variant, eur, candles, null);
  // Simulate Postgres JSON round-trip of the checkpoint.
  const restored = JSON.parse(JSON.stringify(pair));
  assert.ok(restored.sample.length <= 20, 'sample capped');
  for (const row of restored.tradeRows) assert.equal(row.length, 5, 'compact rows only');
  const assembled = assembleVariant(variant, [eur], { 'EUR/USD': restored });
  assert.deepEqual(assembled.pooled, direct.pooled);
  assert.deepEqual(assembled.trainValidation, direct.trainValidation);
  assert.deepEqual(assembled.testByDirection, direct.testByDirection);
  assert.deepEqual(assembled.testBySession, direct.testBySession);
  assert.deepEqual(assembled.blocked, direct.blocked);
});

test('phase4b run checkpoints every pair; second run resumes all, computes none', async () => {
  const store = createStore(':memory:');
  await store.init();
  let fetches = 0;
  const runner = mkRunner(store, async () => { fetches++; return { candles: trendCandles(3000), creditsUsed: 5 }; });
  const first = await runner.start({ years: 3, instruments: ['EUR/USD'] }, 'phase4b');
  assert.equal(first.status, 202);
  const done1 = await waitJob(store, first.body.job.id);
  assert.equal(done1.status, 'completed', JSON.stringify(done1.error));
  // EUR/USD pairs: all variants except V7 (gold-only) = 7 pairs.
  assert.equal(done1.result.checkpoints.computed, 7);
  assert.equal(done1.result.checkpoints.resumed, 0);
  assert.equal((await store.listBacktestCheckpoints({ kind: 'phase4b', years: 3 })).length, 7);
  assert.match(done1.reportMarkdown, /Checkpoints: 0 variant\/instrument pair\(s\) resumed/);

  const second = await runner.start({ years: 3, instruments: ['EUR/USD'] }, 'phase4b');
  const done2 = await waitJob(store, second.body.job.id);
  assert.equal(done2.status, 'completed', JSON.stringify(done2.error));
  assert.equal(done2.result.checkpoints.resumed, 7, 'all pairs resumed');
  assert.equal(done2.result.checkpoints.computed, 0, 'nothing recomputed');
  assert.equal(done2.creditsUsed, 0, 'candle cache hit');
  assert.equal(fetches, 1);
  // Resumed results identical to computed results.
  assert.deepEqual(
    done2.result.variants.map(v => [v.id, v.pooled.test]),
    done1.result.variants.map(v => [v.id, v.pooled.test]));
});

test('single-variant run only computes that variant', async () => {
  const store = createStore(':memory:');
  await store.init();
  const runner = mkRunner(store);
  const bad = await runner.start({ years: 3, instruments: ['EUR/USD'], variants: ['V9-nope'] }, 'phase4b');
  assert.equal(bad.status, 400);
  const out = await runner.start(
    { years: 3, instruments: ['EUR/USD', 'XAU/USD'], variants: ['V1-h4-d1'] }, 'phase4b');
  assert.equal(out.status, 202);
  assert.deepEqual(out.body.job.params.variants, ['V1-h4-d1']);
  const done = await waitJob(store, out.body.job.id);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.result.variants.length, 1);
  assert.equal(done.result.variants[0].id, 'V1-h4-d1');
  assert.equal(done.result.checkpoints.computed, 2, 'one pair per instrument');
  assert.match(done.result.note, /Single\/subset-variant run/);
});

test('interrupted job: last phase preserved; auto-resume continues, cap enforced', async () => {
  const store = createStore(':memory:');
  await store.init();
  const runner = mkRunner(store);
  const now = new Date().toISOString();
  await store.createBacktestJob({
    id: 'interrupted-1', status: 'running',
    params: { kind: 'phase4b', years: 3, instruments: ['EUR/USD'], variants: ['V1-h4-d1'] },
    progress: {
      phase: 'variants', detail: 'variant V1-h4-d1 · EUR/USD — bar 12000/20949',
      heartbeatAt: now, instrumentsDone: 0, instrumentsTotal: 1,
    },
    partial: {}, result: null, reportMarkdown: null, error: null,
    creditsUsed: 0, createdAt: now, updatedAt: now, finishedAt: null,
  });
  const interrupted = await runner.markInterruptedOnStartup();
  assert.equal(interrupted.length, 1);
  const marked = await store.getBacktestJob('interrupted-1');
  assert.equal(marked.status, 'interrupted');
  assert.match(marked.error, /bar 12000\/20949/, 'interruption point preserved');
  assert.match(marked.progress.interruptedDetail, /V1-h4-d1/);

  const resumed = await runner.autoResumeInterrupted();
  assert.equal(resumed.resumed, true);
  const done = await waitJob(store, resumed.job.id);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.params.autoResumeCount, 1);
  assert.equal(done.params.resumeOfJobId, 'interrupted-1');

  // Cap: a job already at MAX_AUTO_RESUMES never auto-resumes again.
  await store.createBacktestJob({
    id: 'interrupted-capped', status: 'interrupted',
    params: {
      kind: 'phase4b', years: 3, instruments: ['EUR/USD'],
      variants: ['V1-h4-d1'], autoResumeCount: MAX_AUTO_RESUMES,
    },
    progress: { phase: 'variants', detail: 'variant V1-h4-d1 · EUR/USD — bar 1/2' },
    partial: {}, result: null, reportMarkdown: null, error: 'interrupted',
    creditsUsed: 0, createdAt: new Date(Date.now() + 1000).toISOString(),
    updatedAt: now, finishedAt: now,
  });
  const capped = await runner.autoResumeInterrupted();
  assert.equal(capped.resumed, false);
  assert.match(capped.reason, /cap/);
});

test('phase4b endpoint accepts single variant from Admin UI payload', async () => {
  const store = createStore(':memory:');
  const app = createApp({
    store,
    env: { ADMIN_TOKEN: 'test-admin-token', ADMIN_EMAILS: 'admin@example.com', BACKTEST_PACE_MS: '0', BACKTEST_AUTO_RESUME_DELAY_MS: '60000' },
    backtestFetchImpl: async () => ({ candles: trendCandles(3000), creditsUsed: 5 }),
    sendTelegramImpl: async () => ({ sent: false }),
  });
  await app.init();
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const admin = { 'content-type': 'application/json', 'x-admin-token': 'test-admin-token' }; const _su=await fetch(base+'/api/auth/signup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'admin@example.com',password:'password123'})}); admin.cookie=_su.headers.get('set-cookie');
  try {
    const res = await fetch(`${base}/api/admin/backtest-phase4b`, {
      method: 'POST', headers: admin,
      body: JSON.stringify({ years: 3, instruments: ['EUR/USD'], variants: ['V2-adx40'] }),
    });
    assert.equal(res.status, 202);
    const { job } = await res.json();
    const deadline = Date.now() + 60000;
    let done = null;
    while (Date.now() < deadline) {
      const r = await fetch(`${base}/api/admin/backtest-phase4b/${job.id}`, { headers: admin });
      done = (await r.json()).job;
      if (['completed', 'failed', 'interrupted'].includes(done.status)) break;
      await new Promise(r2 => setTimeout(r2, 50));
    }
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    assert.deepEqual(done.result.variantsRun, ['V2-adx40']);
    assert.equal(done.result.checkpoints.computed, 1);
  } finally { app.server.close(); }
});
