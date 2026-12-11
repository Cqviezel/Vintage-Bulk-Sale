'use strict';

const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');

const fs = require('fs');
const path = require('path');
const { db, getSettings, DATA_DIR } = require('../db');
const pickup = require('../pickup');
const ptcg = require('../pokemontcg');
const searchMisses = require('../searchMisses');
const telegram = require('../telegram');
const referrals = require('../referrals');
const orders = require('../orders');
const storeCredit = require('../storeCredit');
const channelHub = require('../channelHub');

const router = express.Router();

/** Telegram user ID of the logged-in buyer, or 0 for a guest. */
function customerTelegramId(req) {
  return req.session && req.session.customer ? req.session.customer.id : 0;
}

const DELIVERY = new Set(['Tracked Mailing', 'Self-Pickup']);

/** Shape a DB row for the storefront. */
function toPublicProduct(row) {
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
    image: row.image,
    notes: row.notes,
    createdAt: row.created_at,
    artist: row.artist,
    // 'claim' cards are claim sale leftovers, shown only on /leftovers.
    channel: row.channel || 'store',
    claimSale: row.claim_sale || '',
    claimLink: row.claim_link || '',
  };
}

const listLive = db.prepare(
  "SELECT * FROM products WHERE status = 'live' AND qty > 0 ORDER BY name COLLATE NOCASE"
);

router.get('/products', (req, res) => {
  res.json(listLive.all().map(toPublicProduct));
});

/** Only shows that haven't finished yet, soonest first. */
const listUpcomingShows = db.prepare(
  "SELECT * FROM trade_shows WHERE COALESCE(end_date, start_date) >= @today ORDER BY start_date ASC"
);

router.get('/trade-shows', (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  res.json(
    listUpcomingShows.all({ today }).map((row) => ({
      id: row.id,
      venue: row.venue,
      location: row.location,
      startDate: row.start_date,
      endDate: row.end_date || '',
      tableNo: row.table_no,
      // Self-collect at checkout closes at 11:59pm the night before the show (src/pickup.js).
      collectOpen: pickup.sgToday() <= pickup.closesOn(row),
      collectCloses: pickup.closeLabel(pickup.closesOn(row)),
    }))
  );
});

// Social proof for the storefront: reviews the seller added, plus real totals from orders.
// A card counts as sold once its order is paid; an order counts as sent once it's mailed
// or collected. Claim sale orders count too.
const listReviews = db.prepare('SELECT * FROM reviews ORDER BY created_at DESC LIMIT 12');
const countShipped = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status IN ('mailed', 'completed')");
const countCardsSold = db.prepare(
  `SELECT COUNT(*) AS n FROM order_items i JOIN orders o ON o.id = i.order_id
   WHERE o.status IN ('paid', 'packed', 'mailed', 'completed')`
);

router.get('/reviews', (req, res) => {
  // Plus whatever the seller entered for sales from before (or outside) the order system.
  const s = getSettings();
  const prior = (key) => Math.max(0, Math.round(Number(s[key]) || 0));
  res.json({
    reviews: listReviews.all().map((r) => ({ id: r.id, name: r.name, rating: r.rating, body: r.body })),
    ordersShipped: countShipped.get().n + prior('priorOrdersShipped'),
    cardsSold: countCardsSold.get().n + prior('priorCardsSold'),
  });
});

router.get('/settings', (req, res) => {
  const s = getSettings();
  // Only the fields the storefront legitimately needs.
  res.json({
    storeName: s.storeName,
    telegram: s.telegram,
    claimTelegram: s.claimTelegram,
    mailing: s.mailing,
    minimum: s.minimum,
    paynow: s.paynow,
    contactTelegram: s.contactTelegram,
    // Minutes an unpaid order holds its cards (0 = no limit); shown on the confirmation.
    reservation: s.reservation,
    // Store credit rules ({ enabled, every, amount, expiryMonths, maxShare }).
    credit: storeCredit.publicRules(),
    // Members of the main Telegram channel (0 = unknown), for "Join 1,240 collectors".
    channelMembers: channelHub.publicMemberCount(),
    // Members of the claim sale channel, usually the bigger audience (0 = unknown).
    claimChannelMembers: channelHub.publicClaimMemberCount(),
    // Restock alerts on the Telegram bot (Admin → Settings → Telegram).
    restockAlerts: s.restockAlerts === 'on',
  });
});

