'use strict';
/**
 * Telegram delivery via the Bot API.
 * Token comes ONLY from env (TELEGRAM_BOT_TOKEN) — never in code, chat, or
 * GitHub. If env is not set the app still works and just logs that Telegram
 * is not configured.
 *
 * Message design: short friendly cards, HTML bold headings, emoji colour
 * coding (🟢 BUY / 🔴 SELL / ✅ TP / ❌ SL / ⏱ expired / 👀 watching),
 * prices rounded to the instrument's precision (crypto 2dp — never a raw
 * float tail), Kigali time, and no internal/technical fields (no env
 * names, no ISO timestamps, no phase jargon). Every message stays
 * with a concise professional risk disclosure.
 */
function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
const SEP = '━━━━━━━━━━━━━━━';
function decimalsFor(symbol) {
  const s = String(symbol || '').toUpperCase();
  if (/JPY/.test(s)) return 3;
  if (/USDT|BTC|ETH|SOL|XAU|GOLD/.test(s)) return 2;
  return 5; // forex majors
}
function fmt(n, symbol) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '-';
  const d = decimalsFor(symbol);
  return Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fmtR(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '-';
  const v = Number(n);
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}R`;
}
function fmtAdx(n) {
  return n === null || n === undefined || !Number.isFinite(Number(n)) ? null : Number(n).toFixed(1);
}
function kigaliTime(at) {
  const t = at instanceof Date ? at.getTime() : (typeof at === 'number' ? at : Date.parse(at));
  if (!Number.isFinite(t)) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Kigali', day: 'numeric', month: 'short',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(t));
  const get = type => (parts.find(p => p.type === type) || {}).value || '';
  return `${get('day')} ${get('month')}, ${get('hour')}:${get('minute')} CAT`;
}
function dirEmoji(direction) {
  return direction === 'BUY' ? '🟢' : direction === 'SELL' ? '🔴' : '⚪';
}
const BRAND_LINE = '📈 <b>ForexWise Signals</b>';
const PAPER_LINE = '📊 <b>Market analysis</b> · educational';
const RISK_LINE = '⚠️ Risk disclosure: Trading involves risk. Past performance does not guarantee';
const RISK_LINE2 = 'future results. Always manage your risk.';

function formatSignal(sig) {
  const sym = sig.symbol;
  const lines = [
    BRAND_LINE,
    `${dirEmoji(sig.direction)} <b>${esc(sym)} — ${esc(sig.direction)}</b>`,
    PAPER_LINE,
    SEP,
  ];
  if (sig.direction !== 'NO_TRADE') {
    lines.push(
      `🎯 Entry: <b>${fmt(sig.entry, sym)}</b>`,
      `✅ TP1: <b>${fmt(sig.takeProfit1, sym)}</b>`,
      `✅ TP2: <b>${fmt(sig.takeProfit2, sym)}</b>`,
      `🛑 Stop Loss: <b>${fmt(sig.stopLoss, sym)}</b>`,
      SEP,
    );
    if (sig.stopLossPips !== null && sig.stopLossPips !== undefined) {
      lines.push(`📏 SL distance: ${Number(sig.stopLossPips).toFixed(1)} pips`);
    } else if (sig.stopLossPct !== null && sig.stopLossPct !== undefined) {
      lines.push(`📏 SL distance: ${Number(sig.stopLossPct).toFixed(2)}%`);
    }
  }
  const conf = sig.score !== null && sig.score !== undefined
    ? `Confluence: ${Math.abs(sig.score)}/7 indicators · direction ${esc(sig.direction)}` : null;
  const adx = fmtAdx(sig.indicators && sig.indicators.adx);
  if (conf || adx) {
    lines.push(`📊 ${[conf, adx ? `ADX ${adx}` : null].filter(Boolean).join(' · ')}`);
    lines.push('<i>Indicator count, not a probability of winning.</i>');
  }
  const when = kigaliTime(sig.createdAt);
  if (when) lines.push(`🕐 ${when}`);
  lines.push(RISK_LINE, RISK_LINE2);
  return lines.join('\n');
}

function formatResolution(sig) {
  const sym = sig.symbol;
  const win = (sig.resultR || 0) > 0;
  const heading = sig.outcome === 'timeout' ? '⏱ EXPIRED'
    : win ? '✅ CLOSED IN PROFIT' : '❌ SL HIT — STOP LOSS HIT';
  const milestones = [sig.tp1HitAt ? 'TP1 done ✅' : null, sig.tp2HitAt ? 'TP2 done ✅' : null]
    .filter(Boolean).join(' · ');
  const lines = [
    BRAND_LINE,
    `${heading.split(' ')[0]} <b>${esc(sym)} ${esc(sig.direction)} — ${heading.slice(heading.indexOf(' ') + 1)}</b>`,
    PAPER_LINE,
    SEP,
    `🎯 Entry: <b>${fmt(sig.entry, sym)}</b>`,
    `🏁 Closed: <b>${fmt(sig.resolvedPrice, sym)}</b>`,
    `📈 Result: <b>${fmtR(sig.resultR)}</b>`,
  ];
  if (milestones) lines.push(milestones);
  const when = kigaliTime(sig.resolvedAt);
  if (when) lines.push(`🕐 ${when}`);
  lines.push('Recorded in app history — wins and losses.');
  return lines.join('\n');
}

/**
 * TP milestone update: TP1/TP2 are reference milestones, not exits — the
 * trailing stop still governs the close. Enqueued through the deduped
 * outbox (kind tp1/tp2, one per signal); the crypto-only allowlist
 * suppresses gold/majors exactly like signal/resolution kinds.
 */
function formatMilestone(sig, kind) {
  const sym = sig.symbol;
  const level = kind === 'tp2' ? sig.takeProfit2 : sig.takeProfit1;
  const label = kind === 'tp2' ? 'TP2' : 'TP1';
  const lines = [
    BRAND_LINE,
    `✅ <b>${esc(sym)} ${esc(sig.direction)} — ${label} DONE</b>`,
    PAPER_LINE,
    SEP,
    `🎯 Entry: <b>${fmt(sig.entry, sym)}</b>`,
    `✅ ${label}: <b>${fmt(level, sym)}</b> reached`,
    `🛑 Trailing stop: <b>${fmt(sig.trailingStop, sym)}</b>`,
    'Still active — milestone only, not an exit.',
  ];
  return lines.join('\n');
}

/**
 * Crypto market-status digest: a periodic, honest watchlist summary so
 * the channel is not silent between rare qualifying signals. Crypto only
 * — gold/forex rows are filtered by the caller AND here (assetClass
 * check). NO_TRADE rows carry bias/confluence/ADX only: no entry/TP/SL
 * is invented.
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
function confLabel(r) {
  if (r.confluence && r.confluence.label) {
    const m = String(r.confluence.label).match(/(\d+)\s*\/\s*7/);
    if (m) return `${m[1]}/7`;
  }
  if (typeof r.score === 'number') return `${Math.abs(r.score)}/7`;
  return null;
}
function formatMarketDigest(rows = [], { now = Date.now(), hours = 4 } = {}) {
  const crypto = (rows || []).filter(r => r && r.assetClass === 'crypto');
  const lines = [
    BRAND_LINE,
    '📊 <b>Crypto Market Status</b>',
    `🕐 ${kigaliTime(now)} · BTC / ETH / SOL`,
    '📊 <b>Market observation</b> — educational analysis, not a signal.',
    SEP,
  ];
  if (!crypto.length) {
    lines.push('No fresh crypto scan data yet — status unavailable, nothing invented.');
  }
  crypto.forEach((r, i) => {
    if (i > 0) lines.push('');
    const conf = confLabel(r);
    const adx = fmtAdx(r.indicators && r.indicators.adx);
    const stats = [conf ? `Confluence ${conf}` : null, adx ? `ADX ${adx}` : null]
      .filter(Boolean).join(' · ');
    if (r.activeSignal) {
      const a = r.activeSignal;
      lines.push(
        `${dirEmoji(a.direction)} <b>${esc(r.symbol)} — ACTIVE ${esc(a.direction)}</b>`,
        `🎯 Entry <b>${fmt(a.entry, r.symbol)}</b> · ✅ TP1 <b>${fmt(a.takeProfit1, r.symbol)}</b>`,
        `✅ TP2 <b>${fmt(a.takeProfit2, r.symbol)}</b> · 🛑 SL <b>${fmt(a.currentTrailingStop ?? a.trailingStop, r.symbol)}</b>`,
      );
      if (stats) lines.push(`📊 ${stats}`);
    } else {
      const watching = r.watchlistClassification === 'WATCHLIST_NEAR_SETUP';
      const state = watching ? '👀 WATCHING'
        : ['WAIT_FOR_NEWS', 'DATA_UNAVAILABLE', 'MARKET_CLOSED'].includes(r.scanStatus || r.status)
          ? `⏸ ${String(r.scanStatus || r.status).replace(/_/g, ' ')}`
          : '⚪ NO QUALIFYING SETUP';
      lines.push(`<b>${esc(r.symbol)} — ${state}</b>`);
      lines.push(`Bias ${esc(r.marketBias || 'neutral')}${stats ? ` · ${stats}` : ''}`);
      if (watching) lines.push('<i>Near setup, not a signal — needs 5/7 + ADX ≥ 30.</i>');
    }
  });
  lines.push(SEP, RISK_LINE, RISK_LINE2);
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
