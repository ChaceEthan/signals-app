# Signals App 📈

Algorithm trading signals with **real TP/SL, a public win/loss history, and
Telegram delivery** — built to be honest with users, not to promise profit.

> ⚠️ **Trading ifite risk. Nta nyungu yizewe (no guaranteed profit).**
> No algorithm knows the future. This app estimates *probability* from
> indicators; when conditions are not strong enough it says **NO TRADE**.
> Confidence is a confluence score, never a promise. Past/backtest results
> do not guarantee future results. This is an educational tool, not
> financial advice.

## Uko ikora (how it works) — engine v2

Every scan fetches real candles from the **Binance public API (no key,
free)** for `BTCUSDT, ETHUSDT, SOLUSDT` (configurable). Signals come from
**completed 1h candles** (a still-forming candle is ignored), confirmed by
the **4h trend**, and only when trend strength passes the regime filter:

| Check | Weight |
|---|---|
| 1h trend: EMA20 vs EMA50 | ±2 |
| Price above/below EMA20 | ±1 |
| MACD histogram momentum | ±1 |
| RSI zone, Wilder (overbought/oversold = caution, not chasing) | ±1 |
| 4h trend filter: EMA20 vs EMA50 | ±2 |
| **ADX (Wilder) ≥ 30** | gate — below it, NO TRADE (chop) |

- Score **≥ +5 → BUY**, **≤ −5 → SELL**, otherwise **NO_TRADE**.
- **Entry** = last completed 1h close. **Initial Stop Loss** = 2×ATR.
- **Exit = trailing stop** 4×ATR behind the best price, so a winning trend
  can run; **TP1 = 1.5R / TP2 = 2.5R are reference milestones**, recorded
  when reached, not hard exits. **Time stop** closes at market after 144h.
- Every signal carries plain-language **reasons**. New signals and closes
  are sent to Telegram (if configured) and shown in the app to logged-in
  users. **History and stats are public** — wins *and* losses, always.
- One active signal per symbol+direction; cooldown after a signal
  (default 4h) prevents spam.

### Why v2 changed (v1 diagnosis)

v1 (15m, threshold 4, fixed TP1 exit) was backtested on 190 days and lost
heavily after realistic costs. Diagnosis: on 15m the stop distance was
usually under 0.5% of price, so a realistic 0.15% round-trip cost
(fees+slippage) ate ~0.4R per trade; it traded sideways chop (ADX<20 was
its worst bucket, −0.60R/trade); score 7 was *worse* than score 4
(chasing exhaustion); and it could use a still-forming higher-timeframe
candle. v2 fixes each of those: 1h signals, threshold 5, ADX≥30 gate,
trailing-stop exits, Wilder indicators, completed candles only.

## Backtest — real numbers, tuning vs out-of-sample

Method: 3 years of Binance candles (2023-12-29 → 2026-12-28), time-ordered
split — **first 60% tuning** (config chosen here only), **last 40%
out-of-sample** (untouched until the config was frozen). No lookahead;
entry at signal candle close; exits on later candles; one trade per
symbol; **0.15% round-trip cost subtracted from every trade**. R = initial
risk (entry to initial stop). Reproduce with `npm run backtest`
(fetches the same 3 years; small differences possible as new candles arrive
and the split moves).

**v2 (1h, ADX≥30, trailing stop):**

| Period | Symbol | Trades | Win rate | Total R | Avg R/trade | Max drawdown |
|---|---|---|---|---|---|---|
| Tuning (to 2025-10-16) | BTCUSDT | 178 | 32.6% | +19.40R | +0.109R | 15.29R |
| | ETHUSDT | 164 | 36.6% | +63.20R | +0.385R | 9.61R |
| | SOLUSDT | 170 | 40.0% | +22.22R | +0.131R | 15.20R |
| | **All** | **512** | **36.3%** | **+104.82R** | **+0.205R** | **24.68R** |
| Out-of-sample | BTCUSDT | 126 | 32.5% | +3.67R | +0.029R | 16.48R |
| | ETHUSDT | 131 | 29.8% | −8.02R | −0.061R | 25.18R |
| | SOLUSDT | 120 | 39.2% | +16.50R | +0.137R | 11.07R |
| | **All** | **377** | **33.7%** | **+12.14R** | **+0.032R** | **47.88R** |

**v1 (15m) on the last 190 days, same cost model, for comparison:**

| Period | Trades | Win rate | Total R | Avg R/trade | Max drawdown |
|---|---|---|---|---|---|
| Tuning 60% | 1,610 | 40.6% | −692.33R | −0.430R | 702.14R |
| Out-of-sample 40% | 1,157 | 42.9% | −296.17R | −0.256R | 296.17R |

**Honest conclusion:** v2 is materially better than v1 and was positive
out-of-sample overall (+0.032R/trade after costs), but that edge is thin,
ETH lost out-of-sample, the most recent 190 days were slightly negative
(−1.70R over 162 trades), and the 47.88R max drawdown (summed across three
symbols trading concurrently) is large. This is credible for **free public
paper trading** to build a live track record. It is **not** a basis to
charge users yet: charge only after months of live, public, forward
results — not a backtest — show the edge survives real execution.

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
npm test          # no dependencies to install (Node >= 18 built-ins only)
npm start         # http://localhost:3000
npm run backtest  # 3-year tuning vs out-of-sample report (network, ~1 min)
```

## Environment variables (checklist)

Set these in **Render → your service → Environment**. See `.env.example`.
**Real tokens live ONLY in Render env — never in chat, never in GitHub.**

| Name | Value |
|---|---|
| `SYMBOLS` | `BTCUSDT,ETHUSDT,SOLUSDT` (typed) |
| `SCAN_INTERVAL_MINUTES` | `15` (typed; `0` = scheduler off; signals only change on completed 1h candles, scans also update trailing stops) |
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
4. Redeploy/restart on Render. The next BUY/SELL signal (and its close)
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
- **No payments yet** (Mobile Money / Pro plan is a later phase), and the
  backtest does not justify charging yet (see conclusion above).
- Live resolution checks the current price at scan time (default every
  15 min), not tick-by-tick, so live fills will differ somewhat from the
  candle-based backtest. Fees/slippage are modelled in the backtest, not
  deducted in live stats.
- The old Flutter placeholder (`frontend/lib/main.dart`) is kept untouched;
  the product is this PWA. A Play Store app can come later when revenue exists.

## Project layout

```
server.js            entry + scheduler
src/engine.js        v2 confluence + ADX gate, TP/SL/trailing stop (pure, tested)
src/indicators.js    EMA, Wilder RSI/ATR/ADX, MACD, swing levels
src/binance.js       public market data, paginated history (no key)
src/app.js           HTTP API, auth gate, scan/trailing-stop lifecycle
src/store.js         JSON store (swap for Postgres later)
src/auth.js          scrypt passwords, sessions, admin token compare
src/telegram.js      message formatting + Bot API send
scripts/backtest.js  3-year tuning vs out-of-sample backtest of the same engine
public/              PWA (landing, login, signals, public history)
test/                node --test suite
```
