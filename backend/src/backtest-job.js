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
 *  - Phase 4b memory/resume (after two interrupted runs on Render free
 *    512MB): instruments are processed ONE at a time — candles are loaded
 *    from the cache for a single instrument, all selected variants run on
 *    it, then candles + signal cache are released (gc hint) before the
 *    next instrument. Nothing holds all 8 instruments or all variant
 *    trades in RAM; checkpoints store summaries + compact trade rows.
 *    Each variant+instrument result is checkpointed to Postgres the
 *    moment it finishes; a new run with the same years/instruments
 *    resumes by skipping checkpointed pairs (reported as resumed count).
 *    A single variant can be run alone from the Admin UI. On startup an
 *    interrupted Phase 4b job auto-resumes at most MAX_AUTO_RESUMES times
 *    (recorded in params), then waits for a manual Run — so an OOM loop
 *    can never crash-loop the live scanner forever.
 */
const crypto = require('crypto');
const { WAVE1, analyzeInstrumentAsync, portfolioFrom, gridSearch, buildMarkdownReport } = require('./backtest-report');
const {
  VARIANTS, PROMOTION_GATE, evaluateVariantInstrument, assembleVariant,
  variantInstruments, selectVariant, promotionVerdict, buildPhase4bMarkdown,
} = require('./backtest4b');

const HOUR = 3600000;
// ~7,000 H1 bars/year for forex/metals (Sun evening–Fri evening week),
// 5,000 bars per credit. Live evidence 2026-12-28: 7 instruments used
// 35 credits = 5 pages each for 3 years, so the old 6,250/yr estimate
// (32 total) understated it; 3y x 8 is ~40, one instrument ~5.
function estimatedCredits(years, instrumentCount) {
  const pagesPerInstrument = Math.max(1, Math.ceil((years * 7000) / 5000));
  return pagesPerInstrument * instrumentCount;
}

// Phase 4b candle cache: identical history is fetched from Twelve Data
// once, then served from Postgres (candle_cache) for repeat research runs.
// Key = instrument + interval + range; an entry is fresh for
// BACKTEST_CACHE_MAX_AGE_DAYS (default 7) unless forceRefresh is set.
function candleCacheKey(symbol, years) {
  return `${symbol}|1h|${years}y`;
}
function cacheEntryFresh(meta, nowMs, maxAgeMs) {
  if (!meta || !meta.fetchedAt) return false;
  return nowMs - Date.parse(meta.fetchedAt) <= maxAgeMs;
}

const MAX_AUTO_RESUMES = 3;
// Checkpoint identity: same years + variant + instrument + data fingerprint
// (bars/range of the candle set). If history is refetched with a different
// range, the fingerprint changes and the pair is recomputed — a checkpoint
// is never silently reused against different data.
function checkpointKey({ years, variantId, symbol, dataFingerprint }) {
  return `phase4b|${years}y|${variantId}|${symbol}|${dataFingerprint || 'unknown'}`;
}
function dataFingerprint(candles) {
  if (!candles || !candles.length) return 'empty';
  return `${candles.length}:${candles[0].openTime}:${candles[candles.length - 1].openTime}`;
}
function heapMb() {
  try { return Math.round(process.memoryUsage().heapUsed / 1048576); } catch { return null; }
}
function gcHint() { if (typeof global.gc === 'function') { try { global.gc(); } catch { /* optional */ } } }

