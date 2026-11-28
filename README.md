# MIMOS Pulse

![MIMOS Academy](public/img/logo.png)

Live audience interaction for training sessions: polls, timed quizzes with a leaderboard, word clouds, open-ended answers, Q&A with upvotes and rating scales. Participants join from a phone browser with a 6-digit code or QR code, no account needed. Trainers sign in, build presentations, reuse them, and download results as CSV.

## Two editions in this repository

| | Free edition (`web/` + `supabase/`) | Server edition (`src/` + `public/`) |
|---|---|---|
| Hosting | Netlify free + Supabase free | One small Node.js server, about US$8/month |
| Updates on phones | Within about 2 seconds (phones check every 1.5 s) | Instant (WebSockets) |
| Setup | [SETUP-NETLIFY.md](SETUP-NETLIFY.md) | See "Run locally" and "Hosting" below |

Both have the same features and the same MIMOS Academy look. Trainer accounts and data are not shared between editions.

## Server edition: run locally

Requires Node.js 22.5 or newer (uses the built-in SQLite driver, so there is nothing to compile).

    npm install
    npm start            # http://localhost:3000

Create a trainer account at `/login`, open the sample presentation, press **Present**, then join from a phone at `/j/<code>`.

## Presenter shortcuts

Right arrow / Space: next slide · Left arrow: previous · H: show or hide results · J: join screen with QR code · F: full screen

## Configuration (environment variables)

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | 3000 | HTTP port |
| `DATA_DIR` | `./data` | Where the SQLite database is stored (put this on a persistent disk) |
| `APP_NAME` | MIMOS Pulse | Product name shown in the app |
| `ORG_NAME` | MIMOS Academy | Organisation name shown under the logo |
| `SIGNUP_CODE` | (empty) | If set, trainers need this invite code to create an account |
| `ALLOW_SIGNUP` | true | Set to `false` to close sign-up entirely |
| `NODE_ENV` | | Set to `production` when hosted (secure cookies, page caching) |

## Server edition: hosting

It is a single Node.js process with Socket.IO and SQLite, so it needs one always-on server with a persistent disk.

* **Render**: `render.yaml` is included (Starter plan, Singapore region, 1 GB disk). Connect the GitHub repo as a Blueprint.
* **Docker** (Railway, Fly.io, a VPS, etc.): `Dockerfile` is included; mount a volume at `/data`.

Back up the `DATA_DIR` folder to keep accounts, presentations and results.

## Load test

    npm run load-test -- http://localhost:3000 150

Simulates a trainer plus 150 participants answering every slide type and checks the results. On a laptop-class machine 300 participants join in about 0.3 s and answers round-trip in under 30 ms.
