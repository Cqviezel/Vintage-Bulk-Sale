'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const sharp = require('sharp');
const searchMisses = require('../searchMisses');
const storeCredit = require('../storeCredit');
const channelHub = require('../channelHub');
const rateLimit = require('express-rate-limit');

const { db, getSettings, saveSettings } = require('../db');
const auth = require('../auth');
const telegram = require('../telegram');
const csv = require('../csv');
const ptcg = require('../pokemontcg');
const orders = require('../orders');
const claimSale = require('../claimSale');
const pickup = require('../pickup');
const claimPoster = require('../claimPoster');

const router = express.Router();

const UPLOAD_DIR = process.env.UPLOAD_DIR
  ? path.resolve(process.env.UPLOAD_DIR)
  : path.join(__dirname, '..', '..', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

/** "abc.jpg" -> "abc-thumb.jpg": the small copy saved next to every uploaded image. */
function thumbName(filename) {
  const ext = path.extname(filename);
  return filename.slice(0, filename.length - ext.length) + '-thumb' + ext;
}

const CONDITIONS = new Set(['NM', 'LP', 'MP', 'HP']);
const VARIANTS = new Set(['Normal', 'Holo', 'Reverse Holo', '1st Edition']);
const STATUSES = new Set(['live', 'draft', 'reserved', 'sold', 'hidden']);
const { ORDER_FLOW } = orders;

/* ------------------------------------------------------------------ auth --- */

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: 'Too many sign-in attempts. Try again in 15 minutes.' },
});

router.post('/login', loginLimiter, async (req, res) => {
  const username = String((req.body && req.body.username) || '').trim();
  const password = String((req.body && req.body.password) || '');

  let ok = false;
  try {
    ok = await auth.verifyAsync(username, password);
  } catch (err) {
    console.error('[admin] login check failed:', err.message);
    return res.status(500).json({ error: 'Could not check the password. Try again.' });
  }
  if (!ok) {
    return res.status(401).json({ error: 'Incorrect username or password.' });
  }
  req.session.regenerate((err) => {
    if (err) return res.status(500).json({ error: 'Could not start a session.' });
    req.session.user = username;
    res.json({ ok: true, username });
  });
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('ctcg.sid');
    res.json({ ok: true });
  });
});

router.get('/session', (req, res) => {
  res.json({ user: (req.session && req.session.user) || null });
});

// Everything below this line requires a signed-in admin.
router.use(auth.requireAuth);

/* -------------------------------------------------------------- products --- */

function toAdminProduct(row) {
  return {
    id: row.id,
    name: row.name,
    set: row.set_name,
    setSymbol: row.set_symbol,
    number: row.number,
    condition: row.condition,
    variant: row.variant,
    price: row.price,
    qty: row.qty,
    status: row.status,
    image: row.image,
    notes: row.notes,
    artist: row.artist,
    channel: row.channel || 'store',
    claimSale: row.claim_sale || '',
    claimLink: row.claim_link || '',
  };
}

const allProducts = db.prepare('SELECT * FROM products ORDER BY updated_at DESC');
const oneProduct = db.prepare('SELECT * FROM products WHERE id = ?');
const insertProduct = db.prepare(
  `INSERT INTO products (id, name, set_name, set_symbol, number, condition, variant, price, qty, status, image, notes, artist)
   VALUES (@id, @name, @set_name, @set_symbol, @number, @condition, @variant, @price, @qty, @status, @image, @notes, @artist)`
);
const updateProduct = db.prepare(
  `UPDATE products SET name = @name, set_name = @set_name, set_symbol = @set_symbol, number = @number,
     condition = @condition, variant = @variant, price = @price, qty = @qty, status = @status,
     image = @image, notes = @notes, artist = @artist, updated_at = datetime('now')
   WHERE id = @id`
);
const deleteProduct = db.prepare('DELETE FROM products WHERE id = ?');

function readProductBody(body) {
  const price = Number(body.price);
  const qty = Number.parseInt(body.qty, 10);

  const errors = [];
  const name = String(body.name || '').trim().slice(0, 160);
  if (!name) errors.push('Card name is required.');
  if (!Number.isFinite(price) || price < 0) errors.push('Price must be zero or more.');
  if (!Number.isInteger(qty) || qty < 0) errors.push('Quantity must be a whole number.');

  const condition = CONDITIONS.has(body.condition) ? body.condition : 'NM';
  const variant = VARIANTS.has(body.variant) ? body.variant : 'Normal';
  const status = STATUSES.has(body.status) ? body.status : 'draft';

  return {
    errors,
    values: {
      name,
      set_name: String(body.set || '').trim().slice(0, 160),
      set_symbol: String(body.setSymbol || '').trim().slice(0, 500),
      number: String(body.number || '').trim().slice(0, 40),
      condition,
      variant,
      price: Math.round(price * 100) / 100,
      qty,
      status,
      image: String(body.image || '').trim().slice(0, 500),
      notes: String(body.notes || '').trim().slice(0, 2000),
      artist: String(body.artist || '').trim().slice(0, 120),
    },
  };
}

router.get('/products', (req, res) => {
  res.json(allProducts.all().map(toAdminProduct));
});

router.post('/products', (req, res) => {
  const { errors, values } = readProductBody(req.body || {});
  if (errors.length) return res.status(400).json({ error: errors.join(' ') });
  if (refuseUnconfirmedOverwrite(req, res, [values])) return;

  // Same card, set, number, condition and variant already on the shelf? Merge the
  // incoming stock into that row instead of creating a fragmented duplicate listing.
  const existing = findDuplicate.get(
    values.name,
    values.set_name,
    values.number,
    values.condition,
    values.variant
  );

  if (existing) {
    const current = oneProduct.get(existing.id);
    updateProduct.run({
      ...current,
      qty: current.qty + values.qty,
      price: values.price,
      status: values.status,
      image: values.image || current.image,
      notes: values.notes || current.notes,
      artist: values.artist || current.artist,
    });
    res.status(200).json(toAdminProduct(oneProduct.get(existing.id)));
    if (values.status === 'live' && current.status !== 'live') {
      telegram.queueRestock(values.set_name, [{ ...values, id: existing.id }]);
    }
    return;
  }

  const id = 'p' + crypto.randomBytes(8).toString('hex');
  insertProduct.run({ id, ...values });
  res.status(201).json(toAdminProduct(oneProduct.get(id)));
  if (values.status === 'live') {
    telegram.queueRestock(values.set_name, [{ ...values, id }]);
  }
});

router.put('/products/:id', (req, res) => {
  const existing = oneProduct.get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Product not found.' });

  const { errors, values } = readProductBody(req.body || {});
  if (errors.length) return res.status(400).json({ error: errors.join(' ') });

  // The edit form has no set-symbol field of its own — that's only ever populated by
  // the "Add by Set" import below, so a manual edit must not blank it back out.
  updateProduct.run({ id: existing.id, ...values, set_symbol: existing.set_symbol });
  res.json(toAdminProduct(oneProduct.get(existing.id)));

  // Same restock announcement the bulk-import routes trigger, for a card that just went
  // live one at a time (the "Set Live" quick action, or the edit form) — only on an
  // actual draft/hidden -> live transition, not a no-op re-save of an already-live row.
  if (values.status === 'live' && existing.status !== 'live') {
    telegram.queueRestock(values.set_name, [{ ...values, id: existing.id }]);
  }
});

router.delete('/products/:id', (req, res) => {
  const existing = oneProduct.get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Product not found.' });

  deleteProduct.run(existing.id);

  // Clean up an uploaded image if nothing else references it.
  if (existing.image && existing.image.startsWith('/uploads/')) {
    const stillUsed = db
      .prepare('SELECT 1 FROM products WHERE image = ? LIMIT 1')
      .get(existing.image);
    if (!stillUsed) {
      const filename = path.basename(existing.image);
      fs.promises.unlink(path.join(UPLOAD_DIR, filename)).catch(() => {});
      fs.promises.unlink(path.join(UPLOAD_DIR, thumbName(filename))).catch(() => {});
    }
  }
  res.json({ ok: true });
});

const CONFIDENT_MATCH = new Set(['exact', 'number', 'set']);

/**
 * One-off maintenance: fills in `artist` for any product that's missing it, by
 * re-looking each one up against the Pokémon TCG API — same matcher the CSV import
 * uses. Existing rows never got this field written (it was added after they were
 * created), and there's no "edit 78 cards by hand" option, so this runs it for you.
 * Only accepts matches corroborated by set and/or number — a bare name-only hit
 * could easily be the wrong printing's artist.
 */
router.post('/products/backfill-artist', async (req, res) => {
  const rows = db.prepare("SELECT id, name, set_name, number FROM products WHERE artist = ''").all();
  if (!rows.length) return res.json({ checked: 0, updated: 0, rateLimited: false });

  // Express 4 doesn't catch a rejected async handler; an uncaught API failure here
  // would take the whole server down.
  let results;
  let rateLimited;
  try {
    ({ results, rateLimited } = await ptcg.lookupMany(
      rows.map((r) => ({ name: r.name, set: r.set_name, number: r.number }))
    ));
  } catch (err) {
    console.error('[backfill artist]', err);
    return res.status(502).json({ error: `The Pokémon TCG API isn't responding right now. ${CATALOG_DOWN_HINT}` });
  }

  const updateArtist = db.prepare("UPDATE products SET artist = ?, updated_at = datetime('now') WHERE id = ?");
  let updated = 0;
  rows.forEach((row, i) => {
    const match = results[i];
    if (match && match.artist && CONFIDENT_MATCH.has(match.confidence)) {
      updateArtist.run(match.artist, row.id);
      updated++;
    }
  });

  res.json({ checked: rows.length, updated, rateLimited });
});

/**
 * One-off maintenance: fills in `set_symbol` for any product missing it, by matching
 * its set_name against the Pokémon TCG API's set catalogue (case-insensitive exact
 * match). Existing rows never got this field written (it was added after they were
 * created) — this runs it for you instead of a manual per-card edit. Unlike the artist
 * backfill, this only needs one API call (the whole set catalogue) rather than one
 * per card, so there's no rate-limit concern.
 */
