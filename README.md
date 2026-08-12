# Photo → 3D (with Gemini-assisted outline detection)

A small Node/Express app: it serves the 2D→3D converter frontend and proxies
one endpoint to the Gemini API so the app can find a photo's exact subject
outline (a circle, a hexagon, a person — even one whose hair or shoulders
touch the edge of the frame) without exposing an API key in the browser.

## Why this needs a real backend

The frontend is static HTML/JS, but calling Gemini requires an API key, and
an API key placed in client-side JavaScript is visible to anyone who opens
the browser's network tab or views page source — it would get scraped and
billed to your account. This server keeps the key in an environment
variable that only the server process can read.

## Local setup

```bash
npm install
export GEMINI_API_KEY=your-key-here   # get one at https://aistudio.google.com/apikey
npm start
```

Then open http://localhost:3000. Without `GEMINI_API_KEY` set, the app still
works — it just skips the Gemini candidate and relies on the local
(no-key) outline methods: transparency, background flood-fill, the optional
on-device model, and a plain rectangle.

## Deploying on Render

1. Push this folder to a GitHub repo (or connect Render directly to it).
2. In Render, click **New → Web Service** (not "Static Site" — this app
   needs to run a server, not just host files).
3. Settings:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
4. Under **Environment**, add a variable:
   - **Key:** `GEMINI_API_KEY`
   - **Value:** your key from Google AI Studio
   This is stored securely by Render and injected only into the running
   server process — it is never sent to the browser.
5. Deploy. Render assigns the port via `process.env.PORT`, which
   `server.js` already reads.

## Files

- `server.js` — Express app with two Gemini proxy endpoints:
  - `POST /api/segment` — fast, single-call segmentation mask (JSON bounding
    box + probability mask). This is the always-on candidate for every photo.
  - `POST /api/gemini-cutout` — slower, higher-precision alternative. Uses
    Gemini's *image generation* model (not just its vision/JSON output) to
    re-render your photo twice — once on a pure white background, once on
    pure black, subject unchanged — then the frontend recovers a true alpha
    channel from the difference between the two renders (a classic VFX
    technique called difference matting). This catches fine detail, like
    individual hair strands, that a coarse segmentation mask smooths over.
    It's opt-in (checkbox in the UI) since it costs two generation calls
    instead of one and is slower.
  Both endpoints read `GEMINI_API_KEY` from the environment — never from
  the request — and update the `GEMINI_MODEL` / `GEMINI_IMAGE_MODEL`
  constants near the top of the file if Google renames or retires either
  model; check https://ai.google.dev/gemini-api/docs/models for the current
  name.
- `public/index.html` — the entire frontend (Three.js scene, outline
  tracing, candidate picker, 3D build). No build step.

## A note on testing

I verified both endpoints' logic thoroughly in isolation — they start
cleanly, correctly report whether a key is configured, validate their
inputs, and degrade gracefully (a clear JSON error, not a crash) if the
upstream Gemini call fails for any reason, including when both parallel
calls in `/api/gemini-cutout` fail together. I hand-verified the
difference-matting math against known cases (fully opaque pixel → alpha 1,
fully background pixel → alpha 0, a 50%-alpha edge pixel → alpha 0.5) and
it's exact. What I could not do is run a real end-to-end Gemini call from
my own environment (no network access to Google's API from where I
worked) — so I can't confirm how consistently the two white/black renders
actually line up pixel-for-pixel in practice. If they drift (a generative
model isn't a pixel-preserving edit, so some drift is possible), the
resulting cutout candidate may look a little rough around the edges — the
candidate-picker UI is the safety net there: just don't select it if it
looks off, and pick one of the other outlines instead.
