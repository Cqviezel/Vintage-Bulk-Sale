'use strict';

const path = require('path');
const { db, getSettings } = require('./db');
const orders = require('./orders');
const events = require('./events');
const referrals = require('./referrals');
const wishlist = require('./wishlist');
const userbot = require('./telegramUserbot');
const userbot2 = require('./telegramUserbot2');

const hub = require('./channelHub');

// Overridable only so a local test can point the bot at a fake Telegram.
const API_ROOT = process.env.TELEGRAM_API_ROOT || 'https://api.telegram.org';

function isConfigured() {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_ADMIN_CHAT_ID);
}

/**
 * Forum-topic thread ID for a notification kind, if the group has topics and this one
 * is mapped in .env. Omitting message_thread_id entirely (undefined survives
 * JSON.stringify by being dropped) posts to the group's General topic instead.
 */
function threadId(envVar) {
  const raw = process.env[envVar];
  return raw ? Number(raw) : undefined;
}

function money(n) {
  return '$' + Number(n || 0).toFixed(2);
}

/** We send parse_mode HTML, so only these three characters need escaping. */
function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** For a value inside a double-quoted HTML attribute (a link's href). */
function escapeAttr(s) {
  return escapeHtml(s).replace(/"/g, '&quot;');
}

// Displayed on the order card and its live status updates — the same card is sent once
// on creation and then edited in place as its status changes, so the wording can't say
// "new" forever.
const STATUS_LABEL = {
  'awaiting payment': 'Awaiting Payment',
  paid: 'Paid',
  packed: 'Packed',
  mailed: 'Mailed',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

function buildMessage(order, items) {
  const lines = [
    '<b>Crazed TCG order</b>',
    '',
    `<b>Order:</b> ${escapeHtml(order.id)}`,
    `<b>Status:</b> ${escapeHtml(STATUS_LABEL[order.status] || order.status)}`,
    `<b>Customer:</b> ${escapeHtml(order.buyer)}`,
  ];

  if (order.telegram) lines.push(`<b>Telegram:</b> ${escapeHtml(order.telegram)}`);
  if (order.email) lines.push(`<b>Email:</b> ${escapeHtml(order.email)}`);
  if (order.phone) lines.push(`<b>Phone:</b> ${escapeHtml(order.phone)}`);

  lines.push('', '<b>Items</b>');
  for (const item of items) {
    const detail = [item.set_name, item.number].filter(Boolean).join(' ');
    // "Normal" is the overwhelming default — only call it out when it's not.
    const tag = item.variant && item.variant !== 'Normal' ? `${item.condition}, ${item.variant}` : item.condition;
    lines.push(
      `• ${escapeHtml(item.name)}${detail ? ' — ' + escapeHtml(detail) : ''} ` +
        `[${escapeHtml(tag)}] ${money(item.price)}`
    );
  }

  lines.push(`• ${escapeHtml(order.delivery)} ${money(order.fee)}`);
  if (order.pickup_label) lines.push(`📍 Collect at ${escapeHtml(order.pickup_label)}`);
  if (order.discount) {
    lines.push(`• Promo <b>${escapeHtml(order.promo_code)}</b> −${money(order.discount)}`);
  }
  if (Number(order.credit_used) > 0) lines.push(`• Store credit −${money(order.credit_used)}`);
  lines.push(
    '',
    `<b>Total: ${money(order.total)}</b>`,
    '',
    '<b>Address / note</b>',
    escapeHtml(order.address || '-')
  );
  if (order.tracking_number) lines.push('', `<b>Tracking:</b> <code>${escapeHtml(order.tracking_number)}</code>`);

  return lines.join('\n');
}

const markNotified = db.prepare(
  "UPDATE orders SET notify_state = ?, notify_error = ?, updated_at = datetime('now') WHERE id = ?"
);

async function post(path, body, timeoutMs = 10_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${API_ROOT}/bot${process.env.TELEGRAM_BOT_TOKEN}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || payload.ok === false) {
      return { ok: false, reason: payload.description || `HTTP ${res.status}` };
    }
    return { ok: true, result: payload.result };
  } catch (err) {
    return { ok: false, reason: err.name === 'AbortError' ? 'timed out after 10s' : err.message };
  } finally {
    clearTimeout(timer);
  }
}

const ADVANCE_LABEL = {
  paid: '✅ Mark Paid',
  packed: '📦 Mark Packed',
  mailed: '📮 Mark Mailed',
  completed: '🏁 Mark Completed',
};

/**
 * The buttons under an order card. 'confirm_cancel' swaps in a Yes/Back pair instead of
 * mutating on the first tap — Cancel & Restock touches real inventory, and the web admin
 * gates the same action behind a JS confirm() dialog Telegram has no native equivalent of.
 */
function buildOrderKeyboard(order, mode = 'default') {
  if (mode === 'confirm_cancel') {
    return {
      inline_keyboard: [
        [{ text: '⚠️ Yes, cancel & restock', callback_data: `order:${order.id}:cancel_confirm` }],
        [{ text: '← Back', callback_data: `order:${order.id}:cancel_back` }],
      ],
    };
  }
  if (order.status === 'completed' || order.status === 'cancelled') {
    return { inline_keyboard: [] };
  }
  const i = orders.ORDER_FLOW.indexOf(order.status);
  const next = i >= 0 && i < orders.ORDER_FLOW.length - 1 ? orders.ORDER_FLOW[i + 1] : null;
  const rows = [];
  if (next) rows.push([{ text: ADVANCE_LABEL[next], callback_data: `order:${order.id}:advance` }]);
  // A mailed order's cards have left; the server refuses to restock them, so don't offer it.
  if (order.status !== 'mailed') {
    rows.push([{ text: '❌ Cancel & Restock', callback_data: `order:${order.id}:cancel_ask` }]);
  }
  return { inline_keyboard: rows };
}

/**
 * Edits an order card in place after a status change, so it reads as one evolving
 * status tracker instead of a new message per step. Telegram errors with "message is
 * not modified" when nothing actually changed (e.g. a racing duplicate tap lands after
 * the state is already reflected) — that's a harmless no-op here, not a failure.
 */
async function editOrderCard(chatId, messageId, order, items, mode = 'default') {
  const result = await post('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text: buildMessage(order, items),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: buildOrderKeyboard(order, mode),
  });
  if (!result.ok && /message is not modified/i.test(result.reason || '')) return { ok: true };
  return result;
}

/**
 * Never throws into the request path — a Telegram outage must not stop a customer
 * from checking out. Failures are recorded on the order so admin can see and retry.
 */
async function notifyNewOrder(order, items) {
  if (!isConfigured()) {
    markNotified.run('not configured', '', order.id);
    return { ok: false, reason: 'not configured' };
  }

  const result = await post('sendMessage', {
    chat_id: process.env.TELEGRAM_ADMIN_CHAT_ID,
    message_thread_id: threadId('TELEGRAM_TOPIC_SALES'),
    text: buildMessage(order, items),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: buildOrderKeyboard(order),
  });

  if (result.ok) {
    markNotified.run('sent', '', order.id);
  } else {
    markNotified.run('failed', String(result.reason).slice(0, 400), order.id);
    console.error(`[telegram] order ${order.id} notification failed: ${result.reason}`);
  }
  return result;
}

function stockLine(product) {
  const detail = product.set ? ` — ${escapeHtml(product.set)}` : '';
  return `• ${escapeHtml(product.name)}${detail} is sold out.`;
}

// A card leaves this query the moment it's restocked (qty rises and status is set back
// to 'live') or finalized (paid orders flip a sold-out card from 'reserved' to 'sold') —
// so the report always reflects what's still actionable right now, not a fixed log.
const stockReportRows = db.prepare(
  `SELECT name, set_name AS setName, qty FROM products
   WHERE qty <= 0 AND status IN ('live', 'reserved')
   ORDER BY name COLLATE NOCASE`
);

function currentOutOfStock() {
  return stockReportRows.all().map((r) => ({ name: r.name, set: r.setName, qty: r.qty }));
}

const STOCK_REPORT_BUTTON = {
  inline_keyboard: [[{ text: '📋 Full stock report', callback_data: 'stock_report' }]],
};

// Telegram rejects any message text over 4096 characters. Stay well clear of that so
// a long heading ("Out of stock (200) — part 12/12") never tips a chunk over the edge.
const TELEGRAM_MAX_LEN = 3800;