router.post('/products/backfill-set-symbols', async (req, res) => {
  const setNames = db
    .prepare("SELECT DISTINCT set_name FROM products WHERE set_symbol = '' AND set_name != ''")
    .all()
    .map((r) => r.set_name);
  if (!setNames.length) return res.json({ checked: 0, updated: 0 });

  // listSets throws when the API is rate-limiting or down; uncaught, that rejection
  // would crash the server (Express 4 doesn't handle async handlers).
  let sets;
  try {
    sets = await ptcg.listSets();
  } catch (err) {
    console.error('[backfill set symbols]', err);
    return res.status(502).json({ error: `The Pokémon TCG API isn't responding right now. ${CATALOG_DOWN_HINT}` });
  }
  const byName = new Map(sets.map((s) => [s.name.toLowerCase(), s.symbol || s.logo || '']));

  const updateSetSymbol = db.prepare(
    "UPDATE products SET set_symbol = ?, updated_at = datetime('now') WHERE set_name = ? AND set_symbol = ''"
  );
  let updated = 0;
  for (const name of setNames) {
    const symbol = byName.get(name.toLowerCase());
    if (symbol) updated += updateSetSymbol.run(symbol, name).changes;
  }

  res.json({ checked: setNames.length, updated });
});

/* ----------------------------------------------------------- bulk import --- */

const TEMPLATE_HEADERS = ['name', 'set', 'number', 'condition', 'variant', 'price', 'qty', 'status', 'image', 'notes', 'artist'];
const MAX_IMPORT_ROWS = 500;

router.get('/products/template.csv', (req, res) => {
  const sample = [
    { name: 'Pikachu', set: 'Base', number: '58/102', condition: 'LP', variant: 'Normal', price: '5.00', qty: '1', status: 'live', image: '', notes: 'light edge wear', artist: 'Mitsuhiro Arita' },
    { name: 'Charizard', set: 'Base', number: '4/102', condition: 'MP', variant: 'Reverse Holo', price: '250.00', qty: '1', status: 'draft', image: '', notes: '', artist: '' },
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="crazed-tcg-template.csv"');
  res.send(csv.stringify(TEMPLATE_HEADERS, sample));
});

router.get('/products/export.csv', (req, res) => {
  const rows = allProducts.all().map((p) => ({
    name: p.name,
    set: p.set_name,
    number: p.number,
    condition: p.condition,
    variant: p.variant,
    price: p.price.toFixed(2),
    qty: p.qty,
    status: p.status,
    image: p.image,
    notes: p.notes,
    artist: p.artist,
  }));
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="crazed-tcg-inventory-${stamp}.csv"`);
  res.send(csv.stringify(TEMPLATE_HEADERS, rows));
});

/** Accepts either a multipart file field named "file" or a raw JSON { text }. */
const uploadCsv = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
}).single('file');

function readImportRow(record) {
  const errors = [];

  const name = String(record.name || '').trim().slice(0, 160);
  if (!name) errors.push('name is required');

  // Price and qty are optional in a CSV; sensible defaults beat rejecting the row.
  const rawPrice = String(record.price || '').replace(/[$,\s]/g, '');
  const price = rawPrice === '' ? 0 : Number(rawPrice);
  if (!Number.isFinite(price) || price < 0) errors.push('price must be zero or more');

  const rawQty = String(record.qty || '').trim();
  const qty = rawQty === '' ? 1 : Number.parseInt(rawQty, 10);
  if (!Number.isInteger(qty) || qty < 0) errors.push('qty must be a whole number');

  const condition = String(record.condition || '').trim().toUpperCase();
  if (condition && !CONDITIONS.has(condition)) {
    errors.push(`condition "${condition}" must be NM, LP, MP or HP`);
  }

  const rawVariant = String(record.variant || '').trim();
  const variant = [...VARIANTS].find((v) => v.toLowerCase() === rawVariant.toLowerCase());
  if (rawVariant && !variant) {
    errors.push(`variant "${rawVariant}" must be Normal, Holo, Reverse Holo or 1st Edition`);
  }

  const status = String(record.status || '').trim().toLowerCase();
  if (status && !STATUSES.has(status)) {
    errors.push(`status "${status}" is not valid`);
  }

  return {
    line: record._line,
    errors,
    values: {
      name,
      set_name: String(record.set || '').trim().slice(0, 160),
      number: String(record.number || '').trim().slice(0, 40),
      condition: condition || 'NM',
      variant: variant || 'Normal',
      price: Math.round(price * 100) / 100,
      qty,
      status: status || 'draft',
      image: String(record.image || '').trim().slice(0, 500),
      notes: String(record.notes || '').trim().slice(0, 2000),
      artist: String(record.artist || '').trim().slice(0, 120),
    },
  };
}

// Store stock only. Claim sale leftovers (channel 'claim') live on /leftovers and expire
// after a week, so new shop stock must never be merged into one of them.
const findDuplicate = db.prepare(
  "SELECT id FROM products WHERE channel = 'store' AND lower(name) = lower(?) AND lower(set_name) = lower(?) " +
    'AND lower(number) = lower(?) AND condition = ? AND variant = ? LIMIT 1'
);

// Image lookups from recent previews, keyed by a hash of the CSV text.
const PREVIEW_LOOKUP_TTL_MS = 30 * 60 * 1000;
const PREVIEW_LOOKUP_MAX = 20;
const previewLookups = new Map();

function rememberPreviewLookup(key, lookup) {
  previewLookups.delete(key);
  previewLookups.set(key, { at: Date.now(), lookup });
  while (previewLookups.size > PREVIEW_LOOKUP_MAX) previewLookups.delete(previewLookups.keys().next().value);
}

/** The cached lookup for this CSV, if fresh. A commit uses it up. */
function takePreviewLookup(key, consume) {
  for (const [k, v] of previewLookups) {
    if (Date.now() - v.at > PREVIEW_LOOKUP_TTL_MS) previewLookups.delete(k);
  }
  const hit = previewLookups.get(key);
  if (hit && consume) previewLookups.delete(key);
  return hit ? hit.lookup : null;
}

router.post('/products/bulk', (req, res) => {
  uploadCsv(req, res, async (uploadErr) => {
    try {
      if (uploadErr) {
        const message =
          uploadErr.code === 'LIMIT_FILE_SIZE' ? 'CSV must be under 2 MB.' : uploadErr.message;
        return res.status(400).json({ error: message });
      }

      const text = req.file
        ? req.file.buffer.toString('utf8')
        : String((req.body && req.body.text) || '');

      if (!text.trim()) return res.status(400).json({ error: 'No CSV content received.' });

      const { headers, records } = csv.parseObjects(text);

      if (!headers.includes('name')) {
        return res.status(400).json({
          error: `The CSV needs a "name" column. Found: ${headers.join(', ') || '(nothing)'}`,
        });
      }
      if (!records.length) return res.status(400).json({ error: 'The CSV has no data rows.' });
      if (records.length > MAX_IMPORT_ROWS) {
        return res.status(400).json({
          error: `That is ${records.length} rows; the limit is ${MAX_IMPORT_ROWS} per import.`,
        });
      }

      // multipart sends everything as strings, so compare loosely.
      const commit = String((req.body && req.body.commit) || '') === 'true';
      const fetchImages = String((req.body && req.body.fetchImages) || '') === 'true';
      const skipDuplicates = String((req.body && req.body.skipDuplicates) || '') !== 'false';

      const parsed = records.map(readImportRow);

      // Flag rows that already exist so an accidental re-import doesn't double stock.
      for (const row of parsed) {
        row.duplicate = Boolean(
          !row.errors.length &&
            findDuplicate.get(
              row.values.name,
              row.values.set_name,
              row.values.number,
              row.values.condition,
              row.values.variant
            )
        );
      }

      let rateLimited = false;
      if (fetchImages) {
        const needing = parsed.filter((r) => !r.errors.length && !r.values.image);
        if (needing.length) {
          // The commit reuses the images its preview found for this exact CSV, so it
          // imports what was shown (and doesn't repeat every lookup, or lose images to a
          // rate limit the preview didn't hit). Which rows need a lookup depends only on
          // the CSV text, so the cached results line up row for row.
          // A fresh preview retries a lookup that was rate-limited last time.
          const cacheKey = crypto.createHash('sha256').update(text).digest('hex');
          const previous = takePreviewLookup(cacheKey, commit);
          const cached = previous && (commit || !previous.rateLimited) ? previous : null;
          const { results, rateLimited: limited } =
            cached ||
            (await ptcg.lookupMany(
              needing.map((r) => ({
                name: r.values.name,
                set: r.values.set_name,
                number: r.values.number,
              }))
            ));
          if (!commit && !cached) rememberPreviewLookup(cacheKey, { results, rateLimited: limited });
          rateLimited = limited;
          needing.forEach((row, i) => {
            const hit = results[i];
            if (!hit) {
              row.imageMatch = 'none';
              return;
            }
            row.values.image = hit.image;
            row.imageMatch = hit.confidence;
            row.marketPrice = hit.marketPrice;
            row.matchedSet = hit.set;

            // Surface a set mismatch — "Base" silently matching "Base Set 2" would
            // otherwise put the wrong art on the listing.
            row.setMismatch = Boolean(
              row.values.set_name &&
                hit.set &&
                row.values.set_name.toLowerCase() !== hit.set.toLowerCase()
            );

            // Fill blanks from the API, but never overwrite what the seller typed.
            if (!row.values.set_name) row.values.set_name = hit.set;
            if (!row.values.number) row.values.number = hit.number;
          });
        }
      }

      const importable = parsed.filter(
        (r) => !r.errors.length && !(skipDuplicates && r.duplicate)
      );

      if (!commit) {
        return res.json({
          preview: true,
          rateLimited,
          apiKey: ptcg.hasApiKey(),
          counts: {
            total: parsed.length,
            importable: importable.length,
            invalid: parsed.filter((r) => r.errors.length).length,
            duplicates: parsed.filter((r) => r.duplicate).length,
            imagesFound: parsed.filter((r) => r.imageMatch && r.imageMatch !== 'none').length,
          },
          rows: parsed.map((r) => ({
            line: r.line,
            errors: r.errors,
            duplicate: Boolean(r.duplicate),
            imageMatch: r.imageMatch || null,
            matchedSet: r.matchedSet || null,
            setMismatch: Boolean(r.setMismatch),
            marketPrice: r.marketPrice == null ? null : r.marketPrice,
            ...toAdminProduct({ id: '', ...r.values, created_at: '', updated_at: '' }),
          })),
        });
      }

      if (!importable.length) {
        return res.status(400).json({ error: 'Nothing to import — every row was invalid or a duplicate.' });
      }

      // All rows land or none do; a half-finished import is worse than no import.
      const insertMany = db.transaction((rows) => {
        for (const row of rows) {
          insertProduct.run({ id: 'p' + crypto.randomBytes(8).toString('hex'), ...row.values });
        }
      });
      insertMany(importable);

      res.status(201).json({
        imported: importable.length,
        skipped: parsed.length - importable.length,
        rateLimited,
      });

      // Same restock announcement and wishlist alerts as the other ways of adding cards,
      // grouped per set (queueRestock itself keeps only the live rows).
      const bySet = new Map();
      for (const row of importable) {
        if (!bySet.has(row.values.set_name)) bySet.set(row.values.set_name, []);
        bySet.get(row.values.set_name).push(row.values);
      }
      for (const [setName, setRows] of bySet) telegram.queueRestock(setName, setRows);
    } catch (err) {
      console.error('[bulk import]', err);
      res.status(500).json({ error: 'Could not process that CSV.' });
    }
  });
});

/* ------------------------------------------------------------ add by set --- */

// Already retried several times with backoff inside pokemontcg.js by the time this fires —
// a failure here means the upstream API is genuinely down or degraded right now, not a
// one-off blip, so say so rather than implying something's wrong with this app.
const CATALOG_DOWN_HINT = 'It usually clears up within a few minutes — try again shortly.';

router.get('/sets', async (req, res) => {
  try {
    res.json(await ptcg.listSets());
  } catch (err) {
    console.error('[sets]', err);
    res.status(502).json({ error: `The Pokémon TCG API isn't responding right now. ${CATALOG_DOWN_HINT}` });
  }
});

