'use strict';
// AdSense preparation: everything is OFF until the owner sets
// ADSENSE_PUBLISHER_ID in host env (after AdSense account approval on a
// custom domain). No fake ads, no interstitials, no ad code at all when
// unset. Publisher/slot ids are public identifiers, not secrets.

function publisherId(env = {}) {
  const raw = String(env.ADSENSE_PUBLISHER_ID || '').trim();
  const m = raw.match(/^(?:ca-)?(pub-\d{10,})$/);
  return m ? m[1] : null;
}
function slotId(env, key) {
  const raw = String(env[key] || '').trim();
  return /^\d{6,}$/.test(raw) ? raw : null;
}
function adsConfig(env = {}, user = null) {
  const pub = publisherId(env);
  const premium = Boolean(user && (user.premium === true || user.tier === 'premium'));
  const slots = {
    home: slotId(env, 'ADSENSE_SLOT_HOME'),
    news: slotId(env, 'ADSENSE_SLOT_NEWS'),
  };
  return {
    // Ads only for logged-in free users, only when configured.
    enabled: Boolean(pub && user && !premium && (slots.home || slots.news)),
    client: pub ? `ca-${pub}` : null,
    slots,
    premiumRemoveAds: true, // planned Premium benefit (payments still off)
    interstitials: false,
  };
}
function adsTxt(env = {}) {
  const pub = publisherId(env);
  return pub ? `google.com, ${pub}, DIRECT, f08c47fec0942fa0\n` : null;
}
// CSP: Google ad domains are allowed ONLY when AdSense is configured.
function contentSecurityPolicy(env = {}) {
  const ads = Boolean(publisherId(env));
  const script = ads
    ? "script-src 'self' https://pagead2.googlesyndication.com https://*.googlesyndication.com https://*.google.com"
    : "script-src 'self'";
  const frame = ads
    ? "frame-src https://googleads.g.doubleclick.net https://*.googlesyndication.com https://*.google.com"
    : "frame-src 'none'";
  const connect = ads
    ? "connect-src 'self' https://pagead2.googlesyndication.com https://*.googlesyndication.com https://*.google.com https://*.doubleclick.net"
    : "connect-src 'self'";
  return [
    "default-src 'self'", script, frame, connect,
    "style-src 'self' 'unsafe-inline'", "img-src 'self' data: https:",
    "font-src 'self' data:", "object-src 'none'", "base-uri 'self'",
    "form-action 'self'", "frame-ancestors 'none'", "worker-src 'self'",
    "manifest-src 'self'",
  ].join('; ');
}
module.exports = { publisherId, adsConfig, adsTxt, contentSecurityPolicy };
