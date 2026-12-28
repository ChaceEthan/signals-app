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
const { WAVE1, analyzeInstrument, portfolioFrom, gridSearch, buildMarkdownReport } = require('./backtest-report');

const HOUR = 3600000;
// ~6,250 H1 bars/year for forex (24x5), 5,000 bars per credit.
function estimatedCredits(years, instrumentCount) {
  const pagesPerInstrument = Math.max(1, Math.ceil((years * 6250) / 5000));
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
    if (runningJobId) {
      return { status: 409, body: { error: 'A Phase 4 backtest job is already running.', jobId: runningJobId } };
    }
    const existing = (await store.listBacktestJobs(5))
      .find(j => j.status === 'running' || j.status === 'queued');
    if (existing) {
      return { status: 409, body: { error: 'A Phase 4 backtest job is already running.', jobId: existing.id } };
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
    await store.updateBacktestJob(job.id, {
      status: 'running',
      progress: { ...job.progress, phase: 'fetching', startedAt: new Date(nowFn()).toISOString() },
    });
    const perInstrument = {};
    const tradesList = [];
    const dataBySymbol = {};
    let creditsUsed = 0;

    for (let idx = 0; idx < instruments.length; idx++) {
      const inst = instruments[idx];
      await store.updateBacktestJob(job.id, {
        progress: {
          phase: 'fetching', currentInstrument: inst.symbol,
          instrumentsDone: idx, instrumentsTotal: instruments.length,
          creditsEstimated: job.progress.creditsEstimated, creditsUsed,
        },
      });
      let fetched;
      try {
        fetched = await fetchHistory(inst, years, {
          onPage: () => {},
        });
      } catch (e) {
        // One instrument failing (budget exhausted mid-run, 429, provider
        // error) is recorded honestly; finished instruments stay saved.
        perInstrument[inst.symbol] = {
          data: `FETCH FAILED: ${e.message}`, verdict: 'insufficient data',
        };
        tradesList.push({ train: [], validation: [], test: [] });
        await store.updateBacktestJob(job.id, {
          partial: { perInstrument }, creditsUsed,
          progress: {
            phase: 'fetching', currentInstrument: inst.symbol,
            instrumentsDone: idx + 1, instrumentsTotal: instruments.length,
            creditsEstimated: job.progress.creditsEstimated, creditsUsed,
            lastError: `${inst.symbol}: ${e.message}`,
          },
        });
        if (e.code === 'budget_exceeded' || e.code === 'rate_limited') {
          throw new Error(`Aborted at ${inst.symbol}: ${e.message} Partial results for finished instruments are saved on this job.`);
        }
        continue;
      }
      creditsUsed += fetched.creditsUsed || 0;
      dataBySymbol[inst.symbol] = fetched.candles;
      await store.updateBacktestJob(job.id, {
        creditsUsed,
        progress: {
          phase: 'simulating', currentInstrument: inst.symbol,
          instrumentsDone: idx, instrumentsTotal: instruments.length,
          creditsEstimated: job.progress.creditsEstimated, creditsUsed,
          bars: fetched.candles.length,
        },
      });
      await sleepFn(0); // yield: keep API/scans responsive
      const { result, tradesByPeriod } = analyzeInstrument(inst, fetched.candles, calendar);
      perInstrument[inst.symbol] = result;
      tradesList.push(tradesByPeriod);
      // Partial save per instrument — spin-down loses nothing finished.
      await store.updateBacktestJob(job.id, {
        partial: { perInstrument }, creditsUsed,
        progress: {
          phase: 'fetching', currentInstrument: inst.symbol,
          instrumentsDone: idx + 1, instrumentsTotal: instruments.length,
          creditsEstimated: job.progress.creditsEstimated, creditsUsed,
        },
      });
      await sleepFn(0);
    }

    let grid = null;
    if (includeGrid) {
      await store.updateBacktestJob(job.id, {
        progress: {
          phase: 'grid', instrumentsDone: instruments.length,
          instrumentsTotal: instruments.length,
          creditsEstimated: job.progress.creditsEstimated, creditsUsed,
        },
      });
      grid = await gridSearch(instruments, dataBySymbol, calendar, {
        onProgress: () => {},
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
      },
      partial: { perInstrument },
      result: report,
      reportMarkdown: buildMarkdownReport(report),
      creditsUsed,
      finishedAt: new Date(nowFn()).toISOString(),
    });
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

  function publicJob(job) {
    if (!job) return job;
    return {
      ...job,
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
