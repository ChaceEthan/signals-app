'use strict';
/**
 * Telegram delivery via the Bot API.
 * Token comes ONLY from env (TELEGRAM_BOT_TOKEN) — never in code, chat, or
 * GitHub. If env is not set the app still works and just logs that Telegram
 * is not configured.
 */
function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function fmt(n) {
  if (n === null || n === undefined) return '-';
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: 5 });
}

function formatSignal(sig) {
  const arrow = sig.direction === 'BUY' ? '🟢 BUY' : sig.direction === 'SELL' ? '🔴 SELL' : '⚪ NO TRADE';
  const lines = [
    `<b>${esc(sig.symbol)} — ${arrow}</b> (1h, ADX ${esc(sig.indicators?.adx ?? '-')})`,
    `Confluence: ${esc(Math.abs(sig.score ?? 0))}/7 indicators · direction ${esc(sig.direction)} — indicator count, not a probability of winning`,
  ];
  // Every Telegram message is paper trading until forward evidence +
  // licensing exist — label always, even for crypto (small-sample edge).
  lines.push('🧪 <b>PAPER / UNVALIDATED</b> — crypto-only paper trading (Phase 4/4b: no proven edge; gold+majors app-only). Do not trade real money on this.');
  if (sig.direction !== 'NO_TRADE') {
    lines.push(
      `Entry: <b>${fmt(sig.entry)}</b>`,
      `TP1: ${fmt(sig.takeProfit1)} (${esc(sig.riskReward1)}R) · TP2: ${fmt(sig.takeProfit2)} (${esc(sig.riskReward2)}R) — milestones`,
      `Initial Stop Loss: ${fmt(sig.stopLoss)} (then trails behind best price)`,
    );
    if (sig.stopLossPips !== null && sig.stopLossPips !== undefined) {
      lines.push(`Distances: SL ${esc(sig.stopLossPips)} pips · TP1 ${esc(sig.takeProfit1Pips)} pips · TP2 ${esc(sig.takeProfit2Pips)} pips` +
        (sig.estimatedRoundTripCost ? ` · est. round-trip cost ${esc(sig.estimatedRoundTripCost.pips)} pips (${esc(sig.estimatedRoundTripCost.pct)}%)` : ''));
    } else if (sig.stopLossPct !== null && sig.stopLossPct !== undefined) {
      lines.push(`Stop distance: ${esc(sig.stopLossPct)}%` +
        (sig.estimatedRoundTripCost ? ` · est. round-trip cost ${esc(sig.estimatedRoundTripCost.pct)}%` : ''));
    }
  }
  for (const r of (sig.reasons || []).slice(0, 5)) lines.push(`• ${esc(r)}`);
  lines.push('⚠️ Trading ifite risk. Nta nyungu yizewe. Risk only what you can afford to lose.');
  return lines.join('\n');
}

function formatResolution(sig) {
  const win = (sig.resultR || 0) > 0;
  const label = sig.outcome === 'timeout' ? '⏱ TIME STOP / EXPIRED (closed at market)'
    : win ? '✅ TRAILING STOP — closed in profit' : '❌ SL hit — STOP LOSS HIT';
  const milestones = [sig.tp1HitAt ? 'TP1 done ✅' : null, sig.tp2HitAt ? 'TP2 done ✅' : null].filter(Boolean).join(', ');
  const cost = sig.costR !== null && sig.costR !== undefined
    ? `\nNet ${esc(sig.resultR)}R after estimated round-trip cost ${esc(sig.costR)}R (gross ${esc(sig.grossResultR)}R).`
    : '';
  return `🧪 <b>PAPER / UNVALIDATED</b>\n<b>${esc(sig.symbol)} ${esc(sig.direction)} — ${label}</b>\nEntry ${fmt(sig.entry)} → closed ${fmt(sig.resolvedPrice)} (${esc(sig.resultR)}R)${cost}${milestones ? `\n${milestones}.` : ''}\nResult recorded in public history (wins and losses).`;
}

/**
 * TP milestone update (Phase 5 PR B): TP1/TP2 are reference milestones,
 * not exits — the trailing stop still governs the close. Enqueued through
 * the same deduped outbox (kind tp1/tp2, one per signal); the crypto-only
 * allowlist suppresses gold/majors exactly like signal/resolution kinds.
 */
