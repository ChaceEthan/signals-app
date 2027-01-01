# ForexWise Signals 📈

Algorithm trading signals with **real TP/SL, a public win/loss history, and
Telegram delivery** — built to be honest with users, not to promise profit.

> ⚠️ **Trading ifite risk. Nta nyungu yizewe (no guaranteed profit).**
> No algorithm knows the future. Confluence is an indicator count
> (**x/7 indicators**), not a probability of winning; when conditions are
> not strong enough it says **NO TRADE**. Past/backtest results
> do not guarantee future results. This is an educational tool, not
> financial advice.

## Uko ikora (how it works) — engine v2

Every scan fetches real candles per instrument: crypto (`BTCUSDT, ETHUSDT,
SOLUSDT`) from the **Binance public API (no key, free)**, forex majors +
gold from **Twelve Data** (free key, see Phase 2a below). Signals come from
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

## Phase 2a — multi-asset infrastructure (forex/metals are PAPER / UNVALIDATED)

> 🧪 **Forex and metals signals are paper/unvalidated.** The v2 parameters
> were backtested on crypto only. Per-instrument forex/metals backtests are
> Phase 4 and have **not** been done, so every forex/metals result carries
> `validated: false` and a "PAPER / UNVALIDATED" label in the API, Telegram,
> and the app. Do not trade real money on them. Crypto behaviour and the
> backtest below are unchanged.

**Instrument registry** — `backend/config/instruments.json`, no code change to
enable/disable/add instruments (env overrides: `INSTRUMENTS_ENABLED`,
`INSTRUMENTS_DISABLED`, `INSTRUMENTS_JSON`, `INSTRUMENTS_CONFIG`; legacy
`SYMBOLS` still restricts crypto). 25 instruments defined, each with
provider symbol mappings (Binance/Twelve Data), pip size, tick size,
contract size, precision, trading hours, typical spread/cost assumptions,
asset class, sessions, and an enabled flag:

| Group | Instruments | Enabled |
|---|---|---|
| Forex majors | EUR/USD GBP/USD USD/JPY USD/CHF USD/CAD AUD/USD NZD/USD | ✅ wave 1 |
| Gold | XAU/USD | ✅ wave 1 |
| Crypto | BTC/USD ETH/USD SOL/USD (Binance BTCUSDT…) | ✅ |
| Forex crosses | EUR/GBP EUR/JPY GBP/JPY EUR/AUD GBP/AUD AUD/JPY EUR/CHF GBP/CHF CAD/JPY AUD/NZD NZD/JPY GBP/CAD EUR/CAD | ⏳ defined, disabled until the Twelve Data key test + Phase 4 |
| Silver | XAG/USD | ⏳ defined, disabled (free-tier coverage unverified) |

Pip convention: JPY pairs 1 pip = 0.01, other forex 0.0001, **XAU/USD
1 pip = 0.10 USD** (some brokers quote 0.01 — ours is documented in the
registry), XAG/USD 0.01 USD, crypto has no pip (distances in %). SL/TP
distances are reported in pips (forex/metals) and % (crypto, also shown for
forex), with an estimated round-trip cost from the registry cost model
(assumed spread + slippage; Twelve Data's free tier has no bid/ask, so
there is no live spread yet — the estimate is labelled as an assumption
and since Phase 2b it is deducted from live `resultR` when a signal closes).

**Market data layer** — provider-independent normalized UTC candles,
completed candles only, validation/dedupe, stale detection (old candles
while the market is open → NO_TRADE, never a signal), fetch timeouts, and
per-instrument failure isolation (one instrument failing never aborts the
scan; failures are reported as NO_TRADE with the reason). Binance adapter
keeps its native 1h+4h fetches (backtest compatibility). Twelve Data
adapter fetches **H1 only and derives H4 locally** by resampling into
UTC-aligned 4h buckets (complete buckets only). Forex/metals fetches are
skipped on the weekend (market approximated as Sun 22:00 → Fri 22:00 UTC;
the real boundary is 17:00 New York time and shifts 1h with US daylight
saving — the approximation fails closed). **Without `TWELVEDATA_API_KEY`,
forex/metals are disabled with a clear status (`/api/status`,
`/api/instruments`) and crypto still works.**

**$0 request-budget math** (Twelve Data Basic free tier: 800 credits/day,
8/minute, 1 credit per request regardless of bars):

