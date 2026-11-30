'use strict';

const { db, getSettings } = require('./db');
const events = require('./events');
const referrals = require('./referrals');

const ORDER_FLOW = ['awaiting payment', 'paid', 'packed', 'mailed', 'completed'];
const ORDER_STATUSES = new Set([...ORDER_FLOW, 'cancelled']);

// No row cap: the admin Orders tab, its stats and the CSV export (the seller's
// bookkeeping record) must see every order. Claim sale orders have their own page, so
// they are kept out of the shop list instead of pushing older shop orders off it.
const allOrders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC');
const shopOrders = db.prepare(
  "SELECT * FROM orders WHERE COALESCE(source, 'store') <> 'claim' ORDER BY created_at DESC"
);
const shopOrderItems = db.prepare(
  `SELECT oi.* FROM order_items oi JOIN orders o ON o.id = oi.order_id
   WHERE COALESCE(o.source, 'store') <> 'claim' ORDER BY oi.id`
);
const ordersBySource = db.prepare(
  "SELECT * FROM orders WHERE (@source = '' OR COALESCE(source, 'store') = @source) ORDER BY created_at DESC"
);
const itemsBySource = db.prepare(
  `SELECT oi.* FROM order_items oi JOIN orders o ON o.id = oi.order_id
   WHERE (@source = '' OR COALESCE(o.source, 'store') = @source) ORDER BY oi.id`
);
const recentOrders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT ?');
// Orders the seller logged by hand (claim sales) only know the buyer's @handle, so match
// on that too. The username comes from Telegram's signed login payload, so it is verified.
const ordersForCustomer = db.prepare(
  `SELECT * FROM orders
   WHERE telegram_user_id = @id OR (@handle <> '' AND lower(telegram) = lower(@handle))
   ORDER BY created_at DESC LIMIT 50`
);
const openOrders = db.prepare(
  `SELECT * FROM orders WHERE status NOT IN ('completed', 'cancelled')
   ORDER BY created_at ASC LIMIT ?`
);
const oneOrder = db.prepare('SELECT * FROM orders WHERE id = ?');
const itemsForOrder = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id');
const setOrderStatus = db.prepare(
  "UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ?"
);
const setTracking = db.prepare(
  "UPDATE orders SET tracking_number = ?, updated_at = datetime('now') WHERE id = ?"
);

/* ------------------------------------------------------- tracking numbers --- */

// Orders go out by SingPost tracked mail, so the buyer's tracking link is built from the
// number alone. Only the number is stored (orders.tracking_number).
const SINGPOST_TRACK_URL = 'https://www.singpost.com/track-items?trackingid=';
const MAX_TRACKING_LENGTH = 40;

/** A typed tracking number, tidied ('rr 1234 5678 sg' -> 'RR12345678SG'). { value } or { error }. */
function parseTrackingNumber(raw) {
  const value = String(raw == null ? '' : raw).replace(/\s+/g, '').toUpperCase();
  if (!value) return { value: '' };
  if (value.length > MAX_TRACKING_LENGTH || !/^[A-Z0-9-]+$/.test(value)) {
    return { error: 'A tracking number should be letters and numbers only, like RR123456789SG.' };
  }
  return { value };
}

function trackingUrl(number) {
  return number ? SINGPOST_TRACK_URL + encodeURIComponent(number) : '';
}

/** The tracking fields every order response carries, '' when there is no number yet. */
function trackingFields(row) {
  const number = (row && row.tracking_number) || '';
  return { trackingNumber: number, trackingUrl: trackingUrl(number) };
}

/**
 * How long an unpaid online shop order holds its cards (src/reservations.js), so the
 * buyer can be shown a pay-by time. expiresAt (ISO) is null once the order is past
 * 'awaiting payment', for claim sale bills (never expired), and when expiry is off (0).
 */
