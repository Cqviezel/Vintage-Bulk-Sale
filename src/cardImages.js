'use strict';

// Card pictures served from our own address:
//
//   /cimg/t/<set>/<number>.webp   the Pokémon TCG API's 245px scan as a WebP for grid tiles
//                                 and rows (about 15 KB, against 150 KB for its PNG)
//   /cimg/l/<set>/<number>.webp   a 734px-wide WebP for the quick view (about 60 KB,
//                                 against 600 KB+ for the _hires PNG)
//   /share/card/<id>.jpg          a 1200x630 link-preview picture for one card, so a card
//                                 shared on Telegram or WhatsApp shows that card
//
// Each picture is made once and kept in DATA_DIR/img-cache (trimmed to CACHE_MAX_BYTES),
// so later requests are a file read; warm() makes the tiles ahead of the first visitor.
// Only images.pokemontcg.io is ever fetched, and only paths shaped like its card scans.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');

const UPSTREAM = 'https://images.pokemontcg.io/';
const SCAN_PATH = /^[a-z0-9.-]{1,40}\/[A-Za-z0-9_-]{1,40}$/; // "base1/4", "sm10/142", "swshp/SWSH020"
const MAX_BYTES = 6 * 1024 * 1024;
const SIZES = { t: 245, l: 734 };
const CACHE_MAX_BYTES = 350 * 1024 * 1024;

const FONT_DIR = path.join(__dirname, '..', 'assets', 'fonts');
const FONT_BOLD = path.join(FONT_DIR, 'Fredoka-Bold.ttf');
const FONT_SEMI = path.join(FONT_DIR, 'Fredoka-SemiBold.ttf');
const LOGO_FILE = path.join(__dirname, '..', 'public', 'img', 'logo-460.jpg');

let cacheDir = null;
function init(dataDir) {
  cacheDir = path.join(dataDir, 'img-cache');
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
  } catch (err) {
    console.warn('  ! Card image cache unavailable:', err.message);
    cacheDir = null;
  }
}

/** "base1/4" from "https://images.pokemontcg.io/base1/4_hires.png" (or the small .png), else ''. */
function scanPath(url) {
  const m = /^https:\/\/images\.pokemontcg\.io\/([a-z0-9.-]+\/[A-Za-z0-9_-]+?)(?:_hires)?\.png$/.exec(String(url || ''));
  return m && SCAN_PATH.test(m[1]) ? m[1] : '';
}

/* ------------------------------------------------------------ upstream --- */

// At most a few fetches at once, and one fetch per scan however many people ask for it.
const MAX_PARALLEL = 6;
let running = 0;
const queue = [];
const inflight = new Map();

function slot() {
  if (running < MAX_PARALLEL) {
    running++;
    return Promise.resolve();
  }
  return new Promise((resolve) => queue.push(resolve));
}
function release() {
  const next = queue.shift();
  if (next) next();
  else running--;
}

async function fetchScanNow(scan, hires) {
  await slot();
  try {
    const res = await fetch(`${UPSTREAM}${scan}${hires ? '_hires' : ''}.png`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw Object.assign(new Error(`upstream ${res.status}`), { status: res.status === 404 ? 404 : 502 });
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_BYTES) throw Object.assign(new Error('upstream too large'), { status: 502 });
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw Object.assign(new Error('upstream too large'), { status: 502 });
    return buf;
  } finally {
    release();
  }
}

// Source scans stay in memory only (a _hires PNG is 0.5–0.9 MB): the last few, so the
// quick view WebP and a share picture of the same card don't fetch it twice.
const sources = new Map();
const scanJobs = new Map();
function fetchScan(scan, hires = true) {
  const key = `${hires ? 'h' : 's'}:${scan}`;
  if (sources.has(key)) return Promise.resolve(sources.get(key));
  if (scanJobs.has(key)) return scanJobs.get(key);
  const job = fetchScanNow(scan, hires)
    .then((buf) => {
      sources.set(key, buf);
      if (sources.size > 12) sources.delete(sources.keys().next().value);
      return buf;
    })
    .finally(() => scanJobs.delete(key));
  scanJobs.set(key, job);
  return job;
}

