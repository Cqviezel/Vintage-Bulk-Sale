'use strict';

/* Crazed TCG storefront. All inventory, pricing and orders come from the server;
   the only thing kept in this browser is the shopper's own cart. */

const LOGO = '/img/logo-360.webp';
const CART_KEY = 'ctcg_cart_v3';
const CART_KEY_LEGACY = 'ctcg_cart_v2'; // pre-quantity cart shape: a plain array of ids
const LAST_ORDER_KEY = 'ctcg_last_order'; // the last confirmation, so a closed tab doesn't lose the order ID
const BUYER_KEY = 'ctcg_buyer_v1'; // checkout details, prefilled for repeat buyers

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

// /leftovers serves this same page with <body data-store="leftovers">.
const STORE_MODE = document.body.dataset.store === 'leftovers' ? 'leftovers' : 'main';

// A card's own link (/card/<id>) serves this page with <body data-card="<id>">: it becomes
// the shop's own "#card=" address, which opens that card once the cards load.
if (document.body.dataset.card) {
  const name = document.body.dataset.cardName || '';
  try {
    history.replaceState(
      null,
      '',
      `${STORE_MODE === 'leftovers' ? '/leftovers' : '/'}#card=${encodeURIComponent(document.body.dataset.card)}` +
        (name ? `&n=${encodeURIComponent(name)}` : '')
    );
  } catch { /* history unavailable; the page still works */ }
}

// Every live card (the cart needs all of them, whichever page they were added on)...
let products = [];
// ...and just the ones this page shows: main-shop cards, or claim sale leftovers.
let catalog = [];
let settings = { mailing: 0, minimum: 0, telegram: '', paynow: '' };
let tradeShows = [];
// Shows buyers can still pick for self-collect (it closes at 11:59pm the night before each show).
const collectShows = () => tradeShows.filter((s) => s.collectOpen !== false);
let cart = new Map(loadCart()); // id -> quantity
let appliedPromo = null; // { code, discount } — cleared whenever the cart contents change

const CONDITION_NAMES = { NM: 'Near Mint', LP: 'Lightly Played', MP: 'Moderately Played', HP: 'Heavily Played' };
// One line per grade: the Condition Guide and every Quick View read these.
const CONDITION_NOTES = {
  NM: 'Pack fresh, no visible wear',
  LP: 'Minor edge or surface wear',
  MP: 'Noticeable whitening or scuffs',
  HP: 'Heavy wear, creasing possible',
};

// Shop facts quoted in the help panels, the order confirmation and Order Tracking.
const MAIL_DAYS = '2–3 working days'; // how soon a paid order is mailed

const PRICE_RANGES = [
  { value: 'u5', label: 'Under $5', min: 0, max: 5 },
  { value: '5-20', label: '$5 to $20', min: 5, max: 20 },
  { value: '20-50', label: '$20 to $50', min: 20, max: 50 },
  { value: '50+', label: '$50 and up', min: 50, max: Infinity },
];
const inPriceRange = (price, value) => {
  const r = PRICE_RANGES.find((x) => x.value === value);
  return !r || (price >= r.min && price < r.max);
};

const PAGE_SIZE = 24;
let currentPage = 1;

/**
 * English-set eras, oldest first, sets within each era in release order.
 * Matches the official set names used by the Pokémon TCG API (what "Add by Set"
 * writes into each product's `set` field). Anything not found here — a typo, a
 * hand-entered set, a promo — just falls into a trailing "Other Sets" group
 * instead of being dropped, so browsing never silently loses a card.
 */
const SET_ERAS = [
  { label: 'Base Era', sets: ['Base', 'Jungle', 'Fossil', 'Base Set 2', 'Team Rocket', 'Wizards Black Star Promos'] },
  { label: 'Gym Series', sets: ['Gym Heroes', 'Gym Challenge'] },
  { label: 'Neo Series', sets: ['Neo Genesis', 'Neo Discovery', 'Neo Revelation', 'Neo Destiny'] },
  { label: 'Legendary Collection', sets: ['Legendary Collection'] },
  { label: 'e-Card Series', sets: ['Expedition Base Set', 'Aquapolis', 'Skyridge'] },
  {
    label: 'EX Series',
    sets: [
      'EX Ruby & Sapphire', 'EX Sandstorm', 'EX Dragon', 'EX Team Magma vs Team Aqua',
      'EX Hidden Legends', 'EX FireRed & LeafGreen', 'EX Team Rocket Returns', 'EX Deoxys',
      'EX Emerald', 'EX Unseen Forces', 'EX Delta Species', 'EX Legend Maker',
      'EX Holon Phantoms', 'EX Crystal Guardians', 'EX Dragon Frontiers', 'EX Power Keepers',
      'Nintendo Black Star Promos',
    ],
  },
  {
    label: 'Diamond & Pearl Series',
    sets: [
      'Diamond & Pearl', 'Mysterious Treasures', 'Secret Wonders', 'Great Encounters',
      'Majestic Dawn', 'Legends Awakened', 'Stormfront', 'DP Black Star Promos',
    ],
  },
  { label: 'Platinum Series', sets: ['Platinum', 'Rising Rivals', 'Supreme Victors', 'Arceus'] },
  {
    label: 'HeartGold & SoulSilver Series',
    sets: [
      'HeartGold & SoulSilver', 'HS—Unleashed', 'HS—Undaunted', 'HS—Triumphant', 'Call of Legends',
      'HGSS Black Star Promos',
    ],
  },
  {
    label: 'Black & White Series',
    sets: [
      'Black & White', 'Emerging Powers', 'Noble Victories', 'Next Destinies', 'Dark Explorers',
      'Dragons Exalted', 'Boundaries Crossed', 'Plasma Storm', 'Plasma Freeze', 'Plasma Blast',
      'Legendary Treasures', 'BW Black Star Promos',
    ],
  },
  {
    label: 'XY Series',
    sets: [
      'XY', 'Flashfire', 'Furious Fists', 'Phantom Forces', 'Primal Clash', 'Roaring Skies',
      'Ancient Origins', 'BREAKthrough', 'BREAKpoint', 'Generations', 'Fates Collide',
      'Steam Siege', 'Evolutions', 'XY Black Star Promos',
    ],
  },
  {
    label: 'Sun & Moon Series',
    sets: [
      'Sun & Moon', 'Guardians Rising', 'Burning Shadows', 'Shining Legends', 'Crimson Invasion',
      'Ultra Prism', 'Forbidden Light', 'Celestial Storm', 'Dragon Majesty', 'Lost Thunder',
      'Team Up', 'Detective Pikachu', 'Unbroken Bonds', 'Unified Minds', 'Hidden Fates',
      'Cosmic Eclipse', 'SM Black Star Promos',
    ],
  },
  {
    label: 'Sword & Shield Series',
    sets: [
      'Sword & Shield', 'Rebel Clash', 'Darkness Ablaze', "Champion's Path", 'Vivid Voltage',
      'Shining Fates', 'Battle Styles', 'Chilling Reign', 'Evolving Skies', 'Celebrations',
      'Fusion Strike', 'Brilliant Stars', 'Astral Radiance', 'Pokémon GO', 'Lost Origin',
      'Silver Tempest', 'Crown Zenith', 'SWSH Black Star Promos',
    ],
  },
  {
    label: 'Scarlet & Violet Series',
    sets: [
      'Scarlet & Violet', 'Paldea Evolved', 'Obsidian Flames', '151', 'Paradox Rift',
      'Paldean Fates', 'Temporal Forces', 'Twilight Masquerade', 'Shrouded Fable',
      'Stellar Crown', 'Surging Sparks', 'Prismatic Evolutions', 'Journey Together',
      'Destined Rivals', 'Black Bolt', 'White Flare', 'Scarlet & Violet Black Star Promos',
    ],
  },
  {
    label: 'Mega Evolution Series',
    sets: ['Mega Evolution', 'Phantasmal Flames', 'Ascended Heroes', 'Perfect Order', 'Mega Evolution Black Star Promos'],
  },
];
// Era position of each set, for the "Set & card number" sort.
const SET_ERA_INDEX = new Map();
SET_ERAS.forEach((era, e) => era.sets.forEach((name, i) => SET_ERA_INDEX.set(name, e * 1000 + i)));

// Wizards of the Coast era sets. Their reference pictures are often 1st Edition scans,
// so any copy not listed as 1st Edition is labelled Unlimited for buyers.
const WOTC_SETS = new Set([
  ...SET_ERAS.slice(0, 5).flatMap((era) => era.sets),
  'Southern Islands',
  'Wizards Black Star Promos',
]);
const isUnlimitedWotc = (p) => WOTC_SETS.has(p.set) && p.variant !== '1st Edition';

const SET_ERA_LOOKUP = new Map();
SET_ERAS.forEach((era) => era.sets.forEach((name, i) => SET_ERA_LOOKUP.set(name, { era, order: i })));

/** Groups the sets actually in stock by era, in release order; unknown sets land in "Other Sets". */
function groupSetsByEra(sets) {
  const present = new Set(sets);
  const groups = SET_ERAS.map((era) => ({
    label: era.label,
    sets: era.sets.filter((s) => present.has(s)),
  })).filter((g) => g.sets.length);

  const other = sets.filter((s) => !SET_ERA_LOOKUP.has(s)).sort();
  if (other.length) groups.push({ label: 'Other Sets', sets: other });

  return groups;
}

/* ------------------------------------------------------------- helpers --- */

function money(n) {
  return '$' + Number(n || 0).toFixed(2);
}

/** "$2" for whole dollars, "$2.50" otherwise: for rules like "$2 for every $50". */
function moneyShort(n) {
  const v = Number(n || 0);
  return Number.isInteger(v) ? '$' + v : money(v);
}

/** Everything rendered into innerHTML goes through this first. */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function slug(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

/** The condition as a colour-coded tag (NM green, LP teal, MP gold, HP red), with the
    full grade name on hover. Same markup in the grid, Quick View, cart and Just Added. */
function condTagHtml(condition) {
  const c = String(condition || '');
  if (!c) return '';
  const known = Object.prototype.hasOwnProperty.call(CONDITION_NAMES, c);
  return `<span class="tag${known ? ' cond-' + c.toLowerCase() : ''}"${known ? ` title="${esc(CONDITION_NAMES[c])}"` : ''}>${esc(c)}</span>`;
}

/** "Last one", "Only 2 left" or "8 in stock", plus how urgent it is ('low', 'few' or ''). */
function stockLabel(p) {
  const n = Number(p.qty) || 0;
  if (n <= 1) return { text: 'Last one', level: 'low' };
  if (n <= 3) return { text: `Only ${n} left`, level: 'few' };
  return { text: `${n} in stock`, level: '' };
}

/** Claim sale leftovers are always single copies, so a stock line there says nothing. */
const showsStock = (p) => p.channel !== 'claim';

const REDUCED_MOTION = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

/** 'smooth', unless the shopper has asked their device to reduce motion. */
function scrollBehavior() {
  return REDUCED_MOTION && REDUCED_MOTION.matches ? 'auto' : 'smooth';
}

// "base1/4" from a Pokémon TCG API scan URL; the server re-serves those as small WebPs.
const TCG_SCAN = /^https:\/\/images\.pokemontcg\.io\/([a-z0-9.-]+\/[A-Za-z0-9_-]+?)(?:_hires)?\.png$/;

/** The small version of a card image, for anywhere it's shown at thumbnail size.
    Pokémon TCG API scans come from our own /cimg/ as a ~20 KB WebP; new uploads get a
    "-thumb" copy written beside them. Anything else is used as-is. */
function thumb(url) {
  const u = String(url || '');
  const tcg = TCG_SCAN.exec(u);
  if (tcg) return `/cimg/t/${tcg[1]}.webp`;
  const upload = /^(\/uploads\/[^?#]+?)(\.[A-Za-z0-9]+)$/.exec(u);
  if (upload && !/-thumb$/.test(upload[1])) return upload[1] + '-thumb' + upload[2];
  return u;
}

/** True for a picture the seller uploaded (a photo of the actual card), false for a
    stock reference image such as a Pokémon TCG API scan. */
function isActualPhoto(url) {
  return /^(https?:\/\/[^/]+)?\/uploads\//i.test(String(url || ''));
}

/** src (and fallback) attributes for a thumbnail <img>: the thumbnail first, then the
    full image (older uploads have no thumbnail), then the logo. */
function thumbAttrs(url) {
  const tcg = TCG_SCAN.exec(String(url || ''));
  // If our WebP can't be had, the API's own small PNG.
  const full = tcg ? `https://images.pokemontcg.io/${tcg[1]}.png` : url || LOGO;
  const small = url ? thumb(url) : LOGO;
  return small === full
    ? `src="${esc(full)}" onerror="this.onerror=null;this.src='${LOGO}'"`
    : `src="${esc(small)}" data-full="${esc(full)}" onerror="thumbFailed(this)"`;
}

/** src (and fallbacks) for a big card picture: our ~60 KB WebP of a Pokémon TCG API scan,
    then the API's own PNG, then the logo. */
function largeAttrs(url) {
  const tcg = TCG_SCAN.exec(String(url || ''));
  if (!tcg) return `src="${esc(url || LOGO)}" onerror="this.onerror=null;this.src='${LOGO}'"`;
  return `src="/cimg/l/${esc(tcg[1])}.webp" data-full="${esc(url)}" onerror="thumbFailed(this)"`;
}

// Global on purpose: called by name from the inline onerror that thumbAttrs() writes.
function thumbFailed(img) {
  const full = img.getAttribute('data-full');
  if (full) {
    img.removeAttribute('data-full');
    img.src = full;
  } else {
    img.onerror = null;
    img.src = LOGO;
  }
}

/** Cached images fire onload too, so without this every re-render fades them in again. */
function markLoadedImages(root) {
  root.querySelectorAll('img').forEach((img) => {
    if (img.complete && img.naturalWidth) img.classList.add('loaded');
  });
}

/** Lowercase with accents stripped, so "pokemon" finds "Pokémon". */
function foldText(s) {
  return String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
}

const searchHayCache = new WeakMap();
/** Everything a search can match on for one card, folded once per product object. */
function searchHay(p) {
  let hay = searchHayCache.get(p);
  if (hay === undefined) {
    hay = foldText([p.name, p.set, p.number, p.artist, p.variant, p.condition].filter(Boolean).join(' '));
    searchHayCache.set(p, hay);
  }
  return hay;
}

function toast(msg, isError) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('error', Boolean(isError));
  t.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => t.classList.remove('show'), isError ? 4200 : 2000);
}

/** Returns [[id, qty], ...] pairs. Falls back to the pre-quantity cart (a plain array
    of ids) and migrates each to qty 1, so upgrading this file doesn't wipe carts that
    were saved before quantities existed. */
function loadCart() {
  try {
    const raw = JSON.parse(localStorage.getItem(CART_KEY) || 'null');
    if (Array.isArray(raw)) {
      return raw
        .filter((e) => e && typeof e.id === 'string' && Number.isInteger(e.qty) && e.qty > 0)
        .map((e) => [e.id, e.qty]);
    }
    const old = JSON.parse(localStorage.getItem(CART_KEY_LEGACY) || '[]');
    return Array.isArray(old) ? old.filter((id) => typeof id === 'string').map((id) => [id, 1]) : [];
  } catch {
    return [];
  }
}

function saveCart() {
  try {
    localStorage.setItem(CART_KEY, JSON.stringify([...cart].map(([id, qty]) => ({ id, qty }))));
  } catch { /* private browsing, ignore */ }
}

async function api(url, options) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/** The shopper's own saved JSON blobs (last order, checkout details); null when absent. */
function readStored(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null');
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function writeStored(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch { /* private browsing, ignore */ }
}

/* ----------------------------------------------------- telegram arrival --- */

// Links from our Telegram channel and bot carry ?src=tg. The visit is counted once
// (Admin → Analytics), remembered for a week so an order placed later still counts as
// coming from Telegram, and the tag is taken out of the address bar so shared links
// stay clean.
const SOURCE_KEY = 'ctcg_source';
const SOURCE_DAYS = 7;
(function noteTelegramArrival() {
  const params = new URLSearchParams(location.search);
  if (params.get('src') !== 'tg') return;
  params.delete('src');
  const rest = params.toString();
  history.replaceState(history.state, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
  writeStored(SOURCE_KEY, { source: 'telegram', at: Date.now() });
  fetch('/api/arrival', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ src: 'tg' }),
    keepalive: true,
  }).catch(() => {});
})();

/** 'telegram' when this shopper came from a Telegram link in the last week, else ''. */
function orderSource() {
  const v = readStored(SOURCE_KEY);
  return v && v.source === 'telegram' && Date.now() - Number(v.at) < SOURCE_DAYS * 864e5 ? 'telegram' : '';
}

/** "Join 1,240 collectors" when the channel's size is known, else a plain invite. */
function channelJoinLabel() {
  const n = Number(settings.channelMembers) || 0;
  return n >= 50 ? `Join ${n.toLocaleString('en-US')} collectors on Telegram` : 'Join us on Telegram';
}

/** A one-tap invite to the main channel, or '' when none is set. `where` tunes the pitch. */
function channelJoinHtml(where) {
  const url = telegramUrl(settings.telegram);
  if (!url || STORE_MODE === 'leftovers') return '';
  const pitch = where === 'empty' ? "New cards land on Telegram first. We'll post it there when it comes in." : 'New cards drop on our Telegram channel first.';
  return `<a class="tg-join" href="${esc(url)}" target="_blank" rel="noopener">
      <span class="tg-join-ico" aria-hidden="true"><svg class="i i-sm" viewBox="0 0 24 24"><path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/></svg></span>
      <span class="tg-join-text"><b>${esc(channelJoinLabel())}</b><span>${esc(pitch)}</span></span>
      <span class="tg-join-cta">Join</span>
    </a>`;
}

/** The card id in a shared "#card=<id>" link, or ''. */
function cardIdFromHash() {
  const match = /^#card=([^&]+)/.exec(location.hash);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return '';
  }
}

/** The card's name from a "#card=<id>&n=<name>" link, or ''. Lets a link to a card that
    has since sold search for other copies instead of landing nowhere. */
function cardNameFromHash() {
  const match = /^#card=[^&]*&(?:[^&]*&)*n=([^&]*)/.exec(location.hash);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1].replace(/\+/g, ' ')).trim().slice(0, 80);
  } catch {
    return '';
  }
}

/* ------------------------------------------------------ filters in the URL --- */

// The catalogue's search, filters, sort and page live in the address bar
// (/?set=Base&cond=NM&page=2), so a link or a refresh shows the same cards, and
// Back steps through set and page changes.
const URL_KEYS = ['q', 'set', 'cond', 'variant', 'price', 'sale', 'sort', 'page'];
const SORTS = ['new', 'set', 'az', 'asc', 'desc'];
// False until the shopper picks a sort themselves; until then a chosen set shows in
// card-number order and everything else newest first.
let sortChosen = false;
// "<set>\n<page>" as last written, so a change to either adds a history entry.
let lastUrlKey = null;

function autoSort() {
  return $('#storeSet').value ? 'set' : 'new';
}

/** The query string the current filters describe (defaults left out). Parameters that
    aren't ours, such as utm_source, are kept. */
function filtersQuery() {
  const params = new URLSearchParams();
  const add = (key, value) => {
    if (value) params.set(key, value);
  };
  add('q', $('#storeSearch').value.trim());
  add('set', $('#storeSet').value);
  add('cond', $('#storeCondition').value);
  add('variant', $('#storeVariant').value);
  add('price', $('#storePriceRange').value);
  add('sale', $('#storeSale').value);
  if ($('#storePrice').value !== autoSort()) add('sort', $('#storePrice').value);
  if (currentPage > 1) add('page', String(currentPage));
  new URLSearchParams(location.search).forEach((value, key) => {
    if (!URL_KEYS.includes(key)) params.append(key, value);
  });
  const s = params.toString();
  return s ? '?' + s : '';
}

/** Puts the filters in the address bar. A new set or page adds a history entry (so Back
    goes to the previous one); anything else replaces the current entry. */
function writeFiltersToUrl(replaceOnly) {
  const search = filtersQuery();
  const key = `${$('#storeSet').value}\n${currentPage}`;
  const prevKey = lastUrlKey;
  lastUrlKey = key;
  if (search === location.search) return;
  // Keep a "#card=" link and the Telegram login's hash; drop a stale "#faq" or "#track"
  // once the first load has acted on it.
  const keepHash = firstLoad || /^#card=|tgAuthResult=/.test(location.hash);
  const url = location.pathname + search + (keepHash ? location.hash : '');
  try {
    if (!replaceOnly && prevKey !== null && prevKey !== key) history.pushState(null, '', url);
    else history.replaceState(history.state, '', url);
  } catch { /* history unavailable (sandboxed frame); filtering still works */ }
}

/** Sets the filters from the address bar. Values that don't match anything here are
    ignored. Returns { any: the link carried filters, missingSet: a ?set= with no cards }. */
function applyFiltersFromUrl() {
  const params = new URLSearchParams(location.search);
  const get = (key) => (params.get(key) || '').trim();
  const pick = (id, value, allowed) => {
    $('#' + id).value = allowed.includes(value) ? value : '';
  };

  const q = get('q').slice(0, 100);
  $('#storeSearch').value = q;
  $('#heroSearch').value = q;
  pick('storeCondition', get('cond'), FACET_OPTIONS.storeCondition);
  pick('storeVariant', get('variant'), FACET_OPTIONS.storeVariant);
  pick('storePriceRange', get('price'), PRICE_RANGES.map((r) => r.value));

  const set = get('set');
  const setInStock = Boolean(set) && catalog.some((p) => p.set === set);
  $('#storeSet').value = setInStock ? set : '';

  const sale = get('sale');
  const saleSelect = $('#storeSale');
  if (sale && catalog.some((p) => p.claimSale === sale)) {
    // The sale options are built with the facets; add this one so the select can hold it.
    if (!Array.from(saleSelect.options).some((o) => o.value === sale)) saleSelect.add(new Option(sale, sale));
    saleSelect.value = sale;
  } else {
    saleSelect.value = '';
  }

  const sort = get('sort');
  sortChosen = SORTS.includes(sort);
  $('#storePrice').value = sortChosen ? sort : autoSort();

  const page = parseInt(get('page'), 10);
  currentPage = page > 0 ? page : 1;
  lastUrlKey = `${$('#storeSet').value}\n${currentPage}`;

  return { any: URL_KEYS.some((k) => get(k)), missingSet: set && !setInStock ? set : '' };
}

/* -------------------------------------------------------------- loading --- */

// Things only the first successful load does: filters from the URL or a "#card=" link.
let firstLoad = true;