/** Groups `lines` into chunks that each join (with '\n') to at most `maxLen` characters. */
function chunkLines(lines, maxLen) {
  const chunks = [];
  let current = [];
  let len = 0;
  for (const line of lines) {
    if (current.length && len + line.length + 1 > maxLen) {
      chunks.push(current);
      current = [];
      len = 0;
    }
    current.push(line);
    len += line.length + 1;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

/**
 * Sends `products` as one roll-up message, split across multiple "part N/M" messages
 * if the list is long enough to hit Telegram's 4096-char cap. Assumes a non-empty list —
 * callers decide what "nothing to report" should look like for their situation.
 */
async function sendOutOfStockList(products) {
  const chunks = chunkLines(products.map(stockLine), TELEGRAM_MAX_LEN);
  const multiPart = chunks.length > 1;

  const results = [];
  for (let i = 0; i < chunks.length; i++) {
    const heading = `<b>Out of stock</b> (${products.length})${multiPart ? ` — part ${i + 1}/${chunks.length}` : ''}`;
    const result = await post('sendMessage', {
      chat_id: process.env.TELEGRAM_ADMIN_CHAT_ID,
      message_thread_id: threadId('TELEGRAM_TOPIC_OUT_OF_STOCK'),
      text: [heading, ...chunks[i]].join('\n'),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      // Only the last part carries the refresh button, so it isn't repeated per chunk.
      ...(i === chunks.length - 1 ? { reply_markup: STOCK_REPORT_BUTTON } : {}),
    });
    if (!result.ok) {
      console.error(`[telegram] out-of-stock message failed: ${result.reason}`);
    }
    results.push(result);
  }
  return results;
}

/**
 * One order can sell out several different cards at once (e.g. a big cart of singles
 * that each happened to be the last copy) — sending a Telegram message per card floods
 * the topic, so this sends one roll-up instead. Silent when nothing sold out, since that's
 * the common case and there's nothing worth pinging about.
 */
function notifyOutOfStock(products) {
  if (!isConfigured() || !products.length) return Promise.resolve({ ok: true });
  return sendOutOfStockList(products);
}

function isRestockChannelConfigured() {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_RESTOCK_CHANNEL);
}

/**
 * Public restock announcement — a separate, customer-facing destination from the private
 * admin chat everything else in this file posts to, so it's gated on its own env var and
 * silently does nothing if that's unset (opt-in). TELEGRAM_RESTOCK_TOPIC routes it to a
 * specific topic the same way the admin group's topics work, falling back to General if
 * unset. Only fires for cards that actually went live, since a set imported as drafts
 * (to price/review first) isn't purchasable yet and isn't news.
 */
// Same "UPD" burst custom emoji already used as the Bulk Restock Updates topic icon.
const RESTOCK_HEADER_EMOJI = '<tg-emoji emoji-id="5375338737028841420">🔄</tg-emoji>';
// Same custom emoji the shop's own pinned announcement uses right before this exact link.
const STOREFRONT_LINK_EMOJI = '<tg-emoji emoji-id="5253767677670862169">🔜</tg-emoji>';
// Links into the shop (one card, one set, the buyer's orders page) use SITE_URL, the same
// setting server.js uses for its canonical links, and otherwise the shop's public address.
// Tagged ?src=tg so Admin → Analytics can count visits and orders that came from Telegram.
function siteLink(path) {
  return hub.siteLink(path);
}

const productById = db.prepare('SELECT id, channel FROM products WHERE id = ?');
// Rows merged into an existing listing on import carry an id that was never saved, so
// those are found by the same listing match the importer uses.
const productByListing = db.prepare(
  `SELECT id, channel FROM products
   WHERE lower(name) = lower(@name) AND lower(set_name) = lower(@set_name) AND lower(number) = lower(@number)
     AND condition = @condition AND variant = @variant AND status = 'live'
   ORDER BY channel = 'store' DESC, created_at ASC LIMIT 1`
);

/** The saved listing behind an imported row (by id, else by its listing match), or null. */
function listingFor(p) {
  if (!p) return null;
  let row = p.id ? productById.get(String(p.id)) : null;
  if (!row) {
    row = productByListing.get({
      name: String(p.name || ''),
      set_name: String(p.set_name || ''),
      number: String(p.number || ''),
      condition: String(p.condition || ''),
      variant: String(p.variant || 'Normal'),
    });
  }
  return row || null;
}

/** The link that opens this card's Quick View on the storefront (or /leftovers), or the homepage if it can't be found. */
function cardLink(p, row = listingFor(p)) {
  if (!row) return siteLink('/');
  return siteLink(`${row.channel === 'claim' ? '/leftovers' : '/'}#card=${encodeURIComponent(row.id)}`);
}

/** The storefront filtered to one set. */
function setLink(setName) {
  return setName ? siteLink('/?set=' + encodeURIComponent(setName)) : siteLink('/');
}

// Time since the LAST import before posting, and a hard ceiling on how long a
// continuously-active import session can delay the first post. Tuned for a single admin
// doing a multi-set import session, not a high-traffic queue: 75s covers the gap between
// picking one set and the next in the Add by Set modal; 5 min bounds how stale the "just
// went live" framing can get even if imports keep coming.
const RESTOCK_DEBOUNCE_MS = 75_000;
const RESTOCK_MAX_WAIT_MS = 5 * 60_000;

// In-memory only — an in-flight batch lost to a hard crash is an acceptable loss for a
// marketing post, same tradeoff the rest of this file already makes for Telegram sends.
let pendingRestocks = null; // Map<setName, { cards: [{name, price, condition, variant}] }>
let restockDebounceTimer = null;
let restockMaxWaitTimer = null;

/**
 * Queues cards from one "Add by Set" import for a batched public announcement instead of
 * posting immediately — importing several sets back-to-back in one sitting collapses into
 * one message instead of spamming the channel with one per set. `liveRows` is whatever the
 * caller already has in scope (draft rows are filtered out here, not the caller's job).
 */
function queueRestock(setName, liveRows) {
  alertWishlists(liveRows || []).catch((err) => console.error('[telegram] wishlist alerts failed:', err.message));
  if (!isRestockChannelConfigured()) return;
  const cards = (liveRows || [])
    .filter((r) => r.status === 'live')
    .map((r) => {
      const row = listingFor(r);
      const image = String((row && row.image) || r.image || '');
      return { id: row ? row.id : '', name: r.name, price: r.price, condition: r.condition, variant: r.variant, link: cardLink(r, row), image };
    });
  if (!cards.length) return;

  if (!pendingRestocks) pendingRestocks = new Map();
  const existing = pendingRestocks.get(setName);
  if (existing) existing.cards.push(...cards);
  else pendingRestocks.set(setName, { cards });

  clearTimeout(restockDebounceTimer);
  restockDebounceTimer = setTimeout(flushRestocks, RESTOCK_DEBOUNCE_MS);
  if (!restockMaxWaitTimer) restockMaxWaitTimer = setTimeout(flushRestocks, RESTOCK_MAX_WAIT_MS);
}

/**
 * Sends the batched restock announcement built up by queueRestock: one text summary
 * listing every set and card. Called by either timer above, and by the app's shutdown
 * hook so a redeploy mid-debounce doesn't silently drop the batch. Never throws — this
 * runs off a bare timer with nothing to catch it.
 */
async function flushRestocks() {
  clearTimeout(restockDebounceTimer);
  clearTimeout(restockMaxWaitTimer);
  restockDebounceTimer = null;
  restockMaxWaitTimer = null;
  if (!pendingRestocks || !pendingRestocks.size) return;

  // Snapshot and clear before any await, so a queueRestock call racing in during the
  // send below starts a fresh batch instead of merging into the one already going out.
  const batch = pendingRestocks;
  pendingRestocks = null;

  const sets = [...batch.entries()].map(([setName, data]) => ({ setName, cards: data.cards }));
  const totalCount = sets.reduce((n, s) => n + s.cards.length, 0);
  if (!totalCount) return;

  try {
    await sendRestockSummary(sets, totalCount);
  } catch (err) {
    console.error('[telegram] restock flush failed:', err.message);
  }
}

/**
 * One restock announcement per batch, always a single message (channelHub.renderRestock,
 * payload v2). When every card fits, every card is listed; a big batch (a whole set
 * imported at once) gets a short summary instead: each set with its count and price
 * range, the most valuable cards as top picks, and "+N more in the shop". It used to post
 * every card across several "part N/M" messages with collapsed lists, which read as
 * noise in the channel. Lines are measured as they read once struck through as SOLD,
 * since the bot edits the post as cards sell and an edit can't make it too long.
 */
const RESTOCK_TOP_PICKS = 8;
const RESTOCK_MAX_SET_LINES = 6;

async function sendRestockSummary(sets, totalCount) {
  const SOLD_EXTRA = '<s></s> SOLD'.length;
  // Room for the heading, the set lines, the sold count and the footer links (long URLs).
  const footerRoom = 700;
  const lineLen = (c) =>
    `• <a href="${escapeAttr(c.link)}">${escapeHtml(c.name)}</a> · ${escapeHtml(c.tags)} · ${money(c.price)}`.length + SOLD_EXTRA;

  const norm = (c) => ({
    id: c.id || '',
    name: c.name,
    tags: [c.condition, c.variant && c.variant !== 'Normal' ? c.variant : null].filter(Boolean).join(' '),
    price: Number(c.price) || 0,
    link: c.link || '',
    image: c.image || '',
  });
  const groups = sets.map((s) => ({
    setName: s.setName || '',
    setLink: s.setName ? setLink(s.setName) : '',
    cards: s.cards.map(norm),
  }));
  const summaries = groups.map((g) => {
    const prices = g.cards.map((c) => c.price);
    return { setName: g.setName, setLink: g.setLink, total: g.cards.length, min: Math.min(...prices), max: Math.max(...prices) };
  });
  const setLinesLen = summaries
    .slice(0, RESTOCK_MAX_SET_LINES)
    .reduce((n, s) => n + 80 + escapeHtml(s.setName).length + s.setLink.length, 0);
  const budget = TELEGRAM_MAX_LEN - footerRoom - setLinesLen;

  const all = groups.flatMap((g) => g.cards);
  const fullLen = groups.reduce((n, g) => n + (groups.length > 1 ? 40 + escapeHtml(g.setName).length : 0) + g.cards.reduce((m, c) => m + lineLen(c) + 1, 0), 0);

  let mode = 'full';
  let blocks = groups.map((g) => ({ setName: g.setName, setLink: g.setLink, total: g.cards.length, cards: g.cards }));
  if (fullLen > budget) {
    mode = 'picks';
    // Most valuable first; equal prices keep the order they were added in.
    const picks = all
      .map((c, i) => ({ c, i }))
      .sort((a, b) => b.c.price - a.c.price || a.i - b.i)
      .map((x) => x.c);
    const chosen = [];
    let len = 0;
    for (const c of picks) {
      if (chosen.length >= RESTOCK_TOP_PICKS || len + lineLen(c) + 1 > budget) break;
      chosen.push(c);
      len += lineLen(c) + 1;
    }
    blocks = [{ setName: '', setLink: '', total: chosen.length, cards: chosen }];
  }

  const payload = {
    v: 2,
    mode,
    totalCount,
    setCount: groups.length,
    sets: summaries,
    blocks,
    // Every card in the batch, so "N of M already sold" counts them all, not only the picks.
    allIds: all.map((c) => c.id).filter(Boolean),
    part: 1,
    parts: 1,
    last: true,
  };

  const chatId = process.env.TELEGRAM_RESTOCK_CHANNEL;
  const emojis = { headerEmoji: RESTOCK_HEADER_EMOJI, footerEmoji: STOREFRONT_LINK_EMOJI };

  // A picture of the best cards with the summary as its caption; the text post below if
  // the picture can't be made or sent.
  try {
    const photo = await sendRestockPhoto(chatId, groups, payload, emojis);
    if (photo) return photo;
  } catch (err) {
    console.error('[telegram] restock picture failed, posting text instead:', err.message);
  }

  const result = await post('sendMessage', {
    chat_id: chatId,
    message_thread_id: threadId('TELEGRAM_RESTOCK_TOPIC'),
    text: hub.renderRestock(payload, new Set(), emojis),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
  if (!result.ok) {
    console.error(`[telegram] restock summary failed: ${result.reason}`);
    return { ok: false };
  }
  // Remembered card by card, so the post can be edited as they sell (channelHub.js).
  try {
    hub.recordRestockPost(chatId, result.result && result.result.message_id, payload, emojis);
  } catch (err) {
    console.error('[telegram] could not record restock post:', err.message);
  }
  return { ok: true };
}

// Telegram's limit for a photo caption, counted on the text as it reads (tags and link
// addresses don't count). Kept under it so "N of M sold" and SOLD marks fit later too.
const CAPTION_MAX = 1024;
const CAPTION_ROOM = 70;
const UPLOAD_ROOT = process.env.UPLOAD_DIR ? path.resolve(process.env.UPLOAD_DIR) : path.join(__dirname, '..', 'uploads');

const visibleLength = (html) =>
  String(html)
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39);/g, '_').length;

/** "$1.00–$45.00" across every card, or "$5.00" when they're all one price. */
function priceSpan(cards) {
  const prices = cards.map((c) => c.price);
  const lo = Math.min(...prices);
  const hi = Math.max(...prices);
  return Math.abs(lo - hi) < 0.005 ? money(lo) : `${money(lo)}–${money(hi)}`;
}

/**
 * The restock post as a picture (cardImages.restockImage: the most valuable cards in a
 * grid) with the summary as its caption: the heading, set lines, top picks (struck
 * through as they sell) and the shop links. Returns { ok } once sent, or null when no
 * card has a picture. Throws when making or sending the picture fails, so the caller
 * posts the text version instead.
 */
async function sendRestockPhoto(chatId, groups, payload, emojis) {
  const all = groups.flatMap((g) => g.cards);
  const byValue = all
    .map((c, i) => ({ c, i }))
    .sort((a, b) => b.c.price - a.c.price || a.i - b.i)
    .map((x) => x.c);
  const pictured = byValue.filter((c) => c.image);
  if (!pictured.length) return null;

  const n = payload.totalCount;
  const names = groups.map((g) => g.setName).filter(Boolean);
  const where = names.length <= 2 ? names.join(' · ') : `${names.slice(0, 2).join(' · ')} +${names.length - 2} more`;
  const image = await require('./cardImages').restockImage({
    title: `${n} new card${n === 1 ? '' : 's'}`,
    subtitle: [where, priceSpan(all)].filter(Boolean).join('  ·  '),
    cards: pictured.slice(0, 12).map((c) => ({
      name: c.name,
      price: c.price,
      image: c.image,
      imageFile: c.image.startsWith('/uploads/') ? path.join(UPLOAD_ROOT, path.basename(c.image)) : '',
    })),
  });

  // Caption: every card for a handful, otherwise the top picks, as many as fit.
  let capPayload = { ...payload, photo: true };
  if (!(n <= 6 && visibleLength(hub.renderRestock({ ...capPayload, mode: 'full' }, new Set(), emojis)) <= CAPTION_MAX - CAPTION_ROOM)) {
    for (let k = Math.min(6, byValue.length); k >= 0; k--) {
      capPayload = { ...payload, photo: true, mode: 'picks', blocks: [{ setName: '', setLink: '', total: k, cards: byValue.slice(0, k) }] };
      if (visibleLength(hub.renderRestock(capPayload, new Set(), emojis)) <= CAPTION_MAX - CAPTION_ROOM) break;
    }
  } else {
    capPayload.mode = 'full';
  }
  const caption = hub.renderRestock(capPayload, new Set(), emojis);
  if (visibleLength(caption) > CAPTION_MAX) throw new Error('caption too long');

  const form = new FormData();
  form.append('chat_id', String(chatId));
  const thread = threadId('TELEGRAM_RESTOCK_TOPIC');
  if (thread) form.append('message_thread_id', String(thread));
  form.append('caption', caption);
  form.append('parse_mode', 'HTML');
  form.append('photo', new Blob([image], { type: 'image/jpeg' }), 'restock.jpg');
  const result = await postForm('sendPhoto', form);
  if (!result.ok) throw new Error(result.reason);
  try {
    hub.recordRestockPost(chatId, result.result && result.result.message_id, capPayload, emojis);
  } catch (err) {
    console.error('[telegram] could not record restock post:', err.message);
  }
  return { ok: true };
}

/** post() for a multipart body (a photo upload). */
async function postForm(method, form, timeoutMs = 60_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${API_ROOT}/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, { method: 'POST', body: form, signal: controller.signal });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || payload.ok === false) return { ok: false, reason: payload.description || `HTTP ${res.status}` };
    return { ok: true, result: payload.result };
  } catch (err) {
    return { ok: false, reason: err.name === 'AbortError' ? 'timed out' : err.message };
  } finally {
    clearTimeout(timer);
  }
}

