'use strict';
/**
 * Transactional email via Resend (password reset only, for now).
 * Zero-dependency: one HTTPS POST with the built-in fetch.
 *
 * Env (Render only, never GitHub/chat): RESEND_API_KEY, EMAIL_FROM
 * (e.g. "ForexWise Signals <no-reply@your-domain>"), APP_BASE_URL
 * (public origin used in the reset link). Unset = email reset honestly
 * reported as not configured; the owner admin reset still works.
 * Note: until a custom sending domain is verified in Resend, delivery
 * is limited (Resend test sender only reaches the account owner).
 */

function emailConfig(env = process.env) {
  const apiKey = String(env.RESEND_API_KEY || '').trim();
  const from = String(env.EMAIL_FROM || '').trim();
  const baseUrl = String(env.APP_BASE_URL || '').trim().replace(/\/$/, '');
  let baseOk = false;
  try { baseOk = /^https?:$/.test(new URL(baseUrl).protocol); } catch { baseOk = false; }
  return { configured: Boolean(apiKey && from && baseOk), apiKey, from, baseUrl };
}

async function sendEmail({ to, subject, text, html }, env = process.env, fetchImpl = fetch) {
  const cfg = emailConfig(env);
  if (!cfg.configured) return { sent: false, reason: 'email_not_configured' };
  const res = await fetchImpl('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${cfg.apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ from: cfg.from, to: [to], subject, text, html }),
  });
  if (!res.ok) {
    // Status only — never echo the API key or provider body with secrets.
    throw new Error(`resend send failed: HTTP ${res.status}`);
  }
  return { sent: true };
}

function resetEmail(baseUrl, token) {
  const link = `${baseUrl}/reset-password?token=${encodeURIComponent(token)}`;
  return {
    subject: 'Reset your ForexWise Signals password',
    text: [
      'Someone asked to reset the password for your ForexWise Signals account.',
      '',
      `Open this link within 1 hour to choose a new password:`,
      link,
      '',
      'The link works once. If you did not ask for this, ignore this email — your password stays unchanged.',
    ].join('\n'),
    html: `<p>Someone asked to reset the password for your <strong>ForexWise Signals</strong> account.</p>`
      + `<p><a href="${link}">Choose a new password</a> (link valid for 1 hour, works once).</p>`
      + '<p>If you did not ask for this, ignore this email — your password stays unchanged.</p>',
  };
}

module.exports = { emailConfig, sendEmail, resetEmail };
