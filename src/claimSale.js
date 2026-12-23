'use strict';

/**
 * Turns unclaimed cards from Telegram claim sales into listings on the /leftovers page.
 *
 * Runs on the userbot account (it can read channel history and comment threads, which
 * the Bot API cannot). Each channel post is one card: a photo (or album) with a caption
 * like "Togetic 16 Neo Genesis Holo\n$45". Its comments decide the outcome:
 *   - a buyer comment containing "claim" -> claimed (first one wins)
 *   - a buyer offer that the seller answers with "ok"/"okay"/"deal"... -> claimed
 *   - a seller counter that the buyer accepts ("ok", or "claim") -> claimed
 *   - anything else, including offers nobody agreed to -> leftover
 *
 * Unsold leftovers come down again after LISTING_DAYS.
 *
 * autoRun() does this on a timer: once a post is two hours old and still unclaimed it is
 * listed, and a card that gets claimed late on Telegram is pulled back off the site and
 * billed (resolveLateClaim). Settings -> Claim Sale Leftovers 'off' only stops new
 * leftovers being listed; claims are still billed and late claims still handled.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { Api } = require('teleproto');
const { db, getSettings } = require('./db');
const pickup = require('./pickup');
const telegramUserbot = require('./telegramUserbot');
const telegram = require('./telegram');
const pokemontcg = require('./pokemontcg');

// Claim sales run on Singapore time; a "sale date" means that calendar day there.
const SALE_TZ_OFFSET_HOURS = 8;
// How long a post stays open for claims before its card is listed.
const CLAIM_WINDOW_HOURS = 2;
// How far back the automatic job looks, both for new posts and for late claims.
const LOOKBACK_DAYS = 7;
// How long an unsold leftover stays on /leftovers before it's taken down.
const LISTING_DAYS = 7;

const UPLOAD_DIR = process.env.UPLOAD_DIR
  ? path.resolve(process.env.UPLOAD_DIR)
  : path.join(__dirname, '..', 'uploads');

// One row per card post we've reached a decision on, so each is handled once.
//   outcome: 'claimed' | 'listed' (on /leftovers) | 'pulled' (listed, then claimed late)
//            | 'unclaimed' (claimed, then removed from the bill by hand and listed)
//            | 'expired' (listed or unclaimed, then taken down after LISTING_DAYS unsold)
db.exec(`
  CREATE TABLE IF NOT EXISTS claim_posts (
    channel      TEXT NOT NULL,
    post_id      INTEGER NOT NULL,
    outcome      TEXT NOT NULL,
    product_id   TEXT NOT NULL DEFAULT '',
    product_name TEXT NOT NULL DEFAULT '',
    reply_count  INTEGER NOT NULL DEFAULT 0,
    updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (channel, post_id)
  )
`);
const postsForChannel = db.prepare('SELECT * FROM claim_posts WHERE channel = ?');
const savePost = db.prepare(
  `INSERT INTO claim_posts (channel, post_id, outcome, product_id, product_name, reply_count)
   VALUES (@channel, @post_id, @outcome, @product_id, @product_name, @reply_count)
   ON CONFLICT(channel, post_id) DO UPDATE SET outcome = excluded.outcome, product_id = excluded.product_id,
     product_name = excluded.product_name, reply_count = excluded.reply_count, updated_at = datetime('now')`
);
const insertLeftover = db.prepare(
  `INSERT INTO products (id, name, set_name, set_symbol, number, condition, variant, price, qty, status, image, notes, artist, channel, claim_sale, claim_link)
   VALUES (@id, @name, @set_name, @set_symbol, @number, @condition, @variant, @price, 1, 'live', @image, '', @artist, 'claim', @claim_sale, @claim_link)`
);
const productById = db.prepare('SELECT * FROM products WHERE id = ?');
const postRecord = db.prepare('SELECT * FROM claim_posts WHERE channel = ? AND post_id = ?');

// Bumped whenever matchCard gets smarter; listings made by an older version are
// matched again once (e.g. version 1 could pick Base Set 2 Gyarados for a caption
// that said "Hitmonchan 7 Base Set").
const MATCH_VERSION = 3;
if (!db.prepare('PRAGMA table_info(claim_posts)').all().some((c) => c.name === 'match_version')) {
  db.exec('ALTER TABLE claim_posts ADD COLUMN match_version INTEGER NOT NULL DEFAULT 1');
}
const setMatchVersion = db.prepare('UPDATE claim_posts SET match_version = ? WHERE channel = ? AND post_id = ?');

// Added later, each filled in once for rows written before it existed:
//   origin:     why the card went on the site: 'listing' (nobody claimed it) or 'unclaim'
//               (taken off a buyer's bill by hand). Kept when the row turns 'expired', so a
//               buyer who backed out is never billed again. '' = claimed / not known.
//   late_claim: on a 'pulled' row, 'billed' (the late buyer was put on a bill, in the same
//               transaction that recorded the pull, so a bill the seller deletes later is
//               never re-created) or 'sold' (the card was sold or reserved on the website, so
//               nobody was billed; if that web order is cancelled and the card goes back on
//               sale, the row is reopened as 'listed' and the late claim decided again).
//   checked_at: when the post's comments were last read (SQLite UTC time, '' = not yet).
const claimPostColumns = db.prepare('PRAGMA table_info(claim_posts)').all().map((c) => c.name);
if (!claimPostColumns.includes('origin')) {
  db.exec("ALTER TABLE claim_posts ADD COLUMN origin TEXT NOT NULL DEFAULT ''");
  // An unclaimed row was saved with reply_count 0 and nothing updated it afterwards, so an
  // expired row with comments counted can only have come from a listing.
  db.exec(`UPDATE claim_posts SET origin = CASE
      WHEN outcome IN ('listed', 'pulled') THEN 'listing'
      WHEN outcome = 'unclaimed' THEN 'unclaim'
      WHEN outcome = 'expired' AND reply_count > 0 THEN 'listing'
      ELSE '' END`);
}
if (!claimPostColumns.includes('late_claim')) {
  db.exec("ALTER TABLE claim_posts ADD COLUMN late_claim TEXT NOT NULL DEFAULT ''");
  // Older pulls billed the buyer only when the card was still on sale.
  db.exec(`UPDATE claim_posts SET late_claim = CASE WHEN EXISTS (
      SELECT 1 FROM order_items i WHERE i.claim_post_id = claim_posts.post_id
        AND (i.claim_channel = claim_posts.channel OR i.claim_channel = '')
    ) THEN 'billed' ELSE 'sold' END
    WHERE outcome = 'pulled'`);
}
// 'bill' was a short-lived "to be billed" marker; billing and recording now happen together.
db.exec("UPDATE claim_posts SET late_claim = 'billed' WHERE outcome = 'pulled' AND late_claim = 'bill'");
if (!claimPostColumns.includes('checked_at')) {
  db.exec("ALTER TABLE claim_posts ADD COLUMN checked_at TEXT NOT NULL DEFAULT ''");
}
const setListingOrigin = db.prepare(
  "UPDATE claim_posts SET origin = 'listing', late_claim = '', checked_at = datetime('now') WHERE channel = ? AND post_id = ?"
);
const setUnclaimOrigin = db.prepare(
  "UPDATE claim_posts SET origin = 'unclaim', late_claim = '' WHERE channel = ? AND post_id = ?"
);
const markChecked = db.prepare(
  "UPDATE claim_posts SET reply_count = ?, checked_at = datetime('now') WHERE channel = ? AND post_id = ?"
);
// A post whose comments say claimed (by the timer, or by "Load This Sale" before the timer
// got to it). Never overwrites a row that appeared meanwhile (e.g. the seller unclaimed it).
const recordClaimed = db.prepare(
  `INSERT INTO claim_posts (channel, post_id, outcome, product_id, product_name, reply_count, checked_at)
   VALUES (?, ?, 'claimed', '', ?, ?, datetime('now'))
   ON CONFLICT(channel, post_id) DO NOTHING`
);
const setLateClaim = db.prepare(
  `UPDATE claim_posts SET outcome = 'pulled', late_claim = @late_claim, reply_count = @reply_count,
     checked_at = datetime('now'), updated_at = datetime('now')
   WHERE channel = @channel AND post_id = @post_id AND outcome IN ('listed', 'expired')`
);
// A late claim that lost to a web checkout ('pulled' + 'sold') whose card is back on sale
// because that web order was cancelled (an unpaid reservation lapsing, or a refund): the
// Telegram claim stands, so the row goes back to 'listed' and, with checked_at cleared, its
// comments are read again on this pass and the late claim decided afresh.
const reopenLapsedConflicts = db.prepare(
  `UPDATE claim_posts SET outcome = 'listed', late_claim = '', checked_at = '', updated_at = datetime('now')
   WHERE channel = ? AND outcome = 'pulled' AND late_claim = 'sold' AND product_id <> ''
     AND EXISTS (SELECT 1 FROM products p WHERE p.id = claim_posts.product_id AND p.status = 'live' AND p.qty > 0)`
);
/** SQLite "YYYY-MM-DD HH:MM:SS" (UTC) as epoch milliseconds; 0 when empty or unreadable. */
const sqliteTimeMs = (s) => (s ? Date.parse(String(s).replace(' ', 'T') + 'Z') || 0 : 0);
const updateListedCard = db.prepare(
  `UPDATE products SET name = @name, set_name = @set_name, set_symbol = @set_symbol, number = @number,
     image = @image, artist = @artist, updated_at = datetime('now')
   WHERE id = @id AND channel = 'claim' AND status = 'live'`
);
const pullProduct = db.prepare(
  "UPDATE products SET status = 'hidden', updated_at = datetime('now') WHERE id = ? AND status = 'live'"
);
// Leftovers still unsold after LISTING_DAYS. Cards sitting in an unpaid order are
// 'reserved', not 'live', so they are left alone.
const staleLeftovers = db.prepare(
  "SELECT id, name FROM products WHERE channel = 'claim' AND status = 'live' AND created_at <= datetime('now', ?)"
);
const markExpired = db.prepare(
  "UPDATE claim_posts SET outcome = 'expired', updated_at = datetime('now') WHERE product_id = ? AND outcome IN ('listed', 'unclaimed')"
);

