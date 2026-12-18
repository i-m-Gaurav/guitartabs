# TabVault – My Guitar Library

A personal guitar tabs manager: click a string, type the fret, chain techniques (`3h5p4`, `7b9r7`, `2/4\2`), organise songs into sections, and practise in a distraction-free full-screen mode.

Built with **Next.js**. The app itself is plain HTML/CSS/JavaScript in `public/`; the Next.js API route `app/api/songs/route.js` stores the library in MongoDB so it's the same on every device.

## How saving works

- **Always:** every change is saved instantly in the browser's LocalStorage, so the app works offline.
- **Online:** changes are pushed to MongoDB in the background, and the library is pulled + merged when the app opens, regains focus or comes back online. Offline edits sync automatically later.

**Deleting songs:** the app has no delete button. To remove a song, delete its document from the `songs` collection in MongoDB; each device drops its copy the next time it syncs.

MongoDB creates the `guitartabs` database (with a `songs` collection) the first time a song is saved.
The connection string lives **only** in environment variables on the server — never in `public/` (which is public).

## Deploy on Vercel

1. Import the GitHub repo in Vercel. **Framework Preset: Next.js** (if the project already exists, check Settings → Build and Deployment → Framework Preset is Next.js, with no custom Output Directory).
2. Project → **Settings → Environment Variables** (Production), add:
   - `MONGODB_URI` – your MongoDB connection string
   - `APP_PASSWORD` – a password of your choice (the app asks for it once per device)
   - `OPENROUTER_API_KEY` – enables **Scan tab photo** (see below)
3. Redeploy (environment variables only apply to new deploys).
4. In MongoDB Atlas → **Network Access**, allow `0.0.0.0/0` — Vercel's servers don't have fixed IP addresses.
5. Open `https://<your-site>/api/songs`: `{"error":"Password required"}` means it's working. Any other error message says what to fix.

Netlify also works: it detects Next.js automatically; set the same two environment variables.

## Scan a tab from a photo

In the song editor, **Scan tab photo** lets you take or upload a photo of a tab. Its notes (with techniques like
`2h4`, `5b7`, `3~` and section labels like *Intro*) are added to the end of the song, and the song name / artist
are filled in if they are printed on the page. Check the notes against the photo and fix any mistakes in the
editor — the toast has an **Undo**. A scan usually takes 20–40 seconds.

How it works:

1. **In the browser** (`public/tab-layout.js`) the photo is analysed: it is de-skewed, every tab system and each
   of its six string lines is found and followed across the page (so tilted / slightly warped photos work), bar
   lines are detected, and the exact x-position of every number on every line is measured.
2. Each string line is then straightened into its own labelled strip (`1e`, `1B` … `2E`) and the strips are sent
   as one image to a free vision model on [OpenRouter](https://openrouter.ai) (`OPENROUTER_API_KEY`), which only
   has to read the numbers on each strip from left to right — no confusing strings, no tilted lines.
3. The model's numbers are matched to the positions measured in step 1, and the **playing order comes from those
   measured positions**, not from the model's guess. Stacked notes are played low string → high string.

If no tab lines are found (e.g. a handwritten tab), the whole photo is sent instead and the order comes from the
model's text. The models tried are set in `lib/ocr.js`; override them with `OCR_MODELS` (comma-separated).
OpenRouter's free tier allows about 50 free-model requests per day (one per scan).

## Run locally

```bash
cp .env.example .env   # then fill in MONGODB_URI and APP_PASSWORD
npm install
npm run dev            # http://localhost:3000
```

`.env` is git-ignored — never commit it.

## Files

| Path | Purpose |
| --- | --- |
| `public/index.html`, `public/style.css`, `public/script.js` | The app (served at `/`) |
| `app/api/songs/route.js` | API route: `GET` / `PUT /api/songs` |
| `lib/songs.js` | MongoDB access, password check, validation, error messages |
| `public/tab-layout.js` | Photo analysis: finds string lines / notes, builds the strip sheet, merges the model's text |
| `app/api/ocr/route.js`, `lib/ocr.js` | `POST /api/ocr`: sends the image to OpenRouter and parses the answer |
| `next.config.mjs` | Serves `public/index.html` at `/` |
| `.env.example` | Environment variable template |