- Wave 1 (7 majors + XAU = 8 instruments), hourly, market hours only:
  8 × 24 = **192 requests/day** ✅
- All 22 forex/metals instruments enabled: 22 × 24 = **528/day** ✅
  (fetching H4 separately would double this to 1,056/day ❌ — hence local
  H4 derivation)
- A same-UTC-hour candle cache means the 15-minute scan interval does
  **not** multiply requests: completed 1h candles only change hourly.
- Guardrails in code: daily budget cap (default **700/day**, headroom
  under 800), per-minute pacing (default 8/min, so a 22-instrument scan
  staggers over ~3 minutes), 429 cooldown/backoff, weekend skip. The
  budget counter is in-memory and resets on restart (Render free sleeps);
  persisting it is still deferred (not in Phase 2b scope).

**Licensing (important):** the Twelve Data free tier is for **Isaac's own
paper trading / track-record building only** — it does not license showing
derived signals to other users or selling them. Before any public/paid
distribution, a paid display licence is required (Twelve Data Venture
from **$149/mo**; get written confirmation that Telegram-delivered signals
are covered before paying). The $29/mo "Grow" tier buys rate limits, not
distribution rights.

**What is NOT validated / not done in Phase 2a:** forex/metals strategy
parameters (Phase 4 backtests), live spread/bid-ask, economic calendar /
news protection (Phase 3), sessions as a decision gate (session windows
are in the registry, not yet a filter), and XAG/USD free-tier coverage.
Postgres persistence + audit ledger landed in Phase 2b (below).


## Phase 2b — Postgres persistence + immutable audit ledger

Storage has two modes behind one interface (`src/store.js`):

| Mode | When | Behaviour |
|---|---|---|
| **Postgres** | `DATABASE_URL` set in host env | Users, hashed sessions, signals, audit events, scan runs and the Telegram outbox survive redeploys. Idempotent migration (`src/schema.js`) runs at startup. |
| **JSON file** | `DATABASE_URL` not set | Local dev / $0 testing only. **Ephemeral on Render free** (lost on redeploy) — a warning is logged and shown in `/api/health` + `/api/status` (`storage.mode: "json"`). |

**Why `pg` is an optional dependency:** zero-dependency local runs were a
feature. `pg` is listed under `optionalDependencies` and dynamically
imported only when `DATABASE_URL` is set, so `npm test` / local JSON mode
need nothing installed. Plain `npm install` (Render build) installs it.
If `DATABASE_URL` is set but `pg` is missing or the DB is unreachable,
startup **fails closed** with a clear error — it never silently falls back
to ephemeral JSON in production, because that would silently lose the
audit record. `DATABASE_URL` lives **only in Render env** (from your free
Supabase project) — never in chat, never in GitHub, never shown in API
output. Supabase free tier is $0 (500 MB database; project pauses after
~1 week of inactivity and can be resumed — check current limits in the
Supabase dashboard).

**Schema** (all `CREATE TABLE IF NOT EXISTS`, safe every startup):
`users`, `sessions` (**hashed** token only — a DB leak leaks no usable
sessions; legacy plaintext JSON sessions are hashed on load), `signals`
(immutable creation record: instrument, direction, entry/SL/TP/trailing
params, score/reasons, `validated` flag, source candle time, cost
assumptions; a DB trigger rejects updates to creation columns, only
cached lifecycle fields may change), `signal_events` (**append-only**
audit ledger — DB triggers reject UPDATE/DELETE; every lifecycle change
is an event with timestamp, price, price source and fill assumption),
`scan_runs` (every scan decision incl. NO_TRADE, blocked and provider
errors, with provider status), `telegram_outbox` (pending/sent/failed,
attempts, unique dedupe key, retry with backoff — messages are no longer
fire-and-forget), `instrument_overrides` (enabled-flag overrides read at
startup), `latest_results`.

**Conservative resolution** (`src/resolution.js`, fixes the Phase 1 audit
finding that sampled-price resolution overstated `resultR`): active
signals resolve from **completed candle high/low**, not just sampled
price. Gap-through-stop exits at the candle **open** (worse than the
stop); a candle touching both TP and stop is assumed **stop first** (TP
not credited); the recorded round-trip cost assumption is **deducted**
from `resultR` (net, with `grossResultR`/`costR` kept for audit); signals
are **not created** from a stale entry candle
(`SIGNAL_MAX_ENTRY_AGE_MINUTES`, default 90); contradictory BUY+SELL on
one instrument can never both be active (new opposite signal is blocked
and logged as an event on the existing signal). Crypto ticker price is
only a supplement between candle closes, exiting at the worse of
stop vs sampled price. Public audit endpoints: `GET /api/history/:id/events`,
`GET /api/scan-runs`.