router.get('/sets/:id/cards', async (req, res) => {
  try {
    res.json(await ptcg.listSetCards(req.params.id));
  } catch (err) {
    console.error('[set cards]', err);
    res.status(502).json({ error: `The Pokémon TCG API isn't responding right now. ${CATALOG_DOWN_HINT}` });
  }
});

router.get('/cards/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json([]);
  try {
    res.json(await ptcg.searchCardsByName(q));
  } catch (err) {
    console.error('[cards search]', err);
    res.status(502).json({ error: `The Pokémon TCG API isn't responding right now. ${CATALOG_DOWN_HINT}` });
  }
});

const MAX_SET_IMPORT_ROWS = 500;

/**
 * Adding a card that's already listed merges into that listing and takes the NEW price
 * and status. That silently changed prices, so the add routes first report what would
 * change and only go ahead once the admin confirms (body.confirmOverwrite === true).
 * A conflict is a different price, or a live listing that the add would take off sale.
 */
function listingConflicts(rows) {
  const conflicts = [];
  for (const row of rows) {
    const hit = findDuplicate.get(row.name, row.set_name, row.number, row.condition, row.variant);
    if (!hit) continue;
    const current = oneProduct.get(hit.id);
    const priceChanges = Math.abs(Number(current.price) - Number(row.price)) >= 0.005;
    const goesOffSale = current.status === 'live' && row.status !== 'live';
    if (!priceChanges && !goesOffSale) continue;
    conflicts.push({
      id: current.id,
      name: current.name,
      set: current.set_name,
      number: current.number,
      condition: current.condition,
      variant: current.variant,
      qty: current.qty,
      status: current.status,
      oldPrice: current.price,
      newPrice: row.price,
      newStatus: row.status,
    });
  }
  return conflicts;
}

/** Sends the 409 the admin UI turns into a confirm dialog. Returns true if it did. */
function refuseUnconfirmedOverwrite(req, res, rows) {
  if (req.body && req.body.confirmOverwrite === true) return false;
  const conflicts = listingConflicts(rows);
  if (!conflicts.length) return false;
  res.status(409).json({
    code: 'existing_listing',
    error:
      conflicts.length === 1
        ? `"${conflicts[0].name}" is already listed at $${Number(conflicts[0].oldPrice).toFixed(2)}.`
        : `${conflicts.length} of these cards are already listed with a different price or status.`,
    conflicts,
  });
  return true;
}

// Same merge-or-insert rule as the single-card endpoint — a batch import often overlaps
// with cards already on the shelf (added by hand, by CSV, or from an earlier import),
// so each row gets checked rather than inserted unconditionally. Shared by bulk-set and
// bulk-cards below.
const insertOrMergeRows = db.transaction((rows) => {
  let merged = 0;
  for (const row of rows) {
    const existing = findDuplicate.get(row.name, row.set_name, row.number, row.condition, row.variant);
    if (existing) {
      const current = oneProduct.get(existing.id);
      updateProduct.run({
        ...current,
        qty: current.qty + row.qty,
        price: row.price,
        status: row.status,
        image: row.image || current.image,
        notes: row.notes || current.notes,
        artist: row.artist || current.artist,
        set_symbol: row.set_symbol || current.set_symbol,
      });
      merged++;
    } else {
      insertProduct.run(row);
    }
  }
  return merged;
});

router.post('/products/bulk-set', (req, res) => {
  const body = req.body || {};
  const setName = String(body.setName || '').trim().slice(0, 160);
  const setSymbol = String(body.setSymbol || '').trim().slice(0, 500);
  const cards = Array.isArray(body.cards) ? body.cards : [];

  if (!cards.length) return res.status(400).json({ error: 'No cards were sent.' });
  if (cards.length > MAX_SET_IMPORT_ROWS) {
    return res.status(400).json({
      error: `That is ${cards.length} cards; the limit is ${MAX_SET_IMPORT_ROWS} per import.`,
    });
  }

  // Only rows the seller actually gave a positive quantity get added — the rest of
  // the set was just there to browse, not to list.
  const rows = [];
  for (const c of cards) {
    const name = String((c && c.name) || '').trim().slice(0, 160);
    const qty = Number.parseInt(c && c.qty, 10);
    if (!name || !Number.isInteger(qty) || qty <= 0) continue;

    const price = Number(c.price);
    if (!Number.isFinite(price) || price < 0) continue;

    rows.push({
      id: 'p' + crypto.randomBytes(8).toString('hex'),
      name,
      set_name: setName,
      set_symbol: setSymbol,
      number: String(c.number || '').trim().slice(0, 40),
      condition: CONDITIONS.has(c.condition) ? c.condition : 'NM',
      variant: VARIANTS.has(c.variant) ? c.variant : 'Normal',
      price: Math.round(price * 100) / 100,
      qty,
      status: STATUSES.has(c.status) ? c.status : 'draft',
      image: String(c.image || '').trim().slice(0, 500),
      notes: String(c.notes || '').trim().slice(0, 2000),
      artist: String(c.artist || '').trim().slice(0, 120),
    });
  }

  if (!rows.length) {
    return res.status(400).json({
      error: 'Nothing to import — set a quantity of at least 1 on the cards you want to add.',
    });
  }
  if (refuseUnconfirmedOverwrite(req, res, rows)) return;

  const merged = insertOrMergeRows(rows);

  res.status(201).json({ imported: rows.length, merged });

  telegram.queueRestock(setName, rows);
});

/**
 * Same shape as the set-import rows above, but each row carries its own set_name/
 * set_symbol instead of one shared per request — the Pokemon-name search results can
 * span several sets, so "Add Selected" from there has no single set to attach to.
 */
router.post('/products/bulk-cards', (req, res) => {
  const body = req.body || {};
  const cards = Array.isArray(body.cards) ? body.cards : [];

  if (!cards.length) return res.status(400).json({ error: 'No cards were sent.' });
  if (cards.length > MAX_SET_IMPORT_ROWS) {
    return res.status(400).json({
      error: `That is ${cards.length} cards; the limit is ${MAX_SET_IMPORT_ROWS} per import.`,
    });
  }

  const rows = [];
  for (const c of cards) {
    const name = String((c && c.name) || '').trim().slice(0, 160);
    const qty = Number.parseInt(c && c.qty, 10);
    if (!name || !Number.isInteger(qty) || qty <= 0) continue;

    const price = Number(c.price);
    if (!Number.isFinite(price) || price < 0) continue;

    rows.push({
      id: 'p' + crypto.randomBytes(8).toString('hex'),
      name,
      set_name: String(c.setName || '').trim().slice(0, 160),
      set_symbol: String(c.setSymbol || '').trim().slice(0, 500),
      number: String(c.number || '').trim().slice(0, 40),
      condition: CONDITIONS.has(c.condition) ? c.condition : 'NM',
      variant: VARIANTS.has(c.variant) ? c.variant : 'Normal',
      price: Math.round(price * 100) / 100,
      qty,
      status: STATUSES.has(c.status) ? c.status : 'draft',
      image: String(c.image || '').trim().slice(0, 500),
      notes: '',
      artist: String(c.artist || '').trim().slice(0, 120),
    });
  }

  if (!rows.length) {
    return res.status(400).json({
      error: 'Nothing to import — set a quantity of at least 1 on the cards you want to add.',
    });
  }
  if (refuseUnconfirmedOverwrite(req, res, rows)) return;

  const merged = insertOrMergeRows(rows);

  res.status(201).json({ imported: rows.length, merged });

  // Rows can span multiple sets here, so restock notifications are grouped per set
  // rather than the single queueRestock(setName, rows) call bulk-set above can use.
  const bySet = new Map();
  for (const row of rows) {
    if (!bySet.has(row.set_name)) bySet.set(row.set_name, []);
    bySet.get(row.set_name).push(row);
  }
  for (const [setName, setRows] of bySet) telegram.queueRestock(setName, setRows);
});

/* ------------------------------------------------------ claim sale leftovers --- */

// Unclaimed claim sale cards list themselves on /leftovers on a timer (claimSale.autoRun).
// These routes let the seller look at one sale and list cards early.
router.post('/claim-sales/scan', async (req, res) => {
  try {
    res.json(await claimSale.scanSale({ date: String((req.body && req.body.date) || '') }));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[claim-sale] scan failed:', err);
    res.status(502).json({ error: 'Could not read the claim channel: ' + err.message });
  }
});

// Claim sale orders (built automatically by src/claimSale.js), for the tracker on the
// Claim Sales page: one row per buyer per sale.
const claimOrders = db.prepare(
  "SELECT * FROM orders WHERE source = 'claim' ORDER BY claim_sale DESC, created_at DESC LIMIT 2000"
);
const setBilled = db.prepare("UPDATE orders SET billed_at = ?, updated_at = datetime('now') WHERE id = ? AND source = 'claim'");
const setDelivery = db.prepare(
  `UPDATE orders SET delivery = @delivery, fee = @fee, total = subtotal - discount + @fee, billed_at = @billed_at,
     pickup_show = CASE WHEN @delivery = 'Self-Pickup' THEN pickup_show ELSE '' END,
     pickup_label = CASE WHEN @delivery = 'Self-Pickup' THEN pickup_label ELSE '' END,
     updated_at = datetime('now') WHERE id = @id AND source = 'claim'`
);
const CLAIM_DELIVERY = { mail: 'Tracked Mailing', mailpaid: 'Tracked Mailing (Paid)', hold: 'Hold Mailing', holdpaid: 'Hold Mailing (Paid)', pickup: 'Self-Pickup' };

