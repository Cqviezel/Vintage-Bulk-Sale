'use strict';

/* Crazed TCG seller admin. Every action is a call to /api/admin/*, which is
   session-guarded on the server — nothing here is trusted. */

const LOGO = '/img/logo-460.jpg';

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

let productCache = [];
let orderCache = [];
let apiResultCache = [];

const INVENTORY_PAGE_SIZE = 30;
let inventoryPage = 1;
const ORDERS_PAGE_SIZE = 30;
let ordersPage = 1;

/** Renders a shared Prev/Next pager into `el`, calling `onPage(n)` when a page is picked. */
function renderPager(el, page, totalPages, onPage) {
  if (totalPages <= 1) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = `
    <button data-pager-prev ${page === 1 ? 'disabled' : ''}>&larr; Prev</button>
    <span class="small muted">Page ${page} of ${totalPages}</span>
    <button data-pager-next ${page === totalPages ? 'disabled' : ''}>Next &rarr;</button>`;
  if (page > 1) el.querySelector('[data-pager-prev]').onclick = () => onPage(page - 1);
  if (page < totalPages) el.querySelector('[data-pager-next]').onclick = () => onPage(page + 1);
}

/* ------------------------------------------------------------- helpers --- */

function money(n) {
  return '$' + Number(n || 0).toFixed(2);
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Every date the admin shows reads the same way: "6 Jan 2027". A bare "2027-01-06" is
    taken as that day here, not as midnight UTC. */
function fmtDay(iso) {
  if (!iso) return '';
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso + 'T00:00:00' : iso);
  return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
/** "21 – 27 Dec 2026", "28 Nov – 4 Dec 2026", "28 Dec 2026 – 3 Jan 2027". */
function fmtDayRange(from, to) {
  const a = fmtDay(from).split(' ');
  const b = fmtDay(to).split(' ');
  if (a.length < 3 || b.length < 3) return [fmtDay(from), fmtDay(to)].filter(Boolean).join(' – ');
  if (a[2] !== b[2]) return `${a.join(' ')} – ${b.join(' ')}`;
  if (a[1] !== b[1]) return `${a[0]} ${a[1]} – ${b.join(' ')}`;
  return a[0] === b[0] ? b.join(' ') : `${a[0]} – ${b.join(' ')}`;
}

function slug(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

function toast(msg, isError, ms) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('error', Boolean(isError));
  t.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => t.classList.remove('show'), ms || (isError ? 4500 : 2000));
}

/**
 * The admin's own "are you sure?" box, in place of the browser's grey confirm()/prompt().
 * It sits above any open modal and closes only itself, so asking from inside the order
 * or product window leaves that window open. Resolves to true (OK) or false (Cancel,
 * Escape, a click outside). With typed: 'WORD', OK only unlocks once WORD is typed.
 *   await ask({ title, body, ok: 'Delete', danger: true })
 */
let askDone = null;
function ask(opts) {
  const o = typeof opts === 'string' ? { title: opts } : opts;
  if (askDone) askDone(false);
  const bg = $('#askModal');
  const okBtn = $('#askOk');
  const input = $('#askInput');
  $('#askTitle').textContent = o.title || 'Are you sure?';
  $('#askBody').textContent = o.body || '';
  $('#askBody').classList.toggle('hidden', !o.body);
  okBtn.textContent = o.ok || 'OK';
  okBtn.className = `btn ${o.danger ? 'danger-solid' : 'primary'}`;
  $('#askCancel').textContent = o.cancel || 'Cancel';
  input.classList.toggle('hidden', !o.typed);
  input.value = '';
  input.placeholder = o.typed ? `Type ${o.typed}` : '';
  const unlocked = () => !o.typed || input.value.trim().toUpperCase() === o.typed;
  okBtn.disabled = !unlocked();
  input.oninput = () => (okBtn.disabled = !unlocked());
  const returnFocus = document.activeElement;
  bg.classList.add('show');
  trapFocus(bg);
  (o.typed ? input : o.danger ? $('#askCancel') : okBtn).focus();
  return new Promise((resolve) => {
    askDone = (answer) => {
      askDone = null;
      bg.classList.remove('show');
      bg.onkeydown = null;
      if (returnFocus && typeof returnFocus.focus === 'function') returnFocus.focus();
      resolve(Boolean(answer));
    };
  });
}
$('#askOk').onclick = () => askDone && askDone(true);
$('#askCancel').onclick = () => askDone && askDone(false);
$('#askModal').onclick = (e) => {
  if (e.target === e.currentTarget && askDone) askDone(false);
};
$('#askInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !$('#askOk').disabled) {
    e.preventDefault();
    askDone(true);
  }
});

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' },
    ...options,
  });

  if (res.status === 401) {
    window.location.href = '/admin/login';
    throw new Error('Session expired');
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // status lets callers tell a deliberate refusal (409) from a real failure.
    throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, data });
  }
  return data;
}

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
let modalReturnFocus = null;
// The open Mark as Mailed prompt's resolver (askMailed), so closing it any way answers it.
let mailPrompt = null;
// Settings: whether the bot messages buyers about their orders (shown in the order hints).
let buyerUpdatesOn = true;

/** Keeps Tab from leaving the open modal, so keyboard users can't land on the page behind it. */
function trapFocus(modal) {
  modal.onkeydown = (e) => {
    if (e.key !== 'Tab') return;
    // Looked up on every Tab, not once at open: buttons rendered later (Import N Cards,
    // Add Cards once enabled) must be reachable too. Hidden elements are skipped.
    const focusable = Array.from(modal.querySelectorAll(FOCUSABLE)).filter((el) => el.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !modal.contains(document.activeElement))) {
      e.preventDefault();
      first.focus();
    }
  };
}

function openModal(sel) {
  const modal = $(sel);
  modalReturnFocus = document.activeElement;
  modal.classList.add('show');
  trapFocus(modal);
  const target = modal.querySelector(FOCUSABLE);
  if (target) target.focus();
}
function closeModals() {
  if (mailPrompt) {
    const answer = mailPrompt;
    mailPrompt = null;
    answer(null);
  }
  $$('.modal-bg').forEach((m) => {
    m.classList.remove('show');
    m.onkeydown = null;
  });
  if (modalReturnFocus && typeof modalReturnFocus.focus === 'function') modalReturnFocus.focus();
  modalReturnFocus = null;
}

/* ------------------------------------------------------------ packing --- */

// Packing day: every paid order that isn't packed yet, shop and claim together, one card
// per buyer and way of sending. Ticks on the cards are only a checklist for the person
// packing (kept in this browser); "Mark Packed" is what moves the orders on.
let packGroups = [];
const PACK_TICKS_KEY = 'ctcg_pack_ticks';
let packTicks = new Set();
try {
  packTicks = new Set(JSON.parse(localStorage.getItem(PACK_TICKS_KEY) || '[]'));
} catch {
  /* a checklist only */
}
function savePackTicks() {
  try {
    localStorage.setItem(PACK_TICKS_KEY, JSON.stringify([...packTicks]));
  } catch {
    /* a checklist only */
  }
}

const PACK_SECTIONS = [
  ['mail', 'To mail', 'Pack these and mail them.'],
  ['hold', 'Holding', 'Pack these and keep them aside for a combined parcel.'],
  ['pickup', 'Pickups', 'Pack these and bring them to the show.'],
];

function packHow(o) {
  if (o.delivery === 'Self-Pickup') return 'pickup';
  if (o.kind === 'claim' && isHeld(o)) return 'hold';
  return 'mail';
}

function packItemLabel(o, i) {
  if (o.kind === 'claim') return i.label;
  const extra = [i.condition, i.variant && i.variant !== 'Normal' ? i.variant : ''].filter(Boolean).join(', ');
  return [i.name, i.number, i.set].filter(Boolean).join(' ') + (extra ? ` (${extra})` : '');
}

function buildPackGroups(shop, claim) {
  const map = new Map();
  const add = (o) => {
    const how = packHow(o);
    const key = `${how}|${String(o.telegram || o.buyer || o.id).toLowerCase()}`;
    if (!map.has(key)) map.set(key, { key, how, buyer: o.buyer, telegram: o.telegram, orders: [], items: [], where: '', done: false });
    const g = map.get(key);
    g.orders.push(o);
    o.items.forEach((i, n) => g.items.push({ key: `${o.id}:${i.id}:${n}`, label: packItemLabel(o, i), image: i.image || '' }));
    if (how === 'mail' && o.address && !g.where) g.where = o.address;
    if (how === 'pickup' && o.pickupLabel && !g.where) g.where = shortShowLabel(o.pickupLabel);
  };
  shop.filter((o) => o.status === 'paid').forEach((o) => add({ ...o, kind: 'shop' }));
  claim.filter((o) => o.status === 'paid').forEach((o) => add({ ...o, kind: 'claim' }));
  return [...map.values()].sort((a, b) => String(a.buyer).localeCompare(String(b.buyer)));
}

function packCardHtml(g) {
  const ticked = g.items.filter((i) => packTicks.has(i.key)).length;
  const all = ticked === g.items.length;
  const user = String(g.telegram || '').replace(/^@/, '');
  return `<article class="pack-card${g.done ? ' done' : ''}${all && !g.done ? ' ready' : ''}" data-pack="${esc(g.key)}">
    <header>
      <div><b>${esc(g.buyer)}</b><span class="small muted">${user ? '@' + esc(user) + ' · ' : ''}${g.orders.map((o) => esc(o.id)).join(', ')}</span></div>
      <span class="pack-count" aria-label="${ticked} of ${g.items.length} cards ticked">${g.done ? '✓' : `${ticked}/${g.items.length}`}</span>
    </header>
    ${g.where ? `<div class="pack-where">${g.how === 'pickup' ? '📍 ' : ''}${esc(g.where)}</div>` : ''}
    <ul class="pack-items">${g.items
      .map(
        (i) => `<li><label><input type="checkbox" data-pack-tick="${esc(i.key)}"${packTicks.has(i.key) || g.done ? ' checked' : ''}${g.done ? ' disabled' : ''}>${
          i.image ? `<img src="${esc(i.image)}" alt="" loading="lazy">` : '<i class="trk-noimg"></i>'
        }<span>${esc(i.label)}</span></label></li>`
      )
      .join('')}</ul>
    <footer>${
      g.done
        ? '<span class="pack-done">Packed</span>'
        : `<button class="btn${all ? ' primary' : ''}" type="button" data-pack-done>Mark Packed</button>`
    }</footer>
  </article>`;
}

function renderPack() {
  const left = packGroups.filter((g) => !g.done);
  const cards = left.reduce((n, g) => n + g.items.length, 0);
  $('#packSummary').textContent = !packGroups.length
    ? 'Nothing to pack'
    : left.length
      ? `${left.length} parcel${left.length === 1 ? '' : 's'} · ${cards} card${cards === 1 ? '' : 's'} to pack`
      : 'All packed. Nice one!';
  if (!packGroups.length) {
    $('#packBody').innerHTML = '<div class="empty">Nothing to pack right now. Paid orders show up here.</div>';
    return;
  }
  $('#packBody').innerHTML = PACK_SECTIONS.map(([how, title, hint]) => {
    const groups = packGroups.filter((g) => g.how === how);
    if (!groups.length) return '';
    return `<section class="pack-section">
      <h3>${title} <span>${groups.length}</span></h3>
      <p class="small muted">${hint}</p>
      <div class="pack-grid">${groups.map(packCardHtml).join('')}</div>
    </section>`;
  }).join('');
}

async function openPacking() {
  openModal('#packModal');
  $('#packSummary').textContent = '';
  $('#packBody').innerHTML = '<div class="small muted">Loading…</div>';
  try {
    const [shop, claim] = await Promise.all([api('/api/admin/orders'), api('/api/admin/claim-orders')]);
    packGroups = buildPackGroups(shop, claim);
    // Forget ticks for cards that are no longer waiting to be packed.
    const live = new Set(packGroups.flatMap((g) => g.items.map((i) => i.key)));
    for (const k of [...packTicks]) if (!live.has(k)) packTicks.delete(k);
    savePackTicks();
    renderPack();
  } catch (err) {
    $('#packBody').innerHTML = `<div class="notice error">${esc(err.message)}</div>`;
  }
}

function redrawPackCard(g) {
  const el = $(`#packBody [data-pack="${CSS.escape(g.key)}"]`);
  if (el) el.outerHTML = packCardHtml(g);
  renderPackSummaryOnly();
}
function renderPackSummaryOnly() {
  const left = packGroups.filter((g) => !g.done);
  const cards = left.reduce((n, g) => n + g.items.length, 0);
  $('#packSummary').textContent = left.length
    ? `${left.length} parcel${left.length === 1 ? '' : 's'} · ${cards} card${cards === 1 ? '' : 's'} to pack`
    : 'All packed. Nice one!';
}

$('#packBody').addEventListener('change', (e) => {
  const key = e.target.dataset.packTick;
  if (!key) return;
  e.target.checked ? packTicks.add(key) : packTicks.delete(key);
  savePackTicks();
  const g = packGroups.find((x) => x.key === e.target.closest('[data-pack]').dataset.pack);
  if (g) redrawPackCard(g);
});

$('#packBody').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-pack-done]');
  if (!btn) return;
  const g = packGroups.find((x) => x.key === btn.closest('[data-pack]').dataset.pack);
  if (!g || g.done) return;
  btn.disabled = true;
  btn.textContent = 'Saving…';
  try {
    for (const o of g.orders) {
      if (o.kind === 'shop') {
        await api(`/api/admin/orders/${encodeURIComponent(o.id)}/status`, { method: 'POST', body: JSON.stringify({ status: 'packed' }) });
      } else {
        await api(`/api/admin/claim-orders/${encodeURIComponent(o.id)}`, { method: 'PATCH', body: JSON.stringify({ status: 'packed' }) });
      }
    }
    g.done = true;
    g.items.forEach((i) => packTicks.delete(i.key));
    savePackTicks();
    redrawPackCard(g);
    toast(`${g.buyer}'s parcel marked packed`);
    // Keep the order pages and Today's counts in step.
    loadOrders();
    loadClaimTracker();
    loadToday();
  } catch (err) {
    toast(err.message, true);
    btn.disabled = false;
    btn.textContent = 'Mark Packed';
  }
});

$('#packPrint').onclick = () => window.print();
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-open-packing]')) openPacking();
});

/* ---------------------------------------------------------------- today --- */

// Everything waiting on the seller, from the same lists the Orders and Claim Sales pages
// use, so a count here always matches what the filter it links to shows.
async function fetchWork() {
  const results = await Promise.allSettled([
    api('/api/admin/orders'),
    api('/api/admin/claim-orders'),
    api('/api/admin/stats'),
    api('/api/admin/claim-sales/status'),
  ]);
  const [shop, claim, stats, scan] = results.map((r) => (r.status === 'fulfilled' ? r.value : null));
  const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason && r.reason.message);
  return { shop, claim, stats, scan, errors };
}

function workCounts({ shop, claim }) {
  const s = (shop || []).filter((o) => o.source !== 'claim');
  const c = claim || [];
  return {
    shopPay: s.filter(orderTest('pay')).length,
    shopPack: s.filter(orderTest('pack')).length,
    shopShip: s.filter(orderTest('ship')).length,
    shopPickup: s.filter(orderTest('pickup')).length,
    claimBill: c.filter(trackerTest('bill')).length,
    claimOverdue: c.filter(isOverdue).length,
    claimPay: c.filter((o) => trackerTest('pay')(o) && !isOverdue(o)).length,
    claimPack: c.filter(trackerTest('pack')).length,
    claimShip: c.filter(trackerTest('ship')).length,
    claimHold: new Set(c.filter(trackerTest('hold')).map(holdKey)).size,
  };
}

function goOrders(filter) {
  orderFilter = filter;
  ordersPage = 1;
  showTab('orders');
}
function goTracker(filter) {
  trackerFilter = filter;
  saveTrackerView();
  showTab('claimLeftovers');
}

// Each job, in the order the work happens. "only" rows (overdue) hide when there are none;
// the rest stay and show a tick, so the page reads as the whole bill → pay → pack → mail flow.
const TODOS = [
  { key: 'shopPay', title: 'Payments to check', sub: 'Check PayNow, then mark each one paid.', go: () => goOrders('pay') },
  { key: 'shopPack', title: 'To pack', sub: 'Paid and ready to pack. Opens the packing list.', go: () => openPacking() },
  { key: 'shopShip', title: 'To mail', sub: 'Packed. Add the tracking number when you mail them.', go: () => goOrders('ship') },
  { key: 'claimBill', title: 'Bills to send', sub: 'Copy each bill and send it to the buyer on Telegram.', go: () => goTracker('bill') },
  { key: 'claimOverdue', tone: 'warn', only: true, title: 'Overdue payments', sub: 'Billed over 24 hours ago. Open one and Copy Reminder.', go: () => goTracker('overdue') },
  { key: 'claimPay', title: 'Payments to check', sub: 'Billed and waiting. Mark paid when the money is in.', go: () => goTracker('pay') },
  { key: 'claimPack', title: 'To pack', sub: 'Paid and ready to pack. Opens the packing list.', go: () => openPacking() },
  { key: 'claimShip', title: 'To mail', sub: 'Packed and ready to go out.', go: () => goTracker('ship') },
];
const TODO_GROUPS = [
  { name: 'Shop Orders', tab: 'orders', keys: ['shopPay', 'shopPack', 'shopShip'], notes: ['shopPickup'], go: () => goOrders('open') },
  { name: 'Claim Sales', tab: 'claimLeftovers', keys: ['claimBill', 'claimOverdue', 'claimPay', 'claimPack', 'claimShip'], notes: ['claimHold'], go: () => goTracker('open') },
];
// Worth knowing, not urgent.
const TODO_NOTES = [
  { key: 'shopPickup', label: (n) => `${n} pickup${n === 1 ? '' : 's'} to hand over`, go: () => goOrders('pickup') },
  { key: 'claimHold', label: (n) => `${n} buyer${n === 1 ? '' : 's'} holding cards for a combined parcel`, go: () => goTracker('hold') },
];

function scanAlerts(scan) {
  if (!scan) return [];
  const out = [];
  const r = scan.lastRun;
  if (!scan.userbotConfigured) {
    out.push({ tone: 'warn', text: 'The Telegram scan isn\'t set up on the server, so claims aren\'t picked up automatically.', go: 'scan' });
  } else if (r && !r.ok && !r.skipped) {
    out.push({ tone: 'error', text: `The last Telegram check failed: ${r.error || 'unknown error'}`, go: 'scan' });
  }
  if (r && r.conflicts) {
    out.push({
      tone: 'error',
      text: `${r.conflicts} card${r.conflicts === 1 ? ' was' : 's were'} claimed on Telegram after selling on the site. Sort ${r.conflicts === 1 ? 'it' : 'them'} out with the buyer.`,
      go: 'scan',
    });
  }
  return out;
}

function updateBadges(counts, alerts) {
  const shop = counts.shopPay + counts.shopPack + counts.shopShip;
  const claim = counts.claimBill + counts.claimOverdue + counts.claimPay + counts.claimPack + counts.claimShip;
  const setBadge = (el, n) => {
    if (!el) return;
    el.hidden = !n;
    el.textContent = n > 99 ? '99+' : String(n);
  };
  setBadge($('#navBadgeOrders'), shop + claim);
  setBadge($('#navBadgeToday'), alerts.length);
  $$('[data-badge="shop"]').forEach((el) => setBadge(el, shop));
  $$('[data-badge="claim"]').forEach((el) => setBadge(el, claim));
  $$('[data-badge="scan"]').forEach((el) => setBadge(el, alerts.filter((a) => a.go === 'scan').length));
}

function renderToday(work) {
  const counts = workCounts(work);
  const alerts = scanAlerts(work.scan);
  for (const msg of work.errors) if (msg) alerts.push({ tone: 'error', text: `Couldn't load everything: ${msg}` });
  updateBadges(counts, alerts);

  const total = TODOS.reduce((n, t) => n + (counts[t.key] || 0), 0);
  const when = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
  $('#todayDate').textContent = `${when} · ${total ? `${total} thing${total === 1 ? '' : 's'} to do` : 'nothing waiting'}`;

  const row = (t) => {
    const n = counts[t.key] || 0;
    if (!n) {
      return `<div class="todo-row done">
        <strong aria-hidden="true">✓</strong>
        <span><b>${esc(t.title)}</b><span class="small muted">Nothing waiting</span></span>
      </div>`;
    }
    return `<button class="todo-row${t.tone ? ' ' + t.tone : ''}" type="button" data-todo="${t.key}">
      <strong>${n}</strong>
      <span><b>${esc(t.title)}</b><span class="small muted">${esc(t.sub)}</span></span>
      <svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
    </button>`;
  };
  $('#todoList').innerHTML = TODO_GROUPS.map((g) => {
    const steps = g.keys.map((k) => TODOS.find((t) => t.key === k)).filter((t) => !t.only || counts[t.key] > 0);
    const left = steps.reduce((n, t) => n + (counts[t.key] || 0), 0);
    const notes = TODO_NOTES.filter((n) => g.notes.includes(n.key) && counts[n.key] > 0);
    return `<section class="todo-group" aria-label="${esc(g.name)}">
      <div class="todo-group-head">
        <h3>${esc(g.name)}</h3>
        <span class="small muted">${left ? `${left} to do` : 'All caught up'}</span>
        <a href="#" data-todo-group="${g.tab}">Open →</a>
      </div>
      ${steps.map(row).join('')}
      ${notes.length ? `<div class="todo-notes">${notes.map((n) => `<button type="button" class="todo-note" data-todo-note="${n.key}">${esc(n.label(counts[n.key]))} →</button>`).join('')}</div>` : ''}
    </section>`;
  }).join('');

  $('#todayAlerts').innerHTML = alerts
    .map(
      (a) => `<div class="notice ${a.tone === 'warn' ? 'warn' : 'error'} today-alert">${esc(a.text)}${
        a.go ? ` <a href="#" data-goto="${a.go}">Open →</a>` : ''
      }</div>`
    )
    .join('');

  if (work.stats) {
    $('#statLive').textContent = work.stats.live;
    $('#statReserved').textContent = work.stats.reserved;
    $('#statOrders').textContent = work.stats.pending;
    $('#statSales').textContent = money(work.stats.sales);
  }
}

$('#todoList').addEventListener('click', (e) => {
  const card = e.target.closest('[data-todo]');
  if (card) return (TODOS.find((t) => t.key === card.dataset.todo) || {}).go?.();
  const note = e.target.closest('[data-todo-note]');
  if (note) return (TODO_NOTES.find((n) => n.key === note.dataset.todoNote) || {}).go?.();
  const group = e.target.closest('[data-todo-group]');
  if (group) {
    e.preventDefault();
    (TODO_GROUPS.find((g) => g.tab === group.dataset.todoGroup) || {}).go?.();
  }
});

let workInFlight = null;
/** Refreshes the Today page (when showing) and the menu badges. */
function loadToday() {
  if (workInFlight) return workInFlight;
  workInFlight = (async () => {
    try {
      const work = await fetchWork();
      // The same lists the Orders and Claim Sales pages show; keep them for quick search.
      if (work.shop) orderCache = work.shop;
      if (currentTab === 'today') renderToday(work);
      else updateBadges(workCounts(work), scanAlerts(work.scan));
      if (currentTab === 'today') {
        recentOrderCache = await api('/api/admin/orders/recent').catch(() => recentOrderCache);
        renderRecentOrders();
      }
    } finally {
      workInFlight = null;
    }
  })();
  return workInFlight;
}

$('#todayRefresh').onclick = () => loadToday();
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-today-action="addCards"]')) openAddCards();
});
// Badges stay current while the admin is open; nothing runs while the tab is hidden.
setInterval(() => {
  if (document.visibilityState === 'visible') loadToday();
}, 2 * 60 * 1000);

/* --------------------------------------------------------- quick search --- */

let qsData = { shop: [], claim: [], products: [] };
let qsResults = [];
let qsIndex = 0;

async function openQuickSearch() {
  closeModals();
  openModal('#quickSearch');
  const input = $('#quickSearchInput');
  input.value = '';
  qsIndex = 0;
  renderQuickSearch('Loading…');
  input.focus();
  try {
    const [shop, claim, products] = await Promise.all([
      api('/api/admin/orders'),
      api('/api/admin/claim-orders'),
      productCache.length ? productCache : api('/api/admin/products'),
    ]);
    orderCache = shop;
    if (!productCache.length) productCache = products;
    qsData = { shop: shop.filter((o) => o.source !== 'claim'), claim, products };
  } catch (err) {
    renderQuickSearch(err.message);
    return;
  }
  renderQuickSearch();
}

function quickMatches(q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const hit = (hay) => {
    const h = hay.toLowerCase();
    return words.every((w) => h.includes(w));
  };
  const out = [];
  for (const o of qsData.shop) {
    if (out.filter((r) => r.kind === 'shop').length >= 6) break;
    if (hit(`${o.id} ${o.buyer} ${o.telegram} ${o.email} ${o.phone} ${(o.items || []).map((i) => i.name).join(' ')}`)) {
      out.push({ kind: 'shop', id: o.id, label: `${o.id} · ${o.buyer}`, sub: `Shop order · ${o.status} · ${money(o.total)}` });
    }
  }
  for (const o of qsData.claim) {
    if (out.filter((r) => r.kind === 'claim').length >= 6) break;
    if (hit(`${o.id} ${o.buyer} ${o.telegram} ${(o.items || []).map((i) => i.label).join(' ')}`)) {
      out.push({ kind: 'claim', id: o.id, label: `${o.id} · ${o.buyer}`, sub: `Claim sale · ${saleLabel(o.sale)} · ${o.status} · ${money(o.total)}` });
    }
  }
  for (const p of qsData.products) {
    if (out.filter((r) => r.kind === 'product').length >= 8) break;
    if (hit(`${p.name} ${p.set} ${p.number} ${p.variant} ${p.condition}`)) {
      out.push({
        kind: 'product',
        id: p.id,
        name: p.name,
        channel: p.channel,
        label: `${p.name}${p.number ? ` #${p.number}` : ''}`,
        sub: `${p.channel === 'claim' ? 'Leftover' : 'Card'} · ${p.set || 'No set'} · ${p.condition} · ${money(p.price)} · ${p.qty} in stock · ${p.status}`,
      });
    }
  }
  return out;
}

function renderQuickSearch(message = '') {
  const q = $('#quickSearchInput').value.trim();
  const box = $('#quickSearchResults');
  if (message) {
    box.innerHTML = `<div class="qs-empty">${esc(message)}</div>`;
    return;
  }
  qsResults = quickMatches(q);
  if (qsIndex >= qsResults.length) qsIndex = 0;
  if (!q) {
    box.innerHTML = '<div class="qs-empty">Type an order ID like <b>CTCG-1234</b>, a buyer\'s name or @handle, or a card name.</div>';
    return;
  }
  if (!qsResults.length) {
    box.innerHTML = `<div class="qs-empty">Nothing matches "${esc(q)}".</div>`;
    return;
  }
  const GROUP = { shop: 'Shop Orders', claim: 'Claim Sales', product: 'Cards' };
  let last = '';
  box.innerHTML = qsResults
    .map((r, i) => {
      const head = r.kind !== last ? `<div class="qs-group">${GROUP[r.kind]}</div>` : '';
      last = r.kind;
      return `${head}<button type="button" class="qs-item${i === qsIndex ? ' on' : ''}" role="option" aria-selected="${i === qsIndex}" data-qs="${i}">
        <b>${esc(r.label)}</b><span class="small muted">${esc(r.sub)}</span></button>`;
    })
    .join('');
  const on = box.querySelector('.qs-item.on');
  if (on) on.scrollIntoView({ block: 'nearest' });
}

function runQuickResult(r) {
  if (!r) return;
  closeModals();
  if (r.kind === 'shop') {
    orderFilter = 'all';
    showTab('orders');
    openOrder(r.id);
  } else if (r.kind === 'claim') {
    trackerFilter = 'all';
    $('#trackerSale').value = '';
    $('#trackerSearch').value = r.id;
    trackerOpen.add(r.id);
    showTab('claimLeftovers');
  } else if (r.kind === 'product') {
    const scope = r.channel === 'claim' ? 'claim' : 'store';
    const scopeBtn = $(`#inventoryScope [data-scope="${scope}"]`);
    if (scopeBtn && inventoryScope !== scope) scopeBtn.click();
    $('#adminProductSearch').value = r.name;
    $('#adminSetFilter').value = '';
    inventoryPage = 1;
    showTab('products');
  }
}

