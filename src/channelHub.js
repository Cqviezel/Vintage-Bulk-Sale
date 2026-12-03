'use strict';

// The main Telegram channel as the shop's hub: the channel the bot already posts restocks
// to (TELEGRAM_RESTOCK_CHANNEL, e.g. @crazedtcg).
//
// - Restock posts are remembered card by card, and edited as cards sell: a sold card is
//   struck through and marked SOLD, and the heading counts how many have gone. Only the
//   bot's own posts can be edited, so posts made by hand are left alone.
// - A "hub" post (menu buttons + live stock numbers) the seller posts and pins from
//   Admin → Settings, kept up to date by the bot.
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

/** "@crazedsale" or "https://t.me/crazedsale" → "https://t.me/crazedsale"; '' otherwise. */
function tmeLink(ref) {
  const v = String(ref || '').trim().replace(/^https?:\/\/(t|telegram)\.me\//i, '').replace(/^@/, '');
  return /^[A-Za-z0-9_]{4,32}$/.test(v) ? `https://t.me/${v}` : '';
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
function renderRestock(payload, sold = new Set(), { headerEmoji = '', footerEmoji = '' } = {}) {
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
      const name = c.link ? `<a href="${escAttr(c.link)}">${esc(c.name)}</a>` : esc(c.name);
      const line = `${name} — ${esc(c.tags)} — ${money(c.price)}`;
      return c.id && sold.has(c.id) ? `• <s>${line}</s> <b>SOLD</b>` : `• ${line}`;
    });
    const nameLabel = b.setName ? `<a href="${escAttr(b.setLink)}">${esc(b.setName)}</a>` : '';
    return `<blockquote expandable><b>${nameLabel}</b> (${b.total})${b.partLabel || ''}\n${lines.join('\n')}</blockquote>`;
  });
  const out = [heading + status, '', blocks.join('\n\n')];
  // Shown as the plain address; the link itself carries the ?src=tg tag.
  const home = siteLink('/');
  const shown = new URL(home).host;
  if (payload.last) out.push('', `${footerEmoji ? footerEmoji + ' ' : ''}<a href="${escAttr(home)}">${esc(shown)}</a>`);
  return out.join('\n');
}

/** Buttons under a restock post (on its last part only). */
function restockButtons(payload) {
  if (!payload.last) return undefined;
  const rows = [[{ text: '🛒 Shop the new cards', url: siteLink('/') }]];
  if (payload.setCount === 1 && payload.blocks[0] && payload.blocks[0].setName) {
    rows.push([{ text: `📦 Browse ${payload.blocks[0].setName}`.slice(0, 60), url: payload.blocks[0].setLink }]);
  }
  rows.push([{ text: '🔔 Restock alerts for cards I want', url: wishlistLink() }].filter((b) => b.url));
  return { inline_keyboard: rows.filter((r) => r.length) };
}

