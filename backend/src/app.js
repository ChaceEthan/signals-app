'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { analyze } = require('./engine');
const { loadInstruments, findInstrument, publicInstrument, providerFor, estimatedRoundTripCost } = require('./instruments');
const { createMarketData } = require('./marketdata');
const { createStoreFromEnv } = require('./store');
const { evaluateResolution } = require('./resolution');
const { hashPassword, verifyPassword, newSessionToken, safeEqual } = require('./auth');
const { formatSignal, formatResolution, formatMilestone, formatMarketDigest, telegramDigestHours, digestWindowStart, sendTelegram } = require('./telegram');
const { loadCalendar, newsConfig, protectionFor, calendarStatus, publicEvent } = require('./calendar');
const { sessionsAt } = require('./sessions');
const { marketState, marketHoursSummary } = require('./market-hours');
const { createBacktestJobRunner } = require('./backtest-job');
const { telegramAllowed, telegramAllowlist, paperTradingStatus, statsSplit } = require('./paper-focus');
const tools = require('./tools');
const { buildInsights } = require('./insights');
const { adsConfig, adsTxt, contentSecurityPolicy } = require('./adsense');
const { pushConfig, sendPush, validateSubscription, formatPushNotification, pushCategory } = require('./push');
const { emailConfig, sendEmail, resetEmail } = require('./email');
const { validateBroadcast, broadcastPayload, formatTelegramAnnouncement } = require('./broadcast');
const { SCREENS, kigaliDay, dailyUserHash, validateFeedback, validateClientError, aggregateAnalytics } = require('./feedback-analytics');
const { iconForRoute } = require('./png-icon');
const { publicPage, robotsTxt, sitemapXml } = require('./public-pages');
const { lifecycleOf } = require('./lifecycle');
const { buildDiagnostics, diagnosticsFunnel, telegramHealth, WINDOWS } = require('./diagnostics');
const { presentSignal, winRatePresentation } = require('./presentation');
const {
  overlayLatestWithActiveSignal, sameInstrument, findActiveSignal, detailedActiveSignal,
  publishingEligibility, lastMonitoredFromEvents,
} = require('./active-signal-state');
const {
  monitorIntervalMinutes, scanIntervalMinutes, windowStartFor, missedWindowCount,
  createJobLock, heartbeatGaps, frequencyDiagnostics, staleInstruments,
  hasEvaluatedCandle, LOWER_TF_LIMITATION, RENDER_FREE_LIMITATION,
} = require('./monitoring');

// Frontend PWA lives in ../frontend relative to the repo root
// (backend/src -> ../../frontend). FRONTEND_DIR overrides for other layouts.
const PUBLIC_DIR = process.env.FRONTEND_DIR
  ? path.resolve(process.env.FRONTEND_DIR)
  : path.join(__dirname, '..', '..', 'frontend');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png' };

// Legacy helper (pre-Phase-2a): crypto pairs from SYMBOLS env. The registry
// in backend/config/instruments.json is now the source of truth for what scans.
function symbolsFromEnv() {
  return (process.env.SYMBOLS || 'BTCUSDT,ETHUSDT,SOLUSDT').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
}

// Display symbol stored on signals/latest: crypto keeps its Binance pair
// (BTCUSDT) for history/backtest compatibility; forex/metals use EUR/USD.
function displaySymbol(instrument) {
  return instrument.assetClass === 'crypto' ? instrument.providers.binance : instrument.symbol;
}

function statsFrom(signals) {
  // v2 trades close via trailing stop / time stop (status 'closed', resultR
  // is NET of the recorded round-trip cost assumption since Phase 2b).
  const resolved = signals.filter(s => ['closed', 'tp1_hit', 'tp2_hit', 'sl_hit'].includes(s.status));
  const wins = resolved.filter(s => (s.resultR || 0) > 0).length;
  const losses = resolved.length - wins;
  const totalR = resolved.reduce((sum, s) => sum + (s.resultR || 0), 0);
  return {
    totalSignals: signals.length,
    active: signals.filter(s => s.status === 'active').length,
    resolved: resolved.length, wins, losses,
    ...winRatePresentation({ wins, resolved: resolved.length }),
    totalR: Math.round(totalR * 100) / 100,
    avgR: resolved.length ? Math.round(totalR / resolved.length * 1000) / 1000 : null,
    note: 'Losses are included. resultR is net of the recorded round-trip cost assumption. Past results do not guarantee future results.',
  };
}

