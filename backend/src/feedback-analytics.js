'use strict';
const crypto = require('crypto');
// Self-hosted, privacy-safe feedback + analytics + client errors.
// Analytics stores ONLY aggregate-ready rows: a daily-rotating hash of
// the user id (never the id, email, IP or any fingerprint), the day
// (Africa/Kigali), an allowlisted screen name and the event kind.
const FEEDBACK_CATEGORIES = ['bug', 'idea', 'question', 'other'];
const SCREENS = ['home', 'signals', 'news', 'tools', 'journal', 'settings', 'notifications', 'feedback', 'admin', 'learn', 'other'];

function kigaliDay(now = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Kigali', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
}
function dailyUserHash(userId, day, env = {}) {
  const pepper = env.ANALYTICS_SALT || env.ADMIN_TOKEN || process.env.ANALYTICS_SALT || process.env.ADMIN_TOKEN || 'forexwise-analytics';
  return crypto.createHash('sha256').update(`${pepper}:${day}:${userId}`).digest('hex').slice(0, 32);
}
function validateFeedback(body = {}) {
  const category = FEEDBACK_CATEGORIES.includes(body.category) ? body.category : null;
  const message = String(body.message || '').trim();
  if (!category) return { error: 'Choose a category: bug, idea, question or other.' };
  if (message.length < 3) return { error: 'Write a short message (at least 3 characters).' };
  if (message.length > 1000) return { error: 'Message is too long (max 1000 characters).' };
  return { category, message };
}
// Strip anything that looks like a secret or personal data before an
// error report is stored: emails, long tokens/keys, bearer headers,
// URL query strings. Truncate hard.
function sanitizeErrorText(text, max = 500) {
  return String(text || '')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/(bearer|token|api[_-]?key|password|secret|authorization)\s*[:=]?\s*\S+/gi, '$1=[redacted]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]')
    .replace(/(\?[^\s'")]+)/g, '')
    .slice(0, max);
}
function validateClientError(body = {}) {
  const message = sanitizeErrorText(body.message, 300).trim();
  if (!message) return { error: 'Empty error report.' };
  const screen = SCREENS.includes(body.screen) ? body.screen : 'other';
  return { message, stack: sanitizeErrorText(body.stack, 1000), screen };
}
function aggregateAnalytics(events = [], days = 14, now = Date.now()) {
  const byDay = new Map();
  for (let i = days - 1; i >= 0; i--) {
    const day = kigaliDay(now - i * 86400000);
    byDay.set(day, { day, activeUsers: new Set(), screenViews: 0, signups: 0, screens: {} });
  }
  for (const e of events) {
    const row = byDay.get(e.day);
    if (!row) continue;
    if (e.userHash) row.activeUsers.add(e.userHash);
    if (e.kind === 'signup') row.signups++;
    if (e.kind === 'screen_view') {
      row.screenViews++;
      const s = SCREENS.includes(e.screen) ? e.screen : 'other';
      row.screens[s] = (row.screens[s] || 0) + 1;
    }
  }
  return [...byDay.values()].map(r => ({
    day: r.day, activeUsers: r.activeUsers.size,
    screenViews: r.screenViews, signups: r.signups, screens: r.screens,
  }));
}
module.exports = { FEEDBACK_CATEGORIES, SCREENS, kigaliDay, dailyUserHash, validateFeedback, sanitizeErrorText, validateClientError, aggregateAnalytics };
