/**
 * TabVault photo → tab OCR, used by app/api/ocr/route.js.
 *
 * The vision model is only asked to *copy* the tab as plain ASCII, string line by
 * string line — that is what these models do reliably. Working out the playing
 * order across strings needs exact positions, which models are bad at, so the
 * browser does it from the photo's pixels (public/tab-layout.js) and merges the
 * two. This module returns:
 *   systems: [{ section, lines: [e, B, G, D, A, E] }]  — the model's text per string line
 *   notes:   [{ string, note, section }]             — fallback order from the text alone
 *
 * Configuration (environment variables, server only):
 *   OPENROUTER_API_KEY  (required) https://openrouter.ai/keys
 *   OCR_MODELS          (optional) comma-separated model ids to try in order
 */

import { HttpError } from './songs';
import TabLayout from '../public/tab-layout.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
// Tried in order. Nemotron is the most reliable free vision model; the Gemma
// models are often rate-limited upstream, but fail fast (HTTP 429) when they are.
const DEFAULT_MODELS = [
  'nvidia/nemotron-3.5-super-vl:free',
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
];
const REASONING_TOKENS = 2000;            // a little "thinking" helps it not skip notes; more is slow
const TIME_BUDGET_MS = 100_000;           // keep under the route's maxDuration
const MAX_IMAGE_CHARS = 4 * 1024 * 1024;  // base64 data URL (request bodies are capped at 4 MB)
const MAX_SYSTEMS = 60;

const PROMPT = `Transcribe this photo of guitar tablature (TAB) into plain-text ASCII tab.

Rules:
- A TAB system is six horizontal string lines. Write each system as exactly six lines, top line first, labelled e| B| G| D| A| E| - the top line is always e and the bottom line always E, even if the page labels them differently or uses another tuning.
- Copy each string line completely, from left to right: every fret number, with any technique symbols written next to it (h p / \\ b r ~, for example 2h4, 7p5, 5/7, 5b7, 3~). Write x for a muted note. Use "-" for empty line and "|" for bar lines.
- Keep the horizontal layout: numbers stacked in the same column in the photo go in the same character column, and leave roughly as many dashes between numbers as there is space between them in the photo.
- Write the systems in order, from the top of the page to the bottom. Never skip a system or a note, and never invent notes.
- If a label such as Intro, Verse, Chorus, Riff or Solo is written above a system, put it on its own line before that system in square brackets, e.g. [Intro]
- If the song title or artist is printed on the page, make the first line: TITLE: <title> | ARTIST: <artist>
- Ignore rhythm marks, finger numbers, chord diagrams, standard music notation and lyrics.
Output only the tab text - no explanation and no markdown fences.`;

// Used when the browser found the tab lines and sends a "strip sheet" (see buildSheet in
// public/tab-layout.js): every string line straightened into its own labelled strip.
const STRIPS_PROMPT = `This image is a guitar tab that has been cut into labelled horizontal strips. Each strip shows ONE string line of the tab, straightened.
The label at the left of each strip says which system and string it is: "3B" = system 3, B string ("e" is the high e string, "E" the low E string). Strips labelled with a star show the area just above a system (for example "3*"), and "0*" shows the top of the page.

For every strip, write one line: its label, a colon, then every fret number written on that strip from left to right, separated by spaces. Keep technique symbols attached to their number exactly as written: h p / \\ b r ~ (for example 2h4 7p5 5/7 7\\5 5b7 3~). Write x for a muted note. Ignore the line itself, dashes and "|" bar lines. Never skip a number and never invent one. If a strip has no numbers, write only the label and the colon.
For a star strip: write the section name if one is written there (Intro, Verse, Chorus, Riff, Solo…), otherwise nothing. For "0*", write TITLE: <title> | ARTIST: <artist> if a song title or artist is printed there, otherwise nothing.
Output only these lines, one per strip, in the same order as the strips. Example:
0*: TITLE: Wish You Were Here | ARTIST: Pink Floyd
1*: Intro
1e: 0 3 0
1B: 3 3
1G: 2h4 0
1D: 2
1A:
1E: 3 0
2*:
2e: 12~`;