/** Takes leftovers down once they've been up for LISTING_DAYS. Returns their names. */
const expireOldLeftovers = db.transaction(() => {
  const rows = staleLeftovers.all(`-${LISTING_DAYS} days`);
  for (const row of rows) {
    pullProduct.run(row.id);
    markExpired.run(row.id);
  }
  return rows.map((r) => r.name);
});

/* ------------------------------------------------------------- captions --- */

const VARIANT_WORDS = [
  [/\b(?:1st\s*ed(?:ition)?|first\s*edition)\b/i, '1st Edition'],
  [/\b(?:rh|rev(?:erse)?\s*holo|reverse)\b/i, 'Reverse Holo'],
  [/\bholo(?:foil)?\b/i, 'Holo'],
  [/\b(?:non[\s-]?holo|normal)\b/i, 'Normal'],
];
// "47", "016", "SV49", "TG05", "H12", "47/68", "#47"
const NUMBER_TOKEN = /^#?([A-Za-z]{0,4}\d{1,4}[a-z]?)(?:\/[A-Za-z]*\d+)?$/;

/** "Swampert 12 Supreme Victors RH\n$20" -> { name, number, set, variant, price }. */
function parseCaption(text) {
  const lines = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  // The price sits on its own short line ("$12"). Requiring that keeps announcements
  // and giveaways that happen to mention a dollar amount from passing as cards.
  const priceLine = lines.find((l) => l.length <= 24 && /\$\s*\d/.test(l));
  const priceMatch = priceLine && priceLine.match(/\$\s*(\d+(?:\.\d{1,2})?)/);
  const price = priceMatch ? Number(priceMatch[1]) : null;

  // Everything else is the title, which sometimes wraps onto a second line
  // ("Lillie's Poke Doll 197 / Cosmic Eclipse RH").
  const title = lines
    .filter((l) => l !== priceLine)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  let rest = title;
  let variant = '';
  for (const [re, label] of VARIANT_WORDS) {
    if (re.test(rest)) {
      variant = label;
      rest = rest.replace(re, ' ').replace(/\s+/g, ' ').trim();
      break;
    }
  }

  const tokens = rest.split(' ').filter(Boolean);
  // The first number-like token after the name splits "name" from "set".
  const at = tokens.findIndex((t, i) => i > 0 && NUMBER_TOKEN.test(t));
  if (at === -1) return { title, name: rest, number: '', set: '', variant: variant || 'Normal', price };
  return {
    title,
    name: tokens.slice(0, at).join(' '),
    number: tokens[at].match(NUMBER_TOKEN)[1],
    set: tokens.slice(at + 1).join(' '),
    variant: variant || 'Normal',
    price,
  };
}

/* -------------------------------------------------------------- outcome --- */

const CLAIM_WORD = /\bclaim(?:ing)?\b/i;
// Wording that makes a seller message with a number a counter offer rather than chat.
const COUNTER_WORD = /\b(?:can do|can go|lowest|best|final|how about|let go|for you)\b|\$\s*\d/i;
const ACCEPT_WORD = /\b(?:ok|okay|okie|okies|kk|deal|sure|done|yes|yep|yup|can|confirm(?:ed)?|accept(?:ed)?|sold|noted)\b/i;
const OFFER_WORD = /\b(?:offer|counter|nego|lower|less)\b|\$\s*\d|\b\d+(?:\.\d+)?\b/i;
// The seller handing the card over: "yours", "yours at 37", "ok its yours". A number in
// it is the price agreed, not a counter.
const AWARD_WORD = /\byours\b/i;
// A refusal never awards or accepts anything ("no, not yours yet", "sorry can't").
const REFUSE_WORD = /\b(?:no|not|nope|cannot|can't|cant|sorry)\b/i;
const firstAmount = (text) => {
  const m = String(text).match(/\$?\s*(\d+(?:\.\d{1,2})?)/);
  return m ? Number(m[1]) : null;
};
const hasDigits = (text) => /\d/.test(text);

/**
 * comments: oldest first, each { id, text, isSeller, buyerId, buyerName, replyToId, date }.
 * Returns { status: 'claimed' | 'leftover', buyer, price, reason }; a claim also carries
 * claimedAt, the unix time of the comment that settled it (null when unknown).
 */
const buyerOf = (c) => ({ buyer: c.buyerName, buyerId: c.buyerId || '', buyerUsername: c.buyerUsername || '' });

function decideOutcome(comments, listedPrice) {
  const byId = new Map(comments.map((c) => [c.id, c]));
  let lastOffer = null; // most recent buyer offer: { buyerId, buyerName, price }
  let counter = null; // seller's latest counter: { buyerId, price }
  let lastBuyer = null; // most recent buyer comment of any kind
  const offers = [];

  for (const c of comments) {
    const text = String(c.text || '').trim();
    if (!text) continue;

    if (c.isSeller) {
      const repliedTo = c.replyToId ? byId.get(c.replyToId) : null;
      const target = repliedTo && !repliedTo.isSeller ? repliedTo : null;
      const refused = REFUSE_WORD.test(text);
      // "Yours at 37": sold to the buyer it answers (or the latest offer, or the latest
      // buyer to comment), at the price in it, else the price they offered.
      if (AWARD_WORD.test(text) && !refused) {
        const to = target || lastOffer || lastBuyer;
        if (to) {
          const offered = firstAmount(to.text);
          const countered = counter && counter.buyerId === to.buyerId ? counter.price : null;
          const price = firstAmount(text) ?? (OFFER_WORD.test(to.text) ? offered : null) ?? countered ?? listedPrice;
          return {
            status: 'claimed',
            ...buyerOf(to),
            price,
            reason: `You sold it to ${to.buyerName}${price !== listedPrice ? ` at $${price}` : ''}`,
            claimedAt: c.date ?? null,
          };
        }
      }
      // "Ok 37" answering an offer of 37 accepts it; a different number is a counter.
      if (target && !refused && ACCEPT_WORD.test(text) && hasDigits(text)) {
        const offered = firstAmount(target.text);
        if (offered != null && firstAmount(text) === offered) {
          return {
            status: 'claimed',
            ...buyerOf(target),
            price: offered,
            reason: `You accepted ${target.buyerName}'s offer of $${offered}`,
            claimedAt: c.date ?? null,
          };
        }
      }
      // A plain "Okay" with no number accepts the offer it answers (or the last one).
      if (ACCEPT_WORD.test(text) && !hasDigits(text) && !refused) {
        const offer = target
          ? { ...target, price: firstAmount(target.text) }
          : lastOffer;
        if (offer) {
          return {
            status: 'claimed',
            ...buyerOf(offer),
            price: offer.price ?? listedPrice,
            reason: `You accepted ${offer.buyerName}'s offer${offer.price != null ? ` of $${offer.price}` : ''}`,
            claimedAt: c.date ?? null,
          };
        }
        continue;
      }
      // A number only counts as a counter when it answers an offer or reads like one;
      // "There are MP copies sold for 20" is just chat.
      if (hasDigits(text) && (target || COUNTER_WORD.test(text))) {
        counter = {
          buyerId: target ? target.buyerId : lastOffer && lastOffer.buyerId,
          price: firstAmount(text),
        };
      }
      continue;
    }

    // Buyer comments.
    lastBuyer = c;
    // "Is this claimed?" is a question, not a claim.
    if (CLAIM_WORD.test(text) && !text.includes('?')) {
      const agreed = counter && (counter.buyerId == null || counter.buyerId === c.buyerId) ? counter.price : null;
      return {
        status: 'claimed',
        ...buyerOf(c),
        price: agreed ?? listedPrice,
        reason: agreed != null ? `${c.buyerName} claimed at your counter of $${agreed}` : `${c.buyerName} claimed`,
        claimedAt: c.date ?? null,
      };
    }
    if (counter && counter.buyerId === c.buyerId && ACCEPT_WORD.test(text) && !hasDigits(text) && !REFUSE_WORD.test(text)) {
      return {
        status: 'claimed',
        ...buyerOf(c),
        price: counter.price ?? listedPrice,
        reason: `${c.buyerName} accepted your counter${counter.price != null ? ` of $${counter.price}` : ''}`,
        claimedAt: c.date ?? null,
      };
    }
    if (OFFER_WORD.test(text)) {
      lastOffer = { ...c, price: firstAmount(text) };
      offers.push(lastOffer);
    }
  }

  if (offers.length) {
    const last = offers[offers.length - 1];
    return {
      status: 'leftover',
      buyer: '',
      price: listedPrice,
      reason: `Offer from ${last.buyerName}${last.price != null ? ` ($${last.price})` : ''}, but no deal was agreed`,
    };
  }
  return {
    status: 'leftover',
    buyer: '',
    price: listedPrice,
    reason: comments.length ? 'Comments, but nobody claimed it' : 'No comments',
  };
}

/* --------------------------------------------------------- card matching --- */


// "&" and "and" are dropped, so "Sun Moon", "Sun and Moon" and "Sun & Moon" all compare equal.
const normSet = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/&/g, ' ')
    .replace(/\band\b/g, ' ')
    .replace(/[^a-z0-9]/g, '');