/** Reads `key` from the disk cache, or makes it with `make()` and stores it. */
async function cached(key, make) {
  const file = cacheDir ? path.join(cacheDir, key) : null;
  if (file) {
    try {
      return await fs.promises.readFile(file);
    } catch { /* not made yet */ }
  }
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const buf = await make();
    if (file) {
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
      try {
        await fs.promises.writeFile(tmp, buf);
        await fs.promises.rename(tmp, file);
      } catch (err) {
        fs.promises.unlink(tmp).catch(() => {});
        console.warn('  ! Could not cache', key, err.message);
      }
    }
    return buf;
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

/** WebP of a Pokémon TCG API scan at size 't' or 'l'. */
function cardWebp(scan, size) {
  if (!SCAN_PATH.test(scan) || !SIZES[size]) {
    return Promise.reject(Object.assign(new Error('bad path'), { status: 404 }));
  }
  const key = `${size}-${scan.replace('/', '__')}.webp`;
  return cached(key, async () => {
    const src = await fetchScan(scan, size === 'l');
    return sharp(src)
      .resize({ width: SIZES[size], withoutEnlargement: true })
      .webp({ quality: size === 't' ? 80 : 78, effort: 4 })
      .toBuffer();
  });
}

/* ------------------------------------------------------- share picture --- */

const escMarkup = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const CONDITION_NAMES = { NM: 'Near Mint', LP: 'Lightly Played', MP: 'Moderately Played', HP: 'Heavily Played' };

/** One line (or a wrapped block) of Fredoka text as a transparent PNG. */
function textImage(markup, { width, bold = true, dpi = 72, align = 'left' } = {}) {
  return sharp({
    text: {
      text: markup,
      font: bold ? 'Fredoka Bold' : 'Fredoka SemiBold',
      fontfile: bold ? FONT_BOLD : FONT_SEMI,
      width,
      dpi,
      align,
      wrap: 'word',
      rgba: true,
    },
  })
    .png()
    .toBuffer({ resolveWithObject: true });
}

/** A rounded white pill with `label` in it, as an SVG we can lay text on. */
function pill(w, h, fill) {
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h + 6}"><rect x="0" y="6" width="${w}" height="${h}" rx="${h / 2}" fill="rgba(43,35,80,.12)"/><rect x="0" y="0" width="${w}" height="${h}" rx="${h / 2}" fill="${fill}"/></svg>`
  );
}

const SPARK = (x, y, s, c, r = 0) =>
  `<g transform="translate(${x} ${y}) rotate(${r}) scale(${s / 24})"><path fill="${c}" d="M12 0c1 7 5 11 12 12-7 1-11 5-12 12-1-7-5-11-12-12 7-1 11-5 12-12z"/></g>`;