const productFull = db.prepare('SELECT * FROM products WHERE id = ?');

/** What "Redo Last Restock Post" would redo, for the admin to see first; null if none. */
function lastRestockInfo() {
  const batch = hub.lastRestockBatch();
  if (!batch) return null;
  const cards = batch.cardIds.filter((id) => productFull.get(String(id))).length;
  return { createdAt: batch.createdAt, messages: batch.messages, cards, setNames: batch.setNames, photo: batch.photo };
}

/**
 * Posts the newest restock announcement again in the current style (a picture with the
 * summary, or the tidy text post), with the same cards, then deletes the old messages.
 * The new post goes out first, so a failure never leaves the channel with neither.
 * Cards deleted since are left out; sold ones are struck through straight away.
 */
async function redoLastRestock() {
  if (!isRestockChannelConfigured()) return { ok: false, error: 'The restock channel isn\'t set up on the server (TELEGRAM_RESTOCK_CHANNEL).' };
  const batch = hub.lastRestockBatch();
  if (!batch) return { ok: false, error: 'There is no restock post to redo yet.' };

  const bySet = new Map();
  for (const id of batch.cardIds) {
    const row = productFull.get(String(id));
    if (!row) continue;
    const setName = row.set_name || '';
    if (!bySet.has(setName)) bySet.set(setName, []);
    bySet.get(setName).push({
      id: row.id,
      name: row.name,
      price: row.price,
      condition: row.condition,
      variant: row.variant,
      link: cardLink(row, row),
      image: row.image || '',
    });
  }
  const sets = [...bySet.entries()].map(([setName, cards]) => ({ setName, cards }));
  const total = sets.reduce((n, s) => n + s.cards.length, 0);
  if (!total) return { ok: false, error: 'None of that post\'s cards are in the shop any more.' };

  const sent = await sendRestockSummary(sets, total);
  if (!sent || !sent.ok) return { ok: false, error: 'Telegram didn\'t accept the new post, so the old one was left as it is.' };
  const removed = await hub.deleteRestockRows(batch.rows);
  hub.sweepRestocks().catch(() => {});
  return { ok: true, cards: total, deleted: removed.deleted, notDeleted: removed.failed.length };
}

