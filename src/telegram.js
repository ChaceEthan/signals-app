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
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 });
}

function formatSignal(sig) {
  const arrow = sig.direction === 'BUY' ? '🟢 BUY' : sig.direction === 'SELL' ? '🔴 SELL' : '⚪ NO TRADE';
  const lines = [
    `<b>${esc(sig.symbol)} — ${arrow}</b>`,
    `Confluence score: ${esc(sig.score)}/7 (${esc(sig.confidence)}%) — estimate, not a guarantee`,
  ];
  if (sig.direction !== 'NO_TRADE') {
    lines.push(
      `Entry: <b>${fmt(sig.entry)}</b>`,
      `TP1: ${fmt(sig.takeProfit1)} (${esc(sig.riskReward1)}R)`,
      `TP2: ${fmt(sig.takeProfit2)} (${esc(sig.riskReward2)}R)`,
      `Stop Loss: ${fmt(sig.stopLoss)}`,
    );
  }
  for (const r of (sig.reasons || []).slice(0, 5)) lines.push(`• ${esc(r)}`);
  lines.push('⚠️ Trading ifite risk. Nta nyungu yizewe. Risk only what you can afford to lose.');
  return lines.join('\n');
}

function formatResolution(sig) {
  const label = sig.status === 'tp1_hit' ? '✅ TP1 HIT' : sig.status === 'tp2_hit' ? '✅ TP2 HIT' : sig.status === 'sl_hit' ? '❌ STOP LOSS HIT' : esc(sig.status);
  return `<b>${esc(sig.symbol)} ${esc(sig.direction)} — ${label}</b>\nEntry ${fmt(sig.entry)} → closed ${fmt(sig.resolvedPrice)}\nResult recorded in public history (wins and losses).`;
}

async function sendTelegram(text, { token = process.env.TELEGRAM_BOT_TOKEN, chatId = process.env.TELEGRAM_CHAT_ID, fetchImpl = fetch } = {}) {
  if (!token || !chatId) {
    console.log('telegram not configured (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in host env) — skipping send');
    return { sent: false, reason: 'not_configured' };
  }
  const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
  });
  if (!res.ok) throw new Error(`Telegram sendMessage -> HTTP ${res.status}`);
  return { sent: true };
}

module.exports = { formatSignal, formatResolution, sendTelegram };
