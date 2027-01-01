# Push notifications + email password reset — setup

Both features are **off until env vars are set in Render**. The app says so
honestly in Settings / on the login screen; nothing is faked. Secrets live
**only in Render → Environment** — never in GitHub, never in chat.

## 1. Web Push (signal alerts on the user's device)

Zero-dependency implementation (`backend/src/push.js`, RFC 8291/8292).
Sends on: new signal, TP1, TP2, SL/trailing-stop close, expiry — only to
logged-in users who enabled push on that device, respecting the category
toggles in Settings. Dead subscriptions (404/410) are pruned automatically.

Generate keys **once**, on your own machine:

```bash
node backend/scripts/generate-vapid.js
```

It prints three values. Add them in Render → signals-app → Environment:

| Variable | Value |
|---|---|
| `VAPID_PUBLIC_KEY` | printed public key |
| `VAPID_PRIVATE_KEY` | printed private key (**secret**) |
| `VAPID_SUBJECT` | `mailto:` + your contact email |

Redeploy, then in the app: **Settings → Push Notifications ON →
Send test notification**. You should get a clearly-labelled
"SYSTEM TEST — NOT A TRADING SIGNAL" notification.

Notes:
- Rotating VAPID keys invalidates all existing subscriptions (users
  re-enable in Settings). Generate once, keep them.
- Push needs HTTPS (Render provides it) and, on iPhone, the PWA added to
  the Home Screen (iOS 16.4+).
- Subscriptions are stored per user in Postgres (`push_subscriptions`)
  when `DATABASE_URL` is set, else in the JSON store.

## 2. Email password reset (Resend)

Flow: login screen → **Forgot password?** → enumeration-safe reply (same
message whether the account exists or not) → email with a single-use link
valid 1 hour → `/reset-password` page → all sessions invalidated.
Only the SHA-256 hash of the token is stored.

Set in Render → Environment:

| Variable | Value |
|---|---|
| `RESEND_API_KEY` | from resend.com (**secret**) |
| `EMAIL_FROM` | e.g. `ForexWise Signals <no-reply@your-domain>` |
| `APP_BASE_URL` | public origin, e.g. `https://your-domain` |

Until a **custom sending domain is verified in Resend** (DNS records),
delivery is limited — Resend's test sender only reaches the account
owner's address. The owner admin reset (`/api/admin/reset-password`,
ADMIN_TOKEN) keeps working either way.

## Verify

- `GET /api/status` (logged in) shows `pushConfigured` /
  `emailResetConfigured` booleans — never the secret values.
- Settings push toggle reflects the real device subscription, not a
  local checkbox.
