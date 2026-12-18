/**
 * TabVault photo → tab OCR, used by app/api/ocr/route.js.
 *
 * Sends a photo of guitar tablature to a free vision model on OpenRouter and
 * returns the notes in reading order. The browser turns them into song steps;
 * the user fixes any mistakes in the editor.
 *
 * Configuration (environment variables, server only):
 *   OPENROUTER_API_KEY  (required) https://openrouter.ai/keys
 *   OCR_MODELS          (optional) comma-separated model ids to try in order
 */

import { HttpError } from './songs';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
// Tried in order. Nemotron is the most reliable free vision model; the Gemma
// models are often rate-limited upstream, but fail fast (HTTP 429) when they are.
const DEFAULT_MODELS = [
  'nvidia/nemotron-3.5-super-vl:free',
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
];
const REASONING_TOKENS = 2000;            // a little "thinking" fixes note order; more is slow
const TIME_BUDGET_MS = 100_000;           // keep under the route's maxDuration
const MAX_IMAGE_CHARS = 4 * 1024 * 1024;  // base64 data URL (request bodies are capped at 4 MB)
const STRINGS = ['e', 'B', 'G', 'D', 'A', 'E'];
const STRING_ALIASES = { 1: 'e', 2: 'B', 3: 'G', 4: 'D', 5: 'A', 6: 'E' };

const PROMPT = `You are transcribing a photo of guitar tablature (TAB).

TAB has six horizontal lines, one per string. Top to bottom: e (high E), B, G, D, A, E (low E). Map by position even if the lines are labelled differently: top line = "e", bottom line = "E". Numbers on a line are fret numbers.

Work through each tab system (block of six lines) from the top of the page to the bottom, and each bar (between "|" bar lines) from left to right. Inside a bar, scan the columns from LEFT to RIGHT, like a cursor moving across all six lines at once, and write down each note the moment the cursor reaches it - whatever string it is on. Never list one string's notes and then the next string's notes. Include every note; never invent notes.
If several notes are stacked in the same column, list them from low E up to high e.

Write each note as its fret plus any techniques written after it: h hammer-on, p pull-off, / slide up, \\ slide down, b bend, r release, ~ vibrato. Examples: "0", "12", "2h4", "7p5", "5/7", "5b7", "3~". A muted "x" counts as fret 0. Ignore dashes, rhythm marks, finger numbers, chord names and lyrics.

Answer with ONLY JSON, no markdown:
{"title":"","artist":"","systems":[{"section":"Verse","bars":[["A5","D7","G7p5"],["E3","A2/4"]]}]}
Each note is the string letter followed by the note, e.g. "G2h4", "e0", "E3~". "section" is a label like Intro/Verse/Chorus/Riff/Solo written above the system, or "". Fill in title/artist only if they are printed on the page, otherwise "".`;

