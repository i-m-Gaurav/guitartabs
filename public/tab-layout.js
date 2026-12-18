/**
 * TabLayout — reads the *geometry* of a guitar tab photo, and merges it with the
 * text a vision model read from the same photo.
 *
 * Vision models are good at reading what is written on each string line, but bad
 * at judging exactly where things are, so notes on different strings drift one
 * step ahead or behind. Here the pixels decide the order instead:
 *
 *   1. analyze(imageData)  finds every tab system (6 string lines), follows each
 *      line across the photo (tilt / perspective tolerant), finds bar lines and
 *      the x-position of every note on every line.
 *   2. merge(layout, systems)  pairs the model's tokens on each line with the
 *      note positions found on that line (sequence alignment, so a missed or
 *      extra glyph doesn't shift the rest), then sorts all notes by their real
 *      x-position.
 *
 * Works in the browser (window.TabLayout) and in Node (module.exports).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TabLayout = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const STRINGS = ['e', 'B', 'G', 'D', 'A', 'E']; // top line → bottom line

  /* =========================================================
   * Image → binary
   * ======================================================= */
  function grayscale(img) {
    const { width: w, height: h, data } = img;
    const g = new Uint8Array(w * h);
    for (let i = 0, j = 0; i < g.length; i += 1, j += 4) g[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
    return g;
  }

  /**
   * Adaptive threshold (Bradley): copes with shadows and uneven light in photos.
   * Also returns `flat`, the grayscale image with the lighting evened out (paper → white).
   */
  function binarize(g, w, h) {
    const W1 = w + 1;
    const integ = new Float64Array(W1 * (h + 1));
    for (let y = 0; y < h; y += 1) {
      let row = 0;
      for (let x = 0; x < w; x += 1) {
        row += g[y * w + x];
        integ[(y + 1) * W1 + x + 1] = integ[y * W1 + x + 1] + row;
      }
    }
    const r = Math.max(8, Math.round(Math.min(w, h) / 45));
    const bin = new Uint8Array(w * h);
    const flat = new Uint8Array(w * h);
    for (let y = 0; y < h; y += 1) {
      const y0 = Math.max(0, y - r);
      const y1 = Math.min(h, y + r + 1);
      for (let x = 0; x < w; x += 1) {
        const x0 = Math.max(0, x - r);
        const x1 = Math.min(w, x + r + 1);
        const sum = integ[y1 * W1 + x1] - integ[y0 * W1 + x1] - integ[y1 * W1 + x0] + integ[y0 * W1 + x0];
        const mean = sum / ((x1 - x0) * (y1 - y0));
        const v = g[y * w + x];
        if (v < mean * 0.86 && v < mean - 12) bin[y * w + x] = 1;
        flat[y * w + x] = Math.min(255, Math.round((255 * v) / Math.max(1, mean * 0.97)));
      }
    }
    return { bin, flat };
  }

  /** Page tilt in degrees: the angle at which dark pixels line up into the sharpest rows. */
  function estimateAngle(bin, w, h) {
    const xs = [];
    const ys = [];
    let dark = 0;
    for (let i = 0; i < bin.length; i += 1) dark += bin[i];
    const every = Math.max(1, Math.floor(dark / 250000));
    let k = 0;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        if (bin[y * w + x] && (k++ % every) === 0) { xs.push(x); ys.push(y); }
      }
    }
    const score = (deg) => {
      const t = Math.tan((deg * Math.PI) / 180);
      const off = Math.ceil(w * Math.abs(t)) + 2;
      const hist = new Float64Array(h + 2 * off);
      for (let i = 0; i < xs.length; i += 1) hist[Math.round(ys[i] - xs[i] * t) + off] += 1;
      let s = 0;
      for (let i = 0; i < hist.length; i += 1) s += hist[i] * hist[i];
      return s;
    };
    let best = 0;
    let bestScore = -1;
    for (let d = -8; d <= 8.001; d += 0.25) {
      const s = score(d);
      if (s > bestScore) { bestScore = s; best = d; }
    }
    const coarse = best;
    for (let d = coarse - 0.25; d <= coarse + 0.251; d += 0.05) {
      const s = score(d);
      if (s > bestScore) { bestScore = s; best = d; }
    }
    return best;
  }

  /** Rotate the binary image so the tab lines are horizontal (nearest neighbour). */
  function rotate(bin, w, h, deg) {
    if (Math.abs(deg) < 0.05) return bin;
    const t = (deg * Math.PI) / 180;
    const c = Math.cos(t);
    const s = Math.sin(t);
    const cx = w / 2;
    const cy = h / 2;
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y += 1) {
      const dy = y - cy;
      for (let x = 0; x < w; x += 1) {
        const dx = x - cx;
        const sx = Math.round(cx + dx * c - dy * s);
        const sy = Math.round(cy + dx * s + dy * c);
        if (sx >= 0 && sx < w && sy >= 0 && sy < h) out[y * w + x] = bin[sy * w + sx];
      }
    }
    return out;
  }

  /** Rotate a grayscale image (bilinear, white outside). */
  function rotateGray(g, w, h, deg) {
    if (Math.abs(deg) < 0.05) return g;
    const t = (deg * Math.PI) / 180;
    const c = Math.cos(t);
    const s = Math.sin(t);
    const cx = w / 2;
    const cy = h / 2;
    const out = new Uint8Array(w * h).fill(255);
    for (let y = 0; y < h; y += 1) {
      const dy = y - cy;
      for (let x = 0; x < w; x += 1) {
        const dx = x - cx;
        out[y * w + x] = sample(g, w, h, cx + dx * c - dy * s, cy + dx * s + dy * c);
      }
    }
    return out;
  }

  /** Bilinear sample of a grayscale image; white outside. */
  function sample(g, w, h, x, y) {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    if (x0 < 0 || y0 < 0 || x0 >= w - 1 || y0 >= h - 1) return 255;
    const fx = x - x0;
    const fy = y - y0;
    const i = y0 * w + x0;
    const top = g[i] + (g[i + 1] - g[i]) * fx;
    const bot = g[i + w] + (g[i + w + 1] - g[i + w]) * fx;
    return Math.round(top + (bot - top) * fy);
  }

  /* =========================================================
   * Finding systems (groups of 6 string lines)
   * ======================================================= */

  /** Horizontal-line candidates inside one vertical strip of the page. */
  function stripBands(bin, w, h, x0, x1) {
    const n = x1 - x0;
    const dens = new Float32Array(h);
    for (let y = 0; y < h; y += 1) {
      let c = 0;
      const row = y * w;
      for (let x = x0; x < x1; x += 1) c += bin[row + x];
      dens[y] = c / n;
    }
    const bands = [];
    let y = 0;
    while (y < h) {
      if (dens[y] < 0.3) { y += 1; continue; }
      let y2 = y;
      let sum = 0;
      let wsum = 0;
      let peak = 0;
      while (y2 < h && dens[y2] >= 0.3) { sum += dens[y2] * y2; wsum += dens[y2]; peak = Math.max(peak, dens[y2]); y2 += 1; }
      bands.push({ y: sum / wsum, thick: y2 - y, peak });
      y = y2;
    }
    return bands;
  }

  /** Six (nearly) equally spaced bands = one tab system as seen in this strip. */
  function stripSystems(bands) {
    const found = [];
    let i = 0;
    while (i < bands.length - 5) {
      let best = null;
      for (let j = i + 1; j <= Math.min(i + 3, bands.length - 1); j += 1) {
        const gap = bands[j].y - bands[i].y;
        if (gap < 6) continue;
        const ys = [bands[i].y, bands[j].y];
        const used = [i, j];
        let err = 0;
        let last = j;
        for (let k = 2; k < 6; k += 1) {
          const want = ys[k - 1] + gap;
          let pick = -1;
          let pickErr = Infinity;
          for (let m = last + 1; m < bands.length && bands[m].y < want + gap * 0.5; m += 1) {
            const e = Math.abs(bands[m].y - want);
            if (e < pickErr) { pickErr = e; pick = m; }
          }
          if (pick < 0 || pickErr > gap * 0.22) { err = Infinity; break; }
          ys.push(bands[pick].y);
          used.push(pick);
          err += pickErr;
          last = pick;
        }
        if (err === Infinity) continue;
        const realGap = (ys[5] - ys[0]) / 5;
        const gaps = ys.slice(1).map((v, k) => v - ys[k]);
        if (gaps.some((g) => Math.abs(g - realGap) > realGap * 0.25)) continue;
        const skipped = used[5] - used[0] - 5;
        const score = err / realGap + skipped * 0.3;
        if (!best || score < best.score) best = { ys, gap: realGap, score, last, thick: used.map((u) => bands[u].thick) };
      }
      if (best) { found.push(best); i = best.last + 1; } else i += 1;
    }
    return found;
  }

  function median(arr) {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  }

  /** Line k's y at column x, by interpolating the per-strip measurements. */
  function lineY(pts, x) {
    if (pts.length === 1) return pts[0].y;
    let i = 0;
    while (i < pts.length - 2 && x > pts[i + 1].x) i += 1;
    const a = pts[i];
    const b = pts[i + 1];
    return a.y + ((b.y - a.y) * (x - a.x)) / (b.x - a.x);
  }

  function findSystems(bin, w, h) {
    const SW = Math.max(100, Math.round(w / 14));
    const strips = [];
    for (let x0 = 0; x0 < w; x0 += SW) {
      const x1 = Math.min(w, x0 + SW);
      if (x1 - x0 < SW / 2) break;
      strips.push({ x0, x1, cx: (x0 + x1) / 2, systems: stripSystems(stripBands(bin, w, h, x0, x1)) });
    }
    // Link the same system across neighbouring strips.
    const chains = [];
    strips.forEach((st, si) => {
      st.systems.forEach((sys) => {
        let best = null;
        let bestD = Infinity;
        chains.forEach((ch) => {
          const lastS = ch.items[ch.items.length - 1];
          if (si - lastS.si > 3 || lastS.si === si) return;
          const d = Math.abs(lastS.sys.ys[0] - sys.ys[0]) + Math.abs(lastS.sys.ys[5] - sys.ys[5]);
          const ratio = sys.gap / lastS.sys.gap;
          if (ratio < 0.8 || ratio > 1.25) return;
          if (d < sys.gap * 1.2 * (si - lastS.si) && d < bestD) { best = ch; bestD = d; }
        });
        if (best) best.items.push({ si, sys });
        else chains.push({ items: [{ si, sys }] });
      });
    });

    const systems = [];
    chains.forEach((ch) => {
      if (ch.items.length < 2 && strips.length > 3) return;
      const gap = median(ch.items.map((it) => it.sys.gap));
      const lines = STRINGS.map((_, k) => ch.items.map((it) => ({ x: strips[it.si].cx, y: it.sys.ys[k] })));
      const thick = median(ch.items.flatMap((it) => it.sys.thick));
      const lt = Math.ceil(thick / 2) + 1;
      // Horizontal extent: where at least 4 of the 6 lines have ink, for a good stretch.
      const support = (x) => {
        let n = 0;
        for (let k = 0; k < 6; k += 1) {
          const yc = Math.round(lineY(lines[k], x));
          for (let dy = -lt; dy <= lt; dy += 1) {
            const yy = yc + dy;
            if (yy >= 0 && yy < h && bin[yy * w + x]) { n += 1; break; }
          }
        }
        return n >= 4;
      };
      const first = strips[ch.items[0].si];
      const last = strips[ch.items[ch.items.length - 1].si];
      const run = Math.max(4, Math.round(gap * 0.5));
      // Dashed ASCII lines have gaps, so "mostly supported over a window" rather than unbroken.
      const scanEdge = (from, to, dir) => {
        const hist = [];
        let sum = 0;
        for (let x = from; dir > 0 ? x <= to : x >= to; x += dir) {
          const v = support(x) ? 1 : 0;
          hist.push(v);
          sum += v;
          if (hist.length > run) sum -= hist[hist.length - 1 - run];
          if (hist.length >= run && sum >= run * 0.35) {
            // edge = first supported column inside this window
            let e = x - dir * (run - 1);
            while (!support(e) && e !== x) e += dir;
            return e;
          }
        }
        return null;
      };
      const xL = scanEdge(Math.max(0, first.x0 - SW), Math.min(w - 1, first.x1 + SW), 1);
      const xR = scanEdge(Math.min(w - 1, last.x1 + SW), Math.max(0, last.x0 - SW), -1);
      if (xL == null || xR == null || xR - xL < gap * 3) return;
      systems.push({ gap, lt, xL, xR, lines, y: lineY(lines[0], (xL + xR) / 2) });
    });
    systems.sort((a, b) => a.y - b.y);
    return systems;
  }

  /* =========================================================
   * Bar lines and notes inside a system
   * ======================================================= */
  function findBars(bin, w, h, sys) {
    const cols = [];
    for (let x = sys.xL; x <= sys.xR; x += 1) {
      const top = Math.round(lineY(sys.lines[0], x));
      const bot = Math.round(lineY(sys.lines[5], x));
      let n = 0;
      for (let y = top; y <= bot; y += 1) {
        const row = y * w;
        if (bin[row + x] || (x > 0 && bin[row + x - 1]) || (x < w - 1 && bin[row + x + 1])) n += 1;
      }
      cols.push(n / (bot - top + 1) >= 0.78);
    }
    const bars = [];
    for (let i = 0; i < cols.length; i += 1) {
      if (!cols[i]) continue;
      let j = i;
      while (j + 1 < cols.length && cols[j + 1]) j += 1;
      if (j - i + 1 <= sys.gap * 0.4) bars.push({ x0: sys.xL + i, x1: sys.xL + j });
      i = j;
    }
    return bars;
  }

  function findNotes(bin, w, h, sys, bars) {
    const hb = Math.round(sys.gap * 0.46);
    const lt = sys.lt;
    const minInk = Math.max(2, Math.round(sys.gap * 0.06));
    const barMask = new Uint8Array(sys.xR - sys.xL + 1);
    bars.forEach((b) => { for (let x = b.x0 - 2; x <= b.x1 + 2; x += 1) if (x >= sys.xL && x <= sys.xR) barMask[x - sys.xL] = 1; });

    const perLine = sys.lines.map((pts) => {
      const runs = [];
      let cur = null;
      for (let x = sys.xL; x <= sys.xR; x += 1) {
        let ink = 0;
        let edge = 0;
        if (!barMask[x - sys.xL]) {
          const yc = Math.round(lineY(pts, x));
          for (let dy = lt + 1; dy <= hb; dy += 1) {
            const a = yc - dy;
            const b = yc + dy;
            if (a >= 0 && bin[a * w + x]) { ink += 1; if (dy >= hb - 1) edge += 1; }
            if (b < h && bin[b * w + x]) { ink += 1; if (dy >= hb - 1) edge += 1; }
          }
        }
        if (ink >= minInk) {
          if (cur && x - cur.x1 <= 1) { cur.x1 = x; cur.ink += ink; cur.edge += edge ? 1 : 0; } else {
            cur = { x0: x, x1: x, ink, edge: edge ? 1 : 0 };
            runs.push(cur);
          }
        }
      }
      return runs;
    });

    // Character width ≈ median width of single glyph runs; glyphs closer than that form one token ("12", "5h7").
    const cw = Math.max(2, median(perLine.flat().map((r) => r.x1 - r.x0 + 1)));

    // ASCII bar lines are "|" characters with gaps between text rows, so they can slip past
    // findBars. A thin glyph at the same x on 4+ lines is a bar line, not a note.
    const thin = (r) => r.x1 - r.x0 + 1 <= Math.max(3, cw * 0.5);
    const near = Math.max(3, sys.gap * 0.3);
    perLine.forEach((runs, k) => runs.forEach((r) => {
      if (!thin(r) || r.bar) return;
      const cx = (r.x0 + r.x1) / 2;
      const hits = perLine.map((rs) => rs.find((q) => thin(q) && Math.abs((q.x0 + q.x1) / 2 - cx) <= near)).filter(Boolean);
      if (hits.length >= 4) {
        hits.forEach((q) => { q.bar = true; });
        bars.push({ x0: Math.min(...hits.map((q) => q.x0)), x1: Math.max(...hits.map((q) => q.x1)) });
      }
    }));
    perLine.forEach((runs, k) => { perLine[k] = runs.filter((r) => !r.bar); });
    bars.sort((a, b) => a.x0 - b.x0);

    // String names ("e|", "B|" …) sit before a bar line right at the start of the system.
    const firstBar = bars[0];
    const labelEnd = firstBar && firstBar.x0 - sys.xL < Math.max(cw * 5, sys.gap * 2) ? firstBar.x0 : -Infinity;
    perLine.forEach((runs, k) => { perLine[k] = runs.filter((r) => r.x1 >= labelEnd); });

    const notes = perLine.map((runs) => {
      const blobs = [];
      runs.forEach((r) => {
        const prev = blobs[blobs.length - 1];
        const barBetween = prev && bars.some((b) => b.x0 > prev.x1 && b.x1 < r.x0);
        if (prev && !barBetween && r.x0 - prev.x1 - 1 < cw * 1.25) {
          prev.x1 = r.x1; prev.ink += r.ink; prev.edge += r.edge;
        } else blobs.push({ ...r });
      });
      return blobs
        .filter((b) => b.ink >= minInk * 3)
        .filter((b) => b.edge / (b.x1 - b.x0 + 1) < 0.4) // too tall to be a fret number (e.g. the "TAB" clef)
        .map((b) => ({ x0: b.x0, x1: b.x1, x: (b.x0 + b.x1) / 2, ink: b.ink }));
    });
    return { notes, cw };
  }

  /**
   * Analyse an ImageData-like { width, height, data (RGBA) }.
   * Returns { angle, width, height, systems: [{ xL, xR, gap, cw, lines, bars, notes }] }
   * in the coordinates of the de-rotated image, plus `image` (the de-rotated, evenly lit
   * grayscale page, used by buildSheet). `image` is non-enumerable so JSON stays small.
   */
  function analyze(img) {
    const { width: w, height: h } = img;
    const { bin: bin0, flat } = binarize(grayscale(img), w, h);
    const angle = estimateAngle(bin0, w, h);
    const bin = rotate(bin0, w, h, angle);
    const systems = findSystems(bin, w, h).map((sys) => {
      const bars = findBars(bin, w, h, sys);
      const { notes, cw } = findNotes(bin, w, h, sys, bars);
      return { ...sys, bars, notes, cw };
    });
    const layout = { angle, width: w, height: h, systems };
    Object.defineProperty(layout, 'image', { value: { width: w, height: h, gray: rotateGray(flat, w, h, angle) }, enumerable: false });
    return layout;
  }

  /* =========================================================
   * Strip sheet: every string line straightened into its own labelled strip
   * ======================================================= */
  // 5×7 bitmap glyphs for the strip labels (so this works without a canvas).
  const FONT = {
    0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
    1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
    2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
    3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
    4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
    5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
    6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
    7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
    8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
    9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
    e: ['00000', '00000', '01110', '10001', '11111', '10000', '01110'],
    B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
    G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
    D: ['11100', '10010', '10001', '10001', '10001', '10010', '11100'],
    A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
    E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
    '*': ['00000', '00100', '10101', '01110', '10101', '00100', '00000'],
  };

  function drawText(px, W, text, x, y, scale) {
    let cx = x;
    for (const ch of text) {
      const rows = FONT[ch];
      if (rows) {
        rows.forEach((row, ry) => {
          for (let rx = 0; rx < 5; rx += 1) {
            if (row[rx] !== '1') continue;
            for (let yy = 0; yy < scale; yy += 1) {
              for (let xx = 0; xx < scale; xx += 1) px[(y + ry * scale + yy) * W + cx + rx * scale + xx] = 0;
            }
          }
        });
      }
      cx += 6 * scale;
    }
  }

  /**
   * Build one grayscale image that shows each string line of each system as its own
   * straightened strip, labelled "1e", "1B" … "2E"; "1*" is the area above system 1
   * (section names), "0*" the top of the page (title). Returns { width, height, gray }.
   */
  function buildSheet(layout, opts = {}) {
    const img = layout.image;
    const systems = layout.systems;
    if (!img || !systems.length) return null;
    const maxW = opts.maxWidth || 2000;
    const margin = 96;
    const gapMed = median(systems.map((s) => s.gap));
    const widest = Math.max(...systems.map((s) => s.xR - s.xL));
    // Aim for ~46 px between lines, within the width limit.
    let scale = Math.min(46 / gapMed, (maxW - margin - 16) / widest, 3);
    // Keep very long pages to a height a vision model still reads well.
    const maxH = opts.maxHeight || 3600;
    const estH = systems.length * gapMed * 7.4 * scale + gapMed * 4 * scale;
    if (estH > maxH) scale *= maxH / estH;
    scale = Math.max(scale, 0.4);
    const W = Math.round(Math.min(maxW, margin + widest * scale + 16));
    const stripH = Math.round(gapMed * scale);
    const aboveH = Math.round(gapMed * scale * 1.15);
    const pad = 6;
    const glyph = Math.max(2, Math.min(4, Math.floor(stripH / 11)));

    // Page header: everything above the first system, scaled to fit.
    const firstTop = Math.max(0, Math.min(...systems[0].lines[0].map((p) => p.y)) - systems[0].gap * 1.7);
    const headerSrcH = Math.min(firstTop, gapMed * 8);
    const headerScale = headerSrcH > 4 ? Math.min((W - margin - 16) / img.width, (gapMed * scale * 4) / headerSrcH) : 0;
    const headerH = headerScale ? Math.round(headerSrcH * headerScale) : 0;

    const rows = [];
    let H = pad;
    if (headerH) { rows.push({ label: '0*', kind: 'header', y: H, h: headerH }); H += headerH + pad * 3; }
    systems.forEach((sys, si) => {
      rows.push({ label: `${si + 1}*`, kind: 'above', si, y: H, h: aboveH });
      H += aboveH + pad;
      STRINGS.forEach((name, k) => { rows.push({ label: `${si + 1}${name}`, kind: 'line', si, k, y: H, h: stripH }); H += stripH + pad; });
      H += pad * 3;
    });

    const gray = new Uint8Array(W * H).fill(255);
    rows.forEach((row) => {
      if (row.kind === 'header') {
        const x0 = 0;
        const y0 = firstTop - headerSrcH;
        for (let v = 0; v < row.h; v += 1) {
          for (let u = 0; u < W - margin; u += 1) {
            gray[(row.y + v) * W + margin + u] = sample(img.gray, img.width, img.height, x0 + u / headerScale, y0 + v / headerScale);
          }
        }
      } else {
        const sys = systems[row.si];
        const pts = sys.lines[row.kind === 'line' ? row.k : 0];
        const center = row.kind === 'line' ? 0 : -sys.gap * 1.1;
        // Section names are usually written left of where the lines start.
        const xStart = row.kind === 'line' ? sys.xL - 4 / scale : Math.max(0, sys.xL - sys.gap * 4);
        const span = Math.min(W - margin - 8, Math.round((sys.xR - xStart) * scale) + 8);
        for (let u = 0; u < span; u += 1) {
          const x = xStart + u / scale;
          const yc = lineY(pts, x) + center;
          for (let v = 0; v < row.h; v += 1) {
            gray[(row.y + v) * W + margin + u] = sample(img.gray, img.width, img.height, x, yc + (v - row.h / 2) / scale);
          }
        }
      }
      // label + separator
      drawText(gray, W, row.label, 8, row.y + Math.max(0, Math.round((row.h - 7 * glyph) / 2)), glyph);
      for (let v = 0; v < row.h; v += 1) gray[(row.y + v) * W + margin - 10] = 150;
    });
    return { width: W, height: H, gray, rows: rows.map(({ label, kind, si, k }) => ({ label, kind, si, k })) };
  }

  /* =========================================================
   * Merging with the model's text
   * ======================================================= */
  const TOKEN_RE = /(\d{1,2}|[xX])((?:[hpbr/\\~]\d{0,2})*)/g;

  /** Tokens on one ASCII tab line, with their character column. */
  function tokenize(content) {
    const out = [];
    const s = String(content || '');
    let m;
    TOKEN_RE.lastIndex = 0;
    while ((m = TOKEN_RE.exec(s))) {
      const text = (m[1].toLowerCase() === 'x' ? '0' : m[1]) + (m[2] || '');
      out.push({ text, col: m.index, len: m[0].length });
    }
    return out;
  }

  /** Monotonic alignment of two sequences. cost(i, j) for a pair; skip costs for leaving one out. */
  function align(n, m, cost, skipA, skipB) {
    const D = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
    const P = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1));
    for (let i = 1; i <= n; i += 1) { D[i][0] = D[i - 1][0] + skipA(i - 1); P[i][0] = 1; }
    for (let j = 1; j <= m; j += 1) { D[0][j] = D[0][j - 1] + skipB(j - 1); P[0][j] = 2; }
    for (let i = 1; i <= n; i += 1) {
      for (let j = 1; j <= m; j += 1) {
        let best = D[i - 1][j - 1] + cost(i - 1, j - 1);
        let p = 0;
        const a = D[i - 1][j] + skipA(i - 1);
        if (a < best) { best = a; p = 1; }
        const b = D[i][j - 1] + skipB(j - 1);
        if (b < best) { best = b; p = 2; }
        D[i][j] = best;
        P[i][j] = p;
      }
    }
    const pairs = [];
    let i = n;
    let j = m;
    while (i > 0 || j > 0) {
      const p = P[i][j];
      if (i > 0 && j > 0 && p === 0) { pairs.push([i - 1, j - 1]); i -= 1; j -= 1; } else if (i > 0 && (j === 0 || p === 1)) i -= 1; else j -= 1;
    }
    return { cost: D[n][m], pairs: pairs.reverse() };
  }

  /** Least-squares fit x = a*col + b. */
  function fitLine(pts) {
    if (pts.length < 2) return null;
    let sx = 0; let sy = 0; let sxx = 0; let sxy = 0;
    pts.forEach(([c, x]) => { sx += c; sy += x; sxx += c * c; sxy += c * x; });
    const n = pts.length;
    const den = n * sxx - sx * sx;
    if (Math.abs(den) < 1e-9) return null;
    const a = (n * sxy - sx * sy) / den;
    return a > 0 ? { a, b: (sy - a * sx) / n } : null;
  }

  /** Place one model system's tokens on a detected system. Returns [{ k, token, x }]. */
  function placeOnSystem(ms, ds, strips) {
    const span = Math.max(1, ds.xR - ds.xL);
    const len = Math.max(1, ms.len);
    const widthCost = (tok, blob) => {
      const expect = ds.cw * (tok.len * 1.45 - 0.45);
      return Math.min(0.6, 0.35 * Math.abs(Math.log((blob.x1 - blob.x0 + 1) / Math.max(1, expect))));
    };
    // Order is the strong signal (each line is read left → right); position only breaks ties,
    // so a match always costs less than skipping a token and a glyph (max 0.5 + 0.6 < 1.2 + 0.6).
    const run = (predict, posW) => ms.tokens.map((toks, k) => {
      const blobs = ds.notes[k] || [];
      const res = align(toks.length, blobs.length,
        (i, j) => Math.min(0.5, posW * Math.abs(predict(toks[i].col) - blobs[j].x0) / span) + widthCost(toks[i], blobs[j]),
        () => 1.2,
        () => 0.6);
      return res.pairs.map(([i, j]) => ({ k, i, x: blobs[j].x0, x1: blobs[j].x1 }));
    });

    // Pass 1: model columns scaled to the system width. Pass 2: refit the scale from the matches.
    let matches = run((c) => ds.xL + (c / len) * span, 1.5).flat();
    // (In strip mode the model's text has no layout, so its "columns" only give the order.)
    const fit = strips ? null : fitLine(matches.map((mt) => [ms.tokens[mt.k][mt.i].col, mt.x]));
    if (fit) matches = run((c) => fit.a * c + fit.b, 3).flat();

    // Tokens that found no glyph: interpolate between matched neighbours (by model column).
    const known = matches.map((mt) => [ms.tokens[mt.k][mt.i].col, mt.x]).sort((p, q) => p[0] - q[0]);
    const fit2 = strips ? null : fitLine(known) || fit;
    const interp = (c) => {
      let lo = null; let hi = null;
      known.forEach((p) => { if (p[0] <= c) lo = p; if (p[0] >= c && !hi) hi = p; });
      if (lo && hi && hi[0] !== lo[0]) return lo[1] + ((hi[1] - lo[1]) * (c - lo[0])) / (hi[0] - lo[0]);
      if (lo && hi) return lo[1];
      return fit2 ? fit2.a * c + fit2.b : ds.xL + (c / len) * span;
    };
    const byKey = new Map(matches.map((mt) => [`${mt.k}:${mt.i}`, mt]));
    const placed = [];
    ms.tokens.forEach((toks, k) => toks.forEach((t, i) => {
      const mt = byKey.get(`${k}:${i}`);
      if (mt) placed.push({ k, token: t, x: mt.x, x1: mt.x1 });
      else {
        const x = interp(t.col);
        placed.push({ k, token: t, x, x1: x + ds.cw * t.len, guessed: true });
      }
    }));
    return { placed, matched: matches.length };
  }

  /**
   * Sort by x. Notes whose horizontal extents overlap are stacked in one column
   * (ASCII tabs left-align them, printed tabs centre them) and are played low string → high.
   */
  function orderPlaced(placed) {
    const sorted = [...placed].sort((a, b) => a.x - b.x);
    const out = [];
    let group = [];
    let end = -Infinity;
    const flush = () => { group.sort((a, b) => b.k - a.k); out.push(...group); group = []; };
    sorted.forEach((p) => {
      if (group.length && p.x >= end) flush();
      group.push(p);
      end = group.length === 1 ? p.x1 : Math.max(end, p.x1);
    });
    flush();
    return out;
  }

  /** Pair model systems with detected systems (same order, allowing misses on either side). */
  function pairSystems(msys, dsys) {
    const cost = (i, j) => {
      let diff = 0; let tot = 0;
      for (let k = 0; k < 6; k += 1) {
        const a = msys[i].tokens[k].length;
        const b = (dsys[j].notes[k] || []).length;
        diff += Math.abs(a - b); tot += a + b;
      }
      return tot ? diff / tot : 0;
    };
    const res = align(msys.length, dsys.length, cost, () => 0.6, () => 0.6);
    const map = new Array(msys.length).fill(null);
    res.pairs.forEach(([i, j]) => { if (cost(i, j) < 0.5) map[i] = dsys[j]; });
    return map;
  }

  /**
   * Merge model text with the layout.
   *   systems: [{ section, lines: [6 strings, top line (e) → bottom (E)] }]
   *   layout:  result of analyze(), or null
   *   opts.strips: the text was read from buildSheet(), so systems[i] is layout.systems[i]
   * Returns { notes: [{ string, note, section }], placedSystems, totalSystems }
   */
  function merge(layout, systems, opts = {}) {
    const dsys = layout && layout.systems ? layout.systems : [];
    const all = (systems || []).map((s, i) => {
      const lines = STRINGS.map((_, k) => String((s.lines && s.lines[k]) || ''));
      return { i, section: s.section || '', tokens: lines.map(tokenize), len: Math.max(1, ...lines.map((l) => l.length)) };
    });
    const msys = all.filter((s) => s.tokens.some((t) => t.length));
    const map = opts.strips ? msys.map((s) => dsys[s.i] || null) : pairSystems(msys, dsys);
    const notes = [];
    let placedSystems = 0;
    msys.forEach((ms, i) => {
      let ordered;
      const ds = map[i];
      if (ds) {
        ordered = orderPlaced(placeOnSystem(ms, ds, !!opts.strips).placed);
        placedSystems += 1;
      } else {
        // No geometry for this system: fall back to the model's own character columns.
        const placed = [];
        ms.tokens.forEach((toks, k) => toks.forEach((t) => placed.push({ k, token: t, x: t.col, x1: t.col + t.len })));
        ordered = orderPlaced(placed);
      }
      ordered.forEach((p, n) => notes.push({ string: STRINGS[p.k], note: p.token.text, section: n === 0 ? ms.section : '' }));
    });
    return { notes, placedSystems, totalSystems: msys.length };
  }

  return { analyze, buildSheet, merge, tokenize, STRINGS };
});
