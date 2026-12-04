'use strict';

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const SqliteStore = require('better-sqlite3-session-store')(session);

const { db, DATA_DIR } = require('./src/db');
const auth = require('./src/auth');
const telegram = require('./src/telegram');
const telegramUserbot = require('./src/telegramUserbot');
const telegramUserbot2 = require('./src/telegramUserbot2');
const publicRoutes = require('./src/routes/public');
const { router: customerRoutes } = require('./src/routes/customer');
const adminRoutes = require('./src/routes/admin');
const claimSale = require('./src/claimSale');
const csiTracker = require('./src/csiTracker');
const reservations = require('./src/reservations');
const cardImages = require('./src/cardImages');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const IS_PROD = process.env.NODE_ENV === 'production';

if (!process.env.SESSION_SECRET) {
  console.error('\nFATAL: SESSION_SECRET is not set.');
  console.error('Copy .env.example to .env and set a long random SESSION_SECRET.\n');
  process.exit(1);
}

// Behind nginx/Caddy on a VPS, trust one proxy hop so secure cookies and
// rate-limit client IPs work correctly.
if (process.env.TRUST_PROXY === 'true' || IS_PROD) {
  app.set('trust proxy', 1);
}

app.disable('x-powered-by');

// Baseline security headers. deploy/Caddyfile and nginx.conf.example send the same
// values, but a host without that proxy (Railway etc.) needs the app to send them, or
// /admin could be framed by another site. No Content-Security-Policy yet: the pages
// still rely on inline scripts and onerror/onload attributes.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // The shop opens as a Telegram Mini App, which Telegram's web version shows in a frame,
  // so shop pages may be framed by web.telegram.org only. Seller pages never.
  if (req.path.startsWith('/admin') || req.path.startsWith('/api/admin')) res.setHeader('X-Frame-Options', 'DENY');
  else res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://web.telegram.org");
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Matches the proxies' "/admin*" rule: the seller pages should never be indexed.
  if (req.path.startsWith('/admin')) res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
});

app.use(express.json({ limit: '256kb' }));
app.use(express.urlencoded({ extended: false, limit: '256kb' }));

app.use(
  session({
    name: 'ctcg.sid',
    secret: process.env.SESSION_SECRET,
    store: new SqliteStore({
      client: db,
      expired: { clear: true, intervalMs: 15 * 60 * 1000 },
    }),
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: IS_PROD, // requires HTTPS in production
      maxAge: 1000 * 60 * 60 * 8,
    },
  })
);

/* ----------------------------------------------------------------- API --- */

app.use('/api/customer', customerRoutes);
app.use('/api', publicRoutes);
app.use('/api/admin', adminRoutes);

/* --------------------------------------------------------------- pages --- */

const PUBLIC_DIR = path.join(__dirname, 'public');
const UPLOAD_DIR = process.env.UPLOAD_DIR
  ? path.resolve(process.env.UPLOAD_DIR)
  : path.join(__dirname, 'uploads');
const INDEX_FILE = path.join(PUBLIC_DIR, 'index.html');
const ROBOTS_FILE = path.join(PUBLIC_DIR, 'robots.txt');
const NOT_FOUND_FILE = path.join(PUBLIC_DIR, '404.html');

// Files served through a template are read again only when they change on disk, so an
// edit still shows up without a restart but a normal request skips the read.
const fileCache = new Map(); // absolute path -> { mtimeMs, text }
function readCached(file) {
  const { mtimeMs } = fs.statSync(file);
  const hit = fileCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.text;
  const text = fs.readFileSync(file, 'utf8');
  fileCache.set(file, { mtimeMs, text });
  return text;
}

const escAttr = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Link previews, the canonical link and the sitemap need absolute URLs. SITE_URL
// (e.g. https://crazedtcg.com) pins the address; without it the request's own address
// is used, and with trust proxy on req.protocol follows the proxy's X-Forwarded-Proto.
const SITE_URL = (() => {
  const raw = String(process.env.SITE_URL || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  if (/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/i.test(raw)) return raw;
  console.warn(`  ! SITE_URL "${raw}" is not like https://example.com; using each request's host instead.`);
  return '';
})();

function siteOrigin(req) {
  if (SITE_URL) return SITE_URL;
  const host = req.get('host') || '';
  // Only a plain host[:port] goes into the page, never anything that could break out of an attribute.
  if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host)) return '';
  return `${req.protocol === 'https' ? 'https' : 'http'}://${host}`;
}

