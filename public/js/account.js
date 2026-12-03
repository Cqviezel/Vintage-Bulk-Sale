'use strict';

/* Customer account: claimed cards and orders for the logged-in Telegram user.
   Everything renders client-side from /api/customer/me, /api/settings and
   /api/customer/orders. Views are hash-routed (#overview, #claims, #orders, #profile). */

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (v) =>
  String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => '$' + Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/* ---------------------------------------------------------------- icons --- */

const ICONS = {
  dashboard: '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
  layers: '<path d="m12 2 9 5-9 5-9-5 9-5z"/><path d="m3 12 9 5 9-5"/><path d="m3 17 9 5 9-5"/>',
  receipt: '<path d="M5 3h14v18l-3.5-2-3.5 2-3.5-2L5 21z"/><path d="M9 8h6M9 12h6M9 16h3"/>',
  bag: '<path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  send: '<path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/>',
  wallet: '<rect x="2" y="6" width="20" height="14" rx="2"/><path d="M2 10h20"/><path d="M16 15h2"/>',
  truck: '<path d="M1 4h14v12H1z"/><path d="M15 8h4l4 4v4h-8z"/><circle cx="5.5" cy="18.5" r="2"/><circle cx="18.5" cy="18.5" r="2"/>',
  check: '<path d="m5 12 5 5L20 7"/>',
  checkCircle: '<circle cx="12" cy="12" r="10"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  alert: '<circle cx="12" cy="12" r="10"/><path d="M12 7.5v5M12 16.5h.01"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  package: '<path d="M21 8a2 2 0 0 0-1-1.7l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.7l7 4a2 2 0 0 0 2 0l7-4a2 2 0 0 0 1-1.7z"/><path d="M3.3 7 12 12l8.7-5"/><path d="M12 22V12"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
  help: '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  chat: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-5A8 8 0 1 1 21 12z"/>',
  gift: '<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M12 8v13"/><path d="M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7"/><path d="M7.5 8a2.5 2.5 0 0 1 0-5C11 3 12 8 12 8s1-5 4.5-5a2.5 2.5 0 0 1 0 5"/>',
};
const icon = (name, cls = '') => `<svg class="i ${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ''}</svg>`;

/* --------------------------------------------------------------- status --- */

const FLOW = ['awaiting payment', 'paid', 'packed', 'mailed', 'completed'];
const STATUS = {
  'awaiting payment': { label: 'Awaiting payment', step: 'Invoiced', cls: 'b-awaiting', group: 'topay' },
  paid: { label: 'Paid', step: 'Paid', cls: 'b-paid', group: 'progress' },
  packed: { label: 'Packed', step: 'Packed', cls: 'b-packed', group: 'progress' },
  mailed: { label: 'Mailed', step: 'Mailed', cls: 'b-mailed', group: 'progress' },
  completed: { label: 'Completed', step: 'Delivered', cls: 'b-completed', group: 'done' },
  cancelled: { label: 'Cancelled', step: 'Cancelled', cls: 'b-cancelled', group: 'cancelled' },
};
const statusOf = (s) => STATUS[s] || { label: s, step: s, cls: '', group: 'progress' };
const badge = (s) => `<span class="badge ${statusOf(s).cls}">${esc(statusOf(s).label)}</span>`;

/* How long mailing takes once payment is confirmed. Kept in one place so every
   status line quotes the same promise. */
const MAIL_DAYS = '2⁠–⁠3 working days'; // word joiners keep "2–3" on one line
const isPickup = (o) => /pick-?up/i.test(o.delivery || '');
// Claim sale bills can be held so several sales go out in one parcel.
const isHeld = (o) => /^hold/i.test(o.delivery || '');

const fmtDate = (s, long) => {
  const d = new Date(String(s || '').replace(' ', 'T') + 'Z');
  if (isNaN(d)) return '';
  return d.toLocaleDateString(undefined, long ? { day: 'numeric', month: 'long', year: 'numeric' } : { day: 'numeric', month: 'short', year: 'numeric' });
};

/* ---------------------------------------------------------------- state --- */

const state = {
  customer: null,
  // Store credit from /api/customer/me: { enabled, every, amount, balance, toNext, expiresAt, ... }
  credit: null,
  settings: {},
  orders: [],
  // Mailing or self-collect for unpaid claim bills (/api/customer/claim-delivery).
  claimDelivery: null,
  claimFilter: 'all',
  claimQuery: '',
  openOrders: new Set(),
};

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Something went wrong.');
  return data;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3500);
}

const handle = (c) => (c.username ? '@' + c.username : 'No username');
const displayName = (c) => c.firstName || (c.username ? '@' + c.username : 'Telegram user');
const initials = (c) => (c.firstName || c.username || '?').trim().charAt(0);
/** The claim sale channel (falling back to the main one) as a t.me link. Settings may
    hold "@handle" or a full URL. */
