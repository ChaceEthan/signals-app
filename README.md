# Signals App 📈

Algorithm trading signals with **real TP/SL, a public win/loss history, and
Telegram delivery** — built to be honest with users, not to promise profit.

> ⚠️ **Trading ifite risk. Nta nyungu yizewe (no guaranteed profit).**
> No algorithm knows the future. This app estimates *probability* from
> indicators; when they do not agree it says **NO TRADE**. Confidence is a
> confluence score, never a promise. Past/backtest results do not guarantee
> future results. This is an educational tool, not financial advice.

## Uko ikora (how it works)

Every scan (default every 15 minutes) fetches real candles from the **Binance
public API (no key, free)** for `BTCUSDT, ETHUSDT, SOLUSDT` (configurable) and
scores confluence out of 7:

| Check | Weight |
|---|---|
| 15m trend: EMA20 vs EMA50 | ±2 |
| Price above/below EMA20 | ±1 |
| MACD histogram momentum | ±1 |
| RSI zone (overbought/oversold = caution, not chasing) | ±1 |
| 1h trend filter: EMA20 vs EMA50 | ±2 |

- Score **≥ +4 → BUY**, **≤ −4 → SELL**, otherwise **NO_TRADE**.
- **Entry** = current price. **Stop Loss** = ATR volatility + swing
  support/resistance (where the idea is proven wrong).
- **TP1 ≈ 1.5R, TP2 ≈ 2.5R**, capped just before real support/resistance.
- Every signal carries plain-language **reasons**. New signals and TP/SL hits
  are sent to Telegram (if configured) and shown in the app to logged-in
  users. **History and stats are public** — wins *and* losses, always.
- Cooldown/dedupe: the same symbol+direction cannot spam (default 4h, and
  never while a signal is still active).

## Backtest — real numbers, even though they are not good yet

Walk-forward, no lookahead, same engine as live; TP1 vs SL on later candles;
if both are inside one candle it counts as a **loss**. 1,000 × 15m candles
per symbol, 2026-12-18 → 2026-12-28, run 2026-12-28. Fees/slippage NOT
included, so real trading would be worse.

| Symbol | Trades | Win rate | Total R | Avg R | Max drawdown |
|---|---|---|---|---|---|
| BTCUSDT | 55 | 43.6% | **+0.24R** | 0.00R | 7.57R |
| ETHUSDT | 56 | 39.3% | **−6.30R** | −0.11R | 13.21R |
| SOLUSDT | 50 | 34.0% | **−9.48R** | −0.19R | 14.32R |

**Honest conclusion:** in this 10-day window the algorithm is roughly
break-even on BTC and losing on ETH/SOL. Do **not** sell it as profitable yet.
Run it free/public first (paper trading), collect a longer track record, tune
with more data (longer backtests, other timeframes/pairs, trend-strength
filters), and only charge when the public history earns trust. A live scan on
2026-12-28 correctly returned NO_TRADE for all three pairs (scores −1, −2, −1)
because the 1h trend disagreed with short-term momentum.

Run it yourself: `npm run backtest -- BTCUSDT 1000`

## Cost — $0 to start

| Item | Cost |
|---|---|
| Binance public market data | $0 (no key) |
| Hosting: Render free web service | $0 (sleeps when idle; first request wakes it) |
| Telegram Bot API | $0 |
| Domain | $0 now (use the Render URL); optional later ~$10–15/year |
| Paid hosting / data (forex, gold) | $0 now; optional later when revenue exists |
| Google Play | Not needed — this is a PWA (installable from the browser) |

## Run locally

```bash
npm test          # 15 tests, no dependencies to install (Node >= 18 built-ins only)
npm start         # http://localhost:3000
npm run backtest -- ETHUSDT 1000
```

## Environment variables (checklist)

Set these in **Render → your service → Environment**. See `.env.example`.
**Real tokens live ONLY in Render env — never in chat, never in GitHub.**

| Name | Value |
|---|---|
| `SYMBOLS` | `BTCUSDT,ETHUSDT,SOLUSDT` (typed) |
| `SCAN_INTERVAL_MINUTES` | `15` (typed; `0` = scheduler off) |
| `SIGNAL_COOLDOWN_HOURS` | `4` (typed) |
| `ADMIN_TOKEN` | invent a long random value (typed by you, only in Render) |
| `TELEGRAM_BOT_TOKEN` | from @BotFather (copied, only in Render) |
| `TELEGRAM_CHAT_ID` | your channel/group id (copied, only in Render) |

`PORT` and `NODE_ENV=production` are handled by Render/`render.yaml`.

## Deploy on Render (free)

1. Render → **New → Web Service** → connect `ChaceEthan/signals-app`.
2. Runtime **Node**, Build command `npm install`, Start command `npm start`, plan **Free**.
3. Add the env vars above (one at a time; tokens only there).
4. Deploy, open the URL, check `/api/health` and `/api/status`
   (`telegramConfigured: true` once both Telegram vars are set).

## Connect your Telegram bot

1. In Telegram, open **@BotFather** → `/mybots` → your bot → **API Token**.
   Copy it **straight into Render env** as `TELEGRAM_BOT_TOKEN`. Do not paste
   it in chat or GitHub — if it ever leaks, revoke it in BotFather (`/revoke`).
2. Add the bot as **admin** of your channel/group (it needs permission to post).
3. Get the chat id: post a message in the channel, then open
   `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates` in your browser
   (token in the URL only on your own device) and read `chat.id`
   (channels look like `-100...`). Put it in Render env as `TELEGRAM_CHAT_ID`.
4. Redeploy/restart on Render. The next BUY/SELL signal (and its TP/SL result)
   will post automatically. NO_TRADE scans are not posted, to avoid spam.

## API

| Endpoint | Auth | What |
|---|---|---|
| `GET /api/health`, `GET /api/status` | public | liveness, config summary (no secrets) |
| `GET /api/history`, `GET /api/stats` | public | all signals incl. losses, win rate, total R |
| `GET /api/signals` | login | latest scan per symbol + active signals |
| `POST /api/auth/signup` / `login` / `logout`, `GET /api/me` | — | scrypt-hashed passwords, httpOnly session cookie |
| `POST /api/scan` | `x-admin-token` header | run a scan now (scheduler does this automatically) |

## Honest limits / not done yet

- **Storage is a JSON file.** On Render free the disk is **ephemeral**: users
  and signal history are lost on redeploy/restart. Fine for $0 testing; before
  charging users, move the store module to **Supabase Postgres** (free tier).
  Persistence is not faked.
- **Crypto only for now.** Forex/gold (XAUUSD etc.) needs a data source such
  as a Twelve Data free API key — a later step, key only in Render env.
- **No payments yet** (Mobile Money / Pro plan is a later phase).
- Signal resolution checks the current price at scan time; it is not
  tick-by-tick, and fees/slippage are not modelled.
- The old Flutter placeholder (`frontend/lib/main.dart`) is kept untouched;
  the product is this PWA. A Play Store app can come later when revenue exists.

## Project layout

```
server.js            entry + scheduler
src/engine.js        confluence scoring, TP/SL (pure, tested)
src/indicators.js    EMA, RSI, MACD, ATR, swing levels
src/binance.js       public market data (no key)
src/app.js           HTTP API, auth gate, scan/resolve lifecycle
src/store.js         JSON store (swap for Postgres later)
src/auth.js          scrypt passwords, sessions, admin token compare
src/telegram.js      message formatting + Bot API send
scripts/backtest.js  walk-forward backtest of the same engine
public/              PWA (landing, login, signals, public history)
test/                node --test suite
```
