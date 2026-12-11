'use strict';

// Takes the "1st Edition" stamp off a Pokémon TCG API scan.
//
// The API has one picture per card, and for the Wizards sets that had a 1st Edition
// print run (Base Set, Jungle, Fossil, Team Rocket, Gym, Neo) that picture is nearly
// always the 1st Edition copy. An Unlimited card listed with it looks like the wrong
// card, so for those we find the stamp and paint over it with the card around it.
//
// The stamp sits in one of three places: below the art on the left (Pokémon), at the
// bottom left of the text box (Trainers), or top right (Energy). We look in all three
// by matching a cut-out of a real stamp (assets/img/first-edition-stamp.png), then
// fill the stamp's own ink, and a little around it, from the surrounding pixels.
// Scans with no stamp (or a poor match) come back unchanged.

const path = require('path');
const sharp = require('sharp');

// Sets whose API scans carry the stamp, by the set id in the scan path ("base2/1").
const STAMPED_SETS = new Set(['base1', 'base2', 'base3', 'base5', 'gym1', 'gym2', 'neo1', 'neo2', 'neo3', 'neo4']);

/** True when this scan's picture shows a 1st Edition stamp that a card of `variant` shouldn't. */
function needsUnstamp(scan, variant) {
  return STAMPED_SETS.has(String(scan || '').split('/')[0]) && variant !== '1st Edition';
}

const TEMPLATE_FILE = path.join(__dirname, '..', 'assets', 'img', 'first-edition-stamp.png');
const BASE_W = 600; // the template was cut from a 600px-wide scan
const SCALES = [0.85, 0.92, 1, 1.08, 1.16];
const MIN_SCORE = 0.6;
// Where to look, as fractions of the card: [x0, y0, x1, y1] for the stamp's top-left corner.
const ZONES = [
  [0.0, 0.47, 0.22, 0.64], // Pokémon: under the art, left
  [0.03, 0.82, 0.32, 0.96], // Trainer: bottom of the text box, left
  [0.7, 0.01, 0.95, 0.16], // Energy: top right
];

let templateJob = null;
function loadTemplate() {
  if (!templateJob) {
    templateJob = sharp(TEMPLATE_FILE)
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true })
      .then(({ data, info }) => ({ data, w: info.width, h: info.height, ch: info.channels }));
  }
  return templateJob;
}

/** Greyscale template resized to (w, h), as a Float64Array. */
async function templateAt(w, h) {
  const { data, info } = await sharp(TEMPLATE_FILE).greyscale().resize(w, h, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  const out = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = data[i * info.channels];
  return out;
}

/**
 * Best normalised cross-correlation of template `t` (tw x th) in grey image `g` (gw wide)
 * over top-left positions x0..x1, y0..y1. Returns { score, x, y }.
 */
function bestMatch(g, gw, gh, t, tw, th, x0, y0, x1, y1) {
  const n = tw * th;
  let tMean = 0;
  for (let i = 0; i < n; i++) tMean += t[i];
  tMean /= n;
  const tz = new Float64Array(n);
  let tVar = 0;
  for (let i = 0; i < n; i++) {
    tz[i] = t[i] - tMean;
    tVar += tz[i] * tz[i];
  }
  let best = { score: -1, x: 0, y: 0 };
  if (tVar === 0) return best;
  x1 = Math.min(x1, gw - tw);
  y1 = Math.min(y1, gh - th);
  for (let y = Math.max(0, y0); y <= y1; y++) {
    for (let x = Math.max(0, x0); x <= x1; x++) {
      let sum = 0;
      let sum2 = 0;
      let cross = 0;
      for (let j = 0; j < th; j++) {
        const row = (y + j) * gw + x;
        const trow = j * tw;
        for (let i = 0; i < tw; i++) {
          const v = g[row + i];
          sum += v;
          sum2 += v * v;
          cross += v * tz[trow + i];
        }
      }
      const varI = sum2 - (sum * sum) / n;
      if (varI <= 1e-6) continue;
      const score = cross / Math.sqrt(varI * tVar);
      if (score > best.score) best = { score, x, y };
    }
  }
  return best;
}

/** Greyscale copy of an RGB(A) raw buffer, shrunk by an integer `step` (box average). */
function greyDown(data, w, h, ch, step) {
  const gw = Math.floor(w / step);
  const gh = Math.floor(h / step);
  const g = new Float64Array(gw * gh);
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      let s = 0;
      for (let j = 0; j < step; j++) {
        for (let i = 0; i < step; i++) {
          const p = ((y * step + j) * w + x * step + i) * ch;
          s += 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        }
      }
      g[y * gw + x] = s / (step * step);
    }
  }
  return { g, gw, gh };
}