/** The Telegram link for a claim post, or '' when the channel has no public @name. */
function claimPostLink(ref, postId) {
  return postId && ref && ref.startsWith('@') ? `https://t.me/${ref.slice(1)}/${postId}` : '';
}

function toClaimOrder(o, ref = claimSale.channelRef(getSettings().claimTelegram)) {
  return {
    id: o.id,
    sale: o.claim_sale,
    buyer: o.buyer,
    telegram: o.telegram,
    delivery: o.delivery,
    // Where they collect, when they chose an event ('' otherwise).
    pickupLabel: o.pickup_label || '',
    subtotal: o.subtotal,
    fee: o.fee,
    total: o.total,
    status: o.status,
    billed: Boolean(o.billed_at),
    // When the bill was sent (ISO), so the tracker can flag payments that are overdue.
    billedAt: o.billed_at || '',
    createdAt: o.created_at,
    // SingPost tracking number and link ('' = none yet).
    ...orders.trackingFields(o),
    // Whether the bot can message this buyer about the order (their Telegram ID is known).
    telegramLinked: Boolean(o.telegram_user_id),
    items: orders.getOrderItems(o.id).map((i) => ({
      id: i.id,
      label: i.label || [i.name, i.number, i.set_name].filter(Boolean).join(' '),
      price: i.price,
      image: i.image,
      postId: i.claim_post_id,
      // Built here from the same parser the userbot uses, so a channel saved as a
      // t.me URL still links correctly (and a numeric id gives no broken link).
      link: claimPostLink(ref, i.claim_post_id),
    })),
  };
}

/* ---------------------------------------------------- post a claim sale --- */
// The seller prepares a claim sale here and the bot posts it (src/claimPoster.js).

const sendResult = (res, r) => (r.ok ? res.json(r.sale || { ok: true }) : res.status(r.status || 400).json({ error: r.error }));

router.get('/bot-sale', async (req, res) => {
  res.json({
    sale: claimPoster.currentSale(),
    last: claimPoster.latestSale(),
    channel: await claimPoster.channelStatus(),
    defaults: claimPoster.defaults(),
  });
});
router.post('/bot-sale/new', (req, res) => res.json(claimPoster.newSale()));
router.patch('/bot-sale', (req, res) => sendResult(res, claimPoster.updateSale(req.body || {})));
router.post('/bot-sale/cards', (req, res) => sendResult(res, claimPoster.addCard((req.body || {}).photo, (req.body || {}).back || '')));
router.patch('/bot-sale/cards/:id', (req, res) => {
  const body = req.body || {};
  if (body.back !== undefined) return sendResult(res, claimPoster.setBackPhoto(req.params.id, body.back));
  sendResult(res, claimPoster.updateCard(req.params.id, body));
});
router.post('/bot-sale/cards/:id/swap', (req, res) => sendResult(res, claimPoster.swapPhotos(req.params.id)));
router.post('/bot-sale/cards/:id/merge-up', (req, res) => sendResult(res, claimPoster.mergeIntoAbove(req.params.id)));
router.delete('/bot-sale/cards/:id', (req, res) => sendResult(res, claimPoster.removeCard(req.params.id)));
router.post('/bot-sale/cards/:id/move', (req, res) => sendResult(res, claimPoster.moveCard(req.params.id, Number((req.body || {}).dir))));
router.post('/bot-sale/cards/:id/test', async (req, res) => sendResult(res, await claimPoster.testCard(req.params.id)));
router.post('/bot-sale/schedule', async (req, res) => sendResult(res, await claimPoster.schedule()));
router.post('/bot-sale/start-now', async (req, res) => sendResult(res, await claimPoster.startNow()));
router.post('/bot-sale/status', (req, res) => {
  const status = String((req.body || {}).status || '');
  if (!['paused', 'draft', 'stopped'].includes(status)) return res.status(400).json({ error: 'Unknown action.' });
  sendResult(res, claimPoster.setStatus(status));
});
// Tidies a typed card name into the full name, number and set (the same matcher the
// claim reader uses), so captions are consistent: "togetic 16 neo" → "Togetic 16 Neo Genesis".
router.post('/bot-sale/check', async (req, res) => {
  const title = String((req.body || {}).title || '').trim();
  if (!title) return res.json({ suggestion: '' });
  const parsed = claimSale.parseCaption(title + '\n$1');
  // A slow card database shouldn't hold up typing: give up after 4 seconds.
  const card = await Promise.race([
    claimSale.matchCard(parsed).catch(() => ({ matched: false })),
    new Promise((r) => setTimeout(() => r({ matched: false }), 4000)),
  ]);
  if (!card.matched) return res.json({ suggestion: '', matched: false });
  const variant = parsed.variant && parsed.variant !== 'Normal' ? ' ' + parsed.variant : '';
  const suggestion = [card.name, card.number, card.set].filter(Boolean).join(' ') + variant;
  res.json({ matched: true, suggestion, image: card.image || '' });
});

// Show-day pickup list (Trade Shows tab): everyone collecting at a show, by buyer.
const pickupOrdersFor = db.prepare(
  `SELECT * FROM orders WHERE delivery = 'Self-Pickup' AND pickup_show = ? AND status <> 'cancelled'
   ORDER BY lower(COALESCE(NULLIF(telegram, ''), buyer)), created_at`
);
const pickupCounts = db.prepare(
  `SELECT pickup_show AS show, COUNT(*) AS orders,
     SUM(CASE WHEN status IN ('mailed', 'completed') THEN 1 ELSE 0 END) AS collected
   FROM orders WHERE delivery = 'Self-Pickup' AND pickup_show <> '' AND status <> 'cancelled' GROUP BY pickup_show`
);
const COLLECTED = new Set(['mailed', 'completed']);
// Buyers who chose a show on their My Claims page. With no unpaid bill at the time, that
// choice only sets aside claims billed later, so it leaves no Self-Pickup order behind.
const choicesForShow = db.prepare('SELECT * FROM collect_choices WHERE show_id = ?');
// A buyer's bills not handed over or shipped yet, whatever their delivery.
const unshippedFor = db.prepare(
  `SELECT * FROM orders WHERE status IN ('awaiting payment', 'paid', 'packed')
   AND ((@uid > 0 AND telegram_user_id = @uid) OR (@handle <> '' AND lower(telegram) = lower(@handle)))
   ORDER BY created_at`
);
const lastOrderOf = db.prepare(
  `SELECT buyer, telegram FROM orders
   WHERE (@uid > 0 AND telegram_user_id = @uid) OR (@handle <> '' AND lower(telegram) = lower(@handle))
   ORDER BY created_at DESC LIMIT 1`
);
const moveToPickup = db.prepare(
  `UPDATE orders SET delivery = 'Self-Pickup', pickup_show = @show, pickup_label = @label,
     fee = @fee, total = subtotal - discount + @fee,
     billed_at = CASE WHEN fee <> @fee THEN '' ELSE billed_at END, updated_at = datetime('now')
   WHERE id = @id AND status IN ('awaiting payment', 'paid', 'packed')`
);

const pickupItems = (o) =>
  orders.getOrderItems(o.id).map((i) => ({
    label: i.label || [i.name, i.number, i.set_name].filter(Boolean).join(' '),
    price: i.price,
  }));

router.get('/pickups', (req, res) => {
  const counts = new Map(pickupCounts.all().map((r) => [r.show, r]));
  const shows = pickup.upcomingEvents().map((s) => ({
    id: s.id,
    label: s.label,
    startDate: s.startDate,
    closes: s.closes,
    closesLabel: pickup.closeLabel(s.closes),
    open: s.open,
    orders: (counts.get(s.id) || {}).orders || 0,
    collected: (counts.get(s.id) || {}).collected || 0,
  }));
  const id = String(req.query.show || '') || (shows[0] && shows[0].id) || '';
  const buyers = new Map();
  for (const o of id ? pickupOrdersFor.all(id) : []) {
    const key = o.telegram_user_id ? 'id:' + o.telegram_user_id : (o.telegram || o.buyer || o.id).toLowerCase();
    if (!buyers.has(key)) buyers.set(key, { key, buyer: o.buyer, telegram: o.telegram, uid: o.telegram_user_id || 0, orders: [], waiting: [] });
    buyers.get(key).orders.push({
      id: o.id,
      source: o.source || 'store',
      status: o.status,
      total: o.total,
      collected: COLLECTED.has(o.status),
      items: pickupItems(o),
    });
  }

  // Everyone who chose this show but isn't listed yet (nothing set aside for it).
  if (id) {
    const listed = (uid, handle) =>
      [...buyers.values()].find(
        (b) => (uid > 0 && b.uid === uid) || (handle && String(b.telegram || '').toLowerCase() === handle.toLowerCase())
      );
    for (const c of choicesForShow.all(id)) {
      const uid = Number(c.telegram_user_id) || 0;
      const handle = c.username ? '@' + c.username : '';
      const b = listed(uid, handle);
      if (b) {
        b.chose = true;
        continue;
      }
      const last = lastOrderOf.get({ uid, handle }) || {};
      buyers.set('id:' + uid, {
        key: 'id:' + uid,
        buyer: last.buyer || c.username || '',
        telegram: last.telegram || handle,
        uid,
        chose: true,
        orders: [],
        waiting: [],
      });
    }
    // Each listed buyer's other bills still to go out (mailing or on hold), so cards
    // they meant to collect aren't left behind; "Collect here" moves one to this show.
    const listedIds = new Set([...buyers.values()].flatMap((b) => b.orders.map((o) => o.id)));
    for (const b of buyers.values()) {
      const handle = b.telegram && b.telegram.startsWith('@') ? b.telegram : '';
      for (const o of unshippedFor.all({ uid: b.uid || 0, handle })) {
        if (listedIds.has(o.id)) continue;
        // Set aside for a different show: that show's list has it.
        if (o.delivery === 'Self-Pickup' && o.pickup_show && o.pickup_show !== id) continue;
        listedIds.add(o.id);
        b.waiting.push({ id: o.id, source: o.source || 'store', status: o.status, delivery: o.delivery, fee: o.fee, total: o.total, items: pickupItems(o) });
      }
    }
  }
  res.json({ shows, show: id, buyers: [...buyers.values()].map(({ uid, ...b }) => b) });
});