// A visit that arrived from a Telegram link (?src=tg), counted for Admin → Analytics.
// The visitor is the same salted IP hash the page view counter uses.
const arrivalLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false });
router.post('/arrival', arrivalLimiter, (req, res) => {
  const src = String((req.body && req.body.src) || '');
  if (src === 'tg' && !(req.session && req.session.user)) {
    const visitor = crypto.createHash('sha256').update(`${req.ip}${process.env.SESSION_SECRET}`).digest('hex').slice(0, 16);
    channelHub.recordArrival(visitor, 'telegram');
  }
  res.status(204).end();
});

const orderLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 12,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many orders from this address. Please try again shortly.' },
});

// Order IDs are only 4 digits (CTCG-1000..9999) — keep this tight so it can't be
// used to brute-force which IDs exist, even though a matching contact is also required.
const lookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many lookups. Please try again shortly.' },
});

// Searches that found nothing: one shopper typing away stays far under this.
const searchMissLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests.' },
});

router.post('/search-miss', searchMissLimiter, (req, res) => {
  const q = req.body && typeof req.body.q === 'string' ? req.body.q : '';
  searchMisses.record(q);
  res.status(204).end();
});

/* ------------------------------------------------------- set checklist --- */

// Every card in a set, for the storefront's set checklist, from the Pokémon TCG API
// (the same lookup Admin → Add by Set uses). Only sets we have stock from can be asked
// for, and each list is kept on disk for 30 days (printed sets don't change), so the
// API's daily quota is never at risk.
const SET_ID = /^[a-z0-9.-]{1,24}$/;
const CHECKLIST_DIR = path.join(DATA_DIR, 'set-lists');
const CHECKLIST_TTL = 30 * 24 * 60 * 60 * 1000;
const listStockedSetRefs = db.prepare(
  "SELECT DISTINCT set_symbol, image FROM products WHERE status = 'live' AND qty > 0"
);
let stockedAt = 0;
let stockedSets = new Set();
function stockedSetIds() {
  if (Date.now() - stockedAt > 60 * 1000) {
    stockedSets = new Set();
    for (const r of listStockedSetRefs.all()) {
      const m =
        /^https:\/\/images\.pokemontcg\.io\/([a-z0-9.-]+)\/symbol\.png$/.exec(r.set_symbol || '') ||
        /^https:\/\/images\.pokemontcg\.io\/([a-z0-9.-]+)\/[^/]+\.png$/.exec(r.image || '');
      if (m) stockedSets.add(m[1]);
    }
    stockedAt = Date.now();
  }
  return stockedSets;
}

const checklistJobs = new Map();
async function checklistFor(setId) {
  const file = path.join(CHECKLIST_DIR, `${setId}.json`);
  try {
    const st = await fs.promises.stat(file);
    if (Date.now() - st.mtimeMs < CHECKLIST_TTL) return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch { /* not saved yet */ }
  if (checklistJobs.has(setId)) return checklistJobs.get(setId);
  const job = (async () => {
    const cards = (await ptcg.listSetCards(setId)).map((c) => ({
      number: c.number,
      name: c.name,
      rarity: c.rarity,
      image: c.image,
    }));
    if (!cards.length) throw new Error('empty set');
    try {
      await fs.promises.mkdir(CHECKLIST_DIR, { recursive: true });
      await fs.promises.writeFile(file, JSON.stringify(cards));
    } catch (err) {
      console.warn('  ! Could not save set checklist', setId, err.message);
    }
    return cards;
  })().finally(() => checklistJobs.delete(setId));
  checklistJobs.set(setId, job);
  return job;
}

router.get('/sets/:id/checklist', async (req, res) => {
  const id = String(req.params.id || '');
  if (!SET_ID.test(id) || !stockedSetIds().has(id)) return res.status(404).json({ error: 'No checklist for that set.' });
  try {
    const cards = await checklistFor(id);
    res.set('Cache-Control', 'public, max-age=3600').json({ setId: id, cards });
  } catch (err) {
    console.warn('Set checklist failed for', id, err.message);
    res.status(502).json({ error: "We couldn't load this set's checklist right now." });
  }
});

// Promo codes are short, readable words, and the validate endpoint says whether a code
// exists, so cap how fast one address can guess. A shopper only hits this by clicking Apply.
const promoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many promo attempts. Please try again shortly.' },
});

