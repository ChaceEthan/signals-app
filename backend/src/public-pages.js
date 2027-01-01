'use strict';
// Public SEO/education pages, readable logged-out for search engines and
// AdSense review. They contain NO signals, prices or account data — the
// app itself stays behind the auth wall.

const RISK = 'Market analysis for education. Trading involves risk; past performance does not guarantee future results. Always use risk management.';
const PAGES = {
  '/about': ['About ForexWise Signals', `
    <p>ForexWise Signals is an honest market-analysis and education app for forex, gold and crypto traders, built in Rwanda.</p>
    <p>Our algorithm reads completed 1-hour candles, confirms with the 4-hour trend, and only highlights a setup when several indicators agree. When they do not, it says NO TRADE — that honesty is the product.</p>
    <p>Registered users get signal analysis with entry, stop loss and targets, candlestick charts, an economic calendar, risk calculators, a trading journal and education lessons. Our history is shown transparently, including losses.</p>`],
  '/contact': ['Contact', `
    <p>Questions, feedback or support: message us on our Telegram channel <strong>@KIGALIFOREXSIGNALS</strong>.</p>
    <p>We reply as fast as a small team can. Never send passwords, API keys or payment details to anyone claiming to be us — we will never ask for them.</p>`],
  '/privacy': ['Privacy Policy', `
    <h2>What we collect</h2><p>Your account email, a hashed password, your journal entries and app preferences. We do not sell personal data.</p>
    <h2>Analytics, feedback and error reports</h2><p>We count app usage in aggregate only: daily active users (via a daily-rotating hash), screen views and signups. No IP address, email or device fingerprint is stored for analytics. Feedback you send in the app is stored with your account email so we can reply. Automatic error reports contain a sanitized message only, with emails and tokens removed.</p>
    <h2>Cookies</h2><p>We use one session cookie to keep you logged in. If advertising is enabled in future, Google AdSense may use cookies to serve ads; you can control ad personalisation in your Google account settings.</p>
    <h2>Your data</h2><p>Your journal and account are yours. API keys and tokens stay in server environment variables, never in the browser. Contact us to delete your account and data.</p>`],
  '/terms': ['Terms of Use', `
    <p>ForexWise Signals provides market analysis for education; it is not personal financial advice.</p>
    <p>Trading involves risk and you can lose money. Past performance does not guarantee future results, and no profit is guaranteed. Our history is shown transparently, including losses.</p>
    <p>You make your own trading decisions — always use risk management, sensible position sizing and a stop loss. Do not abuse the service, scrape it, or redistribute its data.</p>`],
  '/learn': ['Learn Forex Trading', `
    <p>Free, honest lessons for new traders — no hype, no guaranteed-profit promises.</p>
    <ul>
      <li><a href="/learn/risk-management">Risk management: position sizing and stop loss</a></li>
      <li><a href="/learn/reading-signals">How to read a signal: entry, TP and SL</a></li>
      <li><a href="/learn/no-trade">Why NO TRADE is often the best trade</a></li>
    </ul>`],
  '/learn/risk-management': ['Risk Management for Forex Traders', `
    <p>Most new traders lose money from oversized positions, not bad analysis. Risk a small fixed percentage of your account per trade — many traders use 1% — and always set a stop loss before entering.</p>
    <p>Position size = (account × risk %) ÷ distance to stop loss. Our free calculators and Small Account Guard do this maths for you and tell you to SKIP trades whose minimum lot risks too much of a small account.</p>
    <p>Never risk money you cannot afford to lose, and stop for the day after a set daily loss limit.</p>`],
  '/learn/reading-signals': ['How to Read a Trading Signal', `
    <p>A signal has four numbers: <strong>entry</strong> (where the setup starts), <strong>stop loss</strong> (where the idea is wrong), and <strong>take-profit targets</strong> TP1 and TP2 (where profit is taken).</p>
    <p>Check the risk-to-reward: risking 1 to make 1.5–2.5 is healthier than risking 1 to make 0.5. Confluence (for example 5/7) counts how many indicators agree — it is not a win probability.</p>
    <p>If price has already moved far from the entry, skip the trade instead of chasing it.</p>`],
  '/learn/no-trade': ['Why NO TRADE Is Often the Best Trade', `
    <p>Markets spend much of their time ranging sideways, where trend strategies lose money. A disciplined system trades only when trend, momentum and structure agree — and sits out the rest.</p>
    <p>Waiting protects your account and your psychology. The best traders are paid for patience, not for activity.</p>`],
};
function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function publicPage(pathname) {
  const page = PAGES[pathname];
  if (!page) return null;
  const [title, body] = page;
  const desc = `${title} — ForexWise Signals. ${RISK}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} | ForexWise Signals</title>
<meta name="description" content="${esc(desc)}">
<meta property="og:title" content="${esc(title)} | ForexWise Signals">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:type" content="article">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/styles.css"></head>
<body><main style="max-width:760px;margin:0 auto;padding:24px 16px 48px">
<p><a href="/">📈 ForexWise Signals</a></p>
<h1>${esc(title)}</h1>${body}
<p class="warn"><strong>Risk disclosure:</strong> ${RISK}</p>
<nav><a href="/about">About</a> · <a href="/learn">Learn</a> · <a href="/contact">Contact</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/">Open the app</a></nav>
</main></body></html>`;
}
function robotsTxt(base) {
  return `User-agent: *\nAllow: /about\nAllow: /contact\nAllow: /privacy\nAllow: /terms\nAllow: /learn\nDisallow: /api/\nSitemap: ${base}/sitemap.xml\n`;
}
function sitemapXml(base) {
  const urls = ['/', ...Object.keys(PAGES)];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`
    + urls.map(u => `<url><loc>${base}${u}</loc></url>`).join('\n') + '\n</urlset>\n';
}
module.exports = { PAGES, publicPage, robotsTxt, sitemapXml };