const normNum = (n) => String(n || '').toLowerCase().replace(/^0+(?=\d)/, '');
// "Moltres & Zapdos & Articuno-GX" and "Moltres & Zapdos & Articuno GX" compare equal.
const normName = (s) => String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');

function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}

/** Same card name, allowing a small typo ("Kangashan" vs "Kangaskhan"). */
function namesMatch(caption, official) {
  const a = normName(caption);
  const b = normName(official);
  if (!a || !b) return false;
  if (a === b) return true;
  return editDistance(a, b) <= Math.max(1, Math.floor(b.length / 6));
}

// How sellers commonly write set names, mapped to the database's names.
const SET_ALIASES = new Map(
  Object.entries({
    baseset: 'Base',
    base1: 'Base',
    bs: 'Base',
    bs1: 'Base',
    bs2: 'Base Set 2',
    tr: 'Team Rocket',
    lc: 'Legendary Collection',
    trr: 'Team Rocket Returns',
    hgss: 'HeartGold & SoulSilver',
    expedition: 'Expedition Base Set',
    pokemongo: 'Pokémon GO',
    shiningfates: 'Shining Fates',
    hiddenfates: 'Hidden Fates',
  })
);

// Promo card numbers carry their promo set: "XY118", "SM210", "SWSH050", "SVP 85".
const PROMO_SETS = [
  [/^swsh\d/i, 'swshp'],
  [/^svp?\d/i, 'svp'],
  [/^sm\d/i, 'smp'],
  [/^xy\d/i, 'xyp'],
  [/^bw\d/i, 'bwp'],
  [/^hgss\d/i, 'hsp'],
  [/^dp\d/i, 'dpp'],
];

// Wording in a caption that names a promo set whose card numbers carry no prefix
// ("Treecko 016 EX Deck Tin Nintendo Promo").
const PROMO_HINTS = [
  [/\bnintendo\b/i, 'np'],
  [/\b(?:wizards|wotc)\b/i, 'basep'],
  [/\b(?:dp|diamond (?:and |& )?pearl)\b/i, 'dpp'],
  [/\b(?:hgss|heart ?gold)\b/i, 'hsp'],
  [/\b(?:bw|black (?:and |& )?white)\b/i, 'bwp'],
  [/\bxy\b/i, 'xyp'],
  [/\b(?:sm|sun (?:and |& )?moon)\b/i, 'smp'],
  [/\b(?:swsh|sword (?:and |& )?shield)\b/i, 'swshp'],
  [/\b(?:sv|scarlet (?:and |& )?violet)\b/i, 'svp'],
];
const PROMO_SET_IDS = ['basep', 'np', 'dpp', 'hsp', 'bwp', 'xyp', 'smp', 'swshp', 'svp'];

const cardResult = (card, set) => ({
  matched: true,
  name: card.name,
  set: set.name,
  setSymbol: set.symbol || '',
  number: card.number,
  image: card.image,
  artist: card.artist,
});

/**
 * Within one set: the card at the caption's number if its name agrees, otherwise the
 * one card in the set with that name (captions sometimes have the number wrong).
 */
async function findInSet(set, name, number) {
  const cards = await pokemontcg.listSetCards(set.id);
  const atNumber = number && cards.find((c) => normNum(c.number) === normNum(number));
  // With the number agreeing, the official name may add a suffix the caption skips
  // ("Espeon" for "Espeon E4", "Garchomp" for "Garchomp C LV.X").
  const prefixOk =
    atNumber && normName(name).length >= 4 && normName(atNumber.name).startsWith(normName(name));
  if (atNumber && (namesMatch(name, atNumber.name) || prefixOk)) return cardResult(atNumber, set);
  const byName = cards.filter((c) => namesMatch(name, c.name));
  if (byName.length === 1) return cardResult(byName[0], set);
  return null;
}

/** Sets a caption's set text could mean, most likely first. Never just the first loose match. */
function candidateSets(sets, setText) {
  const want = normSet(setText);
  if (!want) return [];
  const alias = SET_ALIASES.get(want);
  const out = [];
  const add = (s) => s && !out.includes(s) && out.push(s);
  add(sets.find((s) => normSet(s.name) === want));
  if (alias) add(sets.find((s) => s.name === alias));
  for (const s of sets) if (normSet(s.name).startsWith(want) || want.startsWith(normSet(s.name))) add(s);
  return out.slice(0, 4);
}

/**
 * The official card for a caption. The card's name must agree with the caption (a
 * small typo is fine), so a wrong number or a loosely matched set can never swap in
 * a different card. Returns { matched: false } when unsure; the post's photo is used.
 */
async function matchCard(parsed) {
  const unmatched = { matched: false, name: parsed.name, set: parsed.set, setSymbol: '', number: parsed.number, image: '', artist: '' };
  try {
    const sets = await pokemontcg.listSets();
    // "Promo" is how the caption says it's a promo, not part of the card's name.
    const name = String(parsed.name || '').replace(/\bpromo\b/gi, ' ').replace(/\s+/g, ' ').trim();
    if (!name) return unmatched;
    unmatched.name = name;

    // Promos: the number says which promo set.
    const promo = parsed.number && PROMO_SETS.find(([re]) => re.test(parsed.number));
    if (promo) {
      const set = sets.find((s) => s.id === promo[1]);
      const hit = set && (await findInSet(set, name, parsed.number.replace(/\s+/g, '').toUpperCase()));
      if (hit) return hit;
    }

    // "Promo" in the caption: the promo set the wording points at, then any promo
    // set holding a card with this exact name and number.
    if (/\bpromo\b/i.test(parsed.title || '') && parsed.number) {
      const hinted = PROMO_HINTS.filter(([re]) => re.test(parsed.title)).map(([, id]) => id);
      for (const id of [...new Set([...hinted, ...PROMO_SET_IDS])]) {
        const set = sets.find((s) => s.id === id);
        const hit = set && (await findInSet(set, name, parsed.number));
        if (hit && (hinted.includes(id) || normNum(hit.number) === normNum(parsed.number))) return hit;
      }
    }

    // Set named in the caption (with or without a number).
    let setText = parsed.set;
    let cardName = name;
    if (!setText && !parsed.number) {
      // "Houndoom Crimson Invasion RH": the set name is at the end of the title.
      const words = name.split(' ');
      for (let i = 1; i < words.length && !setText; i++) {
        if (candidateSets(sets, words.slice(i).join(' ')).length) {
          setText = words.slice(i).join(' ');
          cardName = words.slice(0, i).join(' ');
        }
      }
    }
    for (const set of candidateSets(sets, setText)) {
      const hit = await findInSet(set, cardName, parsed.number);
      if (hit) return hit;
    }
    if (setText) unmatched.set = (candidateSets(sets, setText)[0] || {}).name || setText;

    // Last resort: a name + number search, still name-checked.
    const hit = await pokemontcg.lookup({ name: cardName, set: setText, number: parsed.number });
    if (hit && hit.image && hit.confidence !== 'ambiguous' && hit.confidence !== 'name-only' && namesMatch(cardName, hit.name)) {
      return { matched: true, name: hit.name, set: hit.set, setSymbol: '', number: hit.number, image: hit.image, artist: hit.artist };
    }
  } catch (err) {
    console.error('[claim-sale] card lookup failed:', err.message);
    unmatched.lookupFailed = true;
  }
  return unmatched;
}


/* --------------------------------------------------------------- telegram --- */

function dayBounds(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  if (!m) throw Object.assign(new Error('Pick a sale date.'), { status: 400 });
  const startUtc = Date.UTC(+m[1], +m[2] - 1, +m[3]) - SALE_TZ_OFFSET_HOURS * 3600 * 1000;
  return { start: startUtc / 1000, end: startUtc / 1000 + 24 * 3600 };
}