const findOrderById = db.prepare('SELECT * FROM orders WHERE id = ?');
const orderItemsFor = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id');

router.get('/orders/lookup', lookupLimiter, (req, res) => {
  let id = String(req.query.id || '').trim().toUpperCase().replace(/^CTCG-?/, '');
  id = id ? `CTCG-${id}` : '';
  const contact = String(req.query.contact || '').trim().toLowerCase();

  if (!id || !contact) {
    return res
      .status(400)
      .json({ error: 'Enter your order ID and the Telegram handle or email you checked out with.' });
  }

  const order = findOrderById.get(id);
  const matches =
    order && [order.telegram, order.email].filter(Boolean).some((v) => v.toLowerCase() === contact);

  if (!matches) {
    return res.status(404).json({ error: 'No order found with that ID and contact info.' });
  }

  const items = orderItemsFor.all(order.id);
  res.json({
    id: order.id,
    status: order.status,
    delivery: order.delivery,
    subtotal: order.subtotal,
    discount: order.discount,
    promoCode: order.promo_code,
    creditUsed: order.credit_used || 0,
    fee: order.fee,
    total: order.total,
    // created_at is UTC "YYYY-MM-DD HH:MM:SS". expiresAt (ISO, or null) is when an
    // unpaid order's cards go back on sale; reservationMinutes is that hold in minutes.
    createdAt: order.created_at,
    ...orders.reservationFields(order),
    // SingPost tracking number and link, '' until the order is mailed with one.
    ...orders.trackingFields(order),
    // Whether the bot messages this buyer about the order (logged in with Telegram, and
    // the seller's Buyer Updates setting is on).
    telegramUpdates: Boolean(order.telegram_user_id) && getSettings().buyerUpdates !== 'off',
    items: items.map((i) => ({
      name: i.name,
      set: i.set_name,
      number: i.number,
      condition: i.condition,
      variant: i.variant,
      price: i.price,
      image: i.image,
    })),
  });
});

function newOrderId() {
  // 4 random digits, like the original demo, but collision-checked below.
  return 'CTCG-' + String(crypto.randomInt(1000, 10000));
}

const orderExists = db.prepare('SELECT 1 FROM orders WHERE id = ?');