**Small audit fixes included:** in-memory auth rate limiting
(`AUTH_RATE_LIMIT_MAX`, default 20 attempts/IP/15 min; resets on restart),
stale v1 (15m) frontend copy replaced with the real v2 description,
corrupt JSON store now fails closed instead of silently resetting empty.

**Honest limits of Phase 2b:** no live Postgres was available during
development — the Postgres path is unit-tested with a fake client
(migration SQL, parameterized writes, transactions) and must be verified
once against a real Supabase project before relying on it. The in-memory
read cache assumes a single app instance. Forex/metals remain
**paper/unvalidated** (Phase 4 backtests + Phase 6 paper trading still
pending), and the Twelve Data free-tier licensing note above still
applies: own paper trading only, no redistribution/selling of signals
until a paid display licence is in place. Deferred: persisting the
Twelve Data request-budget counter, admin UI for instrument overrides
(table + startup read exist; no endpoint yet), email verification/reset.

## Backtest — real numbers (crypto), tuning vs out-of-sample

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
| Twelve Data Basic (forex/gold H1) | $0 (800 req/day free tier; own paper trading only — see licensing above) |
| Supabase Postgres (free tier) | $0 (500 MB DB; pauses after ~1 week inactive, resumable — verify current limits) |
| Paid data licence for public/paid signals | $0 now; ~$149/mo (Venture) required before selling/redistributing |
| Google Play | Not needed — this is a PWA (installable from the browser) |

## Run locally

```bash
cd backend
npm test          # no dependencies needed for tests/JSON mode (Node >= 18)
npm install       # installs optional pg driver, needed only with DATABASE_URL
npm start         # http://localhost:3000
npm run backtest  # 3-year tuning vs out-of-sample report (network, ~1 min)
TWELVEDATA_API_KEY=<env only> npm run backtest:phase4 -- --years=3  # Phase 4 forex/metals, writes docs/BACKTEST_PHASE4.md
```

## Phase 4 backtest — run it in the app (admin)

The full forex/metals backtest runs **on the server**, where
`TWELVEDATA_API_KEY` already lives in Render env. The key never leaves
Render — not in chat, not in GitHub, not in your browser.

**Exact steps for Isaac (after this PR is merged and Render redeploys):**

1. Open the app: https://signals-app-ww2o.onrender.com (wait ~50s if the
   free instance was asleep).
2. Scroll to the bottom: **🔐 Admin — Phase 4 backtest**.
3. Type the **ADMIN_TOKEN you invented** (the same value you put in Render
   env — type it only into this box, never send it in chat).
4. Leave **3 years** + **All 8 instruments** selected (or pick one
   instrument, e.g. **XAU/USD only**, to finish a missing piece for
   ~5 credits), tap **Run Phase 4 backtest**.
5. **Keep the page open** and watch progress: phase, detail (fetch page,
   simulating bar, grid config), heartbeat age, credits used. Expected:
   ~40 Twelve Data credits for all 8 (~5 each), and on Render free the
   simulation + grid can take much longer than the fetching — the
   heartbeat/detail line is how you tell slow from stuck. If you refresh,
   re-enter the token and tap **Load latest job** to get the partials
   back. Tapping Run while a job is already running shows that job
   instead of starting a second one.
6. When it completes, the full report (per-instrument train/validation/
   test, verdicts, markdown) appears under the button. Screenshot it or
   copy it back to Muse for the enable/disable decision.

How it behaves honestly:

- One job at a time (second tap = 409 + the running job is shown).
  Every progress step heartbeats (fetch page, simulating bar, grid
  config) and logs a `[backtest]` line — if the heartbeat goes stale
  (>3 min) the app says so; check **Render dashboard → signals-app →
  Logs** for the last `[backtest]` line. A per-instrument fetch that
  stalls >4 minutes is recorded FETCH FAILED and the job continues.
  Partial results are saved to
  Postgres after **each** instrument, so a spin-down loses nothing
  finished; a job interrupted by a restart is marked `interrupted`,
  never silently completed. Polling from the open page keeps Render free
  awake.
