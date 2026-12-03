'use strict';

// Store credit: buyers earn a fixed amount (default $2) for every block of spending
// (default $20) on online-store cards, counted across all their paid orders. Claim sales
// and claim sale leftovers never earn credit and can't be paid with it.
//
// Each order records what it can earn on (orders.credit_base: its main-shop cards, less
// any promo discount and credit used; 0 for claim sale bills). A balance is never stored.
// It is worked out from the buyer's orders every time:
//   earned  = floor(sum of credit_base on paid orders / every) × amount
//   spent   = credit used on their orders that weren't cancelled
//   + any credit the seller added or took off by hand (credit_adjustments)
// so a cancelled or refunded order is always reflected without bookkeeping that could drift.
//
// Credit expires when the buyer goes `expiryMonths` without an order (or a manual
// adjustment): the count starts afresh after such a gap. It can pay for at most
// `maxShare`% of the main-shop cards in an order (never claim sale leftovers or
// postage), and not together with a promo code.

const { db, getSettings, saveSettings } = require('./db');

db.exec(`
  CREATE TABLE IF NOT EXISTS credit_adjustments (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_user_id  INTEGER NOT NULL DEFAULT 0,
    handle            TEXT NOT NULL DEFAULT '',
    amount            REAL NOT NULL,
    note              TEXT NOT NULL DEFAULT '',
    created_at        TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
const hasCreditColumn = db
  .prepare('PRAGMA table_info(orders)')
  .all()
  .some((c) => c.name === 'credit_used');
if (!hasCreditColumn) db.exec('ALTER TABLE orders ADD COLUMN credit_used REAL NOT NULL DEFAULT 0');
const hasBaseColumn = db
  .prepare('PRAGMA table_info(orders)')
  .all()
  .some((c) => c.name === 'credit_base');
if (!hasBaseColumn) db.exec('ALTER TABLE orders ADD COLUMN credit_base REAL NOT NULL DEFAULT 0');

// Orders placed before the programme started never earn credit; set on first run.
if (!getSettings().creditStart) saveSettings({ creditStart: new Date().toISOString().slice(0, 10) });

const PAID = new Set(['paid', 'packed', 'mailed', 'completed']);
const money2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** The programme's rules from Admin → Settings, as numbers. */
function rules() {
  const s = getSettings();
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    enabled: s.creditEnabled !== 'off',
    every: num(s.creditEvery, 20),
    amount: num(s.creditAmount, 2),
    expiryMonths: Math.round(num(s.creditExpiryMonths, 6)),
    maxShare: Math.min(100, num(s.creditMaxShare, 50)),
    start: /^\d{4}-\d{2}-\d{2}$/.test(s.creditStart || '') ? s.creditStart : '1970-01-01',
  };
}

/** "@Name" → "@name"; '' for anything that isn't a handle. */
function normHandle(h) {
  const v = String(h || '').trim().replace(/^@?/, '@').toLowerCase();
  return /^@[a-z0-9_]{4,32}$/.test(v) ? v : '';
}

const ordersFor = db.prepare(
  `SELECT id, status, source, subtotal, discount, credit_used, credit_base, created_at FROM orders
   WHERE (@id > 0 AND telegram_user_id = @id) OR (@handle <> '' AND lower(telegram) = @handle)`
);
const adjustmentsFor = db.prepare(
  `SELECT amount, note, created_at FROM credit_adjustments
   WHERE (@id > 0 AND telegram_user_id = @id) OR (@handle <> '' AND lower(handle) = @handle)`
);

function addMonths(sqlDate, months) {
  const d = new Date(String(sqlDate).replace(' ', 'T') + (String(sqlDate).length <= 10 ? 'T00:00:00Z' : 'Z'));
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

/**
 * One buyer's credit. `who` is { id, handle } (a Telegram user id and/or @handle).
 * `excludeOrderId` leaves one order out (restoring a cancelled order).
 * → { balance, spentToward, toNext, expiresAt, earned, used, adjusted }
 */
function creditFor(who, { excludeOrderId = '' } = {}) {
  const r = rules();
  const q = { id: Number(who.id) || 0, handle: normHandle(who.handle) };
  if (!q.id && !q.handle) return empty(r);

  const orders = ordersFor.all(q).filter((o) => o.id !== excludeOrderId && o.status !== 'cancelled');
  const adjustments = adjustmentsFor.all(q);

  // Everything that keeps credit alive, oldest first; a gap longer than the expiry
  // period starts the count again from the next one.
  const activity = [
    ...orders.filter((o) => PAID.has(o.status) || o.credit_used > 0).map((o) => o.created_at),
    ...adjustments.map((a) => a.created_at),
  ].sort();
  if (!activity.length) return empty(r);
  let since = activity[0];
  for (let i = 1; i < activity.length; i++) {
    if (addMonths(activity[i - 1], r.expiryMonths) < new Date(activity[i].replace(' ', 'T') + 'Z')) since = activity[i];
  }
  const last = activity[activity.length - 1];
  const expiresAt = addMonths(last, r.expiryMonths);
  if (expiresAt < new Date()) return empty(r);

  const inWindow = (d) => d >= since;
  const spending = orders
    .filter((o) => PAID.has(o.status) && o.source !== 'claim' && inWindow(o.created_at) && o.created_at.slice(0, 10) >= r.start)
    .reduce((sum, o) => sum + Math.max(0, Number(o.credit_base) || 0), 0);
  const earned = Math.floor((spending + 1e-9) / r.every) * r.amount;
  const used = orders.filter((o) => inWindow(o.created_at)).reduce((sum, o) => sum + (Number(o.credit_used) || 0), 0);
  const adjusted = adjustments.filter((a) => inWindow(a.created_at)).reduce((sum, a) => sum + a.amount, 0);
  const balance = money2(Math.max(0, earned + adjusted - used));
  const spentToward = money2(spending % r.every);

  return {
    balance,
    spentToward,
    toNext: money2(r.every - spentToward),
    expiresAt: balance > 0 ? expiresAt.toISOString() : null,
    earned: money2(earned),
    used: money2(used),
    adjusted: money2(adjusted),
  };
}

function empty(r) {
  return { balance: 0, spentToward: 0, toNext: r.every, expiresAt: null, earned: 0, used: 0, adjusted: 0 };
}

/** What an order can earn credit on: its main-shop cards less the promo discount and
    credit used. Claim sale leftovers in the same order don't count. */
function baseFor(shopCardsSubtotal, discount, creditUsed) {
  return money2(Math.max(0, shopCardsSubtotal - (Number(discount) || 0) - (Number(creditUsed) || 0)));
}

/** How much of `balance` one order may use: up to maxShare% of its main-shop cards. */
function usableOn(balance, shopCardsSubtotal) {
  const r = rules();
  return money2(Math.max(0, Math.min(balance, (shopCardsSubtotal * r.maxShare) / 100)));
}

/** What the storefront shows about the programme (no buyer data). */
function publicRules() {
  const r = rules();
  return { enabled: r.enabled, every: r.every, amount: r.amount, expiryMonths: r.expiryMonths, maxShare: r.maxShare };
}

/* ------------------------------------------------------------- seller side --- */

const insertAdjustment = db.prepare(
  'INSERT INTO credit_adjustments (telegram_user_id, handle, amount, note) VALUES (@id, @handle, @amount, @note)'
);
const recentAdjustments = db.prepare('SELECT * FROM credit_adjustments ORDER BY id DESC LIMIT 30');
const allBuyers = db.prepare(
  `SELECT lower(telegram) AS handle, MAX(telegram_user_id) AS id FROM orders
   WHERE telegram <> '' AND status <> 'cancelled' GROUP BY lower(telegram)
   UNION
   SELECT lower(handle) AS handle, MAX(telegram_user_id) AS id FROM credit_adjustments
   WHERE handle <> '' GROUP BY lower(handle)`
);

function adjust({ handle, amount, note }) {
  const h = normHandle(handle);
  if (!h) return { ok: false, error: 'Enter the buyer\'s Telegram handle, like @name.' };
  const a = money2(amount);
  if (!a || Math.abs(a) > 10000) return { ok: false, error: 'Enter an amount, e.g. 5 to add or -5 to take off.' };
  const idRow = db
    .prepare("SELECT MAX(telegram_user_id) AS id FROM orders WHERE lower(telegram) = ? AND telegram_user_id > 0")
    .get(h);
  insertAdjustment.run({ id: (idRow && idRow.id) || 0, handle: h, amount: a, note: String(note || '').trim().slice(0, 200) });
  return { ok: true, credit: creditFor({ id: (idRow && idRow.id) || 0, handle: h }) };
}

/** Every buyer with credit to spend, biggest first, and the total owed. */
function overview() {
  const seen = new Set();
  const rows = [];
  for (const b of allBuyers.all()) {
    const h = normHandle(b.handle);
    if (!h || seen.has(h)) continue;
    seen.add(h);
    const c = creditFor({ id: b.id || 0, handle: h });
    if (c.balance > 0) rows.push({ handle: h, balance: c.balance, expiresAt: c.expiresAt });
  }
  rows.sort((a, b) => b.balance - a.balance);
  return {
    rules: rules(),
    owed: money2(rows.reduce((s, r) => s + r.balance, 0)),
    buyers: rows.slice(0, 100),
    adjustments: recentAdjustments.all(),
  };
}

module.exports = { rules, publicRules, creditFor, usableOn, baseFor, adjust, overview, normHandle, money2 };
