'use strict';

// Searches on the storefront that found nothing, in either the shop or the leftovers,
// counted per day. Admin → Analytics lists the most common ones, so the seller can see
// which cards people want that aren't in stock. Only the words searched are kept: no IP,
// account or anything else about who searched.

const { db } = require('./db');

db.exec(`
  CREATE TABLE IF NOT EXISTS search_misses (
    query  TEXT NOT NULL,
    day    TEXT NOT NULL,
    n      INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (query, day)
  );
`);

const bump = db.prepare(
  'INSERT INTO search_misses (query, day, n) VALUES (?, ?, 1) ON CONFLICT(query, day) DO UPDATE SET n = n + 1'
);
const listLive = db.prepare(
  "SELECT name, set_name, number, artist, variant, condition FROM products WHERE status = 'live' AND qty > 0"
);
const prune = db.prepare("DELETE FROM search_misses WHERE day < date('now', '-400 days')");

/** Lowercase, accents off, single spaces: "  Pokémon  Card " → "pokemon card". */
function fold(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// The live stock folded for matching, rebuilt at most once a minute.
let hayAt = 0;
let hay = [];
function stockHay() {
  if (Date.now() - hayAt > 60 * 1000) {
    hay = listLive.all().map((p) => fold([p.name, p.set_name, p.number, p.artist, p.variant, p.condition].filter(Boolean).join(' ')));
    hayAt = Date.now();
  }
  return hay;
}

/**
 * Counts `raw` as a search that found nothing, if it really matches no live card (so a
 * stale page or a made-up request can't add noise). Returns true when counted.
 */
function record(raw) {
  const q = fold(raw).slice(0, 60);
  if (q.length < 2 || !/[a-z0-9]/.test(q) || /https?:|www\.|[<>{}]/.test(q)) return false;
  const tokens = q.split(' ');
  if (stockHay().some((h) => tokens.every((t) => h.includes(t)))) return false;
  bump.run(q, new Date().toISOString().slice(0, 10));
  if (Math.random() < 0.01) prune.run();
  return true;
}

/** The most searched-for missing words since `from` (YYYY-MM-DD, or null for all time). */
function top(from, limit = 30) {
  const where = from ? 'WHERE day >= ?' : '';
  return db
    .prepare(
      `SELECT query, SUM(n) AS searches, COUNT(*) AS days, MAX(day) AS lastDay
       FROM search_misses ${where} GROUP BY query ORDER BY searches DESC, lastDay DESC LIMIT ${Number(limit) || 30}`
    )
    .all(...(from ? [from] : []));
}

module.exports = { record, top, fold };