$('#quickSearchOpen').onclick = openQuickSearch;
$('#quickSearchInput').addEventListener('input', () => {
  qsIndex = 0;
  renderQuickSearch();
});
$('#quickSearchInput').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!qsResults.length) return;
    qsIndex = (qsIndex + (e.key === 'ArrowDown' ? 1 : -1) + qsResults.length) % qsResults.length;
    renderQuickSearch();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    runQuickResult(qsResults[qsIndex]);
  }
});
$('#quickSearchResults').addEventListener('click', (e) => {
  const b = e.target.closest('[data-qs]');
  if (b) runQuickResult(qsResults[Number(b.dataset.qs)]);
});
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    openQuickSearch();
  }
});

/* ------------------------------------------------------------ dashboard --- */

async function loadStats() {
  try {
    const s = await api('/api/admin/stats');
    $('#statLive').textContent = s.live;
    $('#statReserved').textContent = s.reserved;
    $('#statOrders').textContent = s.pending;
    $('#statSales').textContent = money(s.sales);
  } catch (err) {
    toast(err.message, true);
  }
}

// The dashboard's latest orders of any kind (shop and claim sale); orderCache holds
// only shop orders.
let recentOrderCache = [];

function renderRecentOrders() {
  $('#recentOrders').innerHTML = recentOrderCache.length
    ? recentOrderCache
        .slice(0, 5)
        .map(
          (o) => `<tr>
            <td>${esc(o.id)}</td>
            <td>${esc(o.buyer)}${o.source === 'claim' ? ' <span class="tag">Claim Sale</span>' : ''}</td>
            <td>${money(o.total)}</td>
            <td><span class="status order-${slug(o.status)}">${esc(o.status)}</span></td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="4" class="muted">No orders yet.</td></tr>';
}

/* ------------------------------------------------------------ analytics --- */

let analyticsDays = '7';

function formatShortDate(iso) {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const [, m, d] = iso.split('-').map(Number);
  return `${months[m - 1]} ${d}`;
}

/** Hand-rolled inline SVG bar chart — no charting library, matches how the rest of this
    dependency-free app builds its UI. A native <title> per bar gives a free hover tooltip.
    `valueFn` picks the bar height per day, `tooltipFn` formats its <title>. */
function svgBarChart(daily, valueFn, tooltipFn) {
  if (!daily.length) return '<div class="empty">No data for this range.</div>';

  // Drawn in a fixed 1000-unit-wide box that scales to the panel, so a week of data
  // fills the chart instead of huddling in one corner.
  const max = Math.max(1, ...daily.map(valueFn));
  const width = 1000;
  const height = 220;
  const pad = 24;
  const plotH = height - 34;
  const slot = (width - pad * 2) / daily.length;
  const barW = Math.max(2, Math.min(44, slot * 0.68));
  // Keep date labels ~70 units apart so they never overlap.
  const labelEvery = Math.max(1, Math.ceil(70 / slot));

  const bars = daily
    .map((d, i) => {
      const v = valueFn(d);
      const h = v > 0 ? Math.max(3, Math.round((v / max) * (plotH - 8))) : 0;
      const x = pad + i * slot + (slot - barW) / 2;
      const y = plotH - h;
      const label = i % labelEvery === 0 ? formatShortDate(d.date) : '';
      return `<rect x="${x.toFixed(1)}" y="${y}" width="${barW.toFixed(1)}" height="${h}" rx="3">
        <title>${tooltipFn(d)}</title>
      </rect>
      ${label ? `<text x="${(x + barW / 2).toFixed(1)}" y="${height - 8}" font-size="13" text-anchor="middle">${esc(label)}</text>` : ''}`;
    })
    .join('');

  return `<div class="an-chart"><svg width="100%" viewBox="0 0 ${width} ${height}" role="img">
    <line x1="${pad}" x2="${width - pad}" y1="${plotH + 0.5}" y2="${plotH + 0.5}" class="an-axis"/>${bars}</svg></div>`;
}

function renderAnalytics(data) {
  $('#anRevenue').textContent = money(data.summary.revenue);
  $('#anOrders').textContent = data.summary.orders;
  $('#anAvgOrder').textContent = money(data.summary.avgOrderValue);
  $('#anUnits').textContent = data.summary.unitsSold;
  $('#anVisitors').textContent = data.summary.visitors;
  $('#anPageViews').textContent = data.summary.pageViews;
  const tg = data.telegram || { visitors: 0, orders: 0, revenue: 0 };
  $('#anTgVisitors').textContent = tg.visitors;
  $('#anTgOrders').textContent = tg.orders;
  $('#anTgRevenue').textContent = money(tg.revenue);
  $('#anTgShare').textContent = data.summary.revenue > 0 ? `${Math.round((tg.revenue / data.summary.revenue) * 100)}%` : '—';

  $('#anChartRange').textContent = data.range.from
    ? fmtDayRange(data.range.from, data.range.to)
    : `Up to ${fmtDay(data.range.to)}`;
  $('#anChart').innerHTML = svgBarChart(
    data.daily,
    (d) => d.revenue,
    (d) => `${esc(d.date)}: ${money(d.revenue)} (${d.orders} order${d.orders === 1 ? '' : 's'})`
  );
  $('#anVisitorsChart').innerHTML = svgBarChart(
    data.daily,
    (d) => d.visitors,
    (d) => `${esc(d.date)}: ${d.visitors} visitor${d.visitors === 1 ? '' : 's'} (${d.pageViews} view${d.pageViews === 1 ? '' : 's'})`
  );

  $('#anTopCards').innerHTML = data.topCards.length
    ? data.topCards
        .map(
          (c) => `<tr>
      <td>${esc(c.name)}<div class="small muted">${esc(c.number)}</div></td>
      <td>${esc(c.set)}</td>
      <td>${c.unitsSold}</td>
      <td>${money(c.revenue)}</td>
    </tr>`
        )
        .join('')
    : '<tr><td colspan="4" class="muted">No sales in this range yet.</td></tr>';

  $('#anTopSets').innerHTML = data.topSets.length
    ? data.topSets
        .map(
          (s) => `<tr>
      <td>${esc(s.set)}</td>
      <td>${s.unitsSold}</td>
      <td>${money(s.revenue)}</td>
    </tr>`
        )
        .join('')
    : '<tr><td colspan="3" class="muted">No sales in this range yet.</td></tr>';

  const statusTotal = data.statusBreakdown.reduce((sum, r) => sum + r.n, 0) || 1;
  $('#anStatusBreakdown').innerHTML = data.statusBreakdown.length
    ? [...data.statusBreakdown]
        .sort((a, b) => b.n - a.n)
        .map(
          (r) => `<div class="an-status-row">
      <span class="status order-${slug(r.status)}">${esc(r.status)}</span>
      <div class="an-status-bar"><span style="width:${Math.round((r.n / statusTotal) * 100)}%"></span></div>
      <span class="small muted">${r.n}</span>
    </div>`
        )
        .join('')
    : '<div class="empty">No orders in this range.</div>';
}

/** "Searched But Not Found": storefront searches that matched no card, most common first. */
async function loadSearchMisses() {
  const body = $('#anSearchMisses');
  try {
    const { misses } = await api(`/api/admin/search-misses?days=${analyticsDays}`);
    body.innerHTML = misses.length
      ? misses
          .map(
            (m) => `<tr>
      <td><b>${esc(m.query)}</b></td>
      <td>${m.searches}</td>
      <td class="small muted">${esc(m.lastDay)}</td>
    </tr>`
          )
          .join('')
      : '<tr><td colspan="3" class="muted">No empty searches in this range. Shoppers are finding what they look for.</td></tr>';
  } catch (err) {
    body.innerHTML = `<tr><td colspan="3" class="muted">${esc(err.message)}</td></tr>`;
  }
}

async function loadAnalytics() {
  try {
    const data = await api(`/api/admin/analytics?days=${analyticsDays}`);
    renderAnalytics(data);
    loadSearchMisses();
  } catch (err) {
    toast(err.message, true);
  }
}

$$('#analyticsRange button').forEach((b) => {
  b.onclick = () => {
    analyticsDays = b.dataset.days;
    $$('#analyticsRange button').forEach((x) => x.classList.toggle('active', x === b));
    loadAnalytics();
  };
});

/* -------------------------------------------------------------- products --- */

async function loadProducts() {
  try {
    productCache = await api('/api/admin/products');
    renderSetFilterOptions();
    renderInventory();
  } catch (err) {
    toast(err.message, true);
  }
}

let inventoryView = localStorage.getItem('ctcg_inventory_view') === 'grid' ? 'grid' : 'list';
// Store stock and claim sale leftovers are listed separately; leftovers arrive on
// their own from Telegram, so mixing them in made the inventory hard to scan.
let inventoryScope = 'store';
const inScope = (p) => (p.channel === 'claim' ? 'claim' : 'store') === inventoryScope;

/** "2026-10-22" -> "22 Oct Sale". */
function claimSaleLabel(date) {
  const d = new Date(String(date) + 'T00:00:00');
  return isNaN(d) ? 'Claim Sale' : `${d.getDate()} ${d.toLocaleString('en', { month: 'short' })} Sale`;
}

/** Rebuilds the set dropdown from whatever sets exist right now, keeping the current pick if it still exists. */
function renderSetFilterOptions() {
  const current = $('#adminSetFilter').value;
  const sets = [...new Set(productCache.filter(inScope).map((p) => p.set).filter(Boolean))].sort();

  $('#adminSetFilter').innerHTML =
    '<option value="">All sets</option>' +
    sets.map((s) => `<option${s === current ? ' selected' : ''}>${esc(s)}</option>`).join('');
}

function rowActionsHtml(p) {
  const sellable = p.channel === 'claim' && p.qty > 0 && ['live', 'hidden', 'draft'].includes(p.status);
  return `<div class="row-actions">
    ${sellable ? `<button data-sell="${esc(p.id)}" title="Someone bought this directly: put it on their bill">Sell to Buyer</button>` : ''}
    <button data-edit="${esc(p.id)}">Edit</button>
    <button data-toggle="${esc(p.id)}">${p.status === 'live' ? 'Hide' : 'Set Live'}</button>
    <button data-delete="${esc(p.id)}">Delete</button>
  </div>`;
}

function wireRowActions() {
  $$('[data-sell]').forEach((b) => (b.onclick = () => openSellLeftover(b.dataset.sell)));
  $$('[data-edit]').forEach((b) => (b.onclick = () => openProductModal(b.dataset.edit)));
  $$('[data-toggle]').forEach((b) => (b.onclick = () => toggleVisibility(b.dataset.toggle)));
  $$('[data-delete]').forEach((b) => (b.onclick = () => removeProduct(b.dataset.delete)));
}

function renderInventoryList(list, q) {
  const totalPages = Math.max(1, Math.ceil(list.length / INVENTORY_PAGE_SIZE));
  if (inventoryPage > totalPages) inventoryPage = totalPages;
  const pageItems = list.slice(
    (inventoryPage - 1) * INVENTORY_PAGE_SIZE,
    inventoryPage * INVENTORY_PAGE_SIZE
  );

  $('#inventoryBody').innerHTML = pageItems.length
    ? pageItems
        .map(
          (p) => `<tr class="inv-row">
      <td class="inv-img"><img src="${esc(p.image || LOGO)}" alt="" style="width:30px;height:40px;object-fit:contain" onerror="this.onerror=null;this.src='${LOGO}'"></td>
      <td class="inv-name">${esc(p.name)}<div class="small muted">${esc(p.number)}${p.channel === 'claim' && p.claimSale ? ` &middot; ${esc(claimSaleLabel(p.claimSale))}` : ''}</div>
        <div class="small muted inv-meta">${esc([p.set, p.condition, p.variant && p.variant !== 'Normal' ? p.variant : '', `qty ${p.qty}`].filter(Boolean).join(' · '))}</div></td>
      <td class="inv-col">${esc(p.set)}</td>
      <td class="inv-col">${esc(p.condition)}</td>
      <td class="inv-col">${p.variant && p.variant !== 'Normal' ? esc(p.variant) : '<span class="muted">Normal</span>'}</td>
      <td class="inv-price">${money(p.price)}</td>
      <td class="inv-col">${p.qty}</td>
      <td class="inv-status"><span class="status status-${esc(p.status)}">${esc(p.status)}</span></td>
      <td class="inv-actions">${rowActionsHtml(p)}</td>
    </tr>`
        )
        .join('')
    : `<tr><td colspan="9" class="muted">${
        q ? 'No products match that search.' : 'No products yet — add your first card.'
      }</td></tr>`;

  renderPager($('#inventoryPagination'), inventoryPage, totalPages, (page) => {
    inventoryPage = page;
    renderInventory();
  });
}

function invCardHtml(p) {
  return `<article class="product inv-card">
    <div class="product-image${p.variant && p.variant !== 'Normal' ? ' variant' : ''}">
      <img src="${esc(p.image || LOGO)}" alt="" onerror="this.onerror=null;this.src='${LOGO}'">
      <span class="price">${money(p.price)}</span>
    </div>
    <h3>${esc(p.name)}</h3>
    <div class="meta">${esc(p.number)}</div>
    <div class="tags">
      <span class="tag">${esc(p.condition)}</span>
      ${p.variant && p.variant !== 'Normal' ? `<span class="tag variant">${esc(p.variant)}</span>` : ''}
      <span class="status status-${esc(p.status)}">${esc(p.status)}</span>
      <span class="tag">qty ${p.qty}</span>
    </div>
    ${rowActionsHtml(p)}
  </article>`;
}

/** Which sets start collapsed, remembered across visits by set name. */
function collapsedSets() {
  try {
    return JSON.parse(localStorage.getItem('ctcg_inventory_collapsed') || '{}');
  } catch {
    return {};
  }
}

function renderInventoryGrid(list, q) {
  if (!list.length) {
    $('#inventoryGridView').innerHTML = `<div class="empty">${
      q ? 'No products match that search.' : 'No products yet — add your first card.'
    }</div>`;
    return;
  }

  const groups = new Map();
  list.forEach((p) => {
    const key = p.set || '(No set)';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  });

  const collapsed = collapsedSets();

  // A set the seller has never touched starts collapsed — otherwise a big catalogue
  // renders every card in every group by default, same "page too long" problem as
  // the old flat list had.
  $('#inventoryGridView').innerHTML = [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(
      ([set, items]) => `
      <div class="set-group${collapsed[set] !== false ? ' collapsed' : ''}" data-set-group="${esc(set)}">
        <div class="set-group-head">
          <h3>${esc(set)} <span class="muted small">(${items.length})</span></h3>
          <span class="chev">&#9660;</span>
        </div>
        <div class="set-group-grid grid">${items.map(invCardHtml).join('')}</div>
      </div>`
    )
    .join('');

  $$('.set-group-head').forEach((head) => {
    head.onclick = () => {
      const group = head.closest('.set-group');
      group.classList.toggle('collapsed');
      const state = collapsedSets();
      state[group.dataset.setGroup] = group.classList.contains('collapsed');
      localStorage.setItem('ctcg_inventory_collapsed', JSON.stringify(state));
    };
  });
}

function applyInventoryView() {
  $$('.view-toggle button').forEach((b) => b.classList.toggle('active', b.dataset.view === inventoryView));
  $('#inventoryListView').classList.toggle('hidden', inventoryView !== 'list');
  $('#inventoryGridView').classList.toggle('hidden', inventoryView !== 'grid');
}

function renderInventory() {
  const q = ($('#adminProductSearch').value || '').trim().toLowerCase();
  const set = $('#adminSetFilter').value;
  const list = productCache.filter(
    (p) =>
      inScope(p) &&
      (!q || `${p.name} ${p.set} ${p.number} ${p.variant}`.toLowerCase().includes(q)) &&
      (!set || p.set === set)
  );

  const claimCount = productCache.filter((p) => p.channel === 'claim').length;
  $('#scopeStoreCount').textContent = productCache.length - claimCount;
  $('#scopeClaimCount').textContent = claimCount;
  $('#inventoryScopeNote').innerHTML =
    inventoryScope === 'claim'
      ? 'Unclaimed cards from your Telegram claim sales, shown to buyers on <a href="/leftovers" target="_blank" rel="noopener">/leftovers</a>. They list and expire by themselves; see the <b>Claim Sales</b> page.'
      : '';
  $('#inventoryScopeNote').classList.toggle('hidden', inventoryScope !== 'claim');

  if (inventoryView === 'grid') {
    $('#inventoryPagination').innerHTML = '';
    renderInventoryGrid(list, q);
  } else {
    renderInventoryList(list, q);
  }

  wireRowActions();
}

$$('#inventoryScope button').forEach((b) => {
  b.onclick = () => {
    inventoryScope = b.dataset.scope;
    inventoryPage = 1;
    $$('#inventoryScope button').forEach((x) => x.classList.toggle('active', x === b));
    $('#adminSetFilter').value = '';
    renderSetFilterOptions();
    renderInventory();
  };
});

$$('.view-toggle button').forEach((b) => {
  b.onclick = () => {
    inventoryView = b.dataset.view;
    localStorage.setItem('ctcg_inventory_view', inventoryView);
    applyInventoryView();
    renderInventory();
  };
});
applyInventoryView();

async function toggleVisibility(id) {
  const p = productCache.find((x) => x.id === id);
  if (!p) return;
  try {
    await api(`/api/admin/products/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ ...p, status: p.status === 'live' ? 'hidden' : 'live' }),
    });
    await Promise.all([loadProducts(), loadStats()]);
    toast('Storefront updated');
  } catch (err) {
    toast(err.message, true);
  }
}

async function removeProduct(id) {
  const p = productCache.find((x) => x.id === id);
  if (!p) return;
  if (!(await ask({ title: `Delete "${p.name}"?`, body: 'Past orders keep their own copy of the details.', ok: 'Delete', danger: true }))) return;
  try {
    await api(`/api/admin/products/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await Promise.all([loadProducts(), loadStats()]);
    toast('Product deleted');
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------------------------------------------------------- product form --- */

let pendingUpload = null;

function resetProductForm() {
  [
    'productId', 'productName', 'productSet', 'productNumber', 'productPrice',
    'productImageUrl', 'productNotes', 'productArtist', 'apiName', 'apiSet', 'apiNumber',
  ].forEach((id) => ($('#' + id).value = ''));

  $('#productCondition').value = 'NM';
  $('#productVariant').value = 'Normal';
  $('#productQty').value = 1;
  $('#productStatus').value = 'live';
  $('#productImageFile').value = '';
  $('#productPreview').src = LOGO;
  $('#apiResults').innerHTML = '';
  $('#productError').classList.add('hidden');
  $('#productModalTitle').textContent = 'Add Product';
  pendingUpload = null;
  apiResultCache = [];
}

function openProductModal(id) {
  resetProductForm();

  if (id) {
    const p = productCache.find((x) => x.id === id);
    if (!p) return;
    $('#productModalTitle').textContent = 'Edit Product';
    $('#productId').value = p.id;
    $('#productName').value = p.name;
    $('#productSet').value = p.set;
    $('#productNumber').value = p.number;
    $('#productCondition').value = p.condition;
    $('#productVariant').value = p.variant || 'Normal';
    $('#productPrice').value = p.price;
    $('#productQty').value = p.qty;
    $('#productStatus').value = p.status;
    $('#productImageUrl').value = p.image;
    $('#productNotes').value = p.notes || '';
    $('#productArtist').value = p.artist || '';
    $('#productPreview').src = p.image || LOGO;
  }
  openModal('#productModal');
}

/**
 * The server refuses (409 'existing_listing') an add that would change the price of a
 * card that's already listed, or take a live listing off sale, until it's confirmed.
 * Resolves to true/false for the admin's answer, or null when err is some other error.
 */
function confirmListingOverwrite(err) {
  if (!err || err.status !== 409 || !err.data || err.data.code !== 'existing_listing') return null;
  const conflicts = err.data.conflicts || [];
  const lines = conflicts.slice(0, 10).map((c) => {
    const changes = [];
    if (Math.abs(Number(c.oldPrice) - Number(c.newPrice)) >= 0.005) {
      changes.push(`price ${money(c.oldPrice)} → ${money(c.newPrice)}`);
    }
    if (c.status === 'live' && c.newStatus !== 'live') changes.push(`live → ${c.newStatus}`);
    const detail = [c.set, c.number ? `#${c.number}` : '', c.condition, c.variant !== 'Normal' ? c.variant : '']
      .filter(Boolean)
      .join(' · ');
    return `• ${c.name} (${detail})\n   You have ${c.qty} listed. Change: ${changes.join(', ')}`;
  });
  if (conflicts.length > 10) lines.push(`…and ${conflicts.length - 10} more`);
  return ask({
    title: `${conflicts.length === 1 ? 'This card is' : 'These cards are'} already listed`,
    body:
      `${lines.join('\n')}\n\n` +
      'Add to Listing puts the new copies on the existing listing and uses the new price and status. Cancel goes back without saving anything.',
    ok: 'Add to Listing',
  });
}

/** POSTs new cards, asking first if that would overwrite an existing listing's price.
    Resolves to the response, or null if the admin chose not to overwrite. */
async function postNewCards(url, payload) {
  try {
    return await api(url, { method: 'POST', body: JSON.stringify(payload) });
  } catch (err) {
    const ok = await confirmListingOverwrite(err);
    if (ok === null) throw err;
    if (!ok) return null;
    return api(url, { method: 'POST', body: JSON.stringify({ ...payload, confirmOverwrite: true }) });
  }
}

