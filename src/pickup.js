'use strict';

// Self-collect at one of the seller's listed events (trade shows, Admin → Trade Shows).
//
// - Website buyers choose Self-Pickup at checkout and pick an upcoming event.
// - Claim sale buyers choose, on their My Claims page, between mailing and collecting at
//   an event, for all their unpaid claim bills at once, so one mailing fee still covers
//   claims that go out in one parcel (the same rule src/claimSale.js uses).
//
// The order keeps the event's id and a label ("Venue, Place · Sat 6 Dec · Table B12")
// copied at the time, so the order still says where to collect if the event is edited
// or deleted later.

const { db, getSettings } = require('./db');
const events = require('./events');

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Today in Singapore, YYYY-MM-DD. */
function sgToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

const upcomingRows = db.prepare(
  'SELECT * FROM trade_shows WHERE COALESCE(NULLIF(end_date, \'\'), start_date) >= ? ORDER BY start_date ASC'
);
const oneShow = db.prepare('SELECT * FROM trade_shows WHERE id = ?');

function dayLabel(ymd) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  if (!y || !m || !d) return '';
  const wd = DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${wd} ${d} ${MONTHS[m - 1]}`;
}

/** "Venue, Place · Sat 6 – Sun 7 Dec · Table B12" */
function labelFor(show) {
  let start = dayLabel(show.start_date);
  const end = show.end_date && show.end_date > show.start_date ? dayLabel(show.end_date) : '';
  // Same month: "Sat 6 – Sun 7 Dec".
  if (end && start.slice(-3) === end.slice(-3)) start = start.slice(0, -4);
  const when = end ? `${start} – ${end}` : start;
  return [
    [show.venue, show.location].filter(Boolean).join(', '),
    when,
    show.table_no ? `Table ${show.table_no}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

function addDays(ymd, n) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** The last day (YYYY-MM-DD) buyers can choose to collect at this show: the day before it.
    Choices stay open until 11:59pm (Singapore) that night. */
function closesOn(show) {
  return addDays(show.start_date, -1);
}

/** "Thu 10 Dec" */
function shortDay(ymd) {
  return dayLabel(ymd);
}

/** When choices close: "11:59pm, Thu 10 Dec" */
function closeLabel(ymd) {
  return `11:59pm, ${dayLabel(ymd)}`;
}

/** Shows not over yet, soonest first; `open` while buyers can still choose them. */
function upcomingEvents() {
  const today = sgToday();
  return upcomingRows.all(today).map((s) => ({
    id: s.id,
    venue: s.venue,
    location: s.location,
    startDate: s.start_date,
    endDate: s.end_date || '',
    tableNo: s.table_no,
    label: labelFor(s),
    closes: closesOn(s),
    closesLabel: closeLabel(closesOn(s)),
    open: today <= closesOn(s),
  }));
}

/**
 * The show with this id as { id, label, open, closes }, or null (unknown or already over).
 * `open` is false once its self-collect cut-off has passed.
 */
function resolveEvent(id) {
  const show = id ? oneShow.get(String(id)) : null;
  if (!show) return null;
  const today = sgToday();
  if ((show.end_date || show.start_date) < today) return null;
  return { id: show.id, label: labelFor(show), closes: closesOn(show), open: today <= closesOn(show) };
}

/** A show buyers can still choose (not past its cut-off), or null. */
function openEvent(id) {
  const e = resolveEvent(id);
  return e && e.open ? e : null;
}

/* ------------------------------------------------- claim sale buyers --- */

const MAIL = 'Tracked Mailing';
const MAIL_PAID = 'Tracked Mailing (Paid)';
const PICKUP = 'Self-Pickup';
// The choices a buyer may switch between themselves. Holds are agreed with the seller,
// so a bill on hold stays as the seller set it.
const BUYER_CHANGEABLE = new Set([MAIL, MAIL_PAID, PICKUP]);

const buyerClaimOrders = db.prepare(
  `SELECT * FROM orders WHERE source = 'claim' AND status IN ('awaiting payment', 'paid', 'packed')
   AND (telegram_user_id = @id OR (@handle <> '' AND lower(telegram) = lower(@handle)))
   ORDER BY created_at ASC`
);
const setClaimDelivery = db.prepare(
  `UPDATE orders SET delivery = @delivery, fee = @fee, total = subtotal - discount + @fee,
     billed_at = CASE WHEN fee <> @fee THEN '' ELSE billed_at END,
     pickup_show = @pickup_show, pickup_label = @pickup_label, updated_at = datetime('now')
   WHERE id = @id AND source = 'claim' AND status = 'awaiting payment'`
);

const getChoice = db.prepare('SELECT * FROM collect_choices WHERE telegram_user_id = ?');
const getChoiceByName = db.prepare("SELECT * FROM collect_choices WHERE username <> '' AND lower(username) = lower(?)");
const saveChoice = db.prepare(
  `INSERT INTO collect_choices (telegram_user_id, username, show_id) VALUES (@id, @username, @show)
   ON CONFLICT(telegram_user_id) DO UPDATE SET username = @username, show_id = @show, updated_at = datetime('now')`
);
const dropChoice = db.prepare('DELETE FROM collect_choices WHERE telegram_user_id = ?');

/**
 * The show a claim buyer chose to collect at, as { id, label }, while it's still to come
 * (null otherwise). By Telegram user id, else by @username.
 */
function standingChoice(userId, username) {
  const row = (Number(userId) > 0 && getChoice.get(Number(userId))) || (username && getChoiceByName.get(String(username).replace(/^@/, '')));
  return row ? resolveEvent(row.show_id) : null;
}