- Fetching shares the **same daily budget** as live scanning (700/day cap,
  8/minute pacing, extra backtest pacing ~6/minute). It refuses to start
  if estimated credits + a 150-credit reserve for live scanning do not fit
  in today's remaining budget — the refusal is recorded on the job.
- Without `DATABASE_URL` the job/report live in ephemeral JSON and are
  lost on redeploy (the API says so in `storageWarning`).

API equivalent (token placeholder only — never commit a real one):

```bash
curl -X POST https://signals-app-ww2o.onrender.com/api/admin/backtest-phase4 \
  -H 'content-type: application/json' -H 'x-admin-token: <YOUR_ADMIN_TOKEN>' \
  -d '{"years":3}'
# -> 202 {job:{id,...}}  then poll:
curl https://signals-app-ww2o.onrender.com/api/admin/backtest-phase4/<JOB_ID> \
  -H 'x-admin-token: <YOUR_ADMIN_TOKEN>'
```

Optional body: `{"years":1-5, "instruments":["EUR/USD","XAU/USD"],
"includeGrid":true}` (instruments limited to wave-1 forex/metals).
Optional env: `BACKTEST_BUDGET_RESERVE` (default 150),
`BACKTEST_PACE_MS` (default 10000).

## Phase 4b variants — run it in the app (admin)

Phase 4 found no demonstrated forex edge for live v2 (majors all negative
on the untouched test period; gold ≈breakeven). Phase 4b tests **8
pre-registered variants** (baseline control + H4/D1, ADX≥40, score≥6,
London+NY sessions, wider SL/trail, mean-reversion majors, gold-session)
with selection on train+validation only and a promotion gate defined
before running. Full methodology: `docs/BACKTEST_PHASE4B.md`. **Live
signal config is not changed by a Phase 4b run.**

**Exact steps for Isaac (after merge + Render redeploy):** same Admin card
as Phase 4 → enter your `ADMIN_TOKEN` (only in that box) → leave 3 years +
All 8 instruments → tap **Run / Resume Phase 4b** → keep the page open and
watch variant progress/heartbeat; partial variant results appear in the
table as each finishes (refresh-safe via **Load latest job**) → screenshot
or copy the finished report back for the promote/reject decision.

History is cached in Postgres (`candle_cache`) after the first fetch:
first run ≈40 credits, repeat runs within
`BACKTEST_CACHE_MAX_AGE_DAYS` (default 7) ≈0 credits. API equivalent:
`POST /api/admin/backtest-phase4b` with `x-admin-token` header, body
`{"years":3}` (optional `instruments`, `variants:["V1-h4-d1"]` single
variant, `"forceRefresh":true` bypasses the cache), then
poll `GET /api/admin/backtest-phase4b/<JOB_ID>`. **Result (2026-12-28):
all 7 variants were REJECTED by the promotion gate** (V1 H4/D1 test
+0.001R breakeven; V7 gold-session train+validation +0.517R but test
-0.008R; the rest negative). No variant was promoted; live config is
unchanged and the same test period must not be re-tuned against.

## Paper-trading focus: crypto to Telegram (gold + majors app-only)

Isaac's decision after Phase 4/4b and the Phase 5A licensing audit:
**Paper trading focus: Crypto signals to Telegram. Gold + forex majors:
app-only research/paper (data licensing + no proven edge), not sent to
Telegram.** Gold/majors data comes from Twelve Data's free tier, which
does not license redistribution to a public channel.

- Telegram allowlist `TELEGRAM_INSTRUMENTS` defaults to
  `BTCUSDT,ETHUSDT,SOLUSDT` (`BTC/USD`-style aliases accepted).
  Only allowlisted signal/resolution messages are sent, always
  labelled PAPER / UNVALIDATED. **Licensing warning:** overriding
  this in Render env to add `XAU/USD` or forex majors sends Twelve
  Data free-tier-derived signals to Telegram, which the free tier
  does not license — only do so with a data licence that explicitly
  permits redistribution.
- Gold + majors still scan and are recorded in the app/history as
  app-only research/paper (honest forward record, losses included),
  but their Telegram messages are suppressed and recorded in the
  outbox with status `suppressed`, reason `telegram_allowlist` —
  never silently dropped. Existing active gold/majors signals stay
  in history and resolve honestly in-app.
- Paper-trading clock: `PAPER_TRADING_START_DATE` (default 2026-12-28);
  `/api/status` + `/api/stats` + the app show days elapsed, the 60-90 day
  review window, crypto resolved count, and stats split
  crypto-telegram / gold-app / majors-research. Review after 60-90 days
  AND a meaningful resolved sample. No selling signals before forward
  evidence + data licence + legal review.