function isForwardConfigured() {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && forwardTargets().length);
}

// Comma-separated so one post can go out to several ad channels at once. Each entry is
// "chat", "chat:threadId", or prefixed "userbot:chat" / "userbot:chat:threadId" — the
// userbot prefix routes that one target through the logged-in account (telegramUserbot.js)
// instead of the shop's own bot, for channels the bot was never made an admin of. A
// second, entirely separate account (telegramUserbot2.js) is available the same way via
// the "userbot2:" prefix, for splitting channels across two accounts (e.g. once the
// first account gets banned from some of them). The optional ":threadId" suffix targets
// one topic, same convention as TELEGRAM_RESTOCK_TOPIC.
function forwardTargets() {
  return String(process.env.TELEGRAM_FORWARD_TARGET_CHANNELS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const via = entry.startsWith('userbot2:') ? 'userbot2' : entry.startsWith('userbot:') ? 'userbot' : 'bot';
      const prefix = via === 'userbot2' ? 'userbot2:' : via === 'userbot' ? 'userbot:' : '';
      const rest = prefix ? entry.slice(prefix.length) : entry;
      const i = rest.lastIndexOf(':');
      if (i === -1) return { chat: rest, threadId: undefined, via };
      const threadId = Number(rest.slice(i + 1));
      return Number.isFinite(threadId) ? { chat: rest.slice(0, i), threadId, via } : { chat: rest, threadId: undefined, via };
    });
}

// Bot API 7.0+ reports a forward's provenance as a single `forward_origin` object;
// older servers/clients may still send the pre-7.0 forward_from(_chat)/forward_date
// trio. Checking all of them keeps this working regardless of which shape arrives.
function isForwardedMessage(msg) {
  return Boolean(msg.forward_origin || msg.forward_from_chat || msg.forward_from || msg.forward_date);
}

/**
 * The userbot targets can't reach into the admin chat the way the shop's bot can — it
 * needs the post's true original chat + message ID so it can forward directly from
 * there (it's already a member of that channel). Only forwards of an actual channel
 * post carry that; other forward types (DMs, "hidden sender") return null.
 */
function channelOrigin(msg) {
  const o = msg.forward_origin;
  if (o && o.type === 'channel' && o.chat && o.message_id) {
    return { chat: o.chat.username ? '@' + o.chat.username : String(o.chat.id), messageId: o.message_id };
  }
  if (msg.forward_from_chat && msg.forward_from_chat.type === 'channel' && msg.forward_from_message_id) {
    const c = msg.forward_from_chat;
    return { chat: c.username ? '@' + c.username : String(c.id), messageId: msg.forward_from_message_id };
  }
  return null;
}

const FORWARD_PROMPT_KEYBOARD = (msgId, origin) => ({
  inline_keyboard: [[
    { text: '📢 Send to ad channels', callback_data: `fwd:${msgId}:${origin ? origin.chat : '0'}:${origin ? origin.messageId : 0}:s` },
    { text: '✖ Cancel', callback_data: `fwd:${msgId}:c` },
  ]],
});

/**
 * Lets you hand-pick what gets advertised: forward any message to the bot in the admin
 * chat (a channel post, a DM, anything) and it replies with a confirm button rather than
 * relaying it immediately — a stray forward into the admin chat shouldn't silently blast
 * out to every ad channel. Confirming re-forwards the original message on, so each target
 * shows "Forwarded from <its original source>", not from this admin chat.
 */
async function promptForward(msg) {
  if (!isForwardConfigured()) return;
  await post('sendMessage', {
    chat_id: msg.chat.id,
    message_thread_id: msg.message_thread_id,
    reply_to_message_id: msg.message_id,
    text: 'Forward this to your ad channels?',
    reply_markup: FORWARD_PROMPT_KEYBOARD(msg.message_id, channelOrigin(msg)),
  });
}

/** Routes an `fwd:<adminMsgId>:c` or `fwd:<adminMsgId>:<originChat>:<originMsgId>:s` callback_data. */
async function handleForwardCallback(cq) {
  const data = cq.data || '';
  const cancel = /^fwd:(\d+):c$/.exec(data);
  const send = /^fwd:(\d+):([^:]+):(\d+):s$/.exec(data);
  if (!cancel && !send) return false;

  if (!isFromAdminChat(cq.message.chat.id)) {
    await answerCallbackQuery(cq.id);
    return true;
  }

  if (cancel) {
    await answerCallbackQuery(cq.id);
    await post('editMessageText', {
      chat_id: cq.message.chat.id,
      message_id: cq.message.message_id,
      text: 'Cancelled.',
      reply_markup: { inline_keyboard: [] },
    });
    return true;
  }

  const [, adminMsgId, originChatRaw, originMsgIdRaw] = send;
  const origin = originChatRaw !== '0' ? { chat: originChatRaw, messageId: Number(originMsgIdRaw) } : null;

  // Guards against a double-tap re-forwarding while the first tap is still in flight.
  if (forwardLocks.has(adminMsgId)) {
    await answerCallbackQuery(cq.id, 'Still sending, try again.', true);
    return true;
  }
  forwardLocks.add(adminMsgId);
  try {
    let sent = 0;
    const targets = forwardTargets();

    // Firing all 45+ forwards at once trips Telegram's anti-spam rate limit on
    // contacts.ResolveUsername, which can lead to hours-long cooldowns. Instead, forward in
    // small batches processed in parallel, with a pause between batches to pace requests.
    const FORWARD_BATCH_SIZE = 5;
    const FORWARD_BATCH_DELAY_MS = 1000;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const forwardOne = async (target) => {
      const result =
        target.via === 'userbot'
          ? await userbot.forwardMessage({
              fromChat: origin && origin.chat,
              messageId: origin && origin.messageId,
              toChat: target.chat,
              threadId: target.threadId,
            })
          : target.via === 'userbot2'
          ? await userbot2.forwardMessage({
              fromChat: origin && origin.chat,
              messageId: origin && origin.messageId,
              toChat: target.chat,
              threadId: target.threadId,
            })
          : await post('forwardMessage', {
              chat_id: target.chat,
              message_thread_id: target.threadId,
              from_chat_id: cq.message.chat.id,
              message_id: Number(adminMsgId),
            });
      if (result.ok) {
        sent++;
      } else {
        console.error(`[telegram] forward to ${target.chat} (${target.via}) failed: ${result.reason}`);
      }
    };

    for (let i = 0; i < targets.length; i += FORWARD_BATCH_SIZE) {
      const batch = targets.slice(i, i + FORWARD_BATCH_SIZE);
      await Promise.all(batch.map(forwardOne));
      if (i + FORWARD_BATCH_SIZE < targets.length) await sleep(FORWARD_BATCH_DELAY_MS);
    }
    await answerCallbackQuery(
      cq.id,
      sent === targets.length ? `Sent to ${sent} channel${sent === 1 ? '' : 's'}.` : `Sent to ${sent}/${targets.length} — check logs.`,
      sent !== targets.length
    );
    await post('editMessageText', {
      chat_id: cq.message.chat.id,
      message_id: cq.message.message_id,
      text: sent ? `✅ Forwarded to ${sent} channel${sent === 1 ? '' : 's'}.` : '❌ Forward failed for all channels.',
      reply_markup: { inline_keyboard: [] },
    });
  } finally {
    forwardLocks.delete(adminMsgId);
  }
  return true;
}

