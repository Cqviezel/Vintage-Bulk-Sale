'use strict';

const { db, getSettings } = require('./db');
const events = require('./events');
const referrals = require('./referrals');
const storeCredit = require('./storeCredit');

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
// A fresh payment window from now (see reservationFields below).
const startHold = db.prepare("UPDATE orders SET hold_from = datetime('now') WHERE id = ?");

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
 * The window runs from hold_from when set (a restored order gets a fresh one), otherwise
 * from created_at; the sweep in src/reservations.js uses the same rule.
 */
function reservationFields(row, minutes = getSettings().reservation) {
  const isStore = (row.source || 'store') === 'store';
  const start = Date.parse(String(row.hold_from || row.created_at || '').replace(' ', 'T') + 'Z');
  const holds = isStore && row.status === 'awaiting payment' && minutes > 0 && !Number.isNaN(start);
  return {
    reservationMinutes: isStore ? minutes : 0,
    expiresAt: holds ? new Date(start + minutes * 60_000).toISOString() : null,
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
  // Reopening has its own path (restoreOrder below), which checks the cards are still
  // there and takes them off sale again; a plain status change would do neither.
  if (row.status === 'cancelled' && next !== 'cancelled') {
    return {
      ok: false,
      httpStatus: 409,
      error: 'A cancelled order can only be reopened with Restore Order, which checks its cards are still available.',
    };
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
  // Paid unticked: the order is unpaid again, so give it a whole payment window from now.
  // Timed from created_at, an older order would be cancelled by the next sweep.
  if (next === 'awaiting payment' && row.status !== 'awaiting payment') startHold.run(row.id);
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

/* -------------------------------------------------------- restoring orders --- */

// A restored order goes back to one of these; the seller picks which.
const RESTORE_TARGETS = new Set(['awaiting payment', 'paid']);

// The checkout's own reserve step (decrementProduct in src/routes/public.js), unchanged:
// one copy off the shelf, and the card goes to 'reserved' when that was its last copy.
const reserveOne = db.prepare(
  "UPDATE products SET qty = qty - 1, status = CASE WHEN qty - 1 <= 0 THEN 'reserved' ELSE status END, " +
    "updated_at = datetime('now') WHERE id = ? AND qty > 0 AND status = 'live'"
);
const deleteOrderItem = db.prepare('DELETE FROM order_items WHERE id = ? AND order_id = ?');
const promoByCode = db.prepare('SELECT * FROM promo_codes WHERE code = ?');
const saveRestored = db.prepare(
  `UPDATE orders SET status = @status, subtotal = @subtotal, discount = @discount, credit_used = @credit_used,
     credit_base = @credit_base, total = @total,
     hold_from = CASE WHEN @status = 'awaiting payment' THEN datetime('now') ELSE hold_from END,
     updated_at = datetime('now')
   WHERE id = @id AND status = 'cancelled'`
);

// Why a card can't come back on a restored order, in the seller's words.
const UNAVAILABLE_REASON = {
  sold: 'Sold or in another order',
  hidden: 'Hidden by you',
  draft: 'Moved to draft by you',
  takenDown: 'Taken down from /leftovers',
  deleted: 'Deleted',
};

const money2 = (n) => Number((Number(n) || 0).toFixed(2));

/**
 * Which of a cancelled order's cards can be taken off sale again, one entry per
 * order_items row (one row = one copy). A copy is available when its listing still
 * exists, is 'live', and has enough copies for every row of this order that needs it:
 * an order holding 2 of a card whose listing now has 1 gets 1 available, 1 not.
 * Claim sale bills never held shop stock (no product_id), so all of theirs come back.
 */
function restorePlan(row) {
  const items = itemsForOrder.all(row.id);
  const isClaim = (row.source || 'store') === 'claim';
  const products = new Map();
  const copiesLeft = new Map();
  if (!isClaim) {
    for (const item of items) {
      if (!item.product_id || products.has(item.product_id)) continue;
      const p = selectProduct.get(item.product_id) || null;
      products.set(item.product_id, p);
      copiesLeft.set(item.product_id, p && p.status === 'live' ? Math.max(0, Math.floor(Number(p.qty) || 0)) : 0);
    }
  }
  const lines = items.map((item) => {
    // No listing to take a copy from: nothing was restocked on cancel, nothing to reserve.
    if (isClaim || !item.product_id) return { item, available: true, reason: '' };
    const left = copiesLeft.get(item.product_id);
    if (left > 0) {
      copiesLeft.set(item.product_id, left - 1);
      return { item, available: true, reason: '' };
    }
    const p = products.get(item.product_id);
    let reason = 'sold'; // reserved/sold by another order, or live with too few copies left
    if (!p) reason = 'deleted';
    else if (p.status === 'hidden') reason = p.channel === 'claim' ? 'takenDown' : 'hidden';
    else if (p.status === 'draft') reason = 'draft';
    return { item, available: false, reason };
  });
  return { isClaim, lines };
}

/**
 * The order's money once the unavailable cards are left off, priced the way checkout
 * priced it: the cards' own order prices, the order's promo code worked out again on the
 * smaller subtotal (never more than the discount the buyer had, never more than the
 * cards), and the same delivery fee. A code deleted since is scaled down in proportion.
 */
function priceWithout(row, keptItems, creditCap = Infinity) {
  const subtotal = money2(keptItems.reduce((sum, i) => sum + Number(i.price || 0), 0));
  const hadDiscount = Math.max(0, Number(row.discount) || 0);
  let discount = 0;
  if (hadDiscount > 0 && subtotal > 0) {
    const promo = row.promo_code ? promoByCode.get(row.promo_code) : null;
    let raw = promo ? (promo.type === 'percent' ? subtotal * (Number(promo.value) / 100) : Number(promo.value)) : NaN;
    if (!Number.isFinite(raw) || raw < 0) {
      raw = Number(row.subtotal) > 0 ? hadDiscount * (subtotal / Number(row.subtotal)) : 0;
    }
    discount = money2(Math.min(raw, subtotal, hadDiscount));
  }
  const fee = money2(row.fee);
  // Store credit the order had: never more than it had, the cards left, or (when
  // restoring) what the buyer still has, since a cancelled order's credit went back.
  const creditUsed = money2(Math.max(0, Math.min(Number(row.credit_used) || 0, subtotal - discount, creditCap)));
  return { subtotal, discount, creditUsed, fee, total: money2(subtotal - discount - creditUsed + fee) };
}

/** The read-only answer to "can this order be restored, and what would it look like?" */
function previewFromPlan(row, plan) {
  const settings = getSettings();
  const kept = plan.lines.filter((l) => l.available).map((l) => l.item);
  const unavailableCount = plan.lines.length - kept.length;

  let blocked = '';
  if (row.status !== 'cancelled') blocked = 'Only a cancelled order can be restored.';
  else if (!plan.lines.length) blocked = 'This order has no cards on it, so there is nothing to restore.';
  else if (!kept.length) {
    blocked =
      plan.lines.length === 1
        ? "This order's card is no longer available (see why below), so there is nothing to restore."
        : "None of this order's cards are available any more (see why below), so there is nothing to restore.";
  }

  const without = unavailableCount && kept.length ? priceWithout(row, kept) : null;
  return {
    id: row.id,
    source: row.source || 'store',
    status: row.status,
    canRestore: !blocked,
    blocked,
    // The new hold a restore to 'awaiting payment' gives a shop order (0 = no expiry).
    reservationMinutes: plan.isClaim ? 0 : settings.reservation,
    telegramLinked: Boolean(row.telegram_user_id),
    availableCount: kept.length,
    unavailableCount,
    items: plan.lines.map(({ item, available, reason }) => ({
      itemId: item.id,
      productId: item.product_id || null,
      name: item.name,
      label: item.label || '',
      set: item.set_name,
      number: item.number,
      condition: item.condition,
      variant: item.variant,
      price: item.price,
      image: item.image,
      available,
      reasonCode: reason,
      reason: reason ? UNAVAILABLE_REASON[reason] : '',
    })),
    current: {
      subtotal: row.subtotal,
      discount: row.discount,
      promoCode: row.promo_code || '',
      fee: row.fee,
      total: row.total,
      delivery: row.delivery,
    },
    // The totals when the unavailable cards are left off, or null when nothing would be.
    withoutUnavailable: without
      ? { ...without, belowMinimum: !plan.isClaim && settings.minimum > 0 && without.subtotal < settings.minimum, minimum: settings.minimum }
      : null,
  };
}

/** What restoring would do, without changing anything. null when there's no such order. */
function restorePreview(id) {
  const row = oneOrder.get(id);
  return row ? previewFromPlan(row, restorePlan(row)) : null;
}

const restoreConflict = (message) => Object.assign(new Error(message), { restoreConflict: true });

// One transaction: the stock check, the re-reserve, dropping cards and the new status
// all land together or not at all, so a card can't be reserved twice in between.
const runRestore = db.transaction((id, status, dropUnavailable) => {
  const row = oneOrder.get(id);
  if (!row) return { ok: false, httpStatus: 404, error: 'Order not found.' };
  const plan = restorePlan(row);
  const preview = previewFromPlan(row, plan);
  if (!preview.canRestore) {
    return { ok: false, httpStatus: 409, code: 'cannot_restore', error: preview.blocked, preview };
  }
  if (preview.unavailableCount && !dropUnavailable) {
    const n = preview.unavailableCount;
    return {
      ok: false,
      httpStatus: 409,
      code: 'items_unavailable',
      error:
        `${n === 1 ? '1 card on this order is' : `${n} cards on this order are`} no longer available. ` +
        'Restore it without them, or put them back on sale first.',
      preview,
    };
  }

  const kept = [];
  const dropped = [];
  const reservedIds = new Set();
  for (const line of plan.lines) {
    if (!line.available) {
      dropped.push(line.item);
      continue;
    }
    kept.push(line.item);
    if (plan.isClaim || !line.item.product_id) continue;
    if (reserveOne.run(line.item.product_id).changes !== 1) {
      throw restoreConflict(`"${line.item.name}" was just taken by another order. Check the list again.`);
    }
    reservedIds.add(line.item.product_id);
  }
  for (const item of dropped) deleteOrderItem.run(item.id, row.id);

  // Nothing left off: the order keeps exactly the money it had.
  // A cancelled order's store credit went back to the buyer, who may have spent it since:
  // it comes back on the order only as far as they still have it.
  const creditCap = Number(row.credit_used) > 0
    ? storeCredit.creditFor({ id: row.telegram_user_id, handle: row.telegram }).balance
    : 0;
  const totals = priceWithout(row, dropped.length ? kept : itemsForOrder.all(row.id), creditCap);
  if (!dropped.length) Object.assign(totals, { subtotal: row.subtotal, discount: row.discount });
  totals.total = money2(totals.subtotal - totals.discount - totals.creditUsed + Number(row.fee || 0));
  // What it earns on: never more than before, nor more than the cards now left on it.
  const creditBase = money2(
    Math.max(0, Math.min(Number(row.credit_base) || 0, totals.subtotal - totals.discount - totals.creditUsed))
  );
  if (saveRestored.run({ id: row.id, status, subtotal: totals.subtotal, discount: totals.discount, credit_used: totals.creditUsed, credit_base: creditBase, total: totals.total }).changes !== 1) {
    throw restoreConflict('This order changed while it was being restored. Try again.');
  }

  // Same as checkout: report the cards this order just took the last copy of.
  const outOfStock = [];
  for (const pid of reservedIds) {
    const p = selectProduct.get(pid);
    if (p && p.qty <= 0) outOfStock.push({ name: p.name, set: p.set_name, qty: p.qty });
  }

  // Straight to paid: exactly what marking it paid does (advanceOrderStatus).
  let reward = null;
  if (status === 'paid') {
    markSoldOut(row.id);
    reward = referrals.rewardForPaidOrder(oneOrder.get(row.id));
  }
  return { ok: true, order: oneOrder.get(row.id), items: itemsForOrder.all(row.id), dropped, outOfStock, reward };
});

/**
 * The single canonical way to reopen a cancelled order (the admin's Restore Order).
 * status: 'awaiting payment' (a fresh payment window from now) or 'paid'. Every card that
 * is still available is taken off sale again exactly as checkout does; if any isn't, this
 * refuses (409, with the preview) unless dropUnavailable is true, in which case those cards
 * come off the order and its totals are worked out again. Announces 'orderStatusChanged'
 * (reason 'restored') for the buyer's message and 'orderRestored' for the seller's chat;
 * never 'productsLive', since cards only leave the shelf here.
 */
function restoreOrder(id, { status, dropUnavailable = false } = {}) {
  const target = String(status || '').trim();
  if (!RESTORE_TARGETS.has(target)) {
    return { ok: false, httpStatus: 400, error: 'Choose whether the buyer still needs to pay or has already paid.' };
  }

  let result;
  try {
    result = runRestore(id, target, dropUnavailable === true);
  } catch (err) {
    if (!err.restoreConflict) throw err;
    return { ok: false, httpStatus: 409, code: 'items_unavailable', error: err.message, preview: restorePreview(id) };
  }
  if (!result.ok) return result;

  const { order, items, dropped, outOfStock, reward } = result;
  if (reward) events.emit('referralRewarded', reward);
  // Listeners never throw, so these can't undo the restore above.
  events.emit('orderStatusChanged', { order, from: 'cancelled', to: target, reason: 'restored', dropped: dropped.length });
  events.emit('orderRestored', { order, items, dropped, outOfStock });
  return { ok: true, order, items, dropped };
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
  restorePreview,
  restoreOrder,
  parseTrackingNumber,
  trackingUrl,
  trackingFields,
  reservationFields,
  setTrackingNumber,
};
