'use strict';
/**
 * Admin broadcast push: owner announcements to opted-in devices.
 * Broadcasts are announcements, never trading signals: wording that
 * looks like a signal (BUY/SELL + pair/levels, TP/SL prices, profit
 * promises) is flagged so the owner must explicitly acknowledge it,
 * and the payload is always labelled as an announcement.
 */
const TITLE_MAX = 80;
const MESSAGE_MAX = 240;
const LINK_MAX = 200;

const SIGNAL_PATTERNS = [
  /\b(buy|sell)\b[^.]{0,40}\b(eur|gbp|usd|jpy|chf|cad|aud|nzd|xau|gold|btc|eth|sol)\b/i,
  /\b(eur|gbp|usd|jpy|chf|cad|aud|nzd|xau|gold|btc|eth|sol)\b[^.]{0,40}\b(buy|sell)\b/i,
  /\b(tp1|tp2|take\s*profit|stop\s*loss|entry)\b\s*[:@]?\s*[\d]/i,
  /\b(guaranteed|sure)\s+(profit|win|money)\b/i,
  /\b\d{2,3}\s*%\s*(win|profit|accuracy)/i,
];

function looksLikeSignal(title, message) {
  const text = `${title || ''} ${message || ''}`;
  return SIGNAL_PATTERNS.some(re => re.test(text));
}

function validateBroadcast(input = {}) {
  const title = String(input.title || '').trim().replace(/\s+/g, ' ');
  const message = String(input.message || '').trim().replace(/\s+/g, ' ');
  const link = String(input.link || '').trim();
  const errors = [];
  if (!title) errors.push('Title is required.');
  if (title.length > TITLE_MAX) errors.push(`Title must be ${TITLE_MAX} characters or less.`);
  if (!message) errors.push('Message is required.');
  if (message.length > MESSAGE_MAX) errors.push(`Message must be ${MESSAGE_MAX} characters or less.`);
  if (link) {
    if (link.length > LINK_MAX) errors.push(`Link must be ${LINK_MAX} characters or less.`);
    // In-app paths only: no external URLs, no protocol-relative, no
    // backslash tricks. Tapping opens this app, never a third party.
    if (!/^\/(?!\/)[A-Za-z0-9\-._~!$&'()*+,;=:@%/?#]*$/.test(link) || link.includes('\\')) {
      errors.push('Link must be an in-app path starting with / (for example /learn). External URLs are not allowed.');
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    title, message, link: link || '/',
    signalLike: looksLikeSignal(title, message),
  };
}

function broadcastPayload({ title, message, link }, id) {
  // Unique tag per broadcast: reusing one tag replaces the previous
  // notification silently on Android (no alert, looks like nothing
  // arrived). The id also lets the sender's phone show an admin copy
  // with the same tag, so the real push dedupes against it.
  const broadcastId = id || require('crypto').randomUUID();
  return {
    kind: 'broadcast',
    id: broadcastId,
    title: `ForexWise Signals — ${title}`,
    body: message,
    url: link || '/',
    tag: `forexwise-announcement-${broadcastId}`,
  };
}

function escapeHtml(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function formatTelegramAnnouncement({title,message}){
  return ['📈 <b>ForexWise Signals</b>','━━━━━━━━━━━━━━',`📣 <b>${escapeHtml(title)}</b>`,'',escapeHtml(message),'','📊 Market analysis · educational','⚠️ Risk disclosure: Trading involves risk. Past performance does not guarantee future results. Always manage your risk.'].join('\n');
}
module.exports = { validateBroadcast, looksLikeSignal, broadcastPayload, formatTelegramAnnouncement, escapeHtml, TITLE_MAX, MESSAGE_MAX, LINK_MAX };
