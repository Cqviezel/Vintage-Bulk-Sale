'use strict';

// The main Telegram channel as the shop's hub: the channel the bot already posts restocks
// to (TELEGRAM_RESTOCK_CHANNEL, e.g. @crazedtcg).
//
// - Restock posts are remembered card by card, and edited as cards sell: a sold card is
//   struck through and marked SOLD, and the heading counts how many have gone. Only the
//   bot's own posts can be edited, so posts made by hand are left alone.
// - A "hub" post (live stock numbers and one Open Shop button) the seller posts and pins
//   from Admin → Settings into its own topic, kept up to date by the bot.
//
// Restock posts carry their links in the text rather than as buttons under them, so they
// read cleanly in the group.
// - The channel's member count, for the storefront's "Join 1,240 collectors" links.
// - Visits and orders that arrive from Telegram links (?src=tg), for Admin → Analytics.
//
// Its own small Bot API helper rather than telegram.js's, so telegram.js can require
// this module without a require cycle.

const { db, getSettings } = require('./db');

const API_ROOT = process.env.TELEGRAM_API_ROOT || 'https://api.telegram.org';

db.exec(`
  CREATE TABLE IF NOT EXISTS channel_posts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id     TEXT NOT NULL,
    message_id  INTEGER NOT NULL,
    kind        TEXT NOT NULL,
    payload     TEXT NOT NULL DEFAULT '{}',
    shown       TEXT NOT NULL DEFAULT '',
    fails       INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_channel_posts_kind ON channel_posts(kind, created_at);

  -- One row per visit that arrived from a Telegram link (?src=tg). "visitor" is the same
  -- salted IP hash page_views uses, never the IP itself.
  CREATE TABLE IF NOT EXISTS traffic_sources (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    visitor     TEXT NOT NULL,
    source      TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_traffic_sources_created ON traffic_sources(created_at);
`);
const orderCols = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
if (!orderCols.includes('ref_source')) db.exec("ALTER TABLE orders ADD COLUMN ref_source TEXT NOT NULL DEFAULT ''");

function channel() {
  return String(process.env.TELEGRAM_RESTOCK_CHANNEL || '').trim();
}
function isConfigured() {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && channel());
}

/** The restock topic's thread id (TELEGRAM_RESTOCK_TOPIC), or 0 for none. */
function restockTopic() {
  const n = Number(process.env.TELEGRAM_RESTOCK_TOPIC);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * A topic's thread id from the link Telegram's "Copy Link" gives for it (or for any
 * message in it): https://t.me/crazedtcg/123, https://t.me/crazedtcg/123/456,
 * https://t.me/c/1234567890/123, or just the number. Returns { id, chat } (chat is the
 * @name in the link, '' for a /c/ link), or null if it isn't one.
 */
function parseTopicLink(raw) {
  const v = String(raw || '').trim();
  if (/^\d{1,10}$/.test(v)) return Number(v) > 1 ? { id: Number(v), chat: '' } : null;
  const m = v.match(/^(?:https?:\/\/)?(?:t|telegram)\.me\/(?:c\/\d+|([A-Za-z0-9_]{4,32}))\/(\d{1,10})(?:\/\d+)?\/?(?:\?.*)?$/i);
  if (!m || Number(m[2]) <= 1) return null;
  return { id: Number(m[2]), chat: m[1] || '' };
}

/** The hub post's topic, from Admin → Settings (Hub Topic Link), or 0 when not set. */
function hubTopic() {
  const t = parseTopicLink(getSettings().hubTopic);
  return t ? t.id : 0;
}

async function api(method, body, timeoutMs = 10_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${API_ROOT}/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || payload.ok === false) return { ok: false, reason: payload.description || `HTTP ${res.status}` };
    return { ok: true, result: payload.result };
  } catch (err) {
    return { ok: false, reason: err.name === 'AbortError' ? 'timed out' : err.message };
  } finally {
    clearTimeout(timer);
  }
}

