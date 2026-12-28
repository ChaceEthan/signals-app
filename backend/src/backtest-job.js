'use strict';
/**
 * Phase 4 admin backtest job — runs ON the server (Render), where
 * TWELVEDATA_API_KEY already lives in env. The key never leaves the host:
 * not in chat, GitHub, logs, or API responses.
 *
 * Render free reality, handled honestly:
 *  - Async in-process job: POST returns 202 + job id immediately; the work
 *    continues while the instance stays awake. Polling GET keeps it awake.
 *  - Partial per-instrument results are persisted as each instrument
 *    finishes (Postgres when DATABASE_URL is set), so a spin-down loses
 *    at most the instrument in flight. A job found still 'running' at
 *    startup is marked 'interrupted' with its partial results intact —
 *    never silently completed, never silently dropped.
 *  - Fetching goes through the SAME Twelve Data RequestBudget as live
 *    scanning (daily cap + 8/min pacing). Before starting we require
 *    estimated credits + a reserve for live scanning to fit in today's
 *    remaining budget; otherwise the job is recorded as failed with the
 *    reason instead of starving the scanner.
 *  - CPU chunks yield to the event loop between instruments/configs so
 *    scans and API stay responsive.
 */
const crypto = require('crypto');
const { WAVE1, analyzeInstrumentAsync, portfolioFrom, gridSearch, buildMarkdownReport } = require('./backtest-report');

const HOUR = 3600000;
// ~7,000 H1 bars/year for forex/metals (Sun evening–Fri evening week),
// 5,000 bars per credit. Live evidence 2026-12-28: 7 instruments used
// 35 credits = 5 pages each for 3 years, so the old 6,250/yr estimate
// (32 total) understated it; 3y x 8 is ~40, one instrument ~5.
function estimatedCredits(years, instrumentCount) {
  const pagesPerInstrument = Math.max(1, Math.ceil((years * 7000) / 5000));
  return pagesPerInstrument * instrumentCount;
}

function validateParams(body = {}, registry) {
  const years = body.years === undefined ? 3 : Number(body.years);
  if (!Number.isInteger(years) || years < 1 || years > 5) {
    return { error: 'years must be an integer between 1 and 5' };
  }
  let symbols = WAVE1;
  if (body.instruments !== undefined) {
    if (!Array.isArray(body.instruments) || !body.instruments.length) {
      return { error: 'instruments must be a non-empty array of wave-1 symbols' };
    }
    symbols = [...new Set(body.instruments.map(s => String(s).trim().toUpperCase()))];
    const bad = symbols.filter(s => !WAVE1.includes(s));
    if (bad.length) {
      return { error: `instruments limited to wave-1 forex/metals (${WAVE1.join(', ')}); got: ${bad.join(', ')}` };
    }
  }
  const instruments = symbols.map(s => registry.find(i => i.symbol === s)).filter(Boolean);
  if (instruments.length !== symbols.length) return { error: 'instrument not found in registry' };
  return {
    params: {
      years, instruments: symbols,
      includeGrid: body.includeGrid === undefined ? true : Boolean(body.includeGrid),
    },
    instruments,
  };
}