async function saveProduct() {
  const button = $('#saveProduct');
  const errorBox = $('#productError');
  errorBox.classList.add('hidden');
  button.disabled = true;
  button.textContent = 'Saving…';

  try {
    // Upload the chosen photo first so we can store a real URL on the product.
    let image = $('#productImageUrl').value.trim();
    if (pendingUpload) {
      const form = new FormData();
      form.append('image', pendingUpload);
      const uploaded = await api('/api/admin/upload', { method: 'POST', body: form });
      image = uploaded.url;
    }

    const id = $('#productId').value;
    const payload = {
      name: $('#productName').value.trim(),
      set: $('#productSet').value.trim(),
      number: $('#productNumber').value.trim(),
      condition: $('#productCondition').value,
      variant: $('#productVariant').value,
      price: $('#productPrice').value,
      qty: $('#productQty').value,
      status: $('#productStatus').value,
      image,
      notes: $('#productNotes').value.trim(),
      artist: $('#productArtist').value.trim(),
    };

    if (id) {
      await api(`/api/admin/products/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
    } else {
      const saved = await postNewCards('/api/admin/products', payload);
      if (!saved) {
        // Keep the uploaded photo so trying again doesn't upload it twice.
        if (pendingUpload) {
          $('#productImageUrl').value = image;
          pendingUpload = null;
        }
        errorBox.textContent = 'Not saved. The existing listing was left as it was. Change the price, or save again to update it.';
        errorBox.classList.remove('hidden');
        return;
      }
    }

    closeModals();
    await Promise.all([loadProducts(), loadStats()]);
    toast('Product saved — storefront updated');
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.classList.remove('hidden');
  } finally {
    button.disabled = false;
    button.textContent = 'Save Product';
  }
}

$('#productImageFile').onchange = (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (file.size > 6 * 1024 * 1024) {
    toast('Image must be under 6 MB.', true);
    e.target.value = '';
    return;
  }
  pendingUpload = file;
  const reader = new FileReader();
  reader.onload = () => ($('#productPreview').src = reader.result);
  reader.readAsDataURL(file);
};

$('#clearUploadedImage').onclick = () => {
  pendingUpload = null;
  $('#productImageFile').value = '';
  $('#productImageUrl').value = '';
  $('#productPreview').src = LOGO;
};

$('#productImageUrl').oninput = (e) => {
  if (!pendingUpload) $('#productPreview').src = e.target.value.trim() || LOGO;
};

/* ----------------------------------------------------------- bulk import --- */

const MATCH_LABEL = {
  exact: ['status-live', 'exact match'],
  number: ['status-live', 'matched by number'],
  set: ['status-reserved', 'matched by set'],
  'name-only': ['status-reserved', 'name only — check it'],
  ambiguous: ['status-reserved', 'ambiguous — check the art'],
  none: ['status-sold', 'no match'],
};

function bulkFormData(commit) {
  const file = $('#bulkFile').files[0];
  if (!file) throw new Error('Choose a CSV file first.');

  const form = new FormData();
  form.append('file', file);
  form.append('commit', commit ? 'true' : 'false');
  form.append('fetchImages', $('#bulkFetchImages').checked ? 'true' : 'false');
  form.append('skipDuplicates', $('#bulkSkipDuplicates').checked ? 'true' : 'false');
  return form;
}

function renderBulkPreview(data) {
  const c = data.counts;

  const warnings = [];
  if (data.rateLimited) {
    warnings.push(
      'The Pok&eacute;mon TCG API rate-limited us part way through, so some images are missing. ' +
        'Import anyway and fill them in later, or add a free POKEMON_TCG_API_KEY to .env.'
    );
  }
  if (!data.apiKey && $('#bulkFetchImages').checked) {
    warnings.push(
      'Running without a POKEMON_TCG_API_KEY: about 1,000 lookups a day. ' +
        'A free key at dev.pokemontcg.io raises that to 20,000.'
    );
  }

  $('#bulkResult').innerHTML = `
    <div class="stats" style="margin-bottom:14px">
      <div class="stat"><span>Rows read</span><strong>${c.total}</strong></div>
      <div class="stat"><span>Will import</span><strong>${c.importable}</strong></div>
      <div class="stat"><span>Images found</span><strong>${c.imagesFound}</strong></div>
      <div class="stat"><span>Skipped</span><strong>${c.invalid + c.duplicates}</strong></div>
    </div>

    ${warnings.map((w) => `<div class="notice warn" style="margin-bottom:10px">${w}</div>`).join('')}

    ${
      c.invalid
        ? `<div class="notice error" style="margin-bottom:10px"><b>${c.invalid}</b> row${
            c.invalid === 1 ? '' : 's'
          } cannot be imported — see the red rows below. Fix them in your spreadsheet and re-upload.</div>`
        : ''
    }
    ${
      c.duplicates
        ? `<div class="notice" style="margin-bottom:10px"><b>${c.duplicates}</b> row${
            c.duplicates === 1 ? ' looks' : 's look'
          } like cards you already have. ${
            $('#bulkSkipDuplicates').checked
              ? 'They will be skipped.'
              : 'They WILL be imported again — untick "skip duplicates" only if you mean it.'
          }</div>`
        : ''
    }

    <div class="panel"><div class="table-wrap">
      <table>
        <thead><tr><th>#</th><th>Img</th><th>Card</th><th>Set</th><th>Cond.</th><th>Variant</th><th>Price</th><th>Qty</th><th>Status</th><th>Result</th></tr></thead>
        <tbody>${data.rows.map(bulkRow).join('')}</tbody>
      </table>
    </div></div>

    <div class="actions" style="justify-content:flex-end;margin-top:16px">
      <button class="btn modal-close" type="button">Cancel</button>
      <button class="btn primary" id="bulkCommit" type="button" ${c.importable ? '' : 'disabled'}>
        Import ${c.importable} Card${c.importable === 1 ? '' : 's'}
      </button>
    </div>`;

  const commitButton = $('#bulkCommit');
  if (commitButton) commitButton.onclick = commitBulkImport;
  $$('#bulkResult .modal-close').forEach((b) => (b.onclick = closeModals));
}

function bulkRow(r) {
  let result;
  if (r.errors.length) {
    result = `<span class="status status-sold">${esc(r.errors.join('; '))}</span>`;
  } else if (r.duplicate && $('#bulkSkipDuplicates').checked) {
    result = '<span class="status status-hidden">duplicate, skipping</span>';
  } else if (r.duplicate) {
    result = '<span class="status status-reserved">duplicate, importing anyway</span>';
  } else if (r.setMismatch) {
    result = `<span class="status status-sold">set differs &mdash; API says "${esc(r.matchedSet)}"</span>`;
  } else if (r.imageMatch) {
    const [cls, label] = MATCH_LABEL[r.imageMatch] || ['status-draft', r.imageMatch];
    result = `<span class="status ${cls}">${esc(label)}</span>`;
  } else {
    result = '<span class="status status-live">ready</span>';
  }

  const price =
    r.marketPrice != null && r.price === 0
      ? `<span class="muted">${money(r.price)}</span><div class="small muted">mkt ${money(r.marketPrice)}</div>`
      : money(r.price);

  return `<tr${r.errors.length ? ' style="background:#fdf5f4"' : ''}>
    <td class="muted">${r.line}</td>
    <td>${
      r.image
        ? `<img src="${esc(r.image)}" alt="" style="width:30px;height:40px;object-fit:contain">`
        : '<span class="muted small">—</span>'
    }</td>
    <td>${esc(r.name) || '<span class="muted">(no name)</span>'}<div class="small muted">${esc(r.number)}</div></td>
    <td>${esc(r.set)}</td>
    <td>${esc(r.condition)}</td>
    <td>${esc(r.variant)}</td>
    <td>${price}</td>
    <td>${r.qty}</td>
    <td><span class="status status-${esc(r.status)}">${esc(r.status)}</span></td>
    <td>${result}</td>
  </tr>`;
}

$('#bulkPreview').onclick = async () => {
  const button = $('#bulkPreview');
  button.disabled = true;
  button.textContent = $('#bulkFetchImages').checked ? 'Reading CSV and looking up images…' : 'Reading CSV…';
  $('#bulkResult').innerHTML = '';

  try {
    const data = await api('/api/admin/products/bulk', { method: 'POST', body: bulkFormData(false) });
    renderBulkPreview(data);
  } catch (err) {
    $('#bulkResult').innerHTML = `<div class="notice error">${esc(err.message)}</div>`;
  } finally {
    button.disabled = false;
    button.textContent = 'Preview Import';
  }
};

async function commitBulkImport() {
  const button = $('#bulkCommit');
  button.disabled = true;
  button.textContent = 'Importing…';

  try {
    // Re-send the file so the server re-validates; the preview is not trusted.
    const data = await api('/api/admin/products/bulk', { method: 'POST', body: bulkFormData(true) });
    closeModals();
    $('#bulkFile').value = '';
    $('#bulkResult').innerHTML = '';
    await Promise.all([loadProducts(), loadStats()]);
    toast(
      `Imported ${data.imported} card${data.imported === 1 ? '' : 's'}` +
        (data.skipped ? ` — ${data.skipped} skipped` : '')
    );
  } catch (err) {
    toast(err.message, true);
    button.disabled = false;
    button.textContent = 'Import';
  }
}

// The preview describes one file with one set of options. Changing either throws the
// preview (and its Import button) away, so what gets imported is always what was shown.
['#bulkFile', '#bulkSkipDuplicates', '#bulkFetchImages'].forEach((sel) => {
  $(sel).addEventListener('change', () => {
    if ($('#bulkResult').innerHTML.trim()) {
      $('#bulkResult').innerHTML = '<div class="notice">Settings changed: press <b>Preview Import</b> again to check the import.</div>';
    }
  });
});

$('#openBulkImport').onclick = () => {
  $('#bulkResult').innerHTML = '';
  $('#bulkFile').value = '';
  openModal('#bulkModal');
};

async function backfillArtist() {
  const button = $('#backfillArtist');
  if (!(await ask({ title: 'Look up missing artists?', body: 'Finds the artist for every product missing one. This can take a minute for a large catalogue.', ok: 'Look Up' }))) {
    return;
  }

  button.disabled = true;
  button.textContent = 'Backfilling…';
  try {
    const data = await api('/api/admin/products/backfill-artist', { method: 'POST' });
    await loadProducts();
    toast(
      data.checked
        ? `Checked ${data.checked} card${data.checked === 1 ? '' : 's'}, filled in ${data.updated}` +
            (data.rateLimited ? ' — the API rate-limited us partway through, run it again later for the rest.' : '.')
        : 'Nothing to backfill — every card already has an artist.'
    );
  } catch (err) {
    toast(err.message, true);
  } finally {
    button.disabled = false;
    button.textContent = 'Backfill Artists';
  }
}
$('#backfillArtist').onclick = backfillArtist;

async function backfillSetSymbols() {
  const button = $('#backfillSetSymbols');
  button.disabled = true;
  button.textContent = 'Backfilling…';
  try {
    const data = await api('/api/admin/products/backfill-set-symbols', { method: 'POST' });
    await loadProducts();
    toast(
      data.checked
        ? `Checked ${data.checked} set${data.checked === 1 ? '' : 's'}, filled in an icon for ${data.updated}.`
        : 'Nothing to backfill — every card already has a set icon.'
    );
  } catch (err) {
    toast(err.message, true);
  } finally {
    button.disabled = false;
    button.textContent = 'Backfill Set Icons';
  }
}
$('#backfillSetSymbols').onclick = backfillSetSymbols;

/* ------------------------------------------------------------- add cards --- */

// Browse a set (or search a Pokémon) as card pictures, click to add to a tray, then
// set condition / qty / price per card in the tray and add them all at once.
const VARIANT_OPTIONS = ['Normal', 'Holo', 'Reverse Holo', '1st Edition'];
const ac = {
  mode: 'set',
  sets: null, // every set, lazy-loaded once
  set: null, // the set being browsed
  setCards: [], // its cards
  results: [], // Pokémon search hits
  searchToken: 0,
  searchTimer: null,
  tray: [], // { key, name, setName, setSymbol, number, image, artist, variant, marketPrice, condition, qty, price, status }
};

const acKey = (setName, number, variant) => `${setName}|${number}|${variant}`;
const acInTray = (setName, number) => ac.tray.filter((t) => t.setName === setName && t.number === number).reduce((n, t) => n + (t.qty || 0), 0);

function acSetTile(s, i) {
  const year = (s.releaseDate || '').slice(0, 4);
  return `<button class="ac-set" type="button" data-ac-set="${i}">
    <span class="ac-set-logo">${s.logo ? `<img src="${esc(s.logo)}" alt="" loading="lazy">` : ''}</span>
    <b>${esc(s.name)}</b>
    <span class="small muted">${esc([s.series, year, s.total ? `${s.total} cards` : ''].filter(Boolean).join(' · '))}</span>
  </button>`;
}

/** A card picture with one "+" button per print style it comes in. */
function acCardTile(card, setName, setSymbol, i, showSet = true) {
  const have = acInTray(setName, card.number);
  const variants = (card.variants && card.variants.length ? card.variants : [{ variant: 'Normal', marketPrice: null }]);
  return `<div class="ac-card${have ? ' picked' : ''}">
    <button class="ac-card-img" type="button" data-ac-add="${i}" data-ac-variant="0" title="Add ${esc(card.name)}">
      <img src="${esc(card.image || LOGO)}" alt="" loading="lazy" onerror="this.onerror=null;this.src='${LOGO}'">
      ${have ? `<span class="ac-have">${have}</span>` : ''}
    </button>
    <div class="ac-card-meta">
      <b>${esc(card.name)}</b>
      <span class="small muted">${esc(showSet ? `${setName} · #${card.number}` : `#${card.number}`)}</span>
    </div>
    <div class="ac-variants">${variants
      .map(
        (v, vi) => `<button type="button" class="ac-variant" data-ac-add="${i}" data-ac-variant="${vi}">+ ${esc(v.variant)}${
          v.marketPrice != null ? ` <span>US$${v.marketPrice.toFixed(2)}</span>` : ''
        }</button>`
      )
      .join('')}</div>
  </div>`;
}

function acRenderResults() {
  const q = ($('#acSearch').value || '').trim().toLowerCase();
  const box = $('#acResults');
  $('#acCrumb').classList.toggle('hidden', !(ac.mode === 'set' && ac.set));

  if (ac.mode === 'set' && !ac.set) {
    if (!ac.sets) {
      box.innerHTML = '<div class="empty">Loading sets…</div>';
      return;
    }
    const list = ac.sets
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => !q || `${s.name} ${s.series}`.toLowerCase().includes(q));
    box.innerHTML = list.length
      ? `<div class="ac-set-grid">${list.map(({ s, i }) => acSetTile(s, i)).join('')}</div>`
      : '<div class="empty">No sets match that search.</div>';
    return;
  }

  if (ac.mode === 'set') {
    const cards = ac.setCards
      .map((c, i) => ({ c, i }))
      .filter(({ c }) => !q || `${c.name} ${c.number}`.toLowerCase().includes(q));
    box.innerHTML = cards.length
      ? `<div class="ac-card-grid">${cards.map(({ c, i }) => acCardTile(c, ac.set.name, ac.set.symbol || '', i, false)).join('')}</div>`
      : `<div class="empty">${ac.setCards.length ? 'No cards match that filter.' : 'Loading cards…'}</div>`;
    return;
  }

  // Pokémon search
  if (q.length < 2) {
    box.innerHTML = '<div class="empty">Type at least 2 letters of a Pokémon name, e.g. Charizard.</div>';
    return;
  }
  box.innerHTML = ac.results.length
    ? `<div class="ac-card-grid">${ac.results.map((c, i) => acCardTile(c, c.setName, c.setSymbol, i)).join('')}</div>`
    : `<div class="empty">${ac.searching ? 'Searching…' : 'No cards found.'}</div>`;
}

async function acOpenSet(s) {
  ac.set = s;
  ac.setCards = [];
  $('#acSearch').value = '';
  $('#acSearch').placeholder = 'Filter this set by name or number';
  $('#acSetTitle').innerHTML = `${s.symbol ? `<img src="${esc(s.symbol)}" alt="">` : ''}<b>${esc(s.name)}</b><span class="muted small">${esc(s.series || '')}</span>`;
  acRenderResults();
  try {
    ac.setCards = await api(`/api/admin/sets/${encodeURIComponent(s.id)}/cards`);
    if (ac.set === s) acRenderResults();
  } catch (err) {
    if (ac.set !== s) return;
    $('#acResults').innerHTML = `<div class="notice error">${esc(err.message)} <button class="btn" type="button" id="acRetry" style="margin-left:8px;height:30px">Try Again</button></div>`;
    $('#acRetry').onclick = () => acOpenSet(s);
  }
}

function acBackToSets() {
  ac.set = null;
  $('#acSearch').value = '';
  $('#acSearch').placeholder = 'Search sets e.g. Base, Evolving Skies';
  acRenderResults();
}

function acSetMode(mode) {
  ac.mode = mode;
  $$('#acMode button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  $('#acSearch').value = '';
  $('#acSearch').placeholder =
    mode === 'pokemon' ? 'Search a Pokémon e.g. Charizard, Pikachu' : ac.set ? 'Filter this set by name or number' : 'Search sets e.g. Base, Evolving Skies';
  ac.results = [];
  acRenderResults();
  $('#acSearch').focus();
}

function acScheduleSearch() {
  clearTimeout(ac.searchTimer);
  const q = ($('#acSearch').value || '').trim();
  if (q.length < 2) {
    ac.results = [];
    ac.searching = false;
    acRenderResults();
    return;
  }
  ac.searching = true;
  acRenderResults();
  ac.searchTimer = setTimeout(async () => {
    const token = ++ac.searchToken;
    try {
      const hits = await api(`/api/admin/cards/search?q=${encodeURIComponent(q)}`);
      if (token !== ac.searchToken) return;
      ac.results = hits;
    } catch (err) {
      if (token !== ac.searchToken) return;
      ac.results = [];
      toast(err.message, true);
    }
    ac.searching = false;
    acRenderResults();
  }, 350);
}

/** Adds one copy of a card (or bumps its qty if that exact print is already in the tray). */
function acAdd(card, setName, setSymbol, variantIndex) {
  const variants = card.variants && card.variants.length ? card.variants : [{ variant: 'Normal', marketPrice: null }];
  const v = variants[variantIndex] || variants[0];
  const variant = VARIANT_OPTIONS.includes(v.variant) ? v.variant : 'Normal';
  const key = acKey(setName, card.number, variant);
  // Matched on the line's current print, which the tray dropdown can change after adding.
  const existing = ac.tray.find((t) => t.setName === setName && t.number === card.number && t.variant === variant);
  if (existing) existing.qty += 1;
  else {
    ac.tray.unshift({
      key,
      name: card.name,
      setName,
      setSymbol,
      number: card.number,
      image: card.image,
      artist: card.artist || '',
      variant,
      marketPrice: v.marketPrice,
      condition: $('#acDefaultCondition').value,
      status: $('#acDefaultStatus').value,
      qty: 1,
      price: '',
    });
  }
  acRenderTray();
  acRenderResults();
}

function acTrayItem(t, i) {
  return `<div class="ac-item" data-ac-item="${i}">
    <img src="${esc(t.image || LOGO)}" alt="" onerror="this.onerror=null;this.src='${LOGO}'">
    <div class="ac-item-main">
      <div class="ac-item-top">
        <div><b>${esc(t.name)}</b><span class="small muted">${esc(t.setName)} · #${esc(t.number)}</span></div>
        <button class="ac-remove" type="button" data-ac-remove="${i}" aria-label="Remove ${esc(t.name)}">&times;</button>
      </div>
      <div class="ac-item-fields">
        <select data-ac-field="variant" aria-label="Variant">${VARIANT_OPTIONS.map((v) => `<option${v === t.variant ? ' selected' : ''}>${v}</option>`).join('')}</select>
        <select data-ac-field="condition" aria-label="Condition">${['NM', 'LP', 'MP', 'HP'].map((c) => `<option${c === t.condition ? ' selected' : ''}>${c}</option>`).join('')}</select>
        <input data-ac-field="qty" type="number" min="1" value="${t.qty}" aria-label="Quantity" title="Quantity">
        <div class="ac-price"><span>$</span><input data-ac-field="price" type="number" min="0" step="0.01" value="${esc(t.price)}" placeholder="Price" aria-label="Price"></div>
      </div>
      ${t.marketPrice != null ? `<div class="ac-mkt small muted">Market US$${t.marketPrice.toFixed(2)}</div>` : ''}
    </div>
  </div>`;
}

function acRenderTray() {
  const n = ac.tray.reduce((sum, t) => sum + (t.qty || 0), 0);
  $('#acCount').textContent = n;
  $('#acTray').innerHTML = ac.tray.length
    ? ac.tray.map(acTrayItem).join('')
    : '<div class="ac-tray-empty">Click a card on the left to add it here.</div>';
  const priced = ac.tray.every((t) => t.price !== '' && Number(t.price) >= 0);
  const value = ac.tray.reduce((sum, t) => sum + (Number(t.price) || 0) * (t.qty || 0), 0);
  $('#acTotal').textContent = ac.tray.length ? `${n} card${n === 1 ? '' : 's'} · ${money(value)} total` : '';
  $('#acCommit').disabled = !ac.tray.length;
  $('#acCommit').textContent = ac.tray.length ? `Add ${n} Card${n === 1 ? '' : 's'}` : 'Add Cards';
  $('#acCommit').dataset.unpriced = priced ? '' : '1';
}

async function acCommit() {
  const errorBox = $('#acError');
  errorBox.classList.add('hidden');
  const missing = ac.tray.filter((t) => t.price === '' || !(Number(t.price) >= 0));
  if (missing.length) {
    errorBox.textContent = `Set a price for ${missing.length === 1 ? `"${missing[0].name}"` : `${missing.length} cards`} first.`;
    errorBox.classList.remove('hidden');
    return;
  }
  const button = $('#acCommit');
  button.disabled = true;
  button.textContent = 'Adding…';
  try {
    const res = await postNewCards('/api/admin/products/bulk-cards', {
      cards: ac.tray.map((t) => ({
        name: t.name,
        setName: t.setName,
        setSymbol: t.setSymbol,
        number: t.number,
        image: t.image,
        artist: t.artist,
        variant: t.variant,
        condition: t.condition,
        qty: t.qty,
        price: Number(t.price),
        status: t.status,
      })),
    });
    if (!res) {
      errorBox.textContent = 'Nothing added. Existing listings were left as they were. Adjust the prices in the tray, or add again to update them.';
      errorBox.classList.remove('hidden');
      return;
    }
    ac.tray = [];
    acRenderTray();
    closeModals();
    await Promise.all([loadProducts(), loadStats()]);
    toast(`Added ${res.imported} card${res.imported === 1 ? '' : 's'}${res.merged ? ` (${res.merged} merged into existing listings)` : ''}`);
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.classList.remove('hidden');
  } finally {
    acRenderTray();
  }
}

async function openAddCards() {
  $('#acError').classList.add('hidden');
  openModal('#addCardsModal');
  acRenderTray();
  acRenderResults();
  $('#acSearch').focus();
  if (!ac.sets) {
    try {
      ac.sets = await api('/api/admin/sets');
      acRenderResults();
    } catch (err) {
      $('#acResults').innerHTML = `<div class="notice error">${esc(err.message)}</div>`;
    }
  }
}

$('#openAddCards').onclick = openAddCards;
$$('#acMode button').forEach((b) => (b.onclick = () => acSetMode(b.dataset.mode)));
$('#acBack').onclick = acBackToSets;
$('#acSearch').oninput = () => (ac.mode === 'pokemon' ? acScheduleSearch() : acRenderResults());
$('#acClear').onclick = async () => {
  if (ac.tray.length && !(await ask({ title: 'Remove every card from the list?', ok: 'Remove All', danger: true }))) return;
  ac.tray = [];
  acRenderTray();
  acRenderResults();
};
$('#acCommit').onclick = acCommit;

$('#acResults').addEventListener('click', (e) => {
  const setBtn = e.target.closest('[data-ac-set]');
  if (setBtn) return acOpenSet(ac.sets[Number(setBtn.dataset.acSet)]);
  const add = e.target.closest('[data-ac-add]');
  if (!add) return;
  const i = Number(add.dataset.acAdd);
  const vi = Number(add.dataset.acVariant);
  if (ac.mode === 'set') acAdd(ac.setCards[i], ac.set.name, ac.set.symbol || '', vi);
  else acAdd(ac.results[i], ac.results[i].setName, ac.results[i].setSymbol || '', vi);
});

// Tray edits write straight into ac.tray; only qty changes need a re-render (counts).
$('#acTray').addEventListener('input', (e) => {
  const field = e.target.dataset.acField;
  const item = e.target.closest('[data-ac-item]');
  if (!field || !item) return;
  const t = ac.tray[Number(item.dataset.acItem)];
  if (field === 'qty') t.qty = Math.max(1, Number.parseInt(e.target.value, 10) || 1);
  else t[field] = e.target.value;
  if (field === 'variant') t.key = acKey(t.setName, t.number, t.variant);
  const n = ac.tray.reduce((sum, x) => sum + (x.qty || 0), 0);
  const value = ac.tray.reduce((sum, x) => sum + (Number(x.price) || 0) * (x.qty || 0), 0);
  $('#acCount').textContent = n;
  $('#acTotal').textContent = `${n} card${n === 1 ? '' : 's'} · ${money(value)} total`;
  $('#acCommit').textContent = `Add ${n} Card${n === 1 ? '' : 's'}`;
});
$('#acTray').addEventListener('change', (e) => {
  if (e.target.dataset.acField === 'qty') acRenderResults();
});
$('#acTray').addEventListener('click', (e) => {
  const rm = e.target.closest('[data-ac-remove]');
  if (!rm) return;
  ac.tray.splice(Number(rm.dataset.acRemove), 1);
  acRenderTray();
  acRenderResults();
});

/* ------------------------------------------------------- Pokémon TCG API --- */

$('#apiSearch').onclick = async () => {
  const name = $('#apiName').value.trim();
  const set = $('#apiSet').value.trim();
  const number = $('#apiNumber').value.trim();

  if (!name && !number) return toast('Enter a card name or number.', true);

  $('#apiResults').innerHTML = '<div class="muted small">Searching…</div>';

  const parts = [];
  if (name) parts.push(`name:"${name}"`);
  if (set) parts.push(`set.name:"${set}"`);
  if (number) parts.push(`number:"${number}"`);

  try {
    const res = await fetch(
      'https://api.pokemontcg.io/v2/cards?pageSize=12&q=' + encodeURIComponent(parts.join(' '))
    );
    if (!res.ok) throw new Error(`API returned ${res.status}`);
    const json = await res.json();
    apiResultCache = json.data || [];

    $('#apiResults').innerHTML = apiResultCache.length
      ? apiResultCache
          .map(
            (c, i) => `<div class="api-card">
        <img src="${esc((c.images && (c.images.small || c.images.large)) || LOGO)}" alt="${esc(c.name)}">
        <div class="small" style="margin-top:6px"><b>${esc(c.name)}</b><br>${esc(
              (c.set && c.set.name) || ''
            )} &middot; ${esc(c.number || '')}</div>
        <button class="btn" data-api-index="${i}" type="button">Use Card</button>
      </div>`
          )
          .join('')
      : '<div class="muted small">No matches. Try fewer fields.</div>';

    $$('[data-api-index]').forEach((b) => {
      b.onclick = () => {
        const c = apiResultCache[Number(b.dataset.apiIndex)];
        if (!c) return;
        $('#productName').value = c.name || '';
        $('#productSet').value = (c.set && c.set.name) || '';
        $('#productNumber').value = c.number || '';
        $('#productImageUrl').value = (c.images && (c.images.large || c.images.small)) || '';
        $('#productArtist').value = c.artist || '';
        pendingUpload = null;
        $('#productImageFile').value = '';
        $('#productPreview').src = $('#productImageUrl').value || LOGO;
        toast('Card details filled in');
      };
    });
  } catch (err) {
    $('#apiResults').innerHTML = `<div class="muted small">Could not reach the Pok&eacute;mon TCG API (${esc(
      err.message
    )}). Paste an image URL or upload a photo instead.</div>`;
  }
};

/* ---------------------------------------------------------------- orders --- */

// Online shop orders only; claim sale orders (source 'claim') live on Claim Sales.
let orderFilter = 'open';
const shopOrders = () => orderCache.filter((o) => o.source !== 'claim');
const orderDone = (o) => o.status === 'mailed' || o.status === 'completed';
const ORDER_FILTERS = [
  ['open', 'Open', (o) => o.status !== 'cancelled' && !orderDone(o)],
  ['pay', 'Awaiting Payment', (o) => o.status === 'awaiting payment'],
  ['pack', 'To Pack', (o) => o.status === 'paid'],
  ['ship', 'To Ship', (o) => o.status === 'packed'],
  ['done', 'Archive', orderDone],
  ['cancelled', 'Cancelled', (o) => o.status === 'cancelled'],
  ['all', 'All', () => true],
  // Not a tab: the Pickups Ready tile.
  ['pickup', 'Pickups', (o) => o.delivery === 'Self-Pickup' && ['paid', 'packed'].includes(o.status), true],
];
const ORDER_SORTS = {
  newest: (a, b) => String(b.createdAt).localeCompare(String(a.createdAt)),
  oldest: (a, b) => String(a.createdAt).localeCompare(String(b.createdAt)),
  total: (a, b) => b.total - a.total,
};
const orderTest = (key) => (ORDER_FILTERS.find((f) => f[0] === key) || ORDER_FILTERS[0])[2];

async function loadOrders() {
  try {
    [orderCache, recentOrderCache] = await Promise.all([api('/api/admin/orders'), api('/api/admin/orders/recent')]);
    renderOrders();
    renderRecentOrders();
  } catch (err) {
    toast(err.message, true);
  }
}

/** Everything except the status tab: search and date range. */
function searchedOrders() {
  const q = ($('#orderSearch').value || '').trim().toLowerCase();
  const from = $('#orderFrom').value;
  const to = $('#orderTo').value;
  return shopOrders().filter((o) => {
    if (q && !`${o.id} ${o.buyer} ${o.telegram} ${o.email} ${o.items.map((i) => i.name).join(' ')}`.toLowerCase().includes(q)) return false;
    // The date pickers are in local time; created_at is UTC.
    const day = localDay(o.createdAt);
    if (from && day < from) return false;
    if (to && day > to) return false;
    return true;
  });
}

/** created_at ("2026-11-29 01:15:00", UTC) as a Date. */
function placedDate(createdAt) {
  return new Date(String(createdAt || '').replace(' ', 'T') + 'Z');
}

/** created_at as a local "YYYY-MM-DD", to compare with <input type="date"> values. */
function localDay(createdAt) {
  const d = placedDate(createdAt);
  if (isNaN(d)) return String(createdAt || '').slice(0, 10);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function placedLabel(createdAt) {
  const d = placedDate(createdAt);
  if (isNaN(d)) return createdAt || '';
  return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

function orderRow(o) {
  const paid = ['paid', 'packed', 'mailed', 'completed'].includes(o.status);
  const packed = ['packed', 'mailed', 'completed'].includes(o.status);
  const shipped = orderDone(o);
  const cancelled = o.status === 'cancelled';
  const pickup = o.delivery === 'Self-Pickup';
  const user = String(o.telegram || '').replace(/^@/, '');
  const alertBad = o.notifyState === 'failed' || o.notifyState === 'pending';
  // data-label shows the tick's name above it in the phone layout (admin.css).
  const tick = (field, on, label, disabled) =>
    `<td class="c" data-label="${label}"><input type="checkbox" class="tick" data-otick="${field}"${on ? ' checked' : ''}${disabled ? ' disabled' : ''} aria-label="${label}"></td>`;
  const thumbs = o.items
    .slice(0, 3)
    .map((i) => `<img src="${esc(i.image || LOGO)}" alt="" onerror="this.onerror=null;this.src='${LOGO}'">`)
    .join('');
  return `<tr class="trk-row${cancelled ? ' cancelled' : ''}" data-shop-order="${esc(o.id)}">
    <td><b class="trk-sale">${esc(o.id)}</b><div class="small muted">${esc(placedLabel(o.createdAt))}</div>
      ${cancelled ? '<span class="status order-cancelled">Cancelled</span>' : ''}</td>
    <td>
      <div class="trk-buyer">
        <span class="bill-avatar">${esc((o.buyer || '?').charAt(0))}</span>
        <div><b>${esc(o.buyer)}</b><span class="small muted">${
          user ? `<a href="https://t.me/${esc(encodeURIComponent(user))}" target="_blank" rel="noopener">@${esc(user)}</a>` : esc(o.email || 'No contact')
        }</span></div>
      </div>
    </td>
    <td><div class="ord-items"><span class="ord-thumbs">${thumbs}</span><span class="small">${esc(o.items.map((i) => i.name).join(', '))}</span></div>
      <div class="small muted">${o.items.length} card${o.items.length === 1 ? '' : 's'}${o.promoCode ? ` · code ${esc(o.promoCode)}` : ''}${o.creditUsed ? ` · ${money(o.creditUsed)} credit` : ''}</div></td>
    <td class="r"><b>${money(o.total)}</b>${o.fee ? `<div class="small muted" title="Includes ${money(o.fee)} mailing">incl. mailing</div>` : ''}</td>
    <td><span class="ord-delivery">${pickup ? 'Pickup' : 'Mail'}</span>${
      o.pickupLabel ? `<div class="small muted trk-collect" title="${esc(o.pickupLabel)}">📍 ${esc(shortShowLabel(o.pickupLabel))}</div>` : ''
    }${trackingLinkHtml(o)}${
      alertBad ? `<div class="small" style="color:var(--red-ink)">Telegram alert ${esc(o.notifyState)}</div>` : ''
    }</td>
    ${tick('paid', paid, 'Paid', cancelled || packed)}
    ${tick('packed', packed, 'Packed', cancelled || !paid || shipped)}
    ${tick('shipped', shipped, pickup ? 'Collected' : 'Shipped', cancelled || !packed)}
    <td class="r"><div class="row-actions" style="justify-content:flex-end">
      ${alertBad ? `<button data-resend="${esc(o.id)}" title="Send the Telegram alert again">Resend</button>` : ''}
      ${cancelled ? `<button data-restore-order="${esc(o.id)}" title="Reopen this order if its cards are still available">Restore</button>` : ''}
      <button data-view-order="${esc(o.id)}">View</button>
    </div></td>
  </tr>`;
}

function renderOrders() {
  const pool = searchedOrders();
  const all = shopOrders().filter((o) => o.status !== 'cancelled');
  const owing = all.filter(orderTest('pay'));
  const pickupsReady = all.filter((o) => o.delivery === 'Self-Pickup' && ['paid', 'packed'].includes(o.status));
  const stat = (key, label, value, note) =>
    `<button class="stat stat-btn${orderFilter === key ? ' on' : ''}" type="button" data-ofilter="${key}"><span>${label}</span><strong>${value}</strong>${note ? `<em>${note}</em>` : ''}</button>`;
  $('#orderStats').innerHTML = [
    stat('pay', 'Awaiting Payment', money(owing.reduce((s, o) => s + o.total, 0)), `${owing.length} order${owing.length === 1 ? '' : 's'}`),
    stat('pack', 'To Pack', all.filter(orderTest('pack')).length, 'paid orders'),
    stat('ship', 'To Ship', all.filter(orderTest('ship')).length, 'packed orders'),
    stat('pickup', 'Pickups Ready', pickupsReady.length, 'paid self-pickups'),
    stat('done', 'Shipped', all.filter(orderDone).length, 'all time'),
  ].join('');

  $('#orderFilter').innerHTML = ORDER_FILTERS.filter((f) => !f[3]).map(
    ([key, label, test]) =>
      `<button type="button" data-ofilter="${key}" class="${orderFilter === key ? 'active' : ''}">${label} <span>${pool.filter(test).length}</span></button>`
  ).join('');

  const list = pool.filter(orderTest(orderFilter)).sort(ORDER_SORTS[$('#orderSort').value] || ORDER_SORTS.newest);
  const totalPages = Math.max(1, Math.ceil(list.length / ORDERS_PAGE_SIZE));
  if (ordersPage > totalPages) ordersPage = totalPages;
  const pageItems = list.slice((ordersPage - 1) * ORDERS_PAGE_SIZE, ordersPage * ORDERS_PAGE_SIZE);

  $('#ordersBody').innerHTML = pageItems.length
    ? pageItems.map(orderRow).join('')
    : `<tr><td colspan="9"><div class="empty">${
        shopOrders().length
          ? orderFilter === 'done'
            ? 'Shipped and collected orders are archived here.'
            : 'Nothing here. Try another tab, or look in Archive.'
          : 'No online shop orders yet.'
      }</div></td></tr>`;

  renderPager($('#ordersPagination'), ordersPage, totalPages, (page) => {
    ordersPage = page;
    renderOrders();
  });
}

$('#orderStats').addEventListener('click', (e) => {
  const b = e.target.closest('[data-ofilter]');
  if (!b) return;
  orderFilter = orderFilter === b.dataset.ofilter ? 'open' : b.dataset.ofilter;
  ordersPage = 1;
  renderOrders();
});
$('#orderFilter').addEventListener('click', (e) => {
  const b = e.target.closest('[data-ofilter]');
  if (!b) return;
  orderFilter = b.dataset.ofilter;
  ordersPage = 1;
  renderOrders();
});
$('#ordersBody').addEventListener('click', (e) => {
  const view = e.target.closest('[data-view-order]');
  if (view) return openOrder(view.dataset.viewOrder);
  const resend = e.target.closest('[data-resend]');
  if (resend) return resendNotification(resend.dataset.resend);
  const restore = e.target.closest('[data-restore-order]');
  if (restore) return openRestore(restore.dataset.restoreOrder);
});
$('#ordersBody').addEventListener('change', async (e) => {
  const tick = e.target.dataset.otick;
  const row = e.target.closest('[data-shop-order]');
  if (!tick || !row) return;
  const on = e.target.checked;
  const status = { paid: on ? 'paid' : 'awaiting payment', packed: on ? 'packed' : 'paid', shipped: on ? 'mailed' : 'packed' }[tick];
  const o = orderCache.find((x) => x.id === row.dataset.shopOrder);
  if (status === 'mailed' && o && o.delivery !== 'Self-Pickup') {
    const trackingNumber = await askMailed(o);
    if (trackingNumber === null) return renderOrders(); // closed: leave it unshipped
    return advanceOrder(o.id, 'mailed', { quiet: true, trackingNumber });
  }
  advanceOrder(row.dataset.shopOrder, status, { quiet: true });
});
// Links that jump to another admin page, including ones rendered later (status boxes).
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-goto]');
  if (!a) return;
  e.preventDefault();
  showTab(a.dataset.goto);
});

/** Only cancelled/completed orders are safe to delete — stock is already settled either way. */
function isDeletableOrder(o) {
  return o.status === 'cancelled' || o.status === 'completed';
}

async function removeOrder(id) {
  const o = orderCache.find((x) => x.id === id);
  if (!o) return;
  if (!(await ask({ title: `Delete order ${o.id}?`, body: 'This cannot be undone.', ok: 'Delete Order', danger: true }))) return;
  try {
    await api(`/api/admin/orders/${encodeURIComponent(id)}`, { method: 'DELETE' });
    closeModals();
    await Promise.all([loadOrders(), loadStats()]);
    toast('Order deleted');
  } catch (err) {
    toast(err.message, true);
  }
}

async function advanceOrder(id, explicitStatus, { quiet = false, restockShipped = false, trackingNumber = '' } = {}) {
  try {
    const body = explicitStatus ? { status: explicitStatus } : {};
    if (restockShipped) body.restockShipped = true;
    if (trackingNumber) body.trackingNumber = trackingNumber;
    await api(`/api/admin/orders/${encodeURIComponent(id)}/status`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    await Promise.all([loadOrders(), loadProducts(), loadStats()]);
    if (!quiet) {
      closeModals();
      toast('Order updated');
    }
  } catch (err) {
    toast(err.message, true);
    renderOrders();
  }
}

async function cancelOrder(id) {
  const o = orderCache.find((x) => x.id === id);
  if (o && orderDone(o)) {
    // The cards have gone out. Putting them back on sale is only right if the parcel
    // came back, so this needs more than a single click on OK.
    const sure = await ask({
      title: `Order ${o.id} has already been ${o.status === 'completed' ? 'completed' : 'shipped'}`,
      body:
        'Cancelling puts its cards back on sale on the storefront. Only do this if the cards came back to you ' +
        '(e.g. a returned parcel), or they could be sold twice.\n\nType RESTOCK to cancel and restock anyway.',
      typed: 'RESTOCK',
      ok: 'Cancel and Restock',
      cancel: 'Keep Order',
      danger: true,
    });
    if (!sure) return;
    await advanceOrder(id, 'cancelled', { restockShipped: true });
    return;
  }
  if (!(await ask({ title: 'Cancel this order?', body: 'Its cards go back on sale on the storefront.', ok: 'Cancel Order', cancel: 'Keep Order', danger: true }))) return;
  await advanceOrder(id, 'cancelled');
}

async function resendNotification(id) {
  try {
    await api(`/api/admin/orders/${encodeURIComponent(id)}/notify`, { method: 'POST' });
    await loadOrders();
    toast('Telegram notification sent');
  } catch (err) {
    toast('Telegram: ' + err.message, true);
  }
}

/* ------------------------------------------------------- tracking numbers --- */

/** A small tracking link for an order's row, or '' when it has no tracking number. */
function trackingLinkHtml(o) {
  if (!o.trackingNumber) return '';
  return `<div class="small trk-tracking-link"><a href="${esc(o.trackingUrl)}" target="_blank" rel="noopener" title="Track on SingPost">${esc(o.trackingNumber)}</a></div>`;
}

/** What happens to the tracking number, for the hint under its field. */
function trackingHint(o) {
  if (o.telegramLinked && buyerUpdatesOn) {
    return orderDone(o)
      ? 'Saving a new number sends it to the buyer on Telegram.'
      : 'The buyer gets it on Telegram when the order is marked mailed.';
  }
  return o.telegramLinked
    ? 'Buyer messages are off in Settings, so send it to the buyer yourself.'
    : "This buyer can't be messaged by the bot, so send it to them yourself.";
}

/** The tracking number field (with Save and Track) used on the order and tracker details. */
function trackingFieldHtml(o, inputId) {
  return `<label for="${esc(inputId)}">SingPost Tracking Number</label>
    <div class="tracking-row">
      <input id="${esc(inputId)}" data-tracking value="${esc(o.trackingNumber || '')}" placeholder="e.g. RR123456789SG" autocomplete="off" spellcheck="false">
      <button class="btn" type="button" data-save-tracking>Save</button>
      ${o.trackingUrl ? `<a class="btn" href="${esc(o.trackingUrl)}" target="_blank" rel="noopener">Track</a>` : ''}
    </div>
    <div class="field-hint">${esc(trackingHint(o))}</div>`;
}

/**
 * Asks for the tracking number when an order is marked mailed. Leaving it empty is fine
 * (it can be added on the order later). Resolves to the number ('' for none), or null
 * when the box is closed without marking the order mailed.
 */
function askMailed(o) {
  if (mailPrompt) closeModals();
  $('#mailModalOrder').textContent = `${o.id} · ${o.buyer}`;
  $('#mailTracking').value = o.trackingNumber || '';
  $('#mailModalHint').textContent =
    o.telegramLinked && buyerUpdatesOn
      ? 'The buyer gets a Telegram message that their order is on its way, with this tracking link.'
      : 'You can also add it to the order later.';
  return new Promise((resolve) => {
    openModal('#mailModal');
    mailPrompt = resolve;
    $('#mailTracking').focus();
  });
}

$('#mailConfirm').onclick = () => {
  const answer = mailPrompt;
  const value = $('#mailTracking').value.trim();
  mailPrompt = null;
  closeModals();
  if (answer) answer(value);
};
$('#mailTracking').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    $('#mailConfirm').click();
  }
});

/** Saves the shop order's tracking number from the order details. */
async function saveOrderTracking(o, button) {
  const input = $('#orderTracking');
  button.disabled = true;
  try {
    const updated = await api(`/api/admin/orders/${encodeURIComponent(o.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ trackingNumber: input.value.trim() }),
    });
    orderCache = orderCache.map((x) => (x.id === updated.id ? updated : x));
    renderOrders();
    $('#orderTrackingBox').innerHTML = trackingFieldHtml(updated, 'orderTracking');
    wireOrderTracking(updated);
    toast(updated.trackingNumber ? 'Tracking number saved' : 'Tracking number removed');
  } catch (err) {
    toast(err.message, true);
    button.disabled = false;
  }
}

