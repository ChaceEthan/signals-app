'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { analyze } = require('./engine');
const { loadInstruments, findInstrument, publicInstrument, providerFor } = require('./instruments');
const { createMarketData } = require('./marketdata');
const { createStore } = require('./store');
const { hashPassword, verifyPassword, newSessionToken, safeEqual } = require('./auth');
const { formatSignal, formatResolution, sendTelegram } = require('./telegram');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.json': 'application/json' };

// Legacy helper (pre-Phase-2a): crypto pairs from SYMBOLS env. The registry
// in config/instruments.json is now the source of truth for what scans.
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
  // can be positive or negative). Legacy tp/sl statuses still count.
  const resolved = signals.filter(s => ['closed', 'tp1_hit', 'tp2_hit', 'sl_hit'].includes(s.status));
  const wins = resolved.filter(s => (s.resultR || 0) > 0).length;
  const losses = resolved.length - wins;
  const totalR = resolved.reduce((sum, s) => sum + (s.resultR || 0), 0);
  return {
    totalSignals: signals.length,
    active: signals.filter(s => s.status === 'active').length,
    resolved: resolved.length, wins, losses,
    winRate: resolved.length ? Math.round(wins / resolved.length * 1000) / 10 : null,
    totalR: Math.round(totalR * 100) / 100,
    avgR: resolved.length ? Math.round(totalR / resolved.length * 1000) / 1000 : null,
    note: 'Losses are included. Past results do not guarantee future results.',
  };
}

