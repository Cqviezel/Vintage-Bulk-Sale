'use strict';

/**
 * Posts a claim sale to the Claim Sale Channel for the seller, through the bot.
 *
 * The seller prepares the sale in Admin → Orders → Post a Sale: one photo, title and price
 * per card, a start time and the gap between cards. From the start time a timer posts the
 * intro (optional), then one card every `interval_sec`, then the outro (optional).
 *
 * Each card goes out as a photo with exactly the caption the claim reader expects
 * (src/claimSale.js parseCaption): the card on the first line and the price on its own
 * line ("Togetic 16 Neo Genesis Holo\n$45"). Claims in the comments are then read and
 * billed exactly as for posts the seller makes by hand.
 *
 * Progress is saved after every post, so a restart mid-sale carries on where it stopped.
 * A failed post pauses the sale and tells the admin chat, rather than skipping cards.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db, getSettings } = require('./db');
const telegram = require('./telegram');

const API_ROOT = process.env.TELEGRAM_API_ROOT || 'https://api.telegram.org';
const UPLOAD_DIR = process.env.UPLOAD_DIR ? path.resolve(process.env.UPLOAD_DIR) : path.join(__dirname, '..', 'uploads');
const TICK_MS = 5000;
const MIN_INTERVAL = 5; // Telegram allows about 20 posts a minute in one chat.
const MAX_INTERVAL = 3600;

db.exec(`
  CREATE TABLE IF NOT EXISTS bot_sales (
    id           TEXT PRIMARY KEY,
    status       TEXT NOT NULL DEFAULT 'draft',  -- draft | scheduled | running | paused | done | stopped
    start_at     TEXT NOT NULL DEFAULT '',       -- ISO time the first post goes out
    interval_sec INTEGER NOT NULL DEFAULT 30,
    intro        TEXT NOT NULL DEFAULT '',
    outro        TEXT NOT NULL DEFAULT '',
    intro_posted INTEGER NOT NULL DEFAULT 0,
    outro_posted INTEGER NOT NULL DEFAULT 0,
    last_post_at TEXT NOT NULL DEFAULT '',
    error        TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS bot_sale_cards (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_id    TEXT NOT NULL,
    position   INTEGER NOT NULL DEFAULT 0,
    photo      TEXT NOT NULL DEFAULT '',          -- /uploads/<file>
    title      TEXT NOT NULL DEFAULT '',
    price      REAL NOT NULL DEFAULT 0,
    status     TEXT NOT NULL DEFAULT 'queued',    -- queued | posted
    message_id INTEGER NOT NULL DEFAULT 0,
    posted_at  TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_bot_sale_cards_sale ON bot_sale_cards(sale_id, position);
`);

const DEFAULT_INTRO = '🔥 <b>Claim sale starting now!</b>\n\nComment "claim" under a card to buy it. First claim wins.';
const DEFAULT_OUTRO = "✅ <b>That's all for this sale!</b>\n\nBills will be sent soon. Unclaimed cards go up on our website's Leftovers page.";

const q = {
  current: db.prepare("SELECT * FROM bot_sales WHERE status NOT IN ('done', 'stopped') ORDER BY created_at DESC LIMIT 1"),
  latest: db.prepare('SELECT * FROM bot_sales ORDER BY created_at DESC LIMIT 1'),
  one: db.prepare('SELECT * FROM bot_sales WHERE id = ?'),
  create: db.prepare('INSERT INTO bot_sales (id, intro, outro, interval_sec) VALUES (?, ?, ?, ?)'),
  cards: db.prepare('SELECT * FROM bot_sale_cards WHERE sale_id = ? ORDER BY position, id'),
  card: db.prepare('SELECT * FROM bot_sale_cards WHERE id = ? AND sale_id = ?'),
  nextCard: db.prepare("SELECT * FROM bot_sale_cards WHERE sale_id = ? AND status = 'queued' ORDER BY position, id LIMIT 1"),
  addCard: db.prepare(
    'INSERT INTO bot_sale_cards (sale_id, position, photo, title, price) VALUES (?, (SELECT COALESCE(MAX(position), 0) + 1 FROM bot_sale_cards WHERE sale_id = ?), ?, ?, ?)'
  ),
  setCard: db.prepare("UPDATE bot_sale_cards SET title = @title, price = @price WHERE id = @id AND status = 'queued'"),
  setPos: db.prepare('UPDATE bot_sale_cards SET position = ? WHERE id = ?'),
  delCard: db.prepare("DELETE FROM bot_sale_cards WHERE id = ? AND sale_id = ? AND status = 'queued'"),
  posted: db.prepare("UPDATE bot_sale_cards SET status = 'posted', message_id = ?, posted_at = datetime('now') WHERE id = ?"),
  setSale: db.prepare(
    `UPDATE bot_sales SET status = @status, start_at = @start_at, interval_sec = @interval_sec, intro = @intro, outro = @outro,
       intro_posted = @intro_posted, outro_posted = @outro_posted, last_post_at = @last_post_at, error = @error,
       updated_at = datetime('now') WHERE id = @id`
  ),
};

/* ------------------------------------------------------------- Bot API --- */

