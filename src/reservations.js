'use strict';

/**
 * Releases unpaid online shop orders after the "Reservation Minutes" setting (default 15).
 *
 * Checkout takes a card off sale the moment an order is placed, so an order nobody pays
 * for would otherwise hold its cards forever. Every minute this cancels online shop orders
 * still 'awaiting payment' past the limit, through the same advanceOrderStatus() the admin
 * uses (restocks the cards, revokes any referral reward), and tells the seller on Telegram.
 * A buyer who logged in with Telegram also gets a message saying why (src/telegram.js).
 *
 * Claim sale bills (source = 'claim') are never touched; they follow the billing message's
 * own terms. A reservation of 0 turns expiry off.
 */

const { db, getSettings } = require('./db');
const orders = require('./orders');
const telegram = require('./telegram');

// The window runs from hold_from when it is set (a restored order, or one put back to
// awaiting payment), so such an order gets a full new window instead of being swept at
// once for having been placed long ago. Same rule as reservationFields() in src/orders.js.
const staleOrders = db.prepare(
  `SELECT id FROM orders
   WHERE COALESCE(source, 'store') = 'store'
     AND status = 'awaiting payment'
     AND COALESCE(NULLIF(hold_from, ''), created_at) <= datetime('now', ?)
   ORDER BY COALESCE(NULLIF(hold_from, ''), created_at)`
);

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

let timer = null;

/** Cancels every expired order now. Returns the cancelled orders. */
function sweep() {
  const minutes = getSettings().reservation;
  if (!(minutes > 0)) return [];

  const expired = [];
  for (const { id } of staleOrders.all(`-${minutes} minutes`)) {
    // reason 'expired' lets the buyer's Telegram message say why (src/telegram.js).
    const result = orders.advanceOrderStatus(id, 'cancelled', { reason: 'expired' });
    if (result.ok) expired.push(result.order);
    else console.error(`[reservations] could not expire ${id}: ${result.error}`);
  }

  if (expired.length) {
    console.log(`[reservations] released ${expired.length} unpaid order(s): ${expired.map((o) => o.id).join(', ')}`);
    const lines = expired.map(
      (o) => `• <code>${esc(o.id)}</code> · ${esc(o.buyer)}${o.telegram ? ` (${esc(o.telegram)})` : ''} · $${Number(o.total || 0).toFixed(2)}`
    );
    telegram
      .notifyAdmin(
        `⏰ <b>${expired.length === 1 ? 'Unpaid order released' : `${expired.length} unpaid orders released`}</b>\n` +
          `Not marked paid within ${minutes} minutes, so ${expired.length === 1 ? 'it was' : 'they were'} cancelled and the cards are back on sale.\n\n` +
          `${lines.join('\n')}\n\n` +
          'If one of these buyers did pay, open it in Admin → Orders → Cancelled and tap Restore Order.'
      )
      .catch((err) => console.error('[reservations] Telegram notice failed:', err.message));
  }
  return expired;
}

function start({ everySeconds = 60 } = {}) {
  if (timer) return;
  const run = () => {
    try {
      sweep();
    } catch (err) {
      console.error('[reservations] sweep failed:', err.message);
    }
  };
  setTimeout(run, 15_000).unref();
  timer = setInterval(run, everySeconds * 1000);
  timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { sweep, start, stop };