cardImages.init(DATA_DIR);
// Tile pictures for every live card, made in the background shortly after start and
// every half hour for new listings; the cache is trimmed alongside.
const listLiveImages = db.prepare("SELECT image FROM products WHERE status = 'live' AND qty > 0");
function cardImageUpkeep() {
  cardImages
    .prune()
    .then(() => cardImages.warm(listLiveImages.all().map((r) => r.image)))
    .catch((err) => console.warn('  ! Card image upkeep failed:', err.message));
}
if (process.env.CARD_IMAGE_WARM !== 'off') {
  setTimeout(cardImageUpkeep, 20 * 1000).unref();
  setInterval(cardImageUpkeep, 30 * 60 * 1000).unref();
}

const LEFTOVERS_TITLE = 'Claim Sale Leftovers — Crazed TCG';
const LEFTOVERS_DESCRIPTION =
  "Vintage Pokémon singles left unclaimed after Crazed TCG's live Telegram claim sales. " +
  'First come, first served, with PayNow checkout and Tracked Mailing.';

const CONDITION_NAMES = { NM: 'Near Mint', LP: 'Lightly Played', MP: 'Moderately Played', HP: 'Heavily Played' };
const money = (n) => '$' + (Number(n) || 0).toFixed(2);

/** The page title and description for one card's own link. */
function cardMeta(row) {
  const bits = [row.set_name, row.number ? `#${row.number}` : ''].filter(Boolean).join(' ');
  const variant = row.variant && row.variant !== 'Normal' ? ` ${row.variant}` : '';
  const title = `${row.name}${variant} · ${money(row.price)} — Crazed TCG`;
  const grade = CONDITION_NAMES[row.condition] ? `${CONDITION_NAMES[row.condition]} (${row.condition})` : row.condition;
  const description =
    `${row.name}${bits ? `, ${bits}` : ''}${variant ? `,${variant}` : ''}. ${grade ? `${grade}. ` : ''}` +
    `${money(row.price)} at Crazed TCG, with PayNow checkout and Tracked Mailing.`;
  return { title, description };
}

/** index.html for "/" (page 'home'), "/leftovers" (page 'leftovers') or one card's
    own link (page 'card', with `card` its products row). */
