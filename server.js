// Minimal backend: serves the static frontend and proxies image-segmentation
// requests to the Gemini API. The API key lives ONLY here, as an environment
// variable — it is never sent to, or visible from, the browser.
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Update this if Google renames/deprecates the model — check
// https://ai.google.dev/gemini-api/docs/models for the current name.
const GEMINI_MODEL = 'gemini-2.5-flash';

const SEGMENT_PROMPT_BASE = `Give the segmentation mask for the single most prominent subject in the foreground of this image. If there is a person, segment the person (their outline, not the background, not their clothing separately — the whole figure). If there is a distinct object, logo, or shape on a background, segment that object. Output ONLY a JSON list with one entry containing the 2D bounding box in the key "box_2d", the segmentation mask in key "mask", and a short label in the key "label".`;

function buildSegmentPrompt(instructions) {
  if (!instructions || !instructions.trim()) return SEGMENT_PROMPT_BASE;
  return `${SEGMENT_PROMPT_BASE}\n\nThe user gave these specific instructions about what to select — follow them exactly, even if they override the general guidance above: "${instructions.trim()}"`;
}

app.post('/api/segment', async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'GEMINI_API_KEY is not set on the server. Add it in your Render service\'s Environment settings.' });
  }

  const { imageBase64, mimeType, instructions } = req.body || {};
  if (!imageBase64 || !mimeType) {
    return res.status(400).json({ error: 'imageBase64 and mimeType are required.' });
  }

  const requestBody = {
    contents: [{
      parts: [
        { inline_data: { mime_type: mimeType, data: imageBase64 } },
        { text: buildSegmentPrompt(instructions) },
      ],
    }],
    generationConfig: { responseMimeType: 'application/json' },
  };

  try {
    const upstream = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(requestBody),
      }
    );
    const data = await upstream.json();

    if (!upstream.ok) {
      const msg = data?.error?.message || `Gemini API returned HTTP ${upstream.status}.`;
      return res.status(upstream.status).json({ error: msg });
    }

    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) {
      return res.status(502).json({ error: 'Gemini returned no usable content (the image may have been blocked by safety filters).' });
    }

    let masks;
    try {
      masks = JSON.parse(text);
    } catch {
      return res.status(502).json({ error: 'Could not parse Gemini\'s response as JSON.' });
    }
    if (!Array.isArray(masks) || masks.length === 0) {
      return res.status(502).json({ error: 'Gemini did not return a segmentation mask for this image.' });
    }

    res.json({ masks });
  } catch (err) {
    console.error('Gemini proxy error:', err);
    res.status(502).json({ error: 'Failed to reach the Gemini API: ' + err.message });
  }
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, geminiConfigured: !!process.env.GEMINI_API_KEY });
});

// --- Generative cutout: re-renders the photo on a pure white background and
// on a pure black background, keeping the subject pixel-identical. Comparing
// the two recovers a true alpha channel (classic "difference matting") —
// far more precise than a coarse segmentation mask, especially for fine
// detail like hair. Two image-generation calls, so it's slower and pricier
// than /api/segment; the frontend offers it as an opt-in extra candidate.
//
// Update this if Google renames/retires the model — as of writing it's
// "Gemini 2.5 Flash Image" (aka "Nano Banana"); a newer generation may be
// preferable by the time you deploy this. Check
// https://ai.google.dev/gemini-api/docs/models
const GEMINI_IMAGE_MODEL = 'gemini-2.5-flash-image';

async function generateOnBackground(apiKey, imageBase64, mimeType, bgDescription, instructions) {
  let text = `Re-render this exact photo with the subject completely unchanged — identical pose, expression, colors, framing, and zoom level, pixel-for-pixel the same subject. The ONLY change: replace the background with a single flat, pure, solid ${bgDescription}. No gradient, no shadow, no texture, no vignette, no border.`;
  if (instructions && instructions.trim()) {
    text += `\n\nThe user gave these specific instructions about what counts as "the subject" to keep — follow them exactly: "${instructions.trim()}"`;
  }

  const requestBody = {
    contents: [{
      parts: [
        { inline_data: { mime_type: mimeType, data: imageBase64 } },
        { text },
      ],
    }],
    generationConfig: { responseModalities: ['IMAGE'] },
  };

  const upstream = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_IMAGE_MODEL}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(requestBody),
    }
  );
  const data = await upstream.json();
  if (!upstream.ok) {
    throw new Error(data?.error?.message || `Gemini image generation returned HTTP ${upstream.status}.`);
  }
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const imagePart = parts.find(p => p.inline_data || p.inlineData);
  const inline = imagePart?.inline_data || imagePart?.inlineData;
  if (!inline?.data) {
    throw new Error('Gemini did not return an image (it may have replied with text instead, or been blocked by safety filters).');
  }
  return { mimeType: inline.mime_type || inline.mimeType || 'image/png', data: inline.data };
}

app.post('/api/gemini-cutout', async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'GEMINI_API_KEY is not set on the server. Add it in your Render service\'s Environment settings.' });
  }
  const { imageBase64, mimeType, instructions } = req.body || {};
  if (!imageBase64 || !mimeType) {
    return res.status(400).json({ error: 'imageBase64 and mimeType are required.' });
  }

  try {
    const [white, black] = await Promise.all([
      generateOnBackground(apiKey, imageBase64, mimeType, 'white background, hex #FFFFFF', instructions),
      generateOnBackground(apiKey, imageBase64, mimeType, 'black background, hex #000000', instructions),
    ]);
    res.json({ white, black });
  } catch (err) {
    console.error('Gemini cutout error:', err);
    res.status(502).json({ error: 'Gemini generative cutout failed: ' + err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server listening on port ${PORT}`));