/** "2026-10-22" for a unix time, in sale (Singapore) time. */
function saleDate(unixSeconds) {
  return new Date((unixSeconds + SALE_TZ_OFFSET_HOURS * 3600) * 1000).toISOString().slice(0, 10);
}

function channelRef(value) {
  const v = String(value || '').trim();
  const fromUrl = v.match(/t\.me\/(?:s\/)?([A-Za-z0-9_]+)/);
  return fromUrl ? '@' + fromUrl[1] : v.startsWith('@') || /^-?\d+$/.test(v) ? v : v ? '@' + v : '';
}

/** User IDs allowed to speak for the shop in the comments (admins of the chat). */
async function sellerUserIds(client, channel) {
  const ids = new Set();
  try {
    const me = await client.getMe();
    if (me) ids.add(String(me.id));
    const full = await client.invoke(new Api.channels.GetFullChannel({ channel }));
    const linkedId = full.fullChat && full.fullChat.linkedChatId;
    const group = linkedId && full.chats.find((ch) => String(ch.id) === String(linkedId));
    for (const target of [channel, group].filter(Boolean)) {
      try {
        const admins = await client.getParticipants(target, { filter: new Api.ChannelParticipantsAdmins() });
        for (const a of admins) ids.add(String(a.id));
      } catch {
        // Not allowed to list admins here; posts made as the channel still count.
      }
    }
  } catch (err) {
    console.error('[claim-sale] could not load admins:', err.message);
  }
  return ids;
}

const displayName = (entity) =>
  !entity
    ? 'Someone'
    : entity.title ||
      [entity.firstName, entity.lastName].filter(Boolean).join(' ') ||
      (entity.username ? '@' + entity.username : 'Someone');

async function openChannel(channelSetting) {
  if (!telegramUserbot.isConfigured()) {
    throw Object.assign(new Error('The Telegram userbot is not set up on this server.'), { status: 400 });
  }
  const ref = channelRef(channelSetting);
  if (!ref) throw Object.assign(new Error('Set the Claim Sale Channel in Settings first.'), { status: 400 });
  const client = await telegramUserbot.getClient();
  let channel = await telegramUserbot.resolveChat(client, ref);
  // Prove the peer works now; a lookup saved by another account fails here with
  // CHANNEL_INVALID, so drop it and look the channel up again.
  try {
    await client.getMessages(channel, { limit: 1 });
  } catch (err) {
    if (!telegramUserbot.isStalePeerError(err)) throw err;
    channel = await telegramUserbot.resolveChat(client, ref, { fresh: true });
    try {
      await client.getMessages(channel, { limit: 1 });
    } catch (again) {
      if (!telegramUserbot.isStalePeerError(again)) throw again;
      throw new Error(
        `Telegram won't let the userbot account read ${ref}. Open ${ref} in Telegram on that account (join it if asked), then press Check now.`
      );
    }
  }
  return { client, channel, ref };
}

/**
 * Every card post between two unix times, oldest first. Comments are not fetched
 * here (one request per post adds up), only each post's current comment count.
 */
async function listCardPosts({ client, channel, ref }, start, end) {
  const raw = [];
  for await (const msg of client.iterMessages(channel, { offsetDate: end, limit: 2000 })) {
    if (msg.date < start) break;
    raw.push(msg);
  }

  // Albums arrive as several messages sharing a groupedId; treat each album as one card.
  const groups = new Map();
  for (const msg of raw.reverse()) {
    if (!msg.media && !msg.message) continue;
    const key = msg.groupedId ? 'g' + String(msg.groupedId) : 'm' + msg.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(msg);
  }

  const posts = [];
  for (const msgs of groups.values()) {
    const captionMsg = msgs.find((m) => m.message && m.message.trim()) || msgs[0];
    const parsed = parseCaption(captionMsg.message);
    if (parsed.price == null) continue; // not a card listing (announcements, rules...)
    const threadMsg = msgs.find((m) => m.replies && m.replies.replies > 0) || captionMsg;
    posts.push({
      postId: captionMsg.id,
      threadId: threadMsg.id,
      photoPostId: (msgs.find((m) => m.media) || captionMsg).id,
      date: captionMsg.date,
      replyCount: (threadMsg.replies && threadMsg.replies.replies) || 0,
      link: ref.startsWith('@') ? `https://t.me/${ref.slice(1)}/${captionMsg.id}` : '',
      caption: parsed.title,
      parsed,
    });
  }
  return posts;
}

async function readOutcome({ client, channel }, post, sellers) {
  const comments = [];
  if (post.replyCount > 0) {
    for await (const c of client.iterMessages(channel, { replyTo: post.threadId, reverse: true, limit: 300 })) {
      const from = c.fromId;
      const userId = from && from.userId != null ? String(from.userId) : null;
      comments.push({
        id: c.id,
        text: c.message || '',
        // Posting as the channel or anonymously as the group shows up as a channel peer.
        isSeller: !userId || sellers.has(userId),
        buyerId: userId,
        buyerName: displayName(c.sender),
        buyerUsername: (c.sender && c.sender.username) || '',
        replyToId: c.replyTo && c.replyTo.replyToMsgId,
        date: c.date,
      });
    }
  }
  return decideOutcome(comments, post.parsed.price);
}

// Small copy of an uploaded photo for grids and carts, saved next to it as
// "<name>-thumb.jpg". The storefront falls back to the full photo when it's missing,
// so a failure here is only logged.
const THUMB_WIDTH = 400;
async function writeThumb(buffer, filename) {
  try {
    const thumb = await sharp(buffer)
      .resize({ width: THUMB_WIDTH, withoutEnlargement: true })
      .jpeg({ quality: 78 })
      .toBuffer();
    await fs.promises.writeFile(path.join(UPLOAD_DIR, filename.replace(/\.jpg$/, '-thumb.jpg')), thumb);
  } catch (err) {
    console.error('[claim-sale] thumbnail failed:', err.message);
  }
}

/** Saves the post's own photo to the uploads folder, for cards with no official match. */
async function savePostPhoto({ client, channel }, postId) {
  try {
    const [msg] = await client.getMessages(channel, { ids: [Number(postId)] });
    if (!msg || !msg.media) return '';
    const buffer = await client.downloadMedia(msg, {});
    if (!buffer || !buffer.length) return '';
    const processed = await sharp(Buffer.from(buffer))
      .rotate()
      .resize({ width: 1400, height: 1400, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 82 })
      .toBuffer();
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const filename = crypto.randomBytes(12).toString('hex') + '.jpg';
    await fs.promises.writeFile(path.join(UPLOAD_DIR, filename), processed);
    await writeThumb(processed, filename);
    return '/uploads/' + filename;
  } catch (err) {
    console.error('[claim-sale] photo download failed:', err.message);
    return '';
  }
}

/**
 * Lists the card and records the post as 'listed' in one transaction, after checking
 * nothing else recorded the post meanwhile, so one physical card is never listed twice.
 */
const recordListing = db.transaction((channel, post, row, productName) => {
  if (postRecord.get(channel, post.postId)) return false;
  insertLeftover.run(row);
  savePost.run({
    channel,
    post_id: post.postId,
    outcome: 'listed',
    product_id: row.id,
    product_name: productName,
    reply_count: post.replyCount,
  });
  setMatchVersion.run(MATCH_VERSION, channel, post.postId);
  setListingOrigin.run(channel, post.postId);
  return true;
});

/**
 * Puts one unclaimed card on /leftovers and records the post as listed. Returns
 * { id, name }, or null when the post was already handled by the time the lookups finished.
 */
async function listLeftover(conn, post, condition) {
  const card = await matchCard(post.parsed);
  // WOTC pictures may show a 1st Edition stamp; the store labels those cards Unlimited.
  const image = card.image || (await savePostPhoto(conn, post.photoPostId));
  const id = 'p' + crypto.randomBytes(8).toString('hex');
  const name = card.name || post.parsed.name;
  const listed = recordListing(conn.ref, post, {
    id,
    name: String(card.name || post.parsed.name).slice(0, 160),
    set_name: String(card.set || post.parsed.set).slice(0, 160),
    set_symbol: String(card.setSymbol || '').slice(0, 500),
    number: String(card.number || post.parsed.number).slice(0, 40),
    condition: ['NM', 'LP', 'MP', 'HP'].includes(condition) ? condition : 'NM',
    variant: post.parsed.variant,
    price: Math.round(Number(post.parsed.price) * 100) / 100,
    image,
    artist: String(card.artist || '').slice(0, 120),
    claim_sale: saleDate(post.date),
    claim_link: post.link,
  }, name);
  return listed ? { id, name } : null;
}

/* ---------------------------------------------------------- claim orders --- */