/** `prefetched`: [products, settings] already fetched (a background stock refresh). */
async function load(prefetched) {
  try {
    const [productData, settingData] = prefetched || await Promise.all([
      api('/api/products'),
      api('/api/settings'),
    ]);
    lastStockSig = stockSignature(productData);
    lastStockAt = Date.now();
    products = productData;
    catalog = products.filter((p) => (p.channel === 'claim') === (STORE_MODE === 'leftovers'));
    settings = settingData;

    // Drop anything that sold out, and lower any line that now exceeds current stock,
    // while this tab was idle.
    const live = new Map(products.map((p) => [p.id, p.qty]));
    let dropped = 0;
    let reduced = 0;
    for (const [id, qty] of [...cart]) {
      const stock = live.get(id);
      if (stock === undefined) {
        cart.delete(id);
        dropped++;
      } else if (qty > stock) {
        cart.set(id, stock);
        reduced++;
      }
    }
    if (dropped || reduced) {
      saveCart();
      const parts = [];
      if (dropped) parts.push(`${dropped} card${dropped === 1 ? ' was' : 's were'} sold and removed from your cart`);
      if (reduced) parts.push(`${reduced} card${reduced === 1 ? "'s quantity was" : "s' quantities were"} lowered to match stock`);
      // Same rule as commitCartChange(): a changed cart invalidates an applied code.
      if (appliedPromo) {
        clearPromo();
        parts.push('the promo code was removed, so please re-apply it');
      }
      toast(parts.join('; ') + '.', true);
    }

    renderSetOptions();
    // A link with "?q=", "?set=" and friends (a search engine's site search box, a
    // Telegram post, a shared or refreshed page) starts with those filters.
    const fromUrl = firstLoad ? applyFiltersFromUrl() : { any: false, missingSet: '' };
    if (fromUrl.any) renderBrowseSetsList(browseSetGroups); // marks the linked set as current
    renderProducts();
    // Not just renderCart(): an open checkout's total and discount must follow the cart too.
    updateCheckoutTotals();
    renderHero();
    renderRecent();
    renderLeftoversPromo();
    wireTelegramLinks();
    if (STORE_MODE === 'main' && location.hash === '#latest') {
      history.replaceState(null, '', location.pathname + location.search);
      goToLatestDrop({ preventDefault() {} });
    } else if (firstLoad && cardIdFromHash()) {
      const sharedId = cardIdFromHash();
      if (products.some((p) => p.id === sharedId)) {
        openQuickView(sharedId, { fromHistory: true });
      } else {
        const name = cardNameFromHash();
        history.replaceState(null, '', location.pathname + location.search);
        if (name) {
          // Sold: look for other copies of the same card instead of a dead end.
          resetFilters();
          $('#storeSearch').value = name;
          $('#heroSearch').value = name;
          currentPage = 1;
          renderProducts();
          $('#catalogue').scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
          toast(`That card has sold, so here's what we have for “${name}”.`, true);
        } else {
          toast('That card has sold or is no longer listed.', true);
        }
      }
    } else if (firstLoad && location.hash === '#cart') {
      history.replaceState(null, '', location.pathname + location.search);
      $('#cartOpen').click();
    } else if (firstLoad && location.hash === '#track') {
      openTrackOrder();
    } else if (firstLoad && INFO_PAGES[location.hash.slice(1)]) {
      // "/#faq", "/#returns" and friends open that help panel, so other pages can link to it.
      openInfoPage(location.hash.slice(1));
    } else if (fromUrl.any) {
      $('#catalogue').scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
      if (fromUrl.missingSet) toast(`Nothing from ${fromUrl.missingSet} is in stock right now.`, true);
    }
    firstLoad = false;
  } catch (err) {
    // A network failure's message is just "Failed to fetch", which helps nobody.
    const detail = err instanceof TypeError ? '' : `<span class="small">${esc(err.message)}</span>`;
    $('#productGrid').innerHTML =
      `<div class="empty">We couldn't load the cards. Check your connection and try again.${detail}` +
      '<button class="btn" id="retryLoad" type="button" style="margin-top:14px">Try Again</button></div>';
    $('#retryLoad').onclick = () => {
      $('#productGrid').setAttribute('aria-busy', 'true');
      $('#productGrid').innerHTML = SKELETON_CARD.repeat(8);
      load();
    };
  }

  // Non-critical: a failed fetch here shouldn't block the catalogue from loading.
  try {
    tradeShows = await api('/api/trade-shows');
  } catch {
    tradeShows = [];
  }
  renderTradeShows();
  renderProof(await api('/api/reviews').catch(() => null));
}

/* ------------------------------------------------------------ rendering --- */

// A grey stand-in shaped like a product card, shown while the cards load.
const SKELETON_CARD =
  '<div class="skeleton"><span class="sk-img"></span><span class="sk-line"></span><span class="sk-line"></span>' +
  '<span class="sk-line sk-short"></span><span class="sk-buy"><span class="sk-line"></span><span class="sk-btn"></span></span></div>';

/** Live stock count in the hero, plus the "Just added" rail (main shop only). The count
    is listings, the same number the catalogue shows, plus total copies when they differ. */
function renderHero() {
  const listings = catalog.length;
  const copies = catalog.reduce((n, p) => n + (Number(p.qty) || 0), 0);
  const chip = $('#heroStock');
  if (chip && listings) {
    const cards = `${listings.toLocaleString()} card${listings === 1 ? '' : 's'}`;
    chip.textContent = STORE_MODE === 'leftovers'
      ? `${listings.toLocaleString()} leftover card${listings === 1 ? '' : 's'} available`
      : copies > listings
        ? `${cards} · ${copies.toLocaleString()} copies in stock`
        : `${cards} in stock`;
    chip.hidden = false;
  }

  const fresh = catalog
    .filter((p) => p.image)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 12);
  $('#newSection').classList.toggle('hidden', fresh.length < 4 || STORE_MODE === 'leftovers');
  $('#newRail').innerHTML = fresh.map(railCardHtml).join('');
  markLoadedImages($('#newRail'));
  $$('#newRail [data-rail-view]').forEach((b) => (b.onclick = () => openQuickView(b.dataset.railView)));
  renderHighlights();
  updateRailArrows();
}

/** Binder Highlights: the dearest cards from the shop and the claim sale leftovers together,
    so the best of the binder is near the top of the home page, not hidden on another page. */
const HIGHLIGHT_MIN_PRICE = 10;
function renderHighlights() {
  const section = $('#highlightsSection');
  if (!section) return;
  const best = STORE_MODE === 'leftovers' ? [] : products
    .filter((p) => p.image && Number(p.qty) > 0 && Number(p.price) >= HIGHLIGHT_MIN_PRICE)
    .sort((a, b) => Number(b.price) - Number(a.price) || new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 12);
  section.classList.toggle('hidden', best.length < 4);
  if (best.length < 4) return;
  const rail = $('#hlRail');
  rail.innerHTML = best.map((p) => railCardHtml(p, true)).join('');
  $('#hlSeeAll').hidden = !best.some((p) => p.channel === 'claim');
  markLoadedImages(rail);
  $$('#hlRail [data-rail-view]').forEach((b) => (b.onclick = () => openQuickView(b.dataset.railView)));
}

/** One card in a sideways rail. `full` adds the Holo / Reverse Holo and Leftover tags. */
function railCardHtml(p, full = false) {
  const tags = full
    ? [
        p.variant && p.variant !== 'Normal' ? `<span class="tag variant">${esc(p.variant)}</span>` : '',
        p.channel === 'claim' ? '<span class="tag claim-tag" title="Claim sale leftover">Leftover</span>' : condTagHtml(p.condition),
      ].join('')
    : condTagHtml(p.condition);
  return `<button type="button" class="new-card" data-rail-view="${esc(p.id)}">
        <span class="new-card-img"><img ${thumbAttrs(p.image)} alt="" loading="lazy" decoding="async" onload="this.classList.add('loaded')"></span>
        <span class="new-card-name">${esc(p.name)}</span>
        <span class="new-card-meta">${esc(p.set)}${full && p.number ? ' · ' + esc(p.number) : ''}</span>
        <span class="new-card-tags">${tags}</span>
        <span class="new-card-price">${money(p.price)}</span>
      </button>`;
}

/* ------------------------------------------------------ recently viewed --- */

// Ids of the cards this shopper opened, newest first. Kept only in this browser.
const RECENT_KEY = 'ctcg_recent_v1';
const RECENT_MAX = 16;

// Each entry is a small copy of the card (name, picture, price…), so the row can be drawn
// straight away on the next visit, before the cards load, instead of popping in later.
function recentCards() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(list)
      ? list.filter((c) => c && typeof c.id === 'string' && typeof c.name === 'string').slice(0, RECENT_MAX)
      : [];
  } catch {
    return [];
  }
}

function rememberViewed(p) {
  const snap = { id: p.id, name: p.name, set: p.set, image: p.image, price: p.price, condition: p.condition, channel: p.channel };
  writeStored(RECENT_KEY, [snap, ...recentCards().filter((c) => c.id !== p.id)].slice(0, RECENT_MAX));
  // Only refresh a row already on screen: making it appear mid-visit would shove the
  // cards below it down while the shopper is looking at them.
  if (!$('#recentSection').classList.contains('hidden')) renderRecent();
}

/** "Still Thinking About These?": viewed cards that are still for sale on this page.
    Before the cards have loaded it draws from the saved copies; after, from the live
    list, so sold cards drop out and prices are current. */
function renderRecent() {
  const loaded = catalog.length > 0;
  const byId = new Map(catalog.map((p) => [p.id, p]));
  const saved = recentCards().filter((c) => (c.channel === 'claim') === (STORE_MODE === 'leftovers'));
  const cards = loaded ? saved.map((c) => byId.get(c.id)).filter(Boolean) : saved;
  const section = $('#recentSection');
  // Shown once there are two, and only as the page opens, not while browsing.
  if (section.classList.contains('hidden') && (!firstLoad || cards.length < 2)) return;
  section.classList.toggle('hidden', cards.length < 1);
  $('#recentRail').innerHTML = cards.map(railCardHtml).join('');
  markLoadedImages($('#recentRail'));
  $$('#recentRail [data-rail-view]').forEach((b) => (b.onclick = () => openQuickView(b.dataset.railView)));
  updateRailArrows();
}

$('#recentClear').onclick = () => {
  writeStored(RECENT_KEY, []);
  $('#recentSection').classList.add('hidden');
  toast('Cleared your recently viewed cards.');
};

/* --------------------------------------------------- search suggestions --- */

// Typing in the big search box drops down matching sets and cards, with pictures and
// prices; Enter (or "See all") still runs the full search.
const suggestBox = $('#heroSuggest');
const heroInput = $('#heroSearch');
let suggestActive = -1;

function suggestItems() {
  return $$('#heroSuggest [role="option"]');
}

function closeSuggest() {
  suggestBox.classList.add('hidden');
  suggestBox.innerHTML = '';
  heroInput.setAttribute('aria-expanded', 'false');
  heroInput.removeAttribute('aria-activedescendant');
  suggestActive = -1;
}

function placeSuggest() {
  const r = $('#heroSearchForm').getBoundingClientRect();
  suggestBox.style.left = `${Math.round(r.left + window.scrollX)}px`;
  suggestBox.style.top = `${Math.round(r.bottom + window.scrollY + 10)}px`;
  suggestBox.style.width = `${Math.round(r.width)}px`;
}

function markSuggest(i) {
  const items = suggestItems();
  suggestActive = items.length ? (i + items.length) % items.length : -1;
  items.forEach((el, n) => el.setAttribute('aria-selected', String(n === suggestActive)));
  if (suggestActive >= 0) {
    heroInput.setAttribute('aria-activedescendant', items[suggestActive].id);
    items[suggestActive].scrollIntoView({ block: 'nearest' });
  } else {
    heroInput.removeAttribute('aria-activedescendant');
  }
}

function renderSuggest() {
  const raw = heroInput.value.trim();
  const q = foldText(raw);
  if (q.length < 2 || !catalog.length) return closeSuggest();
  const tokens = q.split(/\s+/).filter(Boolean);

  const sets = [...new Set(catalog.map((p) => p.set).filter(Boolean))]
    .filter((s) => tokens.every((t) => foldText(s).includes(t)))
    .map((s) => ({ s, n: catalog.filter((p) => p.set === s).length, starts: foldText(s).startsWith(q) }))
    .sort((a, b) => b.starts - a.starts || b.n - a.n)
    .slice(0, 2);

  const hits = catalog.filter((p) => tokens.every((t) => searchHay(p).includes(t)));
  // Matches on the other page (the leftovers from the shop, or the shop from the leftovers).
  const elsewhere = products.filter(
    (p) => (p.channel === 'claim') !== (STORE_MODE === 'leftovers') && tokens.every((t) => searchHay(p).includes(t))
  ).length;
  const elsewhereHref = `${STORE_MODE === 'leftovers' ? '/' : '/leftovers'}?q=${encodeURIComponent(raw)}`;
  const elsewhereName = STORE_MODE === 'leftovers' ? 'the main shop' : 'Claim Sale Leftovers';
  const elsewhereRow = (id) =>
    elsewhere
      ? `<a class="sg-item sg-other" role="option" id="sg${id}" aria-selected="false" data-sg-href="${esc(elsewhereHref)}" href="${esc(elsewhereHref)}">
          <span class="sg-ico">${STORE_MODE === 'leftovers' ? '🃏' : '🎁'}</span>
          <span class="sg-text"><b>${elsewhere.toLocaleString()} match${elsewhere === 1 ? '' : 'es'} in ${elsewhereName}</b><span>${STORE_MODE === 'leftovers' ? 'Our regular stock' : 'Unclaimed cards from our Telegram sales'}</span></span>
          <span class="sg-go" aria-hidden="true">&rarr;</span>
        </a>`
      : '';
  const rank = (p) => (foldText(p.name).startsWith(q) ? 0 : foldText(p.name).includes(tokens[0]) ? 1 : 2);
  const cards = hits
    .slice()
    .sort((a, b) => rank(a) - rank(b) || Number(b.price) - Number(a.price))
    .slice(0, 6);

  if (!sets.length && !cards.length) {
    suggestBox.innerHTML = elsewhere
      ? `<div class="sg-empty">Nothing here for “${esc(raw)}”, but we found some elsewhere:</div>${elsewhereRow(0)}`
      : `<div class="sg-empty">No cards match “${esc(raw)}” yet. Try a set name or a shorter word.</div>`;
    if (!elsewhere) noteSearchMiss(raw);
  } else {
    let n = 0;
    suggestBox.innerHTML =
      (sets.length ? '<div class="sg-head">Sets</div>' : '') +
      sets
        .map(
          ({ s, n: count }) => `<div class="sg-item sg-set" role="option" id="sg${n++}" aria-selected="false" data-sg-set="${esc(s)}">
            <span class="sg-ico">${setSymbolByName.get(s) ? `<img src="${esc(setSymbolByName.get(s))}" alt="" loading="lazy">` : '🗂️'}</span>
            <span class="sg-text"><b>${esc(s)}</b><span>${count.toLocaleString()} card${count === 1 ? '' : 's'}</span></span>
            <span class="sg-go" aria-hidden="true">&rarr;</span>
          </div>`
        )
        .join('') +
      (cards.length ? '<div class="sg-head">Cards</div>' : '') +
      cards
        .map(
          (p) => `<div class="sg-item" role="option" id="sg${n++}" aria-selected="false" data-sg-card="${esc(p.id)}">
            <span class="sg-thumb"><img ${thumbAttrs(p.image)} alt="" decoding="async"></span>
            <span class="sg-text"><b>${esc(p.name)}</b><span>${esc(p.set)}${p.variant && p.variant !== 'Normal' ? ` · ${esc(p.variant)}` : ''} · ${esc(p.condition)}</span></span>
            <span class="sg-price">${money(p.price)}</span>
          </div>`
        )
        .join('') +
      elsewhereRow(n++) +
      `<div class="sg-item sg-all" role="option" id="sg${n++}" aria-selected="false" data-sg-all>
        See all ${hits.length.toLocaleString()} result${hits.length === 1 ? '' : 's'} for “${esc(raw)}” &rarr;
      </div>`;
  }
  placeSuggest();
  suggestBox.classList.remove('hidden');
  heroInput.setAttribute('aria-expanded', 'true');
  suggestActive = -1;
}

function pickSuggest(el) {
  if (!el) return;
  if (el.hasAttribute('data-sg-href')) {
    location.href = el.dataset.sgHref;
  } else if (el.hasAttribute('data-sg-card')) {
    const id = el.dataset.sgCard;
    closeSuggest();
    heroInput.blur();
    openQuickView(id);
  } else if (el.hasAttribute('data-sg-set')) {
    const set = el.dataset.sgSet;
    closeSuggest();
    heroInput.blur();
    resetFilters();
    heroInput.value = '';
    $('#storeSet').value = set;
    clearTimeout(searchTimer);
    currentPage = 1;
    renderProducts();
    renderSetOptions();
    $('#catalogue').scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
  } else {
    closeSuggest();
    $('#heroSearchForm').requestSubmit();
  }
}

let suggestTimer = 0;
heroInput.addEventListener('input', () => {
  clearTimeout(suggestTimer);
  suggestTimer = setTimeout(renderSuggest, 90);
});
heroInput.addEventListener('focus', () => {
  // On phones the keyboard takes the bottom half, so lift the box to the top first,
  // leaving room for the suggestions under it.
  if (window.matchMedia('(max-width:760px)').matches) {
    const top = $('#heroSearchForm').getBoundingClientRect().top + window.scrollY - 76;
    if (Math.abs(window.scrollY - top) > 8) window.scrollTo({ top, behavior: scrollBehavior() });
  }
  if (heroInput.value.trim().length >= 2) renderSuggest();
});
heroInput.addEventListener('keydown', (e) => {
  const open = !suggestBox.classList.contains('hidden');
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!open) renderSuggest();
    e.preventDefault();
    markSuggest(suggestActive + (e.key === 'ArrowDown' ? 1 : -1));
  } else if (e.key === 'Enter' && open && suggestActive >= 0) {
    e.preventDefault();
    pickSuggest(suggestItems()[suggestActive]);
  } else if (e.key === 'Escape' && open) {
    e.stopPropagation();
    closeSuggest();
  }
});
// Tapping a suggestion mustn't blur the box first (that would close the list under the finger).
suggestBox.addEventListener('pointerdown', (e) => e.preventDefault());
suggestBox.addEventListener('click', (e) => {
  const el = e.target.closest('[role="option"]');
  if (el && el.hasAttribute('data-sg-href')) return; // a real link: let it navigate
  pickSuggest(el);
});
heroInput.addEventListener('blur', () => setTimeout(closeSuggest, 120));
window.addEventListener('resize', () => {
  if (!suggestBox.classList.contains('hidden')) placeSuggest();
});

// Cached so the search box below can re-filter without recomputing groups from
// `products` on every keystroke — refreshed each time renderSetOptions() runs.
let browseSetGroups = [];
// One symbol URL per set name, for the Browse Sets dropdown — first product carrying
// a given set wins, so a handful of older listings without one don't blank it out.
let setSymbolByName = new Map();

function renderSetOptions() {
  const sets = [...new Set(catalog.map((p) => p.set).filter(Boolean))];
  browseSetGroups = groupSetsByEra(sets);
  setSymbolByName = new Map();
  for (const p of catalog) {
    if (p.set && p.setSymbol && !setSymbolByName.has(p.set)) setSymbolByName.set(p.set, p.setSymbol);
  }
  const current = $('#storeSet').value;

  $('#storeSet').innerHTML =
    '<option value="">All sets</option>' +
    browseSetGroups
      .map(
        (g) =>
          `<optgroup label="${esc(g.label)}">${g.sets
            .map((s) => `<option${s === current ? ' selected' : ''}>${esc(s)}</option>`)
            .join('')}</optgroup>`
      )
      .join('');

  $('#browseSetsSearch').value = '';
  renderBrowseSetsList(browseSetGroups);
}

/** Renders (and rebinds) just the button list inside the Browse Sets dropdown, so the
    search box above it can filter without touching the rest of the panel. Browsing
    (no query) collapses each era behind a tap so a buyer isn't handed the full flat
    list at once; a search result is already narrow, so it stays a flat list. */
function renderBrowseSetsList(groups) {
  const current = $('#storeSet').value;
  const hasQuery = $('#browseSetsSearch').value.trim() !== '';

  const setButton = (s) => {
    const symbol = setSymbolByName.get(s);
    const icon = symbol ? `<img class="set-icon" src="${esc(symbol)}" alt="" loading="lazy">` : '';
    return `<button type="button" data-set="${esc(s)}"${s === current ? ' class="active" aria-current="true"' : ''}>${icon}${esc(s)}</button>`;
  };

  let body;
  if (hasQuery) {
    body =
      groups.map((g) => `<div class="menu-era">${esc(g.label)}</div>` + g.sets.map(setButton).join('')).join('') ||
      '<div class="menu-empty">No sets match.</div>';
  } else {
    const singleGroup = groups.length === 1;
    body =
      groups
        .map(
          (g) =>
            `<details class="menu-era-group" name="browseSetsEra"${singleGroup ? ' open' : ''}>` +
            `<summary>${esc(g.label)}</summary>` +
            `<div class="menu-era-sets">${g.sets.map(setButton).join('')}</div>` +
            `</details>`
        )
        .join('') || '<div class="menu-empty">No sets match.</div>';
  }

  $('#browseSetsList').innerHTML =
    (hasQuery ? '' : `<button type="button" data-set=""${current === '' ? ' class="active" aria-current="true"' : ''}>All Sets</button>`) + body;

  $$('#browseSetsList button[data-set]').forEach((btn) => {
    btn.onclick = () => {
      $('#storeSet').value = btn.dataset.set;
      currentPage = 1;
      renderProducts();
      renderSetOptions();
      closeBrowseSetsMenu();
      $('#catalogue').scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
    };
  });
}

$('#browseSetsSearch').addEventListener('input', () => {
  const q = $('#browseSetsSearch').value.trim().toLowerCase();
  if (!q) {
    renderBrowseSetsList(browseSetGroups);
    return;
  }
  const filtered = browseSetGroups
    .map((g) => ({ label: g.label, sets: g.sets.filter((s) => `${g.label} ${s}`.toLowerCase().includes(q)) }))
    .filter((g) => g.sets.length);
  renderBrowseSetsList(filtered);
});

const SHOW_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-08-16" -> { y, m, d } for compact date-badge formatting. */
function parseIsoDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  return { y, m, d };
}