/**
 * The on-demand report (button tap / `/stock`), unlike notifyOutOfStock above: it always
 * replies, even with nothing to report, since it was explicitly asked for.
 */
function sendFullStockReport() {
  const products = currentOutOfStock();
  if (!products.length) {
    return post('sendMessage', {
      chat_id: process.env.TELEGRAM_ADMIN_CHAT_ID,
      message_thread_id: threadId('TELEGRAM_TOPIC_OUT_OF_STOCK'),
      text: '<b>Stock report</b>\nNothing out of stock right now.',
      parse_mode: 'HTML',
      reply_markup: STOCK_REPORT_BUTTON,
    });
  }
  return sendOutOfStockList(products);
}

/** `text` shows as a small toast on the tapping device; showAlert makes it a blocking popup. */
function answerCallbackQuery(id, text, showAlert = false) {
  return post('answerCallbackQuery', { callback_query_id: id, ...(text ? { text, show_alert: showAlert } : {}) });
}

// Only the configured shop chat gets a reply — otherwise anyone who can message this
// bot (a stray DM, or it sitting in an unrelated group) could pull the full inventory.
function isFromAdminChat(chatId) {
  return String(chatId) === String(process.env.TELEGRAM_ADMIN_CHAT_ID);
}

function orderSummaryLine(o) {
  return `• <code>${escapeHtml(o.id)}</code> — ${escapeHtml(STATUS_LABEL[o.status] || o.status)} — ${money(o.total)}`;
}

/** `/orders` — currently-open orders only, capped and oldest-first, mirroring the stock
    report's "live snapshot, not a full log" approach. Full history stays on the web admin. */
function sendOpenOrdersList(chatId, replyThreadId) {
  const rows = orders.listOpenOrders();
  if (!rows.length) {
    return post('sendMessage', {
      chat_id: chatId,
      message_thread_id: replyThreadId,
      text: '<b>Orders</b>\nNothing open right now.',
      parse_mode: 'HTML',
    });
  }
  const text = [`<b>Open orders</b> (${rows.length})`, ...rows.map(orderSummaryLine)].join('\n');
  return post('sendMessage', {
    chat_id: chatId,
    message_thread_id: replyThreadId,
    text,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: rows.map((o) => [{ text: `Open ${o.id}`, callback_data: `order:${o.id}:view` }]) },
  });
}

/** Same CTCG-#### normalization the storefront's own order lookup uses. */
function normalizeOrderId(raw) {
  const digits = String(raw || '').trim().toUpperCase().replace(/^CTCG-?/, '');
  return digits ? `CTCG-${digits}` : '';
}

/** `/order <id>` — any status, read-only card once terminal, for pulling up a specific
    order (e.g. answering a customer) without browsing the open-orders list. */
function sendOrderLookup(chatId, replyThreadId, rawId) {
  if (!String(rawId || '').trim()) {
    return post('sendMessage', {
      chat_id: chatId,
      message_thread_id: replyThreadId,
      text: '<b>Orders</b>\nUsage: /order CTCG-1234',
      parse_mode: 'HTML',
    });
  }
  const id = normalizeOrderId(rawId);
  const order = id ? orders.findOrder(id) : null;
  if (!order) {
    return post('sendMessage', {
      chat_id: chatId,
      message_thread_id: replyThreadId,
      text: `<b>Orders</b>\nNo order found for "${escapeHtml(rawId)}".`,
      parse_mode: 'HTML',
    });
  }
  return post('sendMessage', {
    chat_id: chatId,
    message_thread_id: replyThreadId,
    text: buildMessage(order, orders.getOrderItems(id)),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: buildOrderKeyboard(order),
  });
}

// Guards against a rapid double-tap firing two concurrent mutations for the same order.
// handleUpdate's caller runs each update fire-and-forget (see startPolling below), so two
// callback_query updates arriving in the same getUpdates batch really can race each other.
const orderLocks = new Set();

// Same double-tap guard as orderLocks, keyed by the forwarded message's ID instead of an order ID.
const forwardLocks = new Set();

/** Routes an `order:<id>:<action>` callback_data. Returns false if `cq` wasn't one of ours. */
async function handleOrderCallback(cq) {
  const m = /^order:([A-Za-z0-9-]+):(advance|cancel_ask|cancel_confirm|cancel_back|view)$/.exec(cq.data || '');
  if (!m) return false;
  const [, id, action] = m;

  if (!isFromAdminChat(cq.message.chat.id)) {
    await answerCallbackQuery(cq.id);
    return true;
  }

  if (action === 'view' || action === 'cancel_ask' || action === 'cancel_back') {
    const order = orders.findOrder(id);
    if (!order) {
      await answerCallbackQuery(cq.id, 'Order not found.', true);
      return true;
    }
    await answerCallbackQuery(cq.id);

    if (action === 'view') {
      await post('sendMessage', {
        chat_id: cq.message.chat.id,
        message_thread_id: cq.message.message_thread_id,
        text: buildMessage(order, orders.getOrderItems(id)),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildOrderKeyboard(order),
      });
    } else {
      await post('editMessageReplyMarkup', {
        chat_id: cq.message.chat.id,
        message_id: cq.message.message_id,
        reply_markup: buildOrderKeyboard(order, action === 'cancel_ask' ? 'confirm_cancel' : 'default'),
      });
    }
    return true;
  }

  // Mutating actions from here: advance, cancel_confirm.
  if (orderLocks.has(id)) {
    await answerCallbackQuery(cq.id, 'Still processing, try again.', true);
    return true;
  }
  orderLocks.add(id);
  try {
    const result = orders.advanceOrderStatus(id, action === 'cancel_confirm' ? 'cancelled' : undefined);
    await answerCallbackQuery(cq.id, result.ok ? undefined : result.error, !result.ok);

    // Refresh the card either way — on failure this self-heals a stale keyboard back to
    // the true current state (e.g. someone already advanced it via the web admin).
    const current = result.ok ? result.order : orders.findOrder(id);
    if (current) {
      const items = result.ok ? result.items : orders.getOrderItems(id);
      await editOrderCard(cq.message.chat.id, cq.message.message_id, current, items);
    }
  } finally {
    orderLocks.delete(id);
  }
  return true;
}