function validateParams(body = {}, registry, kind = 'phase4') {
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
  // Phase 4b variant selector: undefined = all 8 (resume-all default);
  // a single id (e.g. 'V1-h4-d1') runs only that variant so each run
  // comfortably fits Render free. Selection/promotion verdicts in a
  // single-variant run are computed over the variants present and the
  // report says so — run all/resume-all for the final verdict table.
  let variants = null;
  if (kind === 'phase4b' && body.variants !== undefined) {
    const list = Array.isArray(body.variants) ? body.variants : [body.variants];
    variants = [...new Set(list.map(v => String(v).trim()))].filter(Boolean);
    const known = VARIANTS.map(v => v.id);
    const bad = variants.filter(v => !known.includes(v));
    if (!variants.length || bad.length) {
      return { error: `variants must be a non-empty subset of (${known.join(', ')}); got: ${bad.join(', ') || '(empty)'}` };
    }
    variants = known.filter(id => variants.includes(id)); // canonical order
  }
  return {
    params: {
      kind: kind === 'phase4b' ? 'phase4b' : 'phase4',
      years, instruments: symbols,
      ...(kind === 'phase4b' ? { variants: variants || VARIANTS.map(v => v.id) } : {}),
      includeGrid: body.includeGrid === undefined ? true : Boolean(body.includeGrid),
      forceRefresh: Boolean(body.forceRefresh),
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
  const cacheMaxAgeMs = Number(env.BACKTEST_CACHE_MAX_AGE_DAYS || 7) * 24 * HOUR;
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

  async function start(body = {}, kind = 'phase4', internal = {}) {
    const validated = validateParams(body, registry, kind);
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

    // Candle-cache plan first: fresh cached instruments cost 0 credits and
    // need no API key/budget. Only misses are estimated/charged.
    let cacheMeta = [];
    try { cacheMeta = await store.listCandleCacheMeta(); } catch { cacheMeta = []; }
    const metaByKey = new Map(cacheMeta.map(m => [m.cacheKey, m]));
    const cacheHits = [];
    const cacheMisses = [];
    for (const inst of instruments) {
      const meta = metaByKey.get(candleCacheKey(inst.symbol, params.years));
      if (!params.forceRefresh && cacheEntryFresh(meta, nowFn(), cacheMaxAgeMs)) cacheHits.push(inst.symbol);
      else cacheMisses.push(inst.symbol);
    }
    const estimate = estimatedCredits(params.years, cacheMisses.length);
    params.cachePlan = { hits: cacheHits, misses: cacheMisses };
    if (internal.autoResumeCount) params.autoResumeCount = internal.autoResumeCount;
    if (internal.resumeOfJobId) params.resumeOfJobId = internal.resumeOfJobId;
    const nowIso = new Date(nowFn()).toISOString();
    const job = {
      id: crypto.randomUUID(), status: 'queued', params,
      progress: {
        phase: 'queued', instrumentsDone: 0, instrumentsTotal: instruments.length,
        creditsEstimated: estimate, cacheHits, cacheMisses,
        detail: cacheHits.length
          ? `candle cache: ${cacheHits.length} hit(s) (${cacheHits.join(', ')}), ${cacheMisses.length} to fetch (~${estimate} credits)`
          : `candle cache: no fresh entries, fetching ${cacheMisses.length} instrument(s) (~${estimate} credits)`,
      },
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

    if (cacheMisses.length && !fetchHistoryImpl
      && !(market && market.twelvedata && market.twelvedata.configured)) {
      return fail('TWELVEDATA_API_KEY is not set in host env — backtest cannot fetch history. Set it in Render env only, never in chat/GitHub.', 503);
    }
    const budget = budgetStatus();
    if (cacheMisses.length && budget && estimate + reserve > budget.remainingToday) {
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

    return {
      status: 202,
      body: { job: publicJob(job), poll: `/api/admin/backtest-${params.kind}/${job.id}` },
    };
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
    const cacheInfo = {}; // symbol -> 'hit' | 'miss' | 'refresh'
    let creditsUsed = 0;

    // Cache-first history fetch shared by Phase 4 and 4b: a fresh Postgres
    // candle_cache entry costs 0 Twelve Data credits; a miss fetches (paced,
    // budget-shared, timeout-guarded) and stores the candles for next time.
    async function fetchInstrumentCached(inst, base) {
      const cacheKey = candleCacheKey(inst.symbol, years);
      if (!job.params.forceRefresh) {
        const cached = await store.getCandleCache(cacheKey).catch(() => null);
        if (cached && cached.candles && cached.candles.length
          && cacheEntryFresh(cached, nowFn(), cacheMaxAgeMs)) {
          cacheInfo[inst.symbol] = 'hit';
          await setProgress({
            ...base, phase: 'fetching',
            detail: `${inst.symbol}: candle cache HIT (${cached.bars} bars, fetched ${String(cached.fetchedAt).slice(0, 10)}) — 0 credits`,
            cache: 'hit',
          });
          return { candles: cached.candles, creditsUsed: 0, cache: 'hit' };
        }
      }
      await setProgress({ ...base, phase: 'fetching', detail: `fetching ${inst.symbol} history (page 1…)` });
      const fetched = await withTimeout(fetchHistory(inst, years, {
        onPage: async (info) => {
          await setProgress({
            ...base, phase: 'fetching',
            detail: `fetching ${inst.symbol} page ${info.page} done (${info.barsTotal ?? info.bars} bars so far`
              + `${info.oldest ? `, oldest ${info.oldest.slice(0, 10)}` : ''}); pacing before next page`,
            fetchPage: info.page, barsSoFar: info.barsTotal ?? info.bars,
          });
        },
      }), fetchTimeoutMs, inst.symbol);
      cacheInfo[inst.symbol] = job.params.forceRefresh ? 'refresh' : 'miss';
      try {
        const candles = fetched.candles || [];
        await store.putCandleCache({
          cacheKey, symbol: inst.symbol, interval: '1h',
          rangeLabel: `${years}y`, years, bars: candles.length,
          rangeStart: candles.length ? new Date(candles[0].openTime).toISOString() : null,
          rangeEnd: candles.length ? new Date(candles[candles.length - 1].openTime).toISOString() : null,
          fetchedAt: new Date(nowFn()).toISOString(), candles,
        });
      } catch (e) {
        // Cache write failure must not lose the run; it is reported in logs
        // and the next run simply refetches.
        log(`candle cache write failed for ${inst.symbol}: ${e.message}`);
      }
      return { ...fetched, cache: cacheInfo[inst.symbol] };
    }

    function cacheSummary(info) {
      const hits = Object.entries(info).filter(([, v]) => v === 'hit').map(([k]) => k);
      const misses = Object.entries(info).filter(([, v]) => v !== 'hit').map(([k]) => k);
      return {
        hits, misses,
        summary: `${hits.length} hit(s)${hits.length ? ` (${hits.join(', ')})` : ''}, `
          + `${misses.length} fetched${misses.length ? ` (${misses.join(', ')})` : ''}`
          + (store.status && store.status().mode === 'json'
            ? ' — JSON storage: cache is process-local only, empty after restart'
            : ' — Postgres candle_cache'),
      };
    }

    // Phase 4b, memory-light + resumable: ONE instrument at a time.
    // Load its candles from cache/fetch, run every selected variant on
    // it (checkpointing each variant+instrument pair to Postgres the
    // moment it finishes), then release candles + signal cache before
    // the next instrument. A restart/OOM loses at most the pair in
    // flight; the next run skips checkpointed pairs (resumed count).
    async function runPhase4b() {
      const selectedVariants = VARIANTS.filter(v => (job.params.variants || []).includes(v.id));
      const variantsToRun = selectedVariants.length ? selectedVariants : VARIANTS;
      // Existing checkpoints for this years value, keyed for O(1) skip.
      let existing = [];
      try { existing = await store.listBacktestCheckpoints({ kind: 'phase4b', years }); }
      catch (e) { log(`checkpoint list failed (continuing without resume): ${e.message}`); }
      const checkpointByKey = new Map(existing.map(c => [c.checkpointKey, c]));
      const perVariantInstrument = {}; // variantId -> { symbol: checkpointResult }
      for (const v of variantsToRun) perVariantInstrument[v.id] = {};
      let resumed = 0;
      let computed = 0;
      const totalPairs = variantsToRun.reduce(
        (n, v) => n + variantInstruments(v, instruments).length, 0);
      let pairsDone = 0;

      const partialVariantsNow = () => {
        const out = {};
        for (const v of variantsToRun) {
          const doneSymbols = Object.keys(perVariantInstrument[v.id]);
          if (!doneSymbols.length) continue;
          const assembled = assembleVariant(v, instruments, perVariantInstrument[v.id]);
          out[v.id] = {
            name: v.name, candidate: v.candidate,
            trainValidation: assembled.trainValidation, test: assembled.pooled.test,
            instrumentsDone: doneSymbols.length,
            instrumentsTotal: variantInstruments(v, instruments).length,
          };
        }
        return out;
      };

      for (let idx = 0; idx < instruments.length; idx++) {
        const inst = instruments[idx];
        const scopedVariants = variantsToRun.filter(
          v => variantInstruments(v, instruments).some(i => i.symbol === inst.symbol));
        const base = {
          currentInstrument: inst.symbol,
          instrumentsDone: idx, instrumentsTotal: instruments.length,
          creditsEstimated: job.progress.creditsEstimated, creditsUsed,
          variantsTotal: variantsToRun.length, resumed, computed,
          pairsDone, pairsTotal: totalPairs, heapMb: heapMb(),
        };
        let candles = null;
        try {
          const fetched = await fetchInstrumentCached(inst, base);
          creditsUsed += fetched.creditsUsed || 0;
          candles = fetched.candles;
          const fingerprint = dataFingerprint(candles);
          // Signal cache lives only for this instrument, then is dropped.
          const signalCache = new Map();
          for (const variant of scopedVariants) {
            const key = checkpointKey({
              years, variantId: variant.id, symbol: inst.symbol, dataFingerprint: fingerprint,
            });
            const hit = checkpointByKey.get(key);
            if (hit && hit.result) {
              perVariantInstrument[variant.id][inst.symbol] = hit.result;
              resumed += 1; pairsDone += 1;
              await setProgress({
                ...base, phase: 'variants', variant: variant.id, creditsUsed,
                resumed, computed, pairsDone, heapMb: heapMb(),
                detail: `resumed checkpoint ${variant.id} · ${inst.symbol} (skipped, ${resumed} resumed so far)`,
              }, { creditsUsed, partial: { cache: cacheInfo, variants: partialVariantsNow(), checkpoints: { resumed, computed } } });
              continue;
            }
            let lastHeartbeatBar = 0;
            const result = await evaluateVariantInstrument(variant, inst, candles, calendar, {
              signalCache,
              onProgress: (info) => {
                if (info.bar - lastHeartbeatBar >= 4000) {
                  lastHeartbeatBar = info.bar;
                  setProgress({
                    ...base, phase: 'variants', variant: variant.id, creditsUsed,
                    resumed, computed, pairsDone, heapMb: heapMb(),
                    detail: `variant ${variant.id} · ${inst.symbol} — bar ${info.bar}/${info.bars} (heap ${heapMb()}MB)`,
                  }).catch(() => {});
                }
              },
            });
            // Checkpoint FIRST, then count it: if the process dies right
            // after, the pair is still resumable.
            try {
              await store.putBacktestCheckpoint({
                checkpointKey: key, kind: 'phase4b', variantId: variant.id,
                symbol: inst.symbol, years, dataFingerprint: fingerprint,
                result, createdAt: new Date(nowFn()).toISOString(),
              });
            } catch (e) {
              log(`checkpoint write failed for ${variant.id} ${inst.symbol}: ${e.message}`);
            }
            perVariantInstrument[variant.id][inst.symbol] = result;
            computed += 1; pairsDone += 1;
            await setProgress({
              ...base, phase: 'variants', variant: variant.id, creditsUsed,
              resumed, computed, pairsDone, heapMb: heapMb(),
              detail: `checkpointed ${variant.id} · ${inst.symbol} (${pairsDone}/${totalPairs} pairs, ${resumed} resumed, heap ${heapMb()}MB)`,
            }, { creditsUsed, partial: { cache: cacheInfo, variants: partialVariantsNow(), checkpoints: { resumed, computed } } });
          }
          signalCache.clear();
        } catch (e) {
          cacheInfo[inst.symbol] = cacheInfo[inst.symbol] || 'failed';
          await setProgress({
            ...base, phase: 'variants', creditsUsed, resumed, computed, pairsDone,
            detail: `${inst.symbol} failed (recorded, continuing): ${e.message}`,
            lastError: `${inst.symbol}: ${e.message}`,
          }, { creditsUsed, partial: { cache: cacheInfo, variants: partialVariantsNow(), checkpoints: { resumed, computed } } });
          if (e.code === 'budget_exceeded' || e.code === 'rate_limited') {
            throw new Error(`Aborted at ${inst.symbol}: ${e.message} Checkpoints saved so far resume on the next run.`);
          }
        } finally {
          candles = null; // release before next instrument
          gcHint();
        }
        await setProgress({
          ...base, phase: 'variants', instrumentsDone: idx + 1, creditsUsed,
          resumed, computed, pairsDone, heapMb: heapMb(),
          detail: `${inst.symbol} done (${pairsDone}/${totalPairs} pairs, ${resumed} resumed, ${computed} computed, heap ${heapMb()}MB)`,
        }, { creditsUsed, partial: { cache: cacheInfo, variants: partialVariantsNow(), checkpoints: { resumed, computed } } });
      }

      const variantResults = variantsToRun.map(
        v => assembleVariant(v, instruments, perVariantInstrument[v.id]));
      const selectedVariantId = selectVariant(variantResults);
      for (const result of variantResults) {
        result.verdict = promotionVerdict(result, selectedVariantId);
      }
      const report = {
        kind: 'phase4b',
        generatedAt: new Date(nowFn()).toISOString(),
        source: `Twelve Data free Basic, H1, ${years} years (candle cache first; own research only; key never left host env)`,
        cache: cacheSummary(cacheInfo),
        checkpoints: { resumed, computed, totalPairs },
        variantsRun: variantsToRun.map(v => v.id),
        creditsUsed,
        promotionGate: PROMOTION_GATE,
        selectedVariantId,
        variants: variantResults,
        note: 'Live signal config NOT changed by this run. A PROMOTE verdict is a candidate for Isaac decision + paper trading, not proof of future profit.'
          + (variantsToRun.length < VARIANTS.length
            ? ' Single/subset-variant run: selection and verdicts cover only the variants present — run all (resume) for the final table; checkpointed pairs are skipped.'
            : ''),
      };
      await store.updateBacktestJob(job.id, {
        status: 'completed',
        progress: {
          phase: 'completed', instrumentsDone: instruments.length,
          instrumentsTotal: instruments.length,
          variantsDone: variantsToRun.length, variantsTotal: variantsToRun.length,
          creditsEstimated: job.progress.creditsEstimated, creditsUsed,
          resumed, computed, pairsDone, pairsTotal: totalPairs, heapMb: heapMb(),
          heartbeatAt: new Date(nowFn()).toISOString(),
          detail: `completed — ${resumed} pair(s) resumed from checkpoints, ${computed} computed; `
            + `selected on train+validation: ${selectedVariantId || 'none'}`,
        },
        partial: { cache: cacheInfo, variants: partialVariantsNow(), checkpoints: { resumed, computed } },
        result: report,
        reportMarkdown: buildPhase4bMarkdown(report),
        creditsUsed,
        finishedAt: new Date(nowFn()).toISOString(),
      });
      log(`job ${job.id.slice(0, 8)} phase4b completed (credits ${creditsUsed}, resumed ${resumed}, computed ${computed}, selected ${selectedVariantId})`);
      return report;
    }

    if (job.params.kind === 'phase4b') {
      return runPhase4b();
    }

    for (let idx = 0; idx < instruments.length; idx++) {
      const inst = instruments[idx];
      const base = {
        currentInstrument: inst.symbol,
        instrumentsDone: idx, instrumentsTotal: instruments.length,
        creditsEstimated: job.progress.creditsEstimated, creditsUsed,
      };
      let fetched;
      try {
        fetched = await fetchInstrumentCached(inst, base);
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
      cache: cacheSummary(cacheInfo),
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

  /** Startup: a job still queued/running means the process died mid-run.
   * The last phase/detail/heartbeat are preserved in progress + error so
   * the interruption point (e.g. 'variant V1-h4-d1 · EUR/USD — bar
   * 12000/20949') is never lost. Returns the interrupted jobs. */
  async function markInterruptedOnStartup() {
    const jobs = await store.listBacktestJobs(50);
    const interrupted = [];
    for (const job of jobs) {
      if (job.status === 'running' || job.status === 'queued') {
        const last = job.progress || {};
        const lastDetail = [last.phase, last.detail].filter(Boolean).join(' · ');
        await store.updateBacktestJob(job.id, {
          status: 'interrupted',
          error: 'Server restarted/spun down during the run'
            + (lastDetail ? ` (last phase: ${lastDetail})` : '')
            + '. Checkpoints/partials saved are intact; the next Phase 4b run resumes from them.',
          progress: {
            ...last, interruptedAt: new Date(nowFn()).toISOString(),
            interruptedDetail: lastDetail || null,
          },
          finishedAt: new Date(nowFn()).toISOString(),
        });
        interrupted.push({ ...job, status: 'interrupted' });
      }
    }
    return interrupted;
  }

  /**
   * Guarded auto-resume: if the latest Phase 4b job was interrupted and
   * it has auto-resumed fewer than MAX_AUTO_RESUMES times, start a resume
   * run with identical params (checkpoints make it continue, ~0 credits
   * when the candle cache is fresh). After the cap it waits for Isaac's
   * manual Run, so an OOM loop cannot crash-loop the live scanner.
   * Disable with BACKTEST_AUTO_RESUME=0.
   */
  async function autoResumeInterrupted() {
    if (String(env.BACKTEST_AUTO_RESUME ?? '1') === '0') return { resumed: false, reason: 'disabled' };
    if (runningJobId) return { resumed: false, reason: 'job already running' };
    const jobs = await store.listBacktestJobs(20);
    const latest = jobs.find(j => j.params && j.params.kind === 'phase4b');
    if (!latest || latest.status !== 'interrupted') {
      return { resumed: false, reason: 'no interrupted phase4b job' };
    }
    const count = Number(latest.params.autoResumeCount || 0);
    if (count >= MAX_AUTO_RESUMES) {
      log(`auto-resume cap reached (${count}/${MAX_AUTO_RESUMES}) for job ${latest.id.slice(0, 8)} — waiting for manual Run`);
      return { resumed: false, reason: `auto-resume cap ${MAX_AUTO_RESUMES} reached` };
    }
    const { kind, cachePlan, autoResumeCount, resumeOfJobId, ...body } = latest.params;
    log(`auto-resuming interrupted phase4b job ${latest.id.slice(0, 8)} (attempt ${count + 1}/${MAX_AUTO_RESUMES})`);
    const out = await start(body, 'phase4b', {
      autoResumeCount: count + 1, resumeOfJobId: latest.id,
    });
    return { resumed: out.status === 202, status: out.status, job: out.body && out.body.job };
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
        + 'Run Phase 4b again to resume from checkpoints (~0 credits with fresh cache), or run a single variant/instrument to finish a piece.'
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
    start, markInterruptedOnStartup, autoResumeInterrupted, publicJob,
    get runningJobId() { return runningJobId; },
  };
}

module.exports = {
  createBacktestJobRunner, validateParams, estimatedCredits, WAVE1,
  candleCacheKey, cacheEntryFresh, checkpointKey, dataFingerprint, MAX_AUTO_RESUMES,
};