function formatShowDate(startDate, endDate) {
  const start = parseIsoDate(startDate);
  const mon = SHOW_MONTHS[start.m - 1] || '';
  if (!endDate || endDate === startDate) return { mon, day: String(start.d) };

  const end = parseIsoDate(endDate);
  if (end.y === start.y && end.m === start.m) return { mon, day: `${start.d}–${end.d}` };
  return { mon, day: `${start.d}–${SHOW_MONTHS[end.m - 1] || ''} ${end.d}` };
}

const SHOW_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "Sat 14 – Sun 15 Nov 2026" (or a single day). Dates are calendar dates, no time zone. */
function showDayRange(startDate, endDate) {
  const dayOf = (iso) => {
    const { y, m, d } = parseIsoDate(iso);
    return { y, m, d, wd: SHOW_DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] };
  };
  const a = dayOf(startDate);
  if (!endDate || endDate === startDate) return `${a.wd} ${a.d} ${SHOW_MONTHS[a.m - 1]} ${a.y}`;
  const b = dayOf(endDate);
  const sameMonth = a.y === b.y && a.m === b.m;
  return `${a.wd} ${a.d}${sameMonth ? '' : ' ' + SHOW_MONTHS[a.m - 1]} – ${b.wd} ${b.d} ${SHOW_MONTHS[b.m - 1]} ${b.y}`;
}

/** Self-Collect at checkout: offered only while an event is coming up, at one of them. */
function syncPickupEvents() {
  const shows = collectShows();
  const select = $('#buyerPickupEvent');
  const chosen = select.value;
  select.innerHTML =
    (shows.length > 1 ? '<option value="">Choose an event</option>' : '') +
    shows
      .map((s) => `<option value="${esc(s.id)}">${esc([s.venue, showDayRange(s.startDate, s.endDate), s.tableNo && 'Table ' + s.tableNo].filter(Boolean).join(' · '))}</option>`)
      .join('');
  if (shows.some((s) => s.id === chosen)) select.value = chosen;
  syncPickupDeadline();
  select.onchange = syncPickupDeadline;
  $('#deliveryPickupOpt').classList.toggle('hidden', !shows.length);
  $('#showsCollect').classList.toggle('hidden', !shows.length);
  if (!shows.length && $('#buyerDelivery').value === 'Self-Pickup') {
    $('#buyerDelivery').value = 'Tracked Mailing';
    syncDeliveryFields();
  }
}

/** Under "Collect at": when self-collect for the chosen show closes. */
function syncPickupDeadline() {
  const hint = $('#pickupDeadline');
  if (!hint) return;
  const s = collectShows().find((x) => x.id === $('#buyerPickupEvent').value);
  hint.textContent = s && s.collectCloses ? `Self-collect for this show closes at ${s.collectCloses}.` : 'Self-collect closes at 11:59pm the night before each show.';
}

function renderTradeShows() {
  syncPickupEvents();
  const section = $('#showsSection');
  if (!tradeShows.length) {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');

  // Today in Singapore, as YYYY-MM-DD, to flag the show that's on now.
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const pin = '<svg class="i i-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0z"/><circle cx="12" cy="10" r="3"/></svg>';
  const cal = '<svg class="i i-sm" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>';
  const table = '<svg class="i i-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9h18M5 9v11M19 9v11M3 5h18v4H3z"/></svg>';

  $('#showsRow').innerHTML = tradeShows
    .map((s, i) => {
      const { mon, day } = formatShowDate(s.startDate, s.endDate);
      const live = s.startDate <= today && (s.endDate || s.startDate) >= today;
      const badge = live ? '<span class="show-badge live">Happening Now</span>' : i === 0 ? '<span class="show-badge">Next Up</span>' : '';
      const maps = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent([s.location, 'Singapore'].filter(Boolean).join(', '))}`;
      return `
      <article class="show-card${live ? ' is-live' : ''}">
        <div class="show-date" aria-hidden="true"><span class="mon">${esc(mon)}</span><span class="day">${esc(day)}</span></div>
        <div class="show-body">
          <h3><span class="name">${esc(s.venue)}</span>${badge}</h3>
          <ul class="show-facts">
            <li>${cal}${esc(showDayRange(s.startDate, s.endDate))}</li>
            ${s.location ? `<li>${pin}${esc(s.location)}</li>` : ''}
            ${s.tableNo ? `<li>${table}<b>${esc(s.tableNo)}</b></li>` : ''}
          </ul>
        </div>
        ${s.location ? `<a class="show-link" href="${esc(maps)}" target="_blank" rel="noopener">Directions &rarr;</a>` : ''}
      </article>`;
    })
    .join('');
}

// Totals only appear once they're big enough to reassure rather than undersell.
const PROOF_MIN_ORDERS = 10;

/** The "orders sent · cards sold" strip and the "What Buyers Say" reviews. */
function renderProof(data) {
  const reviews = (data && data.reviews) || [];
  const stars = (n) => '★'.repeat(n) + '<i>' + '★'.repeat(5 - n) + '</i>';

  const facts = [];
  if (data && data.ordersShipped >= PROOF_MIN_ORDERS) {
    facts.push(`<span><i aria-hidden="true">📦</i><b>${data.ordersShipped.toLocaleString()}</b> orders shipped</span>`);
    if (data.cardsSold) facts.push(`<span><i aria-hidden="true">🃏</i><b>${data.cardsSold.toLocaleString()}</b> cards sold</span>`);
  }
  if (reviews.length) {
    const avg = reviews.reduce((n, r) => n + r.rating, 0) / reviews.length;
    facts.push(`<a href="#reviewsSection"><b class="proof-stars">★ ${avg.toFixed(1)}</b> from ${reviews.length} buyer review${reviews.length === 1 ? '' : 's'}</a>`);
  }
  const strip = $('#proofStrip');
  strip.innerHTML = facts.join('<span class="proof-dot" aria-hidden="true">·</span>');
  strip.classList.toggle('hidden', !facts.length || STORE_MODE === 'leftovers');

  $('#reviewsSection').classList.toggle('hidden', !reviews.length);
  $('#reviewsRow').innerHTML = reviews
    .map(
      (r) => `<figure class="review-card">
        <div class="review-stars" aria-label="${r.rating} out of 5 stars">${stars(r.rating)}</div>
        <blockquote>${esc(r.body)}</blockquote>
        <figcaption>${esc(r.name)}</figcaption>
      </figure>`
    )
    .join('');
}

/** Shared +/- control used on grid cards, quick view, and the cart drawer — one markup
    source so the three don't drift out of sync. Only used when there's actually a
    range to adjust (stock >= 2) — see inCartHtml() for the single-copy case, where a
    stepper with a permanently-maxed "+" would just be confusing. */
function stepperHtml(id, cartQty, stock) {
  return `<div class="qty-stepper" data-stepper="${esc(id)}">
      <button type="button" class="qty-btn" data-step="-1" aria-label="Decrease quantity">&minus;</button>
      <span class="qty-value">${cartQty}</span>
      <button type="button" class="qty-btn" data-step="1" aria-label="Increase quantity"${cartQty >= stock ? ' disabled' : ''}>+</button>
    </div>`;
}

/** A listing with only 1 in stock can never go above qty 1, so there's nothing to
    step: an "In Cart" label instead, with its own small remove button, so tapping the
    label to check on a card can't quietly take it out of the cart. */
function inCartHtml(id, name) {
  return `<div class="in-cart">
      <span class="in-cart-label"><svg class="i i-xs" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 5 5L20 7"/></svg>In Cart</span>
      <button type="button" class="in-cart-remove" data-remove="${esc(id)}" aria-label="Remove ${esc(name || 'this card')} from cart" title="Remove from cart">&times;</button>
    </div>`;
}

/** Picks between the two above based on whether stepping actually means anything. */
function cartControlHtml(id, cartQty, stock, name) {
  return stock <= 1 ? inCartHtml(id, name) : stepperHtml(id, cartQty, stock);
}

/** Binds every stepper's +/- buttons within `root` (a freshly-rendered container). */
function wireQtySteppers(root) {
  root.querySelectorAll('[data-step]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      const id = b.closest('[data-stepper]').dataset.stepper;
      (b.dataset.step === '1' ? incrementQty : decrementQty)(id);
    };
  });
}

/** Price plus the Add button or cart control: the part of a grid card a cart change touches. */
function productBuyHtml(p) {
  const cartQty = cart.get(p.id) || 0;
  return `<span class="price">${money(p.price)}</span>
            ${
              cartQty > 0
                ? cartControlHtml(p.id, cartQty, p.qty, p.name)
                : `<button class="add" data-add="${esc(p.id)}" aria-label="Add ${esc(p.name)} to cart">
                     <svg class="i i-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg><span class="add-word">Add</span>
                   </button>`
            }`;
}

/** Binds the Add / "In Cart" remove / stepper buttons within `root`. They stop propagation so
    the click doesn't also reach the card and open the quick view. */
function wireProductBuy(root) {
  root.querySelectorAll('[data-add]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      addToCart(b.dataset.add);
    };
  });
  root.querySelectorAll('[data-remove]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      removeFromCart(b.dataset.remove);
    };
  });
  wireQtySteppers(root);
}

/** After a cart change, swaps just the buy area of each card whose cart quantity changed,
    instead of rebuilding the grid, so images don't blink and keyboard focus survives. */
function refreshGridCartControls() {
  const byId = new Map(products.map((p) => [p.id, p]));
  $$('#productGrid .product-buy[data-cart-qty]').forEach((buy) => {
    const card = buy.closest('[data-view]');
    const p = card && byId.get(card.dataset.view);
    if (!p) return;
    const qty = String(cart.get(p.id) || 0);
    if (buy.dataset.cartQty === qty) return;

    const active = document.activeElement;
    const hadFocus = buy.contains(active);
    const step = hadFocus ? active.getAttribute('data-step') : null;
    buy.innerHTML = productBuyHtml(p);
    buy.dataset.cartQty = qty;
    wireProductBuy(buy);
    if (hadFocus) {
      const next =
        (step && buy.querySelector(`[data-step="${step}"]:not([disabled])`)) || buy.querySelector('button:not([disabled])');
      if (next) next.focus();
    }
  });
}

/** The catalogue filters as currently set (the hidden selects are the source of truth). */
function readFilters() {
  return {
    tokens: foldText($('#storeSearch').value.trim()).split(/\s+/).filter(Boolean),
    set: $('#storeSet').value,
    condition: $('#storeCondition').value,
    variant: $('#storeVariant').value,
    priceRange: $('#storePriceRange').value,
    sale: $('#storeSale').value,
  };
}

/** Whether `p` passes every active filter. `skip` (a filter's select id) leaves that one
    out, so each facet can count what tapping its options would actually return. Search
    needs every word to appear somewhere, in any order ("base charizard"). */
function passesFilters(p, f, skip) {
  return (
    (!f.tokens.length || f.tokens.every((t) => searchHay(p).includes(t))) &&
    (skip === 'storeSet' || !f.set || p.set === f.set) &&
    (skip === 'storeCondition' || !f.condition || p.condition === f.condition) &&
    (skip === 'storeVariant' || !f.variant || p.variant === f.variant) &&
    (skip === 'storePriceRange' || inPriceRange(Number(p.price), f.priceRange)) &&
    (skip === 'storeSale' || !f.sale || p.claimSale === f.sale)
  );
}

const byName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''));

/** Release order: era, then the set's place in it (sets we don't know go last, A–Z),
    then card number with "4" before "10", then name. */
function compareSetNumber(a, b) {
  const ia = SET_ERA_INDEX.has(a.set) ? SET_ERA_INDEX.get(a.set) : Infinity;
  const ib = SET_ERA_INDEX.has(b.set) ? SET_ERA_INDEX.get(b.set) : Infinity;
  if (ia !== ib) return ia < ib ? -1 : 1;
  if (a.set !== b.set) return String(a.set || '').localeCompare(String(b.set || ''));
  const na = String(a.number || '');
  const nb = String(b.number || '');
  if (!na !== !nb) return na ? -1 : 1; // cards without a number after the numbered ones
  return na.localeCompare(nb, undefined, { numeric: true, sensitivity: 'base' }) || byName(a, b);
}

/** `replaceUrl`: showing a URL that's already in the address bar (Back/Forward), so
    don't add a history entry for it. */
function renderProducts(replaceUrl) {
  // Until the shopper picks a sort: card-number order inside a set, newest first otherwise.
  if (!sortChosen) $('#storePrice').value = autoSort();
  const sort = $('#storePrice').value;
  const filters = readFilters();
  const list = catalog.filter((p) => passesFilters(p, filters));

  if (sort === 'asc') list.sort((a, b) => a.price - b.price);
  if (sort === 'desc') list.sort((a, b) => b.price - a.price);
  if (sort === 'new') list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  if (sort === 'az') list.sort(byName);
  if (sort === 'set') list.sort(compareSetNumber);

  $('#resultCount').textContent = `${list.length.toLocaleString()} card${list.length === 1 ? '' : 's'}`;
  browseOrder = list.map((p) => p.id);
  if (!list.length && filters.tokens.length) noteSearchMiss($('#storeSearch').value.trim());
  updateChecklistCta(filters);

  const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  if (currentPage > totalPages) currentPage = totalPages;
  const pageItems = list.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  $('#productGrid').removeAttribute('aria-busy');
  $('#productGrid').innerHTML = pageItems.length
    ? pageItems
        .map((p) => {
          const cartQty = cart.get(p.id) || 0;
          return `
      <article class="product" data-view="${esc(p.id)}">
        <div class="product-image${p.variant && p.variant !== 'Normal' ? ' variant' : ''}${/holo/i.test(p.variant || '') ? ' holo' : ''}" role="button" tabindex="0" aria-label="View details for ${esc(p.name)}${tileBadgeWords(p)}">
          <img ${thumbAttrs(p.image)} alt="${esc(p.name)}" loading="lazy" decoding="async"
               onload="this.classList.add('loaded')">
          ${tileBadgesHtml(p)}
        </div>
        <div class="product-body">
          <div class="meta">${p.setSymbol ? `<img class="set-icon" src="${esc(p.setSymbol)}" alt="" loading="lazy">` : ''}${esc(p.set)}${p.number ? ' &middot; ' + esc(p.number) : ''}</div>
          <h3>${esc(p.name)}</h3>
          <div class="tags">
            ${p.channel === 'claim'
              ? `<span class="tag claim-tag">${esc(claimSaleLabel(p.claimSale))}</span>`
              : condTagHtml(p.condition)}
            ${isUnlimitedWotc(p) ? '<span class="tag unlimited-tag">Unlimited</span>' : ''}
          </div>
          <div class="product-buy" data-cart-qty="${cartQty}">
            ${productBuyHtml(p)}
          </div>
        </div>
      </article>`;
        })
        .join('')
    : STORE_MODE === 'leftovers' && !catalog.length
      ? `<div class="empty-state"><span class="es-ico"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/></svg></span><h3>All Snapped Up!</h3><p>Every card from our recent claim sales has found a home. Cards nobody claims show up here about 2 hours after they're posted.</p><div class="es-actions"><a class="btn-solid" href="#" data-claim-link>Join The Claim Channel</a><a class="btn-outline" href="/">Browse All Cards</a></div></div>`
      : noResultsHtml(filters);

  // Nothing at all on /leftovers: drop the filters and show a proper empty state.
  $('#catalogue').classList.toggle('is-empty', STORE_MODE === 'leftovers' && !catalog.length);
  if (STORE_MODE === 'leftovers' && !catalog.length) wireTelegramLinks();
  const emptyClearBtn = $('#emptyClearFilters');
  if (emptyClearBtn) {
    emptyClearBtn.onclick = () => {
      $('#heroSearch').value = '';
      clearAllFilters();
      $('#catalogue').scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
    };
  }

  markLoadedImages($('#productGrid'));
  wireProductBuy($('#productGrid'));

  $$('#productGrid [data-view]').forEach((el) => {
    el.onclick = (e) => {
      // A buy-area button never means "open the card", even if a handler forgot to stop the click.
      if (e.target.closest('button')) return;
      openQuickView(el.dataset.view);
    };
  });
  $$('#productGrid .product-image[role="button"]').forEach((el) => {
    el.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openQuickView(el.closest('[data-view]').dataset.view);
      }
    };
  });

  renderPagination(totalPages);
  renderFacets(filters);
  writeFiltersToUrl(replaceUrl === true);
}

/** Stickers on a grid card's picture: the variant (with a sparkle for holos) and, when
    stock is short, "Last one!" or "Only 2 left". A plain "8 in stock" stays in Quick View. */
function tileBadges(p) {
  const out = [];
  if (p.variant && p.variant !== 'Normal') {
    out.push({ cls: 'variant', text: (/holo/i.test(p.variant) ? '✨ ' : '') + p.variant });
  }
  if (showsStock(p)) {
    const s = stockLabel(p);
    if (s.level) out.push({ cls: s.level, text: s.level === 'low' ? 'Last one!' : s.text });
  }
  return out;
}
function tileBadgesHtml(p) {
  const b = tileBadges(p);
  return b.length
    ? `<div class="pi-badges" aria-hidden="true">${b.map((x) => `<span class="pi-badge ${x.cls}">${esc(x.text)}</span>`).join('')}</div>`
    : '';
}
/** The same facts for screen readers, added to the picture's label. */
function tileBadgeWords(p) {
  const b = tileBadges(p);
  return b.length ? esc(', ' + b.map((x) => x.text.replace('✨ ', '')).join(', ')) : '';
}

function stockNoteHtml(p) {
  const s = stockLabel(p);
  return `<span class="stock-note${s.level ? ' ' + s.level : ''}">${esc(s.text)}</span>`;
}

/** A search or filter with no cards: a way to hear when the card comes back (the
    Telegram bot's wishlist), a way to ask us, and a way out. */
function noResultsHtml(f) {
  const query = $('#storeSearch').value.trim();
  const hasFilters = Boolean(f.set || f.condition || f.variant || f.priceRange || f.sale);
  const title = query ? `No “${query}” in stock right now` : 'No cards match these filters';
  const alertUrl =
    telegramBotUsername && settings.restockAlerts && (query || f.set)
      ? `https://t.me/${encodeURIComponent(telegramBotUsername)}?start=wishlist`
      : '';
  const askUrl = contactUrl(query ? `Hi, I'm looking for ${query}. Do you have it?` : '');
  const hint = alertUrl
    ? 'Add it to your wishlist on our Telegram bot and we\'ll message you when it\'s back.'
    : query
      ? 'Check the spelling, or try just the Pokémon\'s name.'
      : 'Try removing a filter or two.';

  // The same search on the other page: leftovers from the main shop, and the other way round.
  const elsewhere = query
    ? products.filter(
        (p) => (p.channel === 'claim') !== (STORE_MODE === 'leftovers') && f.tokens.every((t) => searchHay(p).includes(t))
      ).length
    : 0;
  const elsewhereLink = elsewhere
    ? `<a class="es-more" href="${STORE_MODE === 'leftovers' ? '/' : '/leftovers'}?q=${esc(encodeURIComponent(query))}">${elsewhere} match${
        elsewhere === 1 ? '' : 'es'
      } in ${STORE_MODE === 'leftovers' ? 'the main shop' : 'Claim Sale Leftovers'} &rarr;</a>`
    : '';

  const clearLabel = query && hasFilters ? 'Clear All' : query ? 'Clear Search' : 'Clear Filters';
  return `<div class="empty-state no-results" data-no-results>
      <span class="es-ico"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg></span>
      <h3>${esc(title)}</h3>
      <p>${esc(hint)}${query && hasFilters ? ' Or clear the filters to search everything.' : ''}</p>
      <div class="es-actions">
        ${
          alertUrl
            ? `<a class="btn-solid" href="${esc(alertUrl)}" target="_blank" rel="noopener">
                 <svg class="i i-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>Tell Me When It's Back
               </a>`
            : ''
        }
        ${askUrl ? `<a class="btn-outline" href="${esc(askUrl)}" target="_blank" rel="noopener">Ask Us On Telegram</a>` : ''}
        <button class="btn-outline" id="emptyClearFilters" type="button">${clearLabel}</button>
      </div>
      ${elsewhereLink}
      ${channelJoinHtml('empty')}
    </div>`;
}

/* --------------------------------------------------------------- facets --- */

// The sidebar is only a nicer face on the hidden #storeSet/#storeCondition/#storeVariant
// selects: a click sets the select and fires the same 'input' event the old dropdowns
// did, so filtering itself stays in renderProducts().
const FACET_OPTIONS = {
  storeCondition: ['NM', 'LP', 'MP', 'HP'],
  storeVariant: ['Normal', 'Holo', 'Reverse Holo', '1st Edition'],
};
const SETS_COLLAPSED = 10;
let showAllSets = false;

function setFilter(id, value) {
  const el = $('#' + id);
  el.value = value;
  el.dispatchEvent(new Event('input'));
}

function countBy(key, items = catalog) {
  const m = new Map();
  for (const p of items) m.set(p[key], (m.get(p[key]) || 0) + 1);
  return m;
}