function sendDm(userId, text) {
  return post('sendMessage', {
    chat_id: userId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let botUsername = '';
let botId = 0;

function getBotUsername() {
  return botUsername;
}

function getBotId() {
  return botId;
}

async function loadBotIdentity() {
  const result = await post('getMe', {});
  if (result.ok) {
    botUsername = result.result.username || '';
    botId = result.result.id || 0;
    hub.setBotUsername(botUsername);
  } else {
    console.error(`[telegram] getMe failed: ${result.reason}`);
  }
}

// Buyers' Telegram login needs the bot's ID. It used to be looked up only at startup, so
// one failed getMe (Telegram slow while Railway booted) left login "not set up" until the
// next restart. Customer pages call this instead; it retries at most once a minute.
let identityTriedAt = 0;
let identityLoading = null;
async function ensureBotIdentity() {
  if (botId || !process.env.TELEGRAM_BOT_TOKEN) return;
  if (identityLoading) return identityLoading;
  if (Date.now() - identityTriedAt < 60_000) return;
  identityTriedAt = Date.now();
  identityLoading = loadBotIdentity()
    .catch(() => {})
    .finally(() => {
      identityLoading = null;
    });
  return identityLoading;
}

function productKey(p) {
  return [p.name, p.set_name, p.number, p.condition, p.variant]
    .map((v) => String(v || '').trim().toLowerCase())
    .join('|');
}

function wishlistMessage(products) {
  const lines = products.map((p) => {
    const detail = [p.set_name, p.number].filter(Boolean).join(' ');
    const tag = p.variant && p.variant !== 'Normal' ? `${p.condition}, ${p.variant}` : p.condition;
    // The card's name opens it on the storefront, so the buyer doesn't have to search.
    return `• <a href="${escapeAttr(cardLink(p))}">${escapeHtml(p.name)}</a>${detail ? ' — ' + escapeHtml(detail) : ''} [${escapeHtml(tag)}] ${money(p.price)}`;
  });
  return ['🔔 <b>Now in stock, from your wishlist</b>', '', ...lines, '', siteLink('/')].join('\n');
}

/**
 * Called whenever cards move into 'live' (single adds/edits, set and CSV-style imports,
 * and cancel-restocks). Each call is one live transition, so a card that sells out and
 * returns alerts its wishlisters again without any extra bookkeeping.
 */
const alertsOn = () => getSettings().restockAlerts === 'on';

async function alertWishlists(rows) {
  if (!process.env.TELEGRAM_BOT_TOKEN || !alertsOn()) return;
  const byKey = new Map();
  for (const r of rows) {
    if (r.status !== 'live' || !(Number(r.qty) > 0)) continue;
    const key = productKey(r);
    if (!byKey.has(key)) byKey.set(key, r);
  }
  if (!byKey.size) return;

  const products = [...byKey.values()];
  const perUser = new Map();
  for (const sub of wishlist.allSubscriptions()) {
    for (const product of products) {
      if (!wishlist.matchesWish(product, sub)) continue;
      if (!perUser.has(sub.userId)) perUser.set(sub.userId, new Map());
      perUser.get(sub.userId).set(productKey(product), product);
    }
  }

  for (const [userId, matches] of perUser) {
    const result = await sendDm(userId, wishlistMessage([...matches.values()]));
    if (!result.ok) console.error(`[telegram] wishlist alert to ${userId} failed: ${result.reason}`);
    await sleep(100);
  }
}

const PRIVATE_HELP_FULL = [
  '<b>Crazed TCG</b>',
  'Use /wishlist to get a message when a card is back in stock.',
  '/wishlist — see and edit your wishlist',
  '/referral — get your referral code',
].join('\n');
const PRIVATE_HELP_SHORT = ['<b>Crazed TCG</b>', '/referral — get your referral code'].join('\n');
const privateHelp = () => (alertsOn() ? PRIVATE_HELP_FULL : PRIVATE_HELP_SHORT);

// Between typing a card name and tapping its set. In memory only: a restart just means
// the user taps Add a card again.
const WISH_PICK_TTL_MS = 15 * 60_000;
const pendingWishPicks = new Map(); // userId -> { name, sets, expiresAt }

const setsForCardName = db.prepare(
  `SELECT DISTINCT set_name FROM products
   WHERE instr(lower(name), lower(@name)) > 0 AND set_name <> ''
   ORDER BY set_name COLLATE NOCASE LIMIT 12`
);

function replyPrivate(msg, text, extra = {}) {
  return post('sendMessage', {
    chat_id: msg.chat.id,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...extra,
  });
}

function removeButton(id) {
  return { inline_keyboard: [[{ text: '❌ Remove', callback_data: `wish:del:${id}` }]] };
}

const WISH_ADD_BUTTON = { text: '➕ Add a card', callback_data: 'wish:new' };

function wishLabel(item) {
  return item.set_name ? `${item.query} · ${item.set_name}` : item.query;
}

function wishlistView(userId) {
  const items = wishlist.listWish(userId);
  const addRow = [WISH_ADD_BUTTON];
  if (!items.length) {
    return {
      text: 'Your wishlist is empty.\nTap <b>Add a card</b>, then type the Pokémon\'s name and pick its set.',
      reply_markup: { inline_keyboard: [addRow] },
    };
  }
  return {
    text: '<b>Your wishlist</b>\nTap an item to remove it.',
    reply_markup: {
      inline_keyboard: [
        ...items.map((i) => [{ text: `❌ ${wishLabel(i)}`, callback_data: `wish:del:${i.id}` }]),
        addRow,
      ],
    },
  };
}

/** Step 1: a typed Pokémon name. Step 2 (below) is a tap on the set it appears in. */
async function startWishPick(msg, rawName) {
  const name = rawName.slice(0, 40);
  if (name.length < 2) return replyPrivate(msg, 'Type a Pokémon name, like <b>charizard</b>.');

  const sets = setsForCardName.all({ name }).map((r) => r.set_name);
  if (!sets.length) {
    return replyPrivate(
      msg,
      `I couldn't find any <b>${escapeHtml(name)}</b> cards yet. Check the spelling, or type just the Pokémon's name.`
    );
  }

  pendingWishPicks.set(msg.from.id, { name, sets, expiresAt: Date.now() + WISH_PICK_TTL_MS });
  const rows = [];
  sets.forEach((set, i) => {
    if (i % 2 === 0) rows.push([]);
    rows[rows.length - 1].push({ text: set, callback_data: `wish:set:${i}` });
  });
  rows.push([{ text: '✖ Cancel', callback_data: 'wish:cancel' }]);
  return replyPrivate(msg, `Which set is <b>${escapeHtml(name)}</b> from?`, {
    reply_markup: { inline_keyboard: rows },
  });
}

async function handleWishCallback(cq) {
  const data = cq.data || '';
  const del = /^wish:del:(\d+)$/.exec(data);
  const set = /^wish:set:(\d+)$/.exec(data);
  const isWish = del || set || data === 'wish:new' || data === 'wish:cancel';
  if (!isWish) return false;

  const chat = cq.message.chat;
  if (chat.type !== 'private') {
    await answerCallbackQuery(cq.id);
    return true;
  }
  const userId = cq.from.id;

  if (data === 'wish:new') {
    await answerCallbackQuery(cq.id);
    await post('sendMessage', {
      chat_id: chat.id,
      text: 'Type the Pokémon\'s name, like <b>charizard</b>.',
      parse_mode: 'HTML',
    });
    return true;
  }

  if (data === 'wish:cancel') {
    pendingWishPicks.delete(userId);
    await answerCallbackQuery(cq.id);
    await editPrivateMessage(cq, 'Cancelled.', { inline_keyboard: [] });
    return true;
  }

  if (del) {
    const removed = wishlist.removeWishById(userId, Number(del[1]));
    await answerCallbackQuery(cq.id, removed ? 'Removed' : 'Already removed');
    const view = wishlistView(userId);
    await editPrivateMessage(cq, view.text, view.reply_markup);
    return true;
  }

  const pick = pendingWishPicks.get(userId);
  if (!pick || pick.expiresAt < Date.now()) {
    pendingWishPicks.delete(userId);
    await answerCallbackQuery(cq.id, 'That prompt expired. Tap Add a card again.', true);
    await editPrivateMessage(cq, 'That prompt expired.', { inline_keyboard: [] });
    return true;
  }
  const chosen = pick.sets[Number(set[1])];
  if (!chosen) {
    await answerCallbackQuery(cq.id);
    return true;
  }
  pendingWishPicks.delete(userId);

  const result = wishlist.addWish(userId, pick.name, chosen);
  if (result.status === 'full') {
    await answerCallbackQuery(cq.id, `Your wishlist is full (${wishlist.MAX_ITEMS}).`, true);
    return true;
  }
  const label = `${pick.name} · ${chosen}`;
  const text =
    result.status === 'exists'
      ? `<b>${escapeHtml(label)}</b> is already on your wishlist.`
      : `✅ Added <b>${escapeHtml(label)}</b>. I'll message you when it's back in stock.`;
  await answerCallbackQuery(cq.id);
  await editPrivateMessage(
    cq,
    text,
    result.status === 'added' ? removeButton(result.id) : { inline_keyboard: [] }
  );
  return true;
}

function editPrivateMessage(cq, text, replyMarkup) {
  return post('editMessageText', {
    chat_id: cq.message.chat.id,
    message_id: cq.message.message_id,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: replyMarkup,
  });
}

async function handleWishlistCommand(msg) {
  const view = wishlistView(msg.from.id);
  return replyPrivate(msg, view.text, { reply_markup: view.reply_markup });
}

function handleReferralCommand(msg) {
  const code = referrals.getOrCreateReferralCode(msg.from.id);
  return replyPrivate(
    msg,
    [
      `<b>Your referral code:</b> <code>${escapeHtml(code)}</code>`,
      `Friends get ${referrals.REFERRAL_DISCOUNT}% off with it at checkout. Once their order is paid, you get ${referrals.REWARD_DISCOUNT}% off your next order.`,
      'Both of you log in with Telegram on the storefront to use codes.',
      siteLink('/'),
    ].join('\n')
  );
}

async function handlePrivateMessage(msg) {
  const text = typeof msg.text === 'string' ? msg.text.trim() : '';
  if (!text) return;
  const [head = '', payload = ''] = text.split(/\s+/);
  const command = head.split('@')[0].toLowerCase();

  if (command === '/referral') return handleReferralCommand(msg);
  // With restock alerts off (Admin → Settings), wishlist links and commands get the help.
  if (!alertsOn()) return replyPrivate(msg, privateHelp());
  // t.me/<bot>?start=wishlist (the storefront's "Tell Me When It's Back") opens the wishlist.
  if (command === '/start' && payload.toLowerCase() === 'wishlist') return handleWishlistCommand(msg);
  if (command === '/start' || command === '/help') return replyPrivate(msg, privateHelp());
  if (command === '/wishlist') return handleWishlistCommand(msg);
  if (!text.startsWith('/')) return startWishPick(msg, text);
}

events.on('referralRewarded', async ({ ownerId, code, value }) => {
  const result = await sendDm(
    ownerId,
    `🎉 Your friend's order is paid.\nYour thank-you code: <code>${escapeHtml(code)}</code> for ${value}% off your next order. Log in with Telegram on the storefront to use it.`
  );
  if (!result.ok) console.error(`[telegram] referral reward DM to ${ownerId} failed: ${result.reason}`);
});

// A claim buyer chose mailing or self-collect on their My Claims page: the bills (and
// totals) you sent may have changed.
events.on('claimDeliveryChosen', ({ customer, choice, event, orders: changed }) => {
  if (!isConfigured()) return;
  const who = customer.username ? '@' + escapeHtml(customer.username) : escapeHtml(customer.firstName || 'A buyer');
  const what = choice === 'pickup' ? `will <b>self-collect</b> at ${escapeHtml(event.label)}` : 'wants their claims <b>mailed</b>';
  const lines = changed.map((o) => `• <code>${escapeHtml(o.id)}</code> ${escapeHtml(o.delivery)}, total ${money(o.total)}`);
  const text = [`📦 ${who} ${what} (chosen on the website).`, ...lines];
  if (lines.length) text.push('', 'Resend the bill if you already sent one.');
  if (choice === 'pickup') text.push(lines.length ? 'New claims will be set aside for collection too.' : 'New claims will be set aside for collection.');
  notifyAdmin(text.join('\n')).catch(() => {});
});

events.on('productsLive', (rows) => {
  alertWishlists(rows).catch((err) => console.error('[telegram] wishlist alerts failed:', err.message));
});

/* ------------------------------------------------------ buyer order updates --- */

const NOT_YET_SHIPPED = new Set(['awaiting payment', 'paid', 'packed']);

function trackingLines(order) {
  const number = order.tracking_number || '';
  if (!number) return '';
  return (
    `\nTracking number: <code>${escapeHtml(number)}</code>` +
    `\n<a href="${escapeAttr(orders.trackingUrl(number))}">Track your parcel on SingPost</a>`
  );
}

function accountFooter() {
  return `\n\n<a href="${escapeAttr(siteLink('/account'))}">See your orders</a>`;
}

/** An ISO time as the shop's local (Singapore) time, e.g. "Mon, 30 Nov, 8:47 pm". */
function shopTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return d.toLocaleString('en-SG', {
      timeZone: 'Asia/Singapore',
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    // No time zone data in this Node build: UTC+8 by hand.
    return new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');
  }
}

/**
 * The short message a buyer gets when their order moves on, or '' for steps that don't
 * need one. Shop orders: paid, mailed and cancelled, and a cancelled order being restored.
 * Claim sale orders: paid and mailed, and a restore straight to paid (anything else about
 * a claim bill is handled in the seller's own chat). extra.dropped is how many cards a
 * restore left off because they were no longer available.
 */
function buyerStatusMessage(order, from, to, reason, settings, extra = {}) {
  const id = `<code>${escapeHtml(order.id)}</code>`;
  const contact = escapeHtml(settings.contactTelegram || 'us');
  const pickup = order.delivery === 'Self-Pickup';
  const held = /^Hold Mailing/.test(order.delivery || '');
  const paidNext = pickup
    ? order.pickup_label
      ? `Your cards are set aside for you to collect at ${escapeHtml(order.pickup_label)}.`
      : 'Your cards are set aside for pickup.'
    : held
      ? "We'll hold your cards for a combined parcel, as you asked."
      : "We'll mail it by SingPost tracked mail within 2–3 working days and send you the tracking number here.";

  if (from === 'cancelled' && reason === 'restored') {
    const dropped = Number(extra.dropped) || 0;
    const droppedNote = dropped
      ? `\n${dropped === 1 ? 'One card' : `${dropped} cards`} from it ${dropped === 1 ? 'was' : 'were'} no longer available, so ${
          dropped === 1 ? 'it has' : 'they have'
        } been taken off. The new total is <b>${money(order.total)}</b>.`
      : '';
    if (to === 'paid') {
      return `✅ <b>Your order is back on</b>\nOrder ${id} has been restored and is marked paid.${droppedNote}\n${paidNext}${accountFooter()}`;
    }
    if (to === 'awaiting payment' && order.source !== 'claim') {
      const { expiresAt } = orders.reservationFields(order, settings.reservation);
      const payBy = expiresAt ? shopTime(expiresAt) : '';
      return (
        `🔄 <b>Your order is back on</b>\nOrder ${id} has been reopened and your cards are held for you again.${droppedNote}\n` +
        `Please pay <b>${money(order.total)}</b> by PayNow${payBy ? ` by <b>${escapeHtml(payBy)}</b> (Singapore time)` : ''}, ` +
        `with ${id} as the reference, and send your payment screenshot to ${contact}.` +
        (payBy ? " If it isn't paid by then, the cards go back on sale." : '') +
        accountFooter()
      );
    }
    return '';
  }

  if (to === 'paid' && from === 'awaiting payment') {
    if (reason === 'at-table') return ''; // paid at the show while collecting: they're right there
    return `✅ <b>Payment received</b>\nThank you! Order ${id} is paid. ${paidNext}${accountFooter()}`;
  }
  if (to === 'mailed' && NOT_YET_SHIPPED.has(from) && !pickup) {
    return `📮 <b>Your order is on its way</b>\nOrder ${id} has been mailed by SingPost tracked mail.${trackingLines(order)}${accountFooter()}`;
  }
  if (to === 'cancelled' && order.source !== 'claim') {
    if (reason === 'expired') {
      return (
        `<b>Order cancelled</b>\nOrder ${id} was cancelled because payment wasn't confirmed within ${settings.reservation} minutes, so the cards are back on sale.\n` +
        `If you already paid, message ${contact} with your order ID and we'll refund you in full.${accountFooter()}`
      );
    }
    return `<b>Order cancelled</b>\nOrder ${id} has been cancelled. If you have any questions, message ${contact}.${accountFooter()}`;
  }
  return '';
}

/** Sends one order update to the buyer, if they logged in with Telegram. */
async function messageBuyer(order, text) {
  if (!text || !process.env.TELEGRAM_BOT_TOKEN) return;
  const userId = Number(order.telegram_user_id);
  if (!Number.isSafeInteger(userId) || userId <= 0) return;
  // A buyer who never started the bot can't be messaged; that's expected, so just log it.
  const result = await sendDm(userId, text);
  if (!result.ok) console.error(`[telegram] order update for ${order.id} to ${userId} failed: ${result.reason}`);
}

// These never throw: the status change is already saved by the time they run, and a
// failed message must not look like a failed change to the seller.
events.on('orderStatusChanged', ({ order, from, to, reason, dropped }) => {
  Promise.resolve()
    .then(() => {
      const settings = getSettings();
      if (settings.buyerUpdates === 'off') return;
      return messageBuyer(order, buyerStatusMessage(order, from, to, reason, settings, { dropped }));
    })
    .catch((err) => console.error('[telegram] order update failed:', err.message));
});

/**
 * A cancelled order restored from the web admin (orders.restoreOrder). The seller's old
 * card for it in the chat says Cancelled and has no buttons, so a shop order gets a fresh
 * card with the working buttons, under a line saying what happened. A claim sale bill just
 * gets that line (it is run from the Claim Sales page). Also sends the sold-out roll-up
 * for any card the restore took the last copy of, as checkout does.
 */
function restoredNote(order, dropped) {
  const minutes = getSettings().reservation;
  const status = STATUS_LABEL[order.status] || order.status;
  const hold =
    order.status === 'awaiting payment' && order.source !== 'claim' && minutes > 0 ? ` (new ${minutes}-minute payment window)` : '';
  const lines = [`🔄 <b>Cancelled order restored</b>: now ${escapeHtml(status)}${hold}`];
  if (order.source === 'claim') {
    lines[0] = `🔄 <b>Cancelled claim sale bill restored</b>: now ${escapeHtml(status)}`;
    lines.push(`<code>${escapeHtml(order.id)}</code> · ${escapeHtml(order.buyer)}${order.telegram ? ` (${escapeHtml(order.telegram)})` : ''} · ${money(order.total)}`);
  }
  if (dropped.length) {
    lines.push(
      `Left off (no longer available): ${dropped.map((i) => escapeHtml(i.name)).join(', ')}`
    );
  }
  return lines.join('\n');
}

events.on('orderRestored', ({ order, items, dropped = [], outOfStock = [] }) => {
  if (!isConfigured()) return;
  const note = restoredNote(order, dropped);
  const send =
    order.source === 'claim'
      ? notifyAdmin(note)
      : post('sendMessage', {
          chat_id: process.env.TELEGRAM_ADMIN_CHAT_ID,
          message_thread_id: threadId('TELEGRAM_TOPIC_SALES'),
          text: `${note}\n\n${buildMessage(order, items)}`,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: buildOrderKeyboard(order),
        });
  Promise.resolve(send)
    .then((result) => {
      if (result && !result.ok) console.error(`[telegram] restored-order notice for ${order.id} failed: ${result.reason}`);
    })
    .then(() => notifyOutOfStock(outOfStock))
    .catch((err) => console.error('[telegram] restored-order notice failed:', err.message));
});

// A tracking number added after the order was already marked mailed.
events.on('orderTrackingChanged', ({ order }) => {
  Promise.resolve()
    .then(() => {
      if (getSettings().buyerUpdates === 'off') return;
      if (!['mailed', 'completed'].includes(order.status) || order.delivery === 'Self-Pickup') return;
      return messageBuyer(
        order,
        `📮 <b>Tracking number for order <code>${escapeHtml(order.id)}</code></b>${trackingLines(order)}${accountFooter()}`
      );
    })
    .catch((err) => console.error('[telegram] tracking update failed:', err.message));
});

async function handleUpdate(update) {
  const cq = update.callback_query;
  if (cq) {
    if (await handleWishCallback(cq)) return;
    if (await handleOrderCallback(cq)) return;
    if (await handleForwardCallback(cq)) return;
    if (cq.data === 'stock_report') {
      await answerCallbackQuery(cq.id);
      if (isFromAdminChat(cq.message.chat.id)) await sendFullStockReport();
      return;
    }
    return;
  }

  const msg = update.message;
  if (msg && isFromAdminChat(msg.chat.id) && isForwardedMessage(msg)) {
    await promptForward(msg);
    return;
  }
  if (msg && msg.chat.type === 'private') {
    await handlePrivateMessage(msg);
    return;
  }

  const text = msg && typeof msg.text === 'string' ? msg.text.trim() : '';
  if (!text || !isFromAdminChat(msg.chat.id)) return;

  // Replies land wherever the command was typed, falling back to Sales — unlike /stock's
  // reply, which always targets its own topic regardless of where it was invoked.
  const replyThreadId = msg.message_thread_id || threadId('TELEGRAM_TOPIC_SALES');

  if (text === '/stock' || text.startsWith('/stock@')) {
    await sendFullStockReport();
  } else if (text === '/orders' || text.startsWith('/orders@')) {
    await sendOpenOrdersList(msg.chat.id, replyThreadId);
  } else if (/^\/order(@\w+)?(\s|$)/.test(text)) {
    const arg = text.replace(/^\/order(@\w+)?\s*/, '');
    await sendOrderLookup(msg.chat.id, replyThreadId, arg);
  }
}

let polling = false;
let pollAbortController = null;

/** Own fetch rather than post() — needs its own AbortController so stopPolling() can
    cut the in-flight long-poll short instead of leaving the process waiting on it. */
async function getUpdates(offset) {
  const controller = new AbortController();
  pollAbortController = controller;
  const timer = setTimeout(() => controller.abort(), 35_000);
  try {
    const res = await fetch(`${API_ROOT}/bot${process.env.TELEGRAM_BOT_TOKEN}/getUpdates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ offset, timeout: 30, allowed_updates: ['message', 'callback_query'] }),
      signal: controller.signal,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || payload.ok === false) {
      return { ok: false, reason: payload.description || `HTTP ${res.status}` };
    }
    return { ok: true, result: payload.result };
  } catch (err) {
    return { ok: false, reason: err.name === 'AbortError' ? 'aborted' : err.message };
  } finally {
    clearTimeout(timer);
    pollAbortController = null;
  }
}

/**
 * Long-polls for the "Full stock report" button tap and the /stock command. There's no
 * webhook (this app has no fixed public HTTPS URL when run locally), so this is what
 * lets the bot respond to anything instead of only ever sending. Running two instances
 * against the same bot token at once (e.g. a local dev server left open alongside
 * production) makes them race for the same updates — only run one at a time.
 */
async function startPolling() {
  if ((!isConfigured() && !isForwardConfigured()) || polling) return;
  polling = true;

  // Defensive: getUpdates 409s if a webhook is set. This app has never called
  // setWebhook, but clearing it is cheap insurance against a stale one from elsewhere.
  await post('deleteWebhook', {}).catch(() => {});
  await loadBotIdentity().catch(() => {});
  await post('setMyCommands', {
    commands: [
      { command: 'stock', description: 'Current out-of-stock report' },
      { command: 'orders', description: 'List open orders' },
      { command: 'order', description: 'Look up one order by ID' },
    ],
  }).catch(() => {});
  await syncPrivateCommands();
  await syncMenuButton();

  let offset = 0;
  while (polling) {
    const result = await getUpdates(offset);
    if (!polling) break;
    if (!result.ok) {
      console.error('[telegram] getUpdates failed:', result.reason);
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    for (const update of result.result || []) {
      offset = update.update_id + 1;
      handleUpdate(update).catch((err) => console.error('[telegram] update handling failed:', err.message));
    }
  }
}

function stopPolling() {
  polling = false;
  if (pollAbortController) pollAbortController.abort();
}

/** A plain heads-up to the admin chat (e.g. from the claim sale leftovers job). */
async function notifyAdmin(html) {
  if (!isConfigured()) return { ok: false, reason: 'not configured' };
  return post('sendMessage', {
    chat_id: process.env.TELEGRAM_ADMIN_CHAT_ID,
    message_thread_id: threadId('TELEGRAM_TOPIC_SALES'),
    text: html,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
}

async function sendTest() {
  if (!isConfigured()) {
    return {
      ok: false,
      reason: 'TELEGRAM_BOT_TOKEN / TELEGRAM_ADMIN_CHAT_ID are not set in .env',
    };
  }
  return post('sendMessage', {
    chat_id: process.env.TELEGRAM_ADMIN_CHAT_ID,
    message_thread_id: threadId('TELEGRAM_TOPIC_SALES'),
    text: '<b>Crazed TCG</b>\nTest notification - your bot is wired up correctly.',
    parse_mode: 'HTML',
  });
}

/** With the Mini App on, the bot's menu button (beside the message box) opens the shop. */
function syncMenuButton() {
  const on = getSettings().miniApp === 'on';
  return post('setChatMenuButton', {
    menu_button: on ? { type: 'web_app', text: 'Shop', web_app: { url: hub.SITE_ORIGIN + '/' } } : { type: 'default' },
  }).catch(() => {});
}

/** The bot's command menu in private chats; /wishlist only while restock alerts are on. */
function syncPrivateCommands() {
  return post('setMyCommands', {
    scope: { type: 'all_private_chats' },
    commands: [
      alertsOn() ? { command: 'wishlist', description: 'Restock alerts for cards you want' } : null,
      { command: 'referral', description: 'Get your referral code' },
      { command: 'help', description: 'How this bot works' },
    ].filter(Boolean),
  }).catch(() => {});
}

module.exports = {
  syncPrivateCommands,
  syncMenuButton,
  notifyNewOrder,
  notifyOutOfStock,
  queueRestock,
  flushRestocks,
  lastRestockInfo,
  redoLastRestock,
  sendTest,
  notifyAdmin,
  isConfigured,
  buildMessage,
  getBotUsername,
  getBotId,
  ensureBotIdentity,
  startPolling,
  stopPolling,
};