// Non-reversible change detector for the logged-out minimal status:
// the keep-awake monitor compares this hash between polls to notice a
// new/closed/milestone signal without the auth wall leaking any signal
// detail. Input is only signal ids, stored status/outcome, milestone
// presence and counts — never instrument, direction or prices — and
// only the SHA-256 hex leaves the server.
function signalChangeHash(signals) {
  const rows = (signals || []).filter(Boolean).map(s => [
    String(s.id || ''),
    String(s.status || ''),
    String(s.outcome || ''),
    s.tp1HitAt ? 1 : 0,
    s.tp2HitAt ? 1 : 0,
    (s.resolvedAt || s.closedAt) ? 1 : 0,
  ]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const byStatus = {};
  for (const row of rows) byStatus[row[1]] = (byStatus[row[1]] || 0) + 1;
  const canonical = JSON.stringify({
    total: rows.length,
    active: byStatus.active || 0,
    byStatus: Object.keys(byStatus).sort().map(k => [k, byStatus[k]]),
    rows,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

// API view: creation record is mirrored in top-level fields; don't send it twice.
function publicSignal(signal) {
  // Strips creation record + legacy confidence %; adds honest labels.
  return { ...presentSignal(signal), lifecycle: lifecycleOf(signal) };
}

function adminEmails(env={}){return String(env.ADMIN_EMAILS||process.env.ADMIN_EMAILS||'').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean);}
function isAdminUser(user,env={}){return Boolean(user&&user.email&&adminEmails(env).includes(String(user.email).toLowerCase()));}
function createApp({
  store = null,
  fetchCandlesImpl = null, fetchPriceImpl = null, // legacy test injection
  sendTelegramImpl = sendTelegram, sendPushImpl = sendPush, sendEmailImpl = sendEmail,
  instruments = null, marketData = null, env = process.env, nowFn = Date.now,
  calendar = null, backtestFetchImpl = null, // test injection for Phase 4 job
} = {}) {
  const registry = instruments || loadInstruments(env);
  const market = marketData || createMarketData({
    env, nowFn,
    legacyFetchCandles: fetchCandlesImpl, legacyFetchPrice: fetchPriceImpl,
  });
  // Phase 2b: DATABASE_URL set -> Postgres (fail-closed at init);
  // unset -> JSON file with an ephemeral-storage warning.
  const db = store || createStoreFromEnv(env);
  const enabledInstruments = () => registry.filter(i => i.enabled);
  // Phase 3: official-schedule calendar + news protection + sessions.
  const calendarProvider = calendar || loadCalendar(env);
  const newsCfg = newsConfig(env);
  // Phase 4 admin backtest job: runs here, where TWELVEDATA_API_KEY lives.
  const backtestJobs = createBacktestJobRunner({
    store: db, registry, market, env, calendar: calendarProvider,
    fetchHistoryImpl: backtestFetchImpl, nowFn,
  });

  // Active signals inside a news window are flagged, never auto-closed:
  // the pause stops NEW signals; it does not protect open positions.
  function withNewsRisk(signal, now = nowFn()) {
    if (!signal || signal.status !== 'active') {
      const inst0 = findInstrument(registry, signal.instrument || signal.symbol);
      return { ...publicSignal(signal), newsRisk: false, marketPaused: false,
        levelDistances: inst0 ? tools.signalLevelDistances({ instrument: inst0,
          entry: signal.entry, stopLoss: signal.initialStopLoss ?? signal.stopLoss,
          takeProfit1: signal.takeProfit1, takeProfit2: signal.takeProfit2 }) : null };
    }
    const instrument = findInstrument(registry, signal.instrument || signal.symbol);
    const protection = protectionFor(calendarProvider, instrument, now, newsCfg);
    // Market-hours realism: an active forex/gold signal over a weekend/
    // holiday is PAUSED, not live — no fresh quote exists, so it must not
    // present a live-updating R. Crypto is 24/7 and never pauses.
    const state = instrument ? marketState(instrument, now) : null;
    const levelDistances = instrument ? tools.signalLevelDistances({
      instrument, entry: signal.entry,
      stopLoss: signal.initialStopLoss ?? signal.stopLoss,
      takeProfit1: signal.takeProfit1, takeProfit2: signal.takeProfit2,
    }) : null;
    const paused = Boolean(state && !state.open);
    return {
      ...publicSignal(signal),
      newsRisk: protection.blocked,
      newsRiskReason: protection.blocked ? protection.reason : null,
      marketPaused: paused,
      lifecycle: lifecycleOf(signal, { marketPaused: paused }),
      marketState: state, levelDistances,
      marketPausedLabel: paused
        ? `${state.label} — signal paused, resumes at next open${state.nextOpenAt ? ` (${state.nextOpenAt})` : ''}.`
        : null,
      ...(paused ? { unrealizedR: null } : {}),
    };
  }

  // Phase 5 PR A: latest-scan decision, active signal and publishing
  // eligibility are separate facts. Overlaying here (read path only;
  // monitoring/scheduler untouched) stops a NO_TRADE scan from hiding
  // an already-active paper signal such as Gold SELL.
  function latestWithActiveState() {
    const active = db.data.signals.filter(s => s.status === 'active');
    return Object.values(db.data.latest).map(latest => overlayLatestWithActiveSignal(
      latest, active, {
        publishingAllowed: telegramAllowed({
          symbol: latest.symbol, instrument: latest.instrument,
          assetClass: latest.assetClass,
        }, env),
        signalEvents: db.data.signalEvents || [], now: nowFn(),
      }));
  }
  function activeWithDetail(signal, latestRows) {
    const row = (latestRows || []).find(r => r.activeSignal
      && r.activeSignal.id === signal.id)
      || (latestRows || []).find(r => sameInstrument(r, signal));
    const eventMonitoredAt = lastMonitoredFromEvents(signal, db.data.signalEvents || []);
    const detailed = row && row.activeSignal && row.activeSignal.id === signal.id
      ? row.activeSignal
      : detailedActiveSignal(signal, {
        lastMonitoredAt: eventMonitoredAt,
        lastMonitoredSource: eventMonitoredAt ? 'signal_event_ledger' : null,
        publishing: publishingEligibility({
          allowed: telegramAllowed(signal, env),
          assetClass: signal.assetClass || null,
        }),
      });
    const base = withNewsRisk(signal);
    return {
      ...base,
      ...(detailed || {}),
      // Keep the news-risk flag computed above; detailed fields add the
      // entry/initial-SL/trailing/TP/reference/unrealized-R view.
      newsRisk: base.newsRisk,
      newsRiskReason: base.newsRiskReason,
      marketPaused: base.marketPaused,
      lifecycle: base.lifecycle,
      marketState: base.marketState, levelDistances: base.levelDistances,
      marketPausedLabel: base.marketPausedLabel,
      ...(base.marketPaused ? {
        unrealizedR: null,
        unrealizedRNote: 'Paused — market closed, no live price. R resumes when the market reopens.',
      } : {}),
      latestScanDecision: row ? row.scanDecision : null,
      watchlistClassification: row ? row.watchlistClassification : 'ACTIVE_SIGNAL',
    };
  }

  function applyInstrumentOverrides() {
    const overrides = (db.data && db.data.instrumentOverrides) || {};
    for (const instrument of registry) {
      if (Object.prototype.hasOwnProperty.call(overrides, instrument.symbol)) {
        instrument.enabled = Boolean(overrides[instrument.symbol]);
      }
    }
    return overrides;
  }
  applyInstrumentOverrides(); // JSON store is loaded synchronously

  /** Startup: init storage (Postgres migration + load), apply DB overrides, retry Telegram outbox. Throws fail-closed. */
  async function init() {
    const status = await db.init();
    applyInstrumentOverrides();
    // A backtest job still queued/running at startup died with the old
    // process (Render free spin-down/restart): mark it interrupted,
    // partial results intact, instead of pretending it is still running.
    try { await backtestJobs.markInterruptedOnStartup(); }
    catch (e) { console.error('backtest job startup check failed:', e.message); }
    // Guarded auto-resume of an interrupted Phase 4b job (max 3, recorded;
    // checkpoints make it continue where it stopped). Delayed so live
    // scanning settles first; BACKTEST_AUTO_RESUME=0 disables.
    const autoResumeTimer = setTimeout(() => {
      backtestJobs.autoResumeInterrupted()
        .catch(e => console.error('backtest auto-resume failed:', e.message));
    }, Number(env.BACKTEST_AUTO_RESUME_DELAY_MS || 15000));
    if (autoResumeTimer.unref) autoResumeTimer.unref();
    try { await flushTelegramOutbox(); } catch (e) { console.error('telegram outbox flush at startup failed:', e.message); }
    return status;
  }

  async function flushTelegramOutbox(now = nowFn()) {
    const telegramConfigured = Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
    const pending = await db.listPendingTelegram(now, { includeNotConfigured: telegramConfigured });
    const maxSignalAgeMs = Number(env.TELEGRAM_SIGNAL_MAX_AGE_MINUTES || 30) * 60000;
    const results = [];
    for (const entry of pending) {
      // Paper-focus allowlist also applies to entries queued before this
      // policy existed: a pending majors message must not flush to
      // Telegram after the policy lands. Recorded as suppressed.
      if (entry.signalId) {
        const sig = (db.data.signals || []).find(x => x.id === entry.signalId);
        if (sig && !telegramAllowed(sig, env)) {
          results.push(await db.markTelegramSuppressed(entry.id,
            `telegram_allowlist: ${sig.symbol} is app-only research/paper (crypto-only Telegram; Twelve Data licensing + no proven edge in Phase 4/4b), not sent to Telegram`,
            now));
          continue;
        }
      }
      // Honest delivery: a signal entry whose entry price is stale must not
      // be posted to the channel as if it were fresh. Record it as expired
      // (visible in outbox counts/history), never silently dropped or sent late.
      const createdMs = Date.parse(entry.createdAt || '');
      // A market-status digest is only true for its window: never post a
      // stale digest late as if it were current status.
      const maxDigestAgeMs = Number(env.TELEGRAM_DIGEST_MAX_AGE_MINUTES || 60) * 60000;
      if (entry.kind === 'digest' && Number.isFinite(createdMs) && now - createdMs > maxDigestAgeMs) {
        const ageMin = Math.round((now - createdMs) / 60000);
        results.push(await db.markTelegramExpired(entry.id,
          `stale_digest_not_sent: age ${ageMin}m exceeds ${Math.round(maxDigestAgeMs / 60000)}m`, now));
        continue;
      }
      if (entry.kind === 'signal' && Number.isFinite(createdMs) && now - createdMs > maxSignalAgeMs) {
        const ageMin = Math.round((now - createdMs) / 60000);
        console.error(`telegram signal expired not sent: ${entry.dedupeKey} age ${ageMin}m > ${Math.round(maxSignalAgeMs / 60000)}m`);
        results.push(await db.markTelegramExpired(entry.id,
          `stale_signal_not_sent: age ${ageMin}m exceeds ${Math.round(maxSignalAgeMs / 60000)}m`, now));
        continue;
      }
      try {
        const sent = await sendTelegramImpl(entry.text);
        if (sent && sent.sent) {
          results.push(await db.markTelegramSent(entry.id, now));
        } else {
          // Not configured: stay pending (auditable), retry in an hour,
          // never counted as delivered and never silently dropped.
          results.push(await db.markTelegramFailed(entry.id, 'telegram_not_configured', {
            now, maxAttempts: Number.MAX_SAFE_INTEGER, retryDelayMs: 3600000,
          }));
        }
      } catch (e) {
        console.error('telegram send failed (outbox will retry):', e.message);
        results.push(await db.markTelegramFailed(entry.id, e.message, { now }));
      }
    }
    return results;
  }


  /**
   * Web Push to opted-in logged-in users (their own devices only).
   * Respects per-user category preferences (default on once subscribed;
   * Settings toggles turn categories off). Dead subscriptions (push
   * service 404/410) are pruned. Never throws into scan/monitor: a push
   * failure must not break signal recording. Unconfigured VAPID = no-op,
   * reported honestly in Settings/status, never faked as sent.
   */
  // In-app inbox: every registered user (per category prefs) gets an
  // entry, even with push off/unconfigured — the bell is the feedback
  // channel when a phone push is not displayed. Deduped per transition.
  // Returns the user ids whose inbox entry was NEWLY created. That
  // persisted dedupe row (signalId + transition) is also the push
  // claim: a repeated notify for the same transition creates no new
  // row and therefore sends no second push, across restarts/sleep.
  async function notifyInbox(kind, signal) {
    const fresh = new Set();
    try {
      const note = formatPushNotification(kind, signal, nowFn());
      const category = pushCategory(kind);
      for (const user of await db.listUsers()) {
        const prefs = await db.getUserPreferences(user.id).catch(() => ({}));
        if (prefs[category] === false) continue;
        const created = await db.addNotification({
          userId: user.id, kind, title: note.title, body: note.body,
          link: note.url || '/', dedupeKey: `signal:${signal.id}:${kind}`,
        }).catch(() => null);
        if (created) fresh.add(user.id);
      }
    } catch (e) { console.error('notifyInbox failed:', e.message); }
    return fresh;
  }

  async function notifyPush(kind, signal) {
    const fresh = signal ? await notifyInbox(kind, signal) : new Set();
    const vapid = pushConfig(env);
    if (!vapid.configured || !signal) return { sent: 0, pruned: 0, configured: vapid.configured };
    let sent = 0; let pruned = 0;
    try {
      const subs = await db.listPushSubscriptions();
      const category = pushCategory(kind);
      const prefsCache = new Map();
      const payload = JSON.stringify(formatPushNotification(kind, signal, nowFn()));
      for (const sub of subs) {
        if (!fresh.has(sub.userId)) continue; // already notified this transition
        if (!prefsCache.has(sub.userId)) {
          prefsCache.set(sub.userId, await db.getUserPreferences(sub.userId).catch(() => ({})));
        }
        if (prefsCache.get(sub.userId)[category] === false) continue;
        try {
          const result = await sendPushImpl(sub, payload, vapid);
          if (result && result.dead) {
            await db.removePushSubscription(null, sub.endpoint);
            pruned++;
          } else if (result && result.status >= 200 && result.status < 300) {
            sent++;
          } else {
            console.error('push send non-ok status', result && result.status);
          }
        } catch (e) {
          console.error('push send failed:', e.message);
        }
      }
    } catch (e) {
      console.error('notifyPush failed:', e.message);
    }
    return { sent, pruned, configured: true };
  }


  // New feedback -> notify ADMIN-email users only (inbox + push), so the
  // owner sees it on his phone instead of discovering it in Admin later.
  // Normal users (including the sender) get nothing; if the admin sends
  // his own feedback he still gets the notification (proves it works).
  // Deduped per feedback id; push tag unique per feedback.
  async function notifyAdminsFeedback(record) {
    try {
      const admins = (await db.listUsers()).filter(u => isAdminUser(u, env));
      if (!admins.length) return { admins: 0, inbox: 0, sent: 0 };
      const preview = String(record.message || '').replace(/\s+/g, ' ').trim();
      const body = preview.length > 140 ? preview.slice(0, 137) + '...' : preview;
      const title = `New feedback — ${record.category}`;
      let inbox = 0;
      for (const admin of admins) {
        const created = await db.addNotification({
          userId: admin.id, kind: 'feedback', title,
          body: `${body} (from ${record.email})`,
          link: '/#admin', dedupeKey: `feedback:${record.id}`,
        }).catch(() => null);
        if (created) inbox++;
      }
      let sent = 0;
      const vapid = pushConfig(env);
      if (vapid.configured) {
        const adminIds = new Set(admins.map(a => a.id));
        const payload = JSON.stringify({
          kind: 'feedback', id: record.id, title,
          body: `${body} (from ${record.email})`, url: '/#admin',
          tag: `forexwise-feedback-${record.id}`,
        });
        for (const sub of await db.listPushSubscriptions()) {
          if (!adminIds.has(sub.userId)) continue;
          try {
            const result = await sendPushImpl(sub, payload, vapid);
            if (result && result.dead) await db.removePushSubscription(null, sub.endpoint);
            else if (result && result.status >= 200 && result.status < 300) sent++;
          } catch (e) { console.error('feedback push failed:', e.message); }
        }
      }
      return { admins: admins.length, inbox, sent };
    } catch (e) { console.error('notifyAdminsFeedback failed:', e.message); return { admins: 0, inbox: 0, sent: 0 }; }
  }

  async function enqueueTelegram(kind, signal, text) {
    const dedupeKey = `${kind}:${signal.id}`;
    const { created, entry } = await db.enqueueTelegram({
      dedupeKey, kind, signalId: signal.id, text, now: nowFn(),
    });
    if (!telegramAllowed(signal, env)) {
      // Paper-focus allowlist (Phase 4/4b: majors have no demonstrated
      // edge): majors are research-only in-app, NEVER sent to Telegram —
      // signal or resolution. The suppression is recorded in the outbox
      // (status suppressed, reason telegram_allowlist), not silently
      // dropped. Existing active majors still resolve honestly in-app.
      if (entry.status === 'pending') {
        return db.markTelegramSuppressed(entry.id,
          `telegram_allowlist: ${signal.symbol} is app-only research/paper (crypto-only Telegram; Twelve Data licensing + no proven edge in Phase 4/4b), not sent to Telegram`,
          nowFn());
      }
      return entry;
    }
    if (created) await flushTelegramOutbox();
    // Return the post-flush record: diagnostics need the real delivery
    // status (sent/pending/failed), not the pre-flush pending clone.
    return (db.data.telegramOutbox || []).find(o => o.id === entry.id) || entry;
  }


  /**
   * Periodic crypto market-status digest through the same deduped
   * outbox (kind digest, one per TELEGRAM_DIGEST_HOURS window, default
   * 4h, 0=off). Dedupe key carries the window start, so restarts/sleep
   * catch-up cannot spam duplicates and missed windows are not replayed.
   * Skipped (recorded in the return value, not queued) when Telegram is
   * not configured or no crypto scan exists yet — no invented status.
   * Gold/forex rows never enter the digest (licensing + no edge).
   */
  async function maybeEnqueueTelegramDigest(now = nowFn()) {
    const hours = telegramDigestHours(env);
    if (hours === 0) return { status: 'disabled', hours };
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
      return { status: 'skipped_not_configured', hours };
    }
    const rows = latestWithActiveState().filter(r => r.assetClass === 'crypto'
      && telegramAllowed({ symbol: r.symbol, instrument: r.instrument, assetClass: r.assetClass }, env));
    if (!rows.length) return { status: 'skipped_no_crypto_scan', hours };
    const windowStart = digestWindowStart(now, hours);
    const dedupeKey = `digest:${new Date(windowStart).toISOString()}`;
    const { created, entry } = await db.enqueueTelegram({
      dedupeKey, kind: 'digest', signalId: null,
      text: formatMarketDigest(rows, { now, hours }), now,
    });
    if (created) await flushTelegramOutbox(now);
    const recorded = (db.data.telegramOutbox || []).find(o => o.id === entry.id) || entry;
    return {
      status: created ? recorded.status : 'duplicate_window',
      hours, windowStart: new Date(windowStart).toISOString(),
      outboxId: recorded.id, symbols: rows.map(r => r.symbol),
    };
  }

  // Admin Telegram connectivity test: ONE clearly-labelled message through
  // the same outbox path as signals (auditable, retry recorded), so Isaac
  // can verify bot + channel admin + env without waiting for a real signal.
  // Rate-limited to 1 per 5 minutes (checked against recorded test entries,
  // so it survives restarts) to prevent channel spam.
  const TELEGRAM_TEST_TEXT = 'SYSTEM TEST — NOT A TRADING SIGNAL.';
  const TELEGRAM_TEST_MIN_INTERVAL_MS = 5 * 60000;
  async function sendTelegramTest() {
    const now = nowFn();
    const lastTest = (db.data.telegramOutbox || [])
      .filter(o => o.kind === 'test')
      .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''))[0];
    const lastMs = lastTest ? Date.parse(lastTest.createdAt || '') : NaN;
    if (Number.isFinite(lastMs) && now - lastMs < TELEGRAM_TEST_MIN_INTERVAL_MS) {
      return {
        status: 429,
        retryAfterSeconds: Math.ceil((TELEGRAM_TEST_MIN_INTERVAL_MS - (now - lastMs)) / 1000),
        body: { ok: false, sent: false, error: 'Telegram test rate limit: max 1 per 5 minutes.' },
      };
    }
    const { entry } = await db.enqueueTelegram({
      dedupeKey: `test:${crypto.randomUUID()}`, kind: 'test', signalId: null,
      text: TELEGRAM_TEST_TEXT, now,
    });
    await flushTelegramOutbox(now);
    const recorded = (db.data.telegramOutbox || []).find(o => o.id === entry.id) || entry;
    if (recorded.status === 'sent') {
      return { status: 200, body: { ok: true, sent: true, outboxId: recorded.id, sentAt: recorded.sentAt } };
    }
    // Failure (incl. not configured) is recorded in the outbox with
    // Telegram's own description; the bot token is never included.
    return {
      status: 502,
      body: {
        ok: false, sent: false, outboxId: recorded.id, outboxStatus: recorded.status,
        error: recorded.lastError || 'Telegram test failed (see outbox).',
      },
    };
  }

  /**
   * Append resolution steps to the audit ledger and enqueue Telegram
   * updates through the deduped outbox: TP1/TP2 milestone updates
   * (kind tp1/tp2, once per signal) and the final resolution (SL /
   * trailing stop / time stop). The crypto-only allowlist inside
   * enqueueTelegram suppresses gold/majors for every kind, recorded in
   * the outbox — never silently dropped, never sent.
   */
  async function applyResolutionSteps(sig, evaluation) {
    let updated = sig;
    for (const step of evaluation.steps) {
      ({ signal: updated } = await db.appendSignalEvent(sig.id, step.event, step.patch));
    }
    for (const step of evaluation.steps) {
      if (step.event.type === 'tp1_hit' || step.event.type === 'tp2_hit') {
        const kind = step.event.type === 'tp1_hit' ? 'tp1' : 'tp2';
        await enqueueTelegram(kind, updated, formatMilestone(updated, kind));
        await notifyPush(kind, updated);
      }
    }
    if (evaluation.closed) {
      await enqueueTelegram('resolution', updated, formatResolution(updated));
      const trailed = Boolean(updated.tp1HitAt || updated.tp2HitAt)
        || (Number.isFinite(updated.trailingStop) && Number.isFinite(updated.stopLoss)
          && Math.abs(updated.trailingStop - updated.stopLoss) > 1e-12);
      await notifyPush(updated.outcome === 'timeout' ? 'expired' : trailed ? 'trailing' : 'sl', updated);
    }
    return updated;
  }

  /**
   * Resolve active signals conservatively from completed candles
   * (src/resolution.js), appending an audit event per step. `fetchedBySymbol`
   * reuses candles already fetched by this scan (no extra provider requests).
   */
  async function resolveActive(fetchedBySymbol = null) {
    const updates = [];
    const now = nowFn();
    for (const sig of db.data.signals.filter(s => s.status === 'active')) {
      const instrument = findInstrument(registry, sig.instrument || sig.symbol);
      let candles = [];
      let sampledPrice = null;
      let sampledPriceSource = null;
      let sampledAt = null;
      const fetched = fetchedBySymbol && (fetchedBySymbol.get
        ? fetchedBySymbol.get(sig.symbol) : fetchedBySymbol[sig.symbol]);
      if (fetched && fetched.candles) {
        candles = fetched.candles;
      } else if (instrument) {
        try {
          candles = (await market.getCandles(instrument, { now })).candles;
        } catch (e) {
          console.error('resolve candles failed', sig.symbol, e.message);
        }
      }
      if (instrument && providerFor(instrument) === 'binance') {
        try {
          sampledPrice = await market.getPrice(instrument, { now });
          sampledPriceSource = 'binance_ticker_sampled';
          sampledAt = nowFn(); // when the ticker was actually sampled
        } catch (e) {
          console.error('resolve price failed', sig.symbol, e.message);
        }
      }
      if (!candles.length && sampledPrice === null) continue;
      const fallbackCost = instrument ? estimatedRoundTripCost(instrument, sig.entry) : null;
      const evaluation = evaluateResolution(sig, candles, {
        now, sampledPrice, sampledPriceSource, sampledAt,
        costPct: fallbackCost ? fallbackCost.pct : undefined,
      });
      const updated = await applyResolutionSteps(sig, evaluation);
      if (evaluation.closed) updates.push(updated);
    }
    return updates;
  }

  async function recordScanRun({ now, symbol, instrument, result, decision, signalId = null, provider = null, details = {}, telegramStatus = null }) {
    // PR-A diagnostics: structured rejection codes (first + all) stored on
    // the scan_run. Observes the frozen V2 decision; never changes it.
    const publishingAllowed = telegramAllowed(
      { symbol, instrument: instrument ? instrument.symbol : symbol, assetClass: instrument ? instrument.assetClass : null }, env);
    const diagnostics = buildDiagnostics({
      now, symbol, instrument, result, decision,
      blockedReason: details.blockedReason || null,
      provider: provider || (result && result.provider) || null,
      freshness: details.freshness || null,
      sessions: details.sessions || [],
      telegramStatus, publishingAllowed,
    });
    try {
      await db.recordScanRun({
        scannedAt: new Date(now).toISOString(),
        symbol,
        instrument: instrument ? instrument.symbol : null,
        assetClass: instrument ? instrument.assetClass : null,
        direction: result ? result.direction : null,
        decision,
        score: result ? result.score : null,
        provider: provider || (result && result.provider) || null,
        sourceCandleCloseTime: result ? (result.sourceCandleCloseTime ?? null) : null,
        signalId,
        validated: instrument ? instrument.validated : null,
        reasons: result ? (result.reasons || []) : [],
        rejectionCodes: diagnostics.rejectionCodes,
        firstRejectionCode: diagnostics.firstRejectionCode,
        diagnostics,
        ...details,
      });
      return diagnostics;
    } catch (e) {
      // A scan-run write failure must be visible, not silent.
      console.error('recordScanRun failed:', e.message);
      throw e;
    }
  }

  async function scanOnce() {
    const now = nowFn();
    const results = [];
    const skipped = []; // disabled-by-configuration, not a market call
    const cooldownMs = Number(env.SIGNAL_COOLDOWN_HOURS || 4) * 3600 * 1000;
    const maxEntryAgeMs = Number(env.SIGNAL_MAX_ENTRY_AGE_MINUTES || 90) * 60000;
    await flushTelegramOutbox(now).catch(e => console.error('telegram outbox flush failed:', e.message));
    const sessionState = sessionsAt(now); // recorded per scan run (Phase 3: record+display, no gate)
    // Phase 1: fetch per enabled instrument. One instrument failing
    // (provider error, budget, stale data) must not abort the whole scan.
    const fetched = [];
    for (const instrument of enabledInstruments()) {
      const symbol = displaySymbol(instrument);
      // Phase 3 news protection: WAIT_FOR_NEWS is distinct from NO_TRADE.
      // Checked before fetching (saves provider budget); recorded in
      // scan_runs; no Telegram message (no spam). Active signals still
      // resolve below and are flagged news-risk, not auto-closed.
      const protection = protectionFor(calendarProvider, instrument, now, newsCfg);
      if (protection.blocked) {
        const wait = {
          symbol, instrument: instrument.symbol, assetClass: instrument.assetClass,
          direction: 'WAIT_FOR_NEWS', status: 'WAIT_FOR_NEWS', score: 0,
          reasons: [protection.reason],
          entry: null, stopLoss: null, takeProfit1: null, takeProfit2: null,
          validated: instrument.validated,
          validationLabel: instrument.validated ? null : 'paper/unvalidated — app-only research/paper; crypto-only Telegram (data licensing + no proven edge)',
          signalCreated: false, createdAt: new Date(now).toISOString(), indicators: {},
          sourceCandleCloseTime: null, newsEvents: protection.events,
          sessions: sessionState.active, sessionOverlaps: sessionState.overlaps,
        };
        const waitDiagnostics = await recordScanRun({
          now, symbol, instrument, result: wait, decision: 'wait_for_news',
          details: {
            newsEvents: protection.events, killSwitchUntil: protection.killSwitchUntil || null,
            sessions: sessionState.active, sessionOverlaps: sessionState.overlaps,
          },
        });
        wait.diagnostics = waitDiagnostics;
        await db.setLatest(symbol, wait);
        results.push(wait);
        continue;
      }
      let data;
      try {
        data = await market.getCandles(instrument, { now });
      } catch (e) {
        if (e.code === 'provider_not_configured' || e.code === 'market_closed') {
          const entry = { symbol, instrument: instrument.symbol, assetClass: instrument.assetClass, status: e.code, reason: e.message };
          skipped.push(entry);
          entry.diagnostics = await recordScanRun({
            now, symbol, instrument, result: null,
            decision: `skipped_${e.code}`, details: { reason: e.message, sessions: sessionState.active, sessionOverlaps: sessionState.overlaps },
          });
          await db.setLatest(symbol, {
            symbol, instrument: instrument.symbol, assetClass: instrument.assetClass,
            direction: e.code === 'market_closed' ? 'MARKET_CLOSED' : 'DATA_UNAVAILABLE',
            status: e.code === 'market_closed' ? 'MARKET_CLOSED' : 'DATA_UNAVAILABLE',
            score: null, reasons: [e.message], entry: null, stopLoss: null,
            takeProfit1: null, takeProfit2: null, validated: instrument.validated,
            signalCreated: false, createdAt: new Date(now).toISOString(),
            indicators: {}, sourceCandleCloseTime: null, error: e.code,
            diagnostics: entry.diagnostics,
            sessions: sessionState.active, sessionOverlaps: sessionState.overlaps,
          });
        } else {
          console.error('scan fetch failed', symbol, e.message);
          const failed = {
            symbol, instrument: instrument.symbol, assetClass: instrument.assetClass,
            direction: 'NO_TRADE', status: 'DATA_UNAVAILABLE', score: 0,
            reasons: [`Market data unavailable (${e.code || 'error'}): ${e.message} — NO TRADE.`],
            entry: null, stopLoss: null, takeProfit1: null, takeProfit2: null,
            validated: instrument.validated,
            validationLabel: instrument.validated ? null : 'paper/unvalidated — app-only research/paper; crypto-only Telegram (data licensing + no proven edge)',
            error: e.code || 'provider_error', signalCreated: false,
            createdAt: new Date(now).toISOString(), indicators: {},
            sourceCandleCloseTime: null,
          };
          failed.diagnostics = await recordScanRun({
            now, symbol, instrument, result: failed,
            decision: 'provider_error', details: { error: failed.error, sessions: sessionState.active, sessionOverlaps: sessionState.overlaps },
          });
          await db.setLatest(symbol, failed);
          results.push(failed);
        }
        continue;
      }
      fetched.push({ instrument, symbol, data });
    }
    // Phase 2: resolve previously-active signals with the candles just
    // fetched. Signals created by this scan resolve from a later scan.
    const fetchedBySymbol = new Map(fetched.map(f => [f.symbol, f.data]));
    const resolved = await resolveActive(fetchedBySymbol);
    // Phase 3: analyse + create (with entry-freshness, candle-dedupe and
    // contradictory-signal guards; every decision is a scan_run).
    // Prior scan_runs for the candle-dedupe guard: entry generation only
    // on a NEW completed H1 candle (Phase 5 PR B). Queried on demand so
    // Postgres mode is not limited to rows loaded at init; a query failure
    // falls back to the in-memory rows and is logged, never silent.
    let priorScanRuns = db.data.scanRuns || [];
    try {
      if (typeof db.listScanRunsSince === 'function') {
        priorScanRuns = await db.listScanRunsSince(now - 6 * 3600000);
      }
    } catch (e) {
      console.error('candle dedupe scan_run lookup failed (using in-memory rows):', e.message);
    }
    for (const { instrument, symbol, data } of fetched) {
      let result;
      if (data.freshness.stale) {
        result = {
          ...analyze({ symbol, instrument, candles: [], higherCandles: [], now }),
          direction: 'NO_TRADE', status: 'DATA_STALE',
          reasons: [`Stale market data: ${data.freshness.reason} — NO TRADE until fresh completed candles arrive.`],
          stale: true,
        };
      } else {
        result = analyze({ symbol, instrument, candles: data.candles, higherCandles: data.higherCandles, now });
      }
      result = { ...result, provider: data.provider, stale: Boolean(data.freshness.stale), sessions: sessionState.active, sessionOverlaps: sessionState.overlaps };
      let created = null;
      let decision = result.status === 'DATA_STALE' ? 'data_stale'
        : result.direction === 'NO_TRADE' ? 'no_trade' : null;
      let blockedReason = null;
      let telegramStatus = null;
      // Explicit candle-dedupe record stored on the scan_run decision.
      const candleDedupe = {
        sourceCandleCloseTime: result.sourceCandleCloseTime ?? null,
        ...hasEvaluatedCandle({
          scanRuns: priorScanRuns, signals: db.data.signals,
          symbol, instrument: instrument.symbol,
          sourceCandleCloseTime: result.sourceCandleCloseTime,
        }),
      };

      if (result.direction !== 'NO_TRADE') {
        const sourceClose = result.sourceCandleCloseTime;
        if (!sourceClose || now - sourceClose > maxEntryAgeMs) {
          // Entry would be priced from an old candle close that is no
          // longer available — do not create the signal.
          blockedReason = 'entry_stale';
          decision = 'blocked_entry_stale';
          result = {
            ...result,
            originalDirection: result.direction,
            direction: 'NO_TRADE',
            reasons: [...result.reasons,
              `Entry candle closed ${sourceClose ? Math.round((now - sourceClose) / 60000) : '?'} minutes ago (max ${Math.round(maxEntryAgeMs / 60000)}): entry price is stale — NO TRADE, no signal created.`],
          };
        }
      }
      if (result.direction !== 'NO_TRADE' && candleDedupe.duplicate) {
        // Repeated scan of the same completed H1 candle: entry generation
        // happens only on a new candle, so this never creates a duplicate
        // — even if cooldown expired or the first signal already closed.
        blockedReason = 'duplicate_candle';
        decision = 'blocked_duplicate_candle';
        result = {
          ...result,
          reasons: [...result.reasons,
            `Blocked: this completed 1h candle was already evaluated for ${symbol} (${candleDedupe.reason}, prior decision ${candleDedupe.priorDecision}); entry generation only happens on a new completed 1h candle. No duplicate signal created.`],
        };
      }
      if (result.direction !== 'NO_TRADE' && !blockedReason) {
        const opposite = db.data.signals.find(s => s.symbol === symbol
          && s.status === 'active' && s.direction !== result.direction);
        const recent = db.data.signals.find(s => s.symbol === symbol && s.direction === result.direction &&
          (s.status === 'active' || now - new Date(s.createdAt).getTime() < cooldownMs));
        if (opposite) {
          // Contradictory BUY+SELL on one instrument must never both be
          // active. Choice (documented): BLOCK the new signal and log an
          // audit event on the existing one, rather than force-closing the
          // existing trade at a sampled price.
          blockedReason = 'contradictory_active_signal';
          decision = 'blocked_contradictory';
          await db.appendSignalEvent(opposite.id, {
            type: 'contradictory_signal_blocked',
            at: new Date(now).toISOString(),
            price: result.entry, priceSource: 'source_candle_close',
            details: {
              attemptedDirection: result.direction, attemptedScore: result.score,
              sourceCandleCloseTime: result.sourceCandleCloseTime,
              note: 'New opposite-direction signal blocked while this signal is active; existing signal left open.',
            },
          }, {});
          result = {
            ...result,
            reasons: [...result.reasons,
              `Blocked: an active ${opposite.direction} signal already exists for ${symbol}; contradictory signals are never both active. No new signal created.`],
          };
        } else if (recent) {
          blockedReason = recent.status === 'active' ? 'active_signal_exists' : 'cooldown';
          decision = `blocked_${blockedReason}`;
        } else {
          created = await db.createSignal({
            id: crypto.randomUUID(), ...result, provider: data.provider,
          });
          decision = 'signal_created';
          const telegramEntry = await enqueueTelegram('signal', created, formatSignal(created));
          telegramStatus = telegramEntry ? telegramEntry.status : null;
          await notifyPush('signal', created);
        }
      }
      const diagnostics = await recordScanRun({
        now, symbol, instrument, result, decision,
        signalId: created ? created.id : null,
        provider: data.provider,
        telegramStatus,
        details: {
          blockedReason,
          candleDedupe,
          originalDirection: result.originalDirection || null,
          stale: Boolean(data.freshness.stale),
          freshness: data.freshness,
          providerStatus: {
            twelvedataConfigured: market.providerStatus().twelvedata.configured,
          },
          sessions: sessionState.active, sessionOverlaps: sessionState.overlaps,
        },
      });
      result = { ...result, diagnostics, signalCreated: Boolean(created), blockedReason };
      await db.setLatest(symbol, result);
      results.push({ ...result, signalCreated: Boolean(created), blockedReason });
    }
    return { scannedAt: new Date(now).toISOString(), results, skipped, resolved: resolved.map(publicSignal), sessions: sessionState, calendar: calendarStatus(calendarProvider, newsCfg, now) };
  }

  // Scheduler heartbeat (PR-A): started/completed/failed rows make hosting
  // sleep gaps measurable. Heartbeat write failure is logged, never fatal
  // to the scan itself.
  async function recordHeartbeat(source, status, details = {}) {
    try {
      await db.recordSchedulerHeartbeat({
        at: new Date(nowFn()).toISOString(), source, status, details,
      });
    } catch (e) {
      console.error('scheduler heartbeat write failed:', e.message);
    }
  }
  // ---- Phase 5 PR B: 5-minute monitoring service ----
  // Server interval job, independent of the PWA (server.js starts it;
  // POST /api/admin/monitor runs one window manually). One in-process job
  // lock is shared with scans so monitor resolution and scan resolution
  // can never interleave on the same active signal. Idempotency: one run
  // per fixed MONITOR_INTERVAL_MINUTES window (in-memory + durable
  // heartbeat check, so a restart inside the same window does not repeat
  // it). Missed windows (Render free sleep) are counted in the heartbeat
  // and recovered with ONE catch-up run — never replayed.
  const jobLock = createJobLock();
  const monitorState = {
    lastWindowStart: null, lastRunAt: null, lastStatus: null,
    lastMissedWindows: 0, lastSummary: null, recentProviderFailures: [],
  };
  const scanState = { lastRunAt: null, lastStatus: null };

  function latestEntries() {
    return enabledInstruments().map(instrument => {
      const symbol = displaySymbol(instrument);
      return {
        symbol, instrument: instrument.symbol, assetClass: instrument.assetClass,
        latest: db.data.latest[symbol] || null,
      };
    });
  }
  function newsBlockedNow(now) {
    return enabledInstruments()
      .map(instrument => ({ instrument, protection: protectionFor(calendarProvider, instrument, now, newsCfg) }))
      .filter(x => x.protection.blocked)
      .map(x => ({
        symbol: displaySymbol(x.instrument), instrument: x.instrument.symbol,
        reason: x.protection.reason,
        events: (x.protection.events || []).map(e => ({ name: e.name, currency: e.currency, at: e.at })),
      }));
  }

  /**
   * Active-signal check for the monitor. Crypto: completed Binance 5m
   * candles + sampled ticker through the existing conservative resolution
   * (same-candle stop-first). Forex/gold: NO 5m polling (Twelve Data
   * quota) — expiry is reported as due and resolution stays with the H1
   * scan; no exit price is ever invented here.
   */
  async function monitorActiveSignals(now) {
    const checked = [];
    const resolved = [];
    const milestones = [];
    const providerFailures = [];
    const expiryDue = [];
    const lowerTfSkipped = [];
    for (const sig of db.data.signals.filter(x => x.status === 'active')) {
      const instrument = findInstrument(registry, sig.instrument || sig.symbol);
      const createdMs = Date.parse(sig.createdAt || '');
      const deadlineMs = sig.maxHoldHours && Number.isFinite(createdMs)
        ? createdMs + sig.maxHoldHours * 3600000 : null;
      const expiry = deadlineMs !== null && now >= deadlineMs;
      const newsRisk = instrument
        ? protectionFor(calendarProvider, instrument, now, newsCfg).blocked : false;
      const row = {
        id: sig.id, symbol: sig.symbol, instrument: sig.instrument || null,
        assetClass: sig.assetClass || null, direction: sig.direction,
        ageMinutes: Number.isFinite(createdMs) ? Math.round((now - createdMs) / 60000) : null,
        expiryDue: expiry, newsRisk,
        lastResolutionCandleCloseTime: sig.lastResolutionCandleCloseTime
          ? new Date(sig.lastResolutionCandleCloseTime).toISOString() : null,
        resolution: null,
      };
      if (!instrument) { row.resolution = 'unknown_instrument'; checked.push(row); continue; }
      if (providerFor(instrument) !== 'binance') {
        const state = marketState(instrument, now);
        if (!state.open) {
          // Weekend/holiday: no real quote exists. Never resolve (or
          // expire) a forex/gold signal on a stale holiday quote — the
          // signal is paused until the market reopens.
          row.resolution = 'market_closed_paused';
          row.marketState = state;
          checked.push(row);
          continue;
        }
        // Intraday SL/TP check for ACTIVE forex/gold only: one Twelve
        // Data /price quote cached 15 min (96 credits/day/active).
        try {
          if (typeof market.getIntradayPrice !== 'function') throw Object.assign(new Error('no intraday quote support'), { code: 'quote_unavailable' });
          const q = await market.getIntradayPrice(instrument, { now });
          const fallbackCost = estimatedRoundTripCost(instrument, sig.entry);
          const evaluation = evaluateResolution(sig, [], { now, sampledPrice: q.price, sampledPriceSource: q.source, sampledAt: now, costPct: fallbackCost ? fallbackCost.pct : undefined });
          let updated = await applyResolutionSteps(sig, evaluation);
          if (!evaluation.closed) {
            ({ signal: updated } = await db.appendSignalEvent(sig.id,
              { type: 'resolution_checked', at: new Date(now).toISOString(), price: q.price, priceSource: q.source, details: { intradayQuote: true, cached: q.cached } },
              { lastMonitoredAt: new Date(now).toISOString(), lastQuotePrice: q.price, lastQuoteAt: new Date(now).toISOString() }));
          }
          for (const step of evaluation.steps) if (step.event.type === 'tp1_hit' || step.event.type === 'tp2_hit') milestones.push({ id: sig.id, symbol: sig.symbol, kind: step.event.type });
          row.resolution = evaluation.closed ? `closed:${evaluation.outcome}` : 'checked_intraday_quote';
          row.quotePrice = q.price; row.quoteCached = q.cached;
          if (evaluation.closed) resolved.push({ id: updated.id, symbol: updated.symbol, outcome: updated.outcome, resultR: updated.resultR });
          else if (expiry) expiryDue.push({ id: sig.id, symbol: sig.symbol, note: 'time stop due but quote did not close it' });
        } catch (e) {
          row.resolution = 'quote_unavailable_stale';
          providerFailures.push({ symbol: sig.symbol, provider: 'twelvedata', task: 'fetch_intraday_price', code: e.code || 'provider_error', error: e.message, at: new Date(now).toISOString() });
          if (expiry) expiryDue.push({ id: sig.id, symbol: sig.symbol, note: 'time stop due; quote unavailable, closes at next successful check (no invented exit price)' });
        }
        checked.push(row);
        continue;
      }
      let candles = [];
      let sampledPrice = null;
      try {
        if (typeof market.getLowerTimeframeCandles !== 'function') {
          throw Object.assign(new Error('market data layer has no 5m candle support'), { code: 'lower_tf_unavailable' });
        }
        candles = (await market.getLowerTimeframeCandles(instrument, { now })).candles;
      } catch (e) {
        providerFailures.push({
          symbol: sig.symbol, provider: 'binance', task: 'fetch_5m_candles',
          code: e.code || 'provider_error', error: e.message, at: new Date(now).toISOString(),
        });
      }
      try {
        sampledPrice = await market.getPrice(instrument, { now });
      } catch (e) {
        providerFailures.push({
          symbol: sig.symbol, provider: 'binance', task: 'fetch_price',
          code: e.code || 'provider_error', error: e.message, at: new Date(now).toISOString(),
        });
      }
      if (!candles.length && sampledPrice === null) {
        row.resolution = 'provider_unavailable';
        checked.push(row);
        continue;
      }
      const fallbackCost = estimatedRoundTripCost(instrument, sig.entry);
      const evaluation = evaluateResolution(sig, candles, {
        now, sampledPrice, sampledPriceSource: 'binance_ticker_sampled', sampledAt: now,
        costPct: fallbackCost ? fallbackCost.pct : undefined,
      });
      const updated = await applyResolutionSteps(sig, evaluation);
      for (const step of evaluation.steps) {
        if (step.event.type === 'tp1_hit' || step.event.type === 'tp2_hit') {
          milestones.push({ id: sig.id, symbol: sig.symbol, kind: step.event.type });
        }
      }
      row.resolution = evaluation.closed ? `closed:${evaluation.outcome}` : 'checked_5m';
      row.steps = evaluation.steps.length;
      if (evaluation.closed) {
        resolved.push({ id: updated.id, symbol: updated.symbol, outcome: updated.outcome, resultR: updated.resultR });
      } else if (expiry) {
        expiryDue.push({ id: sig.id, symbol: sig.symbol, note: 'time stop due but no closing candle/sample yet' });
      }
      checked.push(row);
    }
    return { checked, resolved, milestones, providerFailures, expiryDue, lowerTfSkipped };
  }

  async function monitorOnce({ source = 'monitor', force = false } = {}) {
    const intervalMinutes = monitorIntervalMinutes(env);
    const now = nowFn();
    if (intervalMinutes === 0 && !force) {
      return { ok: false, skipped: true, reason: 'monitor_disabled', intervalMinutes,
        note: 'Set MONITOR_INTERVAL_MINUTES=5 in host env to enable (default is 5 when unset).' };
    }
    const intervalMs = (intervalMinutes || 5) * 60000;
    const windowStart = windowStartFor(now, intervalMs);
    const windowStartIso = new Date(windowStart).toISOString();
    if (!force && monitorState.lastWindowStart === windowStart) {
      return { ok: true, skipped: true, reason: 'duplicate_window', windowStart: windowStartIso, intervalMinutes };
    }
    const release = jobLock.tryAcquire('monitor', now);
    if (!release) {
      return { ok: true, skipped: true, reason: 'job_locked', lockedBy: jobLock.owner,
        windowStart: windowStartIso, intervalMinutes };
    }
    try {
      // Durable idempotency + missed-window recovery from heartbeats, so a
      // restart inside the same window does not repeat the run and sleep
      // gaps are counted from the record, not from process memory.
      let previousWindowStart = monitorState.lastWindowStart;
      try {
        const recent = await db.listSchedulerHeartbeats(100);
        const monitorRows = recent.filter(h => h.source === 'monitor'
          && h.details && h.details.windowStart);
        const sameWindow = monitorRows.filter(
          h => Date.parse(h.details.windowStart) === windowStart);
        if (!force && sameWindow.some(h => h.status === 'completed')
          || (!force && sameWindow.some(h => h.status === 'started')
            && !sameWindow.some(h => h.status === 'failed'))) {
          monitorState.lastWindowStart = windowStart;
          return { ok: true, skipped: true, reason: 'duplicate_window_durable',
            windowStart: windowStartIso, intervalMinutes };
        }
        const previous = monitorRows
          .map(h => Date.parse(h.details.windowStart))
          .filter(t => Number.isFinite(t) && t < windowStart)
          .sort((a, b) => b - a)[0];
        if (previous !== undefined) previousWindowStart = previous;
      } catch (e) {
        console.error('monitor heartbeat lookup failed (continuing with in-memory state):', e.message);
      }
      const missedWindows = missedWindowCount(previousWindowStart, windowStart, intervalMs);
      await recordHeartbeat(source, 'started', {
        windowStart: windowStartIso, intervalMinutes, missedWindows,
        recovery: missedWindows > 0 ? 'single_catchup_run_missed_windows_not_replayed' : null,
        lowerTimeframeLimitation: LOWER_TF_LIMITATION,
      });
      try {
        const freshness = staleInstruments(latestEntries(), { now });
        const newsBlocked = newsBlockedNow(now);
        const active = await monitorActiveSignals(now);
        let telegramFlush = [];
        let telegramFlushError = null;
        try {
          telegramFlush = await flushTelegramOutbox(now);
        } catch (e) {
          telegramFlushError = e.message;
        }
        // Crypto market-status digest (default every 4h, deduped per
        // window). A digest failure must not fail the monitor run.
        let telegramDigest = null;
        try {
          telegramDigest = await maybeEnqueueTelegramDigest(now);
        } catch (e) {
          telegramDigest = { status: 'failed', error: e.message };
          console.error('telegram digest failed:', e.message);
        }
        const providerFailures = [...active.providerFailures];
        for (const entry of freshness.stale) {
          if (entry.latestDirection === 'DATA_UNAVAILABLE') {
            providerFailures.push({
              symbol: entry.symbol, provider: null, task: 'latest_scan',
              code: 'data_unavailable', error: entry.reasons.join('; '),
              at: new Date(now).toISOString(),
            });
          }
        }
        if (telegramFlushError) {
          providerFailures.push({
            symbol: null, provider: 'telegram', task: 'outbox_flush',
            code: 'telegram_flush_failed', error: telegramFlushError,
            at: new Date(now).toISOString(),
          });
        }
        const telegramCounts = { pending: 0, sent: 0, failed: 0, suppressed: 0 };
        for (const entry of telegramFlush) {
          if (telegramCounts[entry.status] !== undefined) telegramCounts[entry.status] += 1;
        }
        const summary = {
          windowStart: windowStartIso, intervalMinutes, missedWindows,
          staleInstruments: freshness.stale.map(x => x.symbol),
          staleCount: freshness.staleCount,
          newsBlocked: newsBlocked.map(x => x.symbol),
          activeChecked: active.checked.length,
          resolved: active.resolved, milestones: active.milestones,
          expiryDue: active.expiryDue,
          lowerTfSkipped: active.lowerTfSkipped,
          telegramFlush: telegramCounts,
          telegramDigest,
          providerFailures,
          lowerTimeframeLimitation: LOWER_TF_LIMITATION,
        };
        monitorState.lastWindowStart = windowStart;
        monitorState.lastRunAt = now;
        monitorState.lastStatus = 'completed';
        monitorState.lastMissedWindows = missedWindows;
        monitorState.lastSummary = summary;
        monitorState.recentProviderFailures = [
          ...providerFailures, ...monitorState.recentProviderFailures,
        ].slice(0, 20);
        await recordHeartbeat(source, 'completed', summary);
        return {
          ok: true, skipped: false, status: 'completed',
          ranAt: new Date(now).toISOString(), ...summary,
          freshness, newsBlocked, active: active.checked,
          renderFreeLimitation: RENDER_FREE_LIMITATION,
        };
      } catch (e) {
        monitorState.lastStatus = 'failed';
        monitorState.lastRunAt = now;
        await recordHeartbeat(source, 'failed', {
          windowStart: windowStartIso, intervalMinutes, missedWindows, error: e.message,
        });
        console.error('monitor run failed:', e.message);
        return { ok: false, skipped: false, status: 'failed', error: e.message,
          windowStart: windowStartIso, intervalMinutes, missedWindows };
      }
    } finally {
      release();
    }
  }

  async function scan({ source = 'manual' } = {}) {
    const release = await jobLock.acquireWait('scan', nowFn);
    try {
      await recordHeartbeat(source, 'started', {
        schedulerMinutes: scanIntervalMinutes(env),
      });
      try {
        const out = await scanOnce();
        scanState.lastRunAt = nowFn();
        scanState.lastStatus = 'completed';
        await recordHeartbeat(source, 'completed', {
          scannedAt: out.scannedAt,
          results: out.results.length,
          skipped: out.skipped.length,
          resolved: out.resolved.length,
          decisions: out.results.map(r => `${r.symbol}:${r.direction}`),
        });
        return out;
      } catch (e) {
        scanState.lastStatus = 'failed';
        await recordHeartbeat(source, 'failed', { error: e.message });
        throw e;
      }
    } finally {
      release();
    }
  }

  function sendJson(res, code, obj, extraHeaders = {}) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders });
    res.end(JSON.stringify(obj));
  }
  function readBody(req, maxBytes = 100_000) {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', chunk => { body += chunk; if (body.length > maxBytes) req.destroy(new Error('body too large')); });
      req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('invalid JSON')); } });
      req.on('error', reject);
    });
  }
  async function sessionUser(req) {
    const cookie = req.headers.cookie || '';
    const match = cookie.match(/(?:^|;\s*)session=([^;]+)/);
    if (!match) return null;
    const session = await db.findSession(decodeURIComponent(match[1]));
    if (!session) return null;
    return db.findUserById(session.userId);
  }
  async function startSession(user) {
    const token = newSessionToken();
    await db.addSession({ token, userId: user.id, expiresAt: Date.now() + 30 * 24 * 3600 * 1000 });
    return { 'set-cookie': `session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${30 * 24 * 3600}${env.NODE_ENV === 'production' ? '; Secure' : ''}` };
  }

  // In-memory auth rate limiting (Phase 2b small audit fix). Single
  // instance; counters reset on restart — documented, not a lockout system.
  const authAttempts = new Map();
  function authRateKey(req) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return forwarded || (req.socket && req.socket.remoteAddress) || 'unknown';
  }
  // Only FAILED attempts count: counting every tap (incl. successes and
  // retries while free hosting wakes up) locked real users out and gave
  // no feedback about why. Success clears the counter for that IP.
  function authRateLimited(req, now = Date.now()) {
    const max = Number(env.AUTH_RATE_LIMIT_MAX || 20);
    const windowMs = Number(env.AUTH_RATE_LIMIT_WINDOW_MINUTES || 15) * 60000;
    const key = authRateKey(req);
    const recent = (authAttempts.get(key) || []).filter(t => now - t < windowMs);
    authAttempts.set(key, recent);
    if (recent.length >= max) {
      return { limited: true, retryAfterSeconds: Math.max(1, Math.ceil((windowMs - (now - recent[0])) / 1000)) };
    }
    return { limited: false };
  }
  function recordAuthFailure(req, now = Date.now()) {
    const key = authRateKey(req);
    const recent = authAttempts.get(key) || [];
    recent.push(now);
    authAttempts.set(key, recent);
  }
  function clearAuthFailures(req) { authAttempts.delete(authRateKey(req)); }

  // Home chart rate limit: pair/timeframe tapping must not turn into
  // provider-quota abuse. Candles themselves come from the scan's
  // same-hour cache + shared Twelve Data budget (see marketdata).
  const chartAttempts = new Map();
  function chartRateLimited(userId, now = nowFn()) {
    const max = Number(env.CHART_RATE_LIMIT_PER_MINUTE || 30);
    const recent = (chartAttempts.get(userId) || []).filter(t => now - t < 60000);
    if (recent.length >= max) { chartAttempts.set(userId, recent); return true; }
    recent.push(now);
    chartAttempts.set(userId, recent);
    return false;
  }

  // Feedback/analytics/error rate limits (in-memory, per user).
  const actionAttempts = new Map();
  function actionRateLimited(key, max, windowMs, now = nowFn()) {
    const recent = (actionAttempts.get(key) || []).filter(t => now - t < windowMs);
    if (recent.length >= max) { actionAttempts.set(key, recent); return true; }
    recent.push(now); actionAttempts.set(key, recent); return false;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname;
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('referrer-policy', 'no-referrer');
      // CSP always; Google ad domains only when AdSense is configured.
      res.setHeader('content-security-policy', contentSecurityPolicy(env));
      // Auth wall: only health/minimal status, session check and the
      // auth endpoints are public. Every data API (signals, history,
      // insights, markets, calendar, journal, tools, stats, research)
      // requires a logged-in session; admin routes keep their own
      // ADMIN_TOKEN gate. No signal details leak to logged-out callers.
      const PUBLIC_API = ['/api/health', '/api/status', '/api/me',
        '/api/auth/signup', '/api/auth/login', '/api/auth/logout',
        '/api/auth/forgot-password', '/api/auth/reset-password'];
      let authedUser = null;
      if (p.startsWith('/api/') && !PUBLIC_API.includes(p)
        && !p.startsWith('/api/admin/') && p !== '/api/scan') {
        authedUser = await sessionUser(req);
        if (!authedUser) {
          return sendJson(res, 401, { error: 'Login required. Register or log in to use ForexWise Signals.' });
        }
      }

      if (p === '/api/health') return sendJson(res, 200, {
        ok: true, service: 'signals-app', time: new Date().toISOString(),
        paper: true, authRequired: true,
      });
      if (p === '/api/status') {
        // Logged-out status is minimal: no instruments, signals, stats
        // or provider detail. Full status needs a session (or admin).
        const statusUser = authedUser || await sessionUser(req);
        if (!statusUser) return sendJson(res, 200, {
          ok: true, service: 'signals-app', paper: true,
          authRequired: true,
          // Hash only (see signalChangeHash): lets the keep-awake
          // monitor detect signal changes logged-out, leaks nothing.
          signalChangeHash: signalChangeHash(db.data.signals),
          disclaimer: 'Paper/unvalidated signals. No profit guarantee. Register or log in to view the app.',
        });
        const providers = market.providerStatus();
        const enabled = enabledInstruments();
        const storage = db.status();
        const statusPayload = {
          ok: true,
          symbols: enabled.map(displaySymbol),
          instruments: enabled.map(i => i.symbol),
          instrumentsDefined: registry.length,
          instrumentsEnabled: enabled.length,
          engine: 'v2: 1h confluence >=5/7 + ADX>=30 + 4h trend, trailing stop 4xATR (paper/unvalidated; crypto-only Telegram, gold+majors app-only)',
          providers,
          twelvedataConfigured: providers.twelvedata.configured,
          forexMetals: providers.twelvedata.configured
            ? 'enabled via Twelve Data (gold+majors app-only research/paper; not sent to Telegram — licensing + no proven edge)'
            : 'disabled: market data not configured — crypto still works',
          telegramConfigured: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
          pushConfigured: pushConfig(env).configured,
          emailResetConfigured: emailConfig(env).configured,
          telegramInstruments: telegramAllowlist(env),
          telegramDigestHours: telegramDigestHours(env),
          paperTrading: paperTradingStatus(db.data.signals, { now: nowFn(), env }),
          calendar: calendarStatus(calendarProvider, newsCfg, nowFn()),
          sessions: sessionsAt(nowFn()),
          marketHours: marketHoursSummary(nowFn()),
          telegramOutbox: await db.telegramOutboxCounts().catch(() => null),
          schedulerMinutes: scanIntervalMinutes(env),
          monitorIntervalMinutes: monitorIntervalMinutes(env),
          monitoring: '5-minute server monitor (freshness/active/news/Telegram outbox) runs independently of the PWA while the process is awake; Render free sleep pauses it — see GET /api/admin/monitoring. Entry generation only on a new completed H1 candle.',
          storage,
          storageNote: storage.mode === 'postgres'
            ? 'Persistent storage; immutable signal ledger + append-only events.'
            : 'Temporary storage',
          licensing: 'Twelve Data free tier is for own paper trading only — no redistribution/selling of signals until a paid display licence (Venture $149/mo) is in place.',
          disclaimer: 'Confluence is an indicator count (x/7), not a probability. The algorithm cannot know the future. No guaranteed profit.',
        };
        if (!isAdminUser(statusUser, env)) {
          for (const k of ['providers','twelvedataConfigured','telegramConfigured','pushConfigured','emailResetConfigured','telegramInstruments','telegramDigestHours','telegramOutbox','schedulerMinutes','monitorIntervalMinutes','monitoring','storage','storageNote','licensing','engine','forexMetals']) delete statusPayload[k];
        }
        return sendJson(res, 200, statusPayload);
      }
      if (p === '/api/calendar' && req.method === 'GET') {
        const now = nowFn();
        const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days') || 14)));
        return sendJson(res, 200, {
          ...calendarStatus(calendarProvider, newsCfg, now),
          events: calendarProvider.eventsBetween(now - 24 * 3600 * 1000, now + days * 24 * 3600 * 1000)
            .map(e => ({ ...publicEvent(e, newsCfg, now), explanation: tools.explainEvent(e.name) })),
          note: 'Official release schedules only. forecast/actual are null at $0 (licensed data, never invented). WAIT_FOR_NEWS pauses new signals in the window; open signals are flagged, not auto-closed.',
        });
      }
      if (p === '/api/ads/config' && req.method === 'GET') {
        // Logged-in only (auth wall above): ads never load logged-out.
        return sendJson(res, 200, adsConfig(env, authedUser));
      }
      if (p === '/api/insights' && req.method === 'GET') {
        // Competitor-gap parity, honest: generated daily summary + weekly
        // outlook from existing scan/calendar data, education lessons and
        // a Free vs Premium comparison. No payments, no stock signals
        // (licence required), nothing copied.
        const now = nowFn();
        return sendJson(res, 200, buildInsights({
          latest: latestWithActiveState(),
          signals: db.data.signals,
          events: calendarProvider.eventsBetween(now, now + 7 * 24 * 3600 * 1000)
            .map(e => publicEvent(e, newsCfg, now)),
          now,
        }));
      }
      if (p === '/api/sessions' && req.method === 'GET') {
        return sendJson(res, 200, {
          ...sessionsAt(nowFn()),
          note: 'Session windows in local centre time, DST-correct via Intl timeZone. Recorded per scan for Phase 4 measurement; no session gate on signals yet (no invented edge).',
        });
      }
      if (p === '/api/instruments' && req.method === 'GET') {
        const now = nowFn();
        return sendJson(res, 200, {
          instruments: registry.map(i => ({
            ...publicInstrument(i, now),
            providerConfigured: providerFor(i) === 'binance' || market.providerStatus().twelvedata.configured,
          })),
          providers: market.providerStatus(),
          note: 'Wave 1 enabled: 7 majors + XAU/USD + BTC/ETH/SOL. Crosses + XAG/USD defined but disabled until the Twelve Data key test + Phase 4 validation. validated=false = paper/unvalidated.',
        });
      }
      if (p === '/api/history' && req.method === 'GET') {
        return sendJson(res, 200, { signals: [...db.data.signals].reverse().slice(0, 200).map(s => withNewsRisk(s)) });
      }
      const eventsMatch = p.match(/^\/api\/history\/([^/]+)\/events$/);
      if (eventsMatch && req.method === 'GET') {
        const signal = await db.getSignal(decodeURIComponent(eventsMatch[1]));
        if (!signal) return sendJson(res, 404, { error: 'Signal not found' });
        return sendJson(res, 200, {
          signal: publicSignal(signal),
          events: await db.listSignalEvents(signal.id),
          note: 'Append-only audit ledger: creation record is immutable; every lifecycle change is an event with price source and fill assumption.',
        });
      }
      if (p === '/api/scan-runs' && req.method === 'GET') {
        return sendJson(res, 200, {
          scanRuns: await db.listScanRuns(100),
          note: 'Every scan decision incl. NO_TRADE, blocked and provider errors. Losses and no-trades are not hidden.',
        });
      }
      if (p === '/api/stats' && req.method === 'GET') return sendJson(res, 200, {
        ...statsFrom(db.data.signals),
        groups: statsSplit(db.data.signals),
        paperTrading: paperTradingStatus(db.data.signals, { now: nowFn(), env }),
      });
      if (p === '/api/me' && req.method === 'GET') {
        const user = await sessionUser(req);
        return sendJson(res, 200, { user: user ? { id: user.id, email: user.email, isAdmin: isAdminUser(user, env) } : null });
      }
      if (p === '/api/signals' && req.method === 'GET') {
        const user = await sessionUser(req);
        if (!user) return sendJson(res, 401, { error: 'Login required to see signals.' });
        const latestRows = latestWithActiveState();
        return sendJson(res, 200, {
          latest: latestRows,
          active: db.data.signals.filter(s => s.status === 'active')
            .map(s => activeWithDetail(s, latestRows)),
          calendar: calendarStatus(calendarProvider, newsCfg, nowFn()),
          sessions: sessionsAt(nowFn()),
          marketHours: marketHoursSummary(nowFn()),
          paperTrading: paperTradingStatus(db.data.signals, { now: nowFn(), env }),
        });
      }

      // Home candlestick chart. Auth wall above already requires a
      // session (forex/gold candles stay app-only, logged-in). Real
      // completed candles only via the existing provider/cache/quota;
      // unavailable is reported honestly, never fabricated.
      if (p === '/api/chart' && req.method === 'GET') {
        const user = authedUser || await sessionUser(req);
        if (!user) return sendJson(res, 401, { error: 'Login required to see the chart.' });
        if (chartRateLimited(user.id)) {
          return sendJson(res, 429, { available: false, error: 'Too many chart requests — wait a minute.' });
        }
        const instrument = findInstrument(registry, url.searchParams.get('symbol') || '');
        if (!instrument || !instrument.enabled) {
          return sendJson(res, 404, { available: false, error: 'Unknown or disabled pair.' });
        }
        const timeframe = String(url.searchParams.get('timeframe') || 'H1').toUpperCase();
        if (!['M5','M15','M30','H1','H4','D1'].includes(timeframe)) {
          return sendJson(res, 400, { available: false, error: 'Timeframe must be M5, M15, M30, H1, H4 or D1.' });
        }
        try {
          const chart = await market.getChartCandles(instrument, { now: nowFn(), timeframe });
          const active = findActiveSignal(instrument.symbol, db.data.signals);
          return sendJson(res, 200, {
            available: true,
            ...chart,
            precision: instrument.precision,
            pairs: enabledInstruments().map(i => i.symbol),
            activeSignal: active ? {
              direction: active.direction, status: active.status,
              entry: active.entry,
              stopLoss: active.initialStopLoss ?? active.stopLoss,
              trailingStop: active.trailingStop ?? active.stopLoss,
              takeProfit1: active.takeProfit1, takeProfit2: active.takeProfit2,
              levelDistances: tools.signalLevelDistances({ instrument,
                entry: active.entry,
                stopLoss: active.initialStopLoss ?? active.stopLoss,
                takeProfit1: active.takeProfit1, takeProfit2: active.takeProfit2 }),
            } : null,
            disclaimer: 'Paper/unvalidated. Completed candles only; not financial advice.',
          });
        } catch (e) {
          return sendJson(res, 503, {
            available: false, symbol: instrument.symbol, timeframe,
            error: 'Chart data unavailable right now.',
            code: e.code || 'provider_error',
            pairs: enabledInstruments().map(i => i.symbol),
          });
        }
      }

      // ---- Phase 6 tools (journal/calculator/risk/scanner/research) ----
      // Frozen paper strategy, crypto-only Telegram and gold/majors
      // app-only policy are untouched by everything below.
      if (p === '/api/tools/position-size' && req.method === 'POST') {
        const body = await readBody(req).catch(() => null);
        if (!body) return sendJson(res, 400, { error: 'Invalid JSON body.' });
        const instrument = findInstrument(registry, body.instrument || '');
        const result = tools.positionSize({ ...body, instrument });
        return sendJson(res, result.ok ? 200 : 400, result);
      }
      if (p === '/api/tools/small-account-guard' && req.method === 'POST') {
        const user = await sessionUser(req);
        if (!user) return sendJson(res, 401, { error: 'Login required for personal tools.' });
        const body = await readBody(req).catch(() => null);
        if (!body) return sendJson(res, 400, { error: 'Invalid JSON body.' });
        const one = body.signalId
          ? db.data.signals.filter(x => x.id === body.signalId)
          : (body.signal && body.signal.symbol ? [body.signal] : null);
        const result = tools.smallAccountGuard({ ...body,
          signals: one || db.data.signals.filter(x => x.status === 'active'), registry });
        return sendJson(res, result.ok ? 200 : 400, result);
      }
      if (p === '/api/tools/research' && req.method === 'GET') {
        if (!isAdminUser(authedUser, env)) return sendJson(res, 403, { error: 'Not available.' });
        let hypotheses = [];
        try {
          const raw = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'HYPOTHESIS_REGISTRY.json'), 'utf8');
          hypotheses = JSON.parse(raw).hypotheses || [];
        } catch { hypotheses = []; }
        return sendJson(res, 200, tools.researchLab({
          hypotheses,
          paperTrading: paperTradingStatus(db.data.signals, { now: nowFn(), env }),
          stats: statsFrom(db.data.signals),
        }));
      }
      if (p.startsWith('/api/journal') || p === '/api/tools/portfolio-risk'
        || p === '/api/tools/scanner' || p === '/api/tools/preferences') {
        const user = await sessionUser(req);
        if (!user) return sendJson(res, 401, { error: 'Login required for journal and personal tools.' });
        if (p === '/api/journal' && req.method === 'GET') {
          const trades = await db.listJournalTrades(user.id);
          return sendJson(res, 200, {
            trades: trades.map(t => ({ ...t, result: tools.journalTradeResult(t) })),
            stats: tools.journalStats(trades),
          });
        }
        if (p === '/api/journal' && req.method === 'POST') {
          const body = await readBody(req).catch(() => null);
          if (!body) return sendJson(res, 400, { error: 'Invalid JSON body.' });
          const { errors, trade } = tools.validateJournalTrade(body, registry);
          if (errors.length) return sendJson(res, 400, { error: errors.join('; '), errors });
          const saved = await db.createJournalTrade(user.id, trade);
          return sendJson(res, 201, { trade: { ...saved, result: tools.journalTradeResult(saved) } });
        }
        if (p === '/api/journal/export.csv' && req.method === 'GET') {
          const trades = await db.listJournalTrades(user.id);
          res.writeHead(200, {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': 'attachment; filename="trading-journal.csv"',
          });
          return res.end(tools.journalToCsv(trades));
        }
        if (p === '/api/journal/import' && req.method === 'POST') {
          const body = await readBody(req, 1_000_000).catch(() => null);
          if (!body || typeof body.csv !== 'string') {
            return sendJson(res, 400, { error: 'Send JSON {csv: "..."} with header instrument,direction,entryPrice,size,...' });
          }
          const { trades, errors } = tools.journalFromCsv(body.csv, registry);
          let imported = 0;
          for (const t of trades) { await db.createJournalTrade(user.id, t); imported++; }
          return sendJson(res, 200, { imported, errors });
        }
        const journalMatch = p.match(/^\/api\/journal\/([^/]+)$/);
        if (journalMatch && req.method === 'PUT') {
          const body = await readBody(req).catch(() => null);
          if (!body) return sendJson(res, 400, { error: 'Invalid JSON body.' });
          const { errors, trade } = tools.validateJournalTrade(body, registry);
          if (errors.length) return sendJson(res, 400, { error: errors.join('; '), errors });
          const saved = await db.updateJournalTrade(user.id, decodeURIComponent(journalMatch[1]), trade);
          if (!saved) return sendJson(res, 404, { error: 'Journal trade not found.' });
          return sendJson(res, 200, { trade: { ...saved, result: tools.journalTradeResult(saved) } });
        }
        if (journalMatch && req.method === 'DELETE') {
          const deleted = await db.deleteJournalTrade(user.id, decodeURIComponent(journalMatch[1]));
          if (!deleted) return sendJson(res, 404, { error: 'Journal trade not found.' });
          return sendJson(res, 200, { ok: true, deleted: true });
        }
        if (p === '/api/tools/portfolio-risk' && req.method === 'GET') {
          const trades = await db.listJournalTrades(user.id);
          const openJournal = trades.filter(t => tools.journalTradeResult(t).status === 'open');
          const activeSignals = db.data.signals.filter(s2 => s2.status === 'active');
          return sendJson(res, 200, tools.portfolioRisk({
            openJournal, activeSignals, registry,
            riskPctPerTrade: Number(url.searchParams.get('riskPct') || 1),
          }));
        }
        if (p === '/api/tools/scanner' && req.method === 'GET') {
          return sendJson(res, 200, {
            rows: tools.scannerRows({
              registry, latest: db.data.latest,
              activeSignals: db.data.signals.filter(s2 => s2.status === 'active'),
              signalEvents: db.data.signalEvents || [],
              publishingAllowedFor: inst => telegramAllowed({
                symbol: displaySymbol(inst), instrument: inst.symbol,
                assetClass: inst.assetClass,
              }, env),
              sessions: sessionsAt(nowFn()), now: nowFn(),
            }),
            note: 'Market observations from the last scheduled scan only — not recommendations. No extra provider budget is spent. NO TRADE / ranging is an honest observation, not a signal. An ACTIVE BUY/SELL row is a previously approved paper signal still open; the latest scan decision is shown separately and does not hide it. Publishing-restricted (app-only) is separate from having an active signal.',
          });
        }
        if (p === '/api/tools/preferences' && req.method === 'GET') {
          return sendJson(res, 200, { preferences: await db.getUserPreferences(user.id) });
        }
        if (p === '/api/tools/preferences' && req.method === 'PUT') {
          const body = await readBody(req).catch(() => null);
          if (!body) return sendJson(res, 400, { error: 'Invalid JSON body.' });
          const existing = await db.getUserPreferences(user.id);
          const prefs = {
            ...existing,
            calendarCurrencies: Array.isArray(body.calendarCurrencies)
              ? body.calendarCurrencies.map(c => String(c).toUpperCase()).slice(0, 12)
              : (existing.calendarCurrencies || []),
            notifyInApp: body.notifyInApp === undefined
              ? Boolean(existing.notifyInApp) : Boolean(body.notifyInApp),
            // Push categories default ON for subscribed devices; explicit
            // false in Settings turns a category off (respected by notifyPush).
            pushNewSignals: body.pushNewSignals === undefined
              ? existing.pushNewSignals !== false : Boolean(body.pushNewSignals),
            pushTpUpdates: body.pushTpUpdates === undefined
              ? existing.pushTpUpdates !== false : Boolean(body.pushTpUpdates),
            pushSlExpired: body.pushSlExpired === undefined
              ? existing.pushSlExpired !== false : Boolean(body.pushSlExpired),
            note: 'Push goes only to devices you enabled in Settings. Telegram stays crypto-only.',
          };
          return sendJson(res, 200, { preferences: await db.setUserPreferences(user.id, prefs) });
        }
        return sendJson(res, 404, { error: 'Not found' });
      }

      // Admin gate (constant-time compare; token never logged/echoed).
      const requireAdmin = async () => {
        const adminUser = authedUser || await sessionUser(req);
        if (!isAdminUser(adminUser, env)) { sendJson(res, 403, { error: 'Not available.' }); return false; }
        const adminToken = env.ADMIN_TOKEN || process.env.ADMIN_TOKEN;
        if (!adminToken) {
          sendJson(res, 503, { error: 'Admin is not configured.' });
          return false;
        }
        const provided = req.headers['x-admin-token'] || '';
        if (!safeEqual(provided, adminToken)) {
          sendJson(res, 401, { error: 'Invalid admin token.' });
          return false;
        }
        return true;
      };

      // PR-A diagnostics: rejection funnel per instrument (24h/7d/30d)
      // + Telegram health + scheduler heartbeat. Admin-only; no secrets.
      if (p === '/api/admin/diagnostics' && req.method === 'GET') {
        if (!await requireAdmin()) return;
        const windowParam = url.searchParams.get('window') || '24h';
        if (!WINDOWS[windowParam]) {
          return sendJson(res, 400, { error: 'window must be one of 24h, 7d, 30d.' });
        }
        const now = nowFn();
        const runs = await db.listScanRunsSince(now - WINDOWS[windowParam]);
        const heartbeats = await db.listSchedulerHeartbeats(50);
        return sendJson(res, 200, {
          funnel: diagnosticsFunnel(runs, { window: windowParam, now }),
          windows: Object.keys(WINDOWS),
          telegramHealth: telegramHealth({
            outbox: db.data.telegramOutbox || [],
            signals: db.data.signals || [],
            heartbeats,
            configured: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
            allowlist: telegramAllowlist(env),
            now,
          }),
          scheduler: {
            intervalMinutes: scanIntervalMinutes(env),
            monitorIntervalMinutes: monitorIntervalMinutes(env),
            heartbeats: heartbeats.slice(0, 10),
            note: 'Missing heartbeats = process asleep/down (Render free spins down with inactivity). Heartbeats record scans that ran; they do not keep the host awake.',
          },
        });
      }
      // Phase 5 PR B: monitoring status + frequency diagnostics.
      // Admin-only; no secrets (provider quota/cache stats only).
      if (p === '/api/admin/monitoring' && req.method === 'GET') {
        if (!await requireAdmin()) return;
        const windowParam = url.searchParams.get('window') || '24h';
        if (!WINDOWS[windowParam]) {
          return sendJson(res, 400, { error: 'window must be one of 24h, 7d, 30d.' });
        }
        const now = nowFn();
        const scanMinutes = scanIntervalMinutes(env);
        const monitorMinutes = monitorIntervalMinutes(env);
        const [runs, heartbeats] = await Promise.all([
          db.listScanRunsSince(now - WINDOWS[windowParam]),
          typeof db.listSchedulerHeartbeatsSince === 'function'
            ? db.listSchedulerHeartbeatsSince(now - WINDOWS[windowParam])
            : db.listSchedulerHeartbeats(500),
        ]);
        const byAtDesc = (a, b) => Date.parse(b.at || '') - Date.parse(a.at || '');
        const lastScanHeartbeat = heartbeats
          .filter(h => h.source !== 'monitor' && h.status === 'completed').sort(byAtDesc)[0] || null;
        const lastMonitorHeartbeat = heartbeats
          .filter(h => h.source === 'monitor' && h.status === 'completed').sort(byAtDesc)[0] || null;
        const providers = market.providerStatus();
        const freshness = staleInstruments(latestEntries(), { now });
        return sendJson(res, 200, {
          window: windowParam,
          scheduler: {
            scanIntervalMinutes: scanMinutes,
            scanEnabled: scanMinutes > 0,
            monitorIntervalMinutes: monitorMinutes,
            monitorEnabled: monitorMinutes > 0,
            jobLock: jobLock.status(),
            processUptimeSeconds: Math.round(process.uptime()),
            lastScanAt: lastScanHeartbeat ? lastScanHeartbeat.at : null,
            nextScanAtEstimate: scanMinutes > 0 && lastScanHeartbeat
              ? new Date(Date.parse(lastScanHeartbeat.at) + scanMinutes * 60000).toISOString() : null,
            lastMonitorAt: lastMonitorHeartbeat ? lastMonitorHeartbeat.at : null,
            nextMonitorWindowStart: monitorMinutes > 0
              ? new Date(windowStartFor(now, monitorMinutes * 60000) + monitorMinutes * 60000).toISOString() : null,
            lastMonitorSummary: monitorState.lastSummary,
            recentProviderFailures: monitorState.recentProviderFailures,
            note: 'nextScanAtEstimate is last completed scan + interval (the interval timer is not wall-clock aligned). '
              + RENDER_FREE_LIMITATION,
          },
          heartbeatGaps: heartbeatGaps(heartbeats, { now, intervalMinutes: monitorMinutes || 5 }),
          frequency: frequencyDiagnostics({
            scanRuns: runs, heartbeats, outbox: db.data.telegramOutbox || [],
            now, window: windowParam, windowMs: WINDOWS[windowParam],
            scanInterval: scanMinutes, monitorInterval: monitorMinutes,
          }),
          providers: {
            twelvedata: providers.twelvedata,
            binance: providers.binance,
            cache: providers.cache || null,
            quotaNote: 'Twelve Data budget counter is in-memory and resets on restart/sleep; the same-hour candle cache is what keeps H1 scanning inside the free tier. The 5-minute monitor spends no Twelve Data credits.',
          },
          staleInstruments: freshness.stale,
          freshness: { staleCount: freshness.staleCount, freshCount: freshness.freshCount, note: freshness.note },
          activeSignals: db.data.signals.filter(x => x.status === 'active').map(x => ({
            id: x.id, symbol: x.symbol, instrument: x.instrument || null,
            assetClass: x.assetClass || null, direction: x.direction,
            createdAt: x.createdAt,
            lowerTfPolling: x.assetClass === 'crypto' ? '5m_binance' : 'none_h1_scan_only',
          })),
          newsBlocked: newsBlockedNow(now),
          telegram: {
            ...telegramHealth({
              outbox: db.data.telegramOutbox || [],
              signals: db.data.signals || [],
              heartbeats,
              configured: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
              allowlist: telegramAllowlist(env),
              now,
            }),
            marketDigest: {
              status: telegramDigestHours(env) === 0 ? 'disabled' : 'enabled',
              intervalHours: telegramDigestHours(env),
              env: 'TELEGRAM_DIGEST_HOURS (default 4, 0=off)',
              scope: 'crypto watchlist only (BTC/ETH/SOL); gold/forex app-only (licensing + no proven edge)',
              dedupe: 'one digest per window via outbox dedupe_key digest:<windowStart>; stale digests expire instead of posting late',
              lastDigest: (() => {
                const rows = (db.data.telegramOutbox || []).filter(o => o.kind === 'digest')
                  .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));
                return rows.length ? { status: rows[0].status, createdAt: rows[0].createdAt, sentAt: rows[0].sentAt || null } : null;
              })(),
            },
          },
          lowerTimeframeLimitation: LOWER_TF_LIMITATION,
          renderFreeLimitation: RENDER_FREE_LIMITATION,
          entryGeneration: 'Only on a new completed H1 candle: repeated scans of the same sourceCandleCloseTime are blocked as blocked_duplicate_candle (recorded on the scan_run). The monitor never creates entries.',
        });
      }
      if (p === '/api/admin/monitor' && req.method === 'POST') {
        if (!await requireAdmin()) return;
        const body = await readBody(req).catch(() => ({}));
        return sendJson(res, 200, await monitorOnce({
          source: 'monitor', force: Boolean(body && body.force),
        }));
      }
      if (p === '/api/admin/telegram-health' && req.method === 'GET') {
        if (!await requireAdmin()) return;
        return sendJson(res, 200, telegramHealth({
          outbox: db.data.telegramOutbox || [],
          signals: db.data.signals || [],
          heartbeats: await db.listSchedulerHeartbeats(50),
          configured: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
          allowlist: telegramAllowlist(env),
          now: nowFn(),
        }));
      }
      // Admin publishing controls (display only in Phase 6): the allowlist
      // itself stays env-controlled (TELEGRAM_INSTRUMENTS) so a UI bug can
      // never start redistributing licensed data.
      if (p === '/api/admin/publishing' && req.method === 'GET') {
        if (!await requireAdmin()) return;
        return sendJson(res, 200, {
          telegramInstruments: telegramAllowlist(env),
          telegramConfigured: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
          pushConfigured: pushConfig(env).configured,
          emailResetConfigured: emailConfig(env).configured,
          modes: {
            crypto: 'paper signals to Telegram + app',
            gold: 'app-only research/paper (Twelve Data licensing)',
            forexMajors: 'app-only research (no edge Phase 4/4b + licensing)',
            crossesXag: 'registered, disabled',
          },
          newsKillSwitchUntil: newsCfg.killSwitchUntil || null,
          note: 'Change publishing via TELEGRAM_INSTRUMENTS in host env only. UI toggles deliberately not built in Phase 6.',
        });
      }
      if (p === '/api/scan' && req.method === 'POST') {
        if (!await requireAdmin()) return;
        return sendJson(res, 200, await scan({ source: 'admin_manual' }));
      }
      // Admin Telegram test (one labelled message, rate-limited).
      if (p === '/api/admin/telegram-test' && req.method === 'POST') {
        if (!await requireAdmin()) return;
        const { status, body, retryAfterSeconds } = await sendTelegramTest();
        return sendJson(res, status, body,
          retryAfterSeconds ? { 'retry-after': String(retryAfterSeconds) } : {});
      }
      // Admin broadcast: owner announcement push to every opted-in
      // device. ADMIN_TOKEN gated, rate-limited (max 10/hour counting
      // only sends accepted by at least one device — 0-device/failed
      // attempts never consume the limit), every send audit-logged.
      // Announcements are never signals: signal-like wording needs an
      // explicit acknowledgement and is recorded as such.
      if (p === '/api/admin/broadcast' && req.method === 'GET') {
        if (!await requireAdmin()) return;
        const subs = await db.listPushSubscriptions();
        return sendJson(res, 200, {
          pushConfigured: pushConfig(env).configured,
          devices: subs.length,
          subscribers: new Set(subs.map(x => x.userId)).size,
          history: await db.listBroadcastLog(10),
          limits: { titleMax: 80, messageMax: 240, perHour: 10 },
        });
      }
      if (p === '/api/admin/broadcast' && req.method === 'POST') {
        if (!await requireAdmin()) return;
        const body = await readBody(req).catch(() => null);
        if (body === null) return sendJson(res, 400, { error: 'Invalid JSON body.' });
        const v = validateBroadcast(body);
        if (!v.ok) return sendJson(res, 400, { error: v.errors.join(' '), code: 'invalid_broadcast' });
        if (body.confirm !== true) {
          return sendJson(res, 400, { error: 'Confirm the broadcast before sending.', code: 'confirm_required' });
        }
        if (v.signalLike && body.acknowledgeSignalLike !== true) {
          return sendJson(res, 400, {
            error: 'This looks like a trading signal. Broadcasts are announcements only — reword it, or acknowledge to send anyway.',
            code: 'signal_like_warning', signalLike: true,
          });
        }
        const cfg = pushConfig(env); // inbox works even if push is unconfigured
        const now = nowFn();
        // Only broadcasts accepted by >=1 device count toward the
        // limit; 0-device and all-failed attempts are free to retry.
        const recent = (await db.listBroadcastLog(100))
          .filter(x => Number(x.sent) > 0 && now - Date.parse(x.at || '') < 3600 * 1000);
        if (recent.length >= 10) {
          const oldest = Math.min(...recent.map(x => Date.parse(x.at)));
          const retryAtMs = oldest + 3600 * 1000;
          const retry = Math.max(1, Math.ceil((retryAtMs - now) / 1000));
          const retryCat = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Africa/Kigali', day: '2-digit', month: 'short',
            hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
          }).format(new Date(retryAtMs));
          return sendJson(res, 429, {
            error: `Broadcast limit reached (10 per hour). Try again at ${retryCat} CAT.`,
            code: 'rate_limited', retryAt: new Date(retryAtMs).toISOString(), retryAfterSeconds: retry,
          }, { 'retry-after': String(retry) });
        }
        const subs = cfg.configured ? await db.listPushSubscriptions() : [];
        // Broadcast ignores per-category preferences by design and
        // includes the admin sender's own devices, so the owner gets
        // the same announcement as everyone else.
        const sender = authedUser || await sessionUser(req);
        const senderDevices = sender ? subs.filter(x => x.userId === sender.id).length : 0;
        const payloadObj = broadcastPayload(v);
        const payload = JSON.stringify(payloadObj);
        // Also to Telegram channel by default (checkbox; uncheck =
        // app-only). Same announcement guard above applies. Through
        // the deduped outbox so delivery is auditable/retryable.
        const telegramRequested = body.telegram !== false;
        let telegram = { requested: telegramRequested, status: telegramRequested ? 'pending' : 'not_requested' };
        if (telegramRequested) {
          try {
            const { entry } = await db.enqueueTelegram({
              dedupeKey: `broadcast:${payloadObj.id}`, kind: 'announcement', signalId: null,
              text: formatTelegramAnnouncement(v), now,
            });
            await flushTelegramOutbox(now);
            const rec = (db.data.telegramOutbox || []).find(o => o.id === entry.id) || entry;
            telegram = { requested: true, status: rec.status, outboxId: rec.id, error: rec.status === 'sent' ? null : (rec.lastError || null) };
          } catch (e) { telegram = { requested: true, status: 'failed', error: e.message }; }
        }
        let sent = 0; let failed = 0; let pruned = 0;
        for (const sub of subs) {
          try {
            const result = await sendPushImpl(sub, payload, cfg);
            if (result && result.dead) { await db.removePushSubscription(null, sub.endpoint); pruned++; }
            else if (result && result.status >= 200 && result.status < 300) sent++;
            else failed++;
          } catch (e) { failed++; console.error('broadcast push failed:', e.message); }
        }
        const log = await db.addBroadcastLog({
          title: v.title, message: v.message, link: v.link,
          signalLike: v.signalLike, devices: subs.length, sent, failed, pruned,
          telegramRequested, telegramStatus: telegram.status,
        });
        // Inbox entry for EVERY registered user incl. the admin sender,
        // even with push off — dedupe key matches the backfill below.
        let inboxCreated = 0;
        for (const user of await db.listUsers()) {
          const created = await db.addNotification({
            userId: user.id, kind: 'broadcast',
            title: `ForexWise Signals — ${v.title}`, body: v.message,
            link: v.link || '/', dedupeKey: `broadcast-log:${log.id}`,
            createdAt: log.at,
          }).catch(() => null);
          if (created) inboxCreated++;
        }
        // sent = accepted by the push service (HTTP 2xx), which is not
        // proof the phone displayed it; the UI says so honestly.
        return sendJson(res, 200, {
          ok: true, devices: subs.length, sent, failed, pruned, log,
          broadcastId: payloadObj.id, tag: payloadObj.tag,
          senderDevices, senderIncluded: senderDevices > 0, inboxCreated, pushConfigured: cfg.configured, telegram,
        });
      }
      // Phase 4 backtest on the server (key stays in host env).
      if (p === '/api/admin/backtest-phase4' && req.method === 'POST') {
        if (!await requireAdmin()) return;
        const body = await readBody(req).catch(() => null);
        if (body === null) return sendJson(res, 400, { error: 'Invalid JSON body.' });
        const { status, body: out } = await backtestJobs.start(body);
        return sendJson(res, status, out);
      }
      const backtestMatch = p.match(/^\/api\/admin\/backtest-phase4\/([^/]+)$/);
      if (backtestMatch && req.method === 'GET') {
        if (!await requireAdmin()) return;
        const job = await db.getBacktestJob(decodeURIComponent(backtestMatch[1]));
        if (!job) return sendJson(res, 404, { error: 'Backtest job not found.' });
        return sendJson(res, 200, { job: backtestJobs.publicJob(job) });
      }
      if (p === '/api/admin/backtest-phase4' && req.method === 'GET') {
        if (!await requireAdmin()) return;
        const jobs = await db.listBacktestJobs(10);
        return sendJson(res, 200, { jobs: jobs.map(j => backtestJobs.publicJob(j)) });
      }
      // Phase 4b variant research (pre-registered hypotheses, candle cache,
      // promotion gate). Same admin gate; live config is never changed here.
      if (p === '/api/admin/backtest-phase4b' && req.method === 'POST') {
        if (!await requireAdmin()) return;
        const body = await readBody(req).catch(() => null);
        if (body === null) return sendJson(res, 400, { error: 'Invalid JSON body.' });
        const { status, body: out } = await backtestJobs.start(body, 'phase4b');
        return sendJson(res, status, out);
      }
      const backtest4bMatch = p.match(/^\/api\/admin\/backtest-phase4b\/([^/]+)$/);
      if (backtest4bMatch && req.method === 'GET') {
        if (!await requireAdmin()) return;
        const job = await db.getBacktestJob(decodeURIComponent(backtest4bMatch[1]));
        if (!job) return sendJson(res, 404, { error: 'Backtest job not found.' });
        return sendJson(res, 200, { job: backtestJobs.publicJob(job) });
      }
      if (p === '/api/admin/backtest-phase4b' && req.method === 'GET') {
        if (!await requireAdmin()) return;
        const jobs = (await db.listBacktestJobs(20))
          .filter(j => j.params && j.params.kind === 'phase4b');
        return sendJson(res, 200, { jobs: jobs.map(j => backtestJobs.publicJob(j)) });
      }
      if ((p === '/api/auth/signup' || p === '/api/auth/login') && req.method === 'POST') {
        const limit = authRateLimited(req);
        if (limit.limited) {
          return sendJson(res, 429,
            { error: 'Too many failed login/signup attempts. Wait a few minutes and try again.', code: 'rate_limited' },
            { 'retry-after': String(limit.retryAfterSeconds) });
        }
        const { email, password, noSession } = await readBody(req);
        const cleanEmail = String(email || '').trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) return sendJson(res, 400, { error: 'Enter a valid email address.', code: 'invalid_email' });
        if (!password || String(password).length < 8) return sendJson(res, 400, { error: 'Password must be at least 8 characters.', code: 'password_too_short' });
        if (p.endsWith('signup')) {
          if (await db.findUserByEmail(cleanEmail)) {
            recordAuthFailure(req);
            return sendJson(res, 409, { error: 'This email already has an account. Use the Login screen and your password.', code: 'account_exists' });
          }
          const user = await db.addUser({ id: crypto.randomUUID(), email: cleanEmail, passwordHash: hashPassword(String(password)), createdAt: new Date().toISOString() });
          clearAuthFailures(req);
          await db.recordAnalyticsEvent({ day: kigaliDay(nowFn()), kind: 'signup', userHash: dailyUserHash(user.id, kigaliDay(nowFn()), env) }).catch(() => null);
          if (noSession) return sendJson(res, 201, { user: { id: user.id, email: user.email }, message: 'Account created. Now log in.' });
          return sendJson(res, 201, { user: { id: user.id, email: user.email }, message: 'Account created. You are logged in.' }, await startSession(user));
        }
        const user = await db.findUserByEmail(cleanEmail);
        if (!user) {
          recordAuthFailure(req);
          return sendJson(res, 401, { error: 'No account with this email yet. Use the Register screen first.', code: 'no_account' });
        }
        if (!verifyPassword(String(password), user.passwordHash)) {
          recordAuthFailure(req);
          return sendJson(res, 401, { error: 'Wrong password for this account. Check it (tap Show password) and try again.', code: 'wrong_password' });
        }
        clearAuthFailures(req);
        return sendJson(res, 200, { user: { id: user.id, email: user.email }, message: 'Logged in.' }, await startSession(user));
      }
      if (p === '/api/auth/change-password' && req.method === 'POST') {
        const user = await sessionUser(req);
        if (!user) return sendJson(res, 401, { error: 'Login required to change your password.', code: 'login_required' });
        const { currentPassword, newPassword } = await readBody(req);
        if (!newPassword || String(newPassword).length < 8) return sendJson(res, 400, { error: 'New password must be at least 8 characters.', code: 'password_too_short' });
        if (!verifyPassword(String(currentPassword || ''), user.passwordHash)) return sendJson(res, 401, { error: 'Current password is wrong.', code: 'wrong_password' });
        await db.updateUserPassword(user.id, hashPassword(String(newPassword)));
        return sendJson(res, 200, { ok: true, message: 'Password changed.' });
      }

      // ---- Feedback / analytics / client errors (self-hosted) ----
      if (p === '/api/feedback' && req.method === 'POST') {
        const user = authedUser || await sessionUser(req);
        if (actionRateLimited(`feedback:${user.id}`, 5, 3600000)) {
          return sendJson(res, 429, { error: 'Too many messages. Wait an hour and try again.', code: 'rate_limited' });
        }
        const body = await readBody(req).catch(() => null);
        const v = validateFeedback(body || {});
        if (v.error) return sendJson(res, 400, { error: v.error });
        const record = await db.addFeedback({ userId: user.id, email: user.email, category: v.category, message: v.message });
        await notifyAdminsFeedback(record);
        return sendJson(res, 201, { ok: true, id: record.id, message: 'Thank you — your message was sent.' });
      }
      if (p === '/api/analytics/event' && req.method === 'POST') {
        const user = authedUser || await sessionUser(req);
        if (actionRateLimited(`analytics:${user.id}`, 240, 3600000)) return sendJson(res, 429, { error: 'Rate limited.' });
        const body = await readBody(req).catch(() => null);
        const screen = body && SCREENS.includes(body.screen) ? body.screen : 'other';
        const day = kigaliDay(nowFn());
        await db.recordAnalyticsEvent({ day, kind: 'screen_view', screen, userHash: dailyUserHash(user.id, day, env) });
        return sendJson(res, 202, { ok: true });
      }
      if (p === '/api/client-errors' && req.method === 'POST') {
        const user = authedUser || await sessionUser(req);
        if (actionRateLimited(`errors:${user.id}`, 20, 3600000)) return sendJson(res, 429, { error: 'Rate limited.' });
        const body = await readBody(req).catch(() => null);
        const v = validateClientError(body || {});
        if (v.error) return sendJson(res, 400, { error: v.error });
        await db.addClientError(v);
        return sendJson(res, 202, { ok: true });
      }
      if (p === '/api/admin/feedback' && req.method === 'GET') {
        if (!await requireAdmin()) return;
        const feedback = await db.listFeedback(100);
        return sendJson(res, 200, { feedback, open: feedback.filter(f => !f.resolvedAt).length });
      }
      const feedbackResolve = p.match(/^\/api\/admin\/feedback\/([^/]+)\/resolve$/);
      if (feedbackResolve && req.method === 'POST') {
        if (!await requireAdmin()) return;
        const body = await readBody(req).catch(() => ({}));
        const record = await db.resolveFeedback(decodeURIComponent(feedbackResolve[1]), body.resolved !== false);
        if (!record) return sendJson(res, 404, { error: 'Feedback not found.' });
        return sendJson(res, 200, { ok: true, feedback: record });
      }
      const feedbackDelete = p.match(/^\/api\/admin\/feedback\/([^/]+)$/);
      if (feedbackDelete && req.method === 'DELETE') {
        if (!await requireAdmin()) return;
        if (!await db.deleteFeedback(decodeURIComponent(feedbackDelete[1]))) return sendJson(res, 404, { error: 'Feedback not found.' });
        return sendJson(res, 200, { ok: true });
      }
      if (p === '/api/admin/analytics' && req.method === 'GET') {
        if (!await requireAdmin()) return;
        const since = kigaliDay(nowFn() - 13 * 86400000);
        const events = await db.listAnalyticsEvents(since);
        const feedback = await db.listFeedback(200);
        const errors = await db.listClientErrors(200);
        return sendJson(res, 200, {
          days: aggregateAnalytics(events, 14, nowFn()),
          totalUsers: (db.data.users || []).length,
          openFeedback: feedback.filter(f => !f.resolvedAt).length,
          clientErrors: errors.length,
          note: 'Aggregate counts only. No IP, email or device fingerprint is stored for analytics.',
        });
      }
      if (p === '/api/admin/client-errors' && req.method === 'GET') {
        if (!await requireAdmin()) return;
        return sendJson(res, 200, { errors: await db.listClientErrors(100) });
      }
      const errorDelete = p.match(/^\/api\/admin\/client-errors\/([^/]+)$/);
      if (errorDelete && req.method === 'DELETE') {
        if (!await requireAdmin()) return;
        if (!await db.deleteClientError(decodeURIComponent(errorDelete[1]))) return sendJson(res, 404, { error: 'Error report not found.' });
        return sendJson(res, 200, { ok: true });
      }

      // ---- Notification inbox (auth-walled by the gate above) ----
      if (p === '/api/notifications' && req.method === 'GET') {
        const user = authedUser || await sessionUser(req);
        // Idempotent backfill: last 10 broadcasts appear in every
        // user's inbox (incl. ones sent before the inbox existed).
        for (const entry of await db.listBroadcastLog(10)) {
          await db.addNotification({
            userId: user.id, kind: 'broadcast',
            title: `ForexWise Signals — ${entry.title}`, body: entry.message,
            link: entry.link || '/', dedupeKey: `broadcast-log:${entry.id}`,
            createdAt: entry.at,
          }).catch(() => null);
        }
        const notifications = await db.listNotifications(user.id, 50);
        return sendJson(res, 200, {
          notifications,
          unread: notifications.filter(n => !n.readAt).length,
        });
      }
      if (p === '/api/notifications/unread-count' && req.method === 'GET') {
        const user = authedUser || await sessionUser(req);
        return sendJson(res, 200, { unread: await db.unreadNotificationCount(user.id) });
      }
      if (p === '/api/notifications/read-all' && req.method === 'POST') {
        const user = authedUser || await sessionUser(req);
        const marked = await db.markAllNotificationsRead(user.id);
        return sendJson(res, 200, { ok: true, marked, unread: 0 });
      }
      const notifReadMatch = p.match(/^\/api\/notifications\/([^/]+)\/read$/);
      if (notifReadMatch && req.method === 'POST') {
        const user = authedUser || await sessionUser(req);
        const note = await db.markNotificationRead(user.id, decodeURIComponent(notifReadMatch[1]));
        if (!note) return sendJson(res, 404, { error: 'Notification not found.' });
        return sendJson(res, 200, { ok: true, notification: note, unread: await db.unreadNotificationCount(user.id) });
      }

      if (p === '/api/notifications' && req.method === 'DELETE') {
        const user = authedUser || await sessionUser(req);
        const deleted = await db.deleteAllNotifications(user.id);
        return sendJson(res, 200, { ok: true, deleted, unread: 0 });
      }
      const notifDeleteMatch = p.match(/^\/api\/notifications\/([^/]+)$/);
      if (notifDeleteMatch && req.method === 'DELETE') {
        const user = authedUser || await sessionUser(req);
        const note = await db.deleteNotification(user.id, decodeURIComponent(notifDeleteMatch[1]));
        if (!note) return sendJson(res, 404, { error: 'Notification not found.' });
        return sendJson(res, 200, { ok: true, deleted: 1, unread: await db.unreadNotificationCount(user.id) });
      }

      // ---- Web Push (auth-walled by the gate above) ----
      if (p === '/api/push/config' && req.method === 'GET') {
        const user = authedUser || await sessionUser(req);
        const cfg = pushConfig(env);
        const mine = user ? await db.listUserPushSubscriptions(user.id) : [];
        return sendJson(res, 200, {
          configured: cfg.configured,
          publicKey: cfg.publicKey,
          subscriptionCount: mine.length,
          note: cfg.configured
            ? 'Push is configured. Enable it per device in Settings.'
            : 'Push is not configured on the server yet (VAPID keys not set in host env). Telegram alerts still work.',
        });
      }
      if (p === '/api/push/subscribe' && req.method === 'POST') {
        const user = authedUser || await sessionUser(req);
        if (!pushConfig(env).configured) {
          return sendJson(res, 503, { error: 'Push notifications are not configured on the server yet.', code: 'push_not_configured' });
        }
        const body = await readBody(req).catch(() => null);
        const subscription = validateSubscription(body && body.subscription);
        if (!subscription) return sendJson(res, 400, { error: 'Invalid push subscription.', code: 'invalid_subscription' });
        await db.addPushSubscription(user.id, subscription);
        const mine = await db.listUserPushSubscriptions(user.id);
        return sendJson(res, 201, { ok: true, subscriptionCount: mine.length });
      }
      if (p === '/api/push/unsubscribe' && req.method === 'POST') {
        const user = authedUser || await sessionUser(req);
        const body = await readBody(req).catch(() => null);
        const endpoint = String((body && body.endpoint) || '');
        if (!endpoint) return sendJson(res, 400, { error: 'Endpoint required.', code: 'endpoint_required' });
        const removed = await db.removePushSubscription(user.id, endpoint);
        const mine = await db.listUserPushSubscriptions(user.id);
        return sendJson(res, 200, { ok: true, removed, subscriptionCount: mine.length });
      }
      if (p === '/api/push/test' && req.method === 'POST') {
        // Clearly-labelled test to the caller's OWN devices only — never
        // a fake signal, never to other users.
        const user = authedUser || await sessionUser(req);
        const cfg = pushConfig(env);
        if (!cfg.configured) {
          return sendJson(res, 503, { error: 'Push notifications are not configured on the server yet.', code: 'push_not_configured' });
        }
        const mine = await db.listUserPushSubscriptions(user.id);
        if (!mine.length) return sendJson(res, 400, { error: 'No push subscription on this account yet. Enable push in Settings first.', code: 'no_subscription' });
        let sent = 0; let pruned = 0;
        const testPayload = {
          title: 'ForexWise Signals — test',
          body: 'SYSTEM TEST — NOT A TRADING SIGNAL. Push notifications work on this device.',
          url: '/', tag: 'forexwise-test-' + Date.now(), kind: 'test',
        };
        const payload = JSON.stringify(testPayload);
        await db.addNotification({
          userId: user.id, kind: 'test', title: testPayload.title,
          body: testPayload.body, link: '/',
          dedupeKey: `test:${testPayload.tag}`,
        }).catch(() => null);
        for (const sub of mine) {
          try {
            const result = await sendPushImpl(sub, payload, cfg);
            if (result && result.dead) { await db.removePushSubscription(null, sub.endpoint); pruned++; }
            else if (result && result.status >= 200 && result.status < 300) sent++;
          } catch (e) { console.error('push test failed:', e.message); }
        }
        return sendJson(res, 200, { ok: true, sent, pruned, tag: testPayload.tag, title: testPayload.title, body: testPayload.body });
      }

      // ---- Email password reset (enumeration-safe) ----
      if (p === '/api/auth/forgot-password' && req.method === 'POST') {
        const limit = authRateLimited(req);
        if (limit.limited) {
          return sendJson(res, 429,
            { error: 'Too many attempts. Wait a few minutes and try again.', code: 'rate_limited' },
            { 'retry-after': String(limit.retryAfterSeconds) });
        }
        recordAuthFailure(req); // every request counts: no account probing
        const body = await readBody(req).catch(() => ({}));
        const cleanEmail = String((body && body.email) || '').trim().toLowerCase();
        const cfg = emailConfig(env);
        if (!cfg.configured) {
          // Honest, and identical whether or not the account exists.
          return sendJson(res, 200, {
            ok: true, emailConfigured: false,
            message: 'Email password reset is not configured yet. Contact the owner (Telegram @KIGALIFOREXSIGNALS) to reset your password.',
          });
        }
        try {
          const user = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)
            ? await db.findUserByEmail(cleanEmail) : null;
          if (user) {
            const token = crypto.randomBytes(32).toString('base64url');
            await db.addPasswordResetToken({
              userId: user.id,
              tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
              expiresAt: nowFn() + 3600 * 1000,
            });
            await sendEmailImpl({ to: user.email, ...resetEmail(cfg.baseUrl, token) }, env);
          }
        } catch (e) {
          console.error('forgot-password failed:', e.message);
        }
        // Same answer for existing, non-existing and invalid emails.
        return sendJson(res, 200, {
          ok: true, emailConfigured: true,
          message: 'If an account exists for that email, a reset link is on its way (valid 1 hour). Check your inbox and spam folder.',
        });
      }
      if (p === '/api/auth/reset-password' && req.method === 'POST') {
        const body = await readBody(req).catch(() => null);
        const token = String((body && body.token) || '');
        const newPassword = String((body && body.newPassword) || '');
        if (newPassword.length < 8) {
          return sendJson(res, 400, { error: 'New password must be at least 8 characters.', code: 'password_too_short' });
        }
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        const record = token ? await db.consumePasswordResetToken(tokenHash, nowFn()) : null;
        if (!record) {
          return sendJson(res, 400, { error: 'This reset link is invalid, expired, or already used. Request a new one.', code: 'invalid_token' });
        }
        await db.updateUserPassword(record.userId, hashPassword(newPassword));
        await db.removeUserSessions(record.userId); // log out everywhere
        return sendJson(res, 200, { ok: true, message: 'Password reset. Log in with your new password.' });
      }

      // Owner-only password reset (no email service at $0): the founder
      // holds ADMIN_TOKEN in host env, so a forgotten password is not a
      // dead end. Resets the hash and invalidates all existing sessions.
      if (p === '/api/admin/reset-password' && req.method === 'POST') {
        if (!await requireAdmin()) return;
        const { email, newPassword } = await readBody(req);
        const cleanEmail = String(email || '').trim().toLowerCase();
        if (!newPassword || String(newPassword).length < 8) return sendJson(res, 400, { error: 'New password must be at least 8 characters.', code: 'password_too_short' });
        const user = await db.findUserByEmail(cleanEmail);
        if (!user) return sendJson(res, 404, { error: 'No account with this email. Create the account first.', code: 'no_account' });
        await db.updateUserPassword(user.id, hashPassword(String(newPassword)));
        await db.removeUserSessions(user.id);
        return sendJson(res, 200, { ok: true, message: `Password reset for ${cleanEmail}. Login with the new password.` });
      }
      if (p === '/api/auth/logout' && req.method === 'POST') {
        const match = (req.headers.cookie || '').match(/(?:^|;\s*)session=([^;]+)/);
        if (match) await db.removeSession(decodeURIComponent(match[1]));
        return sendJson(res, 200, { ok: true }, { 'set-cookie': `session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${env.NODE_ENV === 'production' ? '; Secure' : ''}` });
      }
      if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found' });

      // Public SEO/education + AdSense files (no signals/account data).
      const baseUrl = String(env.APP_BASE_URL || `https://${req.headers.host || 'localhost'}`).replace(/\/$/, '');
      if (p === '/ads.txt') {
        const txt = adsTxt(env);
        if (!txt) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); return res.end(txt);
      }
      const iconPngBuf = iconForRoute(p);
      if (iconPngBuf) { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' }); return res.end(iconPngBuf); }
      if (p === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); return res.end(robotsTxt(baseUrl)); }
      if (p === '/sitemap.xml') { res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8' }); return res.end(sitemapXml(baseUrl)); }
      if (p === '/reset-password') {
        const page = path.join(PUBLIC_DIR, 'reset.html');
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
        return res.end(fs.readFileSync(page));
      }
      const pub = publicPage(p);
      if (pub) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600' }); return res.end(pub); }

      // Static PWA
      const filePath = path.join(PUBLIC_DIR, p === '/' ? 'index.html' : p.replace(/^\//, ''));
      if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found');
      }
      res.writeHead(200, { 'content-type': MIME[path.extname(filePath)] || 'application/octet-stream', 'cache-control': p === '/sw.js' ? 'no-cache' : 'public, max-age=300' });
      return res.end(fs.readFileSync(filePath));
    } catch (e) {
      console.error(e);
      return sendJson(res, 500, { error: 'Server error. Check server logs.' });
    }
  });

  return {
    server, scan, monitorOnce, resolveActive, init, flushTelegramOutbox, maybeEnqueueTelegramDigest, notifyPush,
    store: db, instruments: registry, marketData: market, calendar: calendarProvider, backtestJobs,
  };
}

module.exports = { createApp, adminEmails, isAdminUser, statsFrom, symbolsFromEnv, displaySymbol, publicSignal, signalChangeHash };