const esc = (s) =>
  String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
const escAttr = (s) => esc(s).replace(/"/g, '&quot;');
const money = (n) => '$' + Number(n || 0).toFixed(2);

/* -------------------------------------------------------------- links --- */

const SITE_ORIGIN = (() => {
  const raw = String(process.env.SITE_URL || '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/i.test(raw) ? raw : 'https://crazedtcg.com';
})();

/** A link into the shop, tagged ?src=tg so Analytics can count what Telegram brings in. */
function siteLink(path) {
  const url = new URL(SITE_ORIGIN + path);
  url.searchParams.set('src', 'tg');
  return url.toString();
}

/**
 * With the Mini App on, a shop link as a link that opens the shop inside Telegram
 * (https://t.me/<bot>?startapp=p<base64url path>); public/js/tgapp.js opens that path.
 * Otherwise, or for links elsewhere, the link as it is.
 */
function appLink(url) {
  if (!url || getSettings().miniApp !== 'on' || !botUsername) return url;
  let u;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if (u.origin !== SITE_ORIGIN) return url;
  u.searchParams.delete('src');
  const param = 'p' + Buffer.from(u.pathname + u.search + u.hash).toString('base64url');
  return param.length <= 512 ? `https://t.me/${botUsername}?startapp=${param}` : url;
}

/* ------------------------------------------------------ restock posts --- */

// Restock posts edited as their cards sell. Older posts are left as they are: by then
// nobody is scrolling back to them, and it keeps the sweep small.
const RESTOCK_TRACK_DAYS = 21;

/**
 * The restock message's text. `payload` is what sendRestockSummary built: { totalCount,
 * setCount, setNames, part, parts, last, blocks: [{ setName, setLink, total, partLabel,
 * cards: [{ id, name, tags, price, link }] }] }. `sold` is a Set of product ids now sold.
 */
function renderRestock(payload, sold = new Set(), emojis = {}) {
  return payload.v === 2 ? renderRestockV2(payload, sold, emojis) : renderRestockV1(payload, sold, emojis);
}

const priceRange = (min, max) => (Math.abs(min - max) < 0.005 ? money(min) : `${money(min)}–${money(max)}`);

/**
 * The single-message restock post (payload v2, from sendRestockSummary): a heading, one
 * line per set with its count and price range, then either every card (mode 'full') or
 * the most valuable few (mode 'picks') with "+N more in the shop", the sold count, and
 * the shop links. Cards that sell are struck through when the post is edited.
 */
function renderRestockV2(payload, sold = new Set(), { headerEmoji = '', footerEmoji = '' } = {}) {
  const ids = payload.allIds || [];
  const soldHere = ids.filter((id) => sold.has(id)).length;
  const n = payload.totalCount;
  const out = [`${headerEmoji ? headerEmoji + ' ' : ''}<b>Restocked: ${n} new card${n === 1 ? '' : 's'}</b>`];

  const sets = payload.sets || [];
  for (const s of sets.slice(0, 6)) {
    const name = s.setName ? (s.setLink ? link(appLink(s.setLink), s.setName) : esc(s.setName)) : 'Other cards';
    out.push(`📦 ${name} · ${s.total} card${s.total === 1 ? '' : 's'} · ${priceRange(s.min, s.max)}`);
  }
  if (sets.length > 6) out.push(`<i>+ ${sets.length - 6} more sets</i>`);

  if (soldHere) {
    out.push(
      soldHere === ids.length
        ? `✅ <b>All ${ids.length === 1 ? 'sold' : `${ids.length} sold`}!</b> Turn on notifications to catch the next drop.`
        : `🔥 <b>${soldHere} of ${ids.length} already sold</b>`
    );
  }

  const line = (c) => {
    const name = c.link ? link(appLink(c.link), c.name) : esc(c.name);
    const text = `${name} · ${esc(c.tags)} · ${money(c.price)}`;
    return c.id && sold.has(c.id) ? `• <s>${text}</s> SOLD` : `• ${text}`;
  };
  out.push('');
  if (payload.mode === 'picks') {
    const picks = payload.blocks.flatMap((b) => b.cards);
    out.push('⭐ <b>Top picks</b>', ...picks.map(line));
    const rest = n - picks.length;
    if (rest > 0) out.push(`<i>+ ${rest} more in the shop</i>`);
  } else {
    payload.blocks.forEach((b, i) => {
      if (payload.blocks.length > 1) {
        if (i) out.push('');
        out.push(`<b>${b.setName ? esc(b.setName) : 'Other cards'}</b>`);
      }
      out.push(...b.cards.map(line));
    });
  }
  out.push('', restockLinks(payload, footerEmoji));
  return out.join('\n');
}

/** Restock posts from before v2 (several "part N/M" messages), still edited as cards sell. */
function renderRestockV1(payload, sold = new Set(), { headerEmoji = '', footerEmoji = '' } = {}) {
  const cards = payload.blocks.flatMap((b) => b.cards);
  const soldHere = cards.filter((c) => c.id && sold.has(c.id)).length;
  const heading =
    `${headerEmoji ? headerEmoji + ' ' : ''}<b>Restocked</b> — ${payload.totalCount} card${payload.totalCount === 1 ? '' : 's'} across ` +
    `${payload.setCount} set${payload.setCount === 1 ? '' : 's'}${payload.parts > 1 ? ` — part ${payload.part}/${payload.parts}` : ''}` +
    `${payload.setCount > 1 ? `\n${esc(payload.setNames)}` : ''}`;
  const status = !soldHere
    ? ''
    : soldHere === cards.length
      ? `\n✅ <b>All ${cards.length === 1 ? 'sold' : `${cards.length} sold`}!</b> Turn on notifications to catch the next drop.`
      : `\n🔥 <b>${soldHere} of ${cards.length} already sold</b>`;
  const blocks = payload.blocks.map((b) => {
    const lines = b.cards.map((c) => {
      const name = c.link ? `<a href="${escAttr(appLink(c.link))}">${esc(c.name)}</a>` : esc(c.name);
      const line = `${name} — ${esc(c.tags)} — ${money(c.price)}`;
      return c.id && sold.has(c.id) ? `• <s>${line}</s> <b>SOLD</b>` : `• ${line}`;
    });
    const nameLabel = b.setName ? `<a href="${escAttr(appLink(b.setLink))}">${esc(b.setName)}</a>` : '';
    return `<blockquote expandable><b>${nameLabel}</b> (${b.total})${b.partLabel || ''}\n${lines.join('\n')}</blockquote>`;
  });
  const out = [heading + status, '', blocks.join('\n\n')];
  if (payload.last) out.push('', restockLinks(payload, footerEmoji));
  return out.join('\n');
}

const link = (href, text) => `<a href="${escAttr(href)}">${esc(text)}</a>`;

/** The links at the foot of a restock post (its last part only), in place of buttons. */
function restockLinks(payload, footerEmoji = '') {
  const first = [`${footerEmoji || '🛒'} ${link(appLink(siteLink('/?sort=new')), 'Shop the new cards')}`];
  const first0 = (payload.sets || payload.blocks)[0];
  const only = payload.setCount === 1 && first0 && first0.setName ? first0 : null;
  if (only && only.setLink) first.push(`📦 ${link(appLink(only.setLink), `All ${only.setName}`)}`);
  const lines = [first.join('  ·  ')];
  if (wishlistLink()) lines.push(`🔔 ${link(wishlistLink(), 'Get alerts for cards you want')}`);
  return lines.join('\n');
}

let botUsername = '';
function setBotUsername(name) {
  botUsername = String(name || '');
}
function wishlistLink() {
  if (getSettings().restockAlerts !== 'on') return '';
  return botUsername ? `https://t.me/${botUsername}?start=wishlist` : '';
}

const insertPost = db.prepare(
  'INSERT INTO channel_posts (chat_id, message_id, kind, payload, shown) VALUES (@chat_id, @message_id, @kind, @payload, @shown)'
);

/** Remembers a restock post the bot just made, so its cards can be marked SOLD later. */
function recordRestockPost(chatId, messageId, payload, emojis) {
  if (!messageId) return;
  insertPost.run({
    chat_id: String(chatId),
    message_id: messageId,
    kind: 'restock',
    payload: JSON.stringify({ ...payload, emojis }),
    shown: '',
  });
}

const recentRestocks = db.prepare(
  `SELECT * FROM channel_posts WHERE kind = 'restock' AND fails < 5
   AND created_at >= datetime('now', '-${RESTOCK_TRACK_DAYS} days') ORDER BY id`
);
const setShown = db.prepare('UPDATE channel_posts SET shown = ?, fails = 0 WHERE id = ?');
const setFailed = db.prepare('UPDATE channel_posts SET fails = ? WHERE id = ?');

// A card counts as sold once every copy has gone to a buyer: paid ('sold'), or held by an
// unpaid order ('reserved'). If that order is cancelled the card comes back on sale and
// the post is edited back too.
function soldIds(ids) {
  if (!ids.length) return new Set();
  const out = new Set();
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const rows = db
      .prepare(
        `SELECT id FROM products WHERE id IN (${chunk.map(() => '?').join(',')})
         AND qty <= 0 AND status IN ('sold', 'reserved')`
      )
      .all(...chunk);
    for (const r of rows) out.add(r.id);
  }
  return out;
}

/* ------------------------------------------- redoing the last restock post --- */

// The newest restock announcement: every message of it (an older post could be several
// "part N/M" messages sent within a minute or two of each other).
const newestRestock = db.prepare("SELECT * FROM channel_posts WHERE kind = 'restock' ORDER BY id DESC LIMIT 1");
const restockBatchAround = db.prepare(
  `SELECT * FROM channel_posts WHERE kind = 'restock' AND chat_id = ?
   AND created_at BETWEEN datetime(?, '-5 minutes') AND datetime(?, '+5 minutes') ORDER BY id`
);
const deletePostRow = db.prepare('DELETE FROM channel_posts WHERE id = ?');

/** The newest restock post: { rows, cardIds, setNames, createdAt, messages }, or null. */
function lastRestockBatch() {
  const newest = newestRestock.get();
  if (!newest) return null;
  const rows = restockBatchAround.all(newest.chat_id, newest.created_at, newest.created_at);
  const cardIds = [];
  const setNames = new Set();
  for (const row of rows) {
    let p;
    try {
      p = JSON.parse(row.payload);
    } catch {
      continue;
    }
    for (const id of p.allIds || p.blocks.flatMap((b) => b.cards.map((c) => c.id))) if (id && !cardIds.includes(id)) cardIds.push(id);
    for (const s of p.sets || p.blocks) if (s.setName) setNames.add(s.setName);
  }
  return { rows, cardIds, setNames: [...setNames], createdAt: rows[rows.length - 1].created_at, messages: rows.length, photo: rows.some((r) => /"photo":true/.test(r.payload)) };
}

/**
 * Deletes a restock post's messages from the channel and forgets them. Telegram only lets
 * a bot delete a message within 48 hours of sending it, so older ones are reported back
 * for the seller to remove by hand. Returns { deleted, failed: [message ids] }.
 */
async function deleteRestockRows(rows) {
  let deleted = 0;
  const failed = [];
  for (const row of rows) {
    const result = await api('deleteMessage', { chat_id: row.chat_id, message_id: row.message_id });
    if (result.ok || /message to delete not found/i.test(result.reason)) deleted++;
    else failed.push(row.message_id);
    // Either way it's no longer this post: stop editing it as cards sell.
    deletePostRow.run(row.id);
  }
  return { deleted, failed };
}

let sweeping = false;
/** Edits every recent restock post whose sold cards changed since it was last shown. */
async function sweepRestocks() {
  if (!isConfigured() || sweeping) return;
  sweeping = true;
  try {
    for (const row of recentRestocks.all()) {
      let payload;
      try {
        payload = JSON.parse(row.payload);
      } catch {
        setFailed.run(99, row.id);
        continue;
      }
      // v2 posts show only some cards but count every card in the batch as it sells.
      const ids = (payload.allIds || payload.blocks.flatMap((b) => b.cards.map((c) => c.id))).filter(Boolean);
      const sold = soldIds(ids);
      const sig = [...sold].sort().join(',');
      if (sig === row.shown) continue;
      const body = renderRestock(payload, sold, payload.emojis || {});
      // A picture post (payload.photo) carries its text as the caption.
      const result = payload.photo
        ? await api('editMessageCaption', { chat_id: row.chat_id, message_id: row.message_id, caption: body, parse_mode: 'HTML' })
        : await api('editMessageText', {
            chat_id: row.chat_id,
            message_id: row.message_id,
            text: body,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
          });
      if (result.ok || /not modified/i.test(result.reason)) setShown.run(sig, row.id);
      else {
        console.error(`[hub] editing restock post ${row.message_id} failed: ${result.reason}`);
        setFailed.run(/not found|can't be edited|not enough rights/i.test(result.reason) ? 99 : row.fails + 1, row.id);
      }
    }
  } catch (err) {
    console.error('[hub] restock sweep failed:', err.message);
  } finally {
    sweeping = false;
  }
}

/* ----------------------------------------------------------- hub post --- */

const countLive = db.prepare(
  "SELECT COUNT(*) AS n FROM products WHERE status = 'live' AND qty > 0 AND COALESCE(channel, 'store') <> 'claim'"
);
const countLeftovers = db.prepare("SELECT COUNT(*) AS n FROM products WHERE status = 'live' AND qty > 0 AND channel = 'claim'");
// Shop cards only, like the count beside it (claim sale leftovers have their own line).
const countNewThisWeek = db.prepare(
  `SELECT COUNT(*) AS n FROM products WHERE status = 'live' AND qty > 0 AND COALESCE(channel, 'store') <> 'claim'
   AND created_at >= datetime('now', '-7 days')`
);
const countCardsSold = db.prepare(
  `SELECT COUNT(*) AS n FROM order_items i JOIN orders o ON o.id = i.order_id
   WHERE o.status IN ('paid', 'packed', 'mailed', 'completed')`
);
const countShipped = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status IN ('mailed', 'completed')");

function hubStats() {
  const s = getSettings();
  return {
    live: countLive.get().n,
    leftovers: countLeftovers.get().n,
    newThisWeek: countNewThisWeek.get().n,
    cardsSold: countCardsSold.get().n + (Number(s.priorCardsSold) || 0),
    shipped: countShipped.get().n + (Number(s.priorOrdersShipped) || 0),
  };
}

function renderHub() {
  const s = getSettings();
  const st = hubStats();
  const n = (v) => Number(v).toLocaleString('en-US');
  const intro = String(s.hubIntro || '').trim();
  const lines = [
    `<b>${esc(s.storeName || 'Crazed TCG')}</b>`,
    intro ? esc(intro) : 'Vintage Pokémon singles. Pay by PayNow, tracked mail across Singapore.',
    '',
    `🃏 <b>${n(st.live)}</b> cards in the shop`,
  ];
  // Kept short, so each fits on one line on a phone.
  if (st.newThisWeek) lines.push(`🆕 <b>${n(st.newThisWeek)}</b> new this week`);
  if (st.leftovers) lines.push(`🎁 <b>${n(st.leftovers)}</b> claim leftovers`);
  if (st.cardsSold) lines.push(`📦 ${n(st.cardsSold)} sold · ${n(st.shipped)} orders shipped`);
  const credit = s.creditEnabled !== 'off' ? `💰 $${Number(s.creditAmount) || 2} credit for every $${Number(s.creditEvery) || 30} spent` : '';
  if (credit) lines.push(credit);
  // No links in the text but the website's own address, for buyers who'd rather shop in
  // their browser; the Open Shop button below does the rest.
  const home = siteLink('/');
  lines.push(
    '',
    restockTopic() ? 'New cards are posted in the restock topic first.' : 'New cards are posted here first.',
    '',
    `🌐 In your browser: ${link(home, new URL(home).host)}`,
    s.miniApp === 'on' ? '👇 Or shop in Telegram' : '👇 Or tap Open Shop'
  );
  return lines.join('\n');
}

/** A link to a topic in the group, when the group has an @name. */
function topicLink(id) {
  const name = channel().replace(/^@/, '');
  return /^[A-Za-z0-9_]{4,32}$/.test(name) && id ? `https://t.me/${name}/${id}` : '';
}

/**
 * The hub post's one button: Open Shop. With the Mini App on it opens the shop inside
 * Telegram (leftovers, orders and FAQ are all there); otherwise the website.
 */
function hubMarkup() {
  return { inline_keyboard: [[{ text: '🛒 Open Shop', url: appLink(siteLink('/')) }]] };
}

/** What the hub post shows (text and button), to tell when it needs an edit. */
const hubShown = (text, markup) => text + '\n' + JSON.stringify(markup);

const hubRow = db.prepare("SELECT * FROM channel_posts WHERE kind = 'hub' ORDER BY id DESC LIMIT 1");

/** Posts a new hub message and pins it (the old one is unpinned). */
async function postHub() {
  if (!isConfigured()) return { ok: false, error: 'Set TELEGRAM_BOT_TOKEN and TELEGRAM_RESTOCK_CHANNEL first.' };
  const topic = hubTopic();
  // In a group with topics, a post with no topic lands in General. The hub post gets a
  // topic of its own, so it's never posted until one is set.
  if (!topic) {
    const info = await refreshChannelInfo({ force: true });
    if (info.isForum !== false) {
      return { ok: false, error: 'Paste the link of the topic the hub post goes in (Hub Topic Link), and Save Changes first.' };
    }
  }
  const text = renderHub();
  const markup = hubMarkup();
  const sent = await api('sendMessage', {
    chat_id: channel(),
    ...(topic ? { message_thread_id: topic } : {}),
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: markup,
  });
  if (!sent.ok) return { ok: false, error: `Telegram refused the post: ${sent.reason}` };
  const old = hubRow.get();
  insertPost.run({ chat_id: channel(), message_id: sent.result.message_id, kind: 'hub', payload: '{}', shown: hubShown(text, markup) });
  const pinned = await api('pinChatMessage', { chat_id: channel(), message_id: sent.result.message_id, disable_notification: true });
  if (old && pinned.ok) await api('unpinChatMessage', { chat_id: old.chat_id, message_id: old.message_id });
  return {
    ok: true,
    messageId: sent.result.message_id,
    topic,
    pinned: pinned.ok,
    pinError: pinned.ok ? '' : pinned.reason,
  };
}

/** Brings the pinned hub post's numbers up to date (only edits when they changed). */
async function refreshHub({ force = false } = {}) {
  const row = hubRow.get();
  if (!row || !isConfigured()) return { ok: false, error: 'No hub post yet.' };
  const text = renderHub();
  const markup = hubMarkup();
  const shown = hubShown(text, markup);
  if (!force && shown === row.shown) return { ok: true, changed: false };
  const r = await api('editMessageText', {
    chat_id: row.chat_id,
    message_id: row.message_id,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: markup,
  });
  if (r.ok || /not modified/i.test(r.reason)) {
    setShown.run(shown, row.id);
    return { ok: true, changed: true };
  }
  return { ok: false, error: r.reason };
}

/* ---------------------------------------------------- channel details --- */

let channelInfo = { at: 0, members: 0, username: '', title: '', isForum: null, type: '' };

/** Member count, @name and whether it has topics, asked of Telegram at most once an hour. */
async function refreshChannelInfo({ force = false } = {}) {
  if (!isConfigured()) return channelInfo;
  if (!force && Date.now() - channelInfo.at < 60 * 60_000) return channelInfo;
  channelInfo.at = Date.now();
  const [chat, count] = await Promise.all([
    api('getChat', { chat_id: channel() }),
    api('getChatMemberCount', { chat_id: channel() }),
  ]);
  channelInfo = {
    at: channelInfo.at,
    members: count.ok ? Number(count.result) || 0 : channelInfo.members,
    username: chat.ok ? chat.result.username || '' : channelInfo.username,
    title: chat.ok ? chat.result.title || '' : channelInfo.title,
    isForum: chat.ok ? Boolean(chat.result.is_forum) : channelInfo.isForum,
    type: chat.ok ? chat.result.type || '' : channelInfo.type,
  };
  return channelInfo;
}

/** The member count for the storefront, but only when the channel the bot posts to is
    the one the shop links to (Settings → Telegram), so the number is never someone else's. */
function publicMemberCount() {
  const linked = String(getSettings().telegram || '').replace(/^@|^https?:\/\/t\.me\//gi, '').toLowerCase();
  if (!channelInfo.members || !channelInfo.username || channelInfo.username.toLowerCase() !== linked) return 0;
  return channelInfo.members;
}

/* The claim sale channel (Settings → Claim sale Telegram) is usually the bigger audience.
   Telegram gives any bot the member count of a public channel, so this only needs the token. */
let claimInfo = { at: 0, members: 0, username: '', name: '' };

const handleOf = (v) => {
  const m = String(v || '').trim().match(/^(?:@|(?:https?:\/\/)?t\.me\/)?([A-Za-z0-9_]{4,})\/?$/);
  return m ? m[1] : '';
};

async function refreshClaimChannelInfo({ force = false } = {}) {
  if (!process.env.TELEGRAM_BOT_TOKEN) return claimInfo;
  const name = handleOf(getSettings().claimTelegram);
  if (!name) return (claimInfo = { at: Date.now(), members: 0, username: '', name: '' });
  if (!force && name === claimInfo.name && Date.now() - claimInfo.at < 60 * 60_000) return claimInfo;
  const at = Date.now();
  const [chat, count] = await Promise.all([
    api('getChat', { chat_id: '@' + name }),
    api('getChatMemberCount', { chat_id: '@' + name }),
  ]);
  const same = name === claimInfo.name;
  claimInfo = {
    at,
    name,
    members: count.ok ? Number(count.result) || 0 : same ? claimInfo.members : 0,
    username: chat.ok ? chat.result.username || '' : same ? claimInfo.username : '',
  };
  return claimInfo;
}

/** Members of the claim sale channel the shop links to, or 0 when unknown. */
function publicClaimMemberCount() {
  const linked = handleOf(getSettings().claimTelegram).toLowerCase();
  if (!claimInfo.members || !linked || claimInfo.username.toLowerCase() !== linked) return 0;
  return claimInfo.members;
}

/** For Admin → Settings: is the bot set up in the channel, and can it do its jobs? */
async function adminStatus(botId) {
  if (!isConfigured()) return { configured: false };
  const info = await refreshChannelInfo({ force: true });
  const me = botId ? await api('getChatMember', { chat_id: channel(), user_id: botId }) : { ok: false };
  const m = me.ok ? me.result : null;
  const hub = hubRow.get();
  return {
    configured: true,
    title: info.title,
    username: info.username,
    members: info.members,
    linkedMatches: Boolean(publicMemberCount()),
    // "Post messages" and "Edit messages of others" only exist in broadcast channels. In a
    // group any member who isn't muted can post, and a bot can always edit its own posts.
    canPost: Boolean(
      m &&
        (info.type === 'channel'
          ? m.status === 'creator' || m.can_post_messages
          : ['creator', 'administrator', 'member'].includes(m.status) || (m.status === 'restricted' && m.can_send_messages))
    ),
    canEdit: Boolean(m && (info.type === 'channel' ? m.status === 'creator' || m.can_edit_messages : m.status !== 'left' && m.status !== 'kicked')),
    isAdmin: Boolean(m && (m.status === 'administrator' || m.status === 'creator')),
    canPin: Boolean(m && (m.status === 'creator' || m.can_pin_messages)),
    isForum: info.isForum,
    // Where each kind of post goes (0 = General).
    restockTopic: restockTopic(),
    restockTopicLink: topicLink(restockTopic()),
    hubTopic: hubTopic(),
    hubTopicLink: topicLink(hubTopic()),
    hubTopicSaved: String(getSettings().hubTopic || ''),
    hubMessageId: hub ? hub.message_id : 0,
    hubPostedAt: hub ? hub.created_at : '',
    trackedPosts: db.prepare("SELECT COUNT(*) AS n FROM channel_posts WHERE kind = 'restock' AND fails < 5").get().n,
  };
}

/* ----------------------------------------------------- traffic source --- */

const insertArrival = db.prepare('INSERT INTO traffic_sources (visitor, source) VALUES (?, ?)');
function recordArrival(visitor, source) {
  if (source !== 'telegram') return;
  insertArrival.run(visitor, source);
}

/** For Analytics: what Telegram links brought in since `from` (YYYY-MM-DD local), or ever. */
function telegramTraffic(fromDay, localDaySql) {
  const dateSql = fromDay ? `AND date(created_at, ${localDaySql}) >= ?` : '';
  const params = fromDay ? [fromDay] : [];
  const visits = db
    .prepare(`SELECT COUNT(*) AS arrivals, COUNT(DISTINCT visitor) AS visitors FROM traffic_sources WHERE source = 'telegram' ${dateSql}`)
    .get(...params);
  const sales = db
    .prepare(
      `SELECT COUNT(*) AS orders, COALESCE(SUM(total), 0) AS revenue FROM orders
       WHERE ref_source = 'telegram' AND status IN ('paid', 'packed', 'mailed', 'completed') ${dateSql}`
    )
    .get(...params);
  return { visitors: visits.visitors, arrivals: visits.arrivals, orders: sales.orders, revenue: Number(sales.revenue.toFixed(2)) };
}

/* ------------------------------------------------------------ upkeep --- */

let timers = [];
let claimTimer = null;
function start() {
  if (process.env.TELEGRAM_BOT_TOKEN && !claimTimer) {
    refreshClaimChannelInfo().catch(() => {});
    // Every 10 minutes it checks for a changed link; Telegram is still asked at most hourly.
    claimTimer = setInterval(() => refreshClaimChannelInfo().catch(() => {}), 10 * 60_000);
    claimTimer.unref();
  }
  if (!isConfigured() || timers.length) return;
  refreshChannelInfo().catch(() => {});
  timers.push(setInterval(() => sweepRestocks(), 3 * 60_000));
  timers.push(setInterval(() => refreshHub().catch(() => {}), 30 * 60_000));
  timers.push(setInterval(() => refreshChannelInfo().catch(() => {}), 60 * 60_000));
  timers.forEach((t) => t.unref());
  setTimeout(() => sweepRestocks(), 20_000).unref();
}

module.exports = {
  isConfigured,
  siteLink,
  appLink,
  SITE_ORIGIN,
  parseTopicLink,
  renderRestock,
  recordRestockPost,
  lastRestockBatch,
  deleteRestockRows,
  sweepRestocks,
  setBotUsername,
  postHub,
  refreshHub,
  renderHub,
  refreshChannelInfo,
  publicMemberCount,
  refreshClaimChannelInfo,
  publicClaimMemberCount,
  adminStatus,
  recordArrival,
  telegramTraffic,
  start,
};