/** The standing choice, for claims billed now: only while that show is still open. */
function standingChoiceOpen(userId, username) {
  const e = standingChoice(userId, username);
  return e && e.open ? e : null;
}

/** What a claim bill's delivery is, for the buyer's My Claims page. */
function claimDeliveryState(customer) {
  const rows = buyerClaimOrders.all({ id: customer.id, handle: customer.username ? '@' + customer.username : '' });
  const unpaid = rows.filter((o) => o.status === 'awaiting payment');
  const open = unpaid.filter((o) => BUYER_CHANGEABLE.has(o.delivery));
  const pickup = open.find((o) => o.delivery === PICKUP);
  const standing = standingChoice(customer.id, customer.username);
  const collecting = open.length ? pickup && open.every((o) => o.delivery === PICKUP) : Boolean(standing);
  // Collecting at a show whose cut-off has passed: locked (the seller has packed for it).
  const at = collecting ? resolveEvent(pickup ? pickup.pickup_show : standing.id) : null;
  return {
    // Unpaid bills the buyer can still choose for (none: the choice is for claims to come).
    orderIds: open.map((o) => o.id),
    // Unpaid bills held by the seller, left as they are.
    heldIds: unpaid.filter((o) => !BUYER_CHANGEABLE.has(o.delivery)).map((o) => o.id),
    choice: collecting ? 'pickup' : 'mail',
    eventId: pickup ? pickup.pickup_show : standing ? standing.id : '',
    eventLabel: pickup ? pickup.pickup_label : standing ? standing.label : '',
    locked: Boolean(at && !at.open),
    closes: at ? at.closes : '',
    closesLabel: at ? closeLabel(at.closes) : '',
    mailing: Math.round(Number(getSettings().mailing || 0) * 100) / 100,
    events: upcomingEvents(),
  };
}

/**
 * The buyer's choice for every unpaid claim bill they may change: 'mail', or 'pickup' at
 * an upcoming event. Mailing is charged once: on the oldest bill, unless a paid or packed
 * bill already carries it (then every bill is "mailing paid").
 */
const chooseClaimDelivery = db.transaction((customer, choice, eventId) => {
  const rows = buyerClaimOrders.all({ id: customer.id, handle: customer.username ? '@' + customer.username : '' });
  const open = rows.filter((o) => o.status === 'awaiting payment' && BUYER_CHANGEABLE.has(o.delivery));

  // Already collecting at a show past its cut-off: only the seller changes that now.
  const current = open.find((o) => o.delivery === PICKUP);
  const currentShow = current
    ? resolveEvent(current.pickup_show)
    : open.length ? null : standingChoice(customer.id, customer.username);
  if (currentShow && !currentShow.open) {
    return { ok: false, status: 409, error: `Self-collect choices for this show closed at ${closeLabel(currentShow.closes)}. Please message us to change it.` };
  }

  let event = null;
  if (choice === 'pickup') {
    const show = resolveEvent(eventId);
    if (show && !show.open) {
      return { ok: false, status: 400, error: `Self-collect for that show closed at ${closeLabel(show.closes)}. Please pick a later show.` };
    }
    event = show;
    if (!event) return { ok: false, status: 400, error: 'Please pick one of the upcoming events.' };
  } else if (choice !== 'mail') {
    return { ok: false, status: 400, error: 'Choose mailing or self-collect.' };
  }

  // Kept for claims billed later (until the show is over); mailing clears it.
  const standingBefore = standingChoice(customer.id, customer.username);
  if (event) saveChoice.run({ id: customer.id, username: customer.username || '', show: event.id });
  else dropChoice.run(customer.id);
  const standingChanged = (standingBefore && standingBefore.id) !== (event && event.id);

  const before = open.map((o) => ({ id: o.id, delivery: o.delivery, total: o.total, label: o.pickup_label }));
  const mailing = Math.round(Number(getSettings().mailing || 0) * 100) / 100;
  const paidAlready = rows.some(
    (o) => o.status !== 'awaiting payment' && ((o.delivery === MAIL && o.fee > 0) || o.delivery === 'Hold Mailing (Paid)')
  );
  open.forEach((o, i) => {
    const pickup = choice === 'pickup';
    const delivery = pickup ? PICKUP : i === 0 && !paidAlready ? MAIL : MAIL_PAID;
    setClaimDelivery.run({
      id: o.id,
      delivery,
      fee: delivery === MAIL ? mailing : 0,
      pickup_show: pickup ? event.id : '',
      pickup_label: pickup ? event.label : '',
    });
  });
  const after = open.length
    ? db.prepare(`SELECT id, delivery, total, pickup_label FROM orders WHERE id IN (${open.map(() => '?').join(',')})`).all(...open.map((o) => o.id))
    : [];
  const changed = standingChanged || after.some((a) => {
    const b = before.find((x) => x.id === a.id);
    return !b || b.delivery !== a.delivery || b.total !== a.total || b.label !== a.pickup_label;
  });
  return { ok: true, changed, orders: after, event };
});

function chooseForBuyer(customer, choice, eventId) {
  const result = chooseClaimDelivery(customer, choice, eventId);
  if (result.ok && result.changed) {
    events.emit('claimDeliveryChosen', { customer, choice, event: result.event, orders: result.orders });
  }
  return result;
}

module.exports = {
  sgToday,
  labelFor,
  upcomingEvents,
  resolveEvent,
  openEvent,
  closesOn,
  shortDay,
  closeLabel,
  standingChoice,
  standingChoiceOpen,
  claimDeliveryState,
  chooseForBuyer,
  PICKUP,
};