function telegramUrl() {
  const v = String(state.settings.claimTelegram || state.settings.telegram || '').trim();
  if (!v) return '';
  if (/^https?:\/\//i.test(v)) return v;
  return `https://t.me/${encodeURIComponent(v.replace(/^@/, ''))}`;
}
/** The seller's contact handle as a t.me link, or "us" when none is set. Used in
    payment copy that has to work for both claim sale and web store orders. */
function contactLink() {
  const user = String(state.settings.contactTelegram || '').trim().replace(/^@/, '');
  if (!user) return 'us';
  return `<a href="https://t.me/${esc(encodeURIComponent(user))}" target="_blank" rel="noopener">@${esc(user)}</a>`;
}
/** A t.me link that opens a chat with the seller, optionally with a message typed in
    for the buyer. Empty when no contact handle is set, so callers can hide the link. */
function contactUrl(text) {
  const user = String(state.settings.contactTelegram || '').trim().replace(/^@/, '');
  if (!user) return '';
  return `https://t.me/${encodeURIComponent(user)}${text ? `?text=${encodeURIComponent(text)}` : ''}`;
}
/** Only http(s) links are shown as tracking links. */
const safeUrl = (u) => (/^https?:\/\//i.test(String(u || '').trim()) ? String(u).trim() : '');

/* ---------------------------------------------------------- derived data --- */

const liveOrders = () => state.orders.filter((o) => o.status !== 'cancelled');

function claimedItems() {
  const items = [];
  for (const o of state.orders) {
    if (o.status === 'cancelled') continue;
    for (const i of o.items) items.push({ ...i, order: o });
  }
  return items;
}

function stats() {
  const live = liveOrders();
  const owing = live.filter((o) => o.status === 'awaiting payment');
  return {
    owingCount: owing.length,
    owed: owing.reduce((s, o) => s + o.total, 0),
    inTransit: live.filter((o) => statusOf(o.status).group === 'progress').length,
    cards: claimedItems().length,
    spent: live.filter((o) => o.status !== 'awaiting payment').reduce((s, o) => s + o.total, 0),
    completed: live.filter((o) => o.status === 'completed').length,
  };
}

/* -------------------------------------------------------------- pieces --- */

function imgOrPlaceholder(src, alt = '') {
  return src ? `<img src="${esc(src)}" alt="${esc(alt)}" loading="lazy">` : icon('image');
}

function cardTile(i) {
  const set = [i.set, i.number && '#' + i.number].filter(Boolean).join(' · ');
  return `
    <article class="tcg">
      <div class="tcg-img">${imgOrPlaceholder(i.image, i.name)}${badge(i.order.status)}</div>
      <div class="tcg-body">
        <div class="tcg-name">${esc(i.name)}</div>
        <div class="tcg-set">${esc(set || '—')}</div>
        <div class="tcg-foot">
          <span class="tcg-price num">${money(i.price)}</span>
          ${i.condition ? `<span class="chip">${esc(i.condition)}</span>` : `<span class="tcg-order">${esc(i.order.id)}</span>`}
        </div>
      </div>
    </article>`;
}

function emptyState(ico, title, text, withActions = true) {
  const tg = telegramUrl();
  return `
    <div class="empty">
      <div class="e-ico">${icon(ico)}</div>
      <h3>${esc(title)}</h3>
      <p>${esc(text)}</p>
      ${
        withActions
          ? `<div class="actions">
              <a class="btn btn-primary" href="/">${icon('bag', 'i-sm')}Shop The Store</a>
              ${tg ? `<a class="btn btn-secondary" href="${esc(tg)}" target="_blank" rel="noopener">${icon('send', 'i-sm')}Claim Sale Channel</a>` : ''}
            </div>`
          : ''
      }
    </div>`;
}

function tracker(status) {
  // A cancelled order has no progress to show; statusNote() explains what happened.
  if (status === 'cancelled') return '';
  const at = FLOW.indexOf(status);
  return `<div class="tracker">${FLOW.map((s, i) => {
    const done = i <= at;
    return `<div class="t-step ${done ? 'done' : ''} ${i === at ? 'now' : ''}">
        <div class="t-dot">${done ? icon('check') : i + 1}</div>
        <div class="t-label">${esc(statusOf(s).step)}</div>
      </div>`;
  }).join('')}</div>`;
}

/** The order's status in plain words, what happens next, its tracking number when we
    have one, and a way to ask us about it. Headlines match the storefront's Order
    Tracking so buyers see the same words in both places. */
function statusNote(o) {
  const contact = contactLink();
  const pickup = isPickup(o);
  const held = isHeld(o);
  const heldText = 'so they can go out in one parcel with your later claims';
  const collectAt = o.pickupLabel ? `Collect them at <b>${esc(o.pickupLabel)}</b>. Show your order ID at our table.` : '';
  const mins = Number(state.settings.reservation) || 0;
  const paynow = String(state.settings.paynow || '').trim();
  const trackNo = String(o.trackingNumber || '').trim();
  const trackUrl = safeUrl(o.trackingUrl);

  let ico = 'checkCircle';
  let tone = '';
  let title = statusOf(o.status).label;
  let text = '';
  let steps = '';
  switch (o.status) {
    case 'awaiting payment':
      ico = 'wallet';
      tone = 'warn';
      title = 'Waiting for your payment';
      text = "We haven't received your payment for this order yet.";
      steps = `<ol class="sn-steps">
          <li>Pay <b>${money(o.total)}</b> by PayNow with reference <b>${esc(o.id)}</b>, then send the payment screenshot to ${contact} on Telegram.${
            paynow ? `<span class="pay-note">${esc(paynow)}</span>` : ''
          }</li>
          <li>We confirm your payment and mark the order paid here.</li>
          <li>${
            pickup
              ? collectAt || 'We message you on Telegram to arrange pickup.'
              : held
                ? `We hold your cards ${heldText}.`
                : `We mail it by SingPost tracked mail within ${MAIL_DAYS}, and send you the tracking number on Telegram.`
          }</li>
        </ol>`;
      break;
    case 'paid':
      ico = 'wallet';
      title = held ? 'Paid — on hold' : "Paid — we're packing it";
      text = pickup
        ? `We've confirmed your payment. ${collectAt || "We'll message you on Telegram to arrange pickup."}`
        : held
          ? `We've confirmed your payment. Your cards are on hold ${heldText}.`
          : `We've confirmed your payment. Your order will be mailed by SingPost tracked mail within ${MAIL_DAYS}, and we'll send the tracking number on Telegram.`;
      break;
    case 'packed':
      ico = 'package';
      title = pickup ? 'Packed — ready for pickup' : held ? 'Packed — on hold' : 'Packed — mailing soon';
      text = pickup
        ? `Your cards are packed. ${collectAt || "We'll message you on Telegram to arrange pickup."}`
        : held
          ? `Your cards are packed and on hold ${heldText}.`
          : "Your cards are packed and will go out by SingPost tracked mail shortly. We'll send the tracking number on Telegram.";
      break;
    case 'mailed':
      ico = 'truck';
      title = 'Mailed by SingPost tracked mail';
      text = `Your parcel is on its way. ${
        trackNo ? 'Use the tracking number below to follow it.' : "We've sent the tracking number on Telegram."
      } Not arrived? Message ${contact} with your order ID and we'll trace it with SingPost.`;
      break;
    case 'completed':
      title = 'Completed';
      text = pickup
        ? 'Your cards have been collected. Enjoy them!'
        : `Your cards have been delivered. If a card arrived damaged or not as described, message ${contact} within 48 hours of delivery with photos for a refund or replacement.`;
      break;
    case 'cancelled':
      ico = 'alert';
      tone = 'bad';
      title = 'Cancelled';
      text = `This order was cancelled and its cards have gone back on sale. Store orders are cancelled automatically when payment isn't confirmed within ${
        mins ? `${plural(mins, 'minute')} of ordering` : 'the payment window'
      }. If you paid after it was cancelled, message ${contact} with the order ID and we'll refund you in full.`;
      break;
  }

  const tracking =
    trackNo || trackUrl
      ? `<div class="sn-track">
          ${trackNo ? `<div class="sn-track-no"><span>Tracking number</span><b>${esc(trackNo)}</b></div>` : ''}
          <div class="sn-track-actions">
            ${trackNo ? `<button type="button" class="btn btn-secondary btn-sm" data-copy="${esc(trackNo)}">Copy</button>` : ''}
            ${trackUrl ? `<a class="btn btn-secondary btn-sm" href="${esc(trackUrl)}" target="_blank" rel="noopener">Track Parcel${icon('external', 'i-sm')}</a>` : ''}
          </div>
        </div>`
      : '';
  const ask = contactUrl(`Hi! I have a question about order ${o.id}.`);

  return `
    <div class="status-note ${tone}">
      <div class="sn-head">
        <span class="sn-ico">${icon(ico)}</span>
        <div><b>${esc(title)}</b><p>${text}</p></div>
      </div>
      ${steps}
      ${tracking}
      ${
        ask
          ? `<div class="sn-foot">Questions about this order?
              <a class="link" href="${esc(ask)}" target="_blank" rel="noopener">${icon('chat', 'i-sm')}Message Us On Telegram</a></div>`
          : ''
      }
    </div>`;
}

function orderDetail(o) {
  const lines = o.items
    .map((i) => {
      const set = [i.set, i.number && '#' + i.number].filter(Boolean).join(' · ');
      const chips = [i.condition, i.variant].filter(Boolean).map((c) => `<span class="chip">${esc(c)}</span>`).join('');
      return `<div class="line">
          <div class="th">${i.image ? `<img src="${esc(i.image)}" alt="" loading="lazy">` : ''}</div>
          <div class="info"><b>${esc(i.name)}</b><span>${esc(set)}</span>${chips ? `<div class="chips">${chips}</div>` : ''}</div>
          <div class="amt num">${money(i.price)}</div>
        </div>`;
    })
    .join('');
  return `
    <div class="detail">
      <div>
        ${tracker(o.status)}
        ${statusNote(o)}
        <div class="lines">${lines}</div>
      </div>
      <aside class="summary">
        <h4>Summary</h4>
        <div class="s-row"><span>Placed</span><span>${esc(fmtDate(o.createdAt, true))}</span></div>
        <div class="s-row"><span>Delivery</span><span>${esc(o.delivery || '—')}</span></div>
        <div class="s-row"><span>Subtotal</span><span class="num">${money(o.subtotal)}</span></div>
        ${o.discount ? `<div class="s-row"><span>Discount${o.promoCode ? ` (${esc(o.promoCode)})` : ''}</span><span class="num">−${money(o.discount)}</span></div>` : ''}
        ${o.creditUsed ? `<div class="s-row"><span>Store credit</span><span class="num">−${money(o.creditUsed)}</span></div>` : ''}
        ${o.fee ? `<div class="s-row"><span>Mailing</span><span class="num">${money(o.fee)}</span></div>` : ''}
        <div class="s-row total"><span>Total</span><span class="num">${money(o.total)}</span></div>
      </aside>
    </div>`;
}

function thumbs(items) {
  const shown = items.slice(0, 3).map((i) => `<span>${i.image ? `<img src="${esc(i.image)}" alt="">` : ''}</span>`).join('');
  return `<div class="thumbs">${shown}<em>${plural(items.length, 'card')}</em></div>`;
}

/* ---------------------------------------------------------------- views --- */

/** "23 May 2027" from an ISO timestamp. */
const fmtIsoDate = (iso) => {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};

/** The overview's store credit card: balance, progress to the next reward, expiry. */
function creditPanel() {
  const c = state.credit;
  if (!c || !c.enabled) return '';
  const short = (n) => (Number.isInteger(Number(n)) ? '$' + Number(n) : money(n));
  const zeroNote = c.used > 0 ? "You've used all your credit. Keep shopping to earn more" : 'Your credit shows up here once your orders are paid';
  const pct = Math.max(0, Math.min(100, Math.round(((c.every - c.toNext) / c.every) * 100)));
  return `
    <section class="panel credit-panel">
      <div class="panel-head"><div><h3>Store Credit</h3><p>${short(c.amount)} back for every ${short(c.every)} you spend</p></div><span class="kpi-ico">${icon('gift')}</span></div>
      <div class="panel-body">
        <div class="credit-bal num">${money(c.balance)}</div>
        <div class="credit-sub">${c.balance > 0 ? `Ready to use at checkout${c.expiresAt ? ` · use by ${esc(fmtIsoDate(c.expiresAt))}` : ''}` : zeroNote}</div>
        <div class="credit-bar" role="progressbar" aria-label="Progress to your next ${short(c.amount)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="width:${pct}%"></span></div>
        <div class="credit-next"><b class="num">${money(c.toNext)}</b> more to earn your next ${short(c.amount)}</div>
        <p class="credit-fine">Earned on cards bought in our online store once the order is paid (not claim sales or leftovers, not postage). Credit can pay for up to ${c.maxShare}% of the store cards in an order, can't be combined with a promo code, and is kept as long as you order at least once every ${c.expiryMonths} months.</p>
      </div>
    </section>`;
}

/** Mail or self-collect, for every unpaid claim bill the buyer may still change. */
function deliveryPanel() {
  const d = state.claimDelivery;
  const events = (d && d.events) || [];
  // Nothing to choose: no unpaid bills and no show coming up.
  if (!d || (!d.orderIds.length && !events.length)) return '';
  const pickup = d.choice === 'pickup';
  const n = d.orderIds.length;
  const sub = n
    ? `For your ${plural(n, 'unpaid claim bill')} and new claims. You can change this until you pay.`
    : 'For your claims from our claim sales. Choose before you\'re billed, or any time until you pay.';
  const opt = (value, on, title, price, note, disabled = false) => `
    <label class="dlv-opt${on ? ' on' : ''}${disabled ? ' off' : ''}">
      <input type="radio" name="claimDelivery" value="${value}"${on ? ' checked' : ''}${disabled ? ' disabled' : ''}>
      <span><b>${title}</b><em>${price}</em><small>${note}</small></span>
    </label>`;
  const eventOptions = events
    .map((e) => `<option value="${esc(e.id)}"${e.id === d.eventId ? ' selected' : ''}>${esc(e.label)}</option>`)
    .join('');
  const now = pickup && d.eventLabel
    ? `<p class="dlv-now">${icon('checkCircle', 'i-sm')}<span>Collecting at <b>${esc(d.eventLabel)}</b></span></p>`
    : '';
  return `
    <section class="panel dlv-panel" id="deliveryPanel">
      <div class="panel-head"><div><h3>Mail or Self-Collect?</h3><p>${sub}</p></div><span class="kpi-ico">${icon('truck')}</span></div>
      <div class="panel-body">
        ${now}
        <div class="dlv-opts" role="radiogroup" aria-label="Delivery">
          ${opt('mail', !pickup, 'Mail to me', `${money(d.mailing)}`, 'SingPost tracked mail, one fee for all your claims')}
          ${opt('pickup', pickup, 'Self-Collect', 'Free', events.length ? 'At one of our events' : 'No events coming up right now', !events.length)}
        </div>
        <div class="dlv-event${pickup ? '' : ' hidden'}" id="dlvEventWrap">
          <label for="dlvEvent">Collect at</label>
          <select id="dlvEvent">${events.length > 1 && !d.eventId ? '<option value="">Choose an event</option>' : ''}${eventOptions}</select>
        </div>
        ${d.heldIds.length ? `<p class="dlv-note">${plural(d.heldIds.length, 'bill')} on hold stay${d.heldIds.length === 1 ? 's' : ''} as agreed. Message ${contactLink()} to change ${d.heldIds.length === 1 ? 'it' : 'them'}.</p>` : ''}
        <div class="dlv-actions"><button type="button" class="btn btn-primary" id="dlvSave">Save Choice</button></div>
      </div>
    </section>`;
}

function viewOverview() {
  const s = stats();
  const c = state.customer;
  const items = claimedItems();
  const recent = state.orders.slice(0, 5);
  const tg = telegramUrl();

  return `
    <div class="page-head">
      <div>
        <h1 tabindex="-1">Welcome Back, ${esc(c.firstName || handle(c))} <span aria-hidden="true">👋</span></h1>
        <p>Track your Telegram claims and store orders, or shop new cards any time.</p>
      </div>
      <div class="actions">
        ${tg ? `<a class="btn btn-secondary" href="${esc(tg)}" target="_blank" rel="noopener">${icon('send', 'i-sm')}Claim Sale Channel</a>` : ''}
        <a class="btn btn-primary" href="/">${icon('bag', 'i-sm')}Shop The Store</a>
      </div>
    </div>

    ${
      s.owingCount
        ? `<div class="alert">
            <div class="ico">${icon('wallet')}</div>
            <div class="txt"><b>${money(s.owed)} due across ${plural(s.owingCount, 'order')}.</b>
              Pay each order by PayNow with its order ID as the reference, then send the payment screenshot to ${contactLink()} on Telegram to secure your cards.</div>
            <a class="btn btn-secondary" href="#orders">View Orders</a>
          </div>`
        : ''
    }

    ${deliveryPanel()}

    <section class="kpis">
      <div class="kpi ${s.owingCount ? 'warn' : ''}">
        <div class="kpi-top">Amount due<span class="kpi-ico">${icon('wallet')}</span></div>
        <div class="kpi-val num">${money(s.owed)}</div>
        <div class="kpi-foot">${s.owingCount ? plural(s.owingCount, 'unpaid order') : 'Nothing to pay'}</div>
      </div>
      <div class="kpi">
        <div class="kpi-top">In progress<span class="kpi-ico">${icon('truck')}</span></div>
        <div class="kpi-val num">${s.inTransit}</div>
        <div class="kpi-foot">Paid and on the way</div>
      </div>
      <div class="kpi">
        <div class="kpi-top">Cards claimed<span class="kpi-ico">${icon('layers')}</span></div>
        <div class="kpi-val num">${s.cards}</div>
        <div class="kpi-foot">Across ${plural(liveOrders().length, 'order')}</div>
      </div>
      <div class="kpi">
        <div class="kpi-top">Total spent<span class="kpi-ico">${icon('checkCircle')}</span></div>
        <div class="kpi-val num">${money(s.spent)}</div>
        <div class="kpi-foot">${plural(s.completed, 'order')} delivered</div>
      </div>
    </section>

    <div class="cols">
      <section class="panel">
        <div class="panel-head">
          <div><h3>Recent Claims</h3><p>Your latest cards from Telegram and the store</p></div>
          ${items.length ? `<a class="link" href="#claims">View All ${icon('arrow', 'i-sm')}</a>` : ''}
        </div>
        ${
          items.length
            ? `<div class="panel-body"><div class="grid compact">${items.slice(0, 4).map(cardTile).join('')}</div></div>`
            : emptyState('layers', 'No cards yet', 'Claim a card in our Telegram channel or buy one from the store, and it will show up here.')
        }
      </section>

      <div class="stack">
        <section class="panel">
          <div class="panel-head"><div><h3>Order Activity</h3></div>${recent.length ? `<a class="link" href="#orders">All Orders</a>` : ''}</div>
          ${
            recent.length
              ? `<ul class="activity">${recent
                  .map(
                    (o) => `<li><a href="#orders" data-open-order="${esc(o.id)}">
                      <span class="a-ico">${icon('package')}</span>
                      <span class="a-main"><b>${esc(o.id)}</b><span>${esc(fmtDate(o.createdAt))} · ${plural(o.items.length, 'card')}</span></span>
                      <span class="a-side"><b class="num">${money(o.total)}</b>${badge(o.status)}</span>
                    </a></li>`
                  )
                  .join('')}</ul>`
              : `<div class="panel-body muted" style="font-size:13px">No orders yet.</div>`
          }
        </section>

        ${creditPanel()}

        <section class="promo">
          <div class="eyebrow">Online store · Open 24/7</div>
          <h3>Shop Between Claim Sales</h3>
          <p>Browse our full range of vintage singles any time. Same PayNow payment and SingPost tracked mail as our Telegram sales.</p>
          <a class="btn" href="/">Browse The Store ${icon('arrow', 'i-sm')}</a>
          <img src="${esc(window.CTCG_LOGO)}" alt="">
        </section>
      </div>
    </div>`;
}

const CLAIM_FILTERS = [
  ['all', 'All'],
  ['topay', 'To Pay'],
  ['progress', 'In Progress'],
  ['done', 'Completed'],
];

function filteredClaims() {
  const q = state.claimQuery.trim().toLowerCase();
  return claimedItems().filter((i) => {
    if (state.claimFilter !== 'all' && statusOf(i.order.status).group !== state.claimFilter) return false;
    if (!q) return true;
    return [i.name, i.set, i.number, i.order.id].some((v) => String(v || '').toLowerCase().includes(q));
  });
}

function claimsGridHtml(list = filteredClaims()) {
  if (list.length) return `<div class="grid">${list.map(cardTile).join('')}</div>`;
  if (!claimedItems().length) {
    return `<div class="panel">${emptyState('layers', 'No claims yet', 'Cards you win in a Telegram claim sale, or buy from the store, will show up here.')}</div>`;
  }
  return `<div class="panel">${emptyState('search', 'No matching cards', 'Try a different filter or search term.', false)}</div>`;
}

function viewClaims() {
  const all = claimedItems();
  const count = (g) => (g === 'all' ? all.length : all.filter((i) => statusOf(i.order.status).group === g).length);
  return `
    <div class="page-head">
      <div><h1 tabindex="-1"><span class="h-emoji" aria-hidden="true">🃏</span>My Claims</h1><p>Every card you've claimed or bought, and its current status.</p></div>
    </div>
    ${deliveryPanel()}
    <div class="toolbar">
      <div class="seg" role="tablist">
        ${CLAIM_FILTERS.map(
          ([k, l]) => `<button role="tab" aria-selected="${state.claimFilter === k}" class="${state.claimFilter === k ? 'on' : ''}" data-filter="${k}">${l}<span class="n">${count(k)}</span></button>`
        ).join('')}
      </div>
      <label class="search">${icon('search')}<input id="claimSearch" type="search" placeholder="Search cards, sets or order IDs" value="${esc(state.claimQuery)}" aria-label="Search claims"></label>
    </div>
    <div class="sr-only" id="claimStatus" role="status"></div>
    <div id="claimGrid">${claimsGridHtml()}</div>`;
}

function viewOrders() {
  const rows = state.orders
    .map((o) => {
      const open = state.openOrders.has(o.id);
      return `
        <tr class="order-row ${open ? 'open' : ''}" data-toggle-order="${esc(o.id)}">
          <td><span class="oid">${esc(o.id)}</span></td>
          <td class="hide-xs muted">${esc(fmtDate(o.createdAt))}</td>
          <td class="hide-sm">${thumbs(o.items)}</td>
          <td class="hide-sm muted">${esc(o.delivery || '—')}</td>
          <td>${badge(o.status)}</td>
          <td class="r num"><b>${money(o.total)}</b></td>
          <td class="r c-btn"><button type="button" class="row-btn" data-toggle-order="${esc(o.id)}" aria-expanded="${open}" aria-label="Details for order ${esc(o.id)}">${icon('chevron', 'i-sm')}</button></td>
        </tr>
        ${open ? `<tr class="detail-row"><td colspan="7">${orderDetail(o)}</td></tr>` : ''}`;
    })
    .join('');

  const ask = contactUrl();
  return `
    <div class="page-head">
      <div><h1 tabindex="-1"><span class="h-emoji" aria-hidden="true">📦</span>Orders</h1><p>Check payment, packing and delivery for each order. Tap an order to see its details.</p></div>
      <div class="actions">
        ${ask ? `<a class="btn btn-secondary" href="${esc(ask)}" target="_blank" rel="noopener">${icon('chat', 'i-sm')}Message Us On Telegram</a>` : ''}
        <a class="btn btn-secondary" href="/">${icon('bag', 'i-sm')}Shop The Store</a>
      </div>
    </div>
    <section class="panel">
      ${
        state.orders.length
          ? `<table class="table">
              <thead><tr>
                <th>Order</th><th class="hide-xs">Placed</th><th class="hide-sm">Items</th><th class="hide-sm">Delivery</th>
                <th>Status</th><th class="r">Total</th><th><span class="sr-only">Details</span></th>
              </tr></thead>
              <tbody>${rows}</tbody>
            </table>`
          : emptyState('receipt', 'No orders yet', 'When you claim or buy cards, your orders and their progress will show up here.')
      }
    </section>`;
}

function viewProfile() {
  const c = state.customer;
  const s = stats();
  const ask = contactUrl();
  return `
    <div class="page-head">
      <div><h1 tabindex="-1"><span class="h-emoji" aria-hidden="true">🪪</span>Profile</h1><p>Your account details and how claims work.</p></div>
    </div>
    <div class="cols">
      <div class="stack">
        <section class="panel">
          <div class="profile-card">
            <span class="avatar avatar-lg">${esc(initials(c))}</span>
            <div>
              <h2>${esc(displayName(c))}</h2>
              <p>${esc(handle(c))}</p>
              <span class="connected">${icon('send', 'i-sm')}Connected with Telegram</span>
            </div>
          </div>
          <dl class="dl">
            <div><dt>Orders</dt><dd class="num">${state.orders.length}</dd></div>
            <div><dt>Cards claimed</dt><dd class="num">${s.cards}</dd></div>
            <div><dt>Total spent</dt><dd class="num">${money(s.spent)}</dd></div>
          </dl>
        </section>
        <section class="panel">
          <div class="panel-head"><div><h3>How Claims Work</h3></div></div>
          <ol class="steps">
            <li><div><b>Claim A Card</b><span>Reply "claim" on any card during a Telegram claim sale.</span></div></li>
            <li><div><b>Get Your Invoice</b><span>We send your total on Telegram, and the card appears under My Claims.</span></div></li>
            <li><div><b>Pay By PayNow</b><span>Send the payment screenshot to ${contactLink()} on Telegram. Once we've confirmed your payment, we mark the order paid.</span></div></li>
            <li><div><b>Packed And Mailed</b><span>We mail your cards by SingPost tracked mail within ${MAIL_DAYS} and send the tracking number on Telegram. Follow each step on the Orders page.</span></div></li>
          </ol>
          ${c.username ? '' : '<div class="tip">Tip: Set a Telegram username so we can link claims under your handle to this account.</div>'}
        </section>
      </div>
      <div class="stack">
        ${
          ask
            ? `<section class="panel">
                <div class="panel-head"><div><h3>Need Help?</h3><p>Questions about a claim, payment or delivery? Ask us on Telegram.</p></div></div>
                <div class="panel-body"><a class="btn btn-secondary btn-block" href="${esc(ask)}" target="_blank" rel="noopener">${icon('chat', 'i-sm')}Message Us On Telegram</a></div>
              </section>`
            : ''
        }
        <section class="panel">
          <div class="panel-head"><div><h3>Logged In</h3><p>You're logged in with Telegram on this device.</p></div></div>
          <div class="panel-body"><button class="btn btn-secondary btn-block" id="logoutBtn">${icon('logout', 'i-sm')}Log Out</button></div>
        </section>
      </div>
    </div>`;
}

const VIEWS = {
  overview: { title: 'Overview', render: viewOverview },
  claims: { title: 'My Claims', render: viewClaims },
  orders: { title: 'Orders', render: viewOrders },
  profile: { title: 'Profile', render: viewProfile },
};

/* ---------------------------------------------------------------- shell --- */

function shellHtml() {
  const c = state.customer;
  const tg = telegramUrl();
  const ask = contactUrl();
  const nav = (key, ico, label, extra = '') =>
    `<a href="#${key}" data-view="${key}">${icon(ico)}${label}${extra}</a>`;
  return `
    <div class="shell">
      <aside class="side" id="side">
        <a class="side-head" href="/">
          <img src="${esc(window.CTCG_LOGO)}" alt="">
          <span><b>Crazed TCG</b><small>Store &amp; claims</small></span>
        </a>
        <nav class="nav" aria-label="Account">
          <div class="nav-group">
            <div class="nav-label">Account</div>
            ${nav('overview', 'dashboard', 'Overview')}
            ${nav('claims', 'layers', 'My Claims', `<span class="count" id="claimCount">${claimedItems().length}</span>`)}
            ${nav('orders', 'receipt', 'Orders', `<span class="count">${state.orders.length}</span>`)}
            ${nav('profile', 'user', 'Profile')}
          </div>
          <div class="nav-group">
            <div class="nav-label">Shop</div>
            <a href="/">${icon('bag')}Online Store<span class="live-dot">Open</span></a>
            ${tg ? `<a href="${esc(tg)}" target="_blank" rel="noopener">${icon('send')}Claim Sale Channel<span class="ext">${icon('external', 'i-sm')}</span></a>` : ''}
          </div>
          <div class="nav-group">
            <div class="nav-label">Help</div>
            ${ask ? `<a href="${esc(ask)}" target="_blank" rel="noopener">${icon('chat')}Message Us<span class="ext">${icon('external', 'i-sm')}</span></a>` : ''}
            <a href="/#faq" title="Answers about payment, shipping, returns and card condition">${icon('help')}Shipping, Returns &amp; FAQ</a>
          </div>
        </nav>
        <div class="side-foot">
          <a class="user" href="#profile">
            <span class="avatar">${esc(initials(c))}</span>
            <span class="user-meta"><b>${esc(displayName(c))}</b><span>${esc(handle(c))}</span></span>
          </a>
        </div>
      </aside>
      <div class="scrim" id="scrim"></div>
      <div class="main">
        <header class="topbar">
          <button class="menu-btn" id="menuBtn" aria-label="Open menu" aria-controls="side" aria-expanded="false">${icon('menu')}</button>
          <div class="crumbs"><span>My Account</span><span>/</span><b id="crumb">Overview</b></div>
          <a class="btn btn-ghost hide-xs" href="/">${icon('bag', 'i-sm')}Store</a>
        </header>
        <main class="content" id="content"></main>
      </div>
    </div>`;
}

function gateHtml(botId) {
  const ticks = [
    'Shop vintage singles from $1, any day of the week',
    "See every card you've called dibs on in our Telegram sales",
    'Check what you owe and follow your parcel',
  ];
  return `
    <div class="gate">
      <section class="gate-brand">
        <a class="logo-row" href="/"><img src="${esc(window.CTCG_LOGO)}" alt="">Crazed TCG</a>
        <div class="gate-hero">
          <div class="stock" id="stock" hidden></div>
          <h2>Your claims, <br><em>all in one spot.</em></h2>
          <p class="lede">Shop online any day, claim live on Telegram, and keep track of it all right here.</p>
          <ul class="ticks">${ticks.map((t) => `<li>${icon('checkCircle')}${t}</li>`).join('')}</ul>
        </div>
        <div class="gate-foot">
          <span>${icon('layers')}Vintage Pokémon singles</span>
          <span>${icon('wallet')}PayNow</span>
          <span>${icon('truck')}Tracked Mailing</span>
        </div>
      </section>
      <section class="gate-form">
        <div class="gate-col">
          <div class="gate-card">
            <div class="eyebrow">${icon('user')}My Account</div>
            <h1>Hey, Collector! 👋</h1>
            <p class="sub">Log in with the Telegram account you claim with and we'll pull up all your cards and orders.</p>
            <a class="btn btn-lg btn-block btn-tg" id="gateLogin" href="${botId ? esc(loginUrl(botId)) : '#'}">${icon('send')}Log In With Telegram</a>
            <div class="divider">Or</div>
            <a class="btn btn-lg btn-block btn-secondary" href="/">${icon('bag', 'i-sm')}Just Browsing? Shop The Store</a>
            <p class="fine">${icon('lock')}We never share your Telegram details.</p>
          </div>
          <p class="gate-help" id="gateHelp" hidden></p>
        </div>
      </section>
    </div>`;
}

/** Adds the live stock count and help link to the sign-in page. Purely
    decorative, so any failure just leaves the page as it is. */
async function loadGateExtras() {
  const [products, settings] = await Promise.all([
    api('/api/products').catch(() => []),
    api('/api/settings').catch(() => ({})),
  ]);

  const count = products.reduce((n, p) => n + (Number(p.qty) || 0), 0);
  if (count) {
    const stock = $('#stock');
    stock.textContent = `${count.toLocaleString()} cards in stock now`;
    stock.hidden = false;
  }

  const contact = String(settings.contactTelegram || '').trim();
  if (contact) {
    const user = contact.replace(/^@/, '');
    const help = $('#gateHelp');
    help.innerHTML = `Need help? Message <a href="https://t.me/${esc(encodeURIComponent(user))}" target="_blank" rel="noopener">@${esc(user)}</a> on Telegram.`;
    help.hidden = false;
  }
}

function render() {
  const key = VIEWS[location.hash.slice(1)] ? location.hash.slice(1) : 'overview';
  const view = VIEWS[key];
  $('#crumb').textContent = view.title;
  $('#content').innerHTML = view.render();
  document.title = `${view.title} — Crazed TCG`;
  document.querySelectorAll('.nav a[data-view]').forEach((a) => {
    const on = a.dataset.view === key;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  setMenu(false);
}

/** Opens or closes the phone side menu. Focus moves into the menu when it opens
    and back to the menu button when it closes, so keyboard users don't get lost. */
function setMenu(open) {
  const side = $('#side');
  const menuBtn = $('#menuBtn');
  const wasOpen = side.classList.contains('open');
  side.classList.toggle('open', open);
  $('#scrim').classList.toggle('open', open);
  menuBtn.setAttribute('aria-expanded', String(open));
  if (open && !wasOpen) {
    const first = side.querySelector('a');
    if (first) first.focus();
  } else if (!open && wasOpen) {
    const active = document.activeElement;
    if (!active || active === document.body || side.contains(active)) menuBtn.focus();
  }
}

function bindShell() {
  const app = $('#app');
  window.addEventListener('hashchange', () => {
    render();
    window.scrollTo(0, 0);
    // render() replaces the whole view, so move focus to its heading; screen readers
    // then announce the new page instead of losing focus to the document.
    const h1 = $('#content h1');
    if (h1) h1.focus({ preventScroll: true });
  });
  $('#menuBtn').onclick = () => setMenu(true);
  $('#scrim').onclick = () => setMenu(false);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('#side').classList.contains('open')) setMenu(false);
  });

  app.addEventListener('click', async (e) => {
    // Close the phone menu on any menu link, including the view already showing
    // (that one fires no hashchange, so render() wouldn't close it).
    if (e.target.closest('#side a')) setMenu(false);
    const copy = e.target.closest('[data-copy]');
    if (copy) {
      try {
        await navigator.clipboard.writeText(copy.dataset.copy);
        toast('Tracking number copied.');
      } catch {
        toast(`Tracking number: ${copy.dataset.copy}`);
      }
      return;
    }
    const f = e.target.closest('[data-filter]');
    if (f) {
      state.claimFilter = f.dataset.filter;
      render();
      // render() replaced the filter buttons; keep focus on the one just chosen.
      const chosen = [...document.querySelectorAll('#content [data-filter]')].find((b) => b.dataset.filter === state.claimFilter);
      if (chosen) chosen.focus();
      return;
    }
    const row = e.target.closest('[data-toggle-order]');
    if (row) {
      const id = row.dataset.toggleOrder;
      state.openOrders.has(id) ? state.openOrders.delete(id) : state.openOrders.add(id);
      render();
      // render() replaced the table; when the chevron button was used (keyboard or
      // mouse), put focus back on the same order's button.
      if (row.tagName === 'BUTTON') {
        const again = [...document.querySelectorAll('#content button[data-toggle-order]')].find((b) => b.dataset.toggleOrder === id);
        if (again) again.focus();
      }
      return;
    }
    if (e.target.closest('#dlvSave')) {
      saveClaimDelivery(e.target.closest('#dlvSave'));
      return;
    }
    const jump = e.target.closest('[data-open-order]');
    if (jump) state.openOrders.add(jump.dataset.openOrder);
    if (e.target.closest('#logoutBtn')) {
      await api('/api/customer/logout', { method: 'POST', body: '{}' }).catch(() => {});
      location.href = '/account';
    }
  });

  app.addEventListener('change', (e) => {
    if (e.target.name !== 'claimDelivery') return;
    const pickup = e.target.value === 'pickup';
    $('#dlvEventWrap').classList.toggle('hidden', !pickup);
    document.querySelectorAll('.dlv-opt').forEach((l) => l.classList.toggle('on', l.querySelector('input').checked));
  });

  // Search re-renders only the grid so the input keeps focus while typing.
  app.addEventListener('input', (e) => {
    if (e.target.id !== 'claimSearch') return;
    state.claimQuery = e.target.value;
    const list = filteredClaims();
    $('#claimGrid').innerHTML = claimsGridHtml(list);
    // Announce only the result count, not the whole grid.
    $('#claimStatus').textContent = `${plural(list.length, 'card')} shown`;
  });
}

async function saveClaimDelivery(button) {
  const choice = (document.querySelector('input[name="claimDelivery"]:checked') || {}).value;
  const eventId = choice === 'pickup' ? $('#dlvEvent').value : '';
  if (choice === 'pickup' && !eventId) {
    toast('Choose the event you\'ll collect at.');
    $('#dlvEvent').focus();
    return;
  }
  button.disabled = true;
  try {
    const res = await api('/api/customer/claim-delivery', { method: 'POST', body: JSON.stringify({ choice, eventId }) });
    state.claimDelivery = res;
    state.orders = await api('/api/customer/orders').catch(() => state.orders);
    render();
    toast(res.changed ? (choice === 'pickup' ? 'Saved. See you at the event!' : 'Saved. Your claims will be mailed.') : 'No change. That was already your choice.');
  } catch (err) {
    toast(err.message);
    button.disabled = false;
  }
}

/* ---------------------------------------------------------------- login --- */

function loginUrl(botId) {
  return (
    'https://oauth.telegram.org/auth' +
    `?bot_id=${encodeURIComponent(botId)}` +
    `&origin=${encodeURIComponent(location.origin)}` +
    '&request_access=write' +
    `&return_to=${encodeURIComponent(location.origin + '/account')}`
  );
}

/** Telegram sends the buyer back with the signed login data in the URL fragment. */
async function completeTelegramRedirect() {
  const match = /tgAuthResult=([A-Za-z0-9+/=_-]+)/.exec(location.hash);
  if (!match) return null;
  history.replaceState(null, '', location.pathname + location.search);
  try {
    const b64 = match[1].replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = JSON.parse(new TextDecoder().decode(bytes));
    const res = await api('/api/customer/login', { method: 'POST', body: JSON.stringify(data) });
    return res.customer;
  } catch {
    toast("Telegram login couldn't be completed. Please try again.");
    return null;
  }
}

/* ----------------------------------------------------------------- boot --- */

/** Counts a visit from a Telegram link (?src=tg) and takes the tag out of the address. */
function noteTelegramArrival() {
  const params = new URLSearchParams(location.search);
  if (params.get('src') !== 'tg') return;
  params.delete('src');
  const rest = params.toString();
  history.replaceState(history.state, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
  try {
    localStorage.setItem('ctcg_source', JSON.stringify({ source: 'telegram', at: Date.now() }));
  } catch {
    // Storage blocked: the visit still counts, a later order just won't.
  }
  fetch('/api/arrival', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"src":"tg"}', keepalive: true }).catch(() => {});
}

async function boot() {
  noteTelegramArrival();
  const fromRedirect = await completeTelegramRedirect();
  // Opened inside Telegram: its login (public/js/tgapp.js) goes first.
  await (window.CTCG_TG_READY || Promise.resolve());
  // Asked after a redirect login, so the session it just made is the one answering.
  const me = await api('/api/customer/me').catch(() => ({}));
  state.customer = fromRedirect || me.customer || null;
  state.credit = me.credit || null;

  if (!state.customer) {
    $('#app').innerHTML = gateHtml(me.botId);
    loadGateExtras();
    if (!me.botId) {
      $('#gateLogin').addEventListener('click', (e) => {
        e.preventDefault();
        toast("Telegram login isn't set up yet.");
      });
    }
    return;
  }

  const [settings, orders, claimDelivery] = await Promise.all([
    api('/api/settings').catch(() => ({})),
    api('/api/customer/orders').catch((err) => {
      toast(err.message);
      return [];
    }),
    api('/api/customer/claim-delivery').catch(() => null),
  ]);
  state.settings = settings;
  state.orders = orders;
  state.claimDelivery = claimDelivery;

  $('#app').innerHTML = shellHtml();
  bindShell();
  render();
}

// The tab bar marks this page; the cart count comes from the shop's saved cart.
document.querySelectorAll('.tabbar [data-tab="claims"]').forEach((t) => t.classList.add('current'));
try {
  const saved = JSON.parse(localStorage.getItem('ctcg_cart_v3') || '[]');
  const n = Array.isArray(saved) ? saved.reduce((sum, i) => sum + (Number(i && i.qty) || 1), 0) : 0;
  const badge = document.getElementById('tabCartCount');
  badge.textContent = n;
  badge.hidden = !n;
} catch {
  // No saved cart (or storage blocked): the badge just stays hidden.
}

boot();
