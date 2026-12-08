# Quiz Bloom — AI PDF Quiz PWA

A mobile-friendly installable quiz app built with React, Express, Supabase, Gemini API, IndexedDB, and a service worker.

## Included features

- Email/password login using Supabase Auth
- Upload a text-based PDF reviewer; PDF text is extracted in the browser
- Generate Multiple Choice, Identification, True/False, or Mixed quizzes with Gemini
- Choose 5–40 questions
- Save quizzes to Supabase
- Cache quizzes in IndexedDB for offline retakes
- Separate attempts and scores
- Queue offline attempts locally and sync them after reconnecting
- PWA app-shell caching for repeat/offline visits

## Important free-tier notes

- Render Free web services can spin down after 15 minutes idle and take around a minute to wake.
- Render free service filesystems are ephemeral. Quiz data is stored in Supabase, not on Render disk.
- Supabase Free currently includes 500 MB database storage and may pause projects after a week of inactivity.
- Gemini API free tier has model-specific quotas/rate limits and may change. It is not unlimited.
- Free-tier availability and terms can change. Check provider dashboards before deploying.
- The app is designed for personal/hobby use, not guaranteed production uptime.

## 1. Create Supabase project

1. Create a free project at https://supabase.com.
2. Open **SQL Editor** and run all contents of `supabase/schema.sql`.
3. Open **Project Settings → API**.
4. Copy the Project URL and `anon` / publishable key.
5. In **Authentication → Providers → Email**, keep Email enabled.
6. For a private app, turn off public signups after creating the intended account, or configure signup restrictions in Supabase Auth. Do not share the account password.

## 2. Get a Gemini API key

1. Open https://aistudio.google.com/app/apikey.
2. Create an API key using the free tier, if available to your account/region.
3. Never put this key in frontend code or commit it to GitHub.
4. Add it only as the `GEMINI_API_KEY` environment variable in Render (and local `.env` for local testing).

Gemini free-tier quotas can be limited. If the selected model is unavailable in your account, change `GEMINI_MODEL` to a currently free model shown in Google AI Studio.

## 3. Run locally

Install Node.js 20+.

```bash
npm install
cp .env.example .env
```

Fill `.env` with your Supabase URL, Supabase anon key, and Gemini API key. Then:

```bash
npm run dev
```

Vite runs on port 5173 and proxies `/api` to `http://localhost:10000`. In another terminal run:

```bash
npm start
```

For local development, build the frontend first (`npm run build`) before testing the Express-served production app. Alternatively, add a separate dev API process. The easiest full production-like local test is:

```bash
npm run build
npm start
```

Open http://localhost:10000.

## 4. Push to GitHub

Create a new GitHub repository, then from this folder:

```bash
git init
git add .
git commit -m "Initial Quiz Bloom app"
git branch -M main
git remote add origin https://github.com/YOUR-USERNAME/YOUR-REPO.git
git push -u origin main
```

Do not commit `.env`.

## 5. Deploy on Render

1. In Render, choose **New → Web Service** and connect the GitHub repository.
2. Choose the **Free** instance.
3. Build command: `npm install && npm run build`
4. Start command: `npm start`
5. Add these environment variables in Render:
   - `VITE_SUPABASE_URL`
   - `VITE_SUPABASE_ANON_KEY`
   - `GEMINI_API_KEY` (secret)
   - `GEMINI_MODEL` = `gemini-2.5-flash`
6. Deploy. The app will be available at its `onrender.com` URL.

You can also use the included `render.yaml` as a Blueprint, then enter the secret values in the dashboard.

## 6. Install on Android

1. Open the Render URL in Chrome on Android.
2. Log in while online at least once.
3. Open the Library and tap **↓ Offline** for each quiz to cache it on that phone.
4. From Chrome menu choose **Install app** or **Add to Home screen**.

Offline notes:
- App shell and downloaded quizzes are cached on the device.
- PDF upload and AI generation need internet.
- The first login and first quiz download must happen online.
- Offline attempts are stored locally and synced after reconnecting and signing in.
- Browser storage can be cleared by the user or the operating system; keep important quizzes synced to Supabase.

## Security notes

- Supabase anon key is designed for browser use; Row Level Security protects each user's rows.
- Never use the Supabase service-role key in frontend code.
- Never expose `GEMINI_API_KEY` in a `VITE_` variable or in GitHub.
- This starter is a functional MVP. Before sharing publicly, add stronger abuse controls/rate limits to `/api/generate`, consider CAPTCHA, and review auth settings.
- PDF parsing is client-side. Image-only/scanned PDFs need OCR and are not supported by this initial version.

## Current MVP limitations

- Answer matching is exact-ish after basic punctuation/case normalization; Identification may need manual checking for equivalent phrasing.
- Shuffle, answer-review screen, and quiz editing are not included in this first build.
- Attempts made offline are synced on the next successful cloud refresh while logged in.