// Sets one of a buyer's bills aside for collection at this show (from the pickup list).
// An unpaid bill drops its mailing fee; a paid one keeps what was paid (refund or credit
// it yourself if you want to).
router.post('/pickups/:id/move', (req, res) => {
  const row = orders.findOrder(req.params.id);
  if (!row || !['awaiting payment', 'paid', 'packed'].includes(row.status)) {
    return res.status(404).json({ error: 'That bill has already gone out or was cancelled.' });
  }
  const show = pickup.resolveEvent(String((req.body && req.body.show) || ''));
  if (!show) return res.status(400).json({ error: 'That show is over or no longer listed.' });
  const fee = row.status === 'awaiting payment' ? 0 : Number(row.fee) || 0;
  moveToPickup.run({ id: row.id, show: show.id, label: show.label, fee });
  res.json({ ok: true });
});

// Handed over at the table. Unpaid: paid first (marks the cards sold, as Paid always does),
// without the "payment received" message since they're standing right there.
router.post('/pickups/:id/collected', (req, res) => {
  const row = orders.findOrder(req.params.id);
  if (!row || row.delivery !== 'Self-Pickup') return res.status(404).json({ error: 'Self-collect order not found.' });
  if (row.status === 'cancelled') return res.status(409).json({ error: 'This order is cancelled.' });
  const undo = req.body && req.body.collected === false;
  if (undo) {
    if (!COLLECTED.has(row.status)) return res.json({ ok: true });
    const r = orders.advanceOrderStatus(row.id, 'packed');
    return r.ok ? res.json({ ok: true }) : res.status(r.httpStatus).json({ error: r.error });
  }
  if (COLLECTED.has(row.status)) return res.json({ ok: true });
  if (row.status === 'awaiting payment') {
    const paid = orders.advanceOrderStatus(row.id, 'paid', { reason: 'at-table' });
    if (!paid.ok) return res.status(paid.httpStatus).json({ error: paid.error });
  }
  const r = orders.advanceOrderStatus(row.id, 'mailed');
  return r.ok ? res.json({ ok: true }) : res.status(r.httpStatus).json({ error: r.error });
});

// The general self-collect link (Trade Shows tab): opens the buyer's My Claims page, in
// the Telegram app when the Mini App is on, where they opt in to collect at a show.
router.get('/collect-link', (req, res) => {
  res.json({
    website: channelHub.siteLink('/collect').replace(/[?&]src=[^&#]*/, ''),
    telegram: channelHub.appLink(channelHub.siteLink('/account#claims')),
    upcoming: pickup.upcomingEvents().length,
  });
});

router.get('/claim-orders', (req, res) => {
  const ref = claimSale.channelRef(getSettings().claimTelegram);
  res.json(claimOrders.all().map((o) => toClaimOrder(o, ref)));
});

router.patch('/claim-orders/:id', (req, res) => {
  const body = req.body || {};
  const row = orders.findOrder(req.params.id);
  if (!row || row.source !== 'claim') return res.status(404).json({ error: 'Claim order not found.' });

  if (body.delivery !== undefined) {
    const delivery = CLAIM_DELIVERY[body.delivery];
    if (!delivery) return res.status(400).json({ error: 'Unknown delivery option.' });
    const fee = delivery === 'Tracked Mailing' ? Math.round(Number(getSettings().mailing || 0) * 100) / 100 : 0;
    // A different total makes an unpaid bill out of date.
    const billedAt = row.status === 'awaiting payment' && fee !== row.fee ? '' : row.billed_at;
    setDelivery.run({ id: row.id, delivery, fee, billed_at: billedAt });
  }
  if (body.billed !== undefined) setBilled.run(body.billed ? new Date().toISOString() : '', row.id);
  const tracking = body.trackingNumber === undefined ? undefined : String(body.trackingNumber);
  if (body.status !== undefined) {
    // A tracking number sent with 'mailed' is saved first, so the buyer's message has it.
    const result = orders.advanceOrderStatus(row.id, String(body.status), { trackingNumber: tracking });
    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  } else if (tracking !== undefined) {
    const result = orders.setTrackingNumber(row.id, tracking);
    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  }
  res.json(toClaimOrder(orders.findOrder(row.id)));
});

// The buyer backed out of one card: off the bill and onto /leftovers.
router.delete('/claim-orders/:id/items/:itemId', async (req, res) => {
  const row = orders.findOrder(req.params.id);
  if (!row || row.source !== 'claim') return res.status(404).json({ error: 'Claim order not found.' });
  const item = orders.getOrderItems(row.id).find((i) => String(i.id) === String(req.params.itemId));
  if (!item) return res.status(404).json({ error: 'That card is not on this order.' });
  try {
    const result = await claimSale.unclaimItem(item.id);
    const left = orders.findOrder(row.id);
    res.json({ ...result, order: left ? toClaimOrder(left) : null });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[claim-sale] unclaim failed:', err);
    res.status(500).json({ error: 'Could not remove that card: ' + err.message });
  }
});

router.post('/claim-sales/list-now', async (req, res) => {
  const postIds = Array.isArray(req.body && req.body.postIds) ? req.body.postIds.slice(0, 500) : [];
  if (!postIds.length) return res.status(400).json({ error: 'Tick at least one card to list.' });
  try {
    res.status(201).json(await claimSale.listNow({ postIds }));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[claim-sale] list-now failed:', err);
    res.status(502).json({ error: 'Could not list those cards: ' + err.message });
  }
});

// The seller sold a leftover outside the comments (a DM, a deal): onto the buyer's bill,
// at the price they agreed.
router.post('/claim-sales/sell-leftover', (req, res) => {
  const b = req.body || {};
  try {
    res.status(201).json(claimSale.sellLeftover({ productId: b.productId, buyer: b.buyer, price: b.price }));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[claim-sale] sell leftover failed:', err);
    res.status(500).json({ error: 'Could not add that claim: ' + err.message });
  }
});

router.get('/claim-sales/status', (req, res) => {
  res.json(claimSale.getStatus());
});

router.post('/claim-sales/run', async (req, res) => {
  const summary = await claimSale.autoRun();
  // Another check already running: a deliberate skip, not a failure.
  if (summary.error) {
    return res
      .status(summary.skipped ? 409 : 502)
      .json(summary.skipped ? { error: summary.error, skipped: summary.skipped } : { error: summary.error });
  }
  res.json({
    listed: summary.listed.length,
    pulled: summary.pulled.length,
    // Late claims that had already sold on the site (not billed; the seller sorts them out).
    conflicts: summary.pulled.filter((p) => !p.wasOnSale).length,
    claimed: summary.claimed,
    expired: summary.expired.length,
    // Listings whose comments are re-read on a later run (capped per run).
    deferred: summary.deferred || 0,
    // Whether unclaimed cards are listed (Settings → Claim Sale Leftovers).
    listing: summary.listing !== false,
  });
});

/* --------------------------------------------------------------- uploads --- */

const ALLOWED_IMAGE = new Map([
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
]);

// Buffered in memory (not written to disk) so sharp can downscale/re-encode it first —
// a phone photo straight off the camera is often 10-20x the size it needs to be for the web.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 6 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_IMAGE.has(file.mimetype)) {
      return cb(new Error('Only JPG, PNG, WEBP or GIF images are allowed.'));
    }
    cb(null, true);
  },
});

const MAX_IMAGE_DIMENSION = 1400;

/** Downscales to a sane max size and re-encodes; never upscales a smaller source. */
async function processImage(buffer, mimetype) {
  let img = sharp(buffer, { animated: mimetype === 'image/gif' })
    .rotate() // respects EXIF orientation, which phone cameras rely on
    .resize({
      width: MAX_IMAGE_DIMENSION,
      height: MAX_IMAGE_DIMENSION,
      fit: 'inside',
      withoutEnlargement: true,
    });

  switch (mimetype) {
    case 'image/jpeg':
      return img.jpeg({ quality: 82, mozjpeg: true }).toBuffer();
    case 'image/png':
      return img.png({ compressionLevel: 8 }).toBuffer();
    case 'image/webp':
      return img.webp({ quality: 82 }).toBuffer();
    case 'image/gif':
      return img.gif().toBuffer();
    default:
      return buffer;
  }
}

// About the width the storefront grid, rails and cart show an image at (with room for
// high-density screens), instead of the full 1400px upload.
const THUMB_WIDTH = 400;

/**
 * Writes the small "<name>-thumb<ext>" copy next to an upload. The storefront falls back
 * to the full image when a thumb is missing, so a failure is only logged, never thrown.
 */
async function writeThumbnail(processed, mimetype, filename) {
  try {
    const img = sharp(processed, { animated: mimetype === 'image/gif' }).resize({
      width: THUMB_WIDTH,
      withoutEnlargement: true,
    });
    let out;
    switch (mimetype) {
      case 'image/jpeg':
        out = await img.jpeg({ quality: 78, mozjpeg: true }).toBuffer();
        break;
      case 'image/png':
        out = await img.png({ compressionLevel: 8 }).toBuffer();
        break;
      case 'image/webp':
        out = await img.webp({ quality: 78 }).toBuffer();
        break;
      case 'image/gif':
        out = await img.gif().toBuffer();
        break;
      default:
        return;
    }
    await fs.promises.writeFile(path.join(UPLOAD_DIR, thumbName(filename)), out);
  } catch (err) {
    console.error('[upload] thumbnail failed:', err.message);
  }
}

router.post('/upload', (req, res) => {
  upload.single('image')(req, res, async (err) => {
    if (err) {
      const message =
        err.code === 'LIMIT_FILE_SIZE' ? 'Image must be under 6 MB.' : err.message;
      return res.status(400).json({ error: message });
    }
    if (!req.file) return res.status(400).json({ error: 'No image received.' });

    try {
      const processed = await processImage(req.file.buffer, req.file.mimetype);
      const ext = ALLOWED_IMAGE.get(req.file.mimetype) || '.bin';
      const filename = crypto.randomBytes(12).toString('hex') + ext;
      await fs.promises.writeFile(path.join(UPLOAD_DIR, filename), processed);
      await writeThumbnail(processed, req.file.mimetype, filename);
      res.status(201).json({ url: '/uploads/' + filename });
    } catch (procErr) {
      console.error('[upload] image processing failed:', procErr);
      res.status(500).json({ error: 'Could not process that image.' });
    }
  });
});

/* ---------------------------------------------------------------- orders --- */

