# Phase 4 — Forex/Metals Backtests

Generated 2026-12-28T18:17:49.998Z · source: Twelve Data demo trial symbol EUR/USD, single 5000-bar request (preliminary smoke run only — NOT a validation) · engine v2 live config (threshold 5/7, ADX>=30, SL 2xATR, trail 4xATR) unless stated.

## Methodology (honest limits)
- Same `src/engine.js` as live; completed H1 candles, H4 derived locally (full buckets only); entry at NEXT candle open.
- Chronological 50/25/25 train/validation/untouched-test. Parameter grid chosen on train only.
- Costs: config spread+slippage per instrument (mid-price data, no bid/ask) + adverse swap assumption 0.5 pips/night forex, 1.0 gold; 2x-cost sensitivity shown.
- Gap-through-stop exits at worse open; SL checked before TP/trail move on same candle; one open trade per instrument; 4h cooldown.
- News windows applied only where Phase 3 calendar history exists (seeded Dec 2026–2027); earlier periods are news-unfiltered — live trading has protection the backtest mostly lacks, direction of bias unknown.
- Past performance does not guarantee future results. Small samples = wide CIs; verdicts require >=30 test trades.

## Per-instrument (live default config)

| Instrument | Bars / range | Train | Validation | Test (untouched) | Test @2x cost | Buy&hold | Verdict |
|---|---|---|---|---|---|---|---|
| EUR/USD | 5000 (2026-06-03→2026-12-28) | 25 trades, win 20%, exp -0.067R, PF 0.91, total -1.66R, maxDD 14.52R, CI95 [-0.748, 0.764] | 17 trades, win 29.41%, exp -0.338R, PF 0.56, total -5.75R, maxDD 8.65R, CI95 [-0.866, 0.267] | 15 trades, win 26.67%, exp 0.124R, PF 1.19, total 1.86R, maxDD 4.41R, CI95 [-0.8, 1.462] | 15 trades, win 26.67%, exp 0.023R, PF 1.03, total 0.34R, maxDD 5.26R, CI95 [-0.888, 1.328] | -8.18% | **insufficient data** |
| GBP/USD | NO DATA | — | — | — | — | — | insufficient data |
| USD/JPY | NO DATA | — | — | — | — | — | insufficient data |
| USD/CHF | NO DATA | — | — | — | — | — | insufficient data |
| USD/CAD | NO DATA | — | — | — | — | — | insufficient data |
| AUD/USD | NO DATA | — | — | — | — | — | insufficient data |
| NZD/USD | NO DATA | — | — | — | — | — | insufficient data |
| XAU/USD | NO DATA | — | — | — | — | — | insufficient data |

## Portfolio (all instruments with data, live default)
- train: 25 trades, win 20%, exp -0.067R, PF 0.91, total -1.66R, maxDD 14.52R, CI95 [-0.748, 0.764]
- validation: 17 trades, win 29.41%, exp -0.338R, PF 0.56, total -5.75R, maxDD 8.65R, CI95 [-0.866, 0.267]
- test: 15 trades, win 26.67%, exp 0.124R, PF 1.19, total 1.86R, maxDD 4.41R, CI95 [-0.8, 1.462]

## Breakdowns (test period, per instrument)
### EUR/USD
- By direction: BUY: 2 trades, win 0%, exp -0.931R, PF 0, total -1.86R, maxDD 1.86R, CI95 [n/a] · SELL: 13 trades, win 30.77%, exp 0.287R, PF 1.47, total 3.73R, maxDD 4.41R, CI95 [-0.743, 1.833]
- By session: London+New York: 4 trades, win 25%, exp 0.061R, PF 1.11, total 0.25R, maxDD 2.32R, CI95 [n/a] · London: 3 trades, win 0%, exp -0.77R, PF 0, total -2.31R, maxDD 2.31R, CI95 [n/a] · New York: 1 trades, win 100%, exp 0.835R, PF null, total 0.83R, maxDD 0R, CI95 [n/a] · Sydney+New York: 1 trades, win 100%, exp 0.484R, PF null, total 0.48R, maxDD 0R, CI95 [n/a] · Sydney+Tokyo: 4 trades, win 25%, exp 1.199R, PF 2.62, total 4.8R, maxDD 2.96R, CI95 [n/a] · Sydney: 1 trades, win 0%, exp -1.106R, PF 0, total -1.11R, maxDD 1.11R, CI95 [n/a] · Tokyo+London: 1 trades, win 0%, exp -1.082R, PF 0, total -1.08R, maxDD 1.08R, CI95 [n/a]
- By year (all periods): 2026: 57 trades, win 24.56%, exp -0.097R, PF 0.87, total -5.55R, maxDD 16.79R, CI95 [-0.538, 0.423]
- News-blocked entries in covered calendar range: 0

## Recommendation
- Instruments with NO DATA or <30 test trades: verdict is insufficient data — keep paper/unvalidated, do not enable crosses/XAG, do not sell signals.
- Disable an instrument only on a full-data no-edge verdict; a preliminary/demo run must not drive live config changes.
- Full validation requires the 3-year run with the account key (32 credits) — see Reproduce. Until then Phase 4 is NOT complete.

## Reproduce
```
cd backend
TWELVEDATA_API_KEY=<your key, env only> node scripts/backtest-phase4.js --years 3
# or import manually exported personal-research CSVs:
node scripts/backtest-phase4.js --csv-dir ./my-csv
```
Data caches in `backend/data-cache/` (gitignored). Never commit market data or keys.