function background(leftover, W = 1200, H = 630) {
  const stops = leftover
    ? ['#ffe0c7', '#ffd6e8', '#fff1b0']
    : ['#ffd6e8', '#e3d7ff', '#c9f2e3'];
  let dots = '';
  for (let y = 17; y < H; y += 34) for (let x = 17; x < W; x += 34) dots += `<circle cx="${x}" cy="${y}" r="3" fill="#fff" fill-opacity=".55"/>`;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2=".55">
    <stop offset="0" stop-color="${stops[0]}"/><stop offset=".48" stop-color="${stops[1]}"/><stop offset="1" stop-color="${stops[2]}"/>
  </linearGradient></defs>
  <rect width="${W}" height="${H}" fill="url(#g)"/>${dots}
  ${SPARK(Math.round(W * 0.517), 52, 34, '#ff5fa2')}${SPARK(30, H - 70, 30, '#7b5cff', 20)}${SPARK(W - 60, H - 70, 30, '#7b5cff', 10)}${SPARK(W - 50, 40, 26, '#ff5fa2', -10)}
</svg>`);
}

/** The card scan with a thick white border, a drop shadow and a slight tilt. */
async function framedCard(scanPng) {
  const W = 372;
  const H = 520;
  const B = 12;
  const inner = await sharp(scanPng).resize({ width: W - 2 * B, height: H - 2 * B, fit: 'cover' }).png().toBuffer();
  const mask = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W - 2 * B}" height="${H - 2 * B}"><rect width="100%" height="100%" rx="16" fill="#fff"/></svg>`);
  const rounded = await sharp(inner).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
  const frame = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W + 40}" height="${H + 50}"><rect x="20" y="34" width="${W}" height="${H}" rx="26" fill="rgba(43,35,80,.18)"/><rect x="20" y="20" width="${W}" height="${H}" rx="26" fill="#fff"/></svg>`
  );
  // composite first, then tilt: sharp rotates the base before compositing onto it
  const flat = await sharp(frame).composite([{ input: rounded, left: 20 + B, top: 20 + B }]).png().toBuffer();
  return sharp(flat)
    .rotate(4, { background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer({ resolveWithObject: true });
}

/** "$12.00", like the storefront. */
function money(n) {
  return '$' + (Number(n) || 0).toFixed(2);
}

/**
 * The 1200x630 link preview for one card: its scan on the right, name, set, grade and
 * price on the left, on the shop's candy background. JPEG buffer.
 */
async function makeShareImage(p) {
  const scan = scanPath(p.image);
  let scanPng = null;
  if (scan) {
    scanPng = await fetchScan(scan, true);
  } else if (p.imageFile) {
    scanPng = await fs.promises.readFile(p.imageFile);
  }

  const layers = [];
  const leftover = p.channel === 'claim';

  // brand: little logo + name
  const logo = await sharp(LOGO_FILE).resize(56, 56).composite([{
    input: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56"><rect width="56" height="56" rx="16" fill="#fff"/></svg>'),
    blend: 'dest-in',
  }]).png().toBuffer();
  layers.push({ input: logo, left: 70, top: 62 });
  const brand = await textImage('<span foreground="#2b2350">Crazed TCG</span>', { dpi: 170 });
  layers.push({ input: brand.data, left: 140, top: 90 - Math.round(brand.info.height / 2) });

  // The name, set, chips and price stack up as one block, centred under the brand line.
  const block = [];
  let y = 0;
  const name = String(p.name || 'Pokémon card');
  const dpi = name.length > 26 ? 250 : name.length > 16 ? 300 : 360;
  const title = await textImage(`<span foreground="#2b2350">${escMarkup(name)}</span>`, { width: 640, dpi });
  block.push({ input: title.data, left: 66, top: y });
  y += Math.min(title.info.height, 230) + 18;

  const setLine = [p.set, p.number ? `#${p.number}` : ''].filter(Boolean).join('  ·  ');
  if (setLine) {
    const s = await textImage(`<span foreground="#4b4470">${escMarkup(setLine)}</span>`, { width: 640, bold: false, dpi: 150 });
    block.push({ input: s.data, left: 70, top: y });
    y += s.info.height + 26;
  }

  // chips: grade, variant, leftover
  let x = 70;
  const chips = [];
  if (CONDITION_NAMES[p.condition]) chips.push(`${p.condition} · ${CONDITION_NAMES[p.condition]}`);
  if (p.variant && p.variant !== 'Normal') chips.push(p.variant);
  if (leftover) chips.push('Claim leftover');
  for (const c of chips) {
    const t = await textImage(`<span foreground="#2b2350">${escMarkup(c)}</span>`, { bold: false, dpi: 120 });
    const w = t.info.width + 36;
    if (x + w > 720) break;
    block.push({ input: pill(w, 46, '#ffffff'), left: x, top: y });
    block.push({ input: t.data, left: x + 18, top: y + 23 - Math.round(t.info.height / 2) });
    x += w + 12;
  }
  if (chips.length) y += 46 + 34;

  // price pill and address
  const price = await textImage(`<span foreground="#ffffff">${escMarkup(money(p.price))}</span>`, { dpi: 260 });
  const pw = price.info.width + 56;
  const ph = 84;
  block.push({ input: pill(pw, ph, '#2b2350'), left: 70, top: y });
  block.push({ input: price.data, left: 70 + 28, top: y + ph / 2 - Math.round(price.info.height / 2) });
  const site = await textImage('<span foreground="#4b4470">crazedtcg.com</span>', { bold: false, dpi: 130 });
  block.push({ input: site.data, left: 70 + pw + 22, top: y + ph / 2 - Math.round(site.info.height / 2) });
  y += ph + 6;

  const top = Math.max(150, Math.round(150 + (630 - 40 - 150 - y) / 2));
  for (const l of block) layers.push({ ...l, top: Math.round(l.top + top) });

  if (scanPng) {
    const card = await framedCard(scanPng);
    layers.push({ input: card.data, left: 1200 - 70 - card.info.width + 40, top: Math.round((630 - card.info.height) / 2) });
  }

  return sharp(background(leftover)).composite(layers).jpeg({ quality: 86, mozjpeg: true }).toBuffer();
}

/**
 * Share picture for product row `p`, cached by everything drawn on it, so a price or
 * grade change makes a new one.
 */
function shareImage(p) {
  const sig = crypto
    .createHash('sha1')
    .update(JSON.stringify([p.name, p.set, p.number, p.condition, p.variant, p.price, p.image, p.channel, 3]))
    .digest('hex')
    .slice(0, 12);
  return cached(`share-${String(p.id).replace(/[^A-Za-z0-9_-]/g, '')}-${sig}.jpg`, () => makeShareImage(p));
}

/* ------------------------------------------------------ restock picture --- */

/** A small card for the restock picture: white border, rounded corners, soft shadow, tilt. */
async function smallCard(scanPng, W, H, tilt) {
  const B = 8;
  const inner = await sharp(scanPng).resize({ width: W - 2 * B, height: H - 2 * B, fit: 'cover' }).png().toBuffer();
  const mask = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W - 2 * B}" height="${H - 2 * B}"><rect width="100%" height="100%" rx="10" fill="#fff"/></svg>`);
  const rounded = await sharp(inner).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
  const frame = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W + 24}" height="${H + 32}"><rect x="12" y="22" width="${W}" height="${H}" rx="16" fill="rgba(43,35,80,.18)"/><rect x="12" y="12" width="${W}" height="${H}" rx="16" fill="#fff"/></svg>`
  );
  const flat = await sharp(frame).composite([{ input: rounded, left: 12 + B, top: 12 + B }]).png().toBuffer();
  return sharp(flat)
    .rotate(tilt, { background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer({ resolveWithObject: true });
}

/**
 * The picture for a Telegram restock post: the shop's name, "<title>" and "<subtitle>"
 * on the candy background, then up to 8 cards (most valuable first) in rows of four,
 * each with its price. `cards`: [{ name, price, image, imageFile }], where image is a
 * Pokémon TCG API scan URL and imageFile an uploaded photo on disk. Cards whose picture
 * can't be had are skipped; with none left this throws, and the caller posts text instead.
 * JPEG buffer.
 */
async function restockImage({ title, subtitle, cards }) {
  const pics = [];
  await Promise.all(
    cards.slice(0, 12).map(async (c, i) => {
      try {
        const scan = scanPath(c.image);
        const buf = scan ? await fetchScan(scan, false) : c.imageFile ? await fs.promises.readFile(c.imageFile) : null;
        if (buf) pics.push({ i, c, buf });
      } catch { /* this card's picture isn't reachable; leave it out */ }
    })
  );
  pics.sort((a, b) => a.i - b.i);
  const shown = pics.slice(0, 8);
  if (!shown.length) throw new Error('no card pictures');

  const W = 1200;
  const CW = 228;
  const CH = 318;
  const GAP = 44;
  const PRICE_H = 50;
  const ROW_H = CH + 24 + PRICE_H;
  const ROW_GAP = 26;
  const layers = [];

  // header: logo, shop name, address; then the title and subtitle
  const logo = await sharp(LOGO_FILE).resize(56, 56).composite([{
    input: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56"><rect width="56" height="56" rx="16" fill="#fff"/></svg>'),
    blend: 'dest-in',
  }]).png().toBuffer();
  layers.push({ input: logo, left: 70, top: 50 });
  const brand = await textImage('<span foreground="#2b2350">Crazed TCG</span>', { dpi: 170 });
  layers.push({ input: brand.data, left: 140, top: 78 - Math.round(brand.info.height / 2) });
  const site = await textImage('<span foreground="#4b4470">crazedtcg.com</span>', { bold: false, dpi: 130 });
  layers.push({ input: site.data, left: W - 70 - site.info.width, top: 78 - Math.round(site.info.height / 2) });

  const head = await textImage(`<span foreground="#2b2350">${escMarkup(title)}</span>`, { width: W - 140, dpi: 380 });
  const headTop = 132;
  const headH = Math.min(head.info.height, 150);
  layers.push({ input: head.data, left: 66, top: headTop });
  let y = headTop + headH + 10;
  if (subtitle) {
    const sub = await textImage(`<span foreground="#4b4470">${escMarkup(subtitle)}</span>`, { width: W - 140, bold: false, dpi: 150 });
    layers.push({ input: sub.data, left: 70, top: y });
    y += Math.min(sub.info.height, 90);
  }
  const gridTop = y + 44;

  // cards in rows of four, each row centred
  const rows = Math.ceil(shown.length / 4);
  const H = gridTop + rows * ROW_H + (rows - 1) * ROW_GAP + 60;
  const TILTS = [-3, 2, -2, 3];
  for (let r = 0; r < rows; r++) {
    const inRow = shown.slice(r * 4, r * 4 + 4);
    const rowW = inRow.length * CW + (inRow.length - 1) * GAP;
    let x = Math.round((W - rowW) / 2);
    const top = gridTop + r * (ROW_H + ROW_GAP);
    for (let k = 0; k < inRow.length; k++) {
      const { c, buf } = inRow[k];
      const card = await smallCard(buf, CW, CH, TILTS[(r * 4 + k) % 4]);
      // rotating grows the image; keep its centre where the unrotated card would be
      const cx = x + CW / 2;
      const cy = top + CH / 2;
      layers.push({ input: card.data, left: Math.round(cx - card.info.width / 2), top: Math.round(cy - card.info.height / 2) });
      const price = await textImage(`<span foreground="#ffffff">${escMarkup(money(c.price))}</span>`, { dpi: 130 });
      const pw = price.info.width + 36;
      const px = Math.round(cx - pw / 2);
      const py = top + CH + 24;
      layers.push({ input: pill(pw, PRICE_H - 6, '#2b2350'), left: px, top: py });
      layers.push({ input: price.data, left: px + 18, top: py + Math.round((PRICE_H - 6) / 2 - price.info.height / 2) });
      x += CW + GAP;
    }
  }

  return sharp(background(false, W, H)).composite(layers).jpeg({ quality: 86, mozjpeg: true }).toBuffer();
}

/* --------------------------------------------------------- upkeep --- */

/** Makes the grid-tile WebPs for these image URLs that aren't cached yet, two at a time,
    so the first shopper after a deploy or a new listing doesn't wait for them. */
let warming = false;
async function warm(urls) {
  if (warming || !cacheDir) return;
  warming = true;
  try {
    const todo = [...new Set(urls.map(scanPath).filter(Boolean))].filter(
      (scan) => !fs.existsSync(path.join(cacheDir, `t-${scan.replace('/', '__')}.webp`))
    );
    let made = 0;
    for (let i = 0; i < todo.length; i += 2) {
      const batch = todo.slice(i, i + 2).map((scan) => cardWebp(scan, 't').then(() => made++, () => {}));
      await Promise.all(batch);
    }
    if (made) console.log(`  Card images: made ${made} tile WebP${made === 1 ? '' : 's'}.`);
  } finally {
    warming = false;
  }
}

/** Deletes the oldest cached pictures once the cache passes CACHE_MAX_BYTES. */
async function prune() {
  if (!cacheDir) return;
  try {
    const names = await fs.promises.readdir(cacheDir);
    const files = [];
    let total = 0;
    for (const name of names) {
      const st = await fs.promises.stat(path.join(cacheDir, name)).catch(() => null);
      if (!st || !st.isFile()) continue;
      files.push({ name, size: st.size, t: st.atimeMs || st.mtimeMs });
      total += st.size;
    }
    if (total <= CACHE_MAX_BYTES) return;
    files.sort((a, b) => a.t - b.t);
    for (const f of files) {
      if (total <= CACHE_MAX_BYTES * 0.8) break;
      await fs.promises.unlink(path.join(cacheDir, f.name)).catch(() => {});
      total -= f.size;
    }
  } catch (err) {
    console.warn('  ! Card image cache trim failed:', err.message);
  }
}

module.exports = { init, scanPath, cardWebp, shareImage, restockImage, warm, prune };