let botUsername = '';
function setBotUsername(name) {
  botUsername = String(name || '');
}
function wishlistLink() {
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
      const ids = payload.blocks.flatMap((b) => b.cards.map((c) => c.id)).filter(Boolean);
      const sold = soldIds(ids);
      const sig = [...sold].sort().join(',');
      if (sig === row.shown) continue;
      const result = await api('editMessageText', {
        chat_id: row.chat_id,
        message_id: row.message_id,
        text: renderRestock(payload, sold, payload.emojis || {}),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: restockButtons(payload),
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
const countNewThisWeek = db.prepare(
  "SELECT COUNT(*) AS n FROM products WHERE status = 'live' AND qty > 0 AND created_at >= datetime('now', '-7 days')"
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
    `🃏 <b>${n(st.live)}</b> cards in the shop${st.newThisWeek ? ` · <b>${n(st.newThisWeek)}</b> new this week` : ''}`,
  ];
  if (st.leftovers) lines.push(`🎁 <b>${n(st.leftovers)}</b> claim sale leftovers`);
  if (st.cardsSold) lines.push(`📦 ${n(st.cardsSold)} cards sold · ${n(st.shipped)} orders shipped`);
  const credit = s.creditEnabled !== 'off' ? `💰 Earn $${Number(s.creditAmount) || 2} store credit for every $${Number(s.creditEvery) || 30} you spend` : '';
  if (credit) lines.push(credit);
  lines.push('', 'New cards are posted here first. Tap below to shop 👇');
  return lines.join('\n');
}

function hubButtons() {
  const s = getSettings();
  const claim = tmeLink(s.claimTelegram);
  const rows = [
    [{ text: '🛒 Shop all cards', url: siteLink('/') }],
    [
      { text: '🎁 Leftovers', url: siteLink('/leftovers') },
      { text: '🆕 Fresh drops', url: siteLink('/?sort=new') },
    ],
    [claim ? { text: '🔥 Live claim sales', url: claim } : null, { text: '👤 My orders', url: siteLink('/account') }].filter(Boolean),
    [wishlistLink() ? { text: '🔔 Restock alerts', url: wishlistLink() } : null, { text: '❓ FAQ', url: siteLink('/#faq') }].filter(Boolean),
  ];
  return { inline_keyboard: rows };
}

const hubRow = db.prepare("SELECT * FROM channel_posts WHERE kind = 'hub' ORDER BY id DESC LIMIT 1");

/** Posts a new hub message and pins it (the old one is unpinned). */
async function postHub() {
  if (!isConfigured()) return { ok: false, error: 'Set TELEGRAM_BOT_TOKEN and TELEGRAM_RESTOCK_CHANNEL first.' };
  const text = renderHub();
  const sent = await api('sendMessage', {
    chat_id: channel(),
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: hubButtons(),
  });
  if (!sent.ok) return { ok: false, error: `Telegram refused the post: ${sent.reason}` };
  const old = hubRow.get();
  insertPost.run({ chat_id: channel(), message_id: sent.result.message_id, kind: 'hub', payload: '{}', shown: text });
  const pinned = await api('pinChatMessage', { chat_id: channel(), message_id: sent.result.message_id, disable_notification: true });
  if (old && pinned.ok) await api('unpinChatMessage', { chat_id: old.chat_id, message_id: old.message_id });
  return {
    ok: true,
    messageId: sent.result.message_id,
    pinned: pinned.ok,
    pinError: pinned.ok ? '' : pinned.reason,
  };
}

/** Brings the pinned hub post's numbers up to date (only edits when they changed). */
async function refreshHub({ force = false } = {}) {
  const row = hubRow.get();
  if (!row || !isConfigured()) return { ok: false, error: 'No hub post yet.' };
  const text = renderHub();
  if (!force && text === row.shown) return { ok: true, changed: false };
  const r = await api('editMessageText', {
    chat_id: row.chat_id,
    message_id: row.message_id,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: hubButtons(),
  });
  if (r.ok || /not modified/i.test(r.reason)) {
    setShown.run(text, row.id);
    return { ok: true, changed: true };
  }
  return { ok: false, error: r.reason };
}

/* ---------------------------------------------------- channel details --- */

let channelInfo = { at: 0, members: 0, username: '', title: '' };

/** Member count and @name, asked of Telegram at most once an hour. */
async function refreshChannelInfo() {
  if (!isConfigured()) return channelInfo;
  if (Date.now() - channelInfo.at < 60 * 60_000) return channelInfo;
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

/** For Admin → Settings: is the bot set up in the channel, and can it do its jobs? */
async function adminStatus(botId) {
  if (!isConfigured()) return { configured: false };
  channelInfo.at = 0;
  const info = await refreshChannelInfo();
  const me = botId ? await api('getChatMember', { chat_id: channel(), user_id: botId }) : { ok: false };
  const m = me.ok ? me.result : null;
  const hub = hubRow.get();
  return {
    configured: true,
    title: info.title,
    username: info.username,
    members: info.members,
    linkedMatches: Boolean(publicMemberCount()),
    canPost: Boolean(m && (m.status === 'creator' || m.can_post_messages)),
    canEdit: Boolean(m && (m.status === 'creator' || m.can_edit_messages)),
    isAdmin: Boolean(m && (m.status === 'administrator' || m.status === 'creator')),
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
function start() {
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
  renderRestock,
  restockButtons,
  recordRestockPost,
  sweepRestocks,
  setBotUsername,
  postHub,
  refreshHub,
  renderHub,
  refreshChannelInfo,
  publicMemberCount,
  adminStatus,
  recordArrival,
  telegramTraffic,
  start,
};