function reservationFields(row, minutes = getSettings().reservation) {
  const isStore = (row.source || 'store') === 'store';
  const created = Date.parse(String(row.created_at || '').replace(' ', 'T') + 'Z');
  const holds = isStore && row.status === 'awaiting payment' && minutes > 0 && !Number.isNaN(created);
  return {
    reservationMinutes: isStore ? minutes : 0,
    expiresAt: holds ? new Date(created + minutes * 60_000).toISOString() : null,
  };
}

/**
 * Saves (or clears, with '') an order's tracking number. A new number on an order that
 * has already gone out is announced, so the buyer gets it on Telegram (src/telegram.js).
 */
function setTrackingNumber(id, raw) {
  const row = oneOrder.get(id);
  if (!row) return { ok: false, httpStatus: 404, error: 'Order not found.' };
  const parsed = parseTrackingNumber(raw);
  if (parsed.error) return { ok: false, httpStatus: 400, error: parsed.error };

  if (parsed.value !== (row.tracking_number || '')) {
    setTracking.run(parsed.value, row.id);
    if (parsed.value) events.emit('orderTrackingChanged', { order: oneOrder.get(row.id) });
  }
  return { ok: true, order: oneOrder.get(row.id), items: itemsForOrder.all(row.id) };
}

/** Marking an order paid retires its zero-stock cards from 'reserved' to 'sold'. */
const markSoldOut = db.transaction((orderId) => {
  const items = itemsForOrder.all(orderId);
  for (const item of items) {
    if (!item.product_id) continue;
    db.prepare(
      "UPDATE products SET status = 'sold', updated_at = datetime('now') " +
        "WHERE id = ? AND qty <= 0 AND status = 'reserved'"
    ).run(item.product_id);
  }
});

const selectProduct = db.prepare('SELECT * FROM products WHERE id = ?');
// Only a card the order itself took off sale ('reserved', or 'sold' once paid) goes back
// to 'live'. One the seller hid or drafted in the meantime keeps that status.
const restockOne = db.prepare(
  `UPDATE products SET qty = qty + 1,
     status = CASE WHEN status IN ('reserved', 'sold') THEN 'live' ELSE status END,
     updated_at = datetime('now') WHERE id = ?`
);

/** Cancelling returns each card to the shelf. Returns the cards that went back on sale. */
const restock = db.transaction((orderId) => {
  const revived = [];
  for (const item of itemsForOrder.all(orderId)) {
    if (!item.product_id) continue;
    const before = selectProduct.get(item.product_id);
    restockOne.run(item.product_id);
    const after = selectProduct.get(item.product_id);
    if (before && before.status !== 'live' && after && after.status === 'live') revived.push(after);
  }
  return revived;
});

// Orders that have already gone out to the buyer.
const SHIPPED_STATUSES = new Set(['mailed', 'completed']);

function findOrder(id) {
  return oneOrder.get(id);
}

function getOrderItems(id) {
  return itemsForOrder.all(id);
}

function listAllOrders() {
  return allOrders.all();
}

/** [{ row, items }] for a list of orders, from one item query instead of one per order. */
function withItems(rows, items) {
  const byOrder = new Map();
  for (const item of items) {
    if (!byOrder.has(item.order_id)) byOrder.set(item.order_id, []);
    byOrder.get(item.order_id).push(item);
  }
  return rows.map((row) => ({ row, items: byOrder.get(row.id) || [] }));
}

/** Every online shop order (not claim sale orders), newest first, with its items. */
function listShopOrders() {
  return withItems(shopOrders.all(), shopOrderItems.all());
}

/** Every order of one source ('store' / 'claim', or '' for both), with its items. */
function listOrdersForExport(source = '') {
  const params = { source: source || '' };
  return withItems(ordersBySource.all(params), itemsBySource.all(params));
}

function listRecentOrders(limit = 5) {
  return recentOrders.all(limit);
}

function listOpenOrders(limit = 25) {
  return openOrders.all(limit);
}