function wireOrderTracking(o) {
  const box = $('#orderTrackingBox');
  if (!box) return;
  const save = box.querySelector('[data-save-tracking]');
  save.onclick = () => saveOrderTracking(o, save);
  box.querySelector('[data-tracking]').onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      save.click();
    }
  };
}

function openOrder(id) {
  const o = orderCache.find((x) => x.id === id);
  if (!o) return;
  const pickup = o.delivery === 'Self-Pickup';
  // A packed mail order's next step is mailing it, with the tracking number from below.
  const mailNext = o.status === 'packed' && !pickup;

  const placed = placedDate(o.createdAt);
  $('#orderModalId').textContent = `${o.id} · ${
    isNaN(placed)
      ? o.createdAt || ''
      : placed.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })
  }`;
  $('#orderDetail').innerHTML = `
    <div class="order-detail-grid">
      <div><label>Buyer</label><div>${esc(o.buyer)}</div></div>
      <div><label>Telegram</label><div>${esc(o.telegram || '—')}</div></div>
      <div><label>Email</label><div>${esc(o.email || '—')}</div></div>
      <div><label>Phone</label><div>${esc(o.phone || '—')}</div></div>
      <div><label>Delivery</label><div>${esc(o.delivery)}${o.pickupLabel ? `<div class="small muted">📍 ${esc(o.pickupLabel)}</div>` : ''}</div></div>
      <div><label>Status</label><div><span class="status order-${slug(o.status)}">${esc(o.status)}</span></div></div>
      <div><label>Telegram Notification</label><div>
        <span class="status notify-${slug(o.notifyState)}">${esc(o.notifyState)}</span>
        ${o.notifyError ? `<div class="small muted" style="margin-top:6px">${esc(o.notifyError)}</div>` : ''}
      </div></div>
      <div class="full"><label>Address / Note</label><div style="white-space:pre-wrap">${esc(o.address || '—')}</div></div>
      ${pickup || o.status === 'cancelled' ? '' : `<div class="full" id="orderTrackingBox">${trackingFieldHtml(o, 'orderTracking')}</div>`}
      <div class="full order-items">
        ${o.items
          .map((i) => {
            const tag = i.variant && i.variant !== 'Normal' ? `${i.condition}, ${i.variant}` : i.condition;
            const detail = [i.set, i.number].filter(Boolean).map(esc).join(' &middot; ');
            return `<div class="order-line">
              <img src="${esc(i.image || LOGO)}" alt="" onerror="this.onerror=null;this.src='${LOGO}'">
              <div class="order-line-info">
                <div class="order-line-name">${esc(i.name)}</div>
                <div class="small muted">${detail ? detail + ' &middot; ' : ''}${esc(tag)}</div>
              </div>
              <b>${money(i.price)}</b>
            </div>`;
          })
          .join('')}
        ${
          o.discount
            ? `<div class="summary"><span>Discount (${esc(o.promoCode)})</span><span>&minus;${money(o.discount)}</span></div>`
            : ''
        }
        ${o.creditUsed ? `<div class="summary"><span>Store credit</span><span>&minus;${money(o.creditUsed)}</span></div>` : ''}
        <div class="summary"><span>${esc(o.delivery)}</span><span>${money(o.fee)}</span></div>
        <div class="summary total"><span>Total</span><span>${money(o.total)}</span></div>
      </div>
    </div>
    <div class="actions" style="margin-top:16px;flex-wrap:wrap">
      <button class="btn" id="orderResend" type="button">Resend Telegram</button>
      ${
        o.status === 'cancelled'
          ? '<button class="btn primary" id="orderRestore" type="button">Restore Order</button>'
          : `<button class="btn danger" id="orderCancel" type="button">${orderDone(o) ? 'Cancel &amp; Restock (Returned)' : 'Cancel &amp; Restock'}</button>`
      }
      <button class="btn primary" id="orderAdvance" type="button">${mailNext ? 'Mark Mailed' : 'Advance Status'}</button>
      <button class="btn danger" id="orderDelete" type="button">Delete Order</button>
    </div>
    ${
      orderDone(o)
        ? '<div class="small muted" style="margin-top:8px">This order has gone out. Only cancel and restock it if the cards came back to you; you will be asked to type RESTOCK.</div>'
        : ''
    }`;

  $('#orderResend').onclick = () => resendNotification(o.id);
  if ($('#orderCancel')) $('#orderCancel').onclick = () => cancelOrder(o.id);
  if ($('#orderRestore')) $('#orderRestore').onclick = () => openRestore(o.id);
  $('#orderAdvance').onclick = () =>
    mailNext
      ? advanceOrder(o.id, 'mailed', { trackingNumber: (($('#orderTracking') || {}).value || '').trim() })
      : advanceOrder(o.id);
  wireOrderTracking(o);
  $('#orderDelete').onclick = () => removeOrder(o.id);
  $('#orderAdvance').disabled = o.status === 'completed' || o.status === 'cancelled';
  $('#orderDelete').disabled = !isDeletableOrder(o);
  $('#orderDelete').title = isDeletableOrder(o) ? '' : 'Cancel the order first to release its stock, then delete.';

  openModal('#orderModal');
}

/* ------------------------------------------------------- restore an order --- */

// Reopens a cancelled order (shop or claim sale). The server re-checks every card and
// takes it off sale again; this window shows the seller what will come back first.
let restoreBusy = false;

async function openRestore(id) {
  closeModals();
  $('#restoreModalOrder').textContent = id;
  $('#restoreBody').innerHTML = '<div class="small muted">Checking which cards are still available…</div>';
  openModal('#restoreModal');
  try {
    const preview = await api(`/api/admin/orders/${encodeURIComponent(id)}/restore-preview`);
    renderRestore(preview);
  } catch (err) {
    $('#restoreBody').innerHTML = `<div class="notice error">${esc(err.message)}</div>`;
  }
}

function renderRestore(p, message = '') {
  const claim = p.source === 'claim';
  const total = p.items.length;
  const gone = p.unavailableCount;
  const after = p.withoutUnavailable;
  const minutes = Number(p.reservationMinutes) || 0;
  $('#restoreModalOrder').textContent = `${p.id} · ${total} card${total === 1 ? '' : 's'} · ${money(p.current.total)}`;

  const lines = p.items
    .map(
      (i) => `<li class="restore-line${i.available ? '' : ' gone'}">
        <span class="restore-mark" aria-hidden="true">${i.available ? '✓' : '✗'}</span>
        <span class="restore-info"><b>${esc(i.name)}</b><span class="small muted">${
          [i.set, i.number ? `#${i.number}` : '', i.condition, i.variant && i.variant !== 'Normal' ? i.variant : '']
            .filter(Boolean)
            .map(esc)
            .join(' · ')
        }</span>${i.available ? '' : `<span class="restore-why">${esc(i.reason)}</span>`}</span>
        <b class="restore-price">${money(i.price)}</b>
        <span class="sr-only">${i.available ? 'Available' : 'Not available'}</span>
      </li>`
    )
    .join('');

  const headline = !p.canRestore
    ? `<div class="notice error">${esc(p.blocked)}</div>`
    : gone
      ? `<div class="notice warn"><b>${p.availableCount} of ${total} cards are still available.</b> ${gone === 1 ? 'One card has' : `${gone} cards have`} gone since this order was cancelled. You can restore the order without ${gone === 1 ? 'it' : 'them'}.</div>`
      : `<div class="notice"><b>All ${total === 1 ? '' : `${total} `}card${total === 1 ? ' is' : 's are'} still available.</b> Restoring takes ${total === 1 ? 'it' : 'them'} off sale again for this buyer.</div>`;

  const money2 = after
    ? `<div class="restore-totals">
        <div class="summary"><span>Was</span><span>${money(p.current.total)}</span></div>
        <div class="summary total"><span>New total without ${gone === 1 ? 'that card' : `those ${gone} cards`}</span><span>${money(after.total)}</span></div>
        ${after.discount ? `<div class="small muted">Includes ${money(after.discount)} off${p.current.promoCode ? ` (${esc(p.current.promoCode)})` : ''}, worked out again.</div>` : ''}
        ${after.belowMinimum ? `<div class="small" style="color:var(--red-ink)">Below your ${money(after.minimum)} minimum order. You can still restore it.</div>` : ''}
      </div>`
    : '';

  const holdNote = claim
    ? 'It goes back on the Claim Sales page as unpaid.'
    : minutes > 0
      ? `The cards are held for a fresh ${minutes} minutes from now, then released if it isn't marked paid.`
      : 'The cards stay held until you mark it paid or cancel it.';

  const choice = p.canRestore
    ? `<fieldset class="restore-choice">
        <legend>Has the buyer paid?</legend>
        <label class="restore-opt"><input type="radio" name="restoreStatus" value="awaiting payment" checked>
          <span><b>Not yet</b><span class="small muted">${holdNote}</span></span></label>
        <label class="restore-opt"><input type="radio" name="restoreStatus" value="paid">
          <span><b>Yes, already paid</b><span class="small muted">Restored straight to Paid, ready to pack.</span></span></label>
      </fieldset>
      <div class="small muted" style="margin-top:8px">${
        p.telegramLinked ? 'The buyer gets a Telegram message that their order is back on.' : "The buyer didn't log in with Telegram, so message them yourself."
      }</div>`
    : '';

  $('#restoreBody').innerHTML = `
    ${message ? `<div class="notice error" style="margin-bottom:12px">${esc(message)}</div>` : ''}
    ${headline}
    <ul class="restore-list">${lines}</ul>
    ${money2}
    ${choice}
    <div class="actions" style="justify-content:flex-end;margin-top:16px;flex-wrap:wrap">
      <button class="btn modal-close" type="button">${p.canRestore ? 'Cancel' : 'Close'}</button>
      ${
        p.canRestore
          ? `<button class="btn primary" id="restoreConfirm" type="button">${
              gone ? `Restore Without ${gone === 1 ? 'That Card' : `${gone} Cards`}` : 'Restore Order'
            }</button>`
          : ''
      }
    </div>`;

  $$('#restoreBody .modal-close').forEach((b) => (b.onclick = closeModals));
  const confirmBtn = $('#restoreConfirm');
  if (confirmBtn) confirmBtn.onclick = () => submitRestore(p);
  trapFocus($('#restoreModal'));
}

async function submitRestore(p) {
  if (restoreBusy) return;
  const picked = $('#restoreBody input[name="restoreStatus"]:checked');
  const status = picked ? picked.value : 'awaiting payment';
  const btn = $('#restoreConfirm');
  restoreBusy = true;
  btn.disabled = true;
  btn.textContent = 'Restoring…';
  try {
    const res = await api(`/api/admin/orders/${encodeURIComponent(p.id)}/restore`, {
      method: 'POST',
      body: JSON.stringify({ status, dropUnavailable: p.unavailableCount > 0 }),
    });
    closeModals();
    const dropped = (res.dropped || []).length;
    toast(
      `${p.id} restored as ${status === 'paid' ? 'paid' : 'awaiting payment'}` +
        (dropped ? `, without ${dropped} unavailable card${dropped === 1 ? '' : 's'}` : '')
    );
    const reloads = [loadOrders(), loadStats()];
    if (p.source === 'claim') reloads.push(loadClaimTracker());
    await Promise.all(reloads);
  } catch (err) {
    // Something changed since the preview (e.g. a card sold just now): show the new state.
    if (err.data && err.data.preview) renderRestore(err.data.preview, err.message);
    else {
      toast(err.message, true);
      btn.disabled = false;
      btn.textContent = 'Try Again';
    }
  } finally {
    restoreBusy = false;
  }
}

/* --------------------------------------------------------------- reviews --- */

let reviewCache = [];
const starsText = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);

async function loadReviews() {
  try {
    reviewCache = await api('/api/admin/reviews');
    renderReviewRows();
  } catch (err) {
    toast(err.message, true);
  }
}

function renderReviewRows() {
  $('#reviewsBody').innerHTML = reviewCache.length
    ? reviewCache
        .map(
          (r) => `<tr>
            <td>${esc(r.name)}</td>
            <td style="color:var(--gold);white-space:nowrap">${starsText(r.rating)}</td>
            <td>${esc(r.body)}</td>
            <td><div class="row-actions">
              <button data-edit-review="${esc(r.id)}">Edit</button>
              <button data-delete-review="${esc(r.id)}">Delete</button>
            </div></td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="4" class="muted">No reviews yet. Add one and it appears on the storefront.</td></tr>';

  $$('[data-edit-review]').forEach((b) => (b.onclick = () => openReviewModal(b.dataset.editReview)));
  $$('[data-delete-review]').forEach((b) => (b.onclick = () => removeReview(b.dataset.deleteReview)));
}

function openReviewModal(id) {
  const r = id ? reviewCache.find((x) => x.id === id) : null;
  if (id && !r) return;
  $('#reviewError').classList.add('hidden');
  $('#reviewModalTitle').textContent = r ? 'Edit Review' : 'Add Review';
  $('#reviewId').value = r ? r.id : '';
  $('#reviewName').value = r ? r.name : '';
  $('#reviewRating').value = String(r ? r.rating : 5);
  $('#reviewBody').value = r ? r.body : '';
  openModal('#reviewModal');
}

async function saveReview() {
  const button = $('#saveReview');
  const errorBox = $('#reviewError');
  errorBox.classList.add('hidden');
  button.disabled = true;
  button.textContent = 'Saving…';
  try {
    const id = $('#reviewId').value;
    const payload = {
      name: $('#reviewName').value.trim(),
      rating: Number($('#reviewRating').value),
      body: $('#reviewBody').value.trim(),
    };
    if (id) {
      await api(`/api/admin/reviews/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
    } else {
      await api('/api/admin/reviews', { method: 'POST', body: JSON.stringify(payload) });
    }
    closeModals();
    await loadReviews();
    toast('Review saved — storefront updated');
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.classList.remove('hidden');
  } finally {
    button.disabled = false;
    button.textContent = 'Save Review';
  }
}