function renderFacets(filters) {
  if (!$('#facets')) return;

  // Each facet counts against every *other* active filter, so its numbers match what a tap returns.
  const f = filters || readFilters();
  const pool = (skip) => catalog.filter((p) => passesFilters(p, f, skip));

  const chipGroup = (id, counts) => {
    const current = $('#' + id).value;
    return FACET_OPTIONS[id]
      .map((v) => {
        const n = counts.get(v) || 0;
        const on = current === v;
        return `<button type="button" class="chip${on ? ' on' : ''}" data-facet="${id}" data-value="${esc(v)}"
          aria-pressed="${on}"${n || on ? '' : ' hidden'}>${esc(v)}<span>${n}</span></button>`;
      })
      .join('');
  };
  const currentRange = $('#storePriceRange').value;
  const pricePool = pool('storePriceRange');
  $('#facetPrice').innerHTML = PRICE_RANGES.map((r) => {
    const n = pricePool.filter((p) => inPriceRange(Number(p.price), r.value)).length;
    const on = currentRange === r.value;
    return `<button type="button" class="chip${on ? ' on' : ''}" data-facet="storePriceRange" data-value="${r.value}"
      aria-pressed="${on}"${n || on ? '' : ' hidden'}>${esc(r.label)}<span>${n}</span></button>`;
  }).join('');
  $('#facetCondition').innerHTML = chipGroup('storeCondition', countBy('condition', pool('storeCondition')));

  // Leftovers page: filter by which claim sale, newest first; no condition filter.
  if (STORE_MODE === 'leftovers') {
    const currentSale = $('#storeSale').value;
    // The select keeps every sale in stock; the rows only show ones the other filters leave cards in.
    const sales = [...countBy('claimSale').keys()].filter(Boolean).sort().reverse();
    $('#storeSale').innerHTML = '<option value="">All sales</option>' + sales.map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join('');
    $('#storeSale').value = currentSale;
    const salePool = pool('storeSale');
    const saleCounts = countBy('claimSale', salePool);
    const saleRow = (value, label, n) => `<button type="button" class="facet-row${currentSale === value ? ' on' : ''}" data-facet="storeSale" data-value="${esc(value)}">
      <span class="fr-name">${esc(label)}</span><span class="fr-n">${n}</span></button>`;
    $('#facetSale').innerHTML =
      saleRow('', 'All sales', salePool.length) +
      sales
        .filter((d) => saleCounts.get(d) || d === currentSale)
        .map((d) => saleRow(d, claimSaleLabel(d), saleCounts.get(d) || 0))
        .join('');
    $('#facetSaleWrap').classList.remove('hidden');
    $('#facetConditionWrap').classList.add('hidden');
  }
  $('#facetVariant').innerHTML = chipGroup('storeVariant', countBy('variant', pool('storeVariant')));

  const setPool = pool('storeSet');
  const setCounts = countBy('set', setPool);
  const currentSet = $('#storeSet').value;
  const sets = browseSetGroups.flatMap((g) => g.sets).filter((s) => setCounts.get(s) || s === currentSet);
  let shown = showAllSets ? sets : sets.slice(0, SETS_COLLAPSED);
  if (currentSet && !shown.includes(currentSet)) shown = [...shown, currentSet];
  const setRow = (value, label, n) => {
    const symbol = value && setSymbolByName.get(value);
    return `<button type="button" class="facet-row${currentSet === value ? ' on' : ''}" data-facet="storeSet" data-value="${esc(value)}">
      ${symbol ? `<img class="set-icon" src="${esc(symbol)}" alt="" loading="lazy">` : ''}<span class="fr-name">${esc(label)}</span><span class="fr-n">${n}</span>
    </button>`;
  };
  $('#facetSets').innerHTML =
    setRow('', 'All sets', setPool.length) +
    shown.map((s) => setRow(s, s, setCounts.get(s) || 0)).join('') +
    (sets.length > SETS_COLLAPSED
      ? `<button type="button" class="facet-more" id="facetMore">${showAllSets ? 'Show fewer' : `Show all ${sets.length} sets`}</button>`
      : '');

  // A group with nothing left to pick (every option filtered away) hides instead of
  // showing an empty heading. A selected option always keeps its group visible.
  ['facetPrice', 'facetCondition', 'facetVariant', 'facetSets'].forEach((id) => {
    const list = $('#' + id);
    list.closest('.facet').hidden = !list.querySelector('[data-facet]:not([hidden]):not([data-value=""])');
  });
  // Every group gone (a search that found nothing): say so rather than leave an empty box.
  $('#facetNone').hidden = $$('#facets .facet').some((s) => !s.hidden && !s.classList.contains('hidden'));

  $$('#facets [data-facet]').forEach((b) => {
    b.onclick = () => {
      const { facet, value } = b.dataset;
      // Tapping the active chip again turns it off; set rows always select.
      setFilter(facet, facet !== 'storeSet' && facet !== 'storeSale' && $('#' + facet).value === value ? '' : value);
    };
  });
  const more = $('#facetMore');
  if (more) {
    more.onclick = () => {
      showAllSets = !showAllSets;
      renderFacets();
    };
  }

  // Removable pills for whatever is narrowing the grid right now.
  const active = [
    ['storeSearch', $('#storeSearch').value.trim() && `“${$('#storeSearch').value.trim()}”`],
    ['storeSet', currentSet],
    ['storeCondition', $('#storeCondition').value],
    ['storeVariant', $('#storeVariant').value],
    ['storePriceRange', (PRICE_RANGES.find((r) => r.value === currentRange) || {}).label],
    ['storeSale', $('#storeSale').value && claimSaleLabel($('#storeSale').value)],
  ].filter(([, label]) => label);
  const bar = $('#activeFilters');
  bar.hidden = !active.length;
  bar.innerHTML =
    active
      .map(([id, label]) => `<button type="button" class="pill" data-clear="${id}">${esc(label)}<span aria-hidden="true">&times;</span></button>`)
      .join('') + (active.length > 1 ? '<button type="button" class="pill-clear" data-clear="all">Clear All</button>' : '');
  $$('#activeFilters [data-clear]').forEach((b) => {
    b.onclick = () => (b.dataset.clear === 'all' ? clearAllFilters() : setFilter(b.dataset.clear, ''));
  });

  const filterCount = active.filter(([id]) => id !== 'storeSearch').length;
  $('#facetsCount').textContent = filterCount;
  $('#facetsCount').hidden = !filterCount;
  $('#facetsDone').textContent = 'Show ' + $('#resultCount').textContent.replace('card', 'Card');
}

function clearAllFilters() {
  const sort = $('#storePrice').value;
  const chosen = sortChosen;
  resetFilters();
  // Clearing filters shouldn't throw away a sort the shopper picked.
  $('#storePrice').value = sort;
  sortChosen = chosen;
  currentPage = 1;
  renderProducts();
}

// On phones the sidebar becomes a slide-up panel.
function setFacetsOpen(open) {
  const facets = $('#facets');
  const wasOpen = facets.classList.contains('open');
  facets.classList.toggle('open', open);
  $('#facetsScrim').classList.toggle('show', open);
  document.body.classList.toggle('no-scroll', open);
  // The closed sheet is hidden from Tab, so move focus in with it and back out after.
  if (open && !wasOpen) $('#facetsClose').focus();
  else if (!open && wasOpen && facets.contains(document.activeElement)) $('#facetsOpen').focus();
}

function renderPagination(totalPages) {
  const el = $('#pagination');
  if (totalPages <= 1) {
    el.innerHTML = '';
    return;
  }

  // First, last, and two either side of the current page (one on phones, so the row
  // fits), with gaps shown as "…".
  const radius = window.matchMedia && window.matchMedia('(max-width:600px)').matches ? 1 : 2;
  const pages = [];
  for (let n = 1; n <= totalPages; n++) {
    if (n === 1 || n === totalPages || Math.abs(n - currentPage) <= radius) pages.push(n);
    else if (pages[pages.length - 1] !== '…') pages.push('…');
  }
  el.innerHTML = `
    <button id="pagePrev" aria-label="Previous page" ${currentPage === 1 ? 'disabled' : ''}>&larr;</button>
    ${pages
      .map((n) =>
        n === '…'
          ? '<span class="page-gap">…</span>'
          : `<button class="page-num${n === currentPage ? ' on' : ''}" data-page="${n}"${n === currentPage ? ' aria-current="page"' : ''}>${n}</button>`
      )
      .join('')}
    <button id="pageNext" aria-label="Next page" ${currentPage === totalPages ? 'disabled' : ''}>&rarr;</button>`;

  const goTo = (page) => {
    currentPage = page;
    renderProducts();
    $('#catalogue').scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
  };
  if (currentPage > 1) $('#pagePrev').onclick = () => goTo(currentPage - 1);
  if (currentPage < totalPages) $('#pageNext').onclick = () => goTo(currentPage + 1);
  el.querySelectorAll('[data-page]').forEach((b) => (b.onclick = () => goTo(Number(b.dataset.page))));
}

// True while the "#card=" history entry on top was pushed by openQuickView(), so closing
// the quick view steps back off it (and phone Back closes the quick view, not the shop).
let quickViewPushed = false;
// The card the quick view is showing, for its Share button.
let quickViewId = '';

/** Bigger photo + full condition notes, plus a few other cards from the same set.
    `opts.fromHistory`: opened from a "#card=" URL already in the address bar, so leave history alone. */
function openQuickView(id, opts) {
  const p = products.find((x) => x.id === id);
  if (!p) return;
  const fromHistory = Boolean(opts && opts.fromHistory);
  const modal = $('#quickViewModal');
  const wasOpen = modal.classList.contains('show');

  quickViewId = p.id;
  rememberViewed(p);
  $('#quickViewTitle').textContent = p.name;

  const related = catalog.filter((x) => x.set === p.set && x.id !== p.id).slice(0, 6);

  // Most listings use a stock picture, so say which kind this one is.
  const conditionName = CONDITION_NAMES[p.condition] || p.condition;
  const caption = !p.image
    ? ''
    : isActualPhoto(p.image)
      ? 'Photo of the actual card'
      : p.channel === 'claim'
        ? 'Reference image. See the Telegram post for the actual card.'
        : `Reference image. Actual card is ${conditionName || 'as listed'}.`;
  const askUrl = contactUrl(
    `Hi, I'm interested in ${p.name} (${[p.set, p.number && '#' + p.number, p.channel === 'claim' ? '' : p.condition].filter(Boolean).join(', ')}).`
  );

  $('#quickViewBody').innerHTML = `
    <div class="quick-view">
      <div class="qv-media">
        <div class="product-image quick-view-image${p.variant && p.variant !== 'Normal' ? ' variant' : ''}${/holo/i.test(p.variant || '') ? ' holo' : ''}"${
          p.image ? ' role="button" tabindex="0" aria-pressed="false" aria-label="Zoom in on the picture"' : ''
        }>
          <img ${largeAttrs(p.image)} alt="${esc(p.name)}" onload="this.classList.add('loaded')">
          ${tileBadgesHtml(p)}
        </div>
        ${caption ? `<p class="qv-caption">${esc(caption)}</p>` : ''}
        ${p.image ? '<p class="qv-zoom-hint" aria-hidden="true">🔍 Tap the card to zoom</p>' : ''}
      </div>
      <div class="quick-view-info">
        <div class="meta">${p.setSymbol ? `<img class="set-icon" src="${esc(p.setSymbol)}" alt="" loading="lazy">` : ''}${esc(p.set)}${p.number ? ' &middot; ' + esc(p.number) : ''}</div>
        <div class="qv-price">${money(p.price)}</div>
        <div class="tags">
          ${p.channel === 'claim'
            ? `<span class="tag claim-tag">${esc(claimSaleLabel(p.claimSale))}</span>`
            : condTagHtml(p.condition)}
          ${p.variant && p.variant !== 'Normal' ? `<span class="tag variant">${esc(p.variant)}</span>` : ''}
          ${isUnlimitedWotc(p) ? '<span class="tag unlimited-tag">Unlimited</span>' : ''}
          ${showsStock(p) ? `<span class="tag stock${stockLabel(p).level ? ' ' + stockLabel(p).level : ''}">${esc(stockLabel(p).text)}</span>` : ''}
        </div>
        ${p.channel !== 'claim' ? conditionMeterHtml(p.condition) : ''}
        <dl class="qv-details">
          <div><dt>Set</dt><dd>${esc(p.set || '—')}</dd></div>
          ${p.number ? `<div><dt>Number</dt><dd>${esc(p.number)}</dd></div>` : ''}
          ${p.channel === 'claim'
            ? `<div><dt>Condition</dt><dd>${p.claimLink ? `<a href="${esc(p.claimLink)}" target="_blank" rel="noopener">Refer to Telegram post &nearr;</a>` : 'Refer to Telegram post'}</dd></div>`
            : `<div><dt>Condition</dt><dd>${esc(conditionName)}<span class="qv-dd-note">${
                CONDITION_NOTES[p.condition] ? `${esc(CONDITION_NOTES[p.condition])} &middot; ` : ''
              }<button type="button" class="link-btn" data-info="condition">Condition Guide</button></span></dd></div>`}
          ${p.variant ? `<div><dt>Variant</dt><dd>${esc(p.variant)}</dd></div>` : ''}
          ${WOTC_SETS.has(p.set) ? `<div><dt>Edition</dt><dd>${isUnlimitedWotc(p) ? 'Unlimited' : '1st Edition'}</dd></div>` : ''}
          ${p.artist ? `<div><dt>Artist</dt><dd>${esc(p.artist)}</dd></div>` : ''}
        </dl>
        ${isUnlimitedWotc(p) ? '<div class="notice warn" style="margin-top:14px">This is an <b>Unlimited</b> print, not 1st Edition. The reference picture may show a 1st Edition stamp.</div>' : ''}
        ${p.notes ? `<div class="notice" style="margin-top:14px">${esc(p.notes)}</div>` : ''}
        <div id="quickViewAddWrap" class="qv-buy"></div>
        <div class="qv-assure">
          <span><i aria-hidden="true">⚡</i>PayNow checkout</span>
          <span><i aria-hidden="true">📦</i>Tracked mail ${money(settings.mailing)}</span>
        </div>
        ${
          askUrl
            ? `<a class="qv-ask" href="${esc(askUrl)}" target="_blank" rel="noopener">
                 <svg class="i i-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
                 <span>Questions or want real photos? <b>Message ${esc(contactLabel())}</b></span>
               </a>`
            : ''
        }
      </div>
    </div>
    ${
      related.length
        ? `<div class="quick-view-related">
             <h3>More From ${esc(p.set)}</h3>
             <div class="related-wrap">
               <button class="related-scroll prev" type="button" aria-label="Scroll left">&#8249;</button>
               <div class="related-row" id="relatedRow">
                 ${related
                   .map(
                     (r) => `
                   <button type="button" class="related-card" data-view="${esc(r.id)}">
                     <img ${thumbAttrs(r.image)} alt="" decoding="async" onload="this.classList.add('loaded')">
                     <span class="related-name">${esc(r.name)}</span>
                     <span class="related-price">${money(r.price)}</span>
                   </button>`
                   )
                   .join('')}
               </div>
               <button class="related-scroll next" type="button" aria-label="Scroll right">&#8250;</button>
             </div>
           </div>`
        : ''
    }`;

  renderQuickViewBuy(p.id, false);
  markLoadedImages($('#quickViewBody'));
  if (p.image) wireQuickViewZoom($('#quickViewBody .quick-view-image'));

  $$('#quickViewBody [data-view]').forEach((btn) => {
    btn.onclick = () => openQuickView(btn.dataset.view);
  });

  if (!fromHistory) {
    const url = location.pathname + location.search + '#card=' + encodeURIComponent(p.id);
    try {
      if (wasOpen) {
        history.replaceState({ qv: p.id }, '', url);
      } else {
        history.pushState({ qv: p.id }, '', url);
        quickViewPushed = true;
      }
    } catch { /* history unavailable (sandboxed frame); the quick view still works */ }
  }

  openModal('#quickViewModal');
  if (wasOpen) {
    // A related card replaced the body, and the button that had focus with it.
    modal.querySelector('.modal').scrollTop = 0;
    const first = focusablesIn(modal)[0];
    if (first) first.focus();
  }
  wireRelatedScroll();
}

/** NM → HP as four steps with this card's grade lit up, so the grade reads at a glance. */
function conditionMeterHtml(condition) {
  if (!Object.prototype.hasOwnProperty.call(CONDITION_NAMES, condition)) return '';
  return `<div class="cond-meter" role="img" aria-label="Condition: ${esc(CONDITION_NAMES[condition])}">${Object.keys(CONDITION_NAMES)
    .map((k) => `<span class="cm-step${k === condition ? ' on' : ''}"><b>${k}</b><i>${esc(CONDITION_NAMES[k])}</i></span>`)
    .join('')}</div>`;
}

/** Tap or click the quick view picture to zoom in 2.4×; the zoom follows the pointer
    (or a finger dragging across it), and another tap zooms back out. */
function wireQuickViewZoom(box) {
  if (!box) return;
  const img = box.querySelector('img');
  const aim = (e) => {
    const r = box.getBoundingClientRect();
    const x = Math.min(100, Math.max(0, ((e.clientX - r.left) / r.width) * 100));
    const y = Math.min(100, Math.max(0, ((e.clientY - r.top) / r.height) * 100));
    img.style.transformOrigin = `${x}% ${y}%`;
  };
  const toggle = (e) => {
    const on = !box.classList.contains('zoomed');
    box.classList.toggle('zoomed', on);
    box.setAttribute('aria-pressed', String(on));
    box.setAttribute('aria-label', on ? 'Zoom out' : 'Zoom in on the picture');
    if (on && e && e.clientX) aim(e);
    if (!on) img.style.transformOrigin = '';
  };
  box.onclick = toggle;
  box.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggle();
    }
  };
  box.onpointermove = (e) => {
    if (box.classList.contains('zoomed')) aim(e);
  };
}

/** (Re)renders just the quick view's Add / stepper control, so a cart change inside the
    quick view doesn't rebuild the body, jump the modal to the top, or drop focus. */
function renderQuickViewBuy(id, restoreFocus) {
  const wrap = $('#quickViewAddWrap');
  const p = products.find((x) => x.id === id);
  if (!wrap || !p) return;

  const active = document.activeElement;
  const step = restoreFocus && wrap.contains(active) ? active.getAttribute('data-step') : null;
  const cartQty = cart.get(p.id) || 0;
  // The price repeats here for phones, where this row stays pinned to the bottom of the
  // screen while the details scroll; the stylesheet hides it on wider screens.
  wrap.innerHTML = `
    <span class="qv-buy-price">${money(p.price)}</span>
    <div class="qv-buy-control">${
      cartQty > 0 ? cartControlHtml(p.id, cartQty, p.qty, p.name) : '<button class="add" id="quickViewAdd">Add To Cart</button>'
    }</div>
    ${cartQty > 0 ? '<button type="button" class="btn qv-view-cart" data-qv-cart>View Cart</button>' : ''}`;

  const viewCart = wrap.querySelector('[data-qv-cart]');
  if (viewCart) {
    viewCart.onclick = () => {
      closeModals();
      $('#cartOpen').click();
    };
  }

  const addBtn = $('#quickViewAdd');
  if (addBtn) {
    addBtn.onclick = () => {
      addToCart(p.id);
      renderQuickViewBuy(p.id, true);
    };
  }
  wrap.querySelectorAll('[data-step]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      (b.dataset.step === '1' ? incrementQty : decrementQty)(p.id);
      renderQuickViewBuy(p.id, true);
    };
  });
  const removeBtn = wrap.querySelector('[data-remove]');
  if (removeBtn) {
    removeBtn.onclick = () => {
      removeFromCart(p.id);
      renderQuickViewBuy(p.id, true);
    };
  }

  if (restoreFocus) {
    const next =
      (step && wrap.querySelector(`[data-step="${step}"]:not([disabled])`)) || wrap.querySelector('button:not([disabled])');
    if (next) next.focus();
  }
}

/** Takes the "#card=" off the address bar once the quick view closes. */
function clearCardHash() {
  if (quickViewPushed) {
    quickViewPushed = false;
    history.back(); // the popstate this fires finds the quick view already closed
    return;
  }
  if (/^#card=/.test(location.hash)) {
    try {
      history.replaceState(null, '', location.pathname + location.search);
    } catch { /* ignore */ }
  }
}

window.addEventListener('popstate', (e) => {
  // Back or Forward to another set, page or search: show the cards that URL describes.
  if (!firstLoad && location.search !== filtersQuery()) {
    applyFiltersFromUrl();
    renderBrowseSetsList(browseSetGroups);
    renderProducts(true);
  }
  const id = cardIdFromHash();
  if (id && products.some((p) => p.id === id)) {
    // Forward onto a card entry: closing it again should step back.
    quickViewPushed = Boolean(e.state && e.state.qv);
    openQuickView(id, { fromHistory: true });
  } else if ($('#quickViewModal').classList.contains('show')) {
    // Back off a card entry: we're already where closing would have taken us.
    quickViewPushed = false;
    closeModals();
  }
});

/** Arrow buttons for the "More from this set" row — the hidden native scrollbar gave no clue it scrolled. */
function wireRelatedScroll() {
  const row = $('#relatedRow');
  if (!row) return;
  const prevBtn = $('.related-scroll.prev');
  const nextBtn = $('.related-scroll.next');
  const wrap = row.closest('.related-wrap');

  const hasOverflow = row.scrollWidth > row.clientWidth + 1;
  wrap.classList.toggle('hidden-scroll-btns', !hasOverflow);
  if (!hasOverflow) return;

  const update = () => {
    prevBtn.disabled = row.scrollLeft <= 0;
    nextBtn.disabled = row.scrollLeft >= row.scrollWidth - row.clientWidth - 1;
  };
  update();
  row.addEventListener('scroll', update);
  prevBtn.onclick = () => row.scrollBy({ left: -240, behavior: scrollBehavior() });
  nextBtn.onclick = () => row.scrollBy({ left: 240, behavior: scrollBehavior() });
}

// `cartQty` names the line quantity — `p.qty` on a product already means its live
// stock, so merging the two under one name would silently shadow the stock number.
function cartItems() {
  return products.filter((p) => cart.has(p.id)).map((p) => ({ ...p, cartQty: cart.get(p.id) }));
}

/** A changed cart can invalidate an applied code's minimum spend, so make them re-apply it. */
function clearPromo() {
  appliedPromo = null;
  $('#promoInput').value = '';
  $('#promoMessage').textContent = '';
  $('#promoMessage').className = 'small';
}

/** Every cart mutator below ends here: saves, drops a now-stale promo (with a toast,
    but only if one was actually applied — a silent clearPromo() no-ops for shoppers who
    never applied a code), and re-renders. A cart change never affects which cards the
    filters show, so only the grid cards' buy areas are patched, not the whole grid. */
function commitCartChange() {
  const hadPromo = Boolean(appliedPromo);
  saveCart();
  clearPromo();
  if (hadPromo) toast('Your cart changed, so the promo code was removed. Please re-apply it.', true);
  refreshGridCartControls();
  renderCart();
}

function addToCart(id) {
  if (!cart.has(id)) cart.set(id, 1);
  commitCartChange();
  pulseCartCount();
  showAddedNotice(id);
}

/** A small confirmation with the card and a way straight to the cart or checkout. */
function showAddedNotice(id) {
  const p = products.find((x) => x.id === id);
  const box = $('#addedNotice');
  if (!p || !box) return;
  // Phones and small tablets: the popup would cover the cards being browsed. Inside the
  // quick view its own button already says "In Cart"; elsewhere the cart bar, already on
  // screen, says "Added" for a moment instead.
  if (window.matchMedia && window.matchMedia('(max-width:860px)').matches) {
    if ($('#quickViewModal').classList.contains('show')) return;
    if (!$('#cartBar').hidden) {
      hideAddedNotice();
      flashCartBar(p);
      return;
    }
  }
  const n = cartItems().reduce((sum, x) => sum + x.cartQty, 0);
  box.innerHTML = `
    <img ${thumbAttrs(p.image)} alt="">
    <div class="added-info">
      <span class="added-title"><svg class="i i-xs" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 5 5L20 7"/></svg>Added To Cart</span>
      <b>${esc(p.name)}</b>
      <span>${money(p.price)} · ${n} card${n === 1 ? '' : 's'} in cart</span>
    </div>
    <div class="added-actions">
      <button type="button" class="btn" data-added="cart">View Cart</button>
      <button type="button" class="checkout" data-added="checkout">Checkout</button>
    </div>
    <button type="button" class="added-close" data-added="close" aria-label="Dismiss">&times;</button>`;
  box.hidden = false;
  box.classList.remove('show');
  void box.offsetWidth;
  box.classList.add('show');
  clearTimeout(showAddedNotice.timer);
  showAddedNotice.timer = setTimeout(hideAddedNotice, 4500);
  box.querySelectorAll('[data-added]').forEach((b) => {
    b.onclick = () => {
      hideAddedNotice();
      // Added from the quick view: the drawer opens beneath modals, so close it first.
      if (b.dataset.added !== 'close' && $('#quickViewModal').classList.contains('show')) closeModals();
      if (b.dataset.added === 'cart') $('#cartOpen').click();
      if (b.dataset.added === 'checkout') {
        $('#cartOpen').click();
        if (!$('#checkoutOpen').disabled) $('#checkoutOpen').click();
      }
    };
  });
}