function toAdminOrder(row, items) {
  return {
    id: row.id,
    buyer: row.buyer,
    telegram: row.telegram,
    email: row.email,
    phone: row.phone,
    address: row.address,
    delivery: row.delivery,
    pickupLabel: row.pickup_label || '',
    subtotal: row.subtotal,
    discount: row.discount,
    promoCode: row.promo_code,
    creditUsed: row.credit_used || 0,
    fee: row.fee,
    total: row.total,
    status: row.status,
    notifyState: row.notify_state,
    notifyError: row.notify_error,
    createdAt: row.created_at,
    source: row.source || 'store',
    claimSale: row.claim_sale || '',
    // SingPost tracking number and link ('' = none yet).
    ...orders.trackingFields(row),
    // Whether the bot can message this buyer about the order (they checked out logged in).
    telegramLinked: Boolean(row.telegram_user_id),
    items: (items || []).map((i) => ({
      id: i.product_id,
      name: i.name,
      set: i.set_name,
      number: i.number,
      condition: i.condition,
      variant: i.variant,
      price: i.price,
      image: i.image,
    })),
  };
}

// Every online shop order, uncapped. Claim sale orders are left out (they have their own
// page and endpoint), so a busy claim sale can never push shop orders off this list.
router.get('/orders', (req, res) => {
  res.json(orders.listShopOrders().map(({ row, items }) => toAdminOrder(row, items)));
});

// The dashboard's latest few orders of any kind, shop and claim sale.
// Must come before /orders/:id, like export.csv below.
router.get('/orders/recent', (req, res) => {
  res.json(orders.listRecentOrders(5).map((row) => toAdminOrder(row, [])));
});

// Must come before /orders/:id or that route would swallow this path as an id lookup.
const ORDER_EXPORT_HEADERS = [
  'order_id', 'date', 'buyer', 'telegram', 'email', 'phone', 'delivery',
  'card', 'set', 'number', 'condition', 'variant', 'price', 'status', 'tracking_number',
];

