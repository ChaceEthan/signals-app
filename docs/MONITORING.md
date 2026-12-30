# Monitoring (Phase 5 PR B)

The 5-minute monitor is a server-side interval job (`backend/server.js` →
`monitorOnce()` in `backend/src/app.js`, helpers in
`backend/src/monitoring.js`). It runs independently of the PWA: no browser
tab needs to be open. It never creates entries and never changes the frozen
V2 strategy.

## Configuration

- `MONITOR_INTERVAL_MINUTES` — default **5** when unset; `0` disables.
- `SCAN_INTERVAL_MINUTES` — H1 entry scan scheduler (existing, e.g. 15).
- Manual run: `POST /api/admin/monitor` with `x-admin-token`
  (`{"force": true}` bypasses the per-window idempotency skip).
- Status: `GET /api/admin/monitoring?window=24h|7d|30d` with `x-admin-token`.

## What each monitor run does

1. **Data freshness** from the latest scan rows (no provider fetch, so no
   Twelve Data quota is spent every 5 minutes). Stale instruments are listed
   with reasons.
2. **Active-signal check/expiry.** Crypto active signals are checked against
   completed Binance **5m** candles plus a sampled ticker, through the
   existing conservative resolution (same-candle stop-first, gap-through-stop
   at the worse open, costs deducted). TP1/TP2 milestones and final
   resolutions (SL/trailing/time stop) are enqueued to Telegram through the
   deduped outbox (crypto only; gold/majors suppressed and recorded).
   **Forex/gold are not polled at 5m**: Twelve Data free tier is
   800 credits/day, and 5m polling would exhaust it and starve the H1 scan.
   Their expiry is reported as due and resolution stays with the H1 scan —
   no exit price is invented.
3. **News protection check** — instruments currently inside a
   `WAIT_FOR_NEWS` window are listed; active signals are flagged, never
   auto-closed.
4. **Telegram outbox flush** — pending entries retry with the existing
   backoff/dedupe/stale-entry expiry rules.
5. **Provider failure recording** — fetch/flush failures are recorded in the
   run summary, the durable heartbeat, and `recentProviderFailures`.

## Idempotency, lock, missed windows

- One run per fixed interval window (wall-clock aligned). The window start
  is the idempotency key: a duplicate call in the same window is skipped,
  including after a restart (durable heartbeat check). A failed run may be
  retried in the same window.
- A single in-process job lock is shared with scans, so monitor resolution
  and scan resolution cannot interleave on the same signal. The monitor
  skips if the lock is held; scans queue behind a monitor run. This is a
  single-instance lock (Render free runs one instance), not distributed.
- Every run writes durable `source=monitor` heartbeats (started/completed/
  failed) with the window, missed-window count, and task summary. Windows
  missed while the process was asleep/down are counted and recovered with
  **one** catch-up run — missed windows are never replayed.

## Entry generation: new H1 candle only

Repeated scans of the same completed H1 candle cannot create a duplicate
signal. If the instrument's `sourceCandleCloseTime` was already evaluated
(prior `scan_run`) or already produced a signal, creation is blocked as
`blocked_duplicate_candle` and the dedupe record is stored on the scan_run —
even after cooldown expiry or the first signal closing. Provider-error and
news-wait scans carry no source candle, so a later retry of the same candle
can still create.

## Admin endpoint

`GET /api/admin/monitoring` returns: scheduler status (scan/monitor
intervals, job lock, last/next scan estimate, next monitor window, last
monitor summary, recent provider failures), heartbeat gaps with missed
windows, frequency diagnostics from `scan_runs` (expected vs completed vs
missed scan/monitor windows, rejection rates for ADX/confluence/HTF/active/
news/license/stale/duplicate-candle/…, approved signals, Telegram
deliveries — with honest coverage: only recorded rows are counted, legacy
rows without rejection codes are never back-filled), Twelve Data budget
status and candle-cache stats, stale instruments, active signals with their
lower-timeframe polling mode, news-blocked instruments, and Telegram health.

## Honest limits

- **Render free sleeps when idle.** The monitor and scan scheduler only run
  while the process is awake. Heartbeat gaps make the sleep measurable;
  they do not keep the host awake. This is **not 24/7 monitoring**, and no
  signal/TP/SL update is guaranteed within 5 minutes while the host sleeps.
  Real 24/7 monitoring needs a non-sleeping host (paid) or an external
  cron pinger — a cost decision, not built here.
- Forex/gold resolution remains H1-candle based (see above).
- **Telegram daily summary: deferred.** It needs an agreed timezone/send
  time and per-day dedupe state so a sleeping/restarting free process
  cannot spam or silently skip days. Signal, TP-milestone, and resolution
  updates already flow through the deduped outbox; the existing admin
  Telegram test (rate-limited, labelled) is unchanged.
- Cost: $0 added. Binance public data is free; Twelve Data usage is
  unchanged (the monitor spends no credits).