function hideAddedNotice() {
  const box = $('#addedNotice');
  box.classList.remove('show');
  clearTimeout(showAddedNotice.timer);
  setTimeout(() => {
    if (!box.classList.contains('show')) box.hidden = true;
  }, 200);
}

/** The phone cart bar says "✓ Added <card>" and offers Checkout for about two seconds. */
function flashCartBar(p) {
  const bar = $('#cartBar');
  bar.classList.remove('flash');
  void bar.offsetWidth; // replay the highlight on back-to-back adds
  bar.classList.add('flash');
  $('#cartBarCount').textContent = `✓ Added ${p.name}`;
  $('#cartBarOpen').textContent = 'Checkout';
  clearTimeout(flashCartBar.timer);
  flashCartBar.timer = setTimeout(endCartBarFlash, 2200);
}

function endCartBarFlash() {
  clearTimeout(flashCartBar.timer);
  const bar = $('#cartBar');
  if (!bar.classList.contains('flash')) return;
  bar.classList.remove('flash');
  $('#cartBarCount').textContent = $('#cartBarCount').dataset.text || '';
  $('#cartBarOpen').textContent = 'View Cart';
}

/** Restarts the cart-count pulse animation (removing then re-adding the class so it
    replays even on back-to-back adds, which wouldn't retrigger a CSS animation otherwise). */
function pulseCartCount() {
  const el = $('#cartCount');
  el.classList.remove('pulse');
  void el.offsetWidth;
  el.classList.add('pulse');
}

function setCartQty(id, nextQty) {
  const product = products.find((p) => p.id === id);
  const stock = product ? product.qty : 0;
  const clamped = Math.max(0, Math.min(nextQty, stock));
  if (clamped <= 0) cart.delete(id);
  else cart.set(id, clamped);
  commitCartChange();
}

function incrementQty(id) {
  setCartQty(id, (cart.get(id) || 0) + 1);
}

function decrementQty(id) {
  setCartQty(id, (cart.get(id) || 0) - 1);
}

function removeFromCart(id) {
  cart.delete(id);
  commitCartChange();
}

function renderCart() {
  const items = cartItems();
  const cardCount = items.reduce((n, p) => n + p.cartQty, 0);
  $('#cartCount').textContent = cardCount;
  $('#tabCartCount').textContent = cardCount;
  $('#tabCartCount').hidden = !cardCount;
  // The visible "Cart" label is hidden on phones, so the count lives in the button's name.
  $('#cartOpen').setAttribute('aria-label', `Open cart, ${cardCount} card${cardCount === 1 ? '' : 's'}`);

  // Phone-only bar so the cart is always one tap away while browsing.
  $('#cartBar').hidden = !cardCount;
  document.body.classList.toggle('has-cartbar', cardCount > 0);
  const barCount = $('#cartBarCount');
  barCount.dataset.text = `${cardCount} card${cardCount === 1 ? '' : 's'}`;
  // While it says "✓ Added …", the count waits until the flash ends.
  if (!$('#cartBar').classList.contains('flash')) barCount.textContent = barCount.dataset.text;
  $('#cartBarTotal').textContent = money(items.reduce((sum, p) => sum + Number(p.price) * p.cartQty, 0));
  $('#cartClearAll').classList.toggle('hidden', !items.length);

  // Re-rendering destroys the focused +/- or Remove button; remember it to put focus back.
  const active = document.activeElement;
  const refocus =
    active && $('#cartItems').contains(active)
      ? {
          id: active.closest('[data-stepper]') ? active.closest('[data-stepper]').dataset.stepper : active.dataset.remove,
          step: active.dataset.step,
        }
      : null;

  $('#cartItems').innerHTML = items.length
    ? items
        .map(
          (p) => `
    <div class="cart-item">
      <img ${thumbAttrs(p.image)} alt="">
      <div>
        <h4>${esc(p.name)}</h4>
        <div class="small muted">${esc(p.set)}${p.number ? ' &middot; ' + esc(p.number) : ''}</div>
        <div class="tags cart-tags">
          ${p.channel === 'claim' ? `<span class="tag claim-tag">${esc(claimSaleLabel(p.claimSale))}</span>` : condTagHtml(p.condition)}
          ${p.variant && p.variant !== 'Normal' ? `<span class="tag variant">${esc(p.variant)}</span>` : ''}
          ${isUnlimitedWotc(p) ? '<span class="tag unlimited-tag">Unlimited</span>' : ''}
        </div>
        ${
          p.qty > 1
            ? `<div class="small muted">${money(p.price)} each</div>${stepperHtml(p.id, p.cartQty, p.qty)}`
            : ''
        }
      </div>
      <div style="text-align:right">
        <b>${money(p.price * p.cartQty)}</b><br>
        <button type="button" class="remove" data-remove="${esc(p.id)}" aria-label="Remove ${esc(p.name)}">Remove</button>
      </div>
    </div>`
        )
        .join('')
    : `<div class="empty cart-empty">
        <span class="ce-emoji" aria-hidden="true">🛍️</span>
        <b>Your cart is feeling light</b>
        <span>Fill it up with some vintage goodies, from $1.</span>
        <a class="btn-solid" href="${STORE_MODE === 'leftovers' ? '/' : '#catalogue'}" id="cartEmptyBrowse">Start Browsing</a>
      </div>`;
  const emptyBrowse = $('#cartEmptyBrowse');
  if (emptyBrowse) {
    emptyBrowse.onclick = (e) => {
      if (STORE_MODE === 'leftovers') return;
      $('#cartClose').click();
      goToAllCards(e);
    };
  }

  // Scoped to the drawer: a document-wide match would also rebind the grid's "In Cart" remove
  // buttons with a handler that lets the click through to the card's quick view.
  $$('#cartItems [data-remove]').forEach((b) => {
    b.onclick = () => removeFromCart(b.dataset.remove);
  });
  wireQtySteppers($('#cartItems'));
  if (refocus) {
    const buttons = $$('#cartItems button:not([disabled])');
    const inStepper = (b) => Boolean(b.dataset.step) && b.closest('[data-stepper]').dataset.stepper === refocus.id;
    const match =
      Boolean(refocus.id) &&
      (buttons.find((b) => (refocus.step ? inStepper(b) && b.dataset.step === refocus.step : b.dataset.remove === refocus.id)) ||
        // "+" just hit the stock limit and disabled itself: stay on that line's stepper,
        // not the close button, so a repeated Enter can't shut the drawer.
        (refocus.step && buttons.find(inStepper)));
    (match || $('#cartClose')).focus();
  }

  const subtotal = items.reduce((sum, p) => sum + Number(p.price) * p.cartQty, 0);
  const posting = $('#buyerDelivery').value !== 'Self-Pickup';
  const fee = items.length && posting ? Number(settings.mailing) : 0;

  $('#cartSubtotal').textContent = money(subtotal);
  $('#cartMailingLabel').textContent = posting ? 'Tracked Mailing' : 'Self-Pickup';
  $('#cartMailing').textContent = posting ? money(fee) : 'Free';
  $('#cartTotal').textContent = money(subtotal + fee);

  const belowMinimum = items.length > 0 && subtotal < Number(settings.minimum);
  $('#cartHint').textContent = belowMinimum
    ? `Minimum card subtotal is ${money(settings.minimum)}.`
    : '';
  $('#checkoutOpen').disabled = !items.length || belowMinimum;
  renderCartCredit(items.length > 0);

  // With an event coming up, a reminder that collecting there is free (any order size).
  const nudge = $('#pickupNudge');
  const next = collectShows()[0];
  nudge.classList.toggle('hidden', !items.length || !next);
  if (items.length && next) {
    nudge.classList.add('done');
    $('#pickupNudgeText').innerHTML = `🛍️ <b>Free self-collect</b> at ${esc(next.venue)}, ${esc(showDayRange(next.startDate, next.endDate))}. Pick it at checkout.`;
    $('#pickupNudgeFill').parentElement.style.display = 'none';
  }

  return { subtotal, fee, total: subtotal + fee, cardCount, posting };
}

/* --------------------------------------------------------------- modals --- */

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
let modalReturnFocus = null;

/** Focusable controls in `root` that are actually rendered, skipping display:none ones
    such as an empty cart's hidden Clear Cart button. */
function focusablesIn(root) {
  return Array.from(root.querySelectorAll(FOCUSABLE)).filter((el) => el.getClientRects().length > 0);
}