async function removeReview(id) {
  const r = reviewCache.find((x) => x.id === id);
  if (!r) return;
  if (!(await ask({ title: `Remove ${r.name}'s review?`, body: 'It comes off the storefront.', ok: 'Remove', danger: true }))) return;
  try {
    await api(`/api/admin/reviews/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await loadReviews();
    toast('Review removed');
  } catch (err) {
    toast(err.message, true);
  }
}

$('#openReviewModal').onclick = () => openReviewModal();
$('#saveReview').onclick = saveReview;

/* ----------------------------------------------------------- trade shows --- */

let tradeShowCache = [];

async function loadTradeShows() {
  try {
    const [shows, collect] = await Promise.all([
      api('/api/admin/trade-shows'),
      api('/api/admin/collect-link').catch(() => null),
    ]);
    tradeShowCache = shows;
    renderTradeShowRows();
    renderCollectLink(collect);
    loadPickups();
  } catch (err) {
    toast(err.message, true);
  }
}

/* ------------------------------------------------------ show-day pickups --- */

let pickupData = null;

async function loadPickups(showId = $('#pickupShow').value) {
  try {
    pickupData = await api('/api/admin/pickups' + (showId ? `?show=${encodeURIComponent(showId)}` : ''));
    renderPickups();
  } catch (err) {
    toast(err.message, true);
  }
}

function renderPickups() {
  const d = pickupData;
  if (!d) return;
  $('#pickupPanel').classList.toggle('hidden', !d.shows.length);
  $('#pickupShow').innerHTML = d.shows
    .map((s) => {
      const [place, when] = s.label.split(' · ');
      const name = `${place.split(',')[0]} · ${when || ''}`;
      return `<option value="${esc(s.id)}"${s.id === d.show ? ' selected' : ''}>${esc(name)} (${s.orders - s.collected} to collect)</option>`;
    })
    .join('');
  const show = d.shows.find((s) => s.id === d.show);
  $('#pickupSub').textContent = show
    ? show.open
      ? `Buyers can still choose this show until ${show.closesLabel}. Tap Collected as you hand cards over.`
      : `Choices closed at ${show.closesLabel}, so this list is final. Tap Collected as you hand cards over.`
    : '';
  const q = $('#pickupSearch').value.trim().toLowerCase().replace(/^@/, '');
  const waitingOf = (b) => b.waiting || [];
  const isDone = (b) => b.orders.length > 0 && !waitingOf(b).length && b.orders.every((o) => o.collected);
  // Still to collect first, then buyers with nothing set aside; collected ones sink.
  const rank = (b) => (isDone(b) ? 2 : b.orders.length || waitingOf(b).length ? 0 : 1);
  const buyers = d.buyers
    .filter((b) =>
      !q || [b.buyer, b.telegram, ...b.orders.map((o) => o.id), ...waitingOf(b).map((o) => o.id)].some((v) => String(v || '').toLowerCase().replace(/^@/, '').includes(q))
    )
    .sort((a, b) => rank(a) - rank(b));
  const all = d.buyers.flatMap((b) => b.orders);
  const cards = all.reduce((n, o) => n + o.items.length, 0);
  const unpaid = all.filter((o) => o.status === 'awaiting payment');
  const done = d.buyers.filter(isDone).length;
  const notSetAside = d.buyers.filter((b) => waitingOf(b).length).length;
  const nothing = d.buyers.filter((b) => !b.orders.length && !waitingOf(b).length).length;
  $('#pickupSummary').innerHTML = d.buyers.length
    ? `<b>${d.buyers.length}</b> buyer${d.buyers.length === 1 ? '' : 's'} · <b>${cards}</b> card${cards === 1 ? '' : 's'} · <b>${done}</b> collected` +
      (unpaid.length ? ` · <span class="pk-due">${unpaid.length} unpaid (${money(unpaid.reduce((n, o) => n + o.total, 0))})</span>` : '') +
      (notSetAside ? ` · <span class="pk-due">${notSetAside} with bills not set aside yet</span>` : '') +
      (nothing ? ` · ${nothing} with nothing to collect` : '')
    : '';
  const user = (t) => String(t || '').replace(/^@/, '');
  $('#pickupList').innerHTML = !d.buyers.length
    ? '<div class="empty small muted">Nobody is collecting at this show yet.</div>'
    : !buyers.length
      ? '<div class="empty small muted">No match.</div>'
      : buyers
          .map((b) => {
            const has = b.orders.length > 0;
            const waiting = waitingOf(b);
            const collected = has && b.orders.every((o) => o.collected);
            const due = b.orders.filter((o) => o.status === 'awaiting payment').reduce((n, o) => n + o.total, 0);
            const status = !has
              ? waiting.length
                ? '<span class="pk-badge due">Not set aside</span>'
                : '<span class="pk-badge">Nothing to collect</span>'
              : collected
                ? '<span class="pk-badge ok">Collected</span>'
                : due
                  ? `<span class="pk-badge due">Unpaid ${money(due)}</span>`
                  : '<span class="pk-badge paid">Paid</span>';
            const statusWord = (o) =>
              o.status === 'awaiting payment' ? `unpaid ${money(o.total)}` : `${o.status}${o.fee > 0 ? `, ${money(o.fee)} mailing paid` : ''}`;
            const waitingHtml = waiting.length
              ? `<div class="pk-waiting">
                  <div class="small"><b>Not set aside for this show yet</b></div>
                  ${waiting
                    .map(
                      (o) => `<div class="pk-wait" data-wait="${esc(o.id)}">
                        <div class="small"><b>${esc(o.id)}</b>${o.source === 'claim' ? '' : ' (shop)'} · ${esc(o.delivery)} · ${esc(statusWord(o))}</div>
                        <ul class="pk-cards">${o.items.map((i) => `<li><span>${esc(i.label)}</span><span class="muted">${money(i.price)}</span></li>`).join('')}</ul>
                        <button type="button" class="btn small" data-move="${esc(o.id)}">Collect here</button>
                      </div>`
                    )
                    .join('')}
                </div>`
              : '';
            const note =
              !has && !waiting.length
                ? `<p class="small muted">Chose to collect here, but has no claims waiting. Anything they win before the show is set aside for it automatically.</p>`
                : '';
            return `<div class="pk-buyer${collected && !waiting.length ? ' done' : ''}" data-buyer="${esc(b.key)}">
              <div class="pk-head">
                <div><b>${esc(b.buyer || user(b.telegram) || 'Buyer')}</b>${
                  b.telegram ? ` <a href="https://t.me/${esc(encodeURIComponent(user(b.telegram)))}" target="_blank" rel="noopener">@${esc(user(b.telegram))}</a>` : ''
                }</div>
                ${status}
              </div>
              ${has ? `<ul class="pk-cards">${b.orders
                .map((o) => o.items.map((i) => `<li><span>${esc(i.label)}</span><span class="muted">${money(i.price)}</span></li>`).join(''))
                .join('')}</ul>` : ''}
              ${note}${waitingHtml}
              ${has ? `<div class="pk-foot">
                <span class="small muted">${b.orders.map((o) => `${esc(o.id)}${o.source === 'claim' ? '' : ' (shop)'}`).join(' · ')}</span>
                <button type="button" class="btn${collected ? '' : ' primary'}" data-collect="${collected ? 'undo' : 'yes'}">${collected ? 'Undo' : 'Collected'}</button>
              </div>` : ''}
            </div>`;
          })
          .join('');
}

$('#pickupShow').addEventListener('change', () => loadPickups());
$('#pickupSearch').addEventListener('input', renderPickups);
$('#pickupList').addEventListener('click', async (e) => {
  const move = e.target.closest('[data-move]');
  if (move) {
    const b = pickupData.buyers.find((x) => x.key === move.closest('[data-buyer]').dataset.buyer);
    const o = b && (b.waiting || []).find((x) => x.id === move.dataset.move);
    if (!o) return;
    const who = b.buyer || b.telegram || 'this buyer';
    const msg =
      o.status === 'awaiting payment'
        ? o.fee > 0 ? `Its ${money(o.fee)} mailing fee is removed.` : ''
        : o.fee > 0 ? `They already paid ${money(o.fee)} for mailing on it. That stays as paid, so refund or credit it yourself if you want to.` : '';
    if (!(await ask({ title: `Set ${o.id} aside for ${who} to collect at this show?`, body: msg, ok: 'Collect Here' }))) return;
    move.disabled = true;
    try {
      await api(`/api/admin/pickups/${encodeURIComponent(o.id)}/move`, { method: 'POST', body: JSON.stringify({ show: pickupData.show }) });
      toast(`${o.id} set aside for collection.`);
    } catch (err) {
      toast(err.message, true);
    }
    return loadPickups(pickupData.show);
  }
  const btn = e.target.closest('[data-collect]');
  if (!btn) return;
  const b = pickupData.buyers.find((x) => x.key === btn.closest('[data-buyer]').dataset.buyer);
  if (!b) return;
  const undo = btn.dataset.collect === 'undo';
  const due = b.orders.filter((o) => o.status === 'awaiting payment').reduce((n, o) => n + o.total, 0);
  if (!undo && due && !(await ask({ title: `${b.buyer || b.telegram} hasn't paid ${money(due)} yet`, body: 'Mark it paid and collected?', ok: 'Paid and Collected' }))) return;
  btn.disabled = true;
  try {
    for (const o of b.orders) {
      if (undo ? o.collected : !o.collected) {
        await api(`/api/admin/pickups/${encodeURIComponent(o.id)}/collected`, { method: 'POST', body: JSON.stringify({ collected: !undo }) });
      }
    }
    toast(undo ? 'Marked not collected.' : `${b.buyer || b.telegram} collected.`);
  } catch (err) {
    toast(err.message, true);
  }
  loadPickups(pickupData.show);
});

/** The one link buyers use to opt in to self-collect at an event (post it anywhere). */
function renderCollectLink(c) {
  const box = $('#collectLinkBox');
  if (!box || !c) return;
  const row = (label, url, note) => `
    <div class="collect-link-row">
      <div><b>${label}</b><div class="small muted">${note}</div></div>
      <code>${esc(url)}</code>
      <button class="btn" type="button" data-copy-link="${esc(url)}">Copy</button>
    </div>`;
  box.innerHTML =
    (c.telegram !== c.website ? row('In Telegram', c.telegram, 'Opens the shop app in Telegram, already logged in') : '') +
    row('In a browser', c.website, 'Opens My Claims; they log in with Telegram') +
    `<div class="collect-cutoff"><span><b>Choices close at 11:59pm the night before each show</b>, so you have time to pack.</span></div>` +
    `<div class="small muted" style="margin-top:8px">${
      c.upcoming
        ? `Buyers pick one of your ${c.upcoming === 1 ? 'upcoming show' : c.upcoming + ' upcoming shows'}. Their unpaid claim bills switch to free self-collect, and so do new claims until the cut-off. After that, the show's pickup list above is final and new claims are mailed. You get a Telegram message each time a buyer chooses.`
        : 'No upcoming shows right now: add one, or buyers will only see mailing.'
    }</div>`;
  box.querySelectorAll('[data-copy-link]').forEach(
    (b) => (b.onclick = async () => toast((await copyToClipboard(b.dataset.copyLink)) ? 'Link copied.' : 'Could not copy. Select it by hand.'))
  );
}

function formatShowRange(startDate, endDate) {
  return endDate && endDate !== startDate ? `${startDate} &ndash; ${endDate}` : startDate;
}

function renderTradeShowRows() {
  $('#tradeShowsBody').innerHTML = tradeShowCache.length
    ? tradeShowCache
        .map(
          (s) => `<tr>
            <td>${formatShowRange(esc(s.startDate), esc(s.endDate))}</td>
            <td>${esc(s.venue)}</td>
            <td>${esc(s.location)}</td>
            <td>${esc(s.tableNo)}</td>
            <td><div class="row-actions">
              <button data-edit-show="${esc(s.id)}">Edit</button>
              <button data-delete-show="${esc(s.id)}">Delete</button>
            </div></td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="5" class="muted">No trade shows added yet.</td></tr>';

  $$('[data-edit-show]').forEach((b) => (b.onclick = () => openTradeShowModal(b.dataset.editShow)));
  $$('[data-delete-show]').forEach((b) => (b.onclick = () => removeTradeShow(b.dataset.deleteShow)));
}

function openTradeShowModal(id) {
  $('#tradeShowError').classList.add('hidden');
  $('#tradeShowId').value = '';
  $('#tradeShowVenue').value = '';
  $('#tradeShowLocation').value = '';
  $('#tradeShowStart').value = '';
  $('#tradeShowEnd').value = '';
  $('#tradeShowTable').value = '';
  $('#tradeShowModalTitle').textContent = 'Add Show';

  if (id) {
    const s = tradeShowCache.find((x) => x.id === id);
    if (!s) return;
    $('#tradeShowModalTitle').textContent = 'Edit Show';
    $('#tradeShowId').value = s.id;
    $('#tradeShowVenue').value = s.venue;
    $('#tradeShowLocation').value = s.location;
    $('#tradeShowStart').value = s.startDate;
    $('#tradeShowEnd').value = s.endDate || '';
    $('#tradeShowTable').value = s.tableNo;
  }
  openModal('#tradeShowModal');
}

async function saveTradeShow() {
  const button = $('#saveTradeShow');
  const errorBox = $('#tradeShowError');
  errorBox.classList.add('hidden');
  button.disabled = true;
  button.textContent = 'Saving…';

  try {
    const id = $('#tradeShowId').value;
    const payload = {
      venue: $('#tradeShowVenue').value.trim(),
      location: $('#tradeShowLocation').value.trim(),
      startDate: $('#tradeShowStart').value,
      endDate: $('#tradeShowEnd').value,
      tableNo: $('#tradeShowTable').value.trim(),
    };

    if (id) {
      await api(`/api/admin/trade-shows/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
    } else {
      await api('/api/admin/trade-shows', { method: 'POST', body: JSON.stringify(payload) });
    }

    closeModals();
    await loadTradeShows();
    toast('Trade show saved — storefront updated');
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.classList.remove('hidden');
  } finally {
    button.disabled = false;
    button.textContent = 'Save Show';
  }
}

async function removeTradeShow(id) {
  const s = tradeShowCache.find((x) => x.id === id);
  if (!s) return;
  if (!(await ask({ title: `Delete "${s.venue}"?`, ok: 'Delete', danger: true }))) return;
  try {
    await api(`/api/admin/trade-shows/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await loadTradeShows();
    toast('Trade show deleted');
  } catch (err) {
    toast(err.message, true);
  }
}

/* ----------------------------------------------------------- promo codes --- */

let promoCodeCache = [];

async function loadPromoCodes() {
  try {
    promoCodeCache = await api('/api/admin/promo-codes');
    renderPromoCodeRows();
  } catch (err) {
    toast(err.message, true);
  }
}

function formatDiscount(p) {
  return p.type === 'percent' ? `${p.value}% off` : `${money(p.value)} off`;
}

// Your own codes vs the referral/reward codes members' accounts make automatically.
let promoScope = 'manual';
const isManualPromo = (p) => (p.kind || 'manual') === 'manual';
const PROMO_KIND_LABEL = { referral: 'Referral', reward: 'Reward' };

function renderPromoCodeRows() {
  const manualCount = promoCodeCache.filter(isManualPromo).length;
  $('#promoScopeManualCount').textContent = manualCount;
  $('#promoScopeMemberCount').textContent = promoCodeCache.length - manualCount;
  $$('#promoScope button').forEach((b) => b.classList.toggle('active', b.dataset.promoScope === promoScope));
  const list = promoCodeCache.filter((p) => isManualPromo(p) === (promoScope === 'manual'));

  $('#promoCodesBody').innerHTML = list.length
    ? list
        .map(
          (p) => `<tr>
            <td><b>${esc(p.code)}</b>${
              isManualPromo(p) ? '' : ` <span class="tag">${esc(PROMO_KIND_LABEL[p.kind] || p.kind)}</span>`
            }</td>
            <td>${esc(formatDiscount(p))}</td>
            <td>${p.usedCount}${p.maxUses ? ` / ${p.maxUses}` : ''}</td>
            <td>${esc(fmtDay(p.expiresAt)) || '—'}</td>
            <td>${p.minSubtotal ? money(p.minSubtotal) : '—'}</td>
            <td><span class="status status-${p.active ? 'live' : 'hidden'}">${p.active ? 'active' : 'inactive'}</span></td>
            <td><div class="row-actions">
              <button data-edit-promo="${esc(p.code)}">Edit</button>
              <button data-delete-promo="${esc(p.code)}">Delete</button>
            </div></td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="7" class="muted">${
        promoScope === 'manual' ? 'No promo codes yet.' : 'No member referral or reward codes yet.'
      }</td></tr>`;

  $$('[data-edit-promo]').forEach((b) => (b.onclick = () => openPromoModal(b.dataset.editPromo)));
  $$('[data-delete-promo]').forEach((b) => (b.onclick = () => removePromoCode(b.dataset.deletePromo)));
}

$$('#promoScope button').forEach((b) => {
  b.onclick = () => {
    promoScope = b.dataset.promoScope;
    renderPromoCodeRows();
  };
});

function openPromoModal(code) {
  $('#promoError').classList.add('hidden');
  $('#promoOriginalCode').value = '';
  $('#promoCodeInput').value = '';
  $('#promoCodeInput').disabled = false;
  $('#promoType').value = 'percent';
  $('#promoValue').value = '';
  $('#promoMaxUses').value = '';
  $('#promoExpiresAt').value = '';
  $('#promoMinSubtotal').value = '0';
  $('#promoActive').checked = true;
  $('#promoModalTitle').textContent = 'Add Code';

  if (code) {
    const p = promoCodeCache.find((x) => x.code === code);
    if (!p) return;
    $('#promoModalTitle').textContent = 'Edit Code';
    $('#promoOriginalCode').value = p.code;
    $('#promoCodeInput').value = p.code;
    $('#promoCodeInput').disabled = true; // the code is the primary key — edit in place, don't rename
    $('#promoType').value = p.type;
    $('#promoValue').value = p.value;
    $('#promoMaxUses').value = p.maxUses || '';
    $('#promoExpiresAt').value = p.expiresAt || '';
    $('#promoMinSubtotal').value = p.minSubtotal;
    $('#promoActive').checked = p.active;
  }
  openModal('#promoModal');
}

async function savePromo() {
  const button = $('#savePromo');
  const errorBox = $('#promoError');
  errorBox.classList.add('hidden');
  button.disabled = true;
  button.textContent = 'Saving…';

  try {
    const originalCode = $('#promoOriginalCode').value;
    const payload = {
      code: $('#promoCodeInput').value.trim().toUpperCase(),
      type: $('#promoType').value,
      value: $('#promoValue').value,
      maxUses: $('#promoMaxUses').value,
      expiresAt: $('#promoExpiresAt').value,
      minSubtotal: $('#promoMinSubtotal').value,
      active: $('#promoActive').checked,
    };

    if (originalCode) {
      await api(`/api/admin/promo-codes/${encodeURIComponent(originalCode)}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
    } else {
      await api('/api/admin/promo-codes', { method: 'POST', body: JSON.stringify(payload) });
      promoScope = 'manual'; // a new code is always one of yours; show it
    }

    closeModals();
    await loadPromoCodes();
    toast('Promo code saved');
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.classList.remove('hidden');
  } finally {
    button.disabled = false;
    button.textContent = 'Save Code';
  }
}

async function removePromoCode(code) {
  const p = promoCodeCache.find((x) => x.code === code);
  const warning =
    p && p.kind === 'referral'
      ? 'This is a member\'s referral code: deleting it breaks the link they share with friends. Deactivate it instead to keep it on record.'
      : p && p.kind === 'reward'
        ? 'This is a member\'s thank-you reward code; deleting it takes the reward away from them.'
        : '';
  if (!(await ask({ title: `Delete promo code "${code}"?`, body: warning, ok: 'Delete', danger: true }))) return;
  try {
    await api(`/api/admin/promo-codes/${encodeURIComponent(code)}`, { method: 'DELETE' });
    await loadPromoCodes();
    toast('Promo code deleted');
  } catch (err) {
    toast(err.message, true);
  }
}

/* -------------------------------------------------------------- settings --- */

let currentPaynowQr = '';
// True once a Settings field is edited and not yet saved. While it is, coming back to the
// tab keeps the edits instead of reloading the saved values over them.
let settingsDirty = false;

// Settings fields now live on three pages (Settings, Telegram, Customers → Store Credit)
// but are still one form saved by one request. A bar at the bottom appears as soon as any
// of them is edited, and stays until it's saved or discarded, whichever page you're on.
const SETTINGS_PAGES = { settings: 'Settings', telegram: 'Telegram', credit: 'Store Credit' };
const dirtyPages = new Set();
function setSettingsDirty(dirty, page) {
  settingsDirty = dirty;
  if (!dirty) dirtyPages.clear();
  else if (page) dirtyPages.add(page);
  $('#saveBar').hidden = !dirty;
  document.body.classList.toggle('has-save-bar', dirty);
  $('#saveBarWhere').textContent = dirtyPages.size ? `on ${[...dirtyPages].map((p) => SETTINGS_PAGES[p] || p).join(', ')}` : '';
}

// The QR and the store credit adjust box save by themselves.
const savesItself = (el) => el.id === 'paynowQrFile' || Boolean(el.closest('[data-no-dirty]'));
$$('.settings-form').forEach((page) => {
  const mark = (e) => {
    if (!savesItself(e.target)) setSettingsDirty(true, page.id);
  };
  page.addEventListener('input', mark);
  page.addEventListener('change', mark);
});
$('#discardSettings').onclick = () => {
  setSettingsDirty(false);
  loadSettings();
  toast('Changes discarded');
};
window.addEventListener('beforeunload', (e) => {
  if (!settingsDirty) return;
  e.preventDefault();
  e.returnValue = '';
});

/* -------------------------------------------------------- telegram hub --- */

async function loadHub() {
  loadLastRestock();
  const box = $('#hubStatus');
  try {
    const h = await api('/api/admin/hub');
    if (!h.configured) {
      box.innerHTML = `<div class="notice warn">The bot isn't set up to post to a channel. Set <code>TELEGRAM_RESTOCK_CHANNEL</code> (e.g. <code>@crazedtcg</code>) on the server.</div>`;
      $('#hubPostBtn').disabled = $('#hubRefreshBtn').disabled = true;
      return;
    }
    const ok = (yes, good, bad) => `<li>${yes ? '✅' : '⚠️'} ${yes ? good : bad}</li>`;
    const topicName = (id, href) => (href ? `<a href="${esc(href)}" target="_blank" rel="noopener">topic #${id}</a>` : `topic #${id}`);
    const where = h.isForum
      ? `
          ${ok(h.restockTopic, `Restock posts go to ${topicName(h.restockTopic, h.restockTopicLink)}.`, 'Restock posts go to General. Set <code>TELEGRAM_RESTOCK_TOPIC</code> on the server to the restock topic\'s number.')}
          ${ok(h.hubTopic, `The hub post goes to ${topicName(h.hubTopic, h.hubTopicLink)}.`, 'No hub topic yet. Paste its link below; the hub post won\'t be posted until then.')}`
      : '';
    box.innerHTML = `
      <div class="notice">
        <strong>${esc(h.title || 'Your channel')}${h.username ? ` (@${esc(h.username)})` : ''}</strong>${h.members ? ` · ${h.members.toLocaleString()} members` : ''}
        <ul class="hub-checks">
          ${ok(h.canPost, 'The bot can post here.', 'The bot can\'t post here. Make it an admin with "Post messages".')}
          ${ok(h.canEdit, 'The bot can edit its posts (SOLD marks, hub numbers).', 'Give the bot "Edit messages of others" so it can mark cards SOLD.')}
          ${ok(h.canPin, 'The bot can pin the hub post.', 'Give the bot "Pin messages" so it can pin the hub post.')}${where}
          ${ok(h.linkedMatches, 'The shop shows this channel\'s member count on its Join links.', 'The member count isn\'t shown on the shop: the Main Channel setting above must be this channel\'s @name.')}
          <li>📌 ${h.hubMessageId ? `Hub post is up (posted ${esc(h.hubPostedAt)} UTC). Its numbers update every 30 minutes.` : 'No hub post yet.'}</li>
          <li>🃏 ${h.trackedPosts} restock post${h.trackedPosts === 1 ? '' : 's'} being marked as cards sell (posts from the last 3 weeks).</li>
        </ul>
      </div>`;
    hubNeedsTopic = Boolean(h.isForum);
    syncHubPostBtn();
    $('#hubRefreshBtn').disabled = !h.hubMessageId;
    $('#hubPostBtn').textContent = h.hubMessageId ? 'Post A New Hub Message' : 'Post & Pin Hub Message';
  } catch (err) {
    box.innerHTML = `<p class="small muted" style="margin:0">${esc(err.message)}</p>`;
  }
}

// In a group with topics the hub post needs a topic link. Post saves a newly pasted one
// itself, so it doesn't need Save Changes first.
let hubNeedsTopic = false;
const hubTopicLooksOk = () => /^(https?:\/\/)?(t|telegram)\.me\/(c\/\d+|[A-Za-z0-9_]{4,32})\/\d+(\/\d+)?\/?$|^\d+$/i.test($('#settingHubTopic').value.trim());
function syncHubPostBtn() {
  $('#hubPostBtn').disabled = hubNeedsTopic && !hubTopicLooksOk();
}
$('#settingHubTopic').addEventListener('input', syncHubPostBtn);

$('#hubPostBtn').onclick = async () => {
  const button = $('#hubPostBtn');
  const out = $('#hubResult');
  try {
    await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify({ hubTopic: $('#settingHubTopic').value }) });
  } catch (err) {
    out.textContent = err.message;
    return;
  }
  if (!(await ask({ title: 'Post and pin the hub message now?', body: 'Your other pinned posts stay pinned.', ok: 'Post and Pin' }))) return;
  button.disabled = true;
  try {
    const r = await api('/api/admin/hub/post', { method: 'POST' });
    out.textContent = r.pinned
      ? 'Posted and pinned.'
      : `Posted, but it couldn't be pinned (${r.pinError}). Pin it yourself in Telegram, or give the bot "Edit messages of others".`;
    loadHub();
  } catch (err) {
    out.textContent = err.message;
  } finally {
    button.disabled = false;
  }
};

$('#hubRefreshBtn').onclick = async () => {
  const out = $('#hubResult');
  try {
    await api('/api/admin/hub/refresh', { method: 'POST' });
    out.textContent = 'Hub post updated.';
  } catch (err) {
    out.textContent = err.message;
  }
};

/* ------------------------------------------------- redo last restock post --- */

let lastRestock = null;

async function loadLastRestock() {
  const box = $('#lastRestockBox');
  const btn = $('#redoRestockBtn');
  try {
    const { last } = await api('/api/admin/hub/last-restock');
    lastRestock = last;
    if (!last) {
      box.innerHTML = '<span class="small muted">No restock post yet. The next cards you add as Live are announced in the new style.</span>';
      btn.disabled = true;
      return;
    }
    const when = placedLabel(last.createdAt);
    const sets = last.setNames.length ? last.setNames.slice(0, 3).join(', ') + (last.setNames.length > 3 ? ` +${last.setNames.length - 3} more` : '') : 'cards';
    box.innerHTML =
      `<b>Last restock post:</b> ${esc(sets)} · ${last.cards} card${last.cards === 1 ? '' : 's'} · ${esc(when)}` +
      `<div class="small muted" style="margin-top:4px">${
        last.photo ? 'Already a picture post.' : `Sent the old way, as ${last.messages} message${last.messages === 1 ? '' : 's'}.`
      }</div>`;
    btn.disabled = !last.cards;
  } catch (err) {
    box.innerHTML = `<span class="small muted">${esc(err.message)}</span>`;
    btn.disabled = true;
  }
}

$('#redoRestockBtn').onclick = async () => {
  const l = lastRestock;
  if (!l) return;
  if (
    !(await ask({
      title: 'Post the last restock again as a picture?',
      body:
        `${l.cards} card${l.cards === 1 ? '' : 's'} (${l.setNames.join(', ') || 'no set'}). ` +
        `The new post goes out first, then the old ${l.messages} message${l.messages === 1 ? '' : 's'} ${l.messages === 1 ? 'is' : 'are'} deleted from the channel.`,
      ok: 'Post Again',
    }))
  )
    return;
  const btn = $('#redoRestockBtn');
  const out = $('#redoRestockResult');
  btn.disabled = true;
  btn.textContent = 'Posting…';
  out.textContent = '';
  try {
    const r = await api('/api/admin/hub/redo-restock', { method: 'POST' });
    out.textContent =
      `Posted ${r.cards} card${r.cards === 1 ? '' : 's'} in the new style and deleted ${r.deleted} old message${r.deleted === 1 ? '' : 's'}.` +
      (r.notDeleted
        ? ` ${r.notDeleted} old message${r.notDeleted === 1 ? '' : 's'} couldn't be deleted (Telegram only lets bots delete their posts within 48 hours); delete ${r.notDeleted === 1 ? 'it' : 'them'} by hand in the channel.`
        : '');
    toast('Restock post redone');
  } catch (err) {
    out.textContent = err.message;
    toast(err.message, true);
  } finally {
    btn.textContent = 'Redo Last Restock Post';
    loadLastRestock();
  }
};

/* ------------------------------------------------------- store credit --- */

const dollars = (n) => '$' + Number(n || 0).toFixed(2);

function renderCredit(data) {
  const r = data.rules;
  const n = data.buyers.length;
  $('#creditSummary').textContent =
    (n ? `${n} buyer${n === 1 ? ' holds' : 's hold'} ${dollars(data.owed)} of credit in total. ` : 'Nobody holds credit yet. ') +
    `Orders from ${fmtDay(r.start + 'T00:00:00Z')} on earn credit.`;
  $('#creditBalances').innerHTML = n
    ? data.buyers
        .map((b) => `<tr><td><b>${esc(b.handle)}</b></td><td>${dollars(b.balance)}</td><td class="small muted">${esc(b.expiresAt ? fmtDay(b.expiresAt) : '')}</td></tr>`)
        .join('')
    : '<tr><td colspan="3" class="muted">No balances yet. They appear as orders are marked paid.</td></tr>';
}

async function loadCredit() {
  try {
    renderCredit(await api('/api/admin/credit'));
  } catch (err) {
    $('#creditSummary').textContent = err.message;
  }
}

$('#creditAdjustBtn').onclick = async () => {
  const button = $('#creditAdjustBtn');
  const out = $('#creditAdjustResult');
  button.disabled = true;
  try {
    const data = await api('/api/admin/credit/adjust', {
      method: 'POST',
      body: JSON.stringify({
        handle: $('#creditAdjustHandle').value,
        amount: $('#creditAdjustAmount').value,
        note: $('#creditAdjustNote').value,
      }),
    });
    out.textContent = `Saved. ${$('#creditAdjustHandle').value.trim()} now has ${dollars(data.credit.balance)} of credit.`;
    $('#creditAdjustAmount').value = '';
    $('#creditAdjustNote').value = '';
    renderCredit(data);
  } catch (err) {
    out.textContent = err.message;
  } finally {
    button.disabled = false;
  }
};

$('#creditLookupBtn').onclick = async () => {
  const out = $('#creditAdjustResult');
  try {
    const c = await api(`/api/admin/credit/lookup?handle=${encodeURIComponent($('#creditAdjustHandle').value)}`);
    const adj = c.adjusted ? `, adjusted ${c.adjusted > 0 ? '+' : '-'}${dollars(Math.abs(c.adjusted))}` : '';
    out.textContent =
      `${c.handle}: ${dollars(c.balance)} to spend (earned ${dollars(c.earned)}, used ${dollars(c.used)}${adj}). ` +
      `${dollars(c.toNext)} more spending to the next reward.${c.expiresAt ? ` Use by ${fmtDay(c.expiresAt)}.` : ''}`;
  } catch (err) {
    out.textContent = err.message;
  }
};

/** What the shop page shows right now, so the seller sees the effect of Earlier Sales. */
async function showSalesTotals() {
  try {
    const r = await api('/api/reviews');
    $('#priorSalesTotals').textContent =
      `The shop page now shows ${r.cardsSold.toLocaleString()} cards sold and ${r.ordersShipped.toLocaleString()} orders shipped` +
      (r.ordersShipped < 10 ? ' (the strip appears once orders shipped reaches 10).' : '.');
  } catch { /* not important */ }
}

async function loadSettings() {
  try {
    const s = await api('/api/admin/settings');
    $('#settingStoreName').value = s.storeName;
    $('#settingTelegram').value = s.telegram;
    $('#settingClaimTelegram').value = s.claimTelegram || '';
    $('#settingAutoLeftovers').value = s.autoLeftovers === 'off' ? 'off' : 'on';
    buyerUpdatesOn = s.buyerUpdates !== 'off';
    $('#settingBuyerUpdates').checked = buyerUpdatesOn;
    $('#settingRestockAlerts').checked = s.restockAlerts === 'on';
    $('#settingMiniApp').checked = s.miniApp === 'on';
    $('#settingLeftoverCondition').value = ['NM', 'LP', 'MP', 'HP'].includes(s.leftoverCondition) ? s.leftoverCondition : 'NM';
    $('#settingMailing').value = s.mailing;
    $('#settingMinimum').value = s.minimum;
    $('#settingReservation').value = s.reservation;
    $('#settingPriorCardsSold').value = s.priorCardsSold || '0';
    $('#settingPriorOrdersShipped').value = s.priorOrdersShipped || '0';
    showSalesTotals();
    $('#settingHubIntro').value = s.hubIntro || '';
    $('#settingHubTopic').value = s.hubTopic || '';
    loadHub();
    $('#settingCreditEnabled').checked = s.creditEnabled !== 'off';
    $('#settingCreditAmount').value = s.creditAmount;
    $('#settingCreditEvery').value = s.creditEvery;
    $('#settingCreditMaxShare').value = s.creditMaxShare;
    $('#settingCreditExpiryMonths').value = s.creditExpiryMonths;
    loadCredit();
    $('#settingPaynow').value = s.paynow;
    $('#settingPaynowPayee').value = s.paynowPayee || '';
    $('#settingPaynowNumber').value = s.paynowNumber || '';
    $('#settingBillingTemplate').value = s.billingTemplate || '';
    $('#settingContactTelegram').value = s.contactTelegram || '';

    currentPaynowQr = s.paynowQr || '';
    $('#paynowQrPreview').src = currentPaynowQr || LOGO;
    setSettingsDirty(false);

    $('#telegramStatus').innerHTML = s.telegramConfigured
      ? `<div class="notice">
           <strong>Telegram is connected.</strong> New orders are pushed to your admin chat automatically.
           <div style="margin-top:10px"><button class="btn" id="testTelegram" type="button">Send test message</button></div>
         </div>`
      : `<div class="notice warn">
           <strong>Telegram isn't set up.</strong> Orders are still saved, but you won't get alerts.
           Set <code>TELEGRAM_BOT_TOKEN</code> and <code>TELEGRAM_ADMIN_CHAT_ID</code> on the server.
         </div>`;

    const testButton = $('#testTelegram');
    if (testButton) {
      testButton.onclick = async () => {
        testButton.disabled = true;
        try {
          await api('/api/admin/telegram/test', { method: 'POST' });
          toast('Test message sent — check Telegram');
        } catch (err) {
          toast('Telegram: ' + err.message, true);
        } finally {
          testButton.disabled = false;
        }
      };
    }
  } catch (err) {
    toast(err.message, true);
  }
}

$('#saveSettings').onclick = async () => {
  const button = $('#saveSettings');
  button.disabled = true;
  button.textContent = 'Saving…';
  try {
    await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({
        storeName: $('#settingStoreName').value,
        telegram: $('#settingTelegram').value,
        claimTelegram: $('#settingClaimTelegram').value,
        autoLeftovers: $('#settingAutoLeftovers').value,
        buyerUpdates: $('#settingBuyerUpdates').checked ? 'on' : 'off',
        restockAlerts: $('#settingRestockAlerts').checked ? 'on' : 'off',
        miniApp: $('#settingMiniApp').checked ? 'on' : 'off',
        leftoverCondition: $('#settingLeftoverCondition').value,
        mailing: $('#settingMailing').value,
        minimum: $('#settingMinimum').value,
        reservation: $('#settingReservation').value,
        priorCardsSold: $('#settingPriorCardsSold').value,
        priorOrdersShipped: $('#settingPriorOrdersShipped').value,
        hubIntro: $('#settingHubIntro').value,
        hubTopic: $('#settingHubTopic').value,
        creditEnabled: $('#settingCreditEnabled').checked ? 'on' : 'off',
        creditAmount: $('#settingCreditAmount').value,
        creditEvery: $('#settingCreditEvery').value,
        creditMaxShare: $('#settingCreditMaxShare').value,
        creditExpiryMonths: $('#settingCreditExpiryMonths').value,
        paynow: $('#settingPaynow').value,
        paynowPayee: $('#settingPaynowPayee').value,
        paynowNumber: $('#settingPaynowNumber').value,
        billingTemplate: $('#settingBillingTemplate').value,
        contactTelegram: $('#settingContactTelegram').value,
        paynowQr: currentPaynowQr,
      }),
    });
    setSettingsDirty(false);
    buyerUpdatesOn = $('#settingBuyerUpdates').checked;
    showSalesTotals();
    loadCredit();
    loadHub();
    toast('Settings saved');
  } catch (err) {
    toast(err.message, true);
  } finally {
    button.disabled = false;
    button.textContent = 'Save Changes';
  }
};

