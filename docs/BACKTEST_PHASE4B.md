# Phase 4b — Evidence-Based Algorithm Improvement

Status: **harness built, not yet run.** This file is the pre-registered
methodology + empty results template. The run itself happens in the app
(Admin card → **Run Phase 4b variants**) because the Twelve Data key lives
only in Render env; the generated report from that run replaces the
"Results" section below.

## Why

Phase 4 (3-year backtest, untouched test period) measured the live v2
trend engine on forex/metals:

| Instrument | Test trades | Test expectancy | Verdict |
|---|---:|---:|---|
| EUR/USD | 80 | −0.271R | inconclusive (CI spans zero) |
| GBP/USD | 79 | −0.28R | inconclusive |
| USD/JPY | 77 | −0.389R | **no edge (CI below zero)** |
| USD/CHF | 58 | −0.267R | inconclusive |
| USD/CAD | 71 | −0.145R | inconclusive |
| AUD/USD | 73 | −0.325R | inconclusive |
| NZD/USD | 79 | −0.528R | **no edge (CI below zero)** |
| XAU/USD | 87 | +0.024R | inconclusive (≈breakeven) |

Conclusion so far: v2 (tuned on crypto, where out-of-sample was a small
+0.032R/trade) has **no demonstrated forex edge**. Signals stay
paper/unvalidated and must not be sold. Phase 4b tests whether a small
set of pre-registered changes does better — honestly, with protection
against data-mining.

## Pre-registered variants (fixed before running)

| ID | Variant | Scope | Hypothesis |
|---|---|---|---|
| V0-baseline | Live v2 config | wave-1 (7 majors + gold) | Control; must reproduce Phase 4 |
| V1-h4-d1 | H4 signals + D1 trend | wave-1 | Majors whipsaw on H1; slower signals trade less chop, costs weigh less |
| V2-adx40 | ADX ≥ 40 | wave-1 | Only very strong trends overcome spread/swap on majors |
| V3-score6 | Score ≥ 6/7 | wave-1 | 5/7 confluence is crypto-tuned, too permissive for forex |
| V4-london-ny | London+NY session entries only | wave-1 | Liquid-session entries trend cleaner, spreads tighter |
| V5-wide-stop-trail | SL 2.5×ATR, trail 6×ATR | wave-1 | Majors retrace deeper; wider geometry avoids shake-outs |
| V6-mean-reversion | Fade RSI extremes (35/65), ADX<25, ≥1×ATR from EMA50, SL 1.5×ATR, trail 2×ATR, 72h time stop | majors only | Majors range more than trend; different strategy family for chop |
| V7-gold-session | Gold only, London+NY | XAU/USD | Gold was the only non-negative instrument; session filter may make it real |

Rules: no variant may be added, removed, or re-tuned after seeing Phase 4b
results. A new hypothesis needs a new untouched confirmation period
(future paper trading), not this same test period.

## Evaluation

- Same H1 execution, exits, costs (spread+slippage+adverse swap), 4h
  cooldown, news windows, and chronological **50/25/25
  train/validation/untouched-test** split as Phase 4. Variants differ only
  in the one thing each hypothesis names.
- **Selection on train+validation only:** the candidate with the highest
  pooled train+validation expectancy (≥50 trades) is "the" Phase 4b
  hypothesis. Test results are reported once per variant; only the
  selected candidate can be promoted — other variants' test numbers are
  exploratory.
- **Promotion gate (defined upfront):** pooled test trades ≥ 50, test
  expectancy > 0R, bootstrap CI95 lower bound > −0.05R, **and**
  train+validation expectancy > 0.
- **Multiple testing:** 7 candidates are compared, so a Bonferroni-adjusted
  CI (alpha 0.05/7) is reported next to the plain CI95. The gate uses the
  plain CI as pre-registered; the adjusted CI is the honest caution.
- Per-instrument and pooled results, session/direction breakdowns, and
  blocked-entry counts (news/session/gate) are reported for every variant.
- **Live signal config is not changed by a Phase 4b run**, whatever the
  result. A PROMOTE verdict is a candidate for Isaac's explicit decision
  plus a paper-trading period — not proof of future profit, and not a
  licence to sell signals (Twelve Data free tier is own-research only;
  commercial redistribution needs a paid licence + legal review).

## Candle cache & credits

History is fetched once and stored in Postgres (`candle_cache`, key =
instrument + interval + range, fresh for `BACKTEST_CACHE_MAX_AGE_DAYS`,
default 7). First run ≈ 40 credits (3y × 8 instruments); repeat runs
within the freshness window ≈ **0 credits**. `forceRefresh` in the API
body bypasses the cache. In JSON-storage mode the cache is process-local
only and the report says so.

## How Isaac runs it (after merge + Render redeploy)

1. Open https://signals-app-ww2o.onrender.com → scroll to
   **🔐 Admin — Phase 4 backtest**.
2. Enter the `ADMIN_TOKEN` you invented (only in that box, never in chat).
3. Leave years = 3, instruments = All 8, tap **Run / Resume Phase 4b**.
4. Keep the page open (Render free sleeps when idle). Progress shows the
   variant/instrument/heartbeat; partial variant results appear in the
   table as each variant finishes and survive a refresh via
   **Load latest job**.
5. Send the finished report (screenshot or copy) for review. Expected:
   first run ~40 credits (less if Phase 4 already cached some history —
   it did not; Phase 4 fetched without caching, so expect the full ~40),
   then ~0 on reruns within 7 days.

## Checkpoint/resume + memory (added after two interrupted runs)

The first two live Phase 4b runs were interrupted on Render free (the
second with 0 credits used — candle cache worked — dying inside variant
V1-h4-d1 on EUR/USD). Root cause: the runner held all 8 instruments'
candles (~21k H1 bars each) plus a shared per-bar signal cache across
variants in RAM on a 512MB instance, and only persisted per-variant
results at variant end. Fix, without changing any variant, gate, split,
or cost rule:

- **Instrument-major streaming:** one instrument's candles are loaded,
  all selected variants run on it, then candles + signal cache are
  released (gc hint; heap MB shown in progress) before the next.
- **Per-pair checkpoints:** each variant+instrument result is written
  to Postgres `backtest_checkpoints` immediately (per-period summaries +
  compact trade rows `[atMs, netR, direction, session, period]` + a
  20-trade sample). Pooled results assembled from checkpoints are
  identical to a single in-memory run (tested). Checkpoint identity
  includes a data fingerprint, so refetched history with a different
  range is recomputed, never silently reused.
- **Resume:** a new run with the same years/instruments skips
  checkpointed pairs and reports resumed vs computed counts. A single
  variant (V0–V7) can be run alone from the Admin card.
- **Guarded auto-resume:** on startup an interrupted Phase 4b job
  resumes automatically at most 3 times (recorded), then waits for a
  manual Run. The interruption point (last phase/detail) is preserved
  in the job error/progress.

## Results

_Not run yet. The generated report will fill this section: selected
variant, per-variant train+validation/test table with Bonferroni CI,
verdicts (PROMOTE candidate / reject / inconclusive), breakdowns, cache
hit/miss summary, and credits used._

## Honest conclusion rule

- **No variant PROMOTE:** live stays paper/unvalidated; forex majors
  should be considered for disabling from the Telegram channel (they lose
  in backtest); next confirmation must come from future paper trading,
  not re-tuning on this test period.
- **A variant PROMOTE:** candidate for Isaac's decision + paper trading
  first. Past performance does not guarantee future results.