**Test Telegram:** in the same Admin card, tap **Test Telegram** to send
one clearly-labelled test message (`SYSTEM TEST — NOT A TRADING SIGNAL.`)
to `TELEGRAM_CHAT_ID` through
the outbox — verifying bot token, channel admin rights, and env without
waiting for a real signal. Admin-token protected, max 1 per 5 minutes;
the result (sent, or Telegram's error description) is recorded in the
outbox and shown under the button.

**Signal diagnostics (PR-A):** every scan_run now stores structured
rejection reason codes (`rejection_codes`, `first_rejection_code`,
`diagnostics` JSON — additive Postgres columns, legacy rows never
back-filled): `MARKET_CLOSED`, `NEWS_BLACKOUT`, `MISSING_CANDLES`,
`STALE_DATA`, `CONFLUENCE_TOO_WEAK`, `ADX_TOO_LOW`, `HTF_TREND_CONFLICT`,
`ACTIVE_SIGNAL_EXISTS`, `RISK_LIMIT_EXCEEDED` (cooldown/ATR risk throttle),
`RESEARCH_ONLY`, `LICENSE_RESTRICTED`, `TELEGRAM_DELIVERY_FAILED`.
First code = earliest gate in pipeline order. Scheduler heartbeats
(started/completed/failed) are recorded per scan so Render-free sleep
gaps are measurable. Admin card → **Load diagnostics** shows the
24h/7d/30d funnel per instrument + Telegram health. Frozen V2 thresholds
(score ≥5/7, ADX ≥30) and crypto-only Telegram are unchanged.

**Presentation honesty (PR-B, stacked on PR-A):** market bias is labelled
separately from approved signals ("Market observation — not an approved
signal" vs "Approved experimental paper signal"). NO_TRADE / blocked /
data-unavailable cards show **Reference Price** with no entry/TP/SL fields.
Confluence is shown as **x/7 indicators + direction** everywhere (app +
Telegram); the old confidence percentage is removed. Win rate shows
**N/A (0 resolved)** with sample size instead of 0%. Distinct statuses in
API + UI: `APPROVED_EXPERIMENTAL_SIGNAL`, `NO_TRADE`, `WAIT_FOR_NEWS`,
`DATA_UNAVAILABLE`, `MARKET_CLOSED`.


## Environment variables (checklist)

Set these in **Render → your service → Environment**. See `backend/.env.example`.
**Real tokens live ONLY in Render env — never in chat, never in GitHub.**

| Name | Value |
|---|---|
| `SYMBOLS` | `BTCUSDT,ETHUSDT,SOLUSDT` (typed; legacy crypto restriction) |
| `TWELVEDATA_API_KEY` | from your free Twelve Data account (copied, **only in Render env, never in chat/GitHub**; without it forex/metals stay disabled) |
| `INSTRUMENTS_ENABLED` / `INSTRUMENTS_DISABLED` | optional, e.g. `EUR/USD,XAU/USD,BTC/USD` (typed) |
| `TWELVEDATA_DAILY_BUDGET` / `TWELVEDATA_PER_MINUTE` | optional guardrails, defaults `700` / `8` (typed) |
| `SCAN_INTERVAL_MINUTES` | `15` (typed; `0` = scheduler off; entry generation only on a new completed 1h candle — repeated scans of the same candle are blocked as `duplicate_candle`) |
| `MONITOR_INTERVAL_MINUTES` | `5` default when unset (typed; `0` = monitor off; 5-minute server monitor — freshness/active/news/Telegram outbox, crypto 5m resolution checks, forex/gold not 5m-polled for Twelve Data quota; only runs while the process is awake, Render free sleep pauses it — see `docs/MONITORING.md`) |
| `SIGNAL_COOLDOWN_HOURS` | `4` (typed) |
| `ADMIN_TOKEN` | invent a long random value (typed by you, only in Render) |
| `TELEGRAM_BOT_TOKEN` | from @BotFather (copied, only in Render) |
| `TELEGRAM_CHAT_ID` | your channel/group id (copied, only in Render) |
| `DATABASE_URL` | Supabase Postgres connection string (copied, **only in Render env, never in chat/GitHub**; without it storage is ephemeral JSON) |
| `SIGNAL_MAX_ENTRY_AGE_MINUTES` / `AUTH_RATE_LIMIT_MAX` | optional guardrails, defaults `90` / `20` (typed) |

`PORT` and `NODE_ENV=production` are handled by Render/`render.yaml`.

## Deploy on Render (free)

1. Render → **New → Blueprint** → connect `ChaceEthan/signals-app` (it reads `render.yaml`: one Free web service, **Root Directory `backend`**, and the backend also serves the `frontend/` PWA — no second service). Or create it by hand: **New → Web Service**, Root Directory `backend`.
2. Runtime **Node**, Build command `npm install` (installs the optional `pg` driver — do not use `--omit=optional`), Start command `npm start`, plan **Free**.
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

## Phase 3 — economic calendar, news protection, sessions

- **Calendar provider abstraction** (`src/calendar.js`): normalized events
  behind a provider interface. Default `OfficialScheduleProvider` reads
  `config/calendar.json` — 11 series / 102 events seeded **only from official
  publisher schedules** (Fed FOMC, BLS NFP/CPI/PPI, ECB, BoE, BoJ, RBA, BoC,
  SNB, RBNZ; Dec 2026–Dec 2027), each series with its source URL and
  `lastVerified` date. The Oct 26–27 2027 FOMC strategy meeting has no rate
  decision and is deliberately excluded. BoJ publishes no fixed statement
  time, so its window is a wide ±5h on decision day (flagged approximate).
- **No Forex Factory / Investing.com data** (no official API; terms bar app
  redistribution) and **no forecast/actual values** — consensus forecasts are
  a licensed product, so they are `null` and shown as "—", never invented.
  Impact ratings are our own judgement (PPI = medium, display-only by default).
- **News protection:** default **30 min before / 30 min after** high-impact
  events (FOMC/ECB +90 min for press conferences), configurable via
  `NEWS_WINDOW_BEFORE_MINUTES` / `NEWS_WINDOW_AFTER_MINUTES`,
  `NEWS_BLOCK_MEDIUM`, `NEWS_CRYPTO_EXEMPT` (crypto exempt by default),
  `NEWS_PROTECTION_ENABLED`. An instrument is blocked by either currency
  (EUR/USD by EUR *or* USD news; XAU/USD by USD). The decision is
  **WAIT_FOR_NEWS**, distinct from NO_TRADE, recorded in `scan_runs` with the
  events and active sessions; checked before fetching (saves Twelve Data
  budget); **no Telegram message** for WAIT (no spam). Active signals inside
  a window are flagged `newsRisk` in the API/app and **not auto-closed** —
  the pause stops new signals, it does not protect open positions.
  Unscheduled news: manual kill switch `NEWS_KILL_SWITCH_UNTIL=<ISO time>`.
- **Sessions** (`src/sessions.js`): Sydney/Tokyo/London/New York defined in
  local centre time, converted with `Intl` timeZone rules (DST-correct, no
  hardcoded UTC offsets), overlaps reported. Recorded on every scan run and
  shown in the app. **Record + display only — no session gate yet**: gating
  without Phase 4 out-of-sample evidence would invent an edge.
- **Staleness guard:** if the calendar's newest `lastVerified` is >35 days
  old, `/api/status` + `/api/calendar` + the app warn it may be outdated
  instead of silently claiming protection.
- **Monthly refresh procedure:** open each series' `source` URL in
  `config/calendar.json`, compare dates/times, add the next year's dates when
  published, update `lastVerified`, run `npm test` in `backend/`, commit via
  PR. Schedules can change (shutdowns, revisions) — that is why this exists.


## API

| Endpoint | Auth | What |
|---|---|---|
| `GET /api/health`, `GET /api/status` | public | liveness, providers configured or not, budget usage (no secrets) |
| `GET /api/instruments` | public | registry: pip/tick/contract/hours/sessions, enabled + validated flags, market open now |
| `GET /api/calendar?days=14` | public | official-schedule events + protection windows, calendar staleness warning (forecast/actual null at $0) |
| `GET /api/sessions` | public | Sydney/Tokyo/London/New York now, DST-correct, overlaps |
| `GET /api/history`, `GET /api/stats` | public | all signals incl. losses, win rate, total R (net of cost assumption) |
| `GET /api/history/:id/events`, `GET /api/scan-runs` | public | append-only audit ledger per signal; every scan decision incl. NO_TRADE |
| `GET /api/signals` | login | latest scan per symbol + active signals |
| `POST /api/auth/signup` / `login` / `logout`, `GET /api/me` | — | scrypt-hashed passwords, httpOnly session cookie |
| `POST /api/scan` | `x-admin-token` header | run a scan now (scheduler does this automatically) |
| `GET /api/admin/diagnostics?window=24h\|7d\|30d` | `x-admin-token` header | rejection-code funnel per instrument (first gate + all codes) + Telegram health + scheduler heartbeat |
| `GET /api/admin/telegram-health` | `x-admin-token` header | last sent/failed/published, pending, recent errors, heartbeat (no token/chat id shown) |
| `GET /api/admin/monitoring?window=24h\|7d\|30d` | `x-admin-token` header | scheduler/monitor status, heartbeat gaps, frequency diagnostics (expected/completed/missed windows, rejection rates, approved, Telegram deliveries), Twelve Data budget + cache stats, stale instruments |
| `POST /api/admin/monitor` | `x-admin-token` header | run one monitor window now (idempotent per 5-minute window unless `{"force":true}`) |

## Honest limits / not done yet

- **Storage depends on `DATABASE_URL`.** With it set (Supabase Postgres,
  Render env only) users/signals/audit ledger persist across redeploys.
  Without it, storage is a JSON file and on Render free the disk is
  **ephemeral**: everything is lost on redeploy/restart, and `/api/health`
  says so. The Postgres path still needs its first verification against a
  real Supabase project (unit-tested with a fake client only).
- **Forex/metals are paper/unvalidated** (Phase 2a infrastructure only;
  Phase 4 backtests pending) and need `TWELVEDATA_API_KEY` in Render env.
  Free-tier data licences own paper trading only — no redistribution or
  selling signals until a paid display licence is in place.
- Live resolution uses completed 1h candle ranges (conservative gap/
  ambiguity rules, cost deducted); crypto also samples the ticker between
  candle closes. Still not tick-by-tick: intra-candle order is assumed
  conservatively, and fills are modelled, not executed.
- **No payments yet** (Mobile Money / Pro plan is a later phase), and the
  backtest does not justify charging yet (see conclusion above).
- Scans run at the configured interval (default every 15 min) and Render
  free sleeps when idle, so resolution can lag; when it runs it replays
  every completed candle since the last check, so breaches are not missed,
  only reported late. Estimated round-trip costs are deducted from live
  `resultR` using the recorded assumption (spread/slippage estimate, no
  live bid/ask on free tiers).
- The old Flutter placeholder moved to `mobile-flutter/lib/main.dart`
  (kept, untouched); the product is the `frontend/` PWA. A Play Store app can come later when revenue exists.

## Project layout

```
backend/             Node API + algorithm + Telegram (Render rootDir)
  server.js          entry + scheduler
  package.json       npm test / npm start / npm run backtest (run inside backend/)
  .env.example       env checklist (real values only in Render env)
  config/instruments.json  instrument registry (25 instruments, wave-1 enabled)
  config/calendar.json     official-schedule calendar seed (11 series, source + lastVerified each)
  src/engine.js      v2 confluence + ADX gate, TP/SL/trailing stop (pure, tested)
  src/indicators.js  EMA, Wilder RSI/ATR/ADX, MACD, swing levels
  src/instruments.js registry loading/env overrides, pip math, hours/sessions, cost model
  src/marketdata.js  normalized candles, validation/stale/H4 derivation, budget+cache, provider layer
  src/twelvedata.js  Twelve Data adapter (key from env only, never logged)
  src/binance.js     public market data, paginated history (no key)
  src/app.js         HTTP API, auth gate, scan/trailing-stop lifecycle, serves ../frontend
  src/store.js       storage abstraction: JSON fallback + shared audit core
  src/postgres-store.js Postgres backend (optional pg driver, fail-closed)
  src/schema.js      idempotent Postgres migration + append-only triggers
  src/resolution.js  conservative candle-based resolution + cost deduction
  src/auth.js        scrypt passwords, sessions, admin token compare
  src/telegram.js    message formatting + Bot API send
  src/calendar.js    calendar provider, news protection (WAIT_FOR_NEWS), staleness guard
  src/sessions.js    DST-correct session engine (Intl timeZone, record+display)
  src/tools.js       Phase 6 pure tools: journal math/CSV, calculator, portfolio risk, scanner, research lab
  src/diagnostics.js rejection reason codes, funnel aggregation, Telegram health (observes frozen V2, never changes it)
  src/presentation.js honest public view: statuses, Reference Price, confluence x/7, N/A win rate
  scripts/backtest.js 3-year tuning vs out-of-sample backtest of the same engine
  test/              node --test suite
frontend/            PWA (landing, login, signals, public history) — served by backend
mobile-flutter/      old Flutter placeholder (kept, not the product)
render.yaml          Render Blueprint (one service, rootDir: backend)
README.md / LICENSE
```

### Phase 4b checkpoint/resume (Render free survival)

Two Phase 4b runs were interrupted mid-variant on Render free (512MB):
the old runner held all 8 instruments' candles plus a per-bar signal
cache for every variant in RAM. Now instruments are processed one at a
time (candles + signal cache released between instruments, heap shown in
progress), and **each variant+instrument pair is checkpointed to
Postgres** (`backtest_checkpoints`, summaries + compact trade rows) the
moment it finishes. Tapping **Run / Resume Phase 4b** again skips
checkpointed pairs and reports the resumed count (~0 credits while the
candle cache is fresh). A single variant can be selected in the Admin
card. On startup an interrupted Phase 4b job auto-resumes at most 3
times (recorded in `params.autoResumeCount`, disable with
`BACKTEST_AUTO_RESUME=0`), then waits for a manual Run — an OOM loop can
never crash-loop the live scanner.

## Phase 6 — commercial trading tools (not signal selling)

The product is tools + honest research, not unproven signals. Frozen v2
paper strategy, crypto-only Telegram, and gold/majors app-only are unchanged.

- **Trading journal** (logged-in, user-scoped): manual trades CRUD
  (`/api/journal`), entry/exit/stop/size/costs/dates/notes/screenshot
  **link** (no upload storage yet), realized P&L + R (R is null without a
  stop — never guessed), win rate / expectancy / total R / profit factor /
  max drawdown in R / trades-per-week / avg hold / self-tagged plan
  adherence, CSV export (`/api/journal/export.csv`) + import with row
  errors (`POST /api/journal/import`). Postgres `journal_trades` +
  JSON fallback; every query filters by user.
- **Position size calculator** (`POST /api/tools/position-size`): balance,
  risk %, SL distance in pips/price/percent, pip value + contract size from
  the instrument registry (JPY/gold/crypto handled), user-entered conversion
  rate (no live FX feed at $0 — required when quote ≠ account currency).
- **Portfolio risk dashboard** (`GET /api/tools/portfolio-risk?riskPct=1`):
  open journal trades + active app paper signals, currency-exposure
  decomposition, correlated grouping (USD majors, crypto), aggregate open
  risk %, concentration warnings. Structural correlation only — measured
  rolling correlation is missing (needs price history per position).
- **Economic intelligence**: existing official-schedule calendar with
  currency filter, per-event explanations, forecast/actual honestly null,
  in-app notification preference stored per user (`/api/tools/preferences`).
  No Telegram/email/push notifications are sent.
- **Market scanner** (`GET /api/tools/scanner`, logged-in): condition /
  trend / volatility / session / data age from the **last scheduled scan
  only** — zero extra provider budget, labelled observation, not a
  recommendation. No scan yet = "unavailable", never invented.
- **Research laboratory** (`GET /api/tools/research`): strategy versions,
  Phase 4/4b rejected results, hypotheses H01–H05 from
  `docs/HYPOTHESIS_REGISTRY.json`, promotion gate, methodology, limitations.
- **Admin publishing controls**: `GET /api/admin/publishing` displays the
  Telegram allowlist + per-asset modes. Changing publishing stays
  env-only (`TELEGRAM_INSTRUMENTS`) on purpose — a UI toggle must never be
  able to start redistributing licensed Twelve Data signals.

### Phase 6 missing / not built yet

Screenshot upload storage (link only), real notifications
(Telegram/email/push), live FX conversion rates, measured rolling
correlations, money-weighted exposure, broker CSV formats (MT4/MT5
auto-import), multi-currency P&L conversion in journal totals, admin UI
toggles for publishing/research-only (display only), payments/subscription
(Phase 7 validation first: 20 user interviews before charging anything).


## Admin privacy

Set `ADMIN_EMAILS` in Render to the owner account email (comma-separated for more than one). Normal users never see Admin/Research UI. Admin APIs require both an admin-email session and the admin token. If `ADMIN_EMAILS` is unset, admin access fails closed for everyone. Secret values stay in Render only.
