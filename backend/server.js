'use strict';
const { createApp } = require('./src/app');

const port = Number(process.env.PORT || 3000);
const app = createApp();
const { server, scan } = app;

// Phase 2b: storage init runs BEFORE listening. If DATABASE_URL is set but
// Postgres/the pg driver is unavailable, startup fails closed with a clear
// error instead of silently serving on ephemeral JSON storage.
app.init()
  .then((storage) => {
    console.log(`storage: ${storage.mode}${storage.mode === 'postgres' ? ' (persistent)' : ' (EPHEMERAL on Render free — set DATABASE_URL in host env for Postgres)'}`);
    server.listen(port, () => {
      console.log(`signals-app listening on :${port}`);
      const minutes = Number(process.env.SCAN_INTERVAL_MINUTES || 0);
      if (minutes > 0) {
        console.log(`scheduler: scanning every ${minutes} minute(s)`);
        const run = () => scan({ source: 'scheduler' }).then(r => console.log('scan done', r.scannedAt, r.results.map(x => `${x.symbol}:${x.direction}`).join(' '))).catch(e => console.error('scan failed:', e.message));
        setTimeout(run, 5000).unref();
        setInterval(run, minutes * 60 * 1000).unref();
      } else {
        console.log('scheduler off (set SCAN_INTERVAL_MINUTES=15 to auto-scan). Manual scan: POST /api/scan with x-admin-token.');
      }
    });
  })
  .catch((e) => {
    console.error('startup failed (fail-closed, not serving):', e.message);
    process.exit(1);
  });
