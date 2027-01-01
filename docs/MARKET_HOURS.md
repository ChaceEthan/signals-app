# Market hours

Forex/gold trade 24/5 (Sun 22:00 UTC → Fri 22:00 UTC, approximation of
17:00 New York). Crypto (BTC/ETH/SOL) trades 24/7.

Major holidays close forex/gold even on a weekday (`backend/src/market-hours.js`):
New Year's Day (Jan 1), Good Friday, Christmas Day (Dec 25), Boxing Day
(Dec 26), with observed shifts when they fall on a weekend. Thin-but-open
days (Jul 4, Thanksgiving, Dec 24/31) are not closed by the calendar;
the stale-data guard (`DATA_STALE`, last completed H1 candle > 2h old
while open) blocks new signals if the feed stops printing.

When forex/gold is closed:
- scans record `MARKET_CLOSED`, no fetch, no new forex/gold signal;
- crypto still scans and charts live;
- charts show "Market closed — <reason>", the last completed candle
  date and the next open time;
- Home shows a market-hours banner;
- active forex/gold signals are **paused** (no live R, monitor does not
  resolve or expire them on a stale quote) and resume at the next open.

Frozen Strategy V2 thresholds are unchanged; this only stops the app
treating a dead market as live (caught Fri 2027-01-01, New Year's Day).