// Each buyer's claims from one sale become a single "awaiting payment" order, so the
// seller tracks billing/payment/packing on the Claim Sales page and the buyer sees it
// under My Claims. Items are keyed by their Telegram post, so syncing twice is harmless.
const buyerKeyOf = (o) =>
  o.buyerUsername ? '@' + o.buyerUsername.toLowerCase() : o.buyerId ? 'id:' + o.buyerId : 'name:' + String(o.buyer || '').toLowerCase();

// The buyer's still-unpaid bill for this sale. Looking up their oldest order instead meant
// that once the first bill was paid, every later claim found that paid order and opened a
// new one-card bill of its own; now later claims all land on one open second bill.
const openClaimOrderFor = db.prepare(
  `SELECT * FROM orders WHERE source = 'claim' AND claim_sale = ? AND buyer_key = ?
     AND status = 'awaiting payment' ORDER BY created_at DESC LIMIT 1`
);
// A post id only means something within its channel. Rows from before claim_channel
// existed ('') still count, as they did before.
const claimItemFor = db.prepare(
  "SELECT 1 FROM order_items WHERE claim_post_id = @post AND (claim_channel = @channel OR claim_channel = '') LIMIT 1"
);
// Older claim items carry no channel; they all came from the channel set at the time.
(function tagClaimItemChannels() {
  try {
    const ref = channelRef(getSettings().claimTelegram);
    if (!ref) return;
    db.prepare("UPDATE order_items SET claim_channel = ? WHERE claim_post_id > 0 AND claim_channel = ''").run(ref);
  } catch (err) {
    // Untagged rows still match the dedupe below, so this is safe to skip.
    console.error('[claim-sale] could not tag older claim items with their channel:', err.message);
  }
})();
// Backstop for the dedupe below: one order item per claim post. Skipped (and logged) if
// earlier duplicates already exist, so they never stop the server from starting.
try {
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_order_items_claim_post ON order_items(claim_channel, claim_post_id) WHERE claim_post_id > 0'
  );
} catch (err) {
  console.error('[claim-sale] could not add the one-item-per-post index (duplicate claim items exist?):', err.message);
}
// The buyer's other claim orders that haven't gone out yet.
const openClaimOrdersFor = db.prepare(
  "SELECT delivery, fee, pickup_show FROM orders WHERE source = 'claim' AND buyer_key = ? AND status IN ('awaiting payment', 'paid', 'packed')"
);
const MAIL_PAID = 'Tracked Mailing (Paid)';
const HOLD_PAID = 'Hold Mailing (Paid)';
const orderIdTaken = db.prepare('SELECT 1 FROM orders WHERE id = ?');
const orderById = db.prepare('SELECT * FROM orders WHERE id = ?');
const insertClaimOrder = db.prepare(
  `INSERT INTO orders (id, buyer, telegram, telegram_user_id, email, phone, address, delivery, subtotal, discount, promo_code, fee, total, status, notify_state, source, claim_sale, buyer_key, pickup_show, pickup_label)
   VALUES (@id, @buyer, @telegram, @telegram_user_id, '', '', '', @delivery, 0, 0, '', @fee, @fee, 'awaiting payment', 'sent', 'claim', @claim_sale, @buyer_key, @pickup_show, @pickup_label)`
);
const insertClaimItem = db.prepare(
  `INSERT INTO order_items (order_id, product_id, name, set_name, number, condition, variant, price, image, claim_post_id, claim_channel, label)
   VALUES (@order_id, NULL, @name, @set_name, @number, '', @variant, @price, @image, @claim_post_id, @claim_channel, @label)`
);
const recalcOrder = db.prepare(
  `UPDATE orders SET subtotal = (SELECT COALESCE(SUM(price), 0) FROM order_items WHERE order_id = @id),
     total = (SELECT COALESCE(SUM(price), 0) FROM order_items WHERE order_id = @id) + fee,
     billed_at = '', updated_at = datetime('now')
   WHERE id = @id`
);

