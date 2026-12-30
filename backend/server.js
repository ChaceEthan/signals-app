'use strict';
const { createApp } = require('./src/app');
const { monitorIntervalMinutes, scanIntervalMinutes, windowStartFor } = require('./src/monitoring');

const port = Number(process.env.PORT || 3000);
const app = createApp();
const { server, scan, monitorOnce } = app;

// Phase 2b: storage init runs BEFORE listening. If DATABASE_URL is set but
// Postgres/the pg driver is unavailable, startup fails closed with a clear
// error instead of silently serving on ephemeral JSON storage.
app.init()
  .then((storage) => {
    console.log(`storage: ${storage.mode}${storage.mode === 'postgres' ? ' (persistent)' : ' (EPHEMERAL on Render free — set DATABASE_URL in host env for Postgres)'}`);
    server.listen(port, () => {
      console.log(`signals-app listening on :${port}`);
      const minutes = scanIntervalMinutes(process.env);
      if (minutes > 0) {
        console.log(`scheduler: scanning every ${minutes} minute(s)`);
        const run = () => scan({ source: 'scheduler' }).then(r => console.log('scan done', r.scannedAt, r.results.map(x => `${x.symbol}:${x.direction}`).join(' '))).catch(e => console.error('scan failed:', e.message));
        setTimeout(run, 5000).unref();
        setInterval(run, minutes * 60 * 1000).unref();
      } else {
        console.log('scheduler off (set SCAN_INTERVAL_MINUTES=15 to auto-scan). Manual scan: POST /api/scan with x-admin-token.');
      }
      // Phase 5 PR B: 5-minute monitoring service, independent of the PWA
      // (freshness / active signals / news / Telegram outbox / provider
      // failures; crypto 5m resolution checks). Aligned to fixed
      // wall-clock windows so the per-window idempotency key and
      // missed-window counting are meaningful. Default 5 minutes;
      // MONITOR_INTERVAL_MINUTES=0 disables. Render free still sleeps
      // when idle — the monitor only runs while the process is awake,
      // heartbeat gaps record the sleep. This is not 24/7 monitoring.
      const monitorMinutes = monitorIntervalMinutes(process.env);
      if (monitorMinutes > 0) {
        const intervalMs = monitorMinutes * 60 * 1000;
        console.log(`monitor: checking every ${monitorMinutes} minute(s) (MONITOR_INTERVAL_MINUTES, default 5; only while the process is awake — Render free sleep pauses it)`);
        const runMonitor = () => monitorOnce()
          .then(r => console.log('monitor', r.skipped ? `skipped (${r.reason})` : `${r.status} window=${r.windowStart} missed=${r.missedWindows} active=${r.activeChecked} stale=${r.staleCount}`))
          .catch(e => console.error('monitor failed:', e.message));
        // One catch-up run shortly after startup/wake (per-window
        // idempotency makes it safe), then aligned interval windows.
        setTimeout(runMonitor, 10000).unref();
        const firstDelay = windowStartFor(Date.now(), intervalMs) + intervalMs - Date.now() + 2000;
        setTimeout(() => {
          runMonitor();
          setInterval(runMonitor, intervalMs).unref();
        }, Math.max(1000, firstDelay)).unref();
      } else {
        console.log('monitor off (MONITOR_INTERVAL_MINUTES=0). Manual run: POST /api/admin/monitor with x-admin-token.');
      }
    });
  })
  .catch((e) => {
    console.error('startup failed (fail-closed, not serving):', e.message);
    process.exit(1);
  });