function listOrdersForCustomer(telegramId, username = '') {
  return ordersForCustomer.all({ id: telegramId, handle: username ? '@' + username : '' });
}

/**
 * The single canonical status-transition function — both the web admin route and the
 * Telegram order buttons call this, since it touches real inventory (restock/sell-out)
 * and must have exactly one source of truth. explicitStatus is the raw string from a
 * request body or Telegram action, possibly '' / undefined for "advance one step."
 * Returns a discriminated result instead of throwing or writing to a response object.
 *
 * trackingNumber (optional) is saved with the new status, so marking an order mailed
 * can carry its tracking number into the buyer's message; '' leaves the saved one alone.
 * reason ('expired' from src/reservations.js) only changes the buyer's message wording.
 * Every real status change is announced as 'orderStatusChanged' for those messages.
 */
function advanceOrderStatus(id, explicitStatus, { restockShipped = false, trackingNumber, reason = '' } = {}) {
  const row = oneOrder.get(id);
  if (!row) return { ok: false, httpStatus: 404, error: 'Order not found.' };

  let tracking = '';
  if (trackingNumber !== undefined) {
    const parsed = parseTrackingNumber(trackingNumber);
    if (parsed.error) return { ok: false, httpStatus: 400, error: parsed.error };
    tracking = parsed.value;
  }

  let next = String(explicitStatus || '').trim();
  if (!next) {
    const i = ORDER_FLOW.indexOf(row.status);
    if (i === -1 || i === ORDER_FLOW.length - 1) {
      return { ok: false, httpStatus: 400, error: 'This order is already at its final status.' };
    }
    next = ORDER_FLOW[i + 1];
  }

  if (!ORDER_STATUSES.has(next)) {
    return { ok: false, httpStatus: 400, error: 'Unknown order status.' };
  }
  if (row.status === 'cancelled' && next !== 'cancelled') {
    return { ok: false, httpStatus: 409, error: 'A cancelled order cannot be reopened.' };
  }

  // A mailed or completed order's cards have left the building; restocking them would
  // put cards the seller no longer has back on sale. Only an explicit "the parcel came
  // back" confirmation from the web admin (restockShipped) gets past this.
  if (next === 'cancelled' && SHIPPED_STATUSES.has(row.status) && !restockShipped) {
    return {
      ok: false,
      httpStatus: 409,
      error: "This order has already gone out, so it can't be cancelled and restocked.",
    };
  }

  let revived = [];
  let reward = null;
  if (next === 'cancelled' && row.status !== 'cancelled') {
    revived = restock(row.id);
    referrals.revokeRewardForOrder(row.id);
  }
  if (next === 'paid' && row.status !== 'paid') {
    markSoldOut(row.id);
    reward = referrals.rewardForPaidOrder(row);
  }

  setOrderStatus.run(next, row.id);
  const trackingChanged = Boolean(tracking) && tracking !== (row.tracking_number || '');
  if (trackingChanged) setTracking.run(tracking, row.id);
  const order = oneOrder.get(row.id);

  if (revived.length) events.emit('productsLive', revived);
  if (reward) events.emit('referralRewarded', reward);
  // Buyer updates on Telegram. Listeners never throw, so this can't undo the change above.
  if (next !== row.status) events.emit('orderStatusChanged', { order, from: row.status, to: next, reason });
  else if (trackingChanged) events.emit('orderTrackingChanged', { order });

  return { ok: true, order, items: itemsForOrder.all(row.id) };
}

module.exports = {
  ORDER_FLOW,
  ORDER_STATUSES,
  findOrder,
  getOrderItems,
  listAllOrders,
  listShopOrders,
  listOrdersForExport,
  listRecentOrders,
  listOpenOrders,
  listOrdersForCustomer,
  advanceOrderStatus,
  parseTrackingNumber,
  trackingUrl,
  trackingFields,
  reservationFields,
  setTrackingNumber,
};