function apiKey() {
  return String(process.env.OPENROUTER_API_KEY || '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
}

function models() {
  const custom = String(process.env.OCR_MODELS || '').split(',').map((m) => m.trim()).filter(Boolean);
  return custom.length ? custom : DEFAULT_MODELS;
}

/** Pull the first JSON object out of a model reply (tolerates ```json fences and chatter). */
function extractJson(text) {
  const s = String(text || '').replace(/```(?:json)?/gi, '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(s.slice(start, end + 1)); } catch { return null; }
}

function cleanText(v, max) {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

function toString(raw) {
  const str = String(raw ?? '').trim();
  if (STRINGS.includes(str)) return str;
  if (STRING_ALIASES[str]) return STRING_ALIASES[str];
  if (/^high e$/i.test(str)) return 'e';
  if (/^low e$/i.test(str)) return 'E';
  return '';
}

/** One note: "G2h4" or { string: "G", note: "2h4" }. Returns null if unusable. */
function cleanNote(raw) {
  let str;
  let note;
  if (typeof raw === 'string') {
    const m = raw.replace(/\s+/g, '').match(/^([eBGDAE1-6])[:|-]?(.+)$/);
    if (!m) return null;
    [, str, note] = m;
  } else if (raw && typeof raw === 'object') {
    str = raw.string;
    note = String(raw.note ?? raw.fret ?? '').replace(/\s+/g, '');
  } else {
    return null;
  }
  str = toString(str);
  note = String(note).replace(/^[xX]/, '0');
  if (!str || !/^\d{1,2}/.test(note)) return null;
  return { string: str, note: note.slice(0, 40), section: '' };
}

/** Flatten { systems: [{ section, bars: [[note, ...]] }] } (or a flat { notes }) into notes in play order. */
function cleanNotes(parsed) {
  const out = [];
  const systems = Array.isArray(parsed.systems) ? parsed.systems : [{ section: '', bars: [parsed.notes] }];
  for (const sys of systems) {
    if (!sys || typeof sys !== 'object') continue;
    const section = cleanText(sys.section, 60);
    const bars = Array.isArray(sys.bars) ? sys.bars : [sys.notes];
    const first = out.length;
    for (const bar of bars) {
      if (!Array.isArray(bar)) continue;
      for (const raw of bar) {
        const n = cleanNote(raw);
        if (n && out.length < 2000) out.push(n);
      }
    }
    if (section && out[first]) out[first].section = section;
  }
  return out;
}

async function callModel(model, image, signal) {
  const res = await fetch(OPENROUTER_URL, {
    method: 'POST',
    signal,
    headers: {
      Authorization: `Bearer ${apiKey()}`,
      'Content-Type': 'application/json',
      'X-Title': 'TabVault',
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: 12000,
      reasoning: { max_tokens: REASONING_TOKENS },
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: PROMPT },
          { type: 'image_url', image_url: { url: image } },
        ],
      }],
    }),
  });
  const data = await res.json().catch((err) => {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw err;
    return null;
  });
  if (!res.ok || !data || data.error) {
    const msg = (data && data.error && data.error.message) || `HTTP ${res.status}`;
    throw Object.assign(new Error(msg), { status: res.status });
  }
  const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  const text = Array.isArray(content) ? content.map((c) => c.text || '').join('') : content;
  const parsed = extractJson(text);
  if (!parsed) throw new Error('The model did not return readable JSON');
  return parsed;
}

/** Read the tab in `image` (a data: URL). Tries each model until one works. */
export async function readTabPhoto(body) {
  if (!apiKey()) throw new HttpError(500, 'Server is missing the OPENROUTER_API_KEY environment variable.');
  const image = body && typeof body.image === 'string' ? body.image : '';
  if (!/^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(image)) {
    throw new HttpError(400, 'Expected { image: "data:image/...;base64,..." }');
  }
  if (image.length > MAX_IMAGE_CHARS) throw new HttpError(413, 'Photo is too large — try a smaller image.');

  const errors = [];
  const deadline = Date.now() + TIME_BUDGET_MS;
  for (const model of models()) {
    const left = deadline - Date.now();
    if (left < 5000) break;
    try {
      const parsed = await callModel(model, image, AbortSignal.timeout(left));
      const notes = cleanNotes(parsed);
      if (!notes.length) { errors.push(`${model}: no notes found`); continue; }
      return {
        model,
        title: cleanText(parsed.title, 120),
        artist: cleanText(parsed.artist, 120),
        notes,
      };
    } catch (err) {
      const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
      errors.push(`${model}: ${timedOut ? 'timed out' : String(err.message || err).slice(0, 160)}`);
      if (err.status === 401) break; // bad key — other models won't help
    }
  }
  console.error('[tabvault ocr] all models failed', errors);
  if (errors.some((e) => /no notes found/.test(e))) {
    throw new HttpError(422, 'No tab notes could be read from this photo. Try a sharper, straight-on photo with good light.');
  }
  throw new HttpError(502, `Could not read the photo right now (${errors[errors.length - 1] || 'no model available'}). Please try again in a minute.`);
}
