# Phase 5A — Execution Audit, Gap Analysis, Data/Licensing Matrix, Research Protocol

Date: 2026-12-28. Scope: Phase 5A ONLY (audit + proposals). No new
confirmation experiments were run, no live strategy/config changed.
Note: the Phase 5 spec references "existing PR #1"; that is outdated —
main now includes PRs #1–#12 merged (head `b42ca07`, PR #12 paper focus).
Existing test suite run for this audit: **111/111 pass** (`npm test` in
`backend/`).

Frozen baseline: algorithm v2 (EMA20/50 H1 + H4 confirmation, ADX≥30,
score ≥5/7, SL 2×ATR, trail 4×ATR, TP1 1.5R / TP2 2.5R milestones,
144h time stop, news WAIT, sessions recorded). Paper focus since
2026-12-28: gold+crypto to Telegram, majors research-only.
Acknowledged results: majors test expectancy −0.145R…−0.528R (all
negative), gold +0.024R/87 trades inconclusive, crypto +0.032R/trade
with 47.88R historical drawdown, pooled baseline 603 trades −0.269R
CI95 [−0.388,−0.147], all 7 Phase 4b variants rejected. The inspected
test period is consumed research data, not a fresh holdout.

## 1. Execution audit (spec §4)

Verdicts: OK / DEFECT / LIMITATION / UNVERIFIED. Severity: H/M/L.