router.get('/orders/export.csv', (req, res) => {
  const rows = [];
  // ?source=store or ?source=claim narrows the export to one kind of order.
  const source = ['store', 'claim'].includes(req.query.source) ? req.query.source : '';
  // Every order of that source, uncapped: this file is the seller's bookkeeping record.
  for (const { row: o, items } of orders.listOrdersForExport(source)) {
    const base = {
      order_id: o.id,
      date: o.created_at,
      buyer: o.buyer,
      telegram: o.telegram,
      email: o.email,
      phone: o.phone,
      delivery: o.delivery,
      status: o.status,
      tracking_number: o.tracking_number || '',
    };
    if (!items.length) {
      rows.push({ ...base, card: '', set: '', number: '', condition: '', variant: '', price: '' });
      continue;
    }
    for (const item of items) {
      rows.push({
        ...base,
        card: item.name,
        set: item.set_name,
        number: item.number,
        condition: item.condition,
        variant: item.variant,
        price: item.price.toFixed(2),
      });
    }
  }
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="crazed-tcg-orders-${stamp}.csv"`);
  res.send(csv.stringify(ORDER_EXPORT_HEADERS, rows));
});

// Restoring a cancelled order, shop or claim sale (src/orders.js restoreOrder). Kept with
// the other fixed paths, ahead of the /orders/:id routes below.
// What a restore would do: each card, available or why not, and the totals without them.
router.get('/orders/:id/restore-preview', (req, res) => {
  const preview = orders.restorePreview(req.params.id);
  if (!preview) return res.status(404).json({ error: 'Order not found.' });
  res.json(preview);
});

// body: { status: 'awaiting payment' | 'paid', dropUnavailable: true to leave off the cards
// that are no longer available }. A 409 carries the current preview, so the admin can show
// what changed.
router.post('/orders/:id/restore', (req, res) => {
  const body = req.body || {};
  const result = orders.restoreOrder(req.params.id, {
    status: String(body.status || ''),
    dropUnavailable: body.dropUnavailable === true,
  });
  if (!result.ok) {
    return res.status(result.httpStatus).json({
      error: result.error,
      ...(result.code ? { code: result.code } : {}),
      ...(result.preview ? { preview: result.preview } : {}),
    });
  }
  res.json({
    ...toAdminOrder(result.order, result.items),
    // The cards left off because they were no longer available.
    dropped: result.dropped.map((i) => ({ name: i.name, set: i.set_name, number: i.number, price: i.price })),
  });
});

router.get('/orders/:id', (req, res) => {
  const row = orders.findOrder(req.params.id);
  if (!row) return res.status(404).json({ error: 'Order not found.' });
  res.json(toAdminOrder(row, orders.getOrderItems(row.id)));
});

router.post('/orders/:id/status', (req, res) => {
  // Cancelling a mailed/completed order is refused unless the seller explicitly confirmed
  // the cards came back (restockShipped: true), since it puts them back on sale.
  // An optional trackingNumber is saved with the new status (marking an order mailed),
  // so the buyer's Telegram message can include the tracking link.
  const body = req.body || {};
  const result = orders.advanceOrderStatus(req.params.id, body.status, {
    restockShipped: Boolean(body.restockShipped === true),
    trackingNumber: body.trackingNumber === undefined ? undefined : String(body.trackingNumber),
  });
  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.json(toAdminOrder(result.order, result.items));
});

// Edits an order's own details. For now only the SingPost tracking number ('' clears it).
// A new number on an order that has already gone out is sent to the buyer on Telegram.
router.patch('/orders/:id', (req, res) => {
  const body = req.body || {};
  if (body.trackingNumber === undefined) return res.status(400).json({ error: 'Nothing to change.' });
  const result = orders.setTrackingNumber(req.params.id, String(body.trackingNumber));
  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  res.json(toAdminOrder(result.order, result.items));
});

/**
 * Only cancelled or completed orders can be deleted — both are terminal states where
 * stock has already been settled (restocked on cancel, sold on completion), so removing
 * the record can't silently strand reserved inventory.
 */
router.delete('/orders/:id', (req, res) => {
  const row = orders.findOrder(req.params.id);
  if (!row) return res.status(404).json({ error: 'Order not found.' });

  if (row.status !== 'cancelled' && row.status !== 'completed') {
    return res.status(409).json({
      error: 'Only cancelled or completed orders can be deleted. Cancel it first to release the stock.',
    });
  }

  db.prepare('DELETE FROM orders WHERE id = ?').run(row.id);
  res.json({ ok: true });
});

router.post('/orders/:id/notify', async (req, res) => {
  const row = orders.findOrder(req.params.id);
  if (!row) return res.status(404).json({ error: 'Order not found.' });

  const result = await telegram.notifyNewOrder(row, orders.getOrderItems(row.id));
  if (!result.ok) return res.status(502).json({ error: result.reason });
  res.json({ ok: true });
});

/* ----------------------------------------------------------- trade shows --- */

function toAdminTradeShow(row) {
  return {
    id: row.id,
    venue: row.venue,
    location: row.location,
    startDate: row.start_date,
    endDate: row.end_date || '',
    tableNo: row.table_no,
  };
}

const allTradeShows = db.prepare('SELECT * FROM trade_shows ORDER BY start_date ASC');
const oneTradeShow = db.prepare('SELECT * FROM trade_shows WHERE id = ?');
const insertTradeShow = db.prepare(
  `INSERT INTO trade_shows (id, venue, location, start_date, end_date, table_no)
   VALUES (@id, @venue, @location, @start_date, @end_date, @table_no)`
);
const updateTradeShow = db.prepare(
  `UPDATE trade_shows SET venue = @venue, location = @location, start_date = @start_date,
     end_date = @end_date, table_no = @table_no
   WHERE id = @id`
);
const deleteTradeShow = db.prepare('DELETE FROM trade_shows WHERE id = ?');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function readTradeShowBody(body) {
  const errors = [];

  const venue = String(body.venue || '').trim().slice(0, 120);
  if (!venue) errors.push('Venue is required.');

  const startDate = String(body.startDate || '').trim();
  if (!DATE_RE.test(startDate)) errors.push('Start date must be a valid date.');

  let endDate = String(body.endDate || '').trim();
  if (endDate && !DATE_RE.test(endDate)) errors.push('End date must be a valid date.');
  if (endDate && DATE_RE.test(startDate) && DATE_RE.test(endDate) && endDate < startDate) {
    errors.push('End date must be on or after the start date.');
  }
  if (!endDate) endDate = null;

  return {
    errors,
    values: {
      venue,
      location: String(body.location || '').trim().slice(0, 120),
      start_date: startDate,
      end_date: endDate,
      table_no: String(body.tableNo || '').trim().slice(0, 40),
    },
  };
}

router.get('/trade-shows', (req, res) => {
  res.json(allTradeShows.all().map(toAdminTradeShow));
});

router.post('/trade-shows', (req, res) => {
  const { errors, values } = readTradeShowBody(req.body || {});
  if (errors.length) return res.status(400).json({ error: errors.join(' ') });

  const id = 'ts' + crypto.randomBytes(8).toString('hex');
  insertTradeShow.run({ id, ...values });
  res.status(201).json(toAdminTradeShow(oneTradeShow.get(id)));
});

router.put('/trade-shows/:id', (req, res) => {
  const existing = oneTradeShow.get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Trade show not found.' });

  const { errors, values } = readTradeShowBody(req.body || {});
  if (errors.length) return res.status(400).json({ error: errors.join(' ') });

  updateTradeShow.run({ id: existing.id, ...values });
  res.json(toAdminTradeShow(oneTradeShow.get(existing.id)));
});

router.delete('/trade-shows/:id', (req, res) => {
  const existing = oneTradeShow.get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Trade show not found.' });

  deleteTradeShow.run(existing.id);
  res.json({ ok: true });
});

/* ---------------------------------------------------------------- reviews --- */

const toAdminReview = (r) => ({ id: r.id, name: r.name, rating: r.rating, body: r.body, createdAt: r.created_at });
const allReviews = db.prepare('SELECT * FROM reviews ORDER BY created_at DESC');
const oneReview = db.prepare('SELECT * FROM reviews WHERE id = ?');
const insertReview = db.prepare('INSERT INTO reviews (id, name, rating, body) VALUES (@id, @name, @rating, @body)');
const updateReview = db.prepare('UPDATE reviews SET name = @name, rating = @rating, body = @body WHERE id = @id');
const deleteReview = db.prepare('DELETE FROM reviews WHERE id = ?');

function readReviewBody(body) {
  const errors = [];
  const name = String(body.name || '').trim().slice(0, 60);
  if (!name) errors.push('Name is required.');
  const text = String(body.body || '').trim().slice(0, 400);
  if (!text) errors.push('Review text is required.');
  const rating = Math.round(Number(body.rating));
  if (!(rating >= 1 && rating <= 5)) errors.push('Rating must be 1 to 5 stars.');
  return { errors, values: { name, rating, body: text } };
}

router.get('/reviews', (req, res) => {
  res.json(allReviews.all().map(toAdminReview));
});

router.post('/reviews', (req, res) => {
  const { errors, values } = readReviewBody(req.body || {});
  if (errors.length) return res.status(400).json({ error: errors.join(' ') });
  const id = 'rv' + crypto.randomBytes(8).toString('hex');
  insertReview.run({ id, ...values });
  res.status(201).json(toAdminReview(oneReview.get(id)));
});

router.put('/reviews/:id', (req, res) => {
  const existing = oneReview.get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Review not found.' });
  const { errors, values } = readReviewBody(req.body || {});
  if (errors.length) return res.status(400).json({ error: errors.join(' ') });
  updateReview.run({ id: existing.id, ...values });
  res.json(toAdminReview(oneReview.get(existing.id)));
});

router.delete('/reviews/:id', (req, res) => {
  const existing = oneReview.get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Review not found.' });
  deleteReview.run(existing.id);
  res.json({ ok: true });
});

/* ------------------------------------------------------------ promo codes --- */

const PROMO_TYPES = new Set(['percent', 'fixed']);

function toAdminPromo(row) {
  return {
    code: row.code,
    type: row.type,
    value: row.value,
    active: !!row.active,
    maxUses: row.max_uses,
    usedCount: row.used_count,
    expiresAt: row.expires_at || '',
    minSubtotal: row.min_subtotal,
    createdAt: row.created_at,
    // 'manual' (made here), or a member's auto-made 'referral' / 'reward' code.
    kind: row.kind || 'manual',
    ownerTelegramId: row.owner_telegram_id || 0,
  };
}

// The seller's own codes first; members' referral and reward codes after them.
const allPromoCodes = db.prepare(
  "SELECT * FROM promo_codes ORDER BY CASE WHEN COALESCE(kind, 'manual') = 'manual' THEN 0 ELSE 1 END, created_at DESC"
);
const onePromoCode = db.prepare('SELECT * FROM promo_codes WHERE code = ?');
const insertPromoCode = db.prepare(
  `INSERT INTO promo_codes (code, type, value, active, max_uses, expires_at, min_subtotal)
   VALUES (@code, @type, @value, @active, @max_uses, @expires_at, @min_subtotal)`
);
const updatePromoCode = db.prepare(
  `UPDATE promo_codes SET type = @type, value = @value, active = @active,
     max_uses = @max_uses, expires_at = @expires_at, min_subtotal = @min_subtotal
   WHERE code = @code`
);
const deletePromoCode = db.prepare('DELETE FROM promo_codes WHERE code = ?');

function readPromoBody(body) {
  const errors = [];

  const code = String(body.code || '').trim().toUpperCase().slice(0, 24);
  if (!code) errors.push('Code is required.');
  else if (!/^[A-Z0-9-]+$/.test(code)) errors.push('Code may only contain letters, numbers and dashes.');

  const type = PROMO_TYPES.has(body.type) ? body.type : 'percent';

  const value = Number(body.value);
  if (!Number.isFinite(value) || value <= 0) errors.push('Discount value must be greater than 0.');
  else if (type === 'percent' && value > 100) errors.push('Percent discount cannot exceed 100.');

  let maxUses = null;
  if (body.maxUses !== undefined && body.maxUses !== null && String(body.maxUses).trim() !== '') {
    maxUses = Math.round(Number(body.maxUses));
    if (!Number.isFinite(maxUses) || maxUses <= 0) errors.push('Max uses must be a positive whole number.');
  }

  let expiresAt = String(body.expiresAt || '').trim();
  if (expiresAt && !DATE_RE.test(expiresAt)) errors.push('Expiry must be a valid date.');
  if (!expiresAt) expiresAt = null;

  const minSubtotal = body.minSubtotal === undefined || body.minSubtotal === '' ? 0 : Number(body.minSubtotal);
  if (!Number.isFinite(minSubtotal) || minSubtotal < 0) {
    errors.push('Minimum subtotal must be zero or more.');
  }

  return {
    errors,
    code,
    values: {
      type,
      value: Math.round(value * 100) / 100,
      active: body.active === false ? 0 : 1,
      max_uses: maxUses,
      expires_at: expiresAt,
      min_subtotal: Math.round(minSubtotal * 100) / 100,
    },
  };
}

router.get('/promo-codes', (req, res) => {
  res.json(allPromoCodes.all().map(toAdminPromo));
});

router.post('/promo-codes', (req, res) => {
  const { errors, code, values } = readPromoBody(req.body || {});
  if (errors.length) return res.status(400).json({ error: errors.join(' ') });
  if (onePromoCode.get(code)) return res.status(409).json({ error: `Code "${code}" already exists.` });

  insertPromoCode.run({ code, ...values });
  res.status(201).json(toAdminPromo(onePromoCode.get(code)));
});

router.put('/promo-codes/:code', (req, res) => {
  const existingCode = String(req.params.code || '').trim().toUpperCase();
  const existing = onePromoCode.get(existingCode);
  if (!existing) return res.status(404).json({ error: 'Promo code not found.' });

  const { errors, values } = readPromoBody({ ...req.body, code: existingCode });
  if (errors.length) return res.status(400).json({ error: errors.join(' ') });

  updatePromoCode.run({ code: existingCode, ...values });
  res.json(toAdminPromo(onePromoCode.get(existingCode)));
});

router.delete('/promo-codes/:code', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const existing = onePromoCode.get(code);
  if (!existing) return res.status(404).json({ error: 'Promo code not found.' });

  deletePromoCode.run(code);
  res.json({ ok: true });
});

/* -------------------------------------------------------------- settings --- */

router.get('/settings', (req, res) => {
  res.json({ ...getSettings(), telegramConfigured: telegram.isConfigured() });
});

router.put('/settings', (req, res) => {
  const body = req.body || {};
  const patch = {};

  if (body.storeName !== undefined) patch.storeName = String(body.storeName).trim().slice(0, 80);
  if (body.telegram !== undefined) patch.telegram = String(body.telegram).trim().slice(0, 80);
  if (body.claimTelegram !== undefined) patch.claimTelegram = String(body.claimTelegram).trim().slice(0, 80);
  if (body.autoLeftovers !== undefined) patch.autoLeftovers = body.autoLeftovers === 'off' ? 'off' : 'on';
  if (body.buyerUpdates !== undefined) patch.buyerUpdates = body.buyerUpdates === 'off' ? 'off' : 'on';
  if (body.paynowNumber !== undefined) patch.paynowNumber = String(body.paynowNumber).trim().slice(0, 40);
  if (body.billingTemplate !== undefined) patch.billingTemplate = String(body.billingTemplate).slice(0, 4000);
  if (body.leftoverCondition !== undefined) {
    patch.leftoverCondition = CONDITIONS.has(body.leftoverCondition) ? body.leftoverCondition : 'NM';
  }
  if (body.paynow !== undefined) patch.paynow = String(body.paynow).trim().slice(0, 2000);
  if (body.paynowQr !== undefined) patch.paynowQr = String(body.paynowQr).trim().slice(0, 500);
  if (body.paynowPayee !== undefined) {
    patch.paynowPayee = String(body.paynowPayee).trim().slice(0, 120);
  }
  if (body.contactTelegram !== undefined) {
    const handle = String(body.contactTelegram).trim().slice(0, 80);
    if (handle && !/^@[A-Za-z0-9_]{4,32}$/.test(handle)) {
      return res.status(400).json({ error: 'Contact Telegram should look like @yourname.' });
    }
    patch.contactTelegram = handle;
  }

  for (const key of ['priorOrdersShipped', 'priorCardsSold']) {
    if (body[key] === undefined) continue;
    const n = Number(body[key] === '' ? 0 : body[key]);
    if (!Number.isFinite(n) || n < 0 || n > 10000000) {
      return res.status(400).json({ error: 'Earlier sales must be a whole number of zero or more.' });
    }
    patch[key] = Math.round(n);
  }

  if (body.hubIntro !== undefined) patch.hubIntro = String(body.hubIntro).trim().slice(0, 300);
  const alertsChanged = body.restockAlerts !== undefined && (body.restockAlerts === 'on' ? 'on' : 'off') !== getSettings().restockAlerts;
  if (body.restockAlerts !== undefined) patch.restockAlerts = body.restockAlerts === 'on' ? 'on' : 'off';
  const appChanged = body.miniApp !== undefined && (body.miniApp === 'on' ? 'on' : 'off') !== getSettings().miniApp;
  if (body.miniApp !== undefined) patch.miniApp = body.miniApp === 'on' ? 'on' : 'off';
  if (body.hubTopic !== undefined) {
    const raw = String(body.hubTopic).trim().slice(0, 200);
    const topic = channelHub.parseTopicLink(raw);
    if (raw && !topic) {
      return res.status(400).json({
        error: 'Hub Topic Link should be a topic link like https://t.me/crazedtcg/123 (in Telegram: long-press the topic → Copy Link).',
      });
    }
    const group = String(process.env.TELEGRAM_RESTOCK_CHANNEL || '').replace(/^@/, '').toLowerCase();
    if (topic && topic.chat && group && !group.startsWith('-') && topic.chat.toLowerCase() !== group) {
      return res.status(400).json({ error: `That topic link is for @${topic.chat}, but the bot posts to @${group}.` });
    }
    patch.hubTopic = raw;
  }
  if (body.creditEnabled !== undefined) patch.creditEnabled = body.creditEnabled === 'off' ? 'off' : 'on';
  const CREDIT_LIMITS = {
    creditEvery: [1, 100000, 'Spend per reward'],
    creditAmount: [0.01, 10000, 'Credit per reward'],
    creditMaxShare: [1, 100, 'Most of an order credit can pay'],
    creditExpiryMonths: [1, 120, 'Credit expiry'],
  };
  for (const [key, [min, max, label]] of Object.entries(CREDIT_LIMITS)) {
    if (body[key] === undefined) continue;
    const n = Number(body[key]);
    if (!Number.isFinite(n) || n < min || n > max) {
      return res.status(400).json({ error: `${label} must be between ${min} and ${max}.` });
    }
    patch[key] = key === 'creditAmount' || key === 'creditEvery' ? Math.round(n * 100) / 100 : Math.round(n);
  }

  for (const key of ['mailing', 'minimum', 'reservation']) {
    if (body[key] === undefined) continue;
    const n = Number(body[key]);
    if (!Number.isFinite(n) || n < 0) {
      return res.status(400).json({ error: `"${key}" must be a number of zero or more.` });
    }
    patch[key] = key === 'reservation' ? Math.round(n) : Math.round(n * 100) / 100;
  }

  saveSettings(patch);
  // Restock alerts switched: the bot's command menu and the hub post's links follow.
  if ((alertsChanged || appChanged) && process.env.TELEGRAM_BOT_TOKEN) {
    if (alertsChanged) telegram.syncPrivateCommands();
    if (appChanged) telegram.syncMenuButton();
    channelHub.refreshHub().catch(() => {});
  }
  res.json({ ...getSettings(), telegramConfigured: telegram.isConfigured() });
});

router.post('/telegram/test', async (req, res) => {
  const result = await telegram.sendTest();
  if (!result.ok) return res.status(502).json({ error: result.reason });
  res.json({ ok: true });
});

/* ------------------------------------------------------------ dashboard --- */

router.get('/stats', (req, res) => {
  const live = db.prepare("SELECT COUNT(*) n FROM products WHERE status = 'live' AND qty > 0").get().n;
  const reserved = db.prepare("SELECT COUNT(*) n FROM products WHERE status = 'reserved'").get().n;
  const pending = db.prepare("SELECT COUNT(*) n FROM orders WHERE status = 'awaiting payment'").get().n;
  const sales = db
    .prepare(
      "SELECT COALESCE(SUM(total), 0) s FROM orders WHERE status IN ('paid','packed','mailed','completed')"
    )
    .get().s;
  res.json({ live, reserved, pending, sales });
});

/* ------------------------------------------------------------ analytics --- */

// Same "counts as a real sale" definition already used by /stats above.
const SALE_STATUSES = ORDER_FLOW.slice(1); // paid, packed, mailed, completed

// The shop runs on Singapore time (as claim sales do, see claimSale.js), while
// created_at is stored in UTC. Days are counted in shop time, so an order placed at
// 1am belongs to that day, not the one before.
const STORE_TZ_OFFSET_HOURS = 8;
const LOCAL_DAY = `'+${STORE_TZ_OFFSET_HOURS} hours'`;

// Storefront searches that found nothing (src/searchMisses.js), most common first.
// The main Telegram channel as the hub (src/channelHub.js): whether the bot can post and
// edit there, and posting / refreshing the pinned hub post.
router.get('/hub', async (req, res) => {
  await telegram.ensureBotIdentity();
  res.json(await channelHub.adminStatus(telegram.getBotId()));
});

router.post('/hub/post', async (req, res) => {
  const result = await channelHub.postHub();
  if (!result.ok) return res.status(502).json({ error: result.error });
  res.json(result);
});

// The newest restock announcement, and posting it again in the current style.
router.get('/hub/last-restock', (req, res) => {
  res.json({ last: telegram.lastRestockInfo() });
});

router.post('/hub/redo-restock', async (req, res) => {
  const result = await telegram.redoLastRestock();
  if (!result.ok) return res.status(409).json({ error: result.error });
  res.json(result);
});

router.post('/hub/refresh', async (req, res) => {
  const result = await channelHub.refreshHub({ force: true });
  if (!result.ok) return res.status(502).json({ error: result.error });
  res.json(result);
});

// Store credit: every buyer with credit to spend, the total owed, and recent manual
// adjustments; plus adding or taking off credit by hand (e.g. a goodwill top-up).
router.get('/credit', (req, res) => {
  res.json(storeCredit.overview());
});

router.post('/credit/adjust', (req, res) => {
  const body = req.body || {};
  const result = storeCredit.adjust({ handle: body.handle, amount: body.amount, note: body.note });
  if (!result.ok) return res.status(400).json({ error: result.error });
  res.json({ ...storeCredit.overview(), credit: result.credit });
});

router.get('/credit/lookup', (req, res) => {
  const handle = storeCredit.normHandle(req.query.handle);
  if (!handle) return res.status(400).json({ error: 'Enter a Telegram handle, like @name.' });
  const idRow = db
    .prepare('SELECT MAX(telegram_user_id) AS id FROM orders WHERE lower(telegram) = ? AND telegram_user_id > 0')
    .get(handle);
  res.json({ handle, ...storeCredit.creditFor({ id: (idRow && idRow.id) || 0, handle }) });
});

router.get('/search-misses', (req, res) => {
  const rawDays = String(req.query.days || '30');
  const days = rawDays === 'all' ? null : Math.max(1, Math.min(3650, Number(rawDays) || 30));
  let from = null;
  if (days) {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - (days - 1));
    from = d.toISOString().slice(0, 10);
  }
  res.json({ misses: searchMisses.top(from, 30) });
});

router.get('/analytics', (req, res) => {
  const rawDays = String(req.query.days || '30');
  const days = rawDays === 'all' ? null : Number(rawDays) || 30;

  // "Now" shifted into shop time, then read with the UTC getters.
  const today = new Date(Date.now() + STORE_TZ_OFFSET_HOURS * 3600 * 1000);
  const to = today.toISOString().slice(0, 10);
  let from = null;
  if (days) {
    const d = new Date(today);
    d.setUTCDate(d.getUTCDate() - (days - 1)); // inclusive of today
    from = d.toISOString().slice(0, 10);
  }

  const statusPlaceholders = SALE_STATUSES.map(() => '?').join(',');
  const dateSql = from ? `AND date(o.created_at, ${LOCAL_DAY}) >= ?` : '';
  const dateParams = from ? [from] : [];

  const summary = db
    .prepare(
      `SELECT COUNT(*) orders, COALESCE(SUM(total), 0) revenue
       FROM orders o WHERE status IN (${statusPlaceholders}) ${dateSql}`
    )
    .get(...SALE_STATUSES, ...dateParams);

  const units = db
    .prepare(
      `SELECT COUNT(*) n FROM order_items oi JOIN orders o ON oi.order_id = o.id
       WHERE o.status IN (${statusPlaceholders}) ${dateSql}`
    )
    .get(...SALE_STATUSES, ...dateParams).n;

  const dailyRows = db
    .prepare(
      `SELECT date(o.created_at, ${LOCAL_DAY}) day, SUM(o.total) revenue, COUNT(*) orders
       FROM orders o WHERE status IN (${statusPlaceholders}) ${dateSql}
       GROUP BY day ORDER BY day`
    )
    .all(...SALE_STATUSES, ...dateParams);

  const pvDateSql = from ? `AND date(created_at, ${LOCAL_DAY}) >= ?` : '';

  const visitSummary = db
    .prepare(`SELECT COUNT(*) views, COUNT(DISTINCT visitor) uniques FROM page_views WHERE 1=1 ${pvDateSql}`)
    .get(...dateParams);

  const visitDailyRows = db
    .prepare(
      `SELECT date(created_at, ${LOCAL_DAY}) day, COUNT(*) views, COUNT(DISTINCT visitor) uniques
       FROM page_views WHERE 1=1 ${pvDateSql}
       GROUP BY day ORDER BY day`
    )
    .all(...dateParams);

  const topCards = db
    .prepare(
      `SELECT oi.name AS name, oi.set_name AS setName, oi.number AS number,
              COUNT(*) unitsSold, SUM(oi.price) revenue
       FROM order_items oi JOIN orders o ON oi.order_id = o.id
       WHERE o.status IN (${statusPlaceholders}) ${dateSql}
       GROUP BY oi.name, oi.set_name, oi.number
       ORDER BY revenue DESC LIMIT 10`
    )
    .all(...SALE_STATUSES, ...dateParams);

  const topSets = db
    .prepare(
      `SELECT oi.set_name AS setName, COUNT(*) unitsSold, SUM(oi.price) revenue
       FROM order_items oi JOIN orders o ON oi.order_id = o.id
       WHERE o.status IN (${statusPlaceholders}) ${dateSql} AND oi.set_name != ''
       GROUP BY oi.set_name
       ORDER BY revenue DESC LIMIT 10`
    )
    .all(...SALE_STATUSES, ...dateParams);

  // Every status, not just "real sales" — the point here is seeing the whole pipeline.
  const statusRows = db
    .prepare(`SELECT status, COUNT(*) n FROM orders o WHERE 1=1 ${dateSql} GROUP BY status`)
    .all(...dateParams);

  // Zero-fill so the chart has a continuous X-axis; skipped for "all time" since that
  // range has no fixed start to fill from.
  const dailyMap = new Map(dailyRows.map((r) => [r.day, r]));
  const visitMap = new Map(visitDailyRows.map((r) => [r.day, r]));
  const dayRow = (key) => {
    const sales = dailyMap.get(key);
    const visits = visitMap.get(key);
    return {
      date: key,
      revenue: sales ? sales.revenue : 0,
      orders: sales ? sales.orders : 0,
      visitors: visits ? visits.uniques : 0,
      pageViews: visits ? visits.views : 0,
    };
  };

  const daily = [];
  if (from) {
    const cursor = new Date(from);
    const end = new Date(to);
    while (cursor <= end) {
      daily.push(dayRow(cursor.toISOString().slice(0, 10)));
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
  } else {
    const allDays = new Set([...dailyMap.keys(), ...visitMap.keys()]);
    [...allDays].sort().forEach((day) => daily.push(dayRow(day)));
  }

  const round2 = (n) => Math.round(n * 100) / 100;

  res.json({
    range: { days, from, to },
    summary: {
      revenue: round2(summary.revenue),
      orders: summary.orders,
      avgOrderValue: summary.orders ? round2(summary.revenue / summary.orders) : 0,
      unitsSold: units,
      visitors: visitSummary.uniques,
      pageViews: visitSummary.views,
    },
    daily,
    topCards: topCards.map((r) => ({
      name: r.name,
      set: r.setName,
      number: r.number,
      unitsSold: r.unitsSold,
      revenue: round2(r.revenue),
    })),
    topSets: topSets.map((r) => ({
      set: r.setName,
      unitsSold: r.unitsSold,
      revenue: round2(r.revenue),
    })),
    statusBreakdown: statusRows,
    // Visits and paid orders that came in through a Telegram link (channel posts, the
    // hub post's buttons, the bot's messages).
    telegram: channelHub.telegramTraffic(from, LOCAL_DAY),
  });
});

module.exports = router;