function createBacktestJobRunner({
  store, registry, market, env = process.env, calendar = null,
  fetchHistoryImpl = null, // test injection: (instrument, years, {onPage}) => {candles, creditsUsed}
  nowFn = Date.now,
  sleepFn = ms => new Promise(r => setTimeout(r, ms)),
} = {}) {
  let runningJobId = null;
  // Extra pacing on top of the shared budget: at most ~6 backtest
  // credits/minute, leaving headroom in the 8/min window for live scans.
  const paceMs = Number(env.BACKTEST_PACE_MS || 10000);
  const reserve = Number(env.BACKTEST_BUDGET_RESERVE || 150);
  // Hard per-instrument fetch ceiling: a stalled provider/body/budget wait
  // is recorded as FETCH FAILED for that instrument and the job moves on,
  // instead of looking stuck forever. Simulation is chunked/async, so it
  // heartbeats rather than needing a kill switch.
  const fetchTimeoutMs = Number(env.BACKTEST_FETCH_TIMEOUT_MS || 240000);
  const log = (...a) => console.log('[backtest]', ...a);

  const fetchHistory = fetchHistoryImpl || (async (instrument, years, { onPage }) => {
    let lastPageAt = 0;
    return market.twelvedata.fetchHistory(instrument, {
      years, now: nowFn(),
      onPage: async (info) => {
        if (onPage) onPage(info);
        const wait = paceMs - (nowFn() - lastPageAt);
        lastPageAt = nowFn();
        if (wait > 0 && paceMs > 0) await sleepFn(wait);
      },
    });
  });

  function budgetStatus() {
    return market && market.budget ? market.budget.status(nowFn()) : null;
  }

  async function start(body = {}) {
    const validated = validateParams(body, registry);
    if (validated.error) return { status: 400, body: { error: validated.error } };
    const { params, instruments } = validated;
    const existing = (await store.listBacktestJobs(5))
      .find(j => j.status === 'running' || j.status === 'queued');
    if (runningJobId || existing) {
      const job = existing || await store.getBacktestJob(runningJobId);
      return {
        status: 409,
        body: {
          error: 'A Phase 4 backtest job is already running — showing that job instead of starting a second one. '
            + 'Keep this page open; if its heartbeat is old, check Render Logs.',
          jobId: job ? job.id : runningJobId,
          job: job ? publicJob(job) : null,
        },
      };
    }

    const estimate = estimatedCredits(params.years, instruments.length);
    const nowIso = new Date(nowFn()).toISOString();
    const job = {
      id: crypto.randomUUID(), status: 'queued', params,
      progress: { phase: 'queued', instrumentsDone: 0, instrumentsTotal: instruments.length, creditsEstimated: estimate },
      partial: {}, result: null, reportMarkdown: null, error: null,
      creditsUsed: 0, createdAt: nowIso, updatedAt: nowIso, finishedAt: null,
    };

    const fail = async (reason, httpStatus) => {
      job.status = 'failed';
      job.error = reason;
      job.finishedAt = new Date(nowFn()).toISOString();
      job.progress = { ...job.progress, phase: 'failed' };
      await store.createBacktestJob(job);
      return { status: httpStatus, body: { error: reason, job: publicJob(job) } };
    };

    if (!fetchHistoryImpl && !(market && market.twelvedata && market.twelvedata.configured)) {
      return fail('TWELVEDATA_API_KEY is not set in host env — backtest cannot fetch history. Set it in Render env only, never in chat/GitHub.', 503);
    }
    const budget = budgetStatus();
    if (budget && estimate + reserve > budget.remainingToday) {
      return fail(
        `Twelve Data budget insufficient today: backtest needs ~${estimate} credits + ${reserve} reserve for live scanning, `
        + `but only ${budget.remainingToday}/${budget.dailyCap} remain. Try again tomorrow (UTC) or fewer years/instruments.`,
        409);
    }

    await store.createBacktestJob(job);
    runningJobId = job.id;
    // Fire and forget in-process; every step persists progress/partials.
    run(job, instruments).catch(async (e) => {
      console.error('backtest job failed:', e.message);
      try {
        await store.updateBacktestJob(job.id, {
          status: 'failed', error: String(e.message || e).slice(0, 500),
          finishedAt: new Date(nowFn()).toISOString(),
        });
      } catch { /* store itself failing: nothing more we can record */ }
    }).finally(() => { if (runningJobId === job.id) runningJobId = null; });

    return { status: 202, body: { job: publicJob(job), poll: `/api/admin/backtest-phase4/${job.id}` } };
  }

  async function run(job, instruments) {
    const { years, includeGrid } = job.params;
    // Every progress write carries a heartbeat + human detail, so the UI
    // (and Isaac) can tell 'slow on Render free' from 'actually stuck'.
    const setProgress = async (progress, patch = {}) => {
      const full = { ...progress, heartbeatAt: new Date(nowFn()).toISOString() };
      log(`job ${job.id.slice(0, 8)} ${full.phase}`
        + (full.currentInstrument ? ` ${full.currentInstrument}` : '')
        + (full.detail ? ` — ${full.detail}` : '')
        + ` (${full.instrumentsDone}/${full.instrumentsTotal}, credits ${full.creditsUsed ?? 0})`);
      await store.updateBacktestJob(job.id, { ...patch, progress: full });
    };
    await setProgress(
      { ...job.progress, phase: 'fetching', startedAt: new Date(nowFn()).toISOString(), detail: 'starting' },
      { status: 'running' });
    const perInstrument = {};
    const tradesList = [];
    const dataBySymbol = {};
    let creditsUsed = 0;

    for (let idx = 0; idx < instruments.length; idx++) {
      const inst = instruments[idx];
      const base = {
        currentInstrument: inst.symbol,
        instrumentsDone: idx, instrumentsTotal: instruments.length,
        creditsEstimated: job.progress.creditsEstimated, creditsUsed,
      };
      await setProgress({ ...base, phase: 'fetching', detail: `fetching ${inst.symbol} history (page 1…)` });
      let fetched;
      try {
        fetched = await withTimeout(fetchHistory(inst, years, {
          onPage: async (info) => {
            await setProgress({
              ...base, phase: 'fetching',
              detail: `fetching ${inst.symbol} page ${info.page} done (${info.barsTotal ?? info.bars} bars so far`
                + `${info.oldest ? `, oldest ${info.oldest.slice(0, 10)}` : ''}); pacing before next page`,
              fetchPage: info.page, barsSoFar: info.barsTotal ?? info.bars,
            });
          },
        }), fetchTimeoutMs, inst.symbol);
      } catch (e) {
        // One instrument failing (budget exhausted mid-run, 429, provider
        // error) is recorded honestly; finished instruments stay saved.
        perInstrument[inst.symbol] = {
          data: `FETCH FAILED: ${e.message}`, verdict: 'insufficient data',
        };
        tradesList.push({ train: [], validation: [], test: [] });
        await setProgress({
          ...base, phase: 'fetching', instrumentsDone: idx + 1,
          detail: `${inst.symbol} fetch failed (recorded, continuing): ${e.message}`,
          lastError: `${inst.symbol}: ${e.message}`,
        }, { partial: { perInstrument }, creditsUsed });
        if (e.code === 'budget_exceeded' || e.code === 'rate_limited') {
          throw new Error(`Aborted at ${inst.symbol}: ${e.message} Partial results for finished instruments are saved on this job.`);
        }
        continue;
      }
      creditsUsed += fetched.creditsUsed || 0;
      dataBySymbol[inst.symbol] = fetched.candles;
      base.creditsUsed = creditsUsed;
      await setProgress({
        ...base, phase: 'simulating', bars: fetched.candles.length,
        detail: `simulating ${inst.symbol} (${fetched.candles.length} bars)`,
      }, { creditsUsed });
      let lastHeartbeatChunk = 0;
      const { result, tradesByPeriod } = await analyzeInstrumentAsync(inst, fetched.candles, calendar, {
        onChunk: (i) => {
          // Heartbeat at most every ~2,000 bars: visible life without
          // hammering Postgres from the simulation loop.
          if (i - lastHeartbeatChunk >= 2000) {
            lastHeartbeatChunk = i;
            setProgress({
              ...base, phase: 'simulating', bars: fetched.candles.length,
              detail: `simulating ${inst.symbol} — bar ${i}/${fetched.candles.length}`,
            }).catch(() => {});
          }
        },
      });
      perInstrument[inst.symbol] = result;
      tradesList.push(tradesByPeriod);
      // Partial save per instrument — spin-down loses nothing finished.
      await setProgress({
        ...base, phase: 'fetching', instrumentsDone: idx + 1,
        detail: `${inst.symbol} done: ${result.verdict}`,
      }, { partial: { perInstrument }, creditsUsed });
    }

    let grid = null;
    if (includeGrid) {
      const gridBase = {
        instrumentsDone: instruments.length, instrumentsTotal: instruments.length,
        creditsEstimated: job.progress.creditsEstimated, creditsUsed,
      };
      await setProgress({ ...gridBase, phase: 'grid', detail: 'parameter grid (train only) starting — this is the slowest phase on Render free' });
      let lastGridLog = '';
      grid = await gridSearch(instruments, dataBySymbol, calendar, {
        onProgress: (info) => {
          const detail = `grid config ${info.configIndex}/${info.configTotal}`
            + (info.instrument ? ` · ${info.instrument}` : '');
          if (detail === lastGridLog) return;
          lastGridLog = detail;
          setProgress({ ...gridBase, phase: 'grid', detail, gridConfig: info.configIndex, gridConfigTotal: info.configTotal })
            .catch(() => {});
        },
      });
    }

    const report = {
      generatedAt: new Date(nowFn()).toISOString(),
      source: `Twelve Data free Basic, H1, ${years} years, run on server via admin endpoint (own research only; key never left host env)`,
      perInstrument,
      portfolio: portfolioFrom(tradesList),
      grid,
      creditsUsed,
    };
    await store.updateBacktestJob(job.id, {
      status: 'completed',
      progress: {
        phase: 'completed', instrumentsDone: instruments.length,
        instrumentsTotal: instruments.length,
        creditsEstimated: job.progress.creditsEstimated, creditsUsed,
        heartbeatAt: new Date(nowFn()).toISOString(), detail: 'completed',
      },
      partial: { perInstrument },
      result: report,
      reportMarkdown: buildMarkdownReport(report),
      creditsUsed,
      finishedAt: new Date(nowFn()).toISOString(),
    });
    log(`job ${job.id.slice(0, 8)} completed (credits ${creditsUsed})`);
    return report;
  }

  /** Startup: a job still queued/running means the process died mid-run. */
  async function markInterruptedOnStartup() {
    const jobs = await store.listBacktestJobs(50);
    let marked = 0;
    for (const job of jobs) {
      if (job.status === 'running' || job.status === 'queued') {
        await store.updateBacktestJob(job.id, {
          status: 'interrupted',
          error: 'Server restarted/spun down during the run. Partial per-instrument results saved on this job are intact; start a new job to finish.',
          finishedAt: new Date(nowFn()).toISOString(),
        });
        marked += 1;
      }
    }
    return marked;
  }

  function withTimeout(promise, ms, symbol) {
    if (!ms || ms <= 0) return promise;
    let timer = null;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const e = new Error(
            `${symbol}: history fetch timed out after ${Math.round(ms / 1000)}s `
            + '(provider/body/budget wait stalled) — recorded as FETCH FAILED, job continues with other instruments. '
            + 'Note: the underlying request may still consume a Twelve Data credit.');
          e.code = 'fetch_timeout';
          reject(e);
        }, ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  function publicJob(job) {
    if (!job) return job;
    const heartbeatAt = job.progress && job.progress.heartbeatAt;
    const heartbeatAgeSeconds = heartbeatAt
      ? Math.max(0, Math.round((nowFn() - Date.parse(heartbeatAt)) / 1000)) : null;
    const staleWarning = (job.status === 'running' || job.status === 'queued')
      && heartbeatAgeSeconds !== null && heartbeatAgeSeconds > 180
      ? `No heartbeat for ${Math.round(heartbeatAgeSeconds / 60)} min — the job may be stuck or the server restarted. `
        + 'Check Render dashboard → signals-app → Logs for [backtest] lines; partial results below are saved. '
        + 'You can run a single instrument (e.g. XAU/USD only, ~5 credits) to finish the missing piece.'
      : null;
    return {
      ...job,
      heartbeatAgeSeconds,
      staleWarning,
      storageWarning: store.status && store.status().mode === 'json'
        ? 'JSON storage (no DATABASE_URL): job/report are EPHEMERAL on Render free and lost on redeploy. Set DATABASE_URL in host env for Postgres persistence.'
        : null,
      note: 'Job runs in-process on Render free: keep this page open/polling so the instance stays awake. Partial results are saved per instrument.',
    };
  }

  return {
    start, markInterruptedOnStartup, publicJob,
    get runningJobId() { return runningJobId; },
  };
}

module.exports = { createBacktestJobRunner, validateParams, estimatedCredits, WAVE1 };
