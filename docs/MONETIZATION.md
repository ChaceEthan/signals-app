# ForexWise monetization (AdSense-ready, ads OFF by default)

Ads are **not live**. This code only prepares the site so AdSense can be
switched on later. Nothing fake is shown.

## Still needed before any ad revenue
1. **Custom domain** (AdSense does not approve `*.onrender.com` subdomains
   you do not own) + HTTPS on that domain.
2. **Google AdSense account** approval for that domain (site review:
   original content — see public `/learn`, `/about`, `/privacy`, `/terms`,
   `/contact` pages — plus policy compliance; financial-content rules apply,
   never promise profits).
3. Create ad units in AdSense, then set in Render env (never in GitHub/chat):
   - `ADSENSE_PUBLISHER_ID=ca-pub-XXXXXXXXXXXXXXXX`
   - `ADSENSE_SLOT_HOME=<slot id>` (below Home chart)
   - `ADSENSE_SLOT_NEWS=<slot id>` (News tab)
   - `APP_BASE_URL=https://your-domain`
4. Verify `https://your-domain/ads.txt` shows your publisher line.

## How it behaves
- Unset env: `/ads.txt` 404, no ad script, no slots, CSP has no Google domains.
- Set env: ads load only for **logged-in free** users (never logged-out,
  never interstitials/popups). Premium "Remove ads" is a planned benefit;
  payments are still off.
- Public pages contain no signals/prices; the app stays behind login.
- Revenue depends on approved traffic — no amount is promised.