function apiKey() {
  return String(process.env.OPENROUTER_API_KEY || '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
}

function models() {
  const custom = String(process.env.OCR_MODELS || '').split(',').map((m) => m.trim()).filter(Boolean);
  return custom.length ? custom : DEFAULT_MODELS;
}

function cleanText(v, max) {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

/** "e|--3--5--|" → "--3--5--|" (the line without its string label), or null if it isn't a tab line. */
function tabLineContent(line) {
  const m = line.match(/^\s*(?:[A-Ga-g][#b]?\d?\s*)?[|:]?(.*)$/);
  const body = m ? m[1] : line;
  const dashes = (body.match(/-/g) || []).length;
  if (dashes < 3) return null;
  const tabChars = (body.match(/[-|0-9hpbrxX/\\~\s]/g) || []).length;
  return tabChars / Math.max(1, body.length) >= 0.85 ? body.replace(/\s+$/, '') : null;
}

/** Parse the model's ASCII tab into { title, artist, systems }. */
export function parseAsciiTab(text) {
  const lines = String(text || '').replace(/```[a-z]*\n?/gi, '').split(/\r?\n/);
  let title = '';
  let artist = '';
  const systems = [];
  let block = [];
  let pendingSection = '';

  const flush = () => {
    for (let i = 0; i + 6 <= block.length && systems.length < MAX_SYSTEMS; i += 6) {
      systems.push({ section: i === 0 ? pendingSection : '', lines: block.slice(i, i + 6).map((l) => l.slice(0, 400)) });
    }
    if (block.length) pendingSection = '';
    block = [];
  };

  for (const raw of lines) {
    const line = raw.replace(/\t/g, '    ');
    const content = tabLineContent(line);
    if (content != null) { block.push(content); continue; }
    flush();
    const t = line.trim();
    if (!t) continue;
    const tm = t.match(/^TITLE:\s*(.*?)\s*(?:\|\s*ARTIST:\s*(.*))?$/i);
    if (tm) { title = cleanText(tm[1], 120); artist = cleanText(tm[2] || '', 120); continue; }
    const sm = t.match(/^\[(.{1,40})\]$/)
      || t.match(/^((?:intro|verse|pre-?chorus|chorus|bridge|riff|solo|outro|interlude|part|section|break|lick|main)\b.{0,25})$/i);
    if (sm) pendingSection = cleanText(sm[1].replace(/:$/, ''), 60);
  }
  flush();
  return { title, artist, systems };
}

/** Parse the strip-sheet answer ("1e: 0 3 2h4", "1*: Intro", "0*: TITLE: …") into { title, artist, systems }. */
export function parseStrips(text, count) {
  const n = Math.max(0, Math.min(MAX_SYSTEMS, count | 0));
  const systems = Array.from({ length: n }, () => ({ section: '', lines: ['', '', '', '', '', ''] }));
  let title = '';
  let artist = '';
  const seen = Array.from({ length: n }, () => 0);
  for (const raw of String(text || '').split(/\r?\n/)) {
    const m = raw.replace(/\*\*/g, '').match(/^\s*(\d{1,2})\s*([eEbBgGdDaA*])\s*[:.)]\s*(.*)$/);
    if (!m) continue;
    const si = Number(m[1]);
    const rest = m[3].trim();
    if (m[2] === '*') {
      if (si === 0) {
        const tm = rest.match(/TITLE:\s*(.*?)\s*(?:\|\s*ARTIST:\s*(.*))?$/i);
        if (tm) { title = cleanText(tm[1], 120); artist = cleanText(tm[2] || '', 120); }
      } else if (systems[si - 1] && rest && !/^(none|nothing|-+)$/i.test(rest)) {
        systems[si - 1].section = cleanText(rest.replace(/^\[|\]$/g, ''), 60);
      }
      continue;
    }
    const sys = systems[si - 1];
    if (!sys) continue;
    // "e" is the top line and "E" the bottom one; other letters are case-insensitive.
    const letter = m[2] === 'e' || m[2] === 'E' ? m[2] : m[2].toUpperCase();
    let k = ['e', 'B', 'G', 'D', 'A', 'E'].indexOf(letter);
    if (k < 0) k = seen[si - 1];
    if (k === 5 && letter === 'E' && seen[si - 1] === 0) k = 0; // model upper-cased the first "e"
    sys.lines[k] = rest.slice(0, 400);
    seen[si - 1] = k + 1;
  }
  return { title, artist, systems };
}

async function callModel(model, image, signal, prompt = PROMPT) {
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
          { type: 'text', text: prompt },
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
  return Array.isArray(content) ? content.map((c) => c.text || '').join('') : String(content || '');
}

/** Read the tab in `image` (a data: URL). Tries each model until one works. */
export async function readTabPhoto(body) {
  if (!apiKey()) throw new HttpError(500, 'Server is missing the OPENROUTER_API_KEY environment variable.');
  const image = body && typeof body.image === 'string' ? body.image : '';
  if (!/^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(image)) {
    throw new HttpError(400, 'Expected { image: "data:image/...;base64,..." }');
  }
  if (image.length > MAX_IMAGE_CHARS) throw new HttpError(413, 'Photo is too large — try a smaller image.');
  const stripCount = body.mode === 'strips' ? Math.min(MAX_SYSTEMS, Math.max(0, Number(body.systems) | 0)) : 0;

  const errors = [];
  const deadline = Date.now() + TIME_BUDGET_MS;
  for (const model of models()) {
    const left = deadline - Date.now();
    if (left < 5000) break;
    try {
      const text = await callModel(model, image, AbortSignal.timeout(left), stripCount ? STRIPS_PROMPT : PROMPT);
      const { title, artist, systems } = stripCount ? parseStrips(text, stripCount) : parseAsciiTab(text);
      const { notes } = TabLayout.merge(null, systems);
      if (!notes.length) { errors.push(`${model}: no notes found`); continue; }
      return { model, mode: stripCount ? 'strips' : 'page', title, artist, systems, notes, text: text.slice(0, 20000) };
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
