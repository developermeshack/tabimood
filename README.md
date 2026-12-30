# TabiMood

One app for the web, Android and iPhone.

**Live:** https://developermeshack.github.io/tabimood/

The live page is served by GitHub Pages from `docs/`. GitHub Pages cannot run a server, so on that address people copy and paste locked messages. Automatic delivery needs `server.js` online too.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/developermeshack/tabimood)

## Run it on your computer
1. Install Node.js 22.
2. In this folder run `npm start`, then open http://localhost:3000.

## Put it online
Host this folder anywhere that runs Node or Docker and gives you an **https** address. Encryption does not work without https. Keep the `data` folder on permanent storage (`DATA_DIR`), or waiting messages are lost on restart.

| Setting | What it does |
|---|---|
| `TMDB_KEY` | Free key from themoviedb.org. Turns on "Just arrived on Netflix". Check TMDB's terms before you charge money. |
| `YOUTUBE_KEY` | YouTube Data API key from Google Cloud. Turns on new long films from YouTube. |
| `REGION` | Country for titles. Default `KE`. |
| `DATA_DIR` | Where waiting messages are stored. Render's free plan has no permanent storage, so messages still waiting are lost when it restarts. Fine for trying out, not for real users. |
| `BEHIND_PROXY` | Set to `1` if your host puts a proxy in front, as most do. |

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
- The server stores locked messages until the phone confirms them, or 30 days. It cannot read them, but it can see who writes to whom, and when.
- People should compare the safety number once.

**Limits to fix before a public launch**
- No forward secrecy: if a device key is stolen, old messages can be read. The Signal protocol solves this.
- One device per person, with no backup. Clearing the browser loses the key.
- As in any web app, whoever controls the server could ship changed code. Protect that account.
- No push notifications. Messages arrive while the app is open.
- No reporting tool for abuse. People can only block a new request or remove a chat.
- The encryption has not been checked by an outside expert. Get that done.