/**
 * Uploads a picked QR and saves it to settings straight away. The preview only ever
 * shows a QR that is actually saved, so what the seller sees is what buyers get.
 */
async function savePaynowQr(file) {
  const button = $('#uploadPaynowQr');
  button.disabled = true;
  button.textContent = 'Uploading…';
  try {
    const form = new FormData();
    form.append('image', file);
    const uploaded = await api('/api/admin/upload', { method: 'POST', body: form });
    await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({ paynowQr: uploaded.url }),
    });
    currentPaynowQr = uploaded.url;
    $('#paynowQrPreview').src = currentPaynowQr;
    $('#paynowQrFile').value = '';
    toast('PayNow QR saved — scan it yourself to confirm it is correct');
  } catch (err) {
    toast(`PayNow QR not saved: ${err.message}`, true);
  } finally {
    button.disabled = false;
    button.textContent = 'Upload QR';
  }
}

$('#paynowQrFile').onchange = (e) => {
  const file = e.target.files[0];
  if (file) savePaynowQr(file);
};

// Picking a file saves it by itself; the button retries a failed upload, or opens the picker.
$('#uploadPaynowQr').onclick = () => {
  const file = $('#paynowQrFile').files[0];
  if (file) savePaynowQr(file);
  else $('#paynowQrFile').click();
};

$('#removePaynowQr').onclick = async () => {
  if (!(await ask({ title: 'Remove the PayNow QR?', body: 'Buyers will only see the text instructions.', ok: 'Remove', danger: true }))) return;
  try {
    await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify({ paynowQr: '' }) });
    currentPaynowQr = '';
    $('#paynowQrPreview').src = LOGO;
    $('#paynowQrFile').value = '';
    toast('PayNow QR removed');
  } catch (err) {
    toast(err.message, true);
  }
};

/* ------------------------------------------------------ claim sale tracker --- */

// One row per buyer per sale (built automatically from the Telegram claims). The ticks
// move the real order status, so the buyer's My Claims page follows along.
let trackerOrders = [];
let trackerSettings = null;
let trackerFilter = 'open';
const trackerOpen = new Set();
// Rows ticked for a bulk action (Mark Paid / Packed / Shipped on many at once).
const trackerPicked = new Set();
// The rows currently on screen (after filter, sale, search and sort).
let trackerVisible = [];
let trackerLoadedAt = 0;
let trackerBusy = false;

// The billing message asks for payment within 24 hours.
const PAY_WITHIN_MS = 24 * 3600 * 1000;
const billedFor = (o) => {
  const t = Date.parse(o.billedAt || '');
  return Number.isNaN(t) ? null : Date.now() - t;
};
const isOverdue = (o) => o.status === 'awaiting payment' && o.billed && (billedFor(o) || 0) > PAY_WITHIN_MS;
function agoText(ms) {
  const hours = Math.floor(ms / 3600000);
  if (hours < 1) return 'just now';
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

const isHeld = (o) => o.delivery === 'Hold Mailing' || o.delivery === 'Hold Mailing (Paid)';
// Mailing was paid on an earlier order, whether this one goes out now or is held.
const isMailPaid = (o) => o.delivery === 'Tracked Mailing (Paid)' || o.delivery === 'Hold Mailing (Paid)';
let trackerSort = 'newest';
const TRACKER_SORTS = {
  newest: (a, b) => String(b.sale).localeCompare(String(a.sale)) || String(b.createdAt).localeCompare(String(a.createdAt)),
  oldest: (a, b) => String(a.sale).localeCompare(String(b.sale)) || String(a.createdAt).localeCompare(String(b.createdAt)),
  buyer: (a, b) => String(a.buyer).localeCompare(String(b.buyer)) || String(b.sale).localeCompare(String(a.sale)),
  total: (a, b) => b.total - a.total,
};
const isDone = (o) => o.status === 'mailed' || o.status === 'completed';
// Paid and held for a later combined parcel: nothing to do until the buyer asks for it,
// so these live under Holding (grouped by buyer) instead of filling the Open list.
const isParked = (o) => isHeld(o) && (o.status === 'paid' || o.status === 'packed');
const TRACKER_FILTERS = [
  ['open', 'Open', (o) => o.status !== 'cancelled' && !isDone(o) && !isParked(o)],
  ['bill', 'To Bill', (o) => o.status === 'awaiting payment' && !o.billed],
  ['pay', 'Awaiting Payment', (o) => o.status === 'awaiting payment' && o.billed],
  ['overdue', 'Overdue', isOverdue],
  ['pack', 'To Pack', (o) => o.status === 'paid' && !isHeld(o)],
  ['ship', 'To Ship', (o) => o.status === 'packed' && !isHeld(o)],
  ['hold', 'Holding', (o) => isHeld(o) && !isDone(o) && o.status !== 'cancelled'],
  // Shipped and collected orders leave the working views and live here.
  ['done', 'Archive', isDone],
  ['all', 'All', () => true],
];
const trackerTest = (key) => (TRACKER_FILTERS.find((f) => f[0] === key) || TRACKER_FILTERS[0])[2];

// The view (filter + sort) survives a reload. Storage can be blocked, so it's optional.
(function restoreTrackerView() {
  try {
    const saved = JSON.parse(localStorage.getItem('ctcg_tracker_view') || '{}');
    if (TRACKER_FILTERS.some((f) => f[0] === saved.filter)) trackerFilter = saved.filter;
    if (TRACKER_SORTS[saved.sort]) trackerSort = saved.sort;
  } catch {
    /* defaults */
  }
  $('#trackerSort').value = trackerSort;
})();
function saveTrackerView() {
  try {
    localStorage.setItem('ctcg_tracker_view', JSON.stringify({ filter: trackerFilter, sort: trackerSort }));
  } catch {
    /* not essential */
  }
}

/** The one thing to do next for an order, shown as the row's main button. */
function trackerNextStep(o) {
  if (o.status === 'cancelled' || isDone(o)) return null;
  if (o.status === 'awaiting payment') return o.billed ? { act: 'paid', label: 'Mark Paid' } : { act: 'copy', label: 'Copy Bill' };
  if (isHeld(o)) return null; // waits to be combined into a later parcel
  if (o.status === 'paid') return { act: 'packed', label: 'Mark Packed' };
  if (o.status === 'packed') return { act: 'shipped', label: o.delivery === 'Self-Pickup' ? 'Mark Collected' : 'Mark Shipped' };
  return null;
}

// Which current status each bulk/next-step action moves forward from, and to what.
const TRACKER_ADVANCE = {
  paid: { from: 'awaiting payment', patch: { status: 'paid', billed: true }, done: 'paid' },
  packed: { from: 'paid', patch: { status: 'packed' }, done: 'packed' },
  shipped: { from: 'packed', patch: { status: 'mailed' }, done: 'shipped' },
};

function trackerReminder(o) {
  const s = trackerSettings || {};
  const name = String(o.buyer || '').split(' ')[0] || 'there';
  return (
    `Hi ${name}, a gentle reminder about your claims from the ${saleLabel(o.sale)} sale ` +
    `(${o.items.length} card${o.items.length === 1 ? '' : 's'}). ` +
    `Please PayNow ${money(o.total)} to ${s.paynowNumber || '[add your PayNow number in Settings]'} ` +
    'and send me the screenshot. Thank you!'
  );
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const box = document.createElement('textarea');
    box.value = text;
    box.setAttribute('readonly', '');
    box.style.position = 'fixed';
    box.style.opacity = '0';
    document.body.appendChild(box);
    box.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    box.remove();
    return ok;
  }
}

/** Copies the buyer's bill and ticks Billed (the bill is now with the buyer). */
async function copyTrackerBill(o) {
  if (!(await copyToClipboard(trackerMessage(o)))) {
    toast('Could not copy. Open the bill and copy it by hand.', true);
    return;
  }
  toast(`Copied ${o.buyer}'s bill. Paste it in their Telegram chat.`);
  if (!o.billed && o.status === 'awaiting payment') updateClaimOrder(o.id, { billed: true });
}

function saleLabel(date) {
  const d = new Date(String(date) + 'T00:00:00');
  return isNaN(d) ? date || '—' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

function trackerMessage(o) {
  const s = trackerSettings || {};
  const lines = o.items.map((i) => `• ${i.label} – ${money(i.price)}`);
  if (o.fee > 0) lines.push(`• Mailing – ${money(o.fee)}`);
  else if (isMailPaid(o)) lines.push('• Mailing – already paid');
  const fill = {
    name: String(o.buyer || '').split(' ')[0],
    items: lines.join('\n'),
    subtotal: money(o.subtotal),
    mailing: money(o.fee),
    total: money(o.total),
    paynow: s.paynowNumber || '[add your PayNow number in Settings]',
  };
  return (s.billingTemplate || '{items}\n\nTotal {total}, PayNow {paynow}').replace(
    /\{(name|items|subtotal|mailing|total|paynow)\}/g,
    (_, k) => fill[k]
  );
}

/** "Venue, Place · Sat 12 – Sun 13 Dec · Table B12" -> "Venue · Sat 12 – Sun 13 Dec", for tight spots. */
function shortShowLabel(label) {
  const [place, ...rest] = String(label || '').split(' · ');
  return [place.split(',')[0].trim(), rest[0]].filter(Boolean).join(' · ');
}

function trackerRow(o) {
  const paid = ['paid', 'packed', 'mailed', 'completed'].includes(o.status);
  const packed = ['packed', 'mailed', 'completed'].includes(o.status);
  const shipped = isDone(o);
  const cancelled = o.status === 'cancelled';
  const user = String(o.telegram || '').replace(/^@/, '');
  const heldOthers = isHeld(o)
    ? trackerOrders.filter((x) => x !== o && x.telegram && x.telegram === o.telegram && isHeld(x) && !isDone(x) && x.status !== 'cancelled').length
    : 0;
  const delivery = isHeld(o) ? (isMailPaid(o) ? 'holdpaid' : 'hold') : o.delivery === 'Self-Pickup' ? 'pickup' : isMailPaid(o) ? 'mailpaid' : 'mail';
  const open = trackerOpen.has(o.id);
  const next = trackerNextStep(o);
  const sinceBilled = o.status === 'awaiting payment' && o.billed ? billedFor(o) : null;
  const billNote =
    sinceBilled == null
      ? ''
      : isOverdue(o)
        ? `<div class="trk-overdue" title="Billed ${agoText(sinceBilled)}; the bill asks for payment within 24 hours">Overdue · ${agoText(sinceBilled).replace(' ago', '')}</div>`
        : `<div class="small muted">Billed ${agoText(sinceBilled)}</div>`;
  const shipLabel = delivery === 'pickup' ? 'Collected' : 'Shipped';
  // The four steps as a progress line on the row; the tick boxes to change them are in Details.
  const steps = [
    ['Billed', o.billed || paid],
    ['Paid', paid],
    ['Packed', packed],
    [shipLabel, shipped],
  ];
  const stepsDone = steps.filter((s) => s[1]).map((s) => s[0]);
  const progress = cancelled
    ? '<span class="status order-cancelled">Cancelled</span>'
    : `<div class="trk-steps" role="img" aria-label="${esc(stepsDone.length ? stepsDone.join(', ') : 'Not billed yet')}">${steps
        .map(([label, on]) => `<span class="${on ? 'on' : ''}">${label}</span>`)
        .join('')}</div>`;
  const deliveryText = {
    mail: 'Mail',
    mailpaid: 'Mail · postage already paid',
    hold: 'Holding for a combined parcel',
    holdpaid: 'Holding · postage paid',
    pickup: o.pickupLabel ? `📍 Pickup · ${shortShowLabel(o.pickupLabel)}` : '📍 Pickup',
  }[delivery];
  const check = (field, on, label, disabled) =>
    `<label class="trk-check${on ? ' on' : ''}"><input type="checkbox" class="tick" data-tick="${field}"${on ? ' checked' : ''}${disabled ? ' disabled' : ''}> ${label}</label>`;
  return `
    <tr class="trk-row${cancelled ? ' cancelled' : ''}${open ? ' open' : ''}${trackerPicked.has(o.id) ? ' picked' : ''}" data-order="${esc(o.id)}">
      <td>
        <div class="trk-buyer">
          <input type="checkbox" class="trk-pick" data-pick${trackerPicked.has(o.id) ? ' checked' : ''}${cancelled ? ' disabled' : ''} aria-label="Select ${esc(o.buyer)}'s order">
          <span class="bill-avatar">${esc((o.buyer || '?').charAt(0))}</span>
          <div><b title="${esc(o.buyer)}">${esc(o.buyer)}</b>
            <span class="small muted">${user ? `<a href="https://t.me/${esc(encodeURIComponent(user))}" target="_blank" rel="noopener" title="@${esc(user)}">@${esc(user)}</a>` : 'No username'}</span>${
              heldOthers ? `<span class="small trk-held">${heldOthers + 1} held orders</span>` : ''
            }
          </div>
        </div>
      </td>
      <td><span class="trk-sale">${esc(saleLabel(o.sale))}</span><div class="small muted">${esc(o.id)}</div>${billNote}</td>
      <td class="trk-cards"><span class="small">${esc(o.items.map((i) => i.label).join(', '))}</span><div class="small muted">${o.items.length} card${o.items.length === 1 ? '' : 's'}</div></td>
      <td class="r"><b>${money(o.total)}</b>${o.fee ? `<div class="small muted" title="Includes ${money(o.fee)} mailing">incl. mailing</div>` : ''}</td>
      <td class="trk-progress">${progress}<div class="small muted trk-deliv" title="${esc(o.pickupLabel && delivery === 'pickup' ? o.pickupLabel : deliveryText)}">${esc(deliveryText)}</div>${trackingLinkHtml(o)}</td>
      <td class="r"><div class="trk-actions">${
        next
          ? `<button class="btn primary trk-next" type="button" data-next="${next.act}">${next.label}</button>`
          : cancelled
            ? '<button class="btn trk-next" type="button" data-restore-claim>Restore</button>'
            : isHeld(o) && !isDone(o)
              ? '<span class="small muted">On hold</span>'
              : ''
      }<button class="row-toggle" type="button" data-expand aria-expanded="${open}" aria-label="${open ? 'Hide' : 'Show'} ${esc(o.buyer)}'s details">${open ? 'Hide' : 'Details'}</button></div></td>
    </tr>
    ${
      open
        ? `<tr class="trk-detail"><td colspan="10">
            <div class="trk-status" data-order="${esc(o.id)}">
              <label class="trk-status-deliv">Delivery
                <select class="trk-delivery" data-delivery${cancelled ? ' disabled' : ''}>
                  <option value="mail"${delivery === 'mail' ? ' selected' : ''}>Mail</option>
                  <option value="mailpaid"${delivery === 'mailpaid' ? ' selected' : ''}>Mail, postage already paid</option>
                  <option value="hold"${delivery === 'hold' ? ' selected' : ''}>Hold for a combined parcel</option>
                  <option value="holdpaid"${delivery === 'holdpaid' ? ' selected' : ''}>Hold, postage already paid</option>
                  <option value="pickup"${delivery === 'pickup' ? ' selected' : ''}>Pickup at a show</option>
                </select>
              </label>
              <div class="trk-checks" role="group" aria-label="Steps done">
                ${check('billed', o.billed || paid, 'Billed', cancelled || paid)}
                ${check('paid', paid, 'Paid', cancelled || packed)}
                ${check('packed', packed, 'Packed', cancelled || !paid || shipped)}
                ${check('shipped', shipped, shipLabel, cancelled || !packed)}
              </div>
            </div>
            <div class="trk-detail-grid">
              <ul class="bill-items">${o.items
                .map(
                  (i) => `<li>${i.image ? `<img src="${esc(i.image)}" alt="">` : '<i class="trk-noimg"></i>'}<span>${
                    i.link ? `<a href="${esc(i.link)}" target="_blank" rel="noopener">${esc(i.label)}</a>` : esc(i.label)
                  }</span><b>${money(i.price)}</b>${
                    shipped || cancelled ? '' : `<button class="trk-unclaim" type="button" data-unclaim="${i.id}" title="Remove from bill and list on /leftovers" aria-label="Unclaim ${esc(i.label)}">&times;</button>`
                  }</li>`
                )
                .join('')}${o.fee ? `<li><i class="trk-noimg"></i><span>Mailing</span><b>${money(o.fee)}</b></li>` : ''}</ul>
              <div>
                <textarea class="bill-msg" readonly rows="10">${esc(trackerMessage(o))}</textarea>
                <div class="bill-actions">
                  <button class="btn primary" type="button" data-copy>Copy Message</button>
                  ${o.status === 'awaiting payment' && o.billed ? '<button class="btn" type="button" data-remind>Copy Reminder</button>' : ''}
                  ${user ? `<a class="btn" href="https://t.me/${esc(encodeURIComponent(user))}" target="_blank" rel="noopener">Open Chat</a>` : ''}
                  <span class="small muted">Copying ticks Billed. &times; on a card unclaims it.</span>
                </div>
                ${
                  delivery === 'pickup' || cancelled
                    ? ''
                    : `<div class="trk-tracking">${trackingFieldHtml(o, `trkTracking-${o.id}`)}</div>`
                }
              </div>
            </div>
          </td></tr>`
        : ''
    }`;
}

function renderTracker() {
  const sale = $('#trackerSale').value;
  const q = ($('#trackerSearch').value || '').trim().toLowerCase();
  const pool = trackerOrders.filter(
    (o) =>
      (!sale || o.sale === sale) &&
      (!q || `${o.buyer} ${o.telegram} ${o.id} ${o.items.map((i) => i.label).join(' ')}`.toLowerCase().includes(q))
  );

  // Headline numbers across every sale, so nothing waiting is missed.
  const live = trackerOrders.filter((o) => o.status !== 'cancelled');
  const owing = live.filter(trackerTest('pay'));
  const overdue = owing.filter(isOverdue).length;
  const stat = (key, label, value, note) =>
    `<button class="stat stat-btn${trackerFilter === key ? ' on' : ''}" type="button" data-filter="${key}"><span>${label}</span><strong>${value}</strong>${note ? `<em>${note}</em>` : ''}</button>`;
  $('#trackerStats').innerHTML = [
    stat('bill', 'To Bill', live.filter(trackerTest('bill')).length, 'buyers'),
    stat(
      overdue ? 'overdue' : 'pay',
      'Awaiting Payment',
      money(owing.reduce((s, o) => s + o.total, 0)),
      `${owing.length} buyer${owing.length === 1 ? '' : 's'}${overdue ? ` · <b class="trk-overdue-note">${overdue} overdue</b>` : ''}`
    ),
    stat('pack', 'To Pack', live.filter(trackerTest('pack')).length, 'orders'),
    stat('ship', 'To Ship', live.filter(trackerTest('ship')).length, 'orders'),
    (() => {
      const held = live.filter(trackerTest('hold'));
      const buyers = new Set(held.map(holdKey)).size;
      return stat('hold', 'Holding', buyers, `buyer${buyers === 1 ? '' : 's'} · ${held.length} order${held.length === 1 ? '' : 's'}`);
    })(),
  ].join('');

  $('#trackerFilter').innerHTML = TRACKER_FILTERS.map(
    ([key, label, test]) =>
      `<button type="button" data-filter="${key}" class="${trackerFilter === key ? 'active' : ''}">${label} <span>${pool.filter(test).length}</span></button>`
  ).join('');

  const rows = pool.filter(trackerTest(trackerFilter)).sort(TRACKER_SORTS[trackerSort] || TRACKER_SORTS.newest);
  const saleTh = $('#trackerSaleTh');
  if (saleTh) saleTh.dataset.dir = trackerSort === 'oldest' ? 'up' : trackerSort === 'newest' ? 'down' : '';
  trackerVisible = rows;
  // A bulk action only ever touches orders you can see.
  const shown = new Set(rows.filter((o) => o.status !== 'cancelled').map((o) => o.id));
  for (const id of [...trackerPicked]) if (!shown.has(id)) trackerPicked.delete(id);
  renderTrackerBulk(shown.size);
  saveTrackerView();
  const empty = `<tr><td colspan="10"><div class="empty">${
    !trackerOrders.length
      ? 'No claim sale orders yet. They appear here by themselves after your next claim sale.'
      : trackerFilter === 'done'
        ? 'Shipped orders are archived here.'
        : trackerFilter === 'hold'
          ? 'Nobody is holding cards right now.'
          : 'Nothing here. Try another filter, or look in Holding or Archive.'
  }</div></td></tr>`;
  if (!rows.length) {
    $('#trackerBody').innerHTML = empty;
    return;
  }
  // Holding: one row per buyer (their held orders open underneath), longest-waiting first.
  $('#trackerBody').innerHTML = trackerFilter === 'hold' ? holdHtml(rows) : rows.map(trackerRow).join('');
}

// Holding's own quick filter: every buyer, buyers with cards still to pack, or ready parcels.
let holdPackFilter = 'all';
const HOLD_PACK_FILTERS = [
  ['all', 'All Buyers', () => true],
  ['unpacked', 'Not Packed', (g) => g.unpacked > 0],
  ['packed', 'All Packed', (g) => !g.unpacked && g.packed > 0],
];

function holdHtml(rows) {
  const groups = holdGroups(rows);
  const test = (HOLD_PACK_FILTERS.find((f) => f[0] === holdPackFilter) || HOLD_PACK_FILTERS[0])[2];
  const shown = groups.filter(test);
  // Select All Shown and the bulk buttons only reach the buyers in this view.
  trackerVisible = shown.flatMap((g) => g.orders);
  const keep = new Set(trackerVisible.map((o) => o.id));
  for (const id of [...trackerPicked]) if (!keep.has(id)) trackerPicked.delete(id);
  renderTrackerBulk(trackerVisible.filter((o) => o.status !== 'cancelled').length);
  const bar = `<tr class="hold-filter-row"><td colspan="10"><div class="hold-filter" role="group" aria-label="Show">${HOLD_PACK_FILTERS.map(
    ([key, label, t]) =>
      `<button type="button" data-hold-pack="${key}" class="${holdPackFilter === key ? 'active' : ''}" aria-pressed="${holdPackFilter === key}">${label} <span>${groups.filter(t).length}</span></button>`
  ).join('')}</div></td></tr>`;
  return (
    bar +
    (shown.length
      ? shown.map(holdGroupHtml).join('')
      : `<tr><td colspan="10"><div class="empty">${holdPackFilter === 'unpacked' ? 'Every held order is packed.' : 'No buyer has a fully packed parcel yet.'}</div></td></tr>`)
  );
}

$('#trackerBody').addEventListener('click', (e) => {
  const b = e.target.closest('[data-hold-pack]');
  if (!b) return;
  holdPackFilter = b.dataset.holdPack;
  renderTracker();
});

/* ---------------------------------------------------- holding, by buyer --- */

const holdKey = (o) => String(o.telegram || o.buyer || '').toLowerCase();
const holdOpen = new Set();

function holdGroups(rows) {
  const map = new Map();
  for (const o of rows) {
    const k = holdKey(o);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(o);
  }
  return [...map.entries()]
    .map(([key, orders]) => {
      orders.sort(TRACKER_SORTS.oldest);
      const since = orders[0].sale;
      return {
        key,
        orders,
        buyer: orders[0].buyer,
        telegram: orders[0].telegram,
        since,
        cards: orders.reduce((n, o) => n + o.items.length, 0),
        total: orders.reduce((n, o) => n + Number(o.total || 0), 0),
        unpaid: orders.filter((o) => o.status === 'awaiting payment').length,
        // Paid but not packed yet; a packed order is ready to go in the parcel.
        unpacked: orders.filter((o) => o.status === 'paid').length,
        packed: orders.filter((o) => o.status === 'packed').length,
        postagePaid: orders.some(isMailPaid),
        sales: [...new Set(orders.map((o) => o.sale))],
      };
    })
    .sort((a, b) => String(a.since).localeCompare(String(b.since)) || a.buyer.localeCompare(b.buyer));
}

function holdGroupHtml(g) {
  const open = holdOpen.has(g.key);
  const live = g.orders.filter((o) => o.status !== 'cancelled');
  const picked = live.length > 0 && live.every((o) => trackerPicked.has(o.id));
  const user = String(g.telegram || '').replace(/^@/, '');
  const sinceMs = Date.parse(String(g.since) + 'T00:00:00');
  const weeks = Number.isNaN(sinceMs) ? 0 : Math.floor((Date.now() - sinceMs) / (7 * 86400000));
  const waited = weeks >= 1 ? `${weeks} week${weeks === 1 ? '' : 's'}` : 'under a week';
  return `
    <tr class="trk-group${open ? ' open' : ''}${picked ? ' picked' : ''}" data-hold-group="${esc(g.key)}">
      <td colspan="10">
        <div class="hold-group">
          <input type="checkbox" class="trk-pick" data-hold-pick${picked ? ' checked' : ''} aria-label="Select all of ${esc(g.buyer)}'s held orders">
          <span class="bill-avatar">${esc((g.buyer || '?').charAt(0))}</span>
          <button class="hold-main" type="button" data-hold-toggle aria-expanded="${open}">
            <span class="hold-who"><b>${esc(g.buyer)}</b><span class="small muted">${user ? '@' + esc(user) : 'No username'}</span></span>
            <span class="hold-facts">
              <span><b>${g.orders.length}</b> order${g.orders.length === 1 ? '' : 's'} · <b>${g.cards}</b> card${g.cards === 1 ? '' : 's'} · ${g.sales.length} sale${g.sales.length === 1 ? '' : 's'}</span>
              <span class="small muted">Holding since ${esc(saleLabel(g.since))} (${waited})</span>
            </span>
            <span class="hold-tags">
              ${
                g.unpacked
                  ? `<span class="status hold-unpacked">${g.unpacked === g.orders.length ? (g.unpacked === 1 ? 'Not packed' : `None packed (${g.unpacked})`) : `${g.unpacked} not packed`}</span>`
                  : g.packed
                    ? '<span class="status hold-packed">All packed</span>'
                    : ''
              }
              ${g.postagePaid ? '<span class="status status-live">Postage paid</span>' : '<span class="status order-awaiting-payment">Postage not paid</span>'}
              ${g.unpaid ? `<span class="status order-cancelled">${g.unpaid} unpaid</span>` : ''}
              ${weeks >= 4 ? '<span class="status order-awaiting-payment">Over 4 weeks</span>' : ''}
            </span>
            <b class="hold-total">${money(g.total)}</b>
            <span class="row-toggle" aria-hidden="true">${open ? 'Hide' : 'Show'}</span>
          </button>
        </div>
      </td>
    </tr>
    ${open ? g.orders.map(trackerRow).join('') : ''}`;
}

$('#trackerBody').addEventListener('click', (e) => {
  const t = e.target.closest('[data-hold-toggle]');
  if (!t) return;
  const key = t.closest('[data-hold-group]').dataset.holdGroup;
  holdOpen.has(key) ? holdOpen.delete(key) : holdOpen.add(key);
  renderTracker();
});
$('#trackerBody').addEventListener('change', (e) => {
  if (!e.target.matches('[data-hold-pick]')) return;
  const key = e.target.closest('[data-hold-group]').dataset.holdGroup;
  for (const o of trackerVisible) {
    if (holdKey(o) !== key || o.status === 'cancelled') continue;
    e.target.checked ? trackerPicked.add(o.id) : trackerPicked.delete(o.id);
  }
  renderTracker();
});

function renderTrackerBulk(selectable) {
  const n = trackerPicked.size;
  $('#trackerBulk').classList.toggle('hidden', n === 0);
  $('#trackerBulkCount').textContent = `${n} selected`;
  const picked = trackerOrders.filter((o) => trackerPicked.has(o.id));
  for (const [act, step] of Object.entries(TRACKER_ADVANCE)) {
    const btn = $(`#trackerBulk [data-bulk="${act}"]`);
    const count = picked.filter((o) => o.status === step.from).length;
    btn.disabled = trackerBusy || count === 0;
    btn.textContent = `${{ paid: 'Mark Paid', packed: 'Mark Packed', shipped: 'Mark Shipped' }[act]}${count ? ` (${count})` : ''}`;
  }
  const all = $('#trackerAll');
  all.checked = selectable > 0 && n === selectable;
  all.indeterminate = n > 0 && n < selectable;
  all.disabled = selectable === 0;
}

/** Moves every selected order that's at the right step forward, one request each. */
async function runTrackerBulk(act) {
  const step = TRACKER_ADVANCE[act];
  const targets = trackerOrders.filter((o) => trackerPicked.has(o.id) && o.status === step.from);
  if (!targets.length) return;
  const skipped = trackerPicked.size - targets.length;
  if (
    targets.length > 1 &&
    !(await ask({
      title: `Mark ${targets.length} orders as ${step.done}?`,
      body: skipped ? `${skipped} selected order${skipped === 1 ? ' is' : 's are'} at a different step and will be left alone.` : '',
      ok: `Mark ${targets.length} ${step.done[0].toUpperCase()}${step.done.slice(1)}`,
    }))
  )
    return;
  trackerBusy = true;
  renderTrackerBulk(trackerPicked.size);
  let done = 0;
  const failed = [];
  for (const o of targets) {
    try {
      const updated = await api(`/api/admin/claim-orders/${encodeURIComponent(o.id)}`, {
        method: 'PATCH',
        body: JSON.stringify(step.patch),
      });
      trackerOrders = trackerOrders.map((x) => (x.id === o.id ? updated : x));
      trackerPicked.delete(o.id);
      done++;
    } catch (err) {
      failed.push(`${o.buyer}: ${err.message}`);
    }
  }
  trackerBusy = false;
  renderTracker();
  if (failed.length) toast(`${done} marked ${step.done}. ${failed.length} failed: ${failed[0]}`, true);
  else toast(`${done} order${done === 1 ? '' : 's'} marked ${step.done}`);
}

/** The orders on screen as plain text, e.g. a packing list for To Pack. */
function trackerListText() {
  const label = (TRACKER_FILTERS.find((f) => f[0] === trackerFilter) || TRACKER_FILTERS[0])[1];
  const lines = trackerVisible.map((o) => {
    const who = o.telegram ? `${o.buyer} (${o.telegram})` : o.buyer;
    const delivery = isHeld(o) ? 'hold' : o.delivery === 'Self-Pickup' ? 'pickup' : 'mail';
    return `• ${who} · ${saleLabel(o.sale)} · ${o.id} · ${delivery} · ${money(o.total)}\n   ${o.items.map((i) => i.label).join('\n   ')}`;
  });
  const cards = trackerVisible.reduce((n, o) => n + o.items.length, 0);
  return `${label} · ${trackerVisible.length} order${trackerVisible.length === 1 ? '' : 's'}, ${cards} card${cards === 1 ? '' : 's'}\n\n${lines.join('\n\n')}`;
}

async function loadClaimTracker() {
  try {
    const [list, settings] = await Promise.all([api('/api/admin/claim-orders'), api('/api/admin/settings')]);
    trackerLoadedAt = Date.now();
    trackerOrders = list;
    trackerSettings = settings;
    const current = $('#trackerSale').value;
    const sales = [...new Set(list.map((o) => o.sale).filter(Boolean))];
    $('#trackerSale').innerHTML =
      '<option value="">All sales</option>' +
      sales.map((d) => `<option value="${esc(d)}"${d === current ? ' selected' : ''}>${esc(saleLabel(d))} sale</option>`).join('');
    renderTracker();
  } catch (err) {
    toast(err.message, true);
  }
}

async function updateClaimOrder(id, patch) {
  try {
    const updated = await api(`/api/admin/claim-orders/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
    trackerOrders = trackerOrders.map((o) => (o.id === id ? updated : o));
    renderTracker();
    return updated;
  } catch (err) {
    toast(err.message, true);
    renderTracker();
    return null;
  }
}

$('#trackerSale').onchange = renderTracker;
$('#trackerSort').onchange = (e) => {
  trackerSort = e.target.value;
  renderTracker();
};
$('#trackerSaleTh').onclick = () => {
  trackerSort = trackerSort === 'newest' ? 'oldest' : 'newest';
  $('#trackerSort').value = trackerSort;
  renderTracker();
};
$('#trackerSearch').oninput = renderTracker;
$('#claimLeftovers').addEventListener('click', (e) => {
  const f = e.target.closest('[data-filter]');
  if (f && (f.closest('#trackerFilter') || f.closest('#trackerStats'))) {
    trackerFilter = trackerFilter === f.dataset.filter && f.closest('#trackerStats') ? 'open' : f.dataset.filter;
    renderTracker();
  }
});

$('#trackerBody').addEventListener('change', (e) => {
  const row = e.target.closest('[data-order]');
  if (!row) return;
  const id = row.dataset.order;
  if (e.target.matches('[data-pick]')) {
    e.target.checked ? trackerPicked.add(id) : trackerPicked.delete(id);
    row.classList.toggle('picked', e.target.checked);
    renderTrackerBulk(trackerVisible.filter((o) => o.status !== 'cancelled').length);
    return;
  }
  if (e.target.matches('[data-delivery]')) return updateClaimOrder(id, { delivery: e.target.value });
  const tick = e.target.dataset.tick;
  if (!tick) return;
  const on = e.target.checked;
  const status = {
    paid: on ? 'paid' : 'awaiting payment',
    packed: on ? 'packed' : 'paid',
    shipped: on ? 'mailed' : 'packed',
  }[tick];
  if (tick === 'billed') return updateClaimOrder(id, { billed: on });
  if (status === 'mailed') return markClaimMailed(id);
  updateClaimOrder(id, status === 'paid' && on ? { status, billed: true } : { status });
});

/** Marks a claim order shipped, asking for the tracking number first when it's mailed. */
async function markClaimMailed(id) {
  const o = trackerOrders.find((x) => x.id === id);
  if (!o) return null;
  if (o.delivery === 'Self-Pickup') return updateClaimOrder(id, { status: 'mailed' });
  const trackingNumber = await askMailed(o);
  if (trackingNumber === null) {
    renderTracker(); // closed: leave it unshipped
    return null;
  }
  return updateClaimOrder(id, trackingNumber ? { status: 'mailed', trackingNumber } : { status: 'mailed' });
}

$('#trackerBody').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !e.target.matches('[data-tracking]')) return;
  e.preventDefault();
  const save = e.target.closest('.tracking-row').querySelector('[data-save-tracking]');
  if (save) save.click();
});

$('#trackerBody').addEventListener('click', async (e) => {
  const row = e.target.closest('[data-order]') || (e.target.closest('.trk-detail') || {}).previousElementSibling;
  if (!row) return;
  const id = row.dataset.order;
  const onRow = row.matches('tr.trk-row') && !e.target.closest('button, a, input, select, label, textarea');
  if (e.target.closest('[data-expand]') || onRow) {
    if (onRow && window.getSelection && String(window.getSelection())) return; // selecting text, not opening
    trackerOpen.has(id) ? trackerOpen.delete(id) : trackerOpen.add(id);
    return renderTracker();
  }
  const unclaim = e.target.closest('[data-unclaim]');
  if (unclaim) {
    const o = trackerOrders.find((x) => x.id === id);
    const item = o && o.items.find((i) => String(i.id) === unclaim.dataset.unclaim);
    if (!item) return;
    const last = o.items.length === 1;
    const paid = o.status !== 'awaiting payment';
    if (
      !(await ask({
        title: `Unclaim "${item.label}" (${money(item.price)}) from ${o.buyer}?`,
        body:
          'It comes off the bill and goes on /leftovers.' +
          (last ? ' It is their only card on this order, so the order is deleted.' : ' The bill is marked unbilled so you can send the new total.') +
          (paid ? '\n\nThis order is already paid; refund the buyer yourself.' : ''),
        ok: 'Unclaim',
        danger: true,
      }))
    )
      return;
    unclaim.disabled = true;
    try {
      const res = await api(`/api/admin/claim-orders/${encodeURIComponent(id)}/items/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
      trackerOrders = res.order ? trackerOrders.map((x) => (x.id === id ? res.order : x)) : trackerOrders.filter((x) => x.id !== id);
      if (!res.order) trackerOpen.delete(id);
      renderTracker();
      toast(`${res.name} unclaimed and listed on /leftovers${res.orderDeleted ? '; order deleted' : ''}`);
    } catch (err) {
      unclaim.disabled = false;
      toast(err.message, true);
    }
    return;
  }
  const o = trackerOrders.find((x) => x.id === id);
  if (!o) return;
  const nextBtn = e.target.closest('[data-next]');
  if (nextBtn) {
    const act = nextBtn.dataset.next;
    if (act === 'copy') return copyTrackerBill(o);
    const step = TRACKER_ADVANCE[act];
    if (!step || o.status !== step.from) return;
    nextBtn.disabled = true;
    const updated = act === 'shipped' ? await markClaimMailed(id) : await updateClaimOrder(id, step.patch);
    if (updated) toast(`${o.buyer}'s order marked ${step.done}`);
    return;
  }
  const saveTracking = e.target.closest('[data-save-tracking]');
  if (saveTracking) {
    const input = saveTracking.closest('.tracking-row').querySelector('[data-tracking]');
    saveTracking.disabled = true;
    const updated = await updateClaimOrder(id, { trackingNumber: input.value.trim() });
    if (updated) toast(updated.trackingNumber ? `Tracking number saved for ${o.buyer}` : 'Tracking number removed');
    return;
  }
  if (e.target.closest('[data-restore-claim]')) return openRestore(o.id);
  if (e.target.closest('[data-copy]')) return copyTrackerBill(o);
  if (e.target.closest('[data-remind]')) {
    if (await copyToClipboard(trackerReminder(o))) toast(`Copied a payment reminder for ${o.buyer}`);
    else toast('Could not copy the reminder.', true);
  }
});