function formatMilestone(sig, kind) {
  const level = kind === 'tp2' ? sig.takeProfit2 : sig.takeProfit1;
  const label = kind === 'tp2' ? 'TP2' : 'TP1';
  return `🧪 <b>PAPER / UNVALIDATED</b>\n<b>${esc(sig.symbol)} ${esc(sig.direction)} — ${label} done ✅</b> (${fmt(level)})\nEntry ${fmt(sig.entry)} · trailing stop now ${fmt(sig.trailingStop)}. Milestone only, not an exit; the trailing stop governs the close. Result will be recorded in public history (wins and losses).`;
}


/**
 * Crypto market-status digest (Telegram lifecycle PR): a periodic,
 * honest watchlist summary so the channel is not silent between rare
 * qualifying signals. Crypto only — gold/forex latest rows are filtered
 * by the caller AND here (assetClass check) because Twelve Data free-tier
 * licensing + no proven forex edge keep them app-only. NO_TRADE rows
 * carry bias/confluence/ADX only: no entry/TP/SL is invented.
 */
function telegramDigestHours(env = process.env) {
  const raw = env.TELEGRAM_DIGEST_HOURS;
  if (raw === undefined || raw === null || raw === '') return 4;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 4;
  return Math.min(24, n); // 0 = off
}
function digestWindowStart(now, hours) {
  const ms = hours * 3600000;
  return Math.floor(now / ms) * ms;
}
function formatMarketDigest(rows = [], { now = Date.now(), hours = 4 } = {}) {
  const crypto = (rows || []).filter(r => r && r.assetClass === 'crypto');
  const lines = [
    '📊 <b>Crypto market status</b> (BTC/ETH/SOL watchlist)',
    '🧪 <b>PAPER / UNVALIDATED</b> — market observation, not a signal. No profit guarantee.',
  ];
  if (!crypto.length) {
    lines.push('No fresh crypto scan data yet — status unavailable, nothing invented.');
  }
  for (const r of crypto) {
    const bias = r.marketBias || 'neutral';
    const conf = r.confluence && r.confluence.label ? r.confluence.label : 'Confluence unavailable';
    const adx = r.indicators && r.indicators.adx !== null && r.indicators.adx !== undefined
      ? `ADX ${esc(r.indicators.adx)}` : 'ADX unavailable';
    if (r.activeSignal) {
      const a = r.activeSignal;
      lines.push(`• <b>${esc(r.symbol)}</b>: ACTIVE ${esc(a.direction)} paper signal · entry ${fmt(a.entry)} · TP1 ${fmt(a.takeProfit1)} · TP2 ${fmt(a.takeProfit2)} · SL/trailing ${fmt(a.currentTrailingStop ?? a.trailingStop)} · ${esc(conf)} · ${adx}`);
    } else {
      const state = r.watchlistClassification === 'WATCHLIST_NEAR_SETUP' ? 'WATCHING (near setup, not a signal)'
        : ['WAIT_FOR_NEWS', 'DATA_UNAVAILABLE', 'MARKET_CLOSED'].includes(r.scanStatus || r.status)
          ? String(r.scanStatus || r.status).replace(/_/g, ' ')
          : 'NO QUALIFYING SETUP';
      lines.push(`• <b>${esc(r.symbol)}</b>: bias ${esc(bias)} · ${esc(conf)} · ${adx} · ${state} (needs 5/7 + ADX ≥30)`);
    }
  }
  lines.push('Gold/forex stay app-only (data licensing + no proven edge). Signals are paper/unvalidated — do not trade real money on this.');
  lines.push(`Digest ${new Date(now).toISOString()} · next in ~${esc(hours)}h (TELEGRAM_DIGEST_HOURS).`);
  return lines.join('\n');
}

async function sendTelegram(text, { token = process.env.TELEGRAM_BOT_TOKEN, chatId = process.env.TELEGRAM_CHAT_ID, fetchImpl = fetch } = {}) {
  token = typeof token === 'string' ? token.trim() : token;
  chatId = typeof chatId === 'string' ? chatId.trim() : chatId;
  if (!token || !chatId) {
    console.log('telegram not configured (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in host env) — skipping send');
    return { sent: false, reason: 'not_configured' };
  }
  const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
  });
  if (!res.ok) {
    // Surface Telegram's own description (e.g. "chat not found", "bot is not
    // a member of the channel") so the outbox lastError is diagnosable.
    // The token is never included.
    let description = '';
    try {
      const body = typeof res.json === 'function' ? await res.json() : null;
      if (body && body.description) description = `: ${String(body.description).slice(0, 200)}`;
    } catch { /* non-JSON error body */ }
    throw new Error(`Telegram sendMessage -> HTTP ${res.status}${description}`);
  }
  return { sent: true };
}

module.exports = { formatSignal, formatResolution, formatMilestone, formatMarketDigest, telegramDigestHours, digestWindowStart, sendTelegram };