function createApp({
  store = createStore(),
  fetchCandlesImpl = null, fetchPriceImpl = null, // legacy test injection
  sendTelegramImpl = sendTelegram,
  instruments = null, marketData = null, env = process.env, nowFn = Date.now,
} = {}) {
  const registry = instruments || loadInstruments(env);
  const market = marketData || createMarketData({
    env, nowFn,
    legacyFetchCandles: fetchCandlesImpl, legacyFetchPrice: fetchPriceImpl,
  });
  const enabledInstruments = () => registry.filter(i => i.enabled);
  async function resolveActive() {
    const updates = [];
    for (const sig of store.data.signals.filter(s => s.status === 'active')) {
      let price;
      const instrument = findInstrument(registry, sig.instrument || sig.symbol);
      try {
        if (!instrument) throw new Error(`unknown instrument ${sig.symbol}`);
        price = await market.getPrice(instrument, { now: nowFn() });
      } catch (e) { console.error('resolve price failed', sig.symbol, e.message); continue; }
      const buy = sig.direction === 'BUY';
      const dir = buy ? 1 : -1;
      const risk = Math.abs(sig.entry - sig.stopLoss);
      const patch = {};
      // Track best price and ratchet the trailing stop (never loosens).
      const best = buy ? Math.max(sig.bestPrice ?? sig.entry, price) : Math.min(sig.bestPrice ?? sig.entry, price);
      patch.bestPrice = best;
      if (sig.trailDistance) {
        const trailed = best - dir * sig.trailDistance;
        patch.trailingStop = buy
          ? Math.max(sig.trailingStop ?? sig.stopLoss, trailed)
          : Math.min(sig.trailingStop ?? sig.stopLoss, trailed);
      }
      // TP1/TP2 are milestones, not exits (v2 lets trends run to the trail).
      if (!sig.tp1HitAt && (buy ? price >= sig.takeProfit1 : price <= sig.takeProfit1)) patch.tp1HitAt = new Date().toISOString();
      if (!sig.tp2HitAt && (buy ? price >= sig.takeProfit2 : price <= sig.takeProfit2)) patch.tp2HitAt = new Date().toISOString();

      const stop = patch.trailingStop ?? sig.stopLoss;
      const ageHours = (Date.now() - new Date(sig.createdAt).getTime()) / 3600000;
      let outcome = null, exitPrice = null;
      if (buy ? price <= stop : price >= stop) { outcome = 'trailing_stop'; exitPrice = stop; }
      else if (sig.maxHoldHours && ageHours >= sig.maxHoldHours) { outcome = 'timeout'; exitPrice = price; }

      if (outcome) {
        const resultR = risk > 0 ? Math.round(dir * (exitPrice - sig.entry) / risk * 100) / 100 : 0;
        const updated = store.updateSignal(sig.id, {
          ...patch, status: 'closed', outcome, resultR,
          resolvedPrice: exitPrice, resolvedAt: new Date().toISOString(),
        });
        updates.push(updated);
        try { await sendTelegramImpl(formatResolution(updated)); } catch (e) { console.error('telegram resolution failed:', e.message); }
      } else if (Object.keys(patch).length) {
        store.updateSignal(sig.id, patch);
      }
    }
    return updates;
  }

  async function scan() {
    const now = nowFn();
    const results = [];
    const skipped = []; // disabled-by-configuration, not a market call
    const cooldownMs = Number(env.SIGNAL_COOLDOWN_HOURS || 4) * 3600 * 1000;
    // Phase 1: fetch per enabled instrument. One instrument failing
    // (provider error, budget, stale data) must not abort the whole scan.
    const fetched = [];
    for (const instrument of enabledInstruments()) {
      const symbol = displaySymbol(instrument);
      let data;
      try {
        data = await market.getCandles(instrument, { now });
      } catch (e) {
        if (e.code === 'provider_not_configured' || e.code === 'market_closed') {
          skipped.push({ symbol, instrument: instrument.symbol, assetClass: instrument.assetClass, status: e.code, reason: e.message });
        } else {
          console.error('scan fetch failed', symbol, e.message);
          const failed = {
            symbol, instrument: instrument.symbol, assetClass: instrument.assetClass,
            direction: 'NO_TRADE', score: 0, confidence: 0,
            reasons: [`Market data unavailable (${e.code || 'error'}): ${e.message} — NO TRADE.`],
            entry: null, stopLoss: null, takeProfit1: null, takeProfit2: null,
            validated: instrument.validated,
            validationLabel: instrument.validated ? null : 'paper/unvalidated — Phase 4 backtest not done yet',
            error: e.code || 'provider_error', signalCreated: false,
            createdAt: new Date(now).toISOString(), indicators: {},
          };
          store.setLatest(symbol, failed);
          results.push(failed);
        }
        continue;
      }
      fetched.push({ instrument, symbol, data });
    }
    // Phase 2: resolve previously-active signals. Fetching first means
    // forex/metals resolution reuses the cached candles (no extra provider
    // requests); crypto still uses the live ticker. Signals created by
    // this scan are not resolved until a later scan, as before Phase 2a.
    const resolved = await resolveActive();
    // Phase 3: analyse + create.
    for (const { instrument, symbol, data } of fetched) {
      let result;
      if (data.freshness.stale) {
        result = {
          ...analyze({ symbol, instrument, candles: [], higherCandles: [], now }),
          reasons: [`Stale market data: ${data.freshness.reason} — NO TRADE until fresh completed candles arrive.`],
          stale: true,
        };
      } else {
        result = analyze({ symbol, instrument, candles: data.candles, higherCandles: data.higherCandles, now });
      }
      result = { ...result, provider: data.provider, stale: Boolean(data.freshness.stale) };
      store.setLatest(symbol, result);
      let created = null;
      if (result.direction !== 'NO_TRADE') {
        const recent = store.data.signals.find(s => s.symbol === symbol && s.direction === result.direction &&
          (s.status === 'active' || now - new Date(s.createdAt).getTime() < cooldownMs));
        if (!recent) {
          created = store.addSignal({ id: crypto.randomUUID(), ...result, status: 'active', bestPrice: result.entry });
          try { await sendTelegramImpl(formatSignal(created)); } catch (e) { console.error('telegram signal failed:', e.message); }
        }
      }
      results.push({ ...result, signalCreated: Boolean(created) });
    }
    return { scannedAt: new Date(now).toISOString(), results, skipped, resolved };
  }

  function sendJson(res, code, obj, extraHeaders = {}) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders });
    res.end(JSON.stringify(obj));
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', chunk => { body += chunk; if (body.length > 100_000) req.destroy(new Error('body too large')); });
      req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('invalid JSON')); } });
      req.on('error', reject);
    });
  }
  function sessionUser(req) {
    const cookie = req.headers.cookie || '';
    const match = cookie.match(/(?:^|;\s*)session=([^;]+)/);
    if (!match) return null;
    const session = store.findSession(decodeURIComponent(match[1]));
    if (!session) return null;
    return store.data.users.find(u => u.id === session.userId) || null;
  }
  function startSession(res, user) {
    const token = newSessionToken();
    store.addSession({ token, userId: user.id, expiresAt: Date.now() + 30 * 24 * 3600 * 1000 });
    return { 'set-cookie': `session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${30 * 24 * 3600}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}` };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname;
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('referrer-policy', 'no-referrer');

      if (p === '/api/health') return sendJson(res, 200, {
        ok: true, service: 'signals-app', time: new Date().toISOString(),
        providers: {
          binance: { configured: true },
          twelvedata: { configured: market.providerStatus().twelvedata.configured },
        },
      });
      if (p === '/api/status') {
        const providers = market.providerStatus();
        const enabled = enabledInstruments();
        return sendJson(res, 200, {
          ok: true,
          symbols: enabled.map(displaySymbol),
          instruments: enabled.map(i => i.symbol),
          instrumentsDefined: registry.length,
          instrumentsEnabled: enabled.length,
          engine: 'v2: 1h confluence >=5/7 + ADX>=30 + 4h trend, trailing stop 4xATR (per instrument; forex/metals paper/unvalidated)',
          providers,
          twelvedataConfigured: providers.twelvedata.configured,
          forexMetals: providers.twelvedata.configured
            ? 'enabled via Twelve Data (paper/unvalidated until Phase 4 backtests)'
            : 'disabled: TWELVEDATA_API_KEY not set in host env — crypto still works',
          telegramConfigured: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
          schedulerMinutes: Number(env.SCAN_INTERVAL_MINUTES || 0),
          storage: 'json-file (ephemeral on Render free — move to Supabase/Postgres before charging users)',
          licensing: 'Twelve Data free tier is for own paper trading only — no redistribution/selling of signals until a paid display licence (Venture $149/mo) is in place.',
          disclaimer: 'Algorithm estimates probability from indicators. It cannot know the future. No guaranteed profit.',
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
        return sendJson(res, 200, { signals: [...store.data.signals].reverse().slice(0, 200) });
      }
      if (p === '/api/stats' && req.method === 'GET') return sendJson(res, 200, statsFrom(store.data.signals));
      if (p === '/api/me' && req.method === 'GET') {
        const user = sessionUser(req);
        return sendJson(res, 200, { user: user ? { id: user.id, email: user.email } : null });
      }
      if (p === '/api/signals' && req.method === 'GET') {
        const user = sessionUser(req);
        if (!user) return sendJson(res, 401, { error: 'Login required to see live signals. History and stats are public.' });
        return sendJson(res, 200, { latest: Object.values(store.data.latest), active: store.data.signals.filter(s => s.status === 'active') });
      }
      if (p === '/api/scan' && req.method === 'POST') {
        if (!process.env.ADMIN_TOKEN) return sendJson(res, 503, { error: 'ADMIN_TOKEN is not set on the server. Set it in host env (never in chat/GitHub).' });
        const provided = req.headers['x-admin-token'] || '';
        if (!safeEqual(provided, process.env.ADMIN_TOKEN)) return sendJson(res, 401, { error: 'Invalid admin token.' });
        return sendJson(res, 200, await scan());
      }
      if ((p === '/api/auth/signup' || p === '/api/auth/login') && req.method === 'POST') {
        const { email, password } = await readBody(req);
        const cleanEmail = String(email || '').trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) return sendJson(res, 400, { error: 'Enter a valid email.' });
        if (!password || String(password).length < 8) return sendJson(res, 400, { error: 'Password must be at least 8 characters.' });
        if (p.endsWith('signup')) {
          if (store.findUserByEmail(cleanEmail)) return sendJson(res, 409, { error: 'Account already exists. Login instead.' });
          const user = store.addUser({ id: crypto.randomUUID(), email: cleanEmail, passwordHash: hashPassword(String(password)), createdAt: new Date().toISOString() });
          return sendJson(res, 201, { user: { id: user.id, email: user.email } }, startSession(res, user));
        }
        const user = store.findUserByEmail(cleanEmail);
        if (!user || !verifyPassword(String(password), user.passwordHash)) return sendJson(res, 401, { error: 'Wrong email or password.' });
        return sendJson(res, 200, { user: { id: user.id, email: user.email } }, startSession(res, user));
      }
      if (p === '/api/auth/logout' && req.method === 'POST') {
        const match = (req.headers.cookie || '').match(/(?:^|;\s*)session=([^;]+)/);
        if (match) store.removeSession(decodeURIComponent(match[1]));
        return sendJson(res, 200, { ok: true }, { 'set-cookie': 'session=; HttpOnly; Path=/; Max-Age=0' });
      }
      if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found' });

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

  return { server, scan, resolveActive, store, instruments: registry, marketData: market };
}

module.exports = { createApp, statsFrom, symbolsFromEnv, displaySymbol };