$('#trackerAll').onchange = (e) => {
  for (const o of trackerVisible) {
    if (o.status === 'cancelled') continue;
    e.target.checked ? trackerPicked.add(o.id) : trackerPicked.delete(o.id);
  }
  renderTracker();
};

$('#trackerBulk').onclick = (e) => {
  const b = e.target.closest('[data-bulk]');
  if (!b || b.disabled) return;
  const act = b.dataset.bulk;
  if (act === 'clear') {
    trackerPicked.clear();
    return renderTracker();
  }
  if (act === 'all') {
    trackerVisible.filter((o) => o.status !== 'cancelled').forEach((o) => trackerPicked.add(o.id));
    return renderTracker();
  }
  runTrackerBulk(act);
};

$('#trackerCopyList').onclick = async () => {
  if (!trackerVisible.length) return toast('Nothing to copy in this view.', true);
  if (await copyToClipboard(trackerListText())) toast(`Copied ${trackerVisible.length} order${trackerVisible.length === 1 ? '' : 's'} as a list`);
  else toast('Could not copy the list.', true);
};

const claimTabActive = () => $('#claimLeftovers').classList.contains('active');

// "/" jumps to the search box on the Claim Sales page; Escape clears it.
document.addEventListener('keydown', (e) => {
  if (!claimTabActive() || e.ctrlKey || e.metaKey || e.altKey) return;
  const typing = e.target.closest && e.target.closest('input, textarea, select, [contenteditable="true"]');
  if (e.key === '/' && !typing && !document.querySelector('.modal-bg.show')) {
    e.preventDefault();
    $('#trackerSearch').focus();
  } else if (e.key === 'Escape' && e.target === $('#trackerSearch') && e.target.value) {
    e.target.value = '';
    renderTracker();
  }
});

// Coming back to the tab (e.g. after sending bills in Telegram) picks up new claims and
// payments, unless a bulk action is still running.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !claimTabActive() || trackerBusy) return;
  if (Date.now() - trackerLoadedAt > 60 * 1000) loadClaimTracker();
});

/* ------------------------------------------- add a claim from leftovers --- */
// A leftover someone bought directly (a DM, a deal at a show): onto their bill, at the
// price agreed (claimSale.sellLeftover).

let slPicked = null;
const slSellable = (p) => p.channel === 'claim' && p.qty > 0 && ['live', 'hidden', 'draft'].includes(p.status);

function slRenderPicked() {
  const p = slPicked;
  $('#slPicked').classList.toggle('hidden', !p);
  $('#slSearch').classList.toggle('hidden', Boolean(p));
  $('#slResults').innerHTML = '';
  if (!p) return;
  $('#slPicked').innerHTML = `${p.image ? `<img src="${esc(p.image)}" alt="">` : ''}
    <div><b>${esc(p.name)}</b><div class="small muted">${esc([p.number, p.set, p.variant !== 'Normal' ? p.variant : ''].filter(Boolean).join(' · '))}</div>
      <div class="small muted">Listed at ${money(p.price)}${p.status === 'live' ? '' : ' · not on the site'}</div></div>
    <button type="button" class="btn" data-sl-change>Change</button>`;
  $('#slPriceHint').textContent = `Listed at ${money(p.price)}. Change it if you agreed a different price.`;
}

function slRenderResults() {
  const q = $('#slSearch').value.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const list = productCache
    .filter(slSellable)
    .filter((p) => !words.length || words.every((w) => [p.name, p.number, p.set, p.variant].join(' ').toLowerCase().includes(w)))
    .slice(0, 8);
  $('#slResults').innerHTML = !productCache.some(slSellable)
    ? '<div class="small muted sl-empty">No leftovers in stock right now.</div>'
    : list.length
      ? list
          .map(
            (p) => `<button type="button" class="sl-result" data-sl-pick="${esc(p.id)}">
              ${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy">` : '<span class="sl-noimg"></span>'}
              <span><b>${esc(p.name)}</b> <span class="muted">${esc([p.number, p.set].filter(Boolean).join(' · '))}</span></span>
              <span class="sl-price">${money(p.price)}</span>
            </button>`
          )
          .join('')
      : '<div class="small muted sl-empty">No leftover matches that.</div>';
}

/** Opens the form, with `productId` already picked when it came from a leftover's row. */
async function openSellLeftover(productId = '') {
  $('#slError').classList.add('hidden');
  $('#slBuyer').value = '';
  $('#slSearch').value = '';
  $('#slPriceHint').textContent = 'Change it if you agreed a different price.';
  try {
    if (!productCache.length || productId) productCache = await api('/api/admin/products');
    if (!trackerOrders.length) trackerOrders = await api('/api/admin/claim-orders');
  } catch (err) {
    return toast(err.message, true);
  }
  const handles = [...new Set(trackerOrders.map((o) => o.telegram).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  $('#slBuyers').innerHTML = handles.map((h) => `<option value="${esc(h)}">`).join('');
  slPicked = productId ? productCache.find((p) => p.id === productId && slSellable(p)) || null : null;
  $('#slPrice').value = slPicked ? slPicked.price : '';
  slRenderPicked();
  if (!slPicked) slRenderResults();
  openModal('#sellLeftoverModal');
  (slPicked ? $('#slBuyer') : $('#slSearch')).focus();
}

$('#slSearch').addEventListener('input', slRenderResults);
$('#sellLeftoverModal').addEventListener('click', (e) => {
  const pick = e.target.closest('[data-sl-pick]');
  if (pick) {
    slPicked = productCache.find((p) => p.id === pick.dataset.slPick) || null;
    if (slPicked) $('#slPrice').value = slPicked.price;
    slRenderPicked();
    $('#slBuyer').focus();
    return;
  }
  if (e.target.closest('[data-sl-change]')) {
    slPicked = null;
    slRenderPicked();
    slRenderResults();
    $('#slSearch').focus();
  }
});
$('#slSave').addEventListener('click', async () => {
  const err = (m) => {
    $('#slError').textContent = m;
    $('#slError').classList.remove('hidden');
  };
  if (!slPicked) return err('Pick the card they bought.');
  const buyer = $('#slBuyer').value.trim();
  if (!buyer) return err('Enter the buyer\'s @username.');
  const price = Number($('#slPrice').value);
  if (!(price > 0)) return err('Enter the price they are paying.');
  $('#slSave').disabled = true;
  try {
    const r = await api('/api/admin/claim-sales/sell-leftover', {
      method: 'POST',
      body: JSON.stringify({ productId: slPicked.id, buyer, price }),
    });
    closeModals();
    toast(`${r.name} (${money(r.price)}) added to ${r.buyer}'s ${r.newBill ? 'new bill' : 'bill'} ${r.orderId}. Send them the updated bill.`);
    productCache = productCache.filter((p) => p.id !== slPicked.id);
    if (claimTabActive()) loadClaimTracker();
    else loadProducts();
  } catch (e) {
    err(e.message);
  } finally {
    $('#slSave').disabled = false;
  }
});
$('#claimAddFromLeftovers').addEventListener('click', () => openSellLeftover());

/* -------------------------------------------------- claim sale leftovers --- */

let claimListings = [];
let claimMeta = { channel: '', date: '', listing: true };

const ON_SITE = {
  listed: '<span class="status status-live">Listed</span>',
  pulled: '<span class="status status-hidden">Pulled (claimed late)</span>',
  expired: '<span class="status status-hidden">Taken down after 1 week</span>',
  claimed: '<span class="status status-sold">Not listed</span>',
  unclaimed: '<span class="status status-live">Listed (unclaimed)</span>',
};

/** The "On the site" cell: where the card is, plus what a late claim did to it. */
function claimOnSiteHtml(l) {
  const buyer = esc(l.buyer || 'a buyer');
  if (l.onSite === 'pulled' && l.lateClaim === 'sold') {
    return `<span class="status status-sold">Sold on the site</span>
      <div class="small claim-conflict">&#9888; Claimed by ${buyer} but already sold on the site — sort it out with them.</div>`;
  }
  if (l.onSite === 'pulled') {
    const what =
      l.action === 'pulled-billed'
        ? `Pulled from the site · billed to ${buyer}`
        : l.action === 'billed'
          ? `Already off the site · billed to ${buyer}`
          : l.billed
            ? `Claimed late · on ${l.status === 'claimed' ? buyer + "'s" : 'a'} bill`
            : // Billed when it was pulled; that bill has since been removed. Nothing re-bills it.
              "Claimed late, but it's on nobody's bill now (the bill was removed). Re-list it from Products if it's still for sale.";
    return `${ON_SITE.pulled}<div class="small muted claim-note">${what}</div>`;
  }
  const base = l.onSite
    ? ON_SITE[l.onSite] || esc(l.onSite)
    : l.status !== 'leftover'
      ? '<span class="small muted">—</span>'
      : claimMeta.listing === false
        ? '<span class="small muted">Not listed: automatic listing is off in Settings. Tick it to list it now.</span>'
        : '<span class="small muted">Lists automatically 2 hours after posting</span>';
  if (l.action === 'billed') return `${base}<div class="small muted claim-note">Added to ${buyer}'s bill</div>`;
  // Comments still say claimed, but the seller took the card off this buyer's bill by hand
  // (or, for an old row, the claim came before it was listed): deliberately not re-billed.
  if (l.status === 'claimed' && !l.billed && ['unclaimed', 'expired'].includes(l.onSite)) {
    return `${base}<div class="small muted claim-note">Not billed: you took this card off ${buyer}'s bill.</div>`;
  }
  return base;
}

/** A conflict or other late claim worth keeping in view (the table scrolls sideways on a phone). */
function claimLateLine(l) {
  const buyer = esc(l.buyer || 'a buyer');
  const name = `<b>${esc(l.parsed.name)}</b>`;
  if (l.onSite === 'pulled' && l.lateClaim === 'sold') {
    return `&#9888; ${name}: claimed by ${buyer} but already sold on the site. Sort it out with them.`;
  }
  if (l.action === 'pulled-billed') return `${name}: pulled from the site and billed to ${buyer}.`;
  if (l.action === 'billed' && l.onSite === 'pulled') return `${name}: already off the site, billed to ${buyer}.`;
  return '';
}

function claimRowHtml(l, i) {
  const canList = l.status === 'leftover' && !l.onSite;
  const outcome =
    l.status === 'claimed'
      ? `<span class="status status-sold">Claimed</span>${l.price != null ? ` <b>${money(l.price)}</b>` : ''}`
      : '<span class="status status-live">Leftover</span>';
  const onSite = claimOnSiteHtml(l);
  return `
    <tr>
      <td>${canList ? `<input type="checkbox" data-claim-pick="${i}" checked style="width:auto;min-height:0" aria-label="List ${esc(l.parsed.name)}">` : ''}</td>
      <td><b>${esc(l.parsed.name)}</b><div class="small muted">${esc(l.parsed.set)}${l.parsed.number ? ' &middot; #' + esc(l.parsed.number) : ''}${l.parsed.variant !== 'Normal' ? ' &middot; ' + esc(l.parsed.variant) : ''}</div>
        <div class="claim-onsite-narrow">${l.status === 'claimed' ? `<span class="status status-sold">Claimed</span> ` : ''}${onSite}</div></td>
      <td class="small muted claim-caption">${esc(l.caption)}</td>
      <td>${money(l.parsed.price)}</td>
      <td>${outcome}<div class="small muted" style="margin-top:4px">${esc(l.reason)}</div></td>
      <td>${onSite}</td>
      <td>${l.link ? `<a href="${esc(l.link)}" target="_blank" rel="noopener">Open &nearr;</a>` : ''}</td>
    </tr>`;
}

function renderClaimResults() {
  const claimed = claimListings.filter((l) => l.status === 'claimed').length;
  const leftover = claimListings.filter((l) => l.status === 'leftover').length;
  const listable = claimListings.filter((l) => l.status === 'leftover' && !l.onSite).length;

  $('#claimResults').classList.remove('hidden');
  $('#claimSummary').textContent = claimListings.length
    ? `${claimListings.length} cards posted · ${claimed} claimed · ${leftover} leftover`
    : 'No card posts found that day';
  $('#claimSubtext').textContent = `${claimMeta.channel} on ${claimMeta.date}`;
  // Late claims stay listed above the table until the next scan, so a conflict isn't only
  // in a toast or a column that's off-screen on a phone.
  const lateLines = claimListings.map(claimLateLine).filter(Boolean);
  const lateBox = $('#claimLateNotice');
  lateBox.classList.toggle('hidden', !lateLines.length);
  lateBox.classList.toggle('error', claimListings.some((l) => l.onSite === 'pulled' && l.lateClaim === 'sold'));
  lateBox.innerHTML = lateLines.length
    ? `<b>Claimed on Telegram after going on the site</b><ul class="claim-late-list">${lateLines.map((x) => `<li>${x}</li>`).join('')}</ul>`
    : '';
  $('#claimBody').innerHTML = claimListings.length
    ? claimListings.map(claimRowHtml).join('')
    : '<tr><td colspan="7" class="muted">Nothing to show. Check the date and the Claim Sale Channel in Settings.</td></tr>';
  $('#claimAll').checked = listable > 0;
  $('#claimImport').disabled = listable === 0;
}