function channel() {
  const v = String(getSettings().claimTelegram || '').trim();
  const fromUrl = v.match(/t\.me\/(?:s\/)?([A-Za-z0-9_]+)/);
  return fromUrl ? '@' + fromUrl[1] : v.startsWith('@') || /^-?\d+$/.test(v) ? v : v ? '@' + v : '';
}

async function call(method, body, timeoutMs = 30_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const isForm = body instanceof FormData;
    const res = await fetch(`${API_ROOT}/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: isForm ? undefined : { 'Content-Type': 'application/json' },
      body: isForm ? body : JSON.stringify(body),
      signal: controller.signal,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || payload.ok === false) {
      const retry = payload.parameters && payload.parameters.retry_after;
      return { ok: false, reason: payload.description || `HTTP ${res.status}`, retryAfter: retry || 0 };
    }
    return { ok: true, result: payload.result };
  } catch (err) {
    return { ok: false, reason: err.name === 'AbortError' ? 'timed out' : err.message };
  } finally {
    clearTimeout(timer);
  }
}

/** The caption the claim reader understands: card on line one, price on its own line. */
function captionFor(card) {
  const price = Number(card.price);
  const amount = Number.isInteger(price) ? String(price) : price.toFixed(2);
  return `${String(card.title).replace(/\s+/g, ' ').trim()}\n$${amount}`;
}

function photoFile(photo) {
  const name = path.basename(String(photo || ''));
  return name ? path.join(UPLOAD_DIR, name) : '';
}

async function sendCard(chatId, card) {
  const file = photoFile(card.photo);
  if (!file || !fs.existsSync(file)) return { ok: false, reason: 'photo file is missing' };
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('caption', captionFor(card));
  const type = /\.png$/i.test(file) ? 'image/png' : /\.webp$/i.test(file) ? 'image/webp' : 'image/jpeg';
  form.append('photo', new Blob([fs.readFileSync(file)], { type }), path.basename(file));
  return call('sendPhoto', form, 60_000);
}

/** Whether the bot can post in the Claim Sale Channel. */
async function channelStatus() {
  const chat = channel();
  if (!process.env.TELEGRAM_BOT_TOKEN) return { ok: false, chat, problem: 'The Telegram bot isn\'t set up on the server.' };
  if (!chat) return { ok: false, chat, problem: 'Set your Claim Sale Channel in Settings first.' };
  await telegram.ensureBotIdentity().catch(() => {});
  const info = await call('getChat', { chat_id: chat }, 10_000);
  if (!info.ok) return { ok: false, chat, problem: `The bot can't see ${chat}. Add @${telegram.getBotUsername() || 'your bot'} to it as an admin.` };
  const me = await call('getChatMember', { chat_id: chat, user_id: telegram.getBotId() }, 10_000);
  const m = me.ok ? me.result : {};
  const isChannel = info.result.type === 'channel';
  const canPost = m.status === 'creator' || (m.status === 'administrator' && (!isChannel || m.can_post_messages !== false)) || (!isChannel && m.status === 'member');
  return canPost
    ? { ok: true, chat, title: info.result.title || chat }
    : {
        ok: false,
        chat,
        title: info.result.title || chat,
        problem: `@${telegram.getBotUsername() || 'Your bot'} isn't allowed to post in ${chat}. Make it an admin with "Post messages" turned on.`,
      };
}

/* ---------------------------------------------------------------- sales --- */

function toSale(row) {
  if (!row) return null;
  const cards = q.cards.all(row.id).map((c) => ({
    id: c.id,
    photo: c.photo,
    title: c.title,
    price: c.price,
    status: c.status,
    postedAt: c.posted_at,
    caption: c.title && c.price > 0 ? captionFor(c) : '',
  }));
  const posted = cards.filter((c) => c.status === 'posted').length;
  let nextAt = '';
  if (row.status === 'scheduled') nextAt = row.start_at;
  else if (row.status === 'running' && row.last_post_at) nextAt = new Date(Date.parse(row.last_post_at) + row.interval_sec * 1000).toISOString();
  return {
    id: row.id,
    status: row.status,
    startAt: row.start_at,
    intervalSec: row.interval_sec,
    intro: row.intro,
    outro: row.outro,
    error: row.error,
    cards,
    posted,
    nextAt,
  };
}

function saveSale(row, patch) {
  q.setSale.run({ ...row, ...patch, id: row.id });
  return q.one.get(row.id);
}

/** A new sale starts with the last sale's posts and timing, so edits like an emptied opening post stick. */
function defaults() {
  const last = q.latest.get();
  return last
    ? { intro: last.intro, outro: last.outro, intervalSec: last.interval_sec }
    : { intro: DEFAULT_INTRO, outro: DEFAULT_OUTRO, intervalSec: 30 };
}

/** The sale being prepared or posted, made on first use. */
function currentSale({ create = false } = {}) {
  let row = q.current.get();
  if (!row && create) {
    const id = 'bs_' + crypto.randomBytes(6).toString('hex');
    const d = defaults();
    q.create.run(id, d.intro, d.outro, d.intervalSec);
    row = q.one.get(id);
  }
  return row;
}

const EDITABLE = new Set(['draft', 'scheduled', 'paused']);

function updateSale(body) {
  const row = currentSale({ create: true });
  if (!EDITABLE.has(row.status)) return { ok: false, error: 'Pause the sale before changing its settings.' };
  const patch = {};
  if (body.startAt !== undefined) {
    const t = Date.parse(body.startAt);
    if (body.startAt && Number.isNaN(t)) return { ok: false, error: 'That start time is not valid.' };
    patch.start_at = body.startAt ? new Date(t).toISOString() : '';
  }
  if (body.intervalSec !== undefined) {
    const n = Math.round(Number(body.intervalSec));
    if (!Number.isFinite(n) || n < MIN_INTERVAL || n > MAX_INTERVAL) {
      return { ok: false, error: `Time between cards should be ${MIN_INTERVAL} to ${MAX_INTERVAL} seconds.` };
    }
    patch.interval_sec = n;
  }
  if (body.intro !== undefined) patch.intro = String(body.intro).slice(0, 1000);
  if (body.outro !== undefined) patch.outro = String(body.outro).slice(0, 1000);
  return { ok: true, sale: toSale(saveSale(row, patch)) };
}

function addCard(photo) {
  const row = currentSale({ create: true });
  if (row.status === 'running') return { ok: false, error: 'Pause the sale before adding cards.' };
  if (!/^\/uploads\/[A-Za-z0-9._-]+$/.test(String(photo || ''))) return { ok: false, error: 'Upload a photo first.' };
  q.addCard.run(row.id, row.id, photo, '', 0);
  return { ok: true, sale: toSale(q.one.get(row.id)) };
}

function updateCard(id, body) {
  const row = currentSale();
  const card = row && q.card.get(Number(id), row.id);
  if (!card) return { ok: false, status: 404, error: 'Card not found.' };
  if (card.status !== 'queued') return { ok: false, error: 'That card has already been posted.' };
  const title = body.title !== undefined ? String(body.title).replace(/\s+/g, ' ').trim().slice(0, 120) : card.title;
  let price = card.price;
  if (body.price !== undefined) {
    price = body.price === '' ? 0 : Number(body.price);
    if (!Number.isFinite(price) || price < 0 || price > 100000) return { ok: false, error: 'Price should be a number.' };
    price = Math.round(price * 100) / 100;
  }
  if (/\$\s*\d/.test(title)) return { ok: false, error: 'Put the price in the price box, not in the card name.' };
  q.setCard.run({ id: card.id, title, price });
  return { ok: true, sale: toSale(row) };
}

function removeCard(id) {
  const row = currentSale();
  if (!row || !q.delCard.run(Number(id), row.id).changes) return { ok: false, status: 404, error: 'Card not found or already posted.' };
  return { ok: true, sale: toSale(row) };
}

/** Moves a queued card up (-1) or down (+1) among the queued cards. */
function moveCard(id, dir) {
  const row = currentSale();
  if (!row) return { ok: false, status: 404, error: 'No sale.' };
  const cards = q.cards.all(row.id).filter((c) => c.status === 'queued');
  const i = cards.findIndex((c) => c.id === Number(id));
  const j = i + (dir < 0 ? -1 : 1);
  if (i === -1 || j < 0 || j >= cards.length) return { ok: true, sale: toSale(row) };
  [cards[i], cards[j]] = [cards[j], cards[i]];
  db.transaction(() => cards.forEach((c, k) => q.setPos.run(10000 + k, c.id)))();
  return { ok: true, sale: toSale(row) };
}

/** Problems that stop a sale from being scheduled, in the seller's words. */
function problems(row) {
  const cards = q.cards.all(row.id).filter((c) => c.status === 'queued');
  const out = [];
  if (!cards.length) out.push('Add at least one card.');
  const n = (pred) => cards.filter(pred).length;
  if (n((c) => !c.title)) out.push(`${n((c) => !c.title)} card(s) have no name.`);
  if (n((c) => !(c.price > 0))) out.push(`${n((c) => !(c.price > 0))} card(s) have no price.`);
  if (!row.start_at) out.push('Choose a start time.');
  return out;
}

async function schedule() {
  const row = currentSale();
  if (!row) return { ok: false, error: 'Add some cards first.' };
  if (!['draft', 'paused'].includes(row.status)) return { ok: false, error: 'This sale is already scheduled or running.' };
  const p = problems(row);
  if (p.length) return { ok: false, error: p.join(' ') };
  const ch = await channelStatus();
  if (!ch.ok) return { ok: false, error: ch.problem };
  const resume = row.status === 'paused' && (row.intro_posted || q.cards.all(row.id).some((c) => c.status === 'posted'));
  const sale = saveSale(row, { status: resume ? 'running' : 'scheduled', error: '', ...(resume ? { last_post_at: '' } : {}) });
  return { ok: true, sale: toSale(sale) };
}

function setStatus(status) {
  const row = currentSale();
  if (!row) return { ok: false, error: 'No sale.' };
  if (status === 'paused' && !['scheduled', 'running'].includes(row.status)) return { ok: false, error: 'The sale is not running.' };
  if (status === 'draft' && row.status !== 'scheduled') return { ok: false, error: 'Only a scheduled sale can be unscheduled.' };
  return { ok: true, sale: toSale(saveSale(row, { status })) };
}

/**
 * Starts posting right away, e.g. once the "15 reacts" post has its reacts.
 * Runs the same checks as schedule(); if they fail, the sale is left as it was.
 */
async function startNow() {
  const row = currentSale();
  if (!row) return { ok: false, error: 'Add some cards first.' };
  if (row.status === 'running') return { ok: false, error: 'The sale is already posting.' };
  if (!EDITABLE.has(row.status)) return { ok: false, error: 'This sale has ended.' };
  const before = { status: row.status, start_at: row.start_at };
  saveSale(row, { start_at: new Date().toISOString(), status: row.status === 'scheduled' ? 'draft' : row.status });
  const r = await schedule();
  if (!r.ok) {
    saveSale(currentSale(), before);
    return r;
  }
  setImmediate(() => tick().catch(() => {}));
  return r;
}

/** Sends one card to the admin chat, to check how it will look. */
async function testCard(id) {
  const row = currentSale();
  const card = row && q.card.get(Number(id), row.id);
  if (!card) return { ok: false, status: 404, error: 'Card not found.' };
  if (!card.title || !(card.price > 0)) return { ok: false, error: 'Give the card a name and price first.' };
  const chat = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!chat) return { ok: false, error: 'The admin chat (TELEGRAM_ADMIN_CHAT_ID) is not set up.' };
  const sent = await sendCard(chat, card);
  return sent.ok ? { ok: true } : { ok: false, error: `Telegram said: ${sent.reason}` };
}