function uniqueOrderId() {
  for (let i = 0; i < 25; i++) {
    const id = newOrderId();
    if (!orderExists.get(id)) return id;
  }
  // Fall back to something that cannot collide.
  return 'CTCG-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

const selectProductForUpdate = db.prepare('SELECT * FROM products WHERE id = ?');
const decrementProduct = db.prepare(
  "UPDATE products SET qty = qty - 1, status = CASE WHEN qty - 1 <= 0 THEN 'reserved' ELSE status END, " +
    "updated_at = datetime('now') WHERE id = ? AND qty > 0 AND status = 'live'"
);
const insertOrder = db.prepare(
  `INSERT INTO orders (id, buyer, telegram, telegram_user_id, email, phone, address, delivery, subtotal, discount, promo_code, credit_used, credit_base, fee, total, status, notify_state, pickup_show, pickup_label)
   VALUES (@id, @buyer, @telegram, @telegram_user_id, @email, @phone, @address, @delivery, @subtotal, @discount, @promo_code, @credit_used, @credit_base, @fee, @total, 'awaiting payment', 'pending', @pickup_show, @pickup_label)`
);
const insertOrderItem = db.prepare(
  `INSERT INTO order_items (order_id, product_id, name, set_name, number, condition, variant, price, image)
   VALUES (@order_id, @product_id, @name, @set_name, @number, @condition, @variant, @price, @image)`
);

/* -------------------------------------------------------------- promo codes --- */

const findPromoCode = db.prepare('SELECT * FROM promo_codes WHERE code = ?');
// Re-checks active/limit/expiry atomically at claim time — the up-front check below
// can go stale between validating a code and actually placing the order.
const claimPromoUse = db.prepare(
  `UPDATE promo_codes SET used_count = used_count + 1
   WHERE code = @code AND active = 1
     AND (max_uses IS NULL OR used_count < max_uses)
     AND (expires_at IS NULL OR expires_at >= @today)`
);

const todayStr = () => new Date().toISOString().slice(0, 10);

/** Whether `row` (a promo_codes row, possibly null) can be applied to a cart of `subtotal`. */
function checkPromoEligibility(row, subtotal, customerId) {
  if (!row) return { ok: false, error: 'Invalid promo code.' };
  const accessError = referrals.promoAccessError(row, customerId);
  if (accessError) return { ok: false, error: accessError };
  if (!row.active) return { ok: false, error: 'This code is no longer active.' };
  if (row.expires_at && row.expires_at < todayStr()) return { ok: false, error: 'This code has expired.' };
  if (row.max_uses != null && row.used_count >= row.max_uses) {
    return { ok: false, error: 'This code has reached its usage limit.' };
  }
  if (subtotal < row.min_subtotal) {
    return { ok: false, error: `Spend at least $${row.min_subtotal.toFixed(2)} to use this code.` };
  }

  const raw = row.type === 'percent' ? subtotal * (row.value / 100) : row.value;
  return { ok: true, discount: Number(Math.min(raw, subtotal).toFixed(2)) };
}

// Per-line cap is deliberately generous but not unbounded -- a shopper legitimately
// buying a big lot of the same bulk single shouldn't hit this, but it stops a
// malformed/tampered payload from looping absurdly. MAX_TOTAL_QTY caps the whole order.
const MAX_ITEM_QTY = 99;
const MAX_TOTAL_QTY = 99;

/** Dedupes a cart payload into [{id, qty}], summing qty for any id sent more than once
    (a qty stepper never should, but a replayed/tampered request might), and clamping
    each line to a sane range -- the server never trusts a quantity past "at least 1,
    not silly" regardless of what the browser claims. */
function normalizeCartItems(rawItems) {
  const items = Array.isArray(rawItems) ? rawItems : [];
  const byId = new Map();
  for (const raw of items) {
    const id = String(raw && raw.id ? raw.id : raw);
    const qty = Math.max(1, Math.min(MAX_ITEM_QTY, Number.isInteger(raw && raw.qty) ? raw.qty : 1));
    byId.set(id, Math.min(MAX_ITEM_QTY, (byId.get(id) || 0) + qty));
  }
  return [...byId].map(([id, qty]) => ({ id, qty }));
}

function subtotalForItems(items) {
  return items.reduce((sum, { id, qty }) => {
    const p = selectProductForUpdate.get(id);
    return sum + (p ? Number(p.price) * qty : 0);
  }, 0);
}

// Same cap as POST /orders, so a cart that can be ordered can also be validated.
const MAX_CART_LINES = 60;

router.post('/promo/validate', promoLimiter, (req, res) => {
  const code = String((req.body && req.body.code) || '').trim().toUpperCase();
  if (!code) return res.status(400).json({ error: 'Enter a promo code.' });

  const rawItems = req.body && req.body.items;
  // Each line is one product lookup, so don't let a payload loop through thousands.
  if (Array.isArray(rawItems) && rawItems.length > MAX_CART_LINES) {
    return res.status(400).json({ error: 'That is too many cards for one order.' });
  }
  const items = normalizeCartItems(rawItems);
  const subtotal = subtotalForItems(items);

  const result = checkPromoEligibility(findPromoCode.get(code), subtotal, customerTelegramId(req));
  if (!result.ok) return res.status(400).json({ error: result.error });

  res.json({ code, discount: result.discount });
});

/**
 * The whole point of the backend: reserving stock and writing the order happen in
 * one SQLite transaction, so two customers cannot both buy the same single card.
 */
const placeOrder = db.transaction((input) => {
  const settings = getSettings();
  const reserved = [];
  const outOfStock = [];

  for (const { id: productId, qty: wantQty } of input.items) {
    const product = selectProductForUpdate.get(productId);
    if (!product) {
      throw Object.assign(new Error('One of the cards is no longer listed.'), { status: 409 });
    }

    // order_items stays "1 row = 1 physical unit" -- looping the existing per-unit
    // reserve here (rather than adding a qty column) means Telegram, admin, and CSV
    // already render N rows correctly for N units with no changes of their own.
    let reservedForLine = 0;
    for (let i = 0; i < wantQty; i++) {
      const changed = decrementProduct.run(productId).changes;
      if (changed !== 1) {
        const message =
          reservedForLine > 0
            ? `Only ${reservedForLine} of "${product.name}" ${reservedForLine === 1 ? 'is' : 'are'} left, but you requested ${wantQty}. Please adjust the quantity and try again.`
            : `"${product.name}" was just sold to someone else. Please remove it and try again.`;
        throw Object.assign(new Error(message), { status: 409 });
      }
      reserved.push(product);
      reservedForLine++;
    }

    const remaining = product.qty - reservedForLine;
    if (remaining <= 0) {
      outOfStock.push({ name: product.name, set: product.set_name, qty: remaining });
    }
  }

  const subtotal = reserved.reduce((sum, p) => sum + Number(p.price), 0);

  if (subtotal < settings.minimum) {
    throw Object.assign(
      new Error(`Minimum card subtotal is $${settings.minimum.toFixed(2)}.`),
      { status: 400 }
    );
  }

  let discount = 0;
  let promoCode = '';
  if (input.promoCode) {
    const result = checkPromoEligibility(findPromoCode.get(input.promoCode), subtotal, input.telegramUserId);
    if (!result.ok) throw Object.assign(new Error(result.error), { status: 400 });

    const claimed = claimPromoUse.run({ code: input.promoCode, today: todayStr() }).changes;
    if (claimed !== 1) {
      throw Object.assign(new Error('This code is no longer available.'), { status: 400 });
    }
    discount = result.discount;
    promoCode = input.promoCode;
  }

  // Store credit: worked out here, inside the same transaction that reserved the cards,
  // so two checkouts at once can't spend the same credit. Only main-shop cards count,
  // both toward what it may cover and what the order earns; never postage, never claim
  // sale leftovers.
  const shopCards = reserved.filter((p) => p.channel !== 'claim').reduce((sum, p) => sum + Number(p.price), 0);
  let creditUsed = 0;
  if (input.useCredit && input.creditOwner) {
    const rules = storeCredit.rules();
    if (!rules.enabled) throw Object.assign(new Error('Store credit is switched off right now.'), { status: 400 });
    if (promoCode) {
      throw Object.assign(new Error('Store credit can\'t be used with a promo code. Remove one and try again.'), { status: 400 });
    }
    creditUsed = storeCredit.usableOn(storeCredit.creditFor(input.creditOwner).balance, shopCards);
  }

  const fee = input.delivery === 'Tracked Mailing' ? settings.mailing : 0;
  const id = uniqueOrderId();

  const order = {
    id,
    buyer: input.buyer,
    telegram: input.telegram,
    telegram_user_id: input.telegramUserId,
    email: input.email,
    phone: input.phone,
    address: input.address,
    delivery: input.delivery,
    pickup_show: input.pickupEvent ? input.pickupEvent.id : '',
    pickup_label: input.pickupEvent ? input.pickupEvent.label : '',
    subtotal: Number(subtotal.toFixed(2)),
    discount: Number(discount.toFixed(2)),
    promo_code: promoCode,
    credit_used: creditUsed,
    credit_base: storeCredit.baseFor(shopCards, discount, creditUsed),
    fee: Number(fee.toFixed(2)),
    total: Number((subtotal - discount - creditUsed + fee).toFixed(2)),
  };

  insertOrder.run(order);

  const items = reserved.map((p) => ({
    order_id: id,
    product_id: p.id,
    name: p.name,
    set_name: p.set_name,
    number: p.number,
    condition: p.condition,
    variant: p.variant,
    price: p.price,
    image: p.image,
  }));
  for (const item of items) insertOrderItem.run(item);

  return { order, items, settings, outOfStock };
});

router.post('/orders', orderLimiter, async (req, res, next) => {
  try {
    const body = req.body || {};

    const buyer = String(body.buyer || '').trim().slice(0, 120);
    let telegramHandle = String(body.telegram || '').trim().slice(0, 80);
    const email = String(body.email || '').trim().slice(0, 160);
    const phone = String(body.phone || '').trim().slice(0, 30);
    const address = String(body.address || '').trim().slice(0, 1000);
    const delivery = String(body.delivery || '').trim();
    const promoCode = String(body.promoCode || '').trim().toUpperCase().slice(0, 24);
    const useCredit = body.useCredit === true;
    // Set when the buyer came in from a Telegram link in the last week (store.js).
    const refSource = body.source === 'telegram' ? 'telegram' : '';
    const rawItems = Array.isArray(body.items) ? body.items : [];
    const telegramUserId = customerTelegramId(req);
    if (!telegramHandle && telegramUserId && req.session.customer.username) {
      telegramHandle = '@' + req.session.customer.username;
    }

    if (!buyer) return res.status(400).json({ error: 'Please enter your name.' });
    if (!DELIVERY.has(delivery)) {
      return res.status(400).json({ error: 'Please choose a delivery method.' });
    }
    // Self-pickup is at one of the listed events that hasn't finished yet.
    const pickupEvent = delivery === 'Self-Pickup' ? pickup.openEvent(body.pickupEvent) : null;
    if (delivery === 'Self-Pickup' && !pickupEvent) {
      return res.status(400).json({ error: 'Please choose the event you\'ll collect at.' });
    }
    if (!telegramHandle && !email) {
      return res
        .status(400)
        .json({ error: 'Please give us a Telegram handle or an email so we can reach you.' });
    }
    if (telegramHandle && !/^@[A-Za-z0-9_]{4,32}$/.test(telegramHandle)) {
      return res.status(400).json({ error: 'Telegram handle should look like @yourname.' });
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'That email address does not look valid.' });
    }
    if (delivery === 'Tracked Mailing' && !address) {
      return res.status(400).json({ error: 'Please enter your mailing address.' });
    }
    if (delivery === 'Tracked Mailing' && !phone) {
      return res.status(400).json({ error: 'Please enter a contact number for the courier.' });
    }
    if (phone && !/^[+\d][\d\s-]{6,29}$/.test(phone)) {
      return res.status(400).json({ error: 'That phone number does not look valid.' });
    }
    if (useCredit && !telegramUserId) {
      return res.status(400).json({ error: 'Log in with Telegram to use your store credit.' });
    }
    if (!rawItems.length) return res.status(400).json({ error: 'Your cart is empty.' });
    if (rawItems.length > MAX_CART_LINES) {
      return res.status(400).json({ error: 'That is too many cards for one order.' });
    }

    const cartItems = normalizeCartItems(rawItems);
    if (cartItems.some((i) => !i.id || i.id.length > 64)) {
      return res.status(400).json({ error: 'Your cart contains an invalid item.' });
    }
    const totalQty = cartItems.reduce((n, i) => n + i.qty, 0);
    if (totalQty > MAX_TOTAL_QTY) {
      return res.status(400).json({ error: 'That is too many cards for one order.' });
    }

    // Prices come from the database, never from the browser.
    const { order, items, settings, outOfStock } = placeOrder({
      items: cartItems,
      buyer,
      telegram: telegramHandle,
      telegramUserId,
      email,
      phone,
      address,
      delivery,
      pickupEvent,
      promoCode,
      useCredit,
      creditOwner: telegramUserId
        ? { id: telegramUserId, handle: req.session.customer.username ? '@' + req.session.customer.username : '' }
        : null,
    });

    if (refSource) db.prepare('UPDATE orders SET ref_source = ? WHERE id = ?').run(refSource, order.id);

    // Respond immediately; the customer should not wait on Telegram's API.
    const saved = findOrderById.get(order.id) || { ...order, status: 'awaiting payment' };
    res.status(201).json({
      id: order.id,
      buyer: order.buyer,
      telegram: order.telegram,
      email: order.email,
      phone: order.phone,
      delivery: order.delivery,
      pickupLabel: order.pickup_label,
      subtotal: order.subtotal,
      discount: order.discount,
      promoCode: order.promo_code,
      creditUsed: order.credit_used,
      fee: order.fee,
      total: order.total,
      status: 'awaiting payment',
      // When the order was placed (UTC "YYYY-MM-DD HH:MM:SS") and when its cards go back
      // on sale if it isn't paid (ISO, or null when Reservation Minutes is 0).
      createdAt: saved.created_at || '',
      ...orders.reservationFields(saved, settings.reservation),
      ...orders.trackingFields(saved),
      telegramUpdates: Boolean(order.telegram_user_id) && settings.buyerUpdates !== 'off',
      paynow: settings.paynow,
      paynowQr: settings.paynowQr,
      paynowPayee: settings.paynowPayee,
      contactTelegram: settings.contactTelegram,
      items: items.map((i) => ({
        name: i.name,
        set: i.set_name,
        number: i.number,
        condition: i.condition,
        variant: i.variant,
        price: i.price,
        image: i.image,
      })),
    });

    telegram.notifyNewOrder(order, items).catch(() => {});
    telegram.notifyOutOfStock(outOfStock).catch(() => {});
  } catch (err) {
    next(err);
  }
});

module.exports = router;