$('#claimScan').onclick = async () => {
  const button = $('#claimScan');
  const date = $('#claimDate').value;
  if (!date) return toast('Pick the sale date first.', true);
  button.disabled = true;
  button.textContent = 'Scanning… this can take a minute';
  try {
    const res = await api('/api/admin/claim-sales/scan', { method: 'POST', body: JSON.stringify({ date }) });
    claimListings = res.listings;
    claimMeta = { channel: res.channel, date: res.date, listing: res.listing !== false };
    renderClaimResults();
    loadClaimTracker(); // the scan adds any missing claims (and late claims) to orders
    // Cards claimed on Telegram after they went on the site, handled by this scan.
    const late = res.lateClaims || [];
    if (late.length) {
      const pulled = late.filter((x) => x.action === 'pulled-billed').length;
      const billed = late.filter((x) => x.action === 'billed').length;
      const conflicts = late.filter((x) => x.action === 'conflict-sold').length;
      const parts = [];
      if (pulled) parts.push(`${pulled} pulled from the site and billed`);
      if (billed) parts.push(`${billed} already off the site, billed`);
      if (conflicts) parts.push(`${conflicts} already sold on the site (not billed, see the list above the table)`);
      toast(`Late claims: ${parts.join(' · ')}`, conflicts > 0, 7000);
    }
  } catch (err) {
    toast(err.message, true);
  } finally {
    button.disabled = false;
    button.textContent = 'Load This Sale';
  }
};

$('#claimAll').onchange = () => {
  $$('[data-claim-pick]').forEach((box) => (box.checked = $('#claimAll').checked));
};

$('#claimImport').onclick = async () => {
  const picked = $$('[data-claim-pick]').filter((box) => box.checked).map((box) => Number(box.dataset.claimPick));
  if (!picked.length) return toast('Tick at least one leftover to list.', true);

  const button = $('#claimImport');
  button.disabled = true;
  button.textContent = 'Listing…';
  try {
    const res = await api('/api/admin/claim-sales/list-now', {
      method: 'POST',
      body: JSON.stringify({ postIds: picked.map((i) => claimListings[i].postId) }),
    });
    toast(`Listed ${res.listed} card${res.listed === 1 ? '' : 's'} on /leftovers`);
    for (const i of picked) claimListings[i].onSite = 'listed';
    renderClaimResults();
  } catch (err) {
    toast(err.message, true);
  } finally {
    button.disabled = false;
    button.textContent = 'List ticked cards now';
  }
};

/** What one Telegram check did, in words; only the things that happened. */
function claimRunParts(r) {
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const parts = [];
  if (r.claimed) parts.push(`added ${plural(r.claimed, 'new claim')} to bills`);
  if (r.pulled) {
    parts.push(`handled ${plural(r.pulled, 'late claim')}${r.conflicts ? ` (${r.conflicts} already sold on the site)` : ''}`);
  }
  if (r.listed) parts.push(`listed ${plural(r.listed, 'leftover')}`);
  if (r.expired) parts.push(`took down ${plural(r.expired, 'leftover')} after a week`);
  return parts.length ? parts.join(', ') : 'nothing new';
}

async function loadClaimStatus() {
  const box = $('#claimStatus');
  try {
    const s = await api('/api/admin/claim-sales/status');
    const r = s.lastRun;
    const when = r ? new Date(r.at).toLocaleString() : '';
    if (!s.userbotConfigured) {
      box.className = 'notice warn';
      box.innerHTML = '<b>Not running:</b> the Telegram userbot isn\'t set up on the server, so leftovers can\'t be read. Log it in and set <code>TELEGRAM_USERBOT_SESSION</code> on Railway.';
    } else if (!r) {
      box.className = 'notice';
      box.textContent = 'Waiting for the first automatic check (runs a couple of minutes after the server starts).';
    } else if (!r.ok && r.skipped) {
      box.className = 'notice';
      box.innerHTML = `<b>Last check skipped</b> (${esc(when)}): ${esc(r.error)}`;
    } else if (!r.ok) {
      box.className = 'notice error';
      box.innerHTML = `<b>Last check failed</b> (${esc(when)}): ${esc(r.error)}${/session|auth|AUTH_KEY|invalidated/i.test(r.error) ? '<br>The userbot needs logging in again: run <code>npm run telegram-userbot-login-qr</code> and update <code>TELEGRAM_USERBOT_SESSION</code> on Railway.' : ''}`;
    } else {
      box.className = 'notice';
      box.innerHTML = `<b>Working.</b> Last checked ${esc(when)}: read ${r.postsSeen} card posts from the last week; ${claimRunParts(r)}.${r.deferred ? ` ${r.deferred} more post${r.deferred === 1 ? '' : 's'} will be re-checked on the next run.` : ''}`;
    }
    if (s.userbotConfigured && s.enabled === false) {
      // Switched off on purpose in Settings: only listing stops, so say so plainly.
      box.insertAdjacentHTML(
        'beforeend',
        '<div style="margin-top:6px"><b>Listing leftovers is off</b> in <a href="#" data-goto="telegram">Telegram settings</a>: unclaimed cards aren\'t put on /leftovers. Claimed cards are still added to bills, and cards claimed after they were listed are still taken down and billed.</div>'
      );
    }
  } catch (err) {
    box.className = 'notice error';
    box.textContent = err.message;
  }
}

$('#claimRunNow').onclick = async () => {
  const button = $('#claimRunNow');
  button.disabled = true;
  button.textContent = 'Checking…';
  try {
    const res = await api('/api/admin/claim-sales/run', { method: 'POST', body: '{}' });
    const did = claimRunParts(res);
    toast(
      did === 'nothing new' ? 'Up to date: nothing new' : did.charAt(0).toUpperCase() + did.slice(1),
      Boolean(res.conflicts),
      res.pulled ? 7000 : 0
    );
  } catch (err) {
    // 409: a check is already running. Not an error.
    toast(err.message, err.status !== 409);
  } finally {
    loadClaimStatus();
    loadClaimTracker();
    button.disabled = false;
    button.textContent = 'Check Telegram Now';
  }
};

/* ---------------------------------------------------------------- wiring --- */

// "More" menus close after a choice, or on a click anywhere else.
document.addEventListener('click', (e) => {
  $$('details.menu[open]').forEach((menu) => {
    if (!menu.contains(e.target) || e.target.closest('.menu-list .btn')) menu.removeAttribute('open');
  });
});

/* ------------------------------------------------------------ navigation --- */

// Each page belongs to one menu item; pages in the same group share a row of sub-tabs.
const TAB_GROUP = {
  today: 'today',
  orders: 'orders',
  claimLeftovers: 'orders',
  scan: 'orders',
  postSale: 'orders',
  products: 'products',
  credit: 'customers',
  promoCodes: 'customers',
  reviews: 'customers',
  telegram: 'telegram',
  tradeShows: 'shows',
  analytics: 'analytics',
  settings: 'settings',
};
// Old links (bookmarks, other code) to pages that were renamed.
const TAB_ALIAS = { dashboard: 'today', claimScan: 'scan' };
let currentTab = 'today';

function showTab(name, { updateHash = true } = {}) {
  const tab = TAB_ALIAS[name] || name;
  if (!TAB_GROUP[tab] || !$(`#${tab}.admin-tab`)) return;
  currentTab = tab;
  $$('.admin-tab').forEach((t) => t.classList.toggle('active', t.id === tab));
  $$('.admin-nav [data-nav-group]').forEach((b) => {
    const on = b.dataset.navGroup === TAB_GROUP[tab];
    b.classList.toggle('active', on);
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  $$('.subnav [data-admin-tab]').forEach((b) => {
    const on = b.dataset.adminTab === tab;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  });
  if (updateHash) {
    try {
      history.replaceState(null, '', tab === 'today' ? location.pathname : `#${tab}`);
    } catch { /* not important */ }
  }
  window.scrollTo(0, 0);

  if (tab === 'today') loadToday();
  if (tab === 'products') loadProducts();
  if (tab === 'claimLeftovers') loadClaimTracker();
  if (tab === 'scan') loadClaimStatus();
  if (tab === 'postSale') loadBotSale();
  if (tab === 'orders') loadOrders();
  if (tab === 'analytics') loadAnalytics();
  if (tab === 'tradeShows') loadTradeShows();
  if (tab === 'reviews') loadReviews();
  if (tab === 'promoCodes') loadPromoCodes();
  // Unsaved edits survive a trip to another page; only reload when there are none.
  if (SETTINGS_PAGES[tab] && !settingsDirty) loadSettings();
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-admin-tab]');
  if (!b) return;
  e.preventDefault();
  showTab(b.dataset.adminTab);
});
window.addEventListener('hashchange', () => {
  const name = location.hash.slice(1);
  if (name && name !== currentTab) showTab(name, { updateHash: false });
});

$$('.open-product-modal').forEach((b) => (b.onclick = () => openProductModal()));
$('#saveProduct').onclick = saveProduct;
$('#openTradeShowModal').onclick = () => openTradeShowModal();
$('#saveTradeShow').onclick = saveTradeShow;
$('#openPromoModal').onclick = () => openPromoModal();
$('#savePromo').onclick = savePromo;
$('#adminProductSearch').oninput = () => {
  inventoryPage = 1;
  renderInventory();
};
$('#adminSetFilter').onchange = () => {
  inventoryPage = 1;
  renderInventory();
};
$('#refreshOrders').onclick = loadOrders;
const resetOrdersPage = () => {
  ordersPage = 1;
  renderOrders();
};
$('#orderSort').onchange = resetOrdersPage;
$('#orderSearch').oninput = resetOrdersPage;
$('#orderFrom').onchange = resetOrdersPage;
$('#orderTo').onchange = resetOrdersPage;

$('#logout').onclick = async () => {
  try {
    await api('/api/admin/logout', { method: 'POST' });
  } catch { /* leaving anyway */ }
  window.location.href = '/';
};

$$('.modal-close').forEach((b) => (b.onclick = closeModals));
$$('.modal-bg').forEach((m) => {
  m.onclick = (e) => {
    if (e.target === m) closeModals();
  };
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  // Escape answers an open question box first, leaving the window behind it open.
  if (askDone) return askDone(false);
  closeModals();
});

loadProducts();
loadOrders();
loadAnalytics();
loadTradeShows();
loadPromoCodes();
loadSettings();
// Open the page named in the address (e.g. /admin#orders), or Today. Today also fills
// the menu badges, so load it even when another page opens first.
{
  const start = TAB_ALIAS[location.hash.slice(1)] || location.hash.slice(1);
  if (start && TAB_GROUP[start] && start !== 'today') {
    showTab(start, { updateHash: false });
    loadToday();
    // "#settings" is also a section's id, so the browser would scroll down to it on load.
    window.addEventListener('load', () => window.scrollTo(0, 0));
  } else {
    showTab('today', { updateHash: false });
  }
}


/* ------------------------------------------------------------ post a sale --- */
// The seller prepares a claim sale and the bot posts it (src/claimPoster.js).

let botSale = null;
let botSaleTimer = null;
const bsSuggest = new Map(); // card id -> suggested title

async function loadBotSale() {
  try {
    const d = await api('/api/admin/bot-sale');
    botSale = d;
    renderBotSale();
  } catch (err) {
    toast(err.message, true);
  }
  clearTimeout(botSaleTimer);
  // While a sale is scheduled or posting, keep the progress fresh.
  if (botSale && botSale.sale && ['scheduled', 'running'].includes(botSale.sale.status) && currentTab === 'postSale') {
    botSaleTimer = setTimeout(loadBotSale, 5000);
  }
}

const sgLocal = (iso) => {
  if (!iso) return '';
  const d = new Date(Date.parse(iso) + 8 * 3600e3);
  return d.toISOString().slice(0, 16);
};
const fromSgLocal = (v) => (v ? new Date(Date.parse(v + ':00Z') - 8 * 3600e3).toISOString() : '');
const sgWhen = (iso) =>
  iso ? new Date(iso).toLocaleString('en-SG', { timeZone: 'Asia/Singapore', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '';

function renderBotSale() {
  const d = botSale;
  const ch = d.channel || {};
  $('#bsChannel').innerHTML = ch.ok
    ? `<div class="notice">Posting to <b>${esc(ch.title || ch.chat)}</b> (${esc(ch.chat)}) as your bot.</div>`
    : `<div class="notice warn"><b>The bot can't post yet:</b> ${esc(ch.problem || 'unknown problem')}</div>`;

  const s = d.sale;
  const editable = !s || ['draft', 'scheduled', 'paused'].includes(s.status);
  const running = s && s.status === 'running';
  const cards = s ? s.cards : [];
  const queued = cards.filter((c) => c.status === 'queued');

  // Status bar
  let status = '';
  if (!s) {
    const last = d.last;
    status = last && last.status === 'done'
      ? `<div class="notice">Your last sale finished: ${last.posted} card${last.posted === 1 ? '' : 's'} posted. Add photos to prepare the next one.</div>`
      : '';
  } else if (s.status === 'scheduled') {
    status = `<div class="notice ok"><b>Scheduled</b> for ${esc(sgWhen(s.startAt))} · ${cards.length} card${cards.length === 1 ? '' : 's'}</div>`;
  } else if (running) {
    const left = s.nextAt ? Math.max(0, Math.round((Date.parse(s.nextAt) - Date.now()) / 1000)) : 0;
    status = `<div class="notice ok"><b>Posting now:</b> ${s.posted} of ${cards.length} cards posted${queued.length ? ` · next in ${left}s` : ' · finishing up'}
      <div class="bs-progress"><span style="width:${cards.length ? Math.round((s.posted / cards.length) * 100) : 0}%"></span></div></div>`;
  } else if (s.status === 'paused') {
    status = `<div class="notice error"><b>Paused</b> · ${s.posted} of ${cards.length} cards posted${s.error ? `<br>${esc(s.error)}` : ''}</div>`;
  }
  $('#bsStatus').innerHTML = status;

  // Cards
  $('#bsAddLabel').classList.toggle('disabled', running);
  $('#bsAdd').disabled = running;
  $('#bsAddPairLabel').classList.toggle('disabled', running);
  $('#bsAddPair').disabled = running;
  $('#bsCards').innerHTML = cards.length
    ? cards
        .map((c, i) => {
          const posted = c.status === 'posted';
          const sug = bsSuggest.get(c.id);
          const miss = bsMissingText(c);
          const above = cards[i - 1];
          // "Back of the card above": for a hit's back photo added as a card of its own
          // (offered until the card is named, so a long bulk sale isn't full of these buttons).
          const canMerge = !posted && !running && !c.backPhoto && !String(c.title || '').trim() && above && above.status === 'queued' && !above.backPhoto;
          const photos = c.backPhoto
            ? `<div class="bs-photos two">
                <img src="${esc(c.photo)}" alt="Front" loading="lazy">
                <img src="${esc(c.backPhoto)}" alt="Back" loading="lazy">
                ${posted || running ? '' : `<div class="bs-photo-btns">
                  <button type="button" class="link" data-swap title="Swap front and back">⇄ Swap</button>
                  <button type="button" class="link" data-unback title="Remove the back photo">✕ Back</button>
                </div>`}
              </div>`
            : `<div class="bs-photos">
                <img src="${esc(c.photo)}" alt="" loading="lazy">
                ${posted || running ? '' : '<button type="button" class="bs-addback" data-addback title="Add a photo of the back (posts the card as a 2-photo album)">+ Back</button>'}
              </div>`;
          return `<div class="bs-card${posted ? ' posted' : ''}${miss ? ' incomplete' : ''}${c.backPhoto ? ' pair' : ''}" data-card="${c.id}">
            <span class="bs-n">${i + 1}</span>
            ${photos}
            <div class="bs-fields">
              <input class="bs-title" value="${esc(c.title)}" placeholder="Card name, number, set" aria-label="Card ${i + 1} name"${posted ? ' disabled' : ''}>
              <div class="bs-price"><span>$</span><input type="number" min="0" step="0.5" class="bs-pr" value="${c.price > 0 ? esc(c.price) : ''}" placeholder="Price" aria-label="Card ${i + 1} price"${posted ? ' disabled' : ''}></div>
              ${miss ? `<div class="bs-miss">${miss}</div>` : ''}
              ${sug && sug !== c.title && !posted ? `<div class="bs-sug">Did you mean <b>${esc(sug)}</b>? <button type="button" class="link" data-use="${esc(sug)}">Use it</button></div>` : ''}
            </div>
            <div class="bs-btns">${
              posted
                ? '<span class="status order-completed">Posted</span>'
                : `<button type="button" class="btn" data-move="-1" title="Move up" aria-label="Move up"${i === 0 ? ' disabled' : ''}>↑</button>
                   <button type="button" class="btn" data-move="1" title="Move down" aria-label="Move down">↓</button>
                   ${canMerge ? `<button type="button" class="btn" data-merge title="This photo is the back of card ${i}: attach it there">Back of ${i}</button>` : ''}
                   <button type="button" class="btn" data-test title="Send this card to your admin chat to see how it looks">Test</button>
                   <button type="button" class="btn" data-remove title="Remove" aria-label="Remove">✕</button>`
            }</div>
          </div>`;
        })
        .join('')
    : '<div class="empty small muted">No cards yet. Tap <b>Add Photos</b> and pick your card photos.</div>';

  // Summary
  const sum = bsSummary(cards);
  $('#bsSummary').innerHTML = sum.html;

  // When
  const set = (id, v) => { const el = $(id); if (document.activeElement !== el) el.value = v; el.disabled = !editable; };
  const dflt = botSale.defaults || {};
  set('#bsStart', s ? sgLocal(s.startAt) : '');
  set('#bsInterval', s ? s.intervalSec : dflt.intervalSec || 30);
  const n = queued.length;
  const secs = s ? s.intervalSec : dflt.intervalSec || 30;
  const mins = Math.max(1, Math.round(((n - 1) * secs) / 60));
  $('#bsEstimate').textContent = !n ? '' : n === 1 ? '1 card, posted straight away.' : `${n} cards at ${secs}s apart takes about ${mins} minute${mins === 1 ? '' : 's'}.`;

  // Actions: nothing goes out while a card is missing its name, number, set or price.
  let actions = '';
  const off = !cards.length || sum.need ? ' disabled' : '';
  const block = sum.need ? `<span class="bs-block">Fill in ${sum.need} card${sum.need === 1 ? '' : 's'} first</span>` : '';
  if (!s || s.status === 'draft') actions = `${block}<button class="btn" id="bsSchedule"${off}>Schedule Sale</button><button class="btn primary" id="bsStartNow"${off}>Start Now</button>`;
  else if (s.status === 'scheduled') actions = `${block}<button class="btn" id="bsUnschedule">Unschedule</button><button class="btn primary" id="bsStartNow"${off}>Start Now</button>`;
  else if (running) actions = '<button class="btn" id="bsPause">Pause</button><button class="btn danger" id="bsStop">Stop Sale</button>';
  else if (s.status === 'paused') actions = `${block}<button class="btn primary" id="bsSchedule"${off}>Resume</button><button class="btn danger" id="bsStop">Stop Sale</button>`;
  $('#bsActions').innerHTML = (cards.length ? `<span class="bs-foot">${sum.short}</span>` : '') + actions;
}

/** What a card still needs before it can be posted, in words; '' when it's complete. */
function bsMissingText(c) {
  const m = c.missing || [];
  if (!m.length) return '';
  const parts = [];
  if (!String(c.title || '').trim()) parts.push('Type the card: name, number and set, e.g. Pikachu 58 Base Set.');
  else if (m.includes('number')) parts.push('Add the card number after the name, e.g. Pikachu <b>58</b> Base Set.');
  else if (m.includes('set')) parts.push('Add the set after the number, e.g. Pikachu 58 <b>Base Set</b>.');
  else if (m.includes('name')) parts.push('Add the card name before the number.');
  if (m.includes('price')) parts.push('Add a price.');
  return parts.join(' ');
}

/** Card count, total value, holo / reverse holo counts and how many still need details. */
function bsSummary(cards) {
  if (!cards.length) return { html: '', short: '', label: '', need: 0 };
  const total = cards.reduce((t, c) => t + (c.price > 0 ? Number(c.price) : 0), 0);
  const need = cards.filter((c) => c.missing && c.missing.length).length;
  const count = (v) => cards.filter((c) => c.variant === v).length;
  const n = cards.length;
  const bits = [
    `<span><b>${n}</b> card${n === 1 ? '' : 's'}</span>`,
    `<span><b>${money(total)}</b> total</span>`,
    ...['Holo', 'Reverse Holo', '1st Edition'].filter((v) => count(v)).map((v) => `<span>${count(v)} ${v}</span>`),
    `<span>${n - count('Holo') - count('Reverse Holo') - count('1st Edition')} Normal</span>`,
    ...(cards.some((c) => c.backPhoto) ? [`<span>${cards.filter((c) => c.backPhoto).length} with front + back</span>`] : []),
    need
      ? `<span class="bs-bad">${need} need${need === 1 ? 's' : ''} details</span>`
      : '<span class="bs-good">All cards ready</span>',
  ];
  const cardsWord = `${n} card${n === 1 ? '' : 's'}`;
  return { html: bits.join(''), short: `${cardsWord} · ${money(total)}`, label: `${cardsWord} (${money(total)})`, need };
}

async function bsCall(url, opts) {
  try {
    const r = await api(url, opts);
    if (r && r.cards) botSale.sale = r;
    renderBotSale();
    return r;
  } catch (err) {
    toast(err.message, true);
    return null;
  }
}

/** Uploads one photo; resolves to its /uploads/ URL. */
async function bsUpload(f) {
  const fd = new FormData();
  fd.append('image', f);
  const res = await fetch('/api/admin/upload', { method: 'POST', body: fd, credentials: 'same-origin' });
  const up = await res.json();
  if (!res.ok) throw new Error(up.error || 'Upload failed');
  return up.url;
}

const bsFocusFirstEmpty = () => {
  const first = $('#bsCards .bs-card:not(.posted) .bs-title[value=""]');
  if (first) first.focus();
};

$('#bsAdd').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  toast(`Uploading ${files.length} photo${files.length === 1 ? '' : 's'}…`);
  for (const f of files) {
    try {
      await bsCall('/api/admin/bot-sale/cards', { method: 'POST', body: JSON.stringify({ photo: await bsUpload(f) }) });
    } catch (err) {
      toast(`${f.name}: ${err.message}`, true);
    }
  }
  bsFocusFirstEmpty();
});

// Hits: photos picked in pairs, front then back, each pair one card (a 2-photo album).
$('#bsAddPair').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  const pairs = Math.floor(files.length / 2);
  const odd = files.length % 2 === 1;
  if (odd && !(await ask({
    title: `You picked ${files.length} photos, an odd number`,
    body: `The last one has no back. Add ${pairs ? `${pairs} card${pairs === 1 ? '' : 's'} with front + back and ` : ''}the last photo as a front-only card?`,
    ok: 'Add Them',
  }))) return;
  toast(`Uploading ${files.length} photos as ${pairs + (odd ? 1 : 0)} card${pairs + (odd ? 1 : 0) === 1 ? '' : 's'}…`);
  for (let i = 0; i < files.length; i += 2) {
    const front = files[i];
    const back = files[i + 1];
    try {
      const photo = await bsUpload(front);
      const backUrl = back ? await bsUpload(back) : '';
      await bsCall('/api/admin/bot-sale/cards', { method: 'POST', body: JSON.stringify({ photo, back: backUrl }) });
    } catch (err) {
      toast(`${front.name}${back ? ' + ' + back.name : ''}: ${err.message}`, true);
    }
  }
  bsFocusFirstEmpty();
});

// "+ Back" on one card: the shared file input, pointed at that card.
let bsBackFor = 0;
$('#bsBackFile').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  const id = bsBackFor;
  bsBackFor = 0;
  if (!f || !id) return;
  try {
    await bsCall(`/api/admin/bot-sale/cards/${id}`, { method: 'PATCH', body: JSON.stringify({ back: await bsUpload(f) }) });
  } catch (err) {
    toast(err.message, true);
  }
});

$('#bsCards').addEventListener('change', async (e) => {
  const row = e.target.closest('[data-card]');
  if (!row) return;
  const id = Number(row.dataset.card);
  if (e.target.matches('.bs-title')) {
    const title = e.target.value;
    await bsCall(`/api/admin/bot-sale/cards/${id}`, { method: 'PATCH', body: JSON.stringify({ title }) });
    if (title.trim()) {
      const r = await api('/api/admin/bot-sale/check', { method: 'POST', body: JSON.stringify({ title }) }).catch(() => null);
      if (r && r.suggestion) bsSuggest.set(id, r.suggestion);
      else bsSuggest.delete(id);
      renderBotSale();
    }
  }
  if (e.target.matches('.bs-pr')) await bsCall(`/api/admin/bot-sale/cards/${id}`, { method: 'PATCH', body: JSON.stringify({ price: e.target.value }) });
});

$('#bsCards').addEventListener('click', async (e) => {
  const row = e.target.closest('[data-card]');
  if (!row) return;
  const id = Number(row.dataset.card);
  const use = e.target.closest('[data-use]');
  if (use) {
    bsSuggest.delete(id);
    return bsCall(`/api/admin/bot-sale/cards/${id}`, { method: 'PATCH', body: JSON.stringify({ title: use.dataset.use }) });
  }
  const move = e.target.closest('[data-move]');
  if (move) return bsCall(`/api/admin/bot-sale/cards/${id}/move`, { method: 'POST', body: JSON.stringify({ dir: Number(move.dataset.move) }) });
  if (e.target.closest('[data-addback]')) {
    bsBackFor = id;
    return $('#bsBackFile').click();
  }
  if (e.target.closest('[data-swap]')) return bsCall(`/api/admin/bot-sale/cards/${id}/swap`, { method: 'POST' });
  if (e.target.closest('[data-unback]')) {
    if (!(await ask({ title: 'Remove the back photo?', body: 'The card will post with just the front.', ok: 'Remove', danger: true }))) return;
    return bsCall(`/api/admin/bot-sale/cards/${id}`, { method: 'PATCH', body: JSON.stringify({ back: '' }) });
  }
  if (e.target.closest('[data-merge]')) return bsCall(`/api/admin/bot-sale/cards/${id}/merge-up`, { method: 'POST' });
  if (e.target.closest('[data-remove]')) {
    if (!(await ask({ title: 'Remove this card from the sale?', ok: 'Remove', danger: true }))) return;
    return bsCall(`/api/admin/bot-sale/cards/${id}`, { method: 'DELETE' });
  }
  if (e.target.closest('[data-test]')) {
    const r = await bsCall(`/api/admin/bot-sale/cards/${id}/test`, { method: 'POST' });
    if (r) toast('Sent to your admin chat. Check it in Telegram.');
  }
});

const bsSaveSettings = () =>
  bsCall('/api/admin/bot-sale', {
    method: 'PATCH',
    body: JSON.stringify({
      startAt: fromSgLocal($('#bsStart').value),
      intervalSec: $('#bsInterval').value,
    }),
  });
['#bsStart', '#bsInterval'].forEach((id) => $(id).addEventListener('change', bsSaveSettings));

$('#bsActions').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.id === 'bsSchedule') {
    await bsSaveSettings();
    const s = botSale.sale;
    const resume = s && s.status === 'paused';
    if (!resume && !(await ask({ title: `Schedule ${bsSummary(s.cards).label}?`, body: `The bot starts posting from ${sgWhen(s.startAt)}.`, ok: 'Schedule' }))) return;
    const r = await bsCall('/api/admin/bot-sale/schedule', { method: 'POST' });
    if (r) toast(resume ? 'Resumed.' : 'Scheduled. The bot takes it from here.');
  }
  if (b.id === 'bsStartNow') {
    await bsSaveSettings();
    const s = botSale.sale;
    const where = (botSale.channel && botSale.channel.chat) || 'your claim channel';
    if (!(await ask({ title: `Start posting ${bsSummary(s.cards).label} now?`, body: `The first card goes up in ${where} straight away.`, ok: 'Start Now' }))) return;
    const r = await bsCall('/api/admin/bot-sale/start-now', { method: 'POST' });
    if (r) toast('Started. The first post goes up now.');
  }
  if (b.id === 'bsUnschedule') await bsCall('/api/admin/bot-sale/status', { method: 'POST', body: JSON.stringify({ status: 'draft' }) });
  if (b.id === 'bsPause') await bsCall('/api/admin/bot-sale/status', { method: 'POST', body: JSON.stringify({ status: 'paused' }) });
  if (b.id === 'bsStop') {
    if (!(await ask({ title: 'Stop this sale?', body: 'Cards not posted yet will not be posted, and you start a fresh sale next time.', ok: 'Stop Sale', danger: true }))) return;
    await bsCall('/api/admin/bot-sale/status', { method: 'POST', body: JSON.stringify({ status: 'stopped' }) });
  }
  loadBotSale();
});