/* ------------------------------------------------------------- the timer --- */

let busy = false;
let timer = null;

async function tick(now = Date.now()) {
  if (busy) return;
  busy = true;
  try {
    let row = q.current.get();
    if (!row || !['scheduled', 'running'].includes(row.status)) return;
    if (!row.start_at || Date.parse(row.start_at) > now) return;
    if (row.status === 'scheduled') {
      row = saveSale(row, { status: 'running' });
      telegram.notifyAdmin(`📣 Your claim sale has started posting in ${channel()} (${q.cards.all(row.id).length} cards).`).catch(() => {});
    }
    if (row.last_post_at && Date.parse(row.last_post_at) + row.interval_sec * 1000 > now) return;
    const chat = channel();
    const stamp = new Date(now).toISOString();

    if (!row.intro_posted && row.intro.trim()) {
      const r = await call('sendMessage', { chat_id: chat, text: row.intro, parse_mode: 'HTML' });
      if (!r.ok) return fail(row, r, 'the intro post');
      saveSale(row, { intro_posted: 1, last_post_at: stamp });
      return;
    }
    const card = q.nextCard.get(row.id);
    if (card) {
      const r = await sendCard(chat, card);
      if (!r.ok) return fail(row, r, `"${card.title}"`);
      q.posted.run(r.result.message_id || 0, card.id);
      saveSale(row, { last_post_at: stamp });
      return;
    }
    if (!row.outro_posted && row.outro.trim()) {
      const r = await call('sendMessage', { chat_id: chat, text: row.outro, parse_mode: 'HTML' });
      if (!r.ok) return fail(row, r, 'the closing post');
      row = saveSale(row, { outro_posted: 1, last_post_at: stamp });
    }
    saveSale(row, { status: 'done' });
    const n = q.cards.all(row.id).length;
    telegram.notifyAdmin(`✅ Your claim sale finished posting: ${n} card${n === 1 ? '' : 's'} in ${channel()}. Claims are read and billed as usual.`).catch(() => {});
  } finally {
    busy = false;
  }
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function fail(row, r, what) {
  if (r.retryAfter) {
    // Telegram asked us to slow down: wait it out, then carry on.
    saveSale(row, { last_post_at: new Date(Date.now() + r.retryAfter * 1000 - row.interval_sec * 1000).toISOString() });
    return;
  }
  saveSale(row, { status: 'paused', error: `Couldn't post ${what}: ${r.reason}` });
  telegram
    .notifyAdmin(`⚠️ Your claim sale is <b>paused</b>: couldn't post ${esc(what)} (${esc(r.reason)}). Fix it, then press Resume in Admin → Orders → Post a Sale.`)
    .catch(() => {});
}

function start() {
  if (timer) return;
  timer = setInterval(() => tick().catch((err) => console.error('[claimPoster]', err.message)), TICK_MS);
}

module.exports = {
  start,
  tick,
  channelStatus,
  currentSale: () => toSale(currentSale()),
  latestSale: () => toSale(q.latest.get()),
  newSale: () => toSale(currentSale({ create: true })),
  updateSale,
  addCard,
  updateCard,
  removeCard,
  moveCard,
  schedule,
  startNow,
  setStatus,
  defaults,
  testCard,
  captionFor,
  DEFAULT_INTRO,
  DEFAULT_OUTRO,
};