/** Keeps Tab from leaving the open modal, so keyboard users can't land on the page behind it. */
function trapFocus(modal) {
  modal.onkeydown = (e) => {
    if (e.key !== 'Tab') return;
    // Looked up per keypress: the cart and the quick view re-render their contents while open.
    const focusable = focusablesIn(modal);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
}

function openModal(sel) {
  const modal = $(sel);
  // Re-opening one that's already showing (the quick view moving to a related card) must
  // not overwrite where focus goes back to, or yank focus to the close button.
  const alreadyOpen = modal.classList.contains('show');
  if (!alreadyOpen) modalReturnFocus = document.activeElement;
  modal.classList.add('show');
  trapFocus(modal);
  if (!alreadyOpen) {
    const target = focusablesIn(modal)[0];
    if (target) target.focus();
  }
}
function closeModals() {
  const quickViewWasOpen = $('#quickViewModal').classList.contains('show');
  $$('.modal-bg').forEach((m) => {
    m.classList.remove('show');
    m.onkeydown = null;
  });
  infoReturnFocus = null;
  stopPayCountdown();
  if (quickViewWasOpen) clearCardHash();
  if (modalReturnFocus && typeof modalReturnFocus.focus === 'function') modalReturnFocus.focus();
  modalReturnFocus = null;
}

// Set while a help panel is open on top of another modal (the Condition Guide from a
// Quick View): closing the panel then goes back to that modal instead of closing both.
let infoReturnFocus = null;

function openInfo(title, body) {
  const info = $('#infoModal');
  $('#infoTitle').textContent = title;
  $('#infoBody').innerHTML = body;
  info.querySelector('.modal').scrollTop = 0;
  const under = $('.modal-bg.show:not(#infoModal)');
  if (under && !info.classList.contains('show')) {
    infoReturnFocus = document.activeElement;
    info.classList.add('show');
    trapFocus(info);
    const first = focusablesIn(info)[0];
    if (first) first.focus();
    return;
  }
  openModal('#infoModal');
}

/** The close button, a backdrop tap or Escape: only the help panel when it sits on top
    of another modal, otherwise everything. */
function dismissModal() {
  const info = $('#infoModal');
  if (infoReturnFocus && info.classList.contains('show')) {
    info.classList.remove('show');
    info.onkeydown = null;
    const back = infoReturnFocus;
    infoReturnFocus = null;
    if (typeof back.focus === 'function') back.focus();
    return;
  }
  closeModals();
}

/* ----------------------------------------------------------- checkout --- */

/** Re-renders the cart totals plus whatever discount is currently applied. */
function updateCheckoutTotals() {
  const totals = renderCart();
  const discount = appliedPromo ? Math.min(appliedPromo.discount, totals.subtotal) : 0;
  const credit = renderCreditChoice(discount);

  // The breakdown above the total, so switching delivery shows why the total moved.
  $('#checkoutCardsLabel').textContent = `${totals.cardCount} card${totals.cardCount === 1 ? '' : 's'}`;
  $('#checkoutSubtotal').textContent = money(totals.subtotal);
  $('#checkoutDeliveryLabel').textContent = totals.posting ? 'Tracked Mailing' : 'Self-Pickup';
  $('#checkoutFee').textContent = totals.posting ? money(totals.fee) : 'Free';
  $('#deliveryMailPrice').textContent = `+${money(settings.mailing)}`;
  const shows = collectShows();
  $('#deliveryPickupNote').textContent = shows.length === 1 ? `At ${shows[0].venue}` : 'At one of our events';

  $('#promoDiscountRow').style.display = discount ? '' : 'none';
  $('#checkoutDiscount').textContent = `−${money(discount)}`;
  $('#creditRow').style.display = credit ? '' : 'none';
  $('#checkoutCredit').textContent = `−${money(credit)}`;
  $('#checkoutTotal').textContent = money(totals.total - discount - credit);

  return { ...totals, discount, credit, total: totals.total - discount - credit };
}

/* ------------------------------------------------------- store credit --- */

// The logged-in buyer's credit from /api/customer/me ({ enabled, every, amount, balance,
// maxShare, ... }), or null for a guest. The server works out what an order may use
// again when it's placed; this only shows it.
let customerCredit = null;

/** What credit this cart may use: up to maxShare% of its main-shop cards. */
function usableCredit() {
  const c = customerCredit;
  if (!c || !c.enabled || !(c.balance > 0)) return 0;
  const shopCards = cartItems()
    .filter((p) => p.channel !== 'claim')
    .reduce((sum, p) => sum + Number(p.price) * p.cartQty, 0);
  return Math.round(Math.max(0, Math.min(c.balance, (shopCards * c.maxShare) / 100)) * 100) / 100;
}

/** The checkout's "Use my credit" box (or the guest's how-to-earn line); returns the
    credit that applies right now. */
function renderCreditChoice(discount) {
  const rules = settings.credit || {};
  const usable = usableCredit();
  const box = $('#useCredit');
  $('#creditUse').classList.toggle('hidden', !usable);
  if (!usable) box.checked = false;
  if (usable) {
    $('#creditUseText').innerHTML = box.checked
      ? usable < customerCredit.balance
        ? `Using <b>${money(usable)}</b> of your ${money(customerCredit.balance)} store credit`
        : `Using your <b>${money(usable)}</b> store credit`
      : `Use my store credit: <b>${money(usable)}</b> off${usable < customerCredit.balance ? ` <span class="muted">(of ${money(customerCredit.balance)})</span>` : ''}`;
  }
  const guest = $('#creditGuest');
  const showGuest = rules.enabled && !customer && telegramBotUsername;
  guest.classList.toggle('hidden', !showGuest);
  if (showGuest) {
    guest.innerHTML = `🎁 Every ${moneyShort(rules.every)} you spend on store cards earns ${moneyShort(rules.amount)} credit. <button type="button" class="link-btn" data-credit-login>Log in with Telegram</button> to collect and use it.`;
  }
  return box.checked && !discount ? usable : 0;
}

/** The cart drawer's reminder that there's credit to spend. */
function renderCartCredit(hasItems) {
  const note = $('#cartCredit');
  const usable = hasItems ? usableCredit() : 0;
  note.classList.toggle('hidden', !usable);
  if (usable) {
    note.innerHTML = usable < customerCredit.balance
      ? `🎁 You have <b>${money(customerCredit.balance)}</b> store credit. Use up to <b>${money(usable)}</b> of it on this order at checkout.`
      : `🎁 You have <b>${money(customerCredit.balance)}</b> store credit to use on this order at checkout.`;
  }
}

/** Fresh balance (after logging in, or after an order used some). */
async function refreshCredit() {
  try {
    const me = await api('/api/customer/me', { method: 'GET' });
    customerCredit = me.credit || null;
  } catch {
    // Keep what we had; checkout still works without it.
  }
  if ($('#checkoutModal').classList.contains('show')) updateCheckoutTotals();
  else renderCart();
}

async function applyPromo() {
  const input = $('#promoInput');
  const msg = $('#promoMessage');
  const code = input.value.trim().toUpperCase();

  if (!code) {
    clearPromo();
    updateCheckoutTotals();
    return;
  }

  try {
    const result = await api('/api/promo/validate', {
      method: 'POST',
      body: JSON.stringify({ code, items: cartItems().map((p) => ({ id: p.id, qty: p.cartQty })) }),
    });
    appliedPromo = { code: result.code, discount: result.discount };
    msg.className = 'small promo-ok';
    msg.textContent = `"${result.code}" applied — ${money(result.discount)} off.`;
    if ($('#useCredit').checked) {
      $('#useCredit').checked = false;
      msg.textContent += ' Store credit can’t be used with a promo code, so it’s saved for next time.';
    }
  } catch (err) {
    appliedPromo = null;
    msg.className = 'small promo-error';
    msg.textContent = err.message;
  }

  updateCheckoutTotals();
}

/** "johnsmith", "t.me/johnsmith" or "https://t.me/johnsmith" -> "@johnsmith". Anything
    still malformed after that is left for validateCheckout() to flag. */
function normalizeTelegram(value) {
  let v = String(value || '')
    .trim()
    .replace(/^(https?:\/\/)?(www\.)?(t|telegram)\.me\//i, '')
    .replace(/[/?#].*$/, '');
  if (v && !v.startsWith('@')) v = '@' + v;
  return v;
}

/** Every problem with the checkout form at once, not just the first one hit, as
    { field, message } pairs (one per field). The server re-validates all of this
    independently; this is purely a friendlier UX pass. */
function validateCheckout(payload) {
  const errors = [];
  const add = (field, message) => {
    if (!errors.some((e) => e.field === field)) errors.push({ field, message });
  };
  if (!payload.buyer) add('buyerName', 'Please enter your name.');
  if (!payload.telegram && !payload.email) {
    add('buyerTelegram', 'Add a Telegram username or an email so we can reach you.');
  }
  if (payload.telegram && !/^@[A-Za-z0-9_]{4,32}$/.test(payload.telegram)) {
    add('buyerTelegram', 'Telegram username should look like @yourname.');
  }
  if (payload.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email)) {
    add('buyerEmail', 'That email address does not look valid.');
  }
  if (payload.delivery === 'Tracked Mailing' && !payload.phone) {
    add('buyerPhone', 'Please enter a contact number for the courier.');
  }
  if (payload.phone && !/^[+\d][\d\s-]{6,29}$/.test(payload.phone)) {
    add('buyerPhone', 'That phone number does not look valid.');
  }
  if (payload.delivery === 'Tracked Mailing' && !payload.address) {
    add('buyerAddress', 'Please enter your mailing address.');
  }
  if (payload.delivery === 'Self-Pickup' && !payload.pickupEvent) {
    add('buyerPickupEvent', 'Choose the event you\'ll collect at.');
  }
  return errors;
}

const CHECKOUT_FIELDS = ['buyerName', 'buyerTelegram', 'buyerEmail', 'buyerPhone', 'buyerAddress', 'buyerPickupEvent'];

/** Shows `message` under a checkout field and marks the field invalid. */
function setFieldError(id, message) {
  const field = $('#' + id);
  let note = $('#' + id + 'Error');
  if (!note) {
    note = document.createElement('p');
    note.className = 'field-error';
    note.id = id + 'Error';
    field.insertAdjacentElement('afterend', note);
  }
  note.textContent = message;
  field.setAttribute('aria-invalid', 'true');
  field.setAttribute('aria-describedby', note.id);
}

function clearFieldError(id) {
  const field = $('#' + id);
  const note = $('#' + id + 'Error');
  if (note) note.remove();
  field.removeAttribute('aria-invalid');
  field.removeAttribute('aria-describedby');
}

/** Marks every field with a problem and takes the shopper to the first one. */
function showFieldErrors(errors) {
  errors.forEach((e) => setFieldError(e.field, e.message));
  showCheckoutError(errors.length === 1 ? 'Please check the highlighted field.' : `Please check the ${errors.length} highlighted fields.`);
  const first = $('#' + errors[0].field);
  first.focus({ preventScroll: true });
  first.scrollIntoView({ behavior: scrollBehavior(), block: 'center' });
}

/** The delivery choice changes what the address and phone fields are for. */
function syncDeliveryFields() {
  const delivery = $('#buyerDelivery').value;
  const pickup = delivery === 'Self-Pickup';
  $$('input[name="deliveryChoice"]').forEach((r) => {
    r.checked = r.value === delivery;
    // The highlighted card follows a class rather than :has(:checked), which older phone
    // browsers don't support.
    r.closest('.delivery-opt').classList.toggle('is-on', r.checked);
  });
  $('#pickupEventField').classList.toggle('hidden', !pickup);
  $('#buyerAddressLabel').textContent = pickup ? 'Note (optional)' : 'Mailing address';
  $('#buyerAddress').placeholder = pickup
    ? 'Anything we should know, e.g. a friend is collecting for you'
    : 'Blk 123 Example St, #04-56, Singapore 123456';
  $('#buyerAddress').setAttribute('autocomplete', pickup ? 'off' : 'street-address');
  $('#buyerPhoneLabel').textContent = pickup ? 'Phone number (optional)' : 'Phone number';
  $('#buyerPhone').placeholder = pickup ? 'In case we need to reach you' : 'For courier tracking';
  if (pickup) {
    // Neither is required for pickup any more; a badly typed phone is still flagged on submit.
    clearFieldError('buyerAddress');
    if (!$('#buyerPhone').value.trim()) clearFieldError('buyerPhone');
  }
}

async function submitOrder() {
  const button = $('#submitOrder');
  const errorBox = $('#checkoutError');
  const items = cartItems();

  errorBox.classList.add('hidden');
  CHECKOUT_FIELDS.forEach(clearFieldError);

  if (!items.length) {
    return showCheckoutError('Your cart is empty.');
  }

  // "johnsmith" or a pasted t.me link becomes "@johnsmith" rather than an error.
  $('#buyerTelegram').value = normalizeTelegram($('#buyerTelegram').value);

  const payload = {
    buyer: $('#buyerName').value.trim(),
    telegram: $('#buyerTelegram').value,
    email: $('#buyerEmail').value.trim(),
    phone: $('#buyerPhone').value.trim(),
    address: $('#buyerAddress').value.trim(),
    delivery: $('#buyerDelivery').value,
    pickupEvent: $('#buyerDelivery').value === 'Self-Pickup' ? $('#buyerPickupEvent').value : '',
    promoCode: appliedPromo ? appliedPromo.code : '',
    useCredit: !appliedPromo && $('#useCredit').checked && usableCredit() > 0,
    source: orderSource(),
    items: items.map((p) => ({ id: p.id, qty: p.cartQty })),
  };

  // Friendly client-side checks; the server re-validates all of these. Collected up
  // front rather than returning on the first failure, so a shopper with two mistakes
  // doesn't have to resubmit twice to find the second one.
  const errors = validateCheckout(payload);
  if (errors.length) return showFieldErrors(errors);

  button.disabled = true;
  button.textContent = 'Placing order…';

  try {
    const placed = await api('/api/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    // Kept with the saved copy so a reopened confirmation can still work out its pay-by
    // time when the response carries no createdAt/expiresAt.
    const order = {
      ...placed,
      placedAt: new Date().toISOString(),
      reservationMinutes: Number(settings.reservation) || 0,
    };

    cart.clear();
    saveCart();
    clearPromo();
    writeStored(LAST_ORDER_KEY, order);
    writeStored(BUYER_KEY, {
      buyer: payload.buyer,
      telegram: payload.telegram,
      email: payload.email,
      phone: payload.phone,
      address: payload.address,
      delivery: payload.delivery,
    });
    $('#useCredit').checked = false;
    closeModals();
    showConfirmation(order);
    celebrate();
    if (customer) refreshCredit();
    await load();
  } catch (err) {
    showCheckoutError(err.message);
    // A 409 means stock moved under us (sold out, or fewer left than asked for) —
    // refresh so the cart, its limits and the total match reality.
    if (err.status === 409 || /sold|no longer listed/i.test(err.message)) load();
    // The code stopped working between "Apply" and "Place Order" — don't keep charging it.
    if (/code/i.test(err.message)) {
      clearPromo();
      updateCheckoutTotals();
    }
  } finally {
    button.disabled = false;
    button.textContent = 'Place Order';
  }
}

/** The message box above Place Order (server errors, and a pointer to field errors).
    Accepts one message or an array of them; more than one renders as a list. */
function showCheckoutError(message) {
  const box = $('#checkoutError');
  const list = Array.isArray(message) ? message : [message];
  box.innerHTML =
    list.length > 1
      ? `<ul style="margin:0;padding-left:18px">${list.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>`
      : esc(list[0]);
  box.classList.remove('hidden');
  box.scrollIntoView({ behavior: scrollBehavior(), block: 'nearest' });
}

/** A server time → ms since epoch, or NaN. SQLite writes "2026-11-30 12:47:00" in UTC
    with no zone, so that shape is read as UTC; anything else is left to Date.parse. */
function parseServerTime(value) {
  const v = String(value || '').trim();
  if (!v) return NaN;
  return Date.parse(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(v) ? v.replace(' ', 'T') + 'Z' : v);
}

/** When an unpaid order is cancelled (ms), or 0 when unpaid orders aren't cancelled.
    Prefers the server's expiresAt; otherwise createdAt (or, for an order placed on this
    device, the moment it was placed) plus Settings → Reservation Minutes. */
function payDeadline(order) {
  if (order.expiresAt === null) return 0;
  const expires = parseServerTime(order.expiresAt);
  if (!isNaN(expires)) return expires;
  const minutes = Math.round(Number(settings && settings.reservation != null ? settings.reservation : order.reservationMinutes) || 0);
  if (minutes <= 0) return 0;
  const created = parseServerTime(order.createdAt);
  const start = isNaN(created) ? parseServerTime(order.placedAt) : created;
  return isNaN(start) ? 0 : start + minutes * 60000;
}

/** "8:47 pm" in the shopper's own clock. */
function clockTime(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** The pay-by time with a live countdown (started by startPayCountdown()), or a plain
    line when unpaid orders aren't cancelled (Settings → Reservation Minutes = 0). */
function reservationNotice(order) {
  const deadline = payDeadline(order);
  if (!deadline) {
    return '<p class="pay-note">Your cards stay reserved until we confirm your payment.</p>';
  }
  return `
    <div class="notice warn pay-deadline" role="note" data-deadline="${deadline}">
      <div class="pay-deadline-head">
        <strong>Pay and send your screenshot by ${esc(clockTime(deadline))}</strong>
        <span class="pay-countdown" data-countdown></span>
      </div>
      <div data-deadline-text>
        We confirm payments by hand, so send the screenshot as soon as you've paid.
        Unpaid orders are cancelled automatically and the cards go back on sale.
      </div>
    </div>`;
}

/** Shown in place of the deadline once it has passed. */
function deadlinePassedHtml() {
  return `
    <strong>Your payment time is up, so this order may have been released.</strong><br>
    If you've already paid, send us your screenshot anyway. Payments for cancelled orders are refunded in full.
    <button type="button" class="btn pay-check" data-check-status>Check Order Status</button>`;
}

let payCountdownTimer = 0;

function stopPayCountdown() {
  clearInterval(payCountdownTimer);
  payCountdownTimer = 0;
}

/** Ticks the "mm:ss left" in `root`'s deadline notice; cleared when the modal closes. */
function startPayCountdown(root, order) {
  stopPayCountdown();
  const box = root.querySelector('[data-deadline]');
  if (!box) return;
  const deadline = Number(box.dataset.deadline);
  const tick = () => {
    const left = deadline - Date.now();
    if (left <= 0) {
      stopPayCountdown();
      box.innerHTML = deadlinePassedHtml();
      box.querySelector('[data-check-status]').onclick = () => checkOrderStatus(order);
      return;
    }
    const secs = Math.ceil(left / 1000);
    box.querySelector('[data-countdown]').textContent =
      `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')} left`;
  };
  tick();
  if (deadline > Date.now()) payCountdownTimer = setInterval(tick, 1000);
}

/** From the confirmation: look the order up in Order Tracking. */
function checkOrderStatus(order) {
  closeModals();
  openTrackOrder();
  $('#trackId').value = String(order.id || '');
  $('#trackContact').value = String(order.telegram || order.email || '');
  if ($('#trackId').value && $('#trackContact').value) lookupOrder();
}

/** File name for the saved QR, with an extension taken from its URL when there is one. */
function qrFileName(order) {
  const m = /^data:image\/(png|jpe?g|webp|gif)/i.exec(order.paynowQr) || /\.(png|jpe?g|webp|gif)(?:[?#]|$)/i.exec(order.paynowQr);
  return `PayNow-QR-${order.id}${m ? '.' + m[1].toLowerCase().replace('jpeg', 'jpg') : ''}`;
}

/**
 * The pay-now instructions. Reference is repeated as text below the QR because a
 * shopper on a phone often cannot scan a QR displayed on that same phone — they
 * need to type it into their banking app, or save the QR and upload it there.
 * order.paynow is free text the seller controls in Admin -> Settings, so it may carry
 * real payment details and must stay visible.
 */
function paymentBlock(order) {
  const contactValue = order.contactTelegram || (settings && settings.contactTelegram);
  const handle = handleOf(contactValue);
  const screenshotUrl = messageUrl(contactValue, `Hi, I've paid for order ${order.id}. Here's my payment screenshot.`);
  const pickup = order.delivery === 'Self-Pickup';

  const qr = order.paynowQr
    ? `<div class="pay-qr">
         <img src="${esc(order.paynowQr)}" alt="PayNow QR code">
         <a class="btn pay-save" href="${esc(order.paynowQr)}" download="${esc(qrFileName(order))}">
           <svg class="i i-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5"/><path d="M5 21h14"/></svg>Save QR Code
         </a>
         <p class="pay-tip">Paying on this phone? Save the QR (or press and hold it), then in your bank app choose Scan and pick it from your photos.</p>
       </div>`
    : '';

  return `
    ${reservationNotice(order)}

    <ol class="pay-steps">
      <li class="pay-step">
        <div class="pay-step-head">
          <span class="pay-step-n" aria-hidden="true">1</span>
          <strong>${order.paynowQr ? 'Scan &amp; Pay' : 'Pay By PayNow'} ${money(order.total)}</strong>
          <button type="button" class="copy-btn" data-copy="${Number(order.total || 0).toFixed(2)}" aria-label="Copy amount">Copy</button>
        </div>
        ${
          order.paynowPayee
            ? `<div class="pay-payee">Your bank app should show the recipient as <b>${esc(order.paynowPayee)}</b>. If it doesn't, stop and message us.</div>`
            : ''
        }
        ${qr}
        <div class="pay-ref">
          <span class="small muted">Reference (add it to your transfer)</span>
          <span class="pay-ref-id">${esc(order.id)}
            <button type="button" class="copy-btn" data-copy="${esc(order.id)}" aria-label="Copy order ID">Copy</button>
          </span>
        </div>
        ${order.paynow ? `<p class="pay-note">${esc(order.paynow)}</p>` : ''}
      </li>
      <li class="pay-step">
        <div class="pay-step-head">
          <span class="pay-step-n" aria-hidden="true">2</span>
          <strong>Send Your Payment Screenshot</strong>
        </div>
        ${
          screenshotUrl
            ? `<a class="checkout pay-send" href="${esc(screenshotUrl)}" target="_blank" rel="noopener">
                 <svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/></svg>Send Payment Screenshot On Telegram
               </a>
               <p class="pay-note">Opens a chat with ${esc(handle || 'us')} on Telegram. Attach the screenshot and keep the order ID in the message.</p>`
            : '<p class="pay-note">Send the payment screenshot to us on Telegram with this order ID.</p>'
        }
      </li>
    </ol>

    <div class="pay-next">
      <h4>What Happens Next</h4>
      <ol>
        <li>You send the payment screenshot on Telegram.</li>
        <li>We confirm your payment and mark your order paid.</li>
        <li>${
          pickup
            ? order.pickupLabel
              ? `Collect your cards at ${esc(order.pickupLabel)}. Show your order ID at our table.`
              : 'We confirm the pickup time and place with you on Telegram.'
            : `We mail your cards by SingPost tracked mail within ${MAIL_DAYS} and send you the tracking number on Telegram.`
        }</li>
      </ol>
    </div>

    <p class="pay-note">
      Screenshot this page to keep your order ID.
      On this device you can also reopen it from Order Tracking.
    </p>`;
}

/** Binds every Copy button inside `root`. */
function wireCopyButtons(root) {
  root.querySelectorAll('[data-copy]').forEach((b) => {
    b.onclick = () => copyText(b.dataset.copy, b);
  });
}

/** Copies `text`, falling back to a hidden textarea where the async clipboard isn't
    available (older browsers, or a page not served over https). */
async function copyText(text, button, doneMessage) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch { /* unsupported */ }
    ta.remove();
    if (button) button.focus();
    if (!ok) {
      toast('Could not copy. Please copy it by hand.', true);
      return;
    }
  }
  toast(doneMessage || `Copied ${text}`);
}

/** "Pay within 15 minutes to confirm" for a just-placed order, the clock time when it's
    reopened later, and nothing when unpaid orders aren't cancelled. */
function confirmationSubline(order) {
  const deadline = payDeadline(order);
  if (!deadline) return '';
  const left = deadline - Date.now();
  if (left <= 0) return 'The time to pay has passed.';
  const minutes = Math.round(Number(settings.reservation != null ? settings.reservation : order.reservationMinutes) || 0);
  return minutes > 0 && left > (minutes - 1) * 60000
    ? `Pay within ${minutes} minutes to confirm.`
    : `Pay by ${clockTime(deadline)} to confirm.`;
}

/** A short burst of candy confetti when an order goes through. Skipped when the
    shopper's device asks for reduced motion. */
function celebrate() {
  if (REDUCED_MOTION && REDUCED_MOTION.matches) return;
  const colors = ['#ff5fa2', '#7b5cff', '#5fd3a8', '#ffd23f', '#ffb3d4'];
  const box = document.createElement('div');
  box.className = 'confetti';
  box.setAttribute('aria-hidden', 'true');
  box.innerHTML = Array.from({ length: 40 }, (_, n) => {
    const drift = Math.round(Math.random() * 160 - 80);
    const spin = Math.round(Math.random() * 900 - 450);
    return `<i style="left:${(Math.random() * 100).toFixed(1)}%;background:${colors[n % colors.length]};animation-delay:${(Math.random() * 0.35).toFixed(2)}s;animation-duration:${(1.7 + Math.random() * 1.1).toFixed(2)}s;--drift:${drift}px;--spin:${spin}deg"></i>`;
  }).join('');
  document.body.appendChild(box);
  setTimeout(() => box.remove(), 3400);
}

function showConfirmation(order) {
  const sub = confirmationSubline(order);
  $('#confirmationSub').textContent = sub;
  $('#confirmationSub').hidden = !sub;

  $('#confirmationContent').innerHTML = `
    <div class="confirm-head">
      <div class="confirm-tick" aria-hidden="true">&check;</div>
      <h3>${esc(order.id)}</h3>
      <p class="muted">${
        payDeadline(order) && payDeadline(order) <= Date.now() ? 'This order is waiting for your payment.' : "We're holding these cards for you."
      }</p>
    </div>

    <div class="order-items">
      ${order.items
        .map((i) => {
          const tag = i.variant && i.variant !== 'Normal' ? `${i.condition}, ${i.variant}` : i.condition;
          const detail = [i.set, i.number].filter(Boolean).map(esc).join(' &middot; ');
          return `<div class="order-line">
            <img ${thumbAttrs(i.image)} alt="">
            <div class="order-line-info">
              <div class="order-line-name">${esc(i.name)}</div>
              <div class="small muted">${detail ? detail + ' &middot; ' : ''}${esc(tag)}</div>
            </div>
            <b>${money(i.price)}</b>
          </div>`;
        })
        .join('')}
      ${
        order.discount
          ? `<div class="summary"><span>Discount (${esc(order.promoCode)})</span><span>−${money(order.discount)}</span></div>`
          : ''
      }
      ${
        order.creditUsed
          ? `<div class="summary"><span>Store credit</span><span>−${money(order.creditUsed)}</span></div>`
          : ''
      }
      <div class="summary"><span>${esc(order.delivery)}</span><span>${money(order.fee)}</span></div>
      ${order.pickupLabel ? `<div class="summary"><span>📍 Collect at</span><span>${esc(order.pickupLabel)}</span></div>` : ''}
      <div class="summary total"><span>Total</span><span>${money(order.total)}</span></div>
    </div>

    ${paymentBlock(order)}

    ${channelJoinHtml('order')}

    <button class="checkout" id="confirmationDone">Continue Shopping</button>`;

  wireCopyButtons($('#confirmationContent'));
  openModal('#confirmationModal');
  startPayCountdown($('#confirmationContent'), order);
  $('#confirmationDone').onclick = () => {
    closeModals();
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
  };
}

/* ---------------------------------------------------------------- wiring --- */

const backToTopBtn = $('#backToTop');
if (backToTopBtn) {
  window.addEventListener(
    'scroll',
    () => backToTopBtn.classList.toggle('show', window.scrollY > 600),
    { passive: true }
  );
  backToTopBtn.onclick = () => window.scrollTo({ top: 0, behavior: scrollBehavior() });
}

// Typing in search waits for a short pause before re-rendering; the selects apply at once.
let searchTimer = 0;
['storeSearch', 'storeSet', 'storePrice', 'storeCondition', 'storeVariant', 'storePriceRange', 'storeSale'].forEach((id) => {
  $('#' + id).addEventListener('input', () => {
    if (id === 'storePrice') sortChosen = true;
    clearTimeout(searchTimer);
    const apply = () => {
      currentPage = 1;
      renderProducts();
    };
    if (id === 'storeSearch') searchTimer = setTimeout(apply, 150);
    else apply();
  });
});

/** Clears every catalogue filter back to its default — used whenever a nav link means
    "start over," so a set filter picked earlier doesn't silently keep narrowing results
    the shopper thinks they've left behind. */
function resetFilters() {
  $('#storeSearch').value = '';
  $('#storeSet').value = '';
  $('#storePrice').value = 'new';
  sortChosen = false;
  $('#storeCondition').value = '';
  $('#storeVariant').value = '';
  $('#storePriceRange').value = '';
  $('#storeSale').value = '';
}

function goToAllCards(e) {
  if (STORE_MODE === 'leftovers') return; // plain link to the main store
  e.preventDefault();
  resetFilters();
  currentPage = 1;
  renderProducts();
  $('#catalogue').scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
}

function goToLatestDrop(e) {
  if (STORE_MODE === 'leftovers') return; // plain link to /#latest
  e.preventDefault();
  resetFilters();
  $('#storePrice').value = 'new';
  sortChosen = true; // "Latest" stays newest first even if a set is picked next
  currentPage = 1;
  renderProducts();
  $('#catalogue').scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
}

$$('[data-nav="all-cards"]').forEach((a) => (a.onclick = goToAllCards));
$('#latestDrop').onclick = goToLatestDrop;
$('#heroLatest').onclick = goToLatestDrop;
$('#newSeeAll').onclick = goToLatestDrop;
$$('[data-latest]').forEach((a) => (a.onclick = goToLatestDrop));

$('#heroSearchForm').onsubmit = (e) => {
  e.preventDefault();
  closeSuggest();
  resetFilters();
  $('#storeSearch').value = $('#heroSearch').value.trim();
  // Rendered straight away (not via the debounced 'input'), so the scroll lands on the results.
  clearTimeout(searchTimer);
  currentPage = 1;
  renderProducts();
  $('#heroSearch').blur(); // put the phone keyboard away so the results are visible
  $('#catalogue').scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
};

// Enter (the keyboard's Search key on phones) shows the results now and hides the keyboard.
$('#storeSearch').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  clearTimeout(searchTimer);
  currentPage = 1;
  renderProducts();
  $('#storeSearch').blur();
  $('#catalogue').scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
});

// Phones get the shorter search hint, so it isn't cut off.
if (window.matchMedia && window.matchMedia('(max-width:600px)').matches) {
  $$('[data-short-placeholder]').forEach((input) => (input.placeholder = input.dataset.shortPlaceholder));
}

// During the "✓ Added" flash the cart bar's button goes straight to checkout.
$('#cartBarOpen').onclick = () => {
  const flashing = $('#cartBar').classList.contains('flash');
  endCartBarFlash();
  $('#cartOpen').click();
  if (flashing && !$('#checkoutOpen').disabled) $('#checkoutOpen').click();
};

// The card rails ("Fresh Drops", "Still Thinking About These?") and their arrow buttons.
const RAILS = [
  ['#highlightsSection', '#hlRail'],
  ['#newSection', '#newRail'],
  ['#recentSection', '#recentRail'],
];

/** Greys out the arrow at either end, and hides both when everything already fits. */
function updateRailArrows() {
  for (const [sectionSel, railSel] of RAILS) {
    const rail = $(railSel);
    const arrows = $(`${sectionSel} .rail-arrows`);
    if (!rail || !arrows) continue;
    const max = rail.scrollWidth - rail.clientWidth;
    arrows.classList.toggle('hidden', max <= 4);
    $(`${sectionSel} [data-rail-scroll="-1"]`).disabled = rail.scrollLeft <= 4;
    $(`${sectionSel} [data-rail-scroll="1"]`).disabled = rail.scrollLeft >= max - 4;
  }
}
for (const [sectionSel, railSel] of RAILS) {
  $$(`${sectionSel} [data-rail-scroll]`).forEach((b) => {
    b.onclick = () => {
      const rail = $(railSel);
      rail.scrollBy({ left: Number(b.dataset.railScroll) * Math.max(240, rail.clientWidth * 0.8), behavior: scrollBehavior() });
      // Some browsers skip scroll events during smooth scrolling; refresh once it settles.
      setTimeout(updateRailArrows, 500);
    };
  });
  $(railSel).addEventListener('scroll', updateRailArrows, { passive: true });
}
window.addEventListener('resize', updateRailArrows);

function closeMobileNavMenu() {
  $('#mobileNavMenu').classList.add('hidden');
  $('#mobileNav').setAttribute('aria-expanded', 'false');
}

$('#mobileNav').onclick = (e) => {
  e.stopPropagation();
  const menu = $('#mobileNavMenu');
  const willOpen = menu.classList.contains('hidden');
  menu.classList.toggle('hidden', !willOpen);
  $('#mobileNav').setAttribute('aria-expanded', String(willOpen));
};

$('#mobileAllCards').onclick = (e) => {
  closeMobileNavMenu();
  goToAllCards(e);
};
$('#mobileLatestDrop').onclick = (e) => {
  closeMobileNavMenu();
  goToLatestDrop(e);
};

function closeBrowseSetsMenu() {
  $('#browseSetsMenu').classList.add('hidden');
  $('#browseSets').setAttribute('aria-expanded', 'false');
}

$('#browseSets').onclick = (e) => {
  e.stopPropagation();
  const menu = $('#browseSetsMenu');
  const willOpen = menu.classList.contains('hidden');
  menu.classList.toggle('hidden', !willOpen);
  $('#browseSets').setAttribute('aria-expanded', String(willOpen));
  if (willOpen) {
    // Fresh state each time it opens, so a search left over from last time doesn't
    // silently hide sets the next visit.
    $('#browseSetsSearch').value = '';
    renderBrowseSetsList(browseSetGroups);
    // Only with a mouse: on a phone, focusing pops the keyboard up over the list.
    if (window.matchMedia && window.matchMedia('(pointer:fine)').matches) $('#browseSetsSearch').focus();
  }
};

document.addEventListener('click', (e) => {
  if (!e.target.closest('.nav-dropdown')) {
    closeBrowseSetsMenu();
    closeMobileNavMenu();
  }
});

$('#tabCart').onclick = () => $('#cartOpen').click();
$('#tabCards').onclick = (e) => goToAllCards(e);
$$('.tabbar [data-tab]').forEach((t) =>
  t.classList.toggle('current', t.dataset.tab === (STORE_MODE === 'leftovers' ? 'leftovers' : 'home'))
);

$('#cartOpen').onclick = () => {
  const drawer = $('#cartDrawer');
  cartReturnFocus = document.activeElement;
  drawer.classList.add('show');
  $('#overlay').classList.add('show');
  trapFocus(drawer);
  const target = focusablesIn(drawer)[0];
  if (target) target.focus();
};

let cartReturnFocus = null;

function closeCart() {
  const drawer = $('#cartDrawer');
  drawer.classList.remove('show');
  drawer.onkeydown = null;
  $('#overlay').classList.remove('show');
  if (cartReturnFocus && typeof cartReturnFocus.focus === 'function') cartReturnFocus.focus();
  cartReturnFocus = null;
}
$('#cartClose').onclick = closeCart;
$('#overlay').onclick = closeCart;

$('#cartClearAll').onclick = () => {
  // It sits right beside the close button, so a mis-tap mustn't wipe a whole cart.
  if (!window.confirm('Remove all cards from your cart?')) return;
  cart.clear();
  commitCartChange();
  $('#cartClose').focus(); // the Clear Cart button just hid itself
};

$('#buyerDelivery').addEventListener('change', () => {
  syncDeliveryFields();
  updateCheckoutTotals();
});
$$('input[name="deliveryChoice"]').forEach((radio) => {
  radio.addEventListener('change', () => {
    if (!radio.checked) return;
    $('#buyerDelivery').value = radio.value;
    $('#buyerDelivery').dispatchEvent(new Event('change'));
  });
});
// A field's error goes away as soon as the shopper starts fixing it.
CHECKOUT_FIELDS.forEach((id) => $('#' + id).addEventListener('input', () => clearFieldError(id)));
$('#checkoutEditCart').onclick = () => {
  closeModals();
  $('#cartOpen').click();
};
$('#buyerTelegram').addEventListener('blur', () => {
  $('#buyerTelegram').value = normalizeTelegram($('#buyerTelegram').value);
});

// Details from this device's last order fill in once per visit, and only into empty fields.
let checkoutPrefilled = false;
function prefillCheckout() {
  if (checkoutPrefilled) return;
  checkoutPrefilled = true;
  const saved = readStored(BUYER_KEY);
  if (!saved) return;
  const fields = { buyerName: saved.buyer, buyerTelegram: saved.telegram, buyerEmail: saved.email, buyerPhone: saved.phone, buyerAddress: saved.address };
  Object.keys(fields).forEach((id) => {
    const el = $('#' + id);
    if (typeof fields[id] === 'string' && fields[id] && !el.value.trim()) el.value = fields[id];
  });
  const delivery = $('#buyerDelivery');
  if (Array.from(delivery.options).some((o) => o.value === saved.delivery)) delivery.value = saved.delivery;
}

$('#checkoutOpen').onclick = () => {
  closeCart();
  if (customer && customer.username && !$('#buyerTelegram').value.trim()) {
    $('#buyerTelegram').value = '@' + customer.username;
  }
  prefillCheckout();
  syncDeliveryFields();
  updateCheckoutTotals();
  $('#checkoutError').classList.add('hidden');
  openModal('#checkoutModal');
};

/** Quick View → Share: the phone's share sheet (Telegram, WhatsApp…) where there is one,
    otherwise the link is copied. */
$('#quickViewShare').onclick = async () => {
  const p = products.find((x) => x.id === quickViewId);
  if (!p) return;
  // The card's own page: its link preview shows this card, and once it sells the page
  // still knows the name, so it can find other copies.
  const url = `${location.origin}/card/${encodeURIComponent(p.id)}`;
  if (navigator.share) {
    try {
      await navigator.share({ title: `${p.name} · ${money(p.price)}`, text: `${p.name} for ${money(p.price)} at Crazed TCG`, url });
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return; // the shopper closed the share sheet
    }
  }
  copyText(url, $('#quickViewShare'), 'Link copied');
};

$('#promoApply').onclick = applyPromo;
// Ticking "use my credit" while a promo code is on swaps the code for the credit (the
// two don't combine).
$('#useCredit').onchange = () => {
  if ($('#useCredit').checked && appliedPromo) {
    clearPromo();
    $('#promoMessage').className = 'small';
    $('#promoMessage').textContent = 'Promo code removed: store credit and promo codes can’t be combined.';
  }
  updateCheckoutTotals();
};
document.addEventListener('click', (e) => {
  if (!e.target.closest('[data-credit-login]')) return;
  renderAccountBody();
  openModal('#accountModal');
});
$('#promoInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    applyPromo();
  }
});

$('#submitOrder').onclick = submitOrder;

$$('.modal-close').forEach((b) => (b.onclick = dismissModal));
// A data-sticky modal (the order confirmation, with the order ID and payment details)
// only closes from its own buttons, never from a stray backdrop tap or Escape.
$$('.modal-bg').forEach((m) => {
  m.onclick = (e) => {
    if (e.target === m && !m.hasAttribute('data-sticky')) dismissModal();
  };
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (infoReturnFocus && $('#infoModal').classList.contains('show')) dismissModal();
    else if (!$('.modal-bg.show[data-sticky]')) closeModals();
    closeCart();
    closeBrowseSetsMenu();
    closeMobileNavMenu();
    setFacetsOpen(false);
  }
});

/** Settings hold either "@handle" or a full link; both become a t.me URL. */
/** 417 -> "417", 2,083 -> "2,000+", 12,640 -> "12,600+": a round figure that stays true for a while. */
function roundedCount(n) {
  if (n < 1000) return n.toLocaleString('en-US');
  return (Math.floor(n / 100) * 100).toLocaleString('en-US') + '+';
}

function telegramUrl(value) {
  const v = String(value || '').trim();
  if (!v) return '';
  if (/^https?:\/\//i.test(v)) return v;
  return `https://t.me/${encodeURIComponent(v.replace(/^@/, ''))}`;
}

/** "@name", "name" or a t.me/name link -> "@name"; '' for anything else (a group invite link). */
function handleOf(value) {
  const v = String(value || '').trim();
  const m =
    /^@?([A-Za-z0-9_]{4,32})$/.exec(v) ||
    /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/([A-Za-z0-9_]{4,32})\/?$/i.exec(v);
  return m ? '@' + m[1] : '';
}

/** A link to message `value` on Telegram, with `text` typed in for the buyer when it's a
    plain username (t.me/<name>?text=). '' when no contact is set. */
function messageUrl(value, text) {
  const handle = handleOf(value);
  if (!handle) return telegramUrl(value);
  return `https://t.me/${encodeURIComponent(handle.slice(1))}${text ? '?text=' + encodeURIComponent(text) : ''}`;
}

/** Settings → Contact Telegram: who buyers message with questions. */
function contactUrl(text) {
  return messageUrl(settings && settings.contactTelegram, text);
}

/** "@name" when the contact is a username, otherwise "us". */
function contactLabel() {
  return handleOf(settings && settings.contactTelegram) || 'us';
}

/** "Message @name" as a link, or `fallback` text when no contact is set. */
function contactLinkHtml(text, fallback) {
  const url = contactUrl(text);
  return url
    ? `<a class="text-link" href="${esc(url)}" target="_blank" rel="noopener">${esc(contactLabel())}</a>`
    : esc(fallback);
}

/** Points every Telegram link at the right channel once settings arrive: the main
    channel for "Join our Telegram" and the claim sale channel for anything about
    claims. Missing ones toast instead of 404ing. */
function wireTelegramLinks() {
  const bind = (el, url, missing) => {
    if (url) {
      el.href = url;
      el.target = '_blank';
      el.rel = 'noopener';
      el.onclick = null;
    } else {
      el.onclick = (e) => {
        e.preventDefault();
        toast(missing, true);
      };
    }
  };
  const main = telegramUrl(settings.telegram);
  const claim = telegramUrl(settings.claimTelegram) || main;
  // The hero button shows the bigger audience: usually the claim sale channel.
  // "Join 2,000+ collectors on Telegram", linked to whichever channel has those members.
  const mainCount = Number(settings.channelMembers) || 0;
  const claimCount = settings.claimTelegram ? Number(settings.claimChannelMembers) || 0 : 0;
  const useClaim = STORE_MODE === 'leftovers' || claimCount > mainCount;
  bind($('#joinTelegram'), useClaim ? claim : main, 'No Telegram channel is configured yet.');
  const members = useClaim ? claimCount : mainCount;
  if (members >= 50) $('#joinTelegram').textContent = `Join ${roundedCount(members)} collectors on Telegram`;
  $$('[data-main-link]').forEach((a) => bind(a, main, 'No Telegram channel is configured yet.'));
  $$('[data-claim-link]').forEach((a) => bind(a, claim, 'No claim sale channel is configured yet.'));

  // "Message us" links stay hidden until Settings → Contact Telegram is filled in.
  const contact = contactUrl();
  $$('[data-contact-link]').forEach((a) => {
    a.hidden = !contact;
    if (contact) bind(a, contact);
  });
  $$('[data-contact-wrap]').forEach((el) => (el.hidden = !contact));
  $$('[data-contact-handle]').forEach((el) => {
    if (el.dataset.fallback === undefined) el.dataset.fallback = el.textContent;
    el.textContent = handleOf(settings.contactTelegram) || el.dataset.fallback;
  });
}
/** "2026-10-22" -> "22 Oct Sale". */
function claimSaleLabel(date) {
  const [y, m, d] = String(date).split('-').map(Number);
  if (!y || !m || !d) return 'Claim Sale';
  return `${d} ${SHOW_MONTHS[m - 1] || ''} Sale`;
}

function applyStoreMode() {
  const leftovers = STORE_MODE === 'leftovers';
  $$('[data-store-link]').forEach((a) => a.classList.toggle('current', a.dataset.storeLink === STORE_MODE));
  if (!leftovers) return;

  $$('[data-nav="all-cards"], #mobileAllCards').forEach((a) => (a.href = '/'));
  $$('#latestDrop, #mobileLatestDrop, [data-latest]').forEach((a) => (a.href = '/#latest'));

  document.body.classList.add('store-leftovers');
  $('.hero h1').innerHTML = 'Claim sale <em>leftovers!</em>';
  $('.hero p').textContent = 'Cards nobody claimed in our Telegram sales, still at claim prices. One copy each, so snooze, you lose!';
  $('#heroLatest').closest('.hero-links').innerHTML =
    '<a href="/">Browse All Cards</a><span aria-hidden="true">&middot;</span><a href="#" id="joinTelegram">Join The Claim Channel</a>';
  $('#catalogue .section-head h2').innerHTML = '<span class="h-emoji" aria-hidden="true">🎁</span>Leftover Loot';
  $('#catalogue .section-head p').textContent = 'Each card links to its Telegram post, so you can check its condition.';
  $('#leftoversPromo').classList.add('hidden');
  $('#heroBubble').textContent = 'last chance cards!';
  $('#newSection').classList.add('hidden');
  // The leftover cards come straight after the banner; trade shows follow them.
  $('#catalogue').after($('#showsSection'));
}

/** On the main shop, a strip pointing to /leftovers whenever there are any. */
function renderLeftoversPromo() {
  const box = $('#leftoversPromo');
  if (!box || STORE_MODE === 'leftovers') return;
  const n = products.filter((p) => p.channel === 'claim').length;
  box.classList.toggle('hidden', !n);
  $('#leftoversCount').textContent = `${n} unclaimed card${n === 1 ? '' : 's'} from our Telegram sales, still at claim prices.`;
}

applyStoreMode();
wireTelegramLinks();
renderRecent(); // from the saved copies, before the cards load
$('#year').textContent = new Date().getFullYear();

$('#facetsOpen').onclick = () => setFacetsOpen(true);
$('#facetsClose').onclick = () => setFacetsOpen(false);
$('#facetsDone').onclick = () => setFacetsOpen(false);
$('#facetsScrim').onclick = () => setFacetsOpen(false);
$('#facetsClear').onclick = clearAllFilters;

/* ---------------------------------------------------------- help panels --- */

// Every help panel's copy lives here, so the shop's policies are easy to find and edit.
// Each body is built when the panel opens, because the fees and contact come from
// Admin → Settings. Links inside use data-info / data-track-order (see the click
// handler below), so one panel can point to another.
const INFO_PAGES = {
  condition: {
    title: 'Condition Guide',
    body: () => `
      <div class="order-items">
        ${Object.keys(CONDITION_NOTES)
          .map(
            (c) =>
              `<div class="summary"><span><b>${c}</b> &mdash; ${esc(CONDITION_NAMES[c])}</span><span>${esc(CONDITION_NOTES[c])}</span></div>`
          )
          .join('')}
      </div>
      <div class="notice" style="margin-top:12px">
        Every listing states its condition. Most pictures are reference images; a listing with a photo
        of the actual card says so in its details.
        ${
          contactUrl()
            ? `<a class="text-link" href="${esc(contactUrl('Hi, could I see real photos of a card before I order?'))}" target="_blank" rel="noopener">Ask before ordering</a> if you need extra photos.`
            : 'Ask before ordering if you need extra photos.'
        }
      </div>`,
  },

  shipping: {
    title: 'Shipping & Pickup',
    body: () => `
      <div class="order-items info-rows">
        <div class="summary"><span><b>Tracked Mailing</b></span><span>${money(settings.mailing)} per order</span></div>
        <div class="summary"><span><b>Self-Pickup</b></span><span>Free</span></div>
        <div class="summary"><span><b>Carrier</b></span><span>SingPost tracked mail</span></div>
        <div class="summary"><span><b>When It's Mailed</b></span><span>Within ${MAIL_DAYS} after your payment is confirmed</span></div>
        <div class="summary"><span><b>Tracking Number</b></span><span>Sent to you on Telegram</span></div>
      </div>
      <div class="notice" style="margin-top:12px">
        One mailing fee per order, however many cards you buy.
        You can also collect for free at one of our events (listed on the home page). Choose
        Self-Collect at checkout and pick the event, and your cards will be waiting at our table.
        ${Number(settings.minimum) > 0 ? `<br><br>Minimum card subtotal to check out: ${money(settings.minimum)}.` : ''}
      </div>
      <p class="info-more"><button type="button" class="link-btn" data-track-order>Track My Order</button>
        &middot; <button type="button" class="link-btn" data-info="returns">Returns &amp; Refunds</button></p>`,
  },

  returns: {
    title: 'Returns & Refunds',
    body: () => `
      <div class="info-list">
        <section>
          <h4>Change Of Mind</h4>
          <p>All sales are final for change of mind, so please check the condition and edition before you order.
            Not sure about a card? Message us first.</p>
        </section>
        <section>
          <h4>Damaged Or Not As Described</h4>
          <p>If a card arrives damaged or isn't as described, message us within 48 hours of delivery with photos,
            and we'll give you a refund or a replacement.</p>
        </section>
        <section>
          <h4>Missing Parcel</h4>
          <p>If your parcel goes missing, message us with your order ID and we'll trace it with SingPost.</p>
        </section>
        <section>
          <h4>Paid After Your Order Was Cancelled</h4>
          <p>Unpaid orders are cancelled automatically${reservationMinutesText(' after ')} and the cards go back on sale.
            If your payment reaches us after that, we refund it in full.</p>
        </section>
      </div>
      <div class="notice" style="margin-top:14px">
        To ask for a refund or replacement, message ${contactLinkHtml('Hi, I need help with order ', 'us on Telegram')}
        with your order ID.
      </div>`,
  },

  faq: {
    title: 'FAQ',
    body: () => {
      const minutes = Math.round(Number(settings.reservation) || 0);
      const qa = [
        [
          'How do I pay?',
          `By PayNow. After you place your order we show you the amount to pay and your order ID.
           Pay the total with the order ID as the reference, then send us the payment screenshot on Telegram.`,
        ],
        [
          'How long do I have to pay?',
          minutes > 0
            ? `Please pay within ${minutes} minutes of placing your order. Unpaid orders are cancelled automatically and
               the cards go back on sale. If you pay after that, we refund you in full.`
            : 'Your cards stay reserved until we confirm your payment, but please pay as soon as you can.',
        ],
        [
          'How much is shipping, and when is my order mailed?',
          `Tracked mailing is ${money(settings.mailing)} per order, however many cards you buy. We mail orders by
           SingPost tracked mail within ${MAIL_DAYS} after your payment is confirmed, and send you the tracking
           number on Telegram.`,
        ],
        [
          'Can I collect my cards instead?',
          `Yes, for free, at one of our events (listed on the home page). Choose Self-Collect at checkout and pick
           the event. Claim sale buyers can choose it for their claims on the My Claims page.`,
        ],
        [
          'What do NM, LP, MP and HP mean?',
          `They're the card's condition, from Near Mint to Heavily Played. Every listing states the condition of the
           card you'll receive. <button type="button" class="link-btn" data-info="condition">See the Condition Guide</button>`,
        ],
        [
          'Is the picture the actual card?',
          `Usually it's a reference image of that card. The condition on the listing is the condition of the copy
           you'll receive, and a listing with a photo of the actual card says so. Want real photos?
           ${contactUrl() ? `Message ${contactLinkHtml('Hi, could I see real photos of ', 'us')} before you order.` : 'Ask us before you order.'}`,
        ],
        [
          'What are claim sales?',
          `We post cards in our Telegram claim sale channel and you claim them right there.
           Log in on <a class="text-link" href="/account">My Claims</a> to see what you've claimed and what you owe.
           Cards nobody claims show up on <a class="text-link" href="/leftovers">Claim Sale Leftovers</a>.`,
        ],
        ...(settings.credit && settings.credit.enabled
          ? [[
              'How does store credit work?',
              `Every ${moneyShort(settings.credit.every)} you spend on cards in our online store earns you
               ${moneyShort(settings.credit.amount)} of store credit, added up across all your paid orders. Claim sales,
               claim sale leftovers and postage don't count. Log in with Telegram to see your balance on <a class="text-link" href="/account">My Account</a>
               and tick "Use my store credit" at checkout. Credit can pay for up to ${settings.credit.maxShare}% of the
               store cards in an order (not leftovers), can't be combined with a promo code, and stays as long as you order at least once
               every ${settings.credit.expiryMonths} months.`,
            ]]
          : []),
        [
          'How do I track my order?',
          `Use <button type="button" class="link-btn" data-track-order>Order Tracking</button> with your order ID and the
           Telegram username or email you checked out with. Once your order is mailed, we also send you the tracking
           number on Telegram.`,
        ],
        [
          'How do I contact you?',
          contactUrl()
            ? `Message ${contactLinkHtml('Hi, ', 'us')} on Telegram. If it's about an order, include your order ID.`
            : 'Message us through our Telegram channel. If it\'s about an order, include your order ID.',
        ],
      ];
      return `
        <div class="faq">
          ${qa.map(([q, a]) => `<details class="faq-item"><summary>${esc(q)}</summary><div class="faq-a">${a}</div></details>`).join('')}
        </div>
        <p class="info-more"><button type="button" class="link-btn" data-info="returns">Returns &amp; Refunds</button>
          &middot; <button type="button" class="link-btn" data-info="shipping">Shipping &amp; Pickup</button></p>`;
    },
  },

  about: {
    title: 'About Us',
    body: () => `
      <div class="info-about">
        <img src="${LOGO}" alt="" width="56" height="56">
        <p>Crazed TCG is a Singapore-based shop selling Pokémon card singles. Besides this web shop, we run live
          claim sales on Telegram and bring our binders to trade shows and card events.</p>
      </div>
      <div class="info-actions">
        <a class="btn-outline" href="#" data-claim-link>Join The Claim Channel</a>
        ${tradeShows.length ? '<a class="btn-outline" href="#showsSection" data-shows-link>Find Us In Person</a>' : ''}
        ${contactUrl() ? `<a class="btn-outline" href="${esc(contactUrl())}" target="_blank" rel="noopener">Message ${esc(contactLabel())}</a>` : ''}
      </div>`,
  },
};

/** " after 15 minutes" style text for Settings → Reservation Minutes, or '' when it's 0. */
function reservationMinutesText(prefix) {
  const minutes = Math.round(Number(settings.reservation) || 0);
  return minutes > 0 ? `${prefix}${minutes} minutes` : '';
}

function openInfoPage(key) {
  const page = INFO_PAGES[key];
  if (!page) return;
  openInfo(page.title, page.body());
  wireTelegramLinks(); // the About panel's channel button
  const shows = $('#infoBody [data-shows-link]');
  if (shows) {
    shows.onclick = (e) => {
      e.preventDefault();
      closeModals();
      $('#showsSection').scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
    };
  }
}

// One handler for every help link: the footer, the phone menu, the Quick View and links
// inside the panels themselves.
document.addEventListener('click', (e) => {
  if (e.target.closest('#mobileNavMenu a')) closeMobileNavMenu();
  const info = e.target.closest('[data-info]');
  const track = e.target.closest('[data-track-order]');
  if (!info && !track) return;
  e.preventDefault();
  if (track) openTrackOrder();
  else openInfoPage(info.dataset.info);
});

/* ------------------------------------------------------------- tracking --- */

function openTrackOrder() {
  // From inside a help panel: swap the panel for the tracker rather than stacking them.
  if ($('#infoModal').classList.contains('show')) closeModals();
  // Starts from this device's last order, if there is one.
  const last = readStored(LAST_ORDER_KEY);
  const lastOk = Boolean(last && last.id && Array.isArray(last.items));
  $('#trackId').value = lastOk ? String(last.id) : '';
  $('#trackContact').value = lastOk ? String(last.telegram || last.email || '') : '';
  $('#trackLastOrder').classList.toggle('hidden', !lastOk);
  $('#trackError').classList.add('hidden');
  $('#trackResult').innerHTML = '';
  openModal('#trackModal');
}

/** The saved confirmation, but only while the order still needs paying: a paid or
    cancelled order shows its live status instead of "pay within 15 minutes". */
$('#trackLastOrder').onclick = async () => {
  const last = readStored(LAST_ORDER_KEY);
  if (!last || !last.id || !Array.isArray(last.items)) return;
  const button = $('#trackLastOrder');
  const contact = String(last.telegram || last.email || '');
  let live = null;
  if (contact) {
    button.disabled = true;
    button.textContent = 'Checking…';
    try {
      live = await api(
        `/api/orders/lookup?id=${encodeURIComponent(last.id)}&contact=${encodeURIComponent(contact)}`,
        { method: 'GET' }
      );
    } catch {
      live = null; // offline or rate-limited: fall back to the saved copy
    } finally {
      button.disabled = false;
      button.textContent = 'Show My Last Order';
    }
  }

  if (live && live.status && live.status !== 'awaiting payment') {
    $('#trackError').classList.add('hidden');
    $('#trackResult').innerHTML = orderCardHtml(live);
    wireCopyButtons($('#trackResult'));
    return;
  }
  closeModals();
  showConfirmation(
    live
      ? {
          ...last,
          status: live.status,
          createdAt: live.createdAt || last.createdAt,
          expiresAt: live.expiresAt !== undefined ? live.expiresAt : last.expiresAt,
        }
      : last
  );
};

async function lookupOrder() {
  const button = $('#trackSubmit');
  const errorBox = $('#trackError');
  errorBox.classList.add('hidden');
  $('#trackResult').innerHTML = '';

  const id = $('#trackId').value.trim();
  const contact = $('#trackContact').value.trim();
  if (!id || !contact) {
    errorBox.textContent = 'Enter your order ID and the Telegram handle or email you checked out with.';
    errorBox.classList.remove('hidden');
    return;
  }

  button.disabled = true;
  button.textContent = 'Looking up…';
  try {
    const o = await api(
      `/api/orders/lookup?id=${encodeURIComponent(id)}&contact=${encodeURIComponent(contact)}`,
      { method: 'GET' }
    );
    $('#trackResult').innerHTML = orderCardHtml(o);
    wireCopyButtons($('#trackResult'));
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.classList.remove('hidden');
  } finally {
    button.disabled = false;
    button.textContent = 'Look Up Order';
  }
}

$('#trackSubmit').onclick = lookupOrder;

// Same steps and labels as the buyer's account page (account.js FLOW / STATUS).
const ORDER_FLOW = ['awaiting payment', 'paid', 'packed', 'mailed', 'completed'];
const ORDER_STEP_LABELS = {
  'awaiting payment': 'Invoiced',
  paid: 'Paid',
  packed: 'Packed',
  mailed: 'Mailed',
  completed: 'Delivered',
};

function orderProgressHtml(status) {
  const at = ORDER_FLOW.indexOf(status);
  if (at < 0) return '';
  return `<ol class="order-progress" aria-label="Order progress">${ORDER_FLOW.map(
    (s, i) =>
      `<li class="${i < at ? 'done' : i === at ? 'now' : ''}"${i === at ? ' aria-current="step"' : ''}>
         <span class="op-dot" aria-hidden="true"></span><span class="op-label">${esc(ORDER_STEP_LABELS[s])}</span>
       </li>`
  ).join('')}</ol>`;
}

/** One plain sentence on where the order is and what, if anything, the buyer should do. */
function orderStatusNote(o) {
  const pickup = o.delivery === 'Self-Pickup';
  switch (o.status) {
    case 'awaiting payment':
      return `We haven't received your payment yet. Pay ${money(o.total)} by PayNow with <b>${esc(o.id)}</b> as the
        reference, then send the screenshot to ${contactLinkHtml(`Hi, I've paid for order ${o.id}.`, 'us on Telegram')}.`;
    case 'paid':
      return pickup
        ? "Payment received. We're getting your cards ready for pickup."
        : `Payment received. We're packing your cards, and they'll be mailed within ${MAIL_DAYS}.`;
    case 'packed':
      return pickup
        ? "Your cards are packed. We'll confirm the pickup time and place with you on Telegram."
        : 'Your cards are packed and will be mailed soon.';
    case 'mailed':
      return 'Your cards are on their way by SingPost tracked mail.';
    case 'completed':
      return pickup ? 'Collected. Thanks for shopping with us!' : 'Delivered. Thanks for shopping with us!';
    case 'cancelled':
      return `This order was cancelled and its cards went back on sale. If you already paid, message
        ${contactLinkHtml(`Hi, I paid for order ${o.id} but it was cancelled.`, 'us on Telegram')} with the order ID and
        we'll refund you in full.`;
    default:
      return '';
  }
}

/** The SingPost tracking number, with a link to track it when the server sends one. */
function orderTrackingHtml(o) {
  const number = String(o.trackingNumber || '').trim();
  if (!number) return '';
  const url = /^https?:\/\//i.test(String(o.trackingUrl || '')) ? o.trackingUrl : '';
  return `<div class="order-tracking">
      <span class="small muted">Tracking number</span>
      <span class="order-tracking-row"><b>${esc(number)}</b>
        <button type="button" class="copy-btn" data-copy="${esc(number)}" aria-label="Copy tracking number">Copy</button>
        ${url ? `<a class="text-link" href="${esc(url)}" target="_blank" rel="noopener">Track Parcel &nearr;</a>` : ''}
      </span>
    </div>`;
}

function orderCardHtml(o) {
  const note = orderStatusNote(o);
  return `
    <div class="order-items">
      <div class="summary"><span><b>${esc(o.id)}</b></span><span class="status order-${slug(o.status)}">${esc(o.status)}</span></div>
      ${orderProgressHtml(o.status)}
      ${note ? `<p class="order-note${o.status === 'awaiting payment' ? ' warn' : ''}">${note}</p>` : ''}
      ${orderTrackingHtml(o)}
      ${o.items
        .map(
          (i) =>
            `<div class="summary"><span>${esc(i.name)} &middot; ${esc(i.condition)}</span><span>${money(i.price)}</span></div>`
        )
        .join('')}
      ${
        o.discount
          ? `<div class="summary"><span>Discount (${esc(o.promoCode)})</span><span>−${money(o.discount)}</span></div>`
          : ''
      }
      ${
        o.creditUsed
          ? `<div class="summary"><span>Store credit</span><span>−${money(o.creditUsed)}</span></div>`
          : ''
      }
      <div class="summary"><span>${esc(o.delivery)}</span><span>${money(o.fee)}</span></div>
      <div class="summary total"><span>Total</span><span>${money(o.total)}</span></div>
    </div>`;
}

/* ------------------------------------------------------------- account --- */

let customer = null;
let telegramBotId = 0;
let telegramBotUsername = '';

// Global on purpose: the Telegram Login Widget calls it by name via data-onauth.
window.onTelegramAuth = async (user) => {
  try {
    const res = await api('/api/customer/login', { method: 'POST', body: JSON.stringify(user) });
    customer = res.customer;
    renderAccountButton();
    renderAccountBody();
    toast(`Logged in as ${customerLabel()}.`);
    refreshCredit();
  } catch (err) {
    toast(err.message, true);
  }
};

function customerLabel() {
  return customer.username ? '@' + customer.username : customer.firstName || 'Telegram user';
}

function renderAccountButton() {
  const button = $('#accountOpen');
  button.classList.toggle('hidden', !telegramBotUsername && !customer);
  button.textContent = customer ? customerLabel() : 'Log In';
  // Its twin in the phone menu, for screens too narrow to show the button.
  const menuItem = $('#mobileAccount');
  menuItem.hidden = button.classList.contains('hidden');
  menuItem.textContent = customer ? `Your Account (${customerLabel()})` : 'Log In';
}

function renderAccountBody() {
  const body = $('#accountBody');
  if (customer) {
    body.innerHTML = `
      <div class="summary"><span>Logged in as <b>${esc(customerLabel())}</b></span></div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px">
        <a class="checkout" href="/account" style="flex:1 1 180px;text-align:center;text-decoration:none">My account &amp; claims</a>
        <button class="checkout" id="myOrdersBtn" style="flex:1 1 180px">My orders</button>
        <button class="checkout" id="logoutBtn" style="flex:1 1 140px">Log out</button>
      </div>
      <div id="myOrdersList" style="margin-top:16px"></div>`;
    $('#myOrdersBtn').onclick = loadMyOrders;
    $('#logoutBtn').onclick = logout;
    return;
  }

  const authUrl =
    'https://oauth.telegram.org/auth' +
    `?bot_id=${encodeURIComponent(telegramBotId)}` +
    `&origin=${encodeURIComponent(location.origin)}` +
    '&request_access=write' +
    `&return_to=${encodeURIComponent(location.origin + '/')}`;
  body.innerHTML = `
    <div style="display:flex;flex-direction:column;align-items:center;gap:14px;padding:16px 0;text-align:center">
      <a href="${esc(authUrl)}" style="display:inline-flex;align-items:center;gap:10px;padding:12px 24px;border-radius:10px;background:var(--forest);color:#fff;font-weight:600;text-decoration:none">
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M21.94 4.11c.29-1.2-.44-1.72-1.24-1.42L2.6 9.86c-1.17.46-1.16 1.12-.2 1.42l4.72 1.47 1.83 5.6c.22.6.38.84.78.84.35 0 .52-.16.73-.36l1.9-1.85 4.02 2.97c.74.41 1.27.2 1.46-.68l2.9-13.66zM8.4 13.1l9.4-5.94c.47-.28.9-.13.55.18l-8.02 7.24-.32 3.4-1.6-4.88z"/></svg>
        Log in with Telegram
      </a>
      <p class="small muted" style="margin:0;max-width:360px">Used only to link your referral code and orders to your Telegram account.</p>
    </div>`;
}

/** Telegram sends the buyer back with the signed login data in the URL fragment. */
async function completeTelegramRedirect() {
  const match = /tgAuthResult=([A-Za-z0-9+/=_-]+)/.exec(location.hash);
  if (!match) return;
  history.replaceState(null, '', location.pathname + location.search);
  try {
    const b64 = match[1].replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = JSON.parse(new TextDecoder().decode(bytes));
    await window.onTelegramAuth(data);
  } catch {
    toast('Telegram login could not be completed. Please try again.', true);
  }
}

async function loadMyOrders() {
  const list = $('#myOrdersList');
  list.innerHTML = '<div class="small muted">Loading your orders…</div>';
  try {
    const rows = await api('/api/customer/orders', { method: 'GET' });
    list.innerHTML = rows.length
      ? rows.map((o) => `<div style="margin-bottom:14px">${orderCardHtml(o)}</div>`).join('')
      : '<div class="notice">No orders yet. Orders placed while logged in show up here.</div>';
    wireCopyButtons(list);
  } catch (err) {
    list.innerHTML = '';
    toast(err.message, true);
  }
}

async function logout() {
  await api('/api/customer/logout', { method: 'POST', body: '{}' }).catch(() => {});
  customer = null;
  customerCredit = null;
  renderAccountButton();
  renderAccountBody();
  renderCart();
}

async function loadCustomer() {
  // Opened inside Telegram: its login (public/js/tgapp.js) goes first.
  await (window.CTCG_TG_READY || Promise.resolve());
  try {
    const me = await api('/api/customer/me', { method: 'GET' });
    telegramBotId = me.botId || 0;
    telegramBotUsername = me.botUsername || '';
    customer = me.customer;
    customerCredit = me.credit || null;
    if (customerCredit) renderCart();
  } catch {
    // Account state is optional — guest shopping keeps working without it.
  }
  renderAccountButton();
  // A "no results" page shown before the bot's name arrived can now offer its alert.
  if (telegramBotUsername && $('#productGrid [data-no-results]')) renderProducts(true);
  await completeTelegramRedirect();
}

$('#accountOpen').onclick = () => {
  renderAccountBody();
  openModal('#accountModal');
};
$('#mobileAccount').onclick = (e) => {
  e.preventDefault();
  closeMobileNavMenu();
  renderAccountBody();
  openModal('#accountModal');
  // The menu button, not the hidden menu item, gets focus back when the modal closes.
  modalReturnFocus = $('#mobileNav');
};


/* ------------------------------------------------ searches that missed --- */

// A search that finds nothing in the shop or the leftovers is sent (just the words) so
// Admin → Analytics can list what people want that isn't in stock. Sent once the shopper
// stops typing, once per search per visit.
const missesSent = new Set();
let missTimer = 0;
function noteSearchMiss(raw) {
  const q = foldText(raw).replace(/\s+/g, ' ').trim();
  if (q.length < 2 || missesSent.has(q)) return;
  clearTimeout(missTimer);
  missTimer = setTimeout(() => {
    const tokens = q.split(' ');
    if (products.some((p) => tokens.every((t) => searchHay(p).includes(t)))) return;
    const now = foldText($('#storeSearch').value + ' ' + heroInput.value);
    if (!tokens.every((t) => now.includes(t))) return; // already typed something else
    missesSent.add(q);
    fetch('/api/search-miss', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q }),
      keepalive: true,
    }).catch(() => {});
  }, 1800);
}

/* ------------------------------------------------------- set checklist --- */

// With a set picked, "See the checklist" lists every card in it in number order, lit up
// where we have it and greyed out where we don't: handy for filling a binder.

/** The Pokémon TCG API's id for a set name ("Base" → "base1"), from its symbol or a scan. */
function setIdFor(setName) {
  const sym = /^https:\/\/images\.pokemontcg\.io\/([a-z0-9.-]+)\/symbol\.png$/.exec(setSymbolByName.get(setName) || '');
  if (sym) return sym[1];
  for (const p of catalog) {
    if (p.set !== setName) continue;
    const m = TCG_SCAN.exec(p.image || '');
    if (m) return m[1].split('/')[0];
  }
  return '';
}

/** "004", "4/102" and "4" are the same card; "TG10" stays itself. */
function cardNumKey(n) {
  return String(n || '').split('/')[0].trim().toLowerCase().replace(/^0+(?=[0-9a-z])/, '');
}

function updateChecklistCta(filters) {
  const btn = $('#checklistCta');
  const set = filters.set;
  const id = set ? setIdFor(set) : '';
  btn.classList.toggle('hidden', !id);
  if (!id) return;
  const n = catalog.filter((p) => p.set === set).length;
  btn.innerHTML = `<span class="cc-ico" aria-hidden="true">📋</span><span class="cc-text"><b>${esc(set)} checklist</b><span>See every card in the set, and which ${n === 1 ? 'one we have' : `${n.toLocaleString()} we have`}</span></span><span class="cc-go" aria-hidden="true">&rarr;</span>`;
  btn.dataset.set = set;
  btn.dataset.setId = id;
}

let checklistFilter = 'all';
let checklistState = null; // { set, cards: [...], bySet: Map(numKey → [products]) }

async function openChecklist(set, setId) {
  $('#checklistTitle').textContent = `${set} Checklist`;
  $('#checklistBody').innerHTML = '<div class="cl-loading">Loading the checklist…</div>';
  checklistFilter = 'all';
  openModal('#checklistModal');
  try {
    const data = await api(`/api/sets/${encodeURIComponent(setId)}/checklist`);
    const have = new Map();
    for (const p of catalog) {
      if (p.set !== set) continue;
      const k = cardNumKey(p.number);
      if (!have.has(k)) have.set(k, []);
      have.get(k).push(p);
    }
    for (const list of have.values()) list.sort((a, b) => a.price - b.price);
    checklistState = { set, cards: data.cards, have };
    renderChecklist();
  } catch (err) {
    $('#checklistBody').innerHTML = `<div class="cl-loading">${esc(err.message || "We couldn't load the checklist.")}</div>`;
  }
}

function renderChecklist() {
  if (!checklistState) return;
  const { cards, have, set } = checklistState;
  const owned = cards.filter((c) => have.has(cardNumKey(c.number))).length;
  const shown = cards.filter((c) => {
    const got = have.has(cardNumKey(c.number));
    return checklistFilter === 'all' || (checklistFilter === 'have') === got;
  });
  const pct = cards.length ? Math.round((owned / cards.length) * 100) : 0;
  const tab = (key, label) =>
    `<button type="button" data-cl-filter="${key}" aria-pressed="${checklistFilter === key}"${checklistFilter === key ? ' class="on"' : ''}>${label}</button>`;
  $('#checklistBody').innerHTML = `
    <div class="cl-head">
      <p><b>${owned.toLocaleString()}</b> of ${cards.length.toLocaleString()} cards in ${esc(set)} are in stock right now.</p>
      <span class="cl-bar" aria-hidden="true"><i style="width:${pct}%"></i></span>
      <div class="cl-tabs" role="group" aria-label="Show">${tab('all', 'All cards')}${tab('have', `In stock (${owned})`)}${tab('miss', `Not in stock (${cards.length - owned})`)}</div>
    </div>
    <div class="cl-grid">${shown
      .map((c) => {
        const list = have.get(cardNumKey(c.number));
        const p = list && list[0];
        const inCart = p && list.some((x) => cart.has(x.id));
        return `<div class="cl-card${p ? ' have' : ''}"${p ? ` data-cl-view="${esc(p.id)}" role="button" tabindex="0" aria-label="${esc(c.name)}, ${money(p.price)}"` : ''}>
          <span class="cl-num">#${esc(c.number)}</span>
          <span class="cl-img"><img ${thumbAttrs(p ? p.image : c.image)} alt="" loading="lazy" decoding="async"></span>
          <b class="cl-name">${esc(c.name)}</b>
          ${p
            ? `<span class="cl-price">${list.length > 1 ? 'from ' : ''}${money(p.price)}</span>
               ${list.length > 1
                 ? `<span class="cl-opts">${list.length} copies to pick from</span>`
                 : inCart
                   ? '<span class="cl-incart">✓ In cart</span>'
                   : `<button type="button" class="cl-add" data-cl-add="${esc(p.id)}">+ Add</button>`}`
            : '<span class="cl-miss">Not in stock</span>'}
        </div>`;
      })
      .join('') || '<div class="cl-loading">Nothing to show here.</div>'}</div>`;
}

$('#checklistCta').onclick = () => {
  const b = $('#checklistCta');
  openChecklist(b.dataset.set, b.dataset.setId);
};

$('#checklistBody').addEventListener('click', (e) => {
  const f = e.target.closest('[data-cl-filter]');
  if (f) {
    checklistFilter = f.dataset.clFilter;
    renderChecklist();
    return;
  }
  const add = e.target.closest('[data-cl-add]');
  if (add) {
    addToCart(add.dataset.clAdd);
    renderChecklist();
    return;
  }
  const card = e.target.closest('[data-cl-view]');
  if (card) {
    closeModals();
    openQuickView(card.dataset.clView);
  }
});
$('#checklistBody').addEventListener('keydown', (e) => {
  const card = e.target.closest('[data-cl-view]');
  if (card && (e.key === 'Enter' || e.key === ' ') && e.target === card) {
    e.preventDefault();
    closeModals();
    openQuickView(card.dataset.clView);
  }
});


/* --------------------------------------------------- keeping stock fresh --- */

// Cards sell on Telegram and in other tabs while this one sits open. When the shopper
// comes back to the tab, and every few minutes while they browse, the stock is checked
// quietly; if anything changed, the page and the cart catch up (load() says what left
// the cart). Nothing redraws while a popup or the checkout is open.
const STOCK_REFRESH_MS = 3 * 60 * 1000;
let lastStockSig = '';
let lastStockAt = 0;
let stockRefreshing = false;

function stockSignature(list) {
  return list.map((p) => `${p.id}:${p.qty}:${p.price}`).join('|');
}

async function refreshStock() {
  if (stockRefreshing || firstLoad || document.hidden) return;
  if ($('.modal-bg.show') || $('#cartDrawer').classList.contains('show')) return; // try next time
  stockRefreshing = true;
  try {
    const [productData, settingData] = await Promise.all([api('/api/products'), api('/api/settings')]);
    lastStockAt = Date.now();
    if (stockSignature(productData) === lastStockSig) return;
    if ($('.modal-bg.show')) return; // opened one while we were fetching
    const scrollY = window.scrollY;
    await load([productData, settingData]);
    window.scrollTo(0, scrollY);
  } catch { /* offline for a moment: the next check will catch up */ } finally {
    stockRefreshing = false;
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() - lastStockAt > 45 * 1000) refreshStock();
});
setInterval(() => {
  if (Date.now() - lastStockAt >= STOCK_REFRESH_MS) refreshStock();
}, 30 * 1000);

/* -------------------------------------------- quick view: next / previous --- */

// The cards the catalogue is showing, in order (all pages), so the quick view can step
// through them: swipe left/right on a phone, ←/→ or the little arrows elsewhere. Swiping
// down from the top closes it.
let browseOrder = [];

function quickViewNeighbours() {
  const i = browseOrder.indexOf(quickViewId);
  if (i < 0 || browseOrder.length < 2) return null;
  return { i, prev: browseOrder[i - 1] || '', next: browseOrder[i + 1] || '' };
}

function stepQuickView(dir) {
  const n = quickViewNeighbours();
  const id = n && (dir > 0 ? n.next : n.prev);
  if (!id) return false;
  openQuickView(id);
  const body = $('#quickViewBody');
  body.classList.remove('qv-in-next', 'qv-in-prev');
  void body.offsetWidth; // restart the animation
  body.classList.add(dir > 0 ? 'qv-in-next' : 'qv-in-prev');
  $('#quickViewModal .modal').scrollTop = 0;
  body.scrollTop = 0;
  return true;
}

/** The "‹ 3 of 48 ›" line under the picture, when the card is in the current results. */
function renderQuickViewNav() {
  const n = quickViewNeighbours();
  const modal = $('#quickViewModal');
  modal.classList.toggle('has-qv-nav', Boolean(n));
  const old = $('#quickViewBody .qv-nav');
  if (old) old.remove();
  if (!n) return;
  const coarse = window.matchMedia('(pointer:coarse)').matches;
  const nav = document.createElement('div');
  nav.className = 'qv-nav';
  nav.innerHTML = `<button type="button" data-qv-step="-1" aria-label="Previous card"${n.prev ? '' : ' disabled'}><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg></button>
    <span><b>${(n.i + 1).toLocaleString()}</b> of ${browseOrder.length.toLocaleString()}${coarse ? ' · swipe for more' : ''}</span>
    <button type="button" data-qv-step="1" aria-label="Next card"${n.next ? '' : ' disabled'}><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg></button>`;
  const hint = $('#quickViewBody .qv-zoom-hint') || $('#quickViewBody .qv-caption');
  const pic = $('#quickViewBody .quick-view-image');
  if (hint) hint.after(nav);
  else if (pic) pic.after(nav);
  else return;
  nav.querySelectorAll('[data-qv-step]').forEach((b) => (b.onclick = () => stepQuickView(Number(b.dataset.qvStep))));
}

new MutationObserver(() => {
  if ($('#quickViewModal').classList.contains('show') && !$('#quickViewBody .qv-nav')) renderQuickViewNav();
}).observe($('#quickViewBody'), { childList: true });

document.addEventListener('keydown', (e) => {
  if (!$('#quickViewModal').classList.contains('show') || $('#infoModal').classList.contains('show')) return;
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  if (e.target.closest('input, textarea, select, .related-row')) return;
  if (stepQuickView(e.key === 'ArrowRight' ? 1 : -1)) e.preventDefault();
});

(() => {
  const sheet = $('#quickViewModal .modal');
  let start = null;
  sheet.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length !== 1) return (start = null);
      const t = e.touches[0];
      // Leave pinch/zoomed pictures and the sideways "More from this set" row alone.
      if (e.target.closest('.related-row, .quick-view-image.zoomed, input, textarea, select')) return (start = null);
      start = { x: t.clientX, y: t.clientY, top: sheet.scrollTop <= 0 && $('#quickViewBody').scrollTop <= 0, at: Date.now() };
    },
    { passive: true }
  );
  sheet.addEventListener(
    'touchmove',
    (e) => {
      if (!start || !start.top) return;
      const dy = e.touches[0].clientY - start.y;
      const dx = e.touches[0].clientX - start.x;
      if (dy > 0 && dy > Math.abs(dx) * 1.4) {
        sheet.classList.add('qv-dragging');
        sheet.style.transform = `translateY(${Math.min(dy, 260) * 0.6}px)`;
      }
    },
    { passive: true }
  );
  sheet.addEventListener('touchend', (e) => {
    if (!start) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    const quick = Date.now() - start.at < 700;
    sheet.classList.remove('qv-dragging');
    if (start.top && dy > 110 && dy > Math.abs(dx) * 1.4) {
      sheet.classList.add('qv-closing');
      sheet.style.transform = 'translateY(40%)';
      setTimeout(() => {
        dismissModal();
        sheet.classList.remove('qv-closing');
        sheet.style.transform = '';
      }, 190);
    } else {
      sheet.style.transform = '';
      if (quick && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.6) stepQuickView(dx < 0 ? 1 : -1);
    }
    start = null;
  });
})();

load();
loadCustomer();