/**
 * Finds the stamp in a raw RGB(A) image. Returns { score, x, y, w, h } in image pixels
 * (the template's box at the best scale), or null when nothing matches well enough.
 */
async function findStamp(data, w, h, ch) {
  const tpl = await loadTemplate();
  const unit = w / BASE_W; // template pixels -> image pixels
  // Coarse pass on a half-size grey copy, then a fine pass around the best spot.
  const step = w >= 400 ? 2 : 1;
  const coarse = greyDown(data, w, h, ch, step);
  let best = null;
  for (const s of SCALES) {
    const tw = Math.max(8, Math.round((tpl.w * s * unit) / step));
    const th = Math.max(6, Math.round((tpl.h * s * unit) / step));
    const t = await templateAt(tw, th);
    for (const [fx0, fy0, fx1, fy1] of ZONES) {
      const m = bestMatch(
        coarse.g, coarse.gw, coarse.gh, t, tw, th,
        Math.floor((fx0 * w) / step), Math.floor((fy0 * h) / step),
        Math.ceil((fx1 * w) / step), Math.ceil((fy1 * h) / step)
      );
      if (!best || m.score > best.score) best = { ...m, s };
    }
  }
  if (!best || best.score < MIN_SCORE - 0.1) return null;

  const fine = step === 1 ? coarse : greyDown(data, w, h, ch, 1);
  const tw = Math.round(tpl.w * best.s * unit);
  const th = Math.round(tpl.h * best.s * unit);
  const t = await templateAt(tw, th);
  const r = step + 1;
  const m = bestMatch(fine.g, fine.gw, fine.gh, t, tw, th, best.x * step - r, best.y * step - r, best.x * step + r, best.y * step + r);
  if (m.score < MIN_SCORE) return null;
  return { score: m.score, x: m.x, y: m.y, w: tw, h: th, template: t };
}

/**
 * Paints over the stamp found by findStamp(), in place: every pixel of the stamp's ink
 * (and a couple of pixels around it, for the soft edge) is filled in from the outside
 * inwards with the average of its already-good neighbours, then lightly smoothed, with
 * a touch of grain so the patch doesn't look flatter than the card around it.
 */
