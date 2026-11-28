# Setting up the free Netlify + Supabase edition

This edition is a static website (hosted free on Netlify) that keeps its data in a free Supabase database. There is no server to run. It takes about 15 minutes to set up.

## 1. Create the database (Supabase)

1. Go to <https://supabase.com>, sign up (GitHub sign-in is fine) and click **New project**.
2. Name it `mimos-pulse`, choose a strong database password (store it somewhere safe), and pick the region **Southeast Asia (Singapore)**. Click **Create new project** and wait about 2 minutes.
3. In the left menu open **SQL Editor**, click **New query**, paste the whole contents of [`supabase/schema.sql`](supabase/schema.sql) and click **Run**. You should see "Success. No rows returned".
4. Copy two values (keep them in a Notepad file for step 2):
   * **Project URL**: click the **Connect** button at the top of the project page; the URL looks like `https://abcdxyz.supabase.co`. It is also under **Project Settings (gear icon) → Data API**.
   * **Public key**: open **Project Settings (gear icon) → API Keys** and copy the **Publishable key** (starts with `sb_publishable_`). Older projects show an **anon public** key starting with `eyJ` instead; either works. These keys are safe to put in a website. Never use the **secret** or **service_role** key.

## 2. Publish the website (Netlify)

1. Go to <https://app.netlify.com>, sign up with GitHub, then **Add new site → Import an existing project → GitHub** and choose `mohdsuhairi/mimos-pulse`.
2. Netlify reads the settings from `netlify.toml`, so leave the build settings as they are.
3. Before deploying, open **Add environment variables** (or later: **Site configuration → Environment variables**) and add:

   | Key | Value |
   |---|---|
   | `SUPABASE_URL` | the Project URL from step 1.4 |
   | `SUPABASE_ANON_KEY` | the publishable (or anon) key from step 1.4 |

4. Click **Deploy**. After a minute you get an address like `https://mimos-pulse-123.netlify.app`. You can rename it under **Site configuration → Change site name**, or attach your own domain.

## 3. Connect sign-in emails to your site (Supabase)

In Supabase open **Authentication → URL Configuration** and set **Site URL** to your Netlify address. This makes the "confirm your email" link open your site.

By default Supabase asks every new trainer to confirm their email. The free plan only sends a few emails per hour, so for a small team it is simpler to switch this off: **Authentication → Sign In / Providers → Email → Confirm email: off**.

## 4. Create trainer accounts, then close sign-up

1. Ask each trainer to open your site, click **Trainer sign in → Create account**.
2. When everyone has an account, stop strangers from signing up: in Supabase go to **Authentication → Sign In / Providers** and turn off **Allow new users to sign up**. Also add the Netlify environment variable `ALLOW_SIGNUP` = `false` and redeploy, which hides the "Create account" tab.
3. To add a trainer later, use **Authentication → Users → Add user** in Supabase.

## What the free plans mean in practice

* **Speed.** Phones check for changes every 1.5 seconds, so a new slide or a quiz reveal reaches phones within about 2 seconds. The server edition is instant. Votes reach the presenter screen within about a second.
* **Room size.** Tested with 150 simulated phones on a local copy of the database: no errors and no lost answers. A real free Supabase project has less computing power, so do a dry run with colleagues before your first big session.
* **Pausing.** Supabase pauses a free project after 7 days with no activity. Your data is kept; open the Supabase dashboard and click **Restore project**, which takes a few minutes. Do this the day before a session if the app has not been used for a week.
* **Storage.** The free database holds 500 MB, which is enough for thousands of sessions.

If you outgrow the free plans, either upgrade Supabase to Pro (US$25/month, no pausing) or switch to the server edition in this repository (`npm start`, see README), which runs on one small paid server for about US$8/month.

## Local development

`scripts/local/dev-server.js` serves the site with a local Postgres that stands in for Supabase, and `scripts/local/load-test-netlify.js` simulates a full session. See the comments at the top of each file.