function newClaimOrderId() {
  for (let i = 0; i < 25; i++) {
    const id = 'CTCG-' + String(crypto.randomInt(1000, 10000));
    if (!orderIdTaken.get(id)) return id;
  }
  return 'CTCG-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

/**
 * Adds one claimed card to its buyer's order for that sale, creating the order if
 * needed. Cards are only added while the order is still awaiting payment; a card won
 * after the buyer paid goes into a fresh order instead. Adding a card clears "billed",
 * since the bill the buyer has is now out of date.
 */
async function addClaimToOrder(post, outcome, channel) {
  // Cheap early exit before the card lookup; the real check is repeated in writeClaim.
  if (claimItemFor.get({ post: post.postId, channel })) return null;
  const card = await matchCard(post.parsed).catch(() => ({ matched: false }));
  try {
    return writeClaim(post, outcome, channel, card);
  } catch (err) {
    // The unique index caught a second copy of this post's item: already billed.
    if (String(err.code || '').startsWith('SQLITE_CONSTRAINT')) return null;
    throw err;
  }
}

/**
 * The dedupe check, the order lookup/creation and the item insert run as one synchronous
 * transaction, so nothing (the timer, a manual scan, an unclaim) can slip in between the
 * check and the write and bill the same post twice.
 */
const writeClaim = db.transaction((post, outcome, channel, card) => {
  // Not a claim to bill here: still listed or taken down unsold (a late claim on those is
  // billed by decideLateClaim, in the same transaction that pulls it), taken off a bill by
  // hand ('unclaimed'), or already decided as a late claim ('pulled': billed then, so a bill
  // the seller later deletes isn't re-created, or sold on the website first).
  const rec = postRecord.get(channel, post.postId);
  if (rec && ['listed', 'expired', 'unclaimed', 'pulled'].includes(rec.outcome)) return null;
  return insertClaimItemFor(post, outcome, channel, card);
});

/**
 * A new claim bill for this buyer and sale (not yet saved), with its delivery worked out
 * from the buyer's other bills that haven't gone out:
 * - a buyer whose earlier parcel hasn't shipped yet doesn't pay mailing twice: if they've
 *   been charged mailing on it, this bill rides along fee-free; if they're holding cards
 *   for a later parcel, this one is held too (fee-free if that mailing is already paid);
 * - collecting at a show still to come (chosen with the self-collect link, or earlier
 *   claims collected there): this one is set aside for it too.
 * `outcome`: { buyer, buyerUsername, buyerId }.
 */
function newClaimOrder(sale, key, outcome) {
  const others = openClaimOrdersFor.all(key);
  const holdPaid = others.some((o) => o.delivery === HOLD_PAID);
  const paidMail = others.some((o) => o.delivery === 'Tracked Mailing' && o.fee > 0);
  const holding = others.some((o) => o.delivery === 'Hold Mailing');
  const userId = Number(outcome.buyerId);
  const collect =
    pickup.standingChoiceOpen(userId, outcome.buyerUsername) ||
    others.map((o) => o.delivery === 'Self-Pickup' && pickup.openEvent(o.pickup_show)).find(Boolean);
  const delivery = holdPaid ? HOLD_PAID : holding ? 'Hold Mailing' : collect ? 'Self-Pickup' : paidMail ? MAIL_PAID : 'Tracked Mailing';
  return {
    id: newClaimOrderId(),
    buyer: String(outcome.buyer || outcome.buyerUsername || 'Telegram buyer').slice(0, 120),
    telegram: outcome.buyerUsername ? '@' + outcome.buyerUsername : '',
    telegram_user_id: Number.isSafeInteger(userId) && userId > 0 ? userId : 0,
    delivery,
    fee: delivery === 'Tracked Mailing' ? Math.round(Number(getSettings().mailing || 0) * 100) / 100 : 0,
    claim_sale: sale,
    buyer_key: key,
    pickup_show: delivery === 'Self-Pickup' ? collect.id : '',
    pickup_label: delivery === 'Self-Pickup' ? collect.label : '',
  };
}

/**
 * The bill-writing part of writeClaim, without its record check. Only called inside a
 * transaction (writeClaim, decideLateClaim). Returns the order id, or null when this post
 * is already on a bill.
 */
function insertClaimItemFor(post, outcome, channel, card) {
  if (claimItemFor.get({ post: post.postId, channel })) return null;
  const sale = saleDate(post.date);
  const key = buyerKeyOf(outcome);
  let order = openClaimOrderFor.get(sale, key);
  if (!order) {
    order = newClaimOrder(sale, key, outcome);
    insertClaimOrder.run(order);
  }
  insertClaimItem.run({
    order_id: order.id,
    name: String((card.matched && card.name) || post.parsed.name || post.caption).slice(0, 160),
    set_name: String((card.matched && card.set) || post.parsed.set || '').slice(0, 160),
    number: String((card.matched && card.number) || post.parsed.number || '').slice(0, 40),
    variant: post.parsed.variant || 'Normal',
    price: Math.round(Number(outcome.price ?? post.parsed.price) * 100) / 100,
    image: String((card.matched && card.image) || '').slice(0, 500),
    claim_post_id: post.postId,
    claim_channel: channel,
    label: String(post.caption || '').slice(0, 200),
  });
  recalcOrder.run({ id: order.id });
  return order.id;
}

/* -------------------------------------------------------------- unclaim --- */

const claimItemById = db.prepare('SELECT * FROM order_items WHERE id = ?');
const deleteClaimItem = db.prepare('DELETE FROM order_items WHERE id = ?');
const itemsLeft = db.prepare('SELECT COUNT(*) AS n FROM order_items WHERE order_id = ?');
const deleteClaimOrder = db.prepare("DELETE FROM orders WHERE id = ? AND source = 'claim'");

/**
 * A buyer backed out: takes one card off their bill and lists it on /leftovers. The
 * bill is recalculated and marked unbilled; an order left with no cards is deleted.
 * The post is recorded as 'unclaimed' so the timer and scans don't bill it again.
 */
async function unclaimItem(itemId) {
  const item = claimItemById.get(Number(itemId));
  const order = item && orderById.get(item.order_id);
  if (!order || order.source !== 'claim') throw Object.assign(new Error('Claimed card not found.'), { status: 404 });
  if (['mailed', 'completed'].includes(order.status)) {
    throw Object.assign(new Error('This order has already gone out.'), { status: 409 });
  }

  const settings = getSettings();
  const ref = channelRef(settings.claimTelegram);
  let image = item.image;
  if (!image && item.claim_post_id && telegramUserbot.isConfigured()) {
    // Unmatched cards have no official picture; use the post's photo, as listing does.
    try {
      image = await savePostPhoto(await openChannel(settings.claimTelegram), item.claim_post_id);
    } catch (err) {
      console.error('[claim-sale] unclaim photo failed:', err.message);
    }
  }

  const id = 'p' + crypto.randomBytes(8).toString('hex');
  const result = db.transaction(() => {
    insertLeftover.run({
      id,
      name: item.name,
      set_name: item.set_name,
      set_symbol: '',
      number: item.number,
      condition: ['NM', 'LP', 'MP', 'HP'].includes(settings.leftoverCondition) ? settings.leftoverCondition : 'NM',
      variant: item.variant || 'Normal',
      price: item.price,
      image: image || '',
      artist: '',
      claim_sale: order.claim_sale,
      claim_link: item.claim_post_id && ref.startsWith('@') ? `https://t.me/${ref.slice(1)}/${item.claim_post_id}` : '',
    });
    if (item.claim_post_id && ref) {
      savePost.run({ channel: ref, post_id: item.claim_post_id, outcome: 'unclaimed', product_id: id, product_name: item.name, reply_count: 0 });
      setMatchVersion.run(MATCH_VERSION, ref, item.claim_post_id);
      // Remembered after the listing expires too, so this buyer is never billed for it again.
      setUnclaimOrigin.run(ref, item.claim_post_id);
    }
    deleteClaimItem.run(item.id);
    if (itemsLeft.get(order.id).n === 0) {
      deleteClaimOrder.run(order.id);
      return { orderId: order.id, orderDeleted: true };
    }
    recalcOrder.run({ id: order.id });
    return { orderId: order.id, orderDeleted: false };
  })();
  return { ...result, productId: id, name: item.name };
}

/* ------------------------------------------------------ sell a leftover --- */

const claimPostForProduct = db.prepare('SELECT * FROM claim_posts WHERE product_id = ? ORDER BY updated_at DESC LIMIT 1');
const markPostSoldByHand = db.prepare(
  `UPDATE claim_posts SET outcome = 'pulled', late_claim = 'billed', checked_at = datetime('now'), updated_at = datetime('now')
   WHERE channel = ? AND post_id = ? AND outcome IN ('listed', 'expired')`
);
const sellProduct = db.prepare(
  "UPDATE products SET qty = 0, status = 'sold', updated_at = datetime('now') WHERE id = ? AND qty > 0 AND status IN ('live', 'hidden', 'draft')"
);
const lastOrderForHandle = db.prepare(
  "SELECT buyer, telegram, telegram_user_id FROM orders WHERE telegram <> '' AND lower(telegram) = lower(?) ORDER BY created_at DESC LIMIT 1"
);
// The buyer's newest unpaid claim bill from any sale: a card sold by hand rides on it.
const openBillForBuyer = db.prepare(
  `SELECT * FROM orders WHERE source = 'claim' AND buyer_key = ? AND status = 'awaiting payment'
   ORDER BY created_at DESC LIMIT 1`
);

/** Today in Singapore, YYYY-MM-DD (the "sale" a card sold by hand is filed under). */
const sgToday = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

/**
 * The seller sold a leftover to a buyer outside the comments (a DM, a deal at a show),
 * maybe at a price they agreed. Takes the card off the site and puts it on the buyer's
 * newest unpaid claim bill, or a new bill (filed under today) if they have none, with
 * the same delivery rules as any claim. The card's post is recorded as decided, so a
 * late claim in its comments doesn't bill someone else for it.
 *
 * buyer: "@handle" (or a name, for a buyer with no username). price: what they pay.
 * Returns { orderId, newBill, buyer, name, price }.
 */
const sellLeftover = db.transaction(({ productId, buyer, price }) => {
  const fail = (message, status = 400) => {
    throw Object.assign(new Error(message), { status });
  };
  const product = productById.get(String(productId || ''));
  if (!product || product.channel !== 'claim') fail('Leftover not found.', 404);
  if (!(product.qty > 0) || !['live', 'hidden', 'draft'].includes(product.status)) {
    fail(product.status === 'reserved' ? 'This card is in a website order right now.' : 'This card has already sold.', 409);
  }

  const amount = Math.round(Number(price) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) fail('Enter the price they are paying.');

  const raw = String(buyer || '').trim();
  // "@name" is a Telegram username; so is a bare one-word name a past order used as @name.
  const bare = /^[A-Za-z0-9_]{3,32}$/.test(raw) && lastOrderForHandle.get('@' + raw);
  let outcome;
  if (raw.startsWith('@') || bare) {
    const username = raw.replace(/^@+/, '');
    if (!/^[A-Za-z0-9_]{3,32}$/.test(username)) fail('That Telegram username doesn\'t look right.');
    const known = lastOrderForHandle.get('@' + username) || {};
    outcome = {
      buyer: known.buyer || username,
      buyerUsername: known.telegram ? known.telegram.replace(/^@/, '') : username,
      buyerId: known.telegram_user_id || 0,
    };
  } else {
    if (!raw) fail('Enter the buyer\'s @username.');
    outcome = { buyer: raw.slice(0, 120), buyerUsername: '', buyerId: 0 };
  }
  const key = buyerKeyOf(outcome);

  if (!sellProduct.run(product.id).changes) fail('This card has already sold.', 409);
  const rec = claimPostForProduct.get(product.id);
  if (rec) markPostSoldByHand.run(rec.channel, rec.post_id);
  // Keep the link to its Telegram post, unless that post is somehow on a bill already.
  const linkPost = rec && !claimItemFor.get({ post: rec.post_id, channel: rec.channel });

  let order = openBillForBuyer.get(key);
  const newBill = !order;
  if (!order) {
    order = newClaimOrder(sgToday(), key, outcome);
    insertClaimOrder.run(order);
  }
  insertClaimItem.run({
    order_id: order.id,
    name: product.name,
    set_name: product.set_name || '',
    number: product.number || '',
    variant: product.variant || 'Normal',
    price: amount,
    image: product.image || '',
    claim_post_id: linkPost ? rec.post_id : 0,
    claim_channel: linkPost ? rec.channel : '',
    label: [product.name, product.number, product.set_name].filter(Boolean).join(' ').slice(0, 200),
  });
  recalcOrder.run({ id: order.id });
  return { orderId: order.id, newBill, buyer: outcome.buyerUsername ? '@' + outcome.buyerUsername : outcome.buyer, name: product.name, price: amount };
});

/* ------------------------------------------------------------ late claims --- */

// Posts whose card went on the site and could still be claimed late on Telegram.
const LATE_CLAIMABLE = ['listed', 'expired'];

/**
 * Did this post's card go on the site because nobody claimed it (rather than because a
 * buyer backed out and the seller took it off their bill)? Only then is a claim in its
 * comments a late claim to bill.
 */
function listedAsLeftover(rec, product, outcome) {
  if (rec.origin === 'unclaim') return false;
  if (rec.outcome === 'listed' || rec.origin === 'listing') return true;
  // An 'expired' row from before origin was recorded: a claim made after the card was
  // listed is a late claim; one made before it means it was taken off a bill by hand.
  const listedAt = product ? sqliteTimeMs(product.created_at) : 0;
  return Boolean(listedAt && outcome.claimedAt && outcome.claimedAt * 1000 > listedAt);
}

/**
 * Decides a late claim in one transaction: takes the card off the site if it's still on
 * sale, puts it on the buyer's bill and records the post 'pulled' + 'billed', or, when it
 * sold or is reserved on the website, records 'pulled' + 'sold' and bills nobody. The bill
 * and the record are written together, so there is never a "still to bill" state for a
 * later run to retry. Returns { action, orderId }.
 */
const decideLateClaim = db.transaction((channel, post, outcome, card) => {
  const rec = postRecord.get(channel, post.postId);
  if (!rec || !LATE_CLAIMABLE.includes(rec.outcome)) return { action: 'none', orderId: null };
  const product = rec.product_id ? productById.get(rec.product_id) : null;
  if (!listedAsLeftover(rec, product, outcome)) return { action: 'none', orderId: null };

  let action;
  if (product && product.status === 'live' && product.qty > 0) {
    // Still on sale: take it down, as an expired leftover is.
    pullProduct.run(product.id);
    action = 'pulled-billed';
  } else if (product && ['hidden', 'draft'].includes(product.status) && product.qty > 0) {
    // Already off the site (taken down after LISTING_DAYS, or hidden by the seller), but
    // nobody bought it: the seller still has the card.
    action = 'billed';
  } else {
    // Reserved or sold on the website, or deleted. A reservation that lapses (or a web
    // order cancelled later) puts the card back on sale; reopenLapsedConflicts then hands
    // the post back to this function.
    action = 'conflict-sold';
  }
  setLateClaim.run({
    channel,
    post_id: post.postId,
    late_claim: action === 'conflict-sold' ? 'sold' : 'billed',
    reply_count: post.replyCount,
  });
  const orderId = action === 'conflict-sold' ? null : insertClaimItemFor(post, outcome, channel, card);
  return { action, orderId };
});

/**
 * A post whose card went on the site (rec 'listed' or 'expired') and whose comments now
 * say it was claimed. Shared by the timer (autoRun) and "Load This Sale" (scanSale), which
 * both run inside the one-at-a-time guard. Returns
 * { action: 'pulled-billed' | 'billed' | 'conflict-sold' | 'none', name, buyer, link, orderId }.
 */
async function resolveLateClaim(conn, post, rec, outcome) {
  const result = {
    action: 'none',
    name: (rec && rec.product_name) || post.parsed.name,
    buyer: outcome.buyer,
    link: post.link,
    orderId: null,
  };
  if (outcome.status !== 'claimed' || !rec || !LATE_CLAIMABLE.includes(rec.outcome)) return result;
  // The card lookup is the only slow part, so it runs before the transaction.
  const card = await matchCard(post.parsed).catch(() => ({ matched: false }));
  Object.assign(result, decideLateClaim(conn.ref, post, outcome, card));
  return result;
}

/* ------------------------------------------------------------ manual scan --- */

// One pass over the claim channel at a time. The timer (autoRun), "Load This Sale"
// (scanSale) and "List now" (listNow) all decide outcomes and write bills and listings;
// two of them working through the same posts at once could bill or list a card twice.
let running = false;
const BUSY_MESSAGE = 'A Telegram check is already running. Try again in a minute.';

async function exclusive(fn) {
  if (running) throw Object.assign(new Error(BUSY_MESSAGE), { status: 409 });
  running = true;
  try {
    return await fn();
  } finally {
    running = false;
  }
}

/** One sale day, every card and its outcome, for the admin Claim Leftovers tab. */
function scanSale({ date }) {
  return exclusive(async () => {
    const settings = getSettings();
    const conn = await openChannel(settings.claimTelegram);
    const { start, end } = dayBounds(date);
    const sellers = await sellerUserIds(conn.client, conn.channel);
    reopenLapsedConflicts.run(conn.ref);
    const known = new Map(postsForChannel.all(conn.ref).map((r) => [r.post_id, r]));

    const posts = await listCardPosts(conn, start, end);
    const listings = [];
    const lateClaims = [];
    for (const post of posts) {
      const outcome = await readOutcome(conn, post, sellers);
      const rec = known.get(post.postId);
      let action = 'none';
      if (outcome.status === 'claimed') {
        if (rec && LATE_CLAIMABLE.includes(rec.outcome)) {
          // Claimed after it went on the site: same handling as the timer.
          const late = await resolveLateClaim(conn, post, rec, outcome);
          action = late.action;
          if (action !== 'none') lateClaims.push({ name: late.name, buyer: late.buyer, action, link: late.link });
          else markChecked.run(post.replyCount, conn.ref, post.postId);
        } else if (!rec || rec.outcome === 'claimed') {
          // A claim. Recording it stops the timer listing a card that's on a bill if the
          // claim comment is deleted later.
          if (!rec) recordClaimed.run(conn.ref, post.postId, post.parsed.name, post.replyCount);
          if (await addClaimToOrder(post, outcome, conn.ref)) action = 'billed';
        }
        // 'unclaimed' (taken off the bill by hand) stays off it, though its comments still
        // say "claim"; 'pulled' was decided once already (billed then, or sold on the website).
      } else if (rec && LATE_CLAIMABLE.includes(rec.outcome)) {
        markChecked.run(post.replyCount, conn.ref, post.postId);
      }
      const now = postRecord.get(conn.ref, post.postId);
      listings.push({
        ...post,
        ...outcome,
        onSite: now ? now.outcome : '',
        // 'billed' | 'sold' on a 'pulled' post (see claim_posts above).
        lateClaim: now ? now.late_claim || '' : '',
        // 'listing' | 'unclaim' (the seller took it off a bill by hand) | '' (claimed / unknown).
        origin: now ? now.origin || '' : '',
        // This post's card is on a buyer's bill.
        billed: Boolean(claimItemFor.get({ post: post.postId, channel: conn.ref })),
        action,
      });
    }
    // Whether unclaimed cards are listed automatically (Settings → Claim Sale Leftovers).
    return { channel: conn.ref, date, listings, lateClaims, listing: settings.autoLeftovers !== 'off' };
  });
}

/** Lists chosen posts now, from the admin tab, without waiting for the timer. */
function listNow({ postIds }) {
  return exclusive(async () => {
    const settings = getSettings();
    const conn = await openChannel(settings.claimTelegram);
    const wanted = new Set(postIds.map(Number));
    const known = new Map(postsForChannel.all(conn.ref).map((r) => [r.post_id, r]));
    const now = Math.floor(Date.now() / 1000);
    const posts = await listCardPosts(conn, now - 60 * 86400, now);

    let listed = 0;
    for (const post of posts) {
      if (!wanted.has(post.postId) || known.has(post.postId)) continue;
      // listLeftover records the post itself, and skips it if it was handled meanwhile.
      if (await listLeftover(conn, post, settings.leftoverCondition)) listed++;
    }
    return { listed };
  });
}

/* ---------------------------------------------------------- automatic job --- */

// What the last automatic run did, for the admin tab. Errors used to go only to the
// server log, which made a logged-out userbot look like "nothing to list".
let lastRun = null;
const getStatus = () => {
  const listing = getSettings().autoLeftovers !== 'off';
  return {
    lastRun,
    userbotConfigured: telegramUserbot.isConfigured(),
    // Whether unclaimed cards are listed on /leftovers. Claims are billed either way.
    enabled: listing,
    listingEnabled: listing,
  };
};

// A listed card's comments are read again when their count changes, and at least this
// often regardless (an edited comment, or one deleted and another posted, keeps the count).
const RECHECK_HOURS = 3;
// At most this many of those re-reads per run; the rest wait for the next run, longest
// unchecked first, so a big backlog never floods Telegram with requests.
const MAX_RECHECKS_PER_RUN = 30;
// While listing is off, unclaimed posts stay unrecorded. This remembers when each was last
// read (and its comment count) so the timer doesn't re-read them all every run.
const unlistedSeen = new Map(); // `${channel}:${postId}` -> { replyCount, at (ms) }

/**
 * Bills claims on posts over two hours old, lists the unclaimed ones (unless switched off
 * in Settings), and handles cards claimed on Telegram after they went on the site
 * (resolveLateClaim). Safe to call repeatedly.
 */
async function autoRun() {
  const settings = getSettings();
  const expired = expireOldLeftovers();
  // Settings 'off' only stops listing leftovers; claims are still billed.
  const listing = settings.autoLeftovers !== 'off';
  const skip = running
    ? BUSY_MESSAGE
    : !telegramUserbot.isConfigured()
      ? 'The Telegram userbot is not set up on the server (TELEGRAM_USERBOT_* variables)'
      : !channelRef(settings.claimTelegram)
        ? 'No Claim Sale Channel is set in Settings'
        : '';
  if (skip) {
    // 'busy' is a deliberate skip, not a failure; the admin shows it as info.
    const skipped = running ? 'busy' : '';
    if (!running) lastRun = { at: new Date().toISOString(), ok: false, error: skip, skipped, listing, expired: expired.length };
    return { listed: [], pulled: [], claimed: 0, expired, deferred: 0, listing, error: skip, skipped };
  }
  running = true;
  const summary = { listed: [], pulled: [], claimed: 0, expired, corrected: [], deferred: 0, listing };
  try {
    const conn = await openChannel(settings.claimTelegram);
    const now = Math.floor(Date.now() / 1000);
    const nowMs = Date.now();
    const posts = await listCardPosts(conn, now - LOOKBACK_DAYS * 86400, now);
    reopenLapsedConflicts.run(conn.ref);
    const known = new Map(postsForChannel.all(conn.ref).map((r) => [r.post_id, r]));
    let sellers = null;
    const recheckMs = RECHECK_HOURS * 3600 * 1000;
    const rereads = []; // { post, rec, changed, checkedMs }
    for (const [key, seen] of unlistedSeen) {
      if (nowMs - seen.at > (LOOKBACK_DAYS + 1) * 86400 * 1000) unlistedSeen.delete(key);
    }

    // An unrecorded post past its claim window: bill a claim, list a leftover (or, with
    // listing off, remember it was read so it isn't read again every run).
    const handleNewPost = async (post) => {
      sellers = sellers || (await sellerUserIds(conn.client, conn.channel));
      const outcome = await readOutcome(conn, post, sellers);
      const seenKey = `${conn.ref}:${post.postId}`;
      if (outcome.status === 'claimed') {
        unlistedSeen.delete(seenKey);
        // Insert-only: a row written meanwhile (e.g. the seller unclaimed it) wins.
        recordClaimed.run(conn.ref, post.postId, post.parsed.name, post.replyCount);
        await addClaimToOrder(post, outcome, conn.ref);
        summary.claimed++;
      } else if (listing) {
        unlistedSeen.delete(seenKey);
        // Records the post as listed too (null if it was handled meanwhile).
        const product = await listLeftover(conn, post, settings.leftoverCondition);
        if (product) summary.listed.push(product.name);
      } else {
        unlistedSeen.set(seenKey, { replyCount: post.replyCount, at: Date.now() });
      }
    };

    for (const post of posts) {
      const rec = known.get(post.postId);
      const old = now - post.date >= CLAIM_WINDOW_HOURS * 3600;

      if (!rec) {
        if (!old) continue; // still open for claims
        if (listing) {
          await handleNewPost(post);
          continue;
        }
        // Listing off: nothing to list, only a claim to find, so these reads share the
        // per-run cap with the listings below (after a restart every such post is unseen).
        const seenKey = `${conn.ref}:${post.postId}`;
        const seen = unlistedSeen.get(seenKey);
        if (post.replyCount === 0) {
          // No comments, no claim: nothing to ask Telegram for.
          unlistedSeen.set(seenKey, { replyCount: 0, at: nowMs });
          continue;
        }
        const changed = !seen || seen.replyCount !== post.replyCount;
        if (changed || nowMs - seen.at >= recheckMs) {
          rereads.push({ post, rec: null, changed, checkedMs: seen ? seen.at : 0 });
        }
        continue;
      }

      // Listed by an older matcher: match it again with the current one.
      if (rec.outcome === 'listed' && (rec.match_version || 1) < MATCH_VERSION) {
        const product = productById.get(rec.product_id);
        if (product && product.channel === 'claim' && product.status === 'live') {
          const card = await matchCard(post.parsed);
          if (!card.lookupFailed) {
            const keepPhoto = String(product.image || '').startsWith('/uploads/');
            const image = card.matched
              ? card.image
              : keepPhoto
                ? product.image
                : await savePostPhoto(conn, post.photoPostId);
            updateListedCard.run({
              id: product.id,
              name: String(card.name || post.parsed.name).slice(0, 160),
              set_name: String(card.set || post.parsed.set).slice(0, 160),
              set_symbol: String(card.setSymbol || '').slice(0, 500),
              number: String(card.number || post.parsed.number).slice(0, 40),
              image: image || product.image,
              artist: String(card.artist || '').slice(0, 120),
            });
            if (product.name !== card.name) summary.corrected.push(`${product.name} → ${card.name || post.parsed.name}`);
            setMatchVersion.run(MATCH_VERSION, conn.ref, post.postId);
          }
        } else {
          setMatchVersion.run(MATCH_VERSION, conn.ref, post.postId);
        }
      }

      // On the site (or taken down unsold): watch for a late claim. Re-read the comments
      // when their count changed either way, and every RECHECK_HOURS regardless. A card a
      // buyer backed out of is never billed again, so its comments aren't read.
      if (LATE_CLAIMABLE.includes(rec.outcome) && rec.origin !== 'unclaim') {
        const checkedMs = sqliteTimeMs(rec.checked_at);
        const changed = post.replyCount !== rec.reply_count;
        if (changed || nowMs - checkedMs >= recheckMs) {
          // No comments, no claim: nothing to ask Telegram for.
          if (post.replyCount === 0) markChecked.run(0, conn.ref, post.postId);
          else rereads.push({ post, rec, changed, checkedMs });
        }
      }
      // 'pulled' posts were decided once (billed, or sold on the website) and aren't read
      // again; one whose web order fell through was reopened as 'listed' above.
    }

    // Changed threads first, then the longest unchecked; the rest wait for the next run.
    rereads.sort((a, b) => Number(b.changed) - Number(a.changed) || a.checkedMs - b.checkedMs);
    const batch = rereads.slice(0, MAX_RECHECKS_PER_RUN);
    summary.deferred = rereads.length - batch.length;
    if (summary.deferred) {
      console.log(
        `[claim-sale] re-read ${batch.length} posts' comments this run; ${summary.deferred} more deferred to the next run`
      );
    }
    for (const { post, rec } of batch) {
      if (!rec) {
        await handleNewPost(post);
        continue;
      }
      sellers = sellers || (await sellerUserIds(conn.client, conn.channel));
      const outcome = await readOutcome(conn, post, sellers);
      const late = outcome.status === 'claimed' ? await resolveLateClaim(conn, post, rec, outcome) : { action: 'none' };
      if (late.action === 'none') {
        markChecked.run(post.replyCount, conn.ref, post.postId);
      } else {
        summary.pulled.push({
          name: late.name,
          buyer: late.buyer,
          action: late.action,
          // Billed to the buyer ('pulled-billed' or 'billed'), versus sold on the site first.
          wasOnSale: late.action !== 'conflict-sold',
          link: late.link,
        });
      }
    }
    lastRun = {
      at: new Date().toISOString(),
      ok: true,
      listing,
      postsSeen: posts.length,
      listed: summary.listed.length,
      claimed: summary.claimed,
      pulled: summary.pulled.length,
      conflicts: summary.pulled.filter((p) => !p.wasOnSale).length,
      deferred: summary.deferred,
      expired: summary.expired.length,
    };
  } catch (err) {
    console.error('[claim-sale] automatic run failed:', err.message);
    summary.error = err.message;
    lastRun = { at: new Date().toISOString(), ok: false, error: err.message, listing, expired: summary.expired.length };
  } finally {
    running = false;
  }

  if (summary.listed.length || summary.pulled.length || summary.expired.length || summary.corrected.length) {
    const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const lines = [];
    if (summary.listed.length) {
      lines.push(`<b>${summary.listed.length} claim sale leftover${summary.listed.length === 1 ? '' : 's'} listed on /leftovers</b>`);
      lines.push(summary.listed.map(esc).join(', '));
    }
    if (summary.corrected.length) {
      lines.push(`<b>Fixed ${summary.corrected.length} leftover card match${summary.corrected.length === 1 ? '' : 'es'}:</b> ${summary.corrected.map(esc).join(', ')}`);
    }
    if (summary.expired.length) {
      lines.push(`<b>${summary.expired.length} leftover${summary.expired.length === 1 ? '' : 's'} taken down after ${LISTING_DAYS} days unsold:</b> ${summary.expired.map(esc).join(', ')}`);
    }
    for (const p of summary.pulled) {
      lines.push(
        p.action === 'pulled-billed'
          ? `<b>Pulled from the site:</b> ${esc(p.name)} was claimed late on Telegram by ${esc(p.buyer)} and added to their bill.`
          : p.action === 'billed'
            ? `<b>Pulled from the site:</b> ${esc(p.name)} was claimed late on Telegram by ${esc(p.buyer)}. It was already off the site, so it was just added to their bill.`
            : `<b>Check this:</b> ${esc(p.name)} was claimed late on Telegram by ${esc(p.buyer)}, but it had already sold or been reserved on the site, so they weren't billed. Sort it out with them. (If that web order is cancelled, the card comes off the site again and goes on their bill.)`
      );
    }
    telegram.notifyAdmin(lines.join('\n')).catch(() => {});
  }
  return summary;
}

let timer = null;
function startAutoRun({ everyHours = 0.5, firstDelayMinutes = 2 } = {}) {
  if (timer) return;
  setTimeout(() => autoRun().catch(() => {}), firstDelayMinutes * 60 * 1000);
  timer = setInterval(() => autoRun().catch(() => {}), everyHours * 3600 * 1000);
  if (timer.unref) timer.unref();
}

module.exports = {
  scanSale,
  resolveLateClaim,
  listNow,
  unclaimItem,
  sellLeftover,
  autoRun,
  getStatus,
  startAutoRun,
  parseCaption,
  decideOutcome,
  matchCard,
  channelRef,
  saleDate,
};