function paintOver(data, w, h, ch, found) {
  const { x: ox, y: oy, w: tw, h: th, template: t } = found;
  // Ink = template pixels clearly darker than the template's own background.
  const sorted = Array.from(t).sort((a, b) => a - b);
  const bg = sorted[Math.floor(sorted.length * 0.75)];
  const inkLevel = bg - Math.max(25, (bg - sorted[Math.floor(sorted.length * 0.05)]) * 0.25);
  const grow = Math.max(2, Math.round(tw / 13));
  const pad = grow + 1;
  const bx0 = Math.max(0, ox - pad);
  const by0 = Math.max(0, oy - pad);
  const bx1 = Math.min(w - 1, ox + tw + pad);
  const by1 = Math.min(h - 1, oy + th + pad);
  const bw = bx1 - bx0 + 1;
  const bh = by1 - by0 + 1;
  const mask = new Uint8Array(bw * bh);
  for (let j = 0; j < th; j++) {
    for (let i = 0; i < tw; i++) {
      if (t[j * tw + i] > inkLevel) continue;
      for (let dy = -grow; dy <= grow; dy++) {
        for (let dx = -grow; dx <= grow; dx++) {
          if (dx * dx + dy * dy > grow * grow + 1) continue;
          const mx = ox + i + dx - bx0;
          const my = oy + j + dy - by0;
          if (mx >= 0 && my >= 0 && mx < bw && my < bh) mask[my * bw + mx] = 1;
        }
      }
    }
  }

  // Grain of the untouched pixels around the stamp, per channel: the median step between
  // neighbouring pixels, so the card's edges and frame lines nearby don't inflate it.
  const steps = [[], [], []];
  for (let my = 0; my < bh; my++) {
    for (let mx = 0; mx + 1 < bw; mx++) {
      if (mask[my * bw + mx] || mask[my * bw + mx + 1]) continue;
      const p = ((by0 + my) * w + bx0 + mx) * ch;
      for (let c = 0; c < 3; c++) steps[c].push(Math.abs(data[p + c] - data[p + ch + c]));
    }
  }
  const grain = steps.map((s) => {
    if (!s.length) return 0;
    s.sort((a, b) => a - b);
    return Math.min(8, s[Math.floor(s.length / 2)] * 1.05); // |a-b| median ~0.95 sd for noise
  });

  // The card's own background here is the most common colour around the stamp. Pixels
  // far from it (the border, the art frame, a text line, the strip under a Trainer's
  // text box) are left out of the fill, or they'd be smeared across the patch.
  const around = [[], [], []];
  for (let my = 0; my < bh; my++) {
    for (let mx = 0; mx < bw; mx++) {
      if (mask[my * bw + mx]) continue;
      const p = ((by0 + my) * w + bx0 + mx) * ch;
      for (let c = 0; c < 3; c++) around[c].push(data[p + c]);
    }
  }
  const usual = around.map((v) => (v.length ? v.sort((a, b) => a - b)[Math.floor(v.length / 2)] : 0));
  const tolerance = Math.max(45, 4 * (grain[0] + grain[1] + grain[2]));
  const odd = new Uint8Array(bw * bh);
  for (let my = 0; my < bh; my++) {
    for (let mx = 0; mx < bw; mx++) {
      if (mask[my * bw + mx]) continue;
      const p = ((by0 + my) * w + bx0 + mx) * ch;
      const d = Math.abs(data[p] - usual[0]) + Math.abs(data[p + 1] - usual[1]) + Math.abs(data[p + 2] - usual[2]);
      if (d > tolerance) odd[my * bw + mx] = 1;
    }
  }

  // Fill from the outside in, from background-looking neighbours only (any neighbour at
  // all if a spot is walled in by odd pixels).
  const todo = mask.slice();
  let left = todo.reduce((a, b) => a + b, 0);
  let strict = true;
  while (left > 0) {
    const fills = [];
    for (let my = 0; my < bh; my++) {
      for (let mx = 0; mx < bw; mx++) {
        if (!todo[my * bw + mx]) continue;
        const acc = [0, 0, 0];
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = mx + dx;
            const ny = my + dy;
            if (nx < 0 || ny < 0 || nx >= bw || ny >= bh || todo[ny * bw + nx]) continue;
            if (strict && odd[ny * bw + nx]) continue;
            const wgt = dx && dy ? 0.7 : 1;
            const p = ((by0 + ny) * w + bx0 + nx) * ch;
            for (let c = 0; c < 3; c++) acc[c] += data[p + c] * wgt;
            n += wgt;
          }
        }
        if (n >= 1) fills.push([mx, my, acc.map((v) => v / n)]);
      }
    }
    if (!fills.length) {
      if (!strict) break;
      strict = false;
      continue;
    }
    for (const [mx, my, rgb] of fills) {
      const p = ((by0 + my) * w + bx0 + mx) * ch;
      for (let c = 0; c < 3; c++) data[p + c] = rgb[c];
      todo[my * bw + mx] = 0;
      left--;
    }
  }

  // Soften the fill a little, then add grain to match the card.
  for (let pass = 0; pass < 2; pass++) {
    const copy = new Float64Array(bw * bh * 3);
    for (let my = 0; my < bh; my++) {
      for (let mx = 0; mx < bw; mx++) {
        const p = ((by0 + my) * w + bx0 + mx) * ch;
        for (let c = 0; c < 3; c++) copy[(my * bw + mx) * 3 + c] = data[p + c];
      }
    }
    for (let my = 0; my < bh; my++) {
      for (let mx = 0; mx < bw; mx++) {
        if (!mask[my * bw + mx]) continue;
        const acc = [0, 0, 0];
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = mx + dx;
            const ny = my + dy;
            if (nx < 0 || ny < 0 || nx >= bw || ny >= bh || odd[ny * bw + nx]) continue;
            for (let c = 0; c < 3; c++) acc[c] += copy[(ny * bw + nx) * 3 + c];
            n++;
          }
        }
        const p = ((by0 + my) * w + bx0 + mx) * ch;
        for (let c = 0; c < 3; c++) data[p + c] = acc[c] / n;
      }
    }
  }
  // Fixed seed, so the same scan always comes out the same.
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let my = 0; my < bh; my++) {
    for (let mx = 0; mx < bw; mx++) {
      if (!mask[my * bw + mx]) continue;
      const p = ((by0 + my) * w + bx0 + mx) * ch;
      const n = (rand() + rand() + rand() - 1.5) * 2; // roughly normal, sd ~1
      for (let c = 0; c < 3; c++) data[p + c] = Math.max(0, Math.min(255, Math.round(data[p + c] + n * grain[c] * 0.7)));
    }
  }
}

/**
 * The scan (a PNG/JPEG/WebP buffer) with any 1st Edition stamp painted out, as a PNG
 * buffer. Returns the input untouched when no stamp is found.
 */
async function unstamp(input) {
  // RGBA, so the scan's transparent rounded corners stay transparent.
  const { data, info } = await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const found = await findStamp(data, info.width, info.height, info.channels);
  if (!found) return input;
  paintOver(data, info.width, info.height, info.channels, found);
  return sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } }).png().toBuffer();
}

module.exports = { STAMPED_SETS, needsUnstamp, unstamp, findStamp };