function renderStorefront(req, page, card) {
  const origin = siteOrigin(req);
  let html = readCached(INDEX_FILE);

  if (page === 'card') {
    // The storefront opens this card's quick view; the link preview shows the card.
    const forSale = card.status === 'live' && card.qty > 0;
    const store = card.channel === 'claim' ? ' data-store="leftovers"' : '';
    html = html.replace(
      /<body([^>]*)>/,
      (m, attrs) => `<body${store} data-card="${escAttr(card.id)}" data-card-name="${escAttr(card.name)}"${attrs}>`
    );
    if (forSale) {
      const { title, description } = cardMeta(card);
      const t = escAttr(title);
      const d = escAttr(description);
      const img = `/share/card/${encodeURIComponent(card.id)}.jpg`;
      html = html
        .replace(/<title>[^<]*<\/title>/, () => `<title>${t}</title>`)
        .replace(/(<meta\s+name="description"\s+content=")[^"]*"/, (m, start) => `${start}${d}"`)
        .replace(/(<meta\s+(?:name|property)="(?:og|twitter):title"\s+content=")[^"]*"/g, (m, start) => `${start}${t}"`)
        .replace(/(<meta\s+(?:name|property)="(?:og|twitter):description"\s+content=")[^"]*"/g, (m, start) => `${start}${d}"`)
        .replace(/\/img\/share\.jpg/g, () => img)
        .replace(/(<meta\s+property="og:image:alt"\s+content=")[^"]*"/, (m, start) => `${start}${escAttr(card.name)} at Crazed TCG"`)
        .replace(/(<meta\s+property="og:type"\s+content=")[^"]*"/, (m, start) => `${start}product"`);
      if (origin) {
        // Lets search engines show the price and stock next to the card.
        const ld = {
          '@context': 'https://schema.org',
          '@type': 'Product',
          name: card.name,
          image: card.image && /^https:\/\//.test(card.image) ? card.image : `${origin}${img}`,
          description,
          category: 'Pokémon trading card',
          offers: {
            '@type': 'Offer',
            price: (Number(card.price) || 0).toFixed(2),
            priceCurrency: 'SGD',
            availability: 'https://schema.org/InStock',
            itemCondition: card.condition === 'NM' ? 'https://schema.org/NewCondition' : 'https://schema.org/UsedCondition',
            url: `${origin}/card/${encodeURIComponent(card.id)}`,
          },
        };
        const json = JSON.stringify(ld).replace(/</g, '\\u003c');
        html = html.replace('</head>', () => `<script type="application/ld+json">${json}</script>\n</head>`);
      }
    } else {
      // Sold or hidden: the storefront says so and searches for other copies.
      html = html.replace('</head>', () => '<meta name="robots" content="noindex">\n</head>');
    }
  }

  if (page === 'leftovers') {
    // The same storefront page, told to show only 'claim' cards, with its own copy.
    const title = escAttr(LEFTOVERS_TITLE);
    const description = escAttr(LEFTOVERS_DESCRIPTION);
    html = html
      .replace(/<body([^>]*)>/, (m, attrs) => `<body data-store="leftovers"${attrs}>`)
      .replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`)
      // its own link-preview picture: the peach "Claim sale leftovers!" banner
      .replace(/\/img\/share\.jpg/g, '/img/share-leftovers.jpg')
      .replace(/(<meta\s+property="og:image:alt"\s+content=")[^"]*"/, (m, start) => `${start}Crazed TCG claim sale leftovers"`)
      .replace(/(<meta\s+name="description"\s+content=")[^"]*"/, (m, start) => `${start}${description}"`)
      .replace(/(<meta\s+(?:name|property)="(?:og|twitter):title"\s+content=")[^"]*"/g, (m, start) => `${start}${title}"`)
      .replace(
        /(<meta\s+(?:name|property)="(?:og|twitter):description"\s+content=")[^"]*"/g,
        (m, start) => `${start}${description}"`
      );
  }

  if (origin) {
    const pageUrl =
      origin +
      (page === 'card' ? `/card/${encodeURIComponent(card.id)}` : page === 'leftovers' ? '/leftovers' : '/');
    const headTags = [
      `<link rel="canonical" href="${pageUrl}">`,
      `<meta property="og:url" content="${pageUrl}">`,
    ];
    if (!/<meta\s+name="twitter:card"/.test(html)) headTags.push('<meta name="twitter:card" content="summary">');
    html = html
      // Telegram, WhatsApp and Facebook previews need an absolute image URL.
      .replace(
        /(<meta\s+(?:name|property)="(?:og|twitter):image(?::url|:secure_url)?"\s+content=")\/(?!\/)/g,
        (m, start) => `${start}${origin}/`
      )
      // "/", "/index" and "/index.html" all reach this page; point them at one URL.
      .replace(/<link\s+rel="canonical"[^>]*>\s*/g, '')
      .replace(/<meta\s+property="og:url"[^>]*>\s*/g, '')
      .replace('</head>', () => `${headTags.join('\n')}\n</head>`);
  }
  return html;
}

function sendStorefront(req, res, page, card) {
  res.type('html').set('Cache-Control', 'no-cache').send(renderStorefront(req, page, card));
}

app.get('/admin/login', (req, res) => {
  if (req.session && req.session.user) return res.redirect('/admin');
  res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
});

app.get('/admin', auth.requireAuthPage, (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'admin.html'));
});

const insertPageView = db.prepare('INSERT INTO page_views (visitor) VALUES (?)');
const channelHub = require('./src/channelHub');

// Counts storefront loads for the admin Analytics tab. The seller's own visits while
// logged in are excluded so testing the storefront doesn't inflate the numbers.
// "visitor" is IP + SESSION_SECRET hashed, letting DISTINCT count unique visitors
// without ever storing the IP itself.
app.get('/', (req, res, next) => {
  if (!(req.session && req.session.user)) {
    try {
      const visitor = crypto
        .createHash('sha256')
        .update(`${req.ip}${process.env.SESSION_SECRET}`)
        .digest('hex')
        .slice(0, 16);
      insertPageView.run(visitor);
    } catch (err) {
      console.error('Visit tracking failed:', err.message);
    }
  }
  next();
});

app.get('/', (req, res) => {
  sendStorefront(req, res, 'home');
});

// Claim sale leftovers: the same storefront page, told to show only 'claim' cards.
app.get('/leftovers', (req, res) => {
  sendStorefront(req, res, 'leftovers');
});

/* -------------------------------------------------------- card links --- */

const getCardRow = db.prepare('SELECT * FROM products WHERE id = ?');
const CARD_ID = /^[A-Za-z0-9_-]{1,64}$/;

// One card's own link (/card/<id>): the storefront with that card open, and a link
// preview (Telegram, WhatsApp, Google) showing the card, its grade and its price.
app.get('/card/:id', (req, res, next) => {
  const row = CARD_ID.test(req.params.id) ? getCardRow.get(req.params.id) : null;
  if (!row || row.status === 'draft') return next(); // the 404 page
  sendStorefront(req, res, 'card', row);
});

// The 1200x630 link-preview picture for /card/<id>.
app.get('/share/card/:file', async (req, res, next) => {
  const m = /^([A-Za-z0-9_-]{1,64})\.jpg$/.exec(req.params.file);
  const row = m ? getCardRow.get(m[1]) : null;
  if (!row || row.status === 'draft') return next();
  try {
    const upload = /^\/uploads\/([A-Za-z0-9_.-]+)$/.exec(row.image || '');
    const jpg = await cardImages.shareImage({
      id: row.id,
      name: row.name,
      set: row.set_name,
      number: row.number,
      condition: row.condition,
      variant: row.variant,
      price: row.price,
      image: row.image,
      channel: row.channel,
      imageFile: upload ? path.join(UPLOAD_DIR, upload[1]) : null,
    });
    res.type('jpg').set('Cache-Control', 'public, max-age=3600').send(jpg);
  } catch (err) {
    console.warn('Share image failed for', row.id, err.message);
    res.redirect(302, '/img/share.jpg');
  }
});

// Card scans from the Pokémon TCG API as small WebPs (see src/cardImages.js).
app.get('/cimg/:size(t|l)/:set/:file', async (req, res, next) => {
  const m = /^([A-Za-z0-9_-]{1,40})\.webp$/.exec(req.params.file);
  if (!m) return next();
  try {
    const webp = await cardImages.cardWebp(`${req.params.set}/${m[1]}`, req.params.size);
    res.type('webp').set('Cache-Control', 'public, max-age=31536000, immutable').send(webp);
  } catch (err) {
    if (err.status === 404) return next();
    console.warn('Card image failed for', req.params.set, req.params.file, err.message);
    res.status(502).set('Cache-Control', 'no-store').type('text/plain').send('Image unavailable');
  }
});

// The self-collect link buyers are given: their My Claims page, where they pick a show.
app.get('/collect', (req, res) => res.redirect(302, '/account#claims'));

// express.static would also serve the storefront at these; keep one URL for it.
app.get(['/index', '/index.html'], (req, res) => {
  const q = req.originalUrl.indexOf('?');
  res.redirect(301, q === -1 ? '/' : '/' + req.originalUrl.slice(q));
});

// public/robots.txt plus a Sitemap line, which has to be an absolute URL.
app.get('/robots.txt', (req, res) => {
  const origin = siteOrigin(req);
  let text = readCached(ROBOTS_FILE);
  if (origin && !/^sitemap:/im.test(text)) text = `${text.trimEnd()}\n\nSitemap: ${origin}/sitemap.xml\n`;
  res.type('text/plain').set('Cache-Control', 'public, max-age=3600').send(text);
});

const listSitemapCards = db.prepare("SELECT id FROM products WHERE status = 'live' AND qty > 0 ORDER BY id");

app.get('/sitemap.xml', (req, res) => {
  const origin = siteOrigin(req);
  if (!origin) return res.status(404).type('text/plain').send('Not found');
  const cards = listSitemapCards.all().map((r) => `/card/${encodeURIComponent(r.id)}`);
  const urls = ['/', '/leftovers', ...cards].map((p) => `  <url><loc>${origin}${p}</loc></url>`).join('\n');
  res
    .type('application/xml')
    .set('Cache-Control', 'public, max-age=3600')
    .send(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`
    );
});

// Customer-uploaded card photos. Long cache: filenames are content-random.
app.use(
  '/uploads',
  express.static(UPLOAD_DIR, {
    maxAge: '30d',
    index: false,
    dotfiles: 'deny',
    setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff'),
  })
);

app.use(
  express.static(PUBLIC_DIR, {
    // max-age=0 forces a revalidation request on every load, so a deploy is visible
    // immediately instead of waiting out a stale browser cache.
    maxAge: 0,
    extensions: ['html'],
    setHeaders: (res, filePath) => {
      // Except logos, icons and fonts: they rarely change, and revalidating them on every
      // page load is wasted round trips. CSS and JS keep max-age=0 since their names
      // aren't fingerprinted and must update together with the html.
      const top = path.relative(PUBLIC_DIR, filePath).split(path.sep)[0];
      if (top === 'img' || top === 'fonts') {
        res.setHeader('Cache-Control', 'public, max-age=604800');
      }
    },
  })
);

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(404).type('text/plain').send('Not found');
  }
  res.status(404).set('Cache-Control', 'no-cache');
  res.sendFile(NOT_FOUND_FILE, (err) => {
    if (err && !res.headersSent) res.status(404).type('text/plain').send('Not found');
  });
});

/* -------------------------------------------------------------- errors --- */

app.use((err, req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({
    error: status >= 500 ? 'Something went wrong on our end.' : err.message,
  });
});

/* --------------------------------------------------------------- start --- */

const server = app.listen(PORT, HOST, () => {
  console.log(`\n  Crazed TCG running on http://localhost:${PORT}`);
  console.log(`  Storefront   /`);
  console.log(`  Seller admin /admin`);
  console.log(`  Database     ${path.join(DATA_DIR, 'store.db')}`);

  // On a host with no shell access (Railway etc.) this is the only way to get the
  // first admin account onto a fresh volume — set the env vars once, then remove them.
  if (!auth.hasAdmin() && process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD) {
    try {
      auth.setPassword(process.env.ADMIN_USERNAME, process.env.ADMIN_PASSWORD);
      console.log(`\n  Admin account "${process.env.ADMIN_USERNAME}" created from ADMIN_USERNAME/ADMIN_PASSWORD.`);
      console.log('  You can remove those two env vars now — they are only read when no admin exists yet.\n');
    } catch (err) {
      console.error(`\n  ! Could not create admin from env vars: ${err.message}\n`);
    }
  } else if (!auth.hasAdmin()) {
    console.warn('\n  ! No admin account yet. Create one with:');
    console.warn('      npm run set-password -- <username> <password>');
    console.warn('    (or set ADMIN_USERNAME / ADMIN_PASSWORD env vars and restart)\n');
  }
  if (!telegram.isConfigured()) {
    console.warn('  ! Telegram not configured — orders will save but you will not be pinged.');
    console.warn('    Set TELEGRAM_BOT_TOKEN and TELEGRAM_ADMIN_CHAT_ID in .env\n');
  }
  // Fire-and-forget: this is a long-running poll loop, not a one-off request. Also covers
  // channel-post auto-forwarding, which can be configured independently of order alerts.
  telegram.startPolling();
  // The main channel as the hub: SOLD marks on restock posts, the pinned hub post's
  // numbers, and the member count the shop shows (src/channelHub.js).
  channelHub.start();
  // Posts a claim sale the seller prepared in Admin → Orders → Post a Sale, on schedule.
  require('./src/claimPoster').start();

  if (telegramUserbot.isConfigured()) {
    telegramUserbot.start().catch((err) => console.error('[telegram] userbot login failed:', err.message));
    // Lists unclaimed claim sale cards on /leftovers (checks every 30 minutes).
    claimSale.startAutoRun();
  }
  if (telegramUserbot2.isConfigured()) {
    telegramUserbot2.start().catch((err) => console.error('[telegram] userbot2 login failed:', err.message));
  }
  // CoolStuffInc stock tracker: scans hourly and posts changes to its own topic.
  // Only runs when TELEGRAM_TOPIC_CSI_TRACKER is set.
  csiTracker.startAutoRun();

  // Cancels online shop orders left unpaid past Settings → Reservation Minutes.
  reservations.start();
});

async function shutdown(signal) {
  console.log(`\n${signal} received, closing.`);
  // Bumped from 10s: flushing a pending restock batch can mean two sequential Telegram
  // round-trips (summary + photo album) on top of everything else closing down.
  setTimeout(() => process.exit(1), 20_000).unref();
  telegram.stopPolling();
  telegramUserbot.stop().catch(() => {});
  telegramUserbot2.stop().catch(() => {});
  csiTracker.stop();
  reservations.stop();
  await telegram.flushRestocks().catch((err) => console.error('[telegram] flush on shutdown failed:', err.message));
  server.close(() => {
    try {
      db.close();
    } catch { /* already closed */ }
    process.exit(0);
  });
}

process.on('SIGTERM', () => { shutdown('SIGTERM'); });
process.on('SIGINT', () => { shutdown('SIGINT'); });

// A stray rejected promise (e.g. a background job whose Telegram or card-API call fails)
// would otherwise terminate the whole store on Node 15+. Log it and keep serving.
process.on('unhandledRejection', (reason) => {
  console.error('[server] unhandled promise rejection:', (reason && reason.stack) || reason);
});
