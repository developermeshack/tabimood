# TabiMood

One app for the web, Android and iPhone.

**Live:** https://tabimood.onrender.com

Render runs `server.js`, which serves the app from `docs/` and passes on locked messages. Every push to `main` deploys again.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/developermeshack/tabimood)

## Run it on your computer
`npm install`, then `DATABASE_URL=memory:// npm start`, and open http://localhost:3000. Run `npm test` to check everything.

## Settings (Render > tabimood > Environment)
| Setting | What it does |
|---|---|
| `DATABASE_URL` | Postgres address. Render fills this in. |
| `ADMIN_PASSWORD` | 12 or more characters. Opens the owner page at `/admin`. |
| `PAYSTACK_SECRET_KEY` | Turns on payments and Premium limits. Without it, everything is free. |
| `PRICE_MONTH`, `PRICE_YEAR` | Prices in Kenyan shillings. Default 299 and 2499. |
| `RESEND_API_KEY`, `MAIL_FROM` | Password reset emails. |
| `TMDB_KEY` | New Netflix movies. TMDB requires a commercial licence once you charge money. |
| `YOUTUBE_KEY` | New long films from YouTube. |

In Paystack, set the webhook address to `https://tabimood.onrender.com/api/paystack`.

Premium limits are applied in the app itself, so a skilled person could get round them. Nothing private depends on them.

## Phones
**Quickest:** open your https address on the phone. Android Chrome: menu, Install app. iPhone Safari: Share, Add to Home Screen.

**Store apps:** put your address in `capacitor.config.json`, then:
```
npm install
npx cap add android     # needs Android Studio
npx cap open android    # Build > Generate Signed App Bundle
npx cap add ios         # needs a Mac with Xcode
npx cap open ios
```
Google Play and Apple both need a developer account and a privacy policy. Apple may reject an app that is only a website, so expect to add native features such as push notifications.

## How private messages work
- Each device makes its own P-256 key. The private half cannot be exported by the page.
- Each message gets its own AES-256-GCM key, from ECDH and HKDF-SHA-256 with a random salt. Changed messages are rejected.
- The database stores locked messages until the phone confirms them, or 30 days. It cannot read them, but it can see who writes to whom, and when.
- People should compare the safety number once.

**Limits to fix before a public launch**
- No forward secrecy: if a device key is stolen, old messages can be read. The Signal protocol solves this.
- One device per person, with no backup. Clearing the browser loses the key.
- As in any web app, whoever controls the server could ship changed code. Protect that account.
- No push notifications. Messages arrive while the app is open.
- No reporting tool for abuse. People can only block a new request or remove a chat.
- The encryption has not been checked by an outside expert. Get that done.