| # | Item | Evidence | Verdict | Sev |
|---|---|---|---|---|
| 1 | Look-ahead bias | Engine uses completed candles only (`engine.js:51-54,85`); backtest entry = next candle open (`backtest4.js:159-160`); no-lookahead truncation test exists (Phase 4) | OK | — |
| 2 | Data leakage (feature normalization/params) | No ML/normalization in v2; Phase 4 grid selected on train only, 4b selection train+validation only | OK | — |
| 3 | Candle alignment H1/H4 | H4 derived from H1 in UTC-aligned 4h buckets, emitted only when all 4 slots present and bucket closed (`marketdata.js:53-78`) | OK | — |
| 4 | Incomplete candle usage | Forming candle dropped in normalize + engine (`marketdata.js:36`, `engine.js:53`); Binance completed-only (`binance.js:41`) | OK | — |
| 5 | Indicator warm-up | Engine requires ≥80 H1 candles (`engine.js:97`); EMA50/ADX14/MACD warm-up therefore partial — EMA seeded from available window, values in first ~50 bars of any window are seed-sensitive; backtest slices max 1000 bars (`backtest4.js:130`) so live (fetch window) vs backtest warm-up may differ slightly | LIMITATION | M |
| 6 | Timestamp/timezone | Twelve Data requested `timezone=UTC`, naive datetime parsed as UTC (`twelvedata.js:42,62,107-108`); Binance epoch ms; sessions DST via Intl | OK (provider honouring UTC param is UNVERIFIED live) | L |
| 7 | Pip calculations / JPY precision | Registry pipSize 0.0001 majors, 0.01 JPY pairs, precision 5/3 (`config/instruments.json`); `toPips` rounds to 0.1 pip (`instruments.js:171-172`) | OK | — |
| 8 | Bid/ask execution | No bid/ask anywhere: Twelve Data free gives mid/last OHLC; Binance spot klines are trade-price OHLC. Entries/exits modelled on mid with assumed cost | LIMITATION | H |
| 9 | Spread/slippage assumptions | Registry typical spread+slippage pips per instrument, crypto 0.15% round trip (`instruments.js:184-196`); assumed, not measured; no session/news spread widening | LIMITATION | H |
| 10 | Swap/rollover | Live resolution: NOT deducted (cost = spread/slippage only, `resolution.js:26-29,60`). Backtest: adverse swap assumption per rollover night (`backtest4.js:28-29,180`). Live vs backtest inconsistent; 144h holds cross up to 6 rollovers (+ triple-swap Wednesdays unmodelled) | DEFECT | M |
| 11 | Crypto funding | Spot signals, no funding modelled; correct for spot, wrong if user trades perps | LIMITATION | L |
| 12 | Spot vs futures mismatch | Binance spot klines; gold XAU/USD is broker spot CFD reference, not COMEX futures; research cited on futures may not transfer | LIMITATION | M |
| 13 | Entry timing | Live entry = last completed H1 close (`engine.js:102`), but scan runs every 15 min and Render free sleeps: actual achievable entry can be minutes–hours later at a different price. Backtest uses next-open. Live record therefore assumes a fill users may not get | DEFECT | H |
| 14 | Telegram latency | Outbox with dedupe/retry; stale signal messages >30 min expired not sent (PR #5); delivery timestamp recorded in outbox, but signal entry price is not adjusted for latency | LIMITATION | M |
| 15 | Trailing stop timing | Resolution: stop checked against candle range BEFORE favourable extreme updates trail (`resolution.js:133-167`) — trail never uses same-candle future extreme to avoid a stop. Correct and conservative | OK | — |
| 16 | TP1/TP2: milestone vs partial exit | **Informational milestones only** (`engine.js:39,184-185`; `resolution.js:186` "not an exit"). No partial allocation; full position rides trailing stop/time stop. resultR is single-exit. Users taking partial profit will get different results than reported | OK (documented) / LIMITATION (user expectation) | M |
| 17 | Same-candle TP/SL ambiguity | Stop-first, TP not credited (`resolution.js:139-149`) | OK | — |
| 18 | Stop execution realism | Gap-through-stop exits at worse open (`resolution.js:123-131`); range touch exits exactly at stop (no slippage beyond cost assumption); sampled-price exit at worse of stop/sample (`resolution.js:233-237`) | LIMITATION | M |
| 19 | Missing data | Missing H1 slots drop H4 bucket; stale detection blocks signals (`marketdata.js:81-102`); gaps inside resolution window are skipped silently — a stop breach during a data gap (provider outage/weekend) resolves only via next candle open (gap rule) | LIMITATION | M |
| 20 | Overlapping trades | One active signal per instrument; opposite direction blocked; 4h cooldown (`app.js:436-460`) | OK per instrument | — |
| 21 | Correlated exposure | No portfolio layer: simultaneous EUR/USD+GBP/USD+AUD/USD longs = one USD-short bet counted as 3 trades; BTC/ETH/SOL likewise. No currency-exposure decomposition, no aggregate risk cap, no kill switch beyond news | DEFECT (missing Phase 5H) | H |
| 22 | Resolution consistency | Live resolution and backtest share conservative rules but differ: entry (close vs next-open), swap (absent vs assumed), sampled-price supplement live-only. Live paper results will not be directly comparable to backtest expectancy | DEFECT | M |
| 23 | Audit trail | Immutable creation columns + append-only events via DB triggers, outbox dedupe UNIQUE (`schema.js:8-14,197-239`) | OK | — |
| 24 | Confidence score | `confidence = |score|/7` (`engine.js:147`) — a confluence fraction, not calibrated probability; labelled as such in UI | LIMITATION | L |

### Prioritized defect list
1. **H — Entry-fill realism (13):** live entry at signal-candle close vs achievable price after scan/Telegram latency and Render sleep. Fix options (founder decision): record entry as next completed H1 open (matches backtest), or record both signal price and first-available price.
2. **H — No bid/ask, assumed costs (8,9):** expectancy estimates rest on assumed spreads. Mitigation: cost stress tests (1.5×/2×) mandatory in promotion gate; measure spreads if a licensed feed is ever bought.
3. **H — No portfolio/correlation risk layer (21):** trade-count statistics overstate independent evidence; aggregate risk unbounded in paper portfolio.
4. **M — Swap absent live (10) + live/backtest inconsistency (22).**
5. **M — Warm-up window sensitivity (5); missing-data gap resolution (19); TP milestone expectation (16).**

Proposed deterministic tests (Phase 5A follow-up, not added here to keep
this PR docs-only): entry-latency fill test; swap deduction across
rollover incl. Wednesday triple; warm-up invariance (same signal from
200 vs 1000-bar windows); gap-in-resolution-window stop test;
correlated-exposure cap test; cost-stress report test. Existing suite
already covers: no-lookahead truncation, gap stop, same-candle stop-first,
stale expiry, outbox dedupe/suppression, checkpoint resume.

## 2. Data availability & licensing matrix ($0–50/mo)

| Source | Data | Point-in-time? | Licence for our use | Status |
|---|---|---|---|---|
| Twelve Data free | Forex/gold H1 OHLC (mid), 800 req/day | Historical bars only | Own paper trading/research only; NO public display/redistribution/selling (Venture ~$149/mo for display) | In use; public Telegram gold signals = licensing risk to resolve (see §5) |
| Binance public | Spot klines, funding/OI/basis via futures API (public) | Historical funding/OI available; timestamps exchange-defined | Public API terms; redistribution of derived signals generally permitted, verify before commercial | Available |
| Official schedules (BLS/Fed/ECB/BoE/BoJ/RBA/BoC/SNB/RBNZ) | Release dates/times | Schedule yes; actuals after release | Public | In use (calendar) |
| Consensus forecasts (point-in-time) | Forecast vs actual history | Required for H02 | No free licensed source found; Forex Factory has no official API and terms bar app use — do not scrape | **BLOCKED** |
| FRED (yields, real yields, DXY proxies) | Daily yields/TIPS, broad dollar index | Daily, publication lag; vintage/ALFRED for revisions | Public with attribution | Available (daily only) |
| CFTC COT | Weekly positioning, Fri release for Tue data | Lagged, timestamp known | Public | Available |
| Central bank policy rates / short yields | Policy rates public; 2y yields via FRED daily | Daily | Public | Available (daily) |
| Tick/bid-ask forex history | — | — | Paid only at quality | **BLOCKED** at budget |
| Order book history (crypto) | Binance live depth; history limited/paid | Live only free | Public API | Partial |

## 3. Proposed hypotheses (registry draft: HYPOTHESIS_REGISTRY.json)

Max 5 primary, pre-registered, every variant counted as a trial.
- **H01 Currency momentum** (Menkhoff et al. 2012): 20-day cross-sectional currency strength from majors; daily horizon. Feasible with existing data (daily closes derivable). Limitation: USD-majors-only construction.
- **H02 Post-announcement continuation** (Andersen et al. 2003): **BLOCKED** — no point-in-time consensus forecasts at budget; do not fake surprise.
- **H03 Rate differentials**: policy-rate/short-yield differential changes (FRED daily), H4/daily registered separately. Feasible at daily horizon; carry vs spot return separated.
- **H04 Gold macro model** (Elder et al. 2012): ≤5 features (XAU returns, USD index, yield changes, real yields, realized vol), regularized logistic/linear, one primary horizon. Feasible with FRED daily + existing XAU H1; daily-feature availability timestamps enforced.
- **H05 Crypto positioning/momentum** (Liu & Tsyvinski 2021): small pre-registered feature set from Binance (momentum, funding, OI change, basis, taker volume, realized vol, BTC regime). Feasible; benchmarks V2/momentum/buy-hold/cash/vol-adjusted.

## 4. Statistical validation protocol (proposed, for founder approval)
≥4 walk-forward folds where data allows; training-only normalization and
parameter selection; purged boundaries + embargo ≥ holding horizon;
genuinely new confirmation data (forward paper period or future data —
consumed test period never reused as confirmation); block bootstrap CI;
cross-asset dependence handled (cluster by date/currency); Holm-Bonferroni
across primary hypotheses; Deflated Sharpe where applicable; cost stress
1.5×/2×; portfolio-level reporting; power/effective-sample calculation;
300 OOS trades = screening floor only, else INCONCLUSIVE; no shuffling.

## 5. Promotion gate (proposed, for founder approval — spec §5J)
Net expectancy ≥ +0.10R; multiple-testing-adjusted lower CI bound > 0;
profit factor ≥ 1.20; positive at 1.5× costs; positive in ≥3/4 folds;
sufficient effective sample/power; drawdown within predefined portfolio
risk budget; DSR probability ≥95% where applicable; no leakage/execution
defects; not single-instrument/period dependent unless registered as
such; ≥90 days live forward test with sufficient observations; verified
data licensing; operational reliability; regulatory review. Outcomes:
REJECTED / INCONCLUSIVE / BLOCKED / ELIGIBLE FOR PAPER / ELIGIBLE FOR
INDEPENDENT COMMERCIAL REVIEW. No automatic commercial promotion.
**Licensing decision needed now:** gold signals to a public Telegram
channel derive from Twelve Data free tier, which does not license
redistribution. Options: (a) keep channel but label experimental and
seek written clarification, (b) move gold signals to private/paper-only
until licensed, (c) source gold from a redistributable feed. Founder must
choose; recommendation (b) until clarified.

## 6. Infrastructure plan $0–50/mo + schedule
Now $0: Render free (sleeps — scheduler pauses, known limitation),
Supabase free Postgres, Twelve Data free, Binance public, Telegram.
Optional later, only if validated: always-on VPS ~$5–10/mo (founder
approval), data display licence ~$149/mo only before any selling
(outside current budget → commercial gate). No paid LLM for signals.
Schedule: 5A audit (this PR) → founder decisions (entry-fill policy,
licensing, gate) → 5B registry freeze → H01/H03/H04/H05 research in
parallel with frozen forward paper test (review 2027-02-26 interim,
continue ≥2027-03-28) → 5H portfolio risk layer → Phase 6 tools
(journal, position-size calculator, risk dashboard, calendar, scanner,
research lab) → Phase 7 user validation (20 interviews) before any
$5–10/mo tools subscription. If no defensible edge: keep signals
experimental, commercialize tools instead.

## 7. Decisions needed from Isaac
1. Entry-fill policy: next-H1-open entry (backtest-consistent) vs current close?
2. Gold Telegram licensing: private/paper-only until clarified, or seek clarification first?
3. Approve promotion gate + validation protocol as proposed?
4. Approve H01/H03/H04/H05 (H02 blocked) as the five registered hypotheses?
5. Phase 6 tools priority order (journal first?) while paper test runs?
