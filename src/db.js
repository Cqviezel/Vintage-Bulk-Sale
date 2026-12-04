'use strict';

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, '..', 'data');

fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'store.db'));

// WAL keeps reads fast while a write is in flight, and survives restarts better.
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS products (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    set_name    TEXT NOT NULL DEFAULT '',
    number      TEXT NOT NULL DEFAULT '',
    condition   TEXT NOT NULL DEFAULT 'NM',
    variant     TEXT NOT NULL DEFAULT 'Normal',
    price       REAL NOT NULL DEFAULT 0,
    qty         INTEGER NOT NULL DEFAULT 0,
    status      TEXT NOT NULL DEFAULT 'draft',
    image       TEXT NOT NULL DEFAULT '',
    notes       TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_products_status ON products(status);

  CREATE TABLE IF NOT EXISTS orders (
    id            TEXT PRIMARY KEY,
    buyer         TEXT NOT NULL,
    telegram      TEXT NOT NULL DEFAULT '',
    email         TEXT NOT NULL DEFAULT '',
    phone         TEXT NOT NULL DEFAULT '',
    address       TEXT NOT NULL DEFAULT '',
    delivery      TEXT NOT NULL DEFAULT 'Tracked Mailing',
    subtotal      REAL NOT NULL DEFAULT 0,
    fee           REAL NOT NULL DEFAULT 0,
    total         REAL NOT NULL DEFAULT 0,
    status        TEXT NOT NULL DEFAULT 'awaiting payment',
    notify_state  TEXT NOT NULL DEFAULT 'pending',
    notify_error  TEXT NOT NULL DEFAULT '',
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at DESC);

  CREATE TABLE IF NOT EXISTS order_items (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id    TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    product_id  TEXT,
    name        TEXT NOT NULL,
    set_name    TEXT NOT NULL DEFAULT '',
    number      TEXT NOT NULL DEFAULT '',
    condition   TEXT NOT NULL DEFAULT '',
    variant     TEXT NOT NULL DEFAULT 'Normal',
    price       REAL NOT NULL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);

  CREATE TABLE IF NOT EXISTS settings (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS admin_users (
    username       TEXT PRIMARY KEY,
    password_hash  TEXT NOT NULL,
    created_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS trade_shows (
    id          TEXT PRIMARY KEY,
    venue       TEXT NOT NULL,
    location    TEXT NOT NULL DEFAULT '',
    start_date  TEXT NOT NULL,
    end_date    TEXT,
    table_no    TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_trade_shows_start ON trade_shows(start_date);

  -- Buyer reviews the seller copies in by hand (from Telegram DMs and the like) for the
  -- storefront's "What buyers say" section.
  CREATE TABLE IF NOT EXISTS reviews (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    rating      INTEGER NOT NULL DEFAULT 5,
    body        TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS promo_codes (
    code          TEXT PRIMARY KEY,
    type          TEXT NOT NULL DEFAULT 'percent',
    value         REAL NOT NULL DEFAULT 0,
    active        INTEGER NOT NULL DEFAULT 1,
    max_uses      INTEGER,
    used_count    INTEGER NOT NULL DEFAULT 0,
    expires_at    TEXT,
    min_subtotal  REAL NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- One row per storefront load. "visitor" is a salted hash of the requester's IP,
  -- never the IP itself, so unique-visitor counts don't require storing anything
  -- personally identifying.
  CREATE TABLE IF NOT EXISTS page_views (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    visitor     TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_page_views_created ON page_views(created_at);

  -- Caches the userbot's resolved chat -> peer lookups (telegramUserbot.js) so repeat
  -- forwards to the same channel never re-hit contacts.ResolveUsername, which Telegram
  -- flood-limits hard and which a bare process restart used to force a fresh call to
  -- every time (the client's entity cache only ever lived in memory).
  CREATE TABLE IF NOT EXISTS telegram_entity_cache (
    chat_ref     TEXT PRIMARY KEY,
    class_name   TEXT NOT NULL,
    entity_id    TEXT NOT NULL,
    access_hash  TEXT,
    cached_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Same as telegram_entity_cache above, but for the second userbot account
  -- (telegramUserbot2.js). Kept as a fully separate table rather than sharing rows —
  -- an access_hash is only valid for the account that resolved it, so the two accounts
  -- must never read each other's cached peers.
  CREATE TABLE IF NOT EXISTS telegram_entity_cache2 (
    chat_ref     TEXT PRIMARY KEY,
    class_name   TEXT NOT NULL,
    entity_id    TEXT NOT NULL,
    access_hash  TEXT,
    cached_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS wishlists (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL,
    query       TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS referrals (
    referred_order_id    TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
    referrer_code        TEXT NOT NULL,
    referee_telegram_id  INTEGER NOT NULL,
    reward_code          TEXT NOT NULL
  );
`);

/** Adds a column to a table that already exists on disk from before this field was added. */
function ensureColumn(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
ensureColumn('products', 'variant', "TEXT NOT NULL DEFAULT 'Normal'");
ensureColumn('order_items', 'variant', "TEXT NOT NULL DEFAULT 'Normal'");
ensureColumn('orders', 'phone', "TEXT NOT NULL DEFAULT ''");
ensureColumn('order_items', 'image', "TEXT NOT NULL DEFAULT ''");
ensureColumn('products', 'artist', "TEXT NOT NULL DEFAULT ''");
ensureColumn('orders', 'promo_code', "TEXT NOT NULL DEFAULT ''");
ensureColumn('orders', 'discount', "REAL NOT NULL DEFAULT 0");
ensureColumn('products', 'set_symbol', "TEXT NOT NULL DEFAULT ''");
// 'store' for the main shop, 'claim' for unclaimed cards from Telegram claim sales,
// which get their own storefront page (/leftovers) instead of mixing into the shop.
ensureColumn('products', 'channel', "TEXT NOT NULL DEFAULT 'store'");
ensureColumn('products', 'claim_sale', "TEXT NOT NULL DEFAULT ''");
ensureColumn('products', 'claim_link', "TEXT NOT NULL DEFAULT ''");
// Claim sale orders: one per buyer per sale, built automatically from the Telegram
// claims (src/claimSale.js) and tracked on the admin Claim Sales page.
ensureColumn('orders', 'source', "TEXT NOT NULL DEFAULT 'store'");
ensureColumn('orders', 'claim_sale', "TEXT NOT NULL DEFAULT ''");
ensureColumn('orders', 'buyer_key', "TEXT NOT NULL DEFAULT ''");
ensureColumn('orders', 'billed_at', "TEXT NOT NULL DEFAULT ''");
ensureColumn('order_items', 'claim_post_id', 'INTEGER NOT NULL DEFAULT 0');
// The claim channel ('@crazedsale') the post id belongs to, so post ids from a different
// channel never collide. '' on rows written before this column existed.
ensureColumn('order_items', 'claim_channel', "TEXT NOT NULL DEFAULT ''");
ensureColumn('order_items', 'label', "TEXT NOT NULL DEFAULT ''");
db.exec("CREATE INDEX IF NOT EXISTS idx_orders_claim ON orders(source, claim_sale, buyer_key)");
// Telegram user ID of the logged-in buyer who placed the order (0 = guest checkout).
ensureColumn('orders', 'telegram_user_id', 'INTEGER NOT NULL DEFAULT 0');
db.exec('CREATE INDEX IF NOT EXISTS idx_orders_telegram_user ON orders(telegram_user_id)');
// 'manual' = seller-made codes. 'referral' = a member's shareable code (owner gets rewarded).
// 'reward' = single-use thank-you code, usable only by its owner.
ensureColumn('promo_codes', 'kind', "TEXT NOT NULL DEFAULT 'manual'");
ensureColumn('promo_codes', 'owner_telegram_id', 'INTEGER NOT NULL DEFAULT 0');
// Wishlists are now "card + set". Earlier rows have no set and keep matching by text.
ensureColumn('wishlists', 'set_name', "TEXT NOT NULL DEFAULT ''");
db.exec('DROP INDEX IF EXISTS idx_wishlists_user_query');
db.exec(
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_wishlists_user_query_set ON wishlists(user_id, lower(query), lower(set_name))'
);
// SingPost tracking number of a mailed order ('' = none yet). The tracking link is
// built from it (src/orders.js), so only the number is stored.
ensureColumn('orders', 'tracking_number', "TEXT NOT NULL DEFAULT ''");
// When an unpaid order's payment window started (UTC "YYYY-MM-DD HH:MM:SS"), set when an
// order goes back to 'awaiting payment' (a restored cancelled order, or Paid unticked).
// '' = the window runs from created_at, as it always has. See reservationFields() in
// src/orders.js and the sweep in src/reservations.js.
ensureColumn('orders', 'hold_from', "TEXT NOT NULL DEFAULT ''");
// Self-collect at a listed event (src/pickup.js): the trade show's id, and where and when
// as it read when chosen, so the order still says so if the event changes later.
ensureColumn('orders', 'pickup_show', "TEXT NOT NULL DEFAULT ''");
ensureColumn('orders', 'pickup_label', "TEXT NOT NULL DEFAULT ''");
// A claim buyer's choice to collect at a show (src/pickup.js), so claims billed later
// are set aside for collection too. Ignored once the show is over.
db.exec(`CREATE TABLE IF NOT EXISTS collect_choices (
  telegram_user_id INTEGER PRIMARY KEY,
  username   TEXT NOT NULL DEFAULT '',
  show_id    TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

/**
 * "Add by Set" used to save the Pokémon TCG API's low-res thumbnail instead of the
 * full-size image. Upgrades any already-saved URL to the high-res version — the
 * WHERE clause makes this safe to run on every startup, since a row that's already
 * upgraded no longer matches it.
 */
db.prepare(
  `UPDATE products SET image = REPLACE(image, '.png', '_hires.png')
   WHERE image LIKE 'https://images.pokemontcg.io/%' AND image NOT LIKE '%_hires.png'`
).run();

/**
 * One-time cleanup for duplicate listings created before the single-card add endpoint
 * checked for them — same match as the admin routes' findDuplicate query (name/set/
 * number case-insensitive, condition/variant exact). Keeps the oldest row per group,
 * sums the rest's qty into it, and deletes the rest. Self-limiting: once a group is
 * merged down to one row it no longer matches the HAVING COUNT(*) > 1 below, so this
 * is a no-op on every startup after the first.
 *
 * Store stock only: claim sale leftovers (channel 'claim') are one row per Telegram post
 * (claim_posts points at each row), and must never absorb, or be absorbed by, shop stock.
 */
(function mergeDuplicateProducts() {
  const groups = db
    .prepare(
      `SELECT lower(name) n, lower(set_name) s, lower(number) num, condition, variant
       FROM products
       WHERE channel = 'store'
       GROUP BY n, s, num, condition, variant
       HAVING COUNT(*) > 1`
    )
    .all();
  if (!groups.length) return;

  const rowsInGroup = db.prepare(
    `SELECT * FROM products
     WHERE channel = 'store' AND lower(name) = ? AND lower(set_name) = ? AND lower(number) = ? AND condition = ? AND variant = ?
     ORDER BY created_at ASC, id ASC`
  );
  const addQty = db.prepare(`UPDATE products SET qty = qty + ?, updated_at = datetime('now') WHERE id = ?`);
  const deleteRow = db.prepare('DELETE FROM products WHERE id = ?');

  const mergeAll = db.transaction(() => {
    for (const g of groups) {
      const [keep, ...rest] = rowsInGroup.all(g.n, g.s, g.num, g.condition, g.variant);
      const extraQty = rest.reduce((sum, r) => sum + r.qty, 0);
      if (extraQty) addQty.run(extraQty, keep.id);
      for (const r of rest) deleteRow.run(r.id);
    }
  });
  mergeAll();
})();

const DEFAULT_SETTINGS = {
  storeName: 'Crazed TCG',
  telegram: '@crazedtcg',
  // Separate channel where the live claim sales happen.
  claimTelegram: '@crazedsale',
  // Unclaimed claim sale cards go to /leftovers by themselves ('on'/'off'), listed
  // in this condition since captions don't state one.
  autoLeftovers: 'on',
  leftoverCondition: 'NM',
  mailing: '2.50',
  minimum: '0',
  // Minutes an unpaid online shop order holds its cards before it is cancelled and the
  // cards go back on sale (src/reservations.js). 0 = never expire. Claim sale bills are
  // never expired.
  reservation: '15',
  // Sales from before this site's order system (or outside it), added on top of the
  // storefront's automatic "orders shipped" / "cards sold" counts.
  priorOrdersShipped: '0',
  priorCardsSold: '0',
  paynow: '',
  // Payment + contact details shown to the buyer after checkout.
  paynowQr: '/uploads/paynow-qr.jpg',
  paynowPayee: '',
  // PayNow number and the message used to bill claim sale buyers (admin Claim Sales).
  // Placeholders: {name} {items} {subtotal} {mailing} {total} {paynow}
  paynowNumber: '',
  billingTemplate: "Hello, thanks for supporting Crazed TCG's sales. Kindly double-check your list to ensure everything is accurate:\n\n{items}\n\n✅ Once verified, please PayNow {total} to {paynow}.\n\n⏰ Payment must be made within 24 hours, else claim will be voided.\n\n📦 Mailing will be arranged after payment is received. Let me know if you'd like to combine orders or hold for future mailing.\n\nThank you for supporting Crazed TCG!",
  contactTelegram: '@Cqvie',
  // 'on' = the bot messages buyers who logged in with Telegram when their order is paid,
  // mailed (with the tracking link) or cancelled (src/telegram.js). 'off' = never.
  buyerUpdates: 'on',
  // Store credit (src/storeCredit.js): creditAmount dollars for every creditEvery dollars
  // spent on online-store cards (not claim sales or their leftovers), usable on up to
  // creditMaxShare% of an order's shop cards, gone after
  // creditExpiryMonths without an order. creditStart: orders before this date don't earn.
  creditEnabled: 'on',
  creditEvery: '30',
  creditAmount: '2',
  creditMaxShare: '50',
  creditExpiryMonths: '6',
  creditStart: '',
  // A line of your own under the shop's name in the pinned Telegram hub post
  // (src/channelHub.js). Empty = a standard line.
  hubIntro: '',
  // The link of the group topic the hub post goes in (e.g. https://t.me/crazedtcg/123).
  // Required in a group with topics, so the post never lands in General.
  hubTopic: '',
  // Restock alerts: buyers list cards on the Telegram bot (/wishlist) and get a message when
  // one comes back. 'off' hides every link to it and stops the bot's alerts.
  restockAlerts: 'off',
  // The shop as a Telegram Mini App (src/channelHub.js appLink). 'on' once it's set up in
  // @BotFather: shop links in posts then open the app, and the bot gets a Shop button.
  miniApp: 'off',
  // Self-collect choices for a show close this many days before it starts (src/pickup.js),
  // so there's time to pack. Buyers already collecting there stay as they are.
  collectCutoffDays: '2',
};

const insertSetting = db.prepare(
  'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
);
for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
  insertSetting.run(key, value);
}

// One-time switch from the old 30-minute default to 15. Nothing read the setting before
// expiry existed, so an untouched '30' was never a real choice. The marker row stops this
// from undoing a 30 the seller picks on purpose later.
db.transaction(() => {
  const done = db.prepare("SELECT 1 FROM settings WHERE key = '_reservationDefault15'").get();
  if (done) return;
  db.prepare("UPDATE settings SET value = '15' WHERE key = 'reservation' AND value = '30'").run();
  insertSetting.run('_reservationDefault15', '1');
})();

function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const out = { ...DEFAULT_SETTINGS };
  for (const row of rows) out[row.key] = row.value;
  // Numbers are stored as text; hand callers real numbers.
  out.mailing = Number(out.mailing) || 0;
  out.minimum = Number(out.minimum) || 0;
  // 0 is a real choice here ("never expire"), so only fall back on junk values.
  const reservation = Number(out.reservation);
  out.reservation = Number.isFinite(reservation) && reservation >= 0 ? Math.round(reservation) : 15;
  delete out._reservationDefault15;
  return out;
}

const upsertSetting = db.prepare(
  'INSERT INTO settings (key, value) VALUES (@key, @value) ' +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
);

const saveSettings = db.transaction((patch) => {
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) continue;
    upsertSetting.run({ key, value: String(value) });
  }
});

module.exports = { db, DATA_DIR, getSettings, saveSettings, DEFAULT_SETTINGS };
