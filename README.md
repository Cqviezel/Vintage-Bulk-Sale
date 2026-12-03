# Crazed TCG

A self-hosted storefront for selling trading card singles, with a password-protected
seller admin and Telegram order notifications.

The design is the original single-file demo; the difference is that inventory, orders
and settings now live in a SQLite database on the server instead of in each visitor's
browser.

```
crazed-tcg/
├── server.js              Express app, sessions, static files
├── src/
│   ├── db.js              SQLite schema + settings
│   ├── auth.js            bcrypt password hashing, route guards
│   ├── telegram.js        Bot API notifications
│   └── routes/
│       ├── public.js      /api/products, /api/orders
│       └── admin.js       /api/admin/* (session-guarded)
├── public/                storefront, login, admin UI
├── scripts/               password, demo seed, logo extraction
├── deploy/                systemd, Caddy, nginx, backup cron
├── data/                  store.db  (gitignored)
└── uploads/               card photos (gitignored)
```

## Run it locally

```bash
npm install
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"   # paste into SESSION_SECRET
npm run set-password -- admin "a-long-passphrase-you-will-remember"
npm run import-demo        # optional: six sample cards
npm start
```

Storefront on http://localhost:3000, admin on http://localhost:3000/admin.

Leave `NODE_ENV` blank locally. Setting it to `production` turns on secure cookies,
which require HTTPS — you will not be able to sign in over plain `http://localhost`.

## Logo assets

Already wired up, extracted from the original demo file:

| File | Size | Used for |
|---|---|---|
| `logo.jpg` | 176 KB, 640×640 | Original. Social share image (`og:image`) |
| `logo-460.jpg` | 57 KB, 460×460 | Hero card, login page, missing-image fallback |
| `favicon.png` | 5 KB, 64×64 | Browser tab |
| `apple-touch-icon.png` | 28 KB, 180×180 | iOS home screen |

To swap in a different logo later, replace `logo.jpg` and regenerate the rest:

```bash
npm install --no-save sharp
node -e "const s=require('sharp');(async()=>{
  await s('public/img/logo.jpg').resize(64,64,{fit:'cover'}).png({palette:true}).toFile('public/img/favicon.png');
  await s('public/img/logo.jpg').resize(180,180,{fit:'cover'}).png({palette:true}).toFile('public/img/apple-touch-icon.png');
  await s('public/img/logo.jpg').resize(460,460,{fit:'inside'}).jpeg({quality:82,mozjpeg:true}).toFile('public/img/logo-460.jpg');
})()"
npm uninstall sharp
```

`scripts/extract-logo.js` pulls a base64 image out of the old single-file demo, if you
ever need it again.

## Telegram notifications

1. Message **@BotFather**, send `/newbot`, copy the token.
2. Send your new bot any message.
3. Open `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy `"chat":{"id":...}`.
4. Put both in `.env` as `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ADMIN_CHAT_ID`, restart.
5. Admin → Settings → **Send test message**.

The token stays on the server. It is never sent to a browser, which is why this cannot
be done from a static page. If Telegram is down, the order is still saved — the failure
is recorded on the order and the **Resend** button retries it.

### Routing to topics

If `TELEGRAM_ADMIN_CHAT_ID` is a group with **Topics** enabled, each notification kind
can be sent to its own topic instead of dumping everything into General:

| Env var | Notification |
|---|---|
| `TELEGRAM_TOPIC_SALES` | New orders (and Admin → Orders → Resend) |
| `TELEGRAM_TOPIC_OUT_OF_STOCK` | A card sells out |
| `TELEGRAM_TOPIC_CSI_TRACKER` | CoolStuffInc stock tracker (see below). Unlike the others, the tracker only runs when this is set. |

Get a topic's thread ID from its **Copy Link** in Telegram — it's the number after the
chat ID, e.g. `https://t.me/c/<chat>/<THIS NUMBER>`. Leave either blank and that
notification kind falls back to General. **Send test message** always posts to General,
regardless of these settings.

### CoolStuffInc stock tracker

When `TELEGRAM_TOPIC_CSI_TRACKER` is set, the server checks CoolStuffInc's vintage
Pokemon singles about once an hour (HS, Platinum, Diamond & Pearl, EX, and the older
promo pages; the list is `SETS` in `src/csiTracker.js`). After each check it posts
what was restocked, sold, sold out, or changed price to that topic. The first check only
saves a starting point. Data is kept in `csi-tracker.db` next to `store.db`, and
`CSI_TRACKER_INTERVAL_MINUTES` changes how often it checks (default 60).

"Sold" is an estimate based on stock going down between checks. CoolStuffInc never
shows more than "20+", so sales from listings above 20 are not counted until they
drop below 20. To run it by hand and get an HTML report: `npm run csi-track`
(`--notify` also posts to the topic).

### Current stock report

Out-of-stock alerts carry a **📋 Full stock report** button — tap it, or send `/stock` in
the chat, and the bot replies with everything currently sold out. This is a live snapshot
of the `products` table, not a log: once a sold-out order is marked paid (retiring the
card to **sold**) or the card is restocked, it drops off on the next tap — nothing to
clean up by hand. There's no low-stock alert — only a card actually selling out pings you.

Answering this requires the server to poll Telegram for updates in the background, which
starts automatically whenever the bot is configured. Only run one instance of the app
against a given bot token at a time — e.g. don't leave a local `npm start` running
alongside the production deploy — or they'll race each other for the same button taps.

### Managing orders from Telegram

Every order notification is a live status tracker, not just a one-off message. It carries
a button for whatever comes next — **Mark Paid → Mark Packed → Mark Mailed → Mark
Completed** — and tapping one edits that same message in place rather than sending a new
one, so the card always shows the order's current status. **❌ Cancel & Restock** needs a
second tap to confirm (Telegram has no native confirm dialog, unlike the web admin's),
and returns the cards to the shelf exactly like cancelling from Admin → Orders does — it's
the same underlying logic either way, not a separate implementation.

Two commands cover pulling up orders without the web admin:

- `/orders` — currently-open orders (not completed/cancelled), oldest first, each with an
  **Open** button that sends a fresh copy of that order's card. Like the stock report,
  this is a live snapshot, not a full history — for that, use Admin → Orders → **Export
  CSV**.
- `/order CTCG-1234` — looks up one specific order by ID, any status, handy for answering
  a customer's question without logging in.

### Public restock announcements

Set `TELEGRAM_RESTOCK_CHANNEL` to a chat's `@username` (and optionally
`TELEGRAM_RESTOCK_TOPIC` if it has Topics) and Admin → Products → **Add by Set** posts an
announcement there — separate from the private admin chat everything else in this section
goes to, since this one is meant for customers to see. The bot needs to already be a
member of that chat with permission to send messages. Cards left as **draft** (to price or
review before going live) don't count and won't trigger an announcement — only what
actually became purchasable. Single-card adds and edits that set a card to live, Add by
Set, and Add Selected from the card search all trigger this. Bulk Import CSV does not.

Importing several sets back-to-back doesn't post one message per set — they batch into a
single announcement instead, sent ~75 seconds after the last import (or after 5 minutes of
continuous importing, whichever comes first), so a multi-set session reads as one clean
update rather than a burst of separate posts. The announcement lists every set as a
heading, with every card that went live from it underneath (name + price). A batch still
in progress when the app shuts down (e.g. a Railway redeploy) is sent immediately rather
than dropped.

The shop links sit in the post's text (no buttons), and the bot strikes cards out as
**SOLD** in its own restock posts as they sell.

**Hub post.** Admin → Settings → **Telegram Hub** posts and pins a post (live stock numbers and
one **Open Shop** button) in that group, kept up to date every 30 minutes. In a group with Topics it
goes in a topic of its own: make one (e.g. "🛒 Start Here"), long-press it → **Copy Link**,
and paste that as **Hub Topic Link**. The hub post is never posted to General.

**Mini App.** The shop can open inside Telegram, with the buyer logged in by their
Telegram account. In @BotFather: /mybots → the bot → Bot Settings → Configure Mini App →
Enable Mini App → send the shop's address. Then tick **Open the shop inside Telegram** in
Admin → Settings → Telegram Hub: the hub post's Open Shop button and the links in restock posts open the app
(`t.me/<bot>?startapp=…`), and the bot's chat gets a **Shop** button.

### Buyer DMs: wishlists and referrals

Buyers and members talk to the shop bot in a private chat:

- `/wishlist` — shows their wishlist. Tap **Add a card**, type a Pokémon name (e.g.
  `charizard`), then tap the set it's from. The bot DMs them when that card, in that set,
  goes live. Tap an item to remove it. Typing a name without `/wishlist` starts the same
  flow. Wishlist alerts fire on every transition to live, including cancel-restocks. CSV
  import does not trigger them.
- `/referral` — a 10% referral code for the member. A friend who uses it at checkout gets
  10% off. Once that friend's order is marked **paid**, the member is DMed a single-use
  10% code for their next order.

Both codes require the buyer to log in with Telegram on the storefront. Each referral
code belongs to one Telegram account, the owner can't use their own code, and each
referee is rewarded once. Cancelling a paid referral order revokes its reward.

**Setting up website login:** in BotFather run `/setdomain` for your bot and enter the
storefront's domain (e.g. `crazedtcg.com`). Telegram login won't work on `localhost` or on
domains that aren't registered. Logged-in buyers see their orders via the
account button in the nav, then **My orders**. Only orders placed while logged in appear there; the existing
order-ID lookup still works for everything else.

### Forwarding to advertising channels

Set `TELEGRAM_FORWARD_TARGET_CHANNELS` to one or more channels (comma-separated) and you
can hand-pick what gets advertised: forward any message to the bot in your admin chat —
a post from your broadcast channel, a photo, anything — and it replies with a **📢 Send to
ad channels** / **✖ Cancel** button instead of relaying it right away, so a stray forward
never silently blasts out. Tapping **Send** re-forwards the original message to every
target, each still tagged "Forwarded from ..." its original source, not from your admin
chat. The bot needs to already be able to send messages in every target channel.

Append `:<threadId>` to a target to land it in one Topic instead of General — same
**Copy Link** trick as `TELEGRAM_RESTOCK_TOPIC` above, e.g.
`TELEGRAM_FORWARD_TARGET_CHANNELS=@bunbreaks:3`.

#### Channels the bot isn't an admin of

Telegram only lets a bot post into a channel it's already an admin of. If you want to
advertise into a channel you don't control well enough to add the bot as admin, prefix
that one target with `userbot:` to route it through a separate logged-in Telegram
account instead — the account just needs to already be a member there (posting into a
group's General topic just needs normal "send messages" rights; posting into a specific
channel's feed still needs that account to be a channel admin itself, same as any other
member trying to post to a channel — the userbot doesn't get around that, it just means
*you* don't have to add the shop's bot specifically):

```
TELEGRAM_FORWARD_TARGET_CHANNELS=@channel_the_bot_can_post_to,userbot:@bunbreaks:3
```

One-time setup for the userbot account:

1. Log in to [my.telegram.org](https://my.telegram.org) with that account, create an app
   under **API development tools**, and copy the `api_id` / `api_hash`.
2. Put those in `.env` as `TELEGRAM_USERBOT_API_ID` / `TELEGRAM_USERBOT_API_HASH`, then run:
   ```
   npm run telegram-userbot-login
   ```
   It asks for the phone number, the code Telegram texts to it, and the 2FA password if
   one is set, then prints a session string.
3. Paste that as `TELEGRAM_USERBOT_SESSION` in `.env` and restart the app.

That session string is equivalent to the account's password — treat it like a secret,
never commit it, and use a dedicated account rather than a personal one if you can, since
anyone who gets it can act as that account indefinitely until it's revoked from Telegram's
**Settings → Devices**.

## Bulk import / export

Admin → Products has **Bulk Import CSV** and **Export CSV**.

Columns: `name, set, number, condition, price, qty, status, image, notes`.
Only `name` is required. Blank `price` becomes 0, blank `qty` becomes 1, and blank
`status` becomes **draft** — so a rough CSV never accidentally puts unpriced cards on
sale. Grab a starting point from **Download template**.

Import is always **preview first**. You see every row, the image the API matched, and
why anything was skipped, before anything is written. Committing runs in a single
transaction: all rows land or none do.

It flags three things worth catching before they reach the storefront:

- **Invalid rows** — bad condition code, negative price, missing name. Listed with the
  spreadsheet line number so you can fix and re-upload.
- **Duplicates** — same name, set, number and condition as something you already have.
  Skipped by default, so re-importing the same file twice will not double your stock.
- **Set mismatches** — if you write `Base` and the API matches `Base Set 2`, the row is
  marked in red rather than quietly using the wrong art.

Export produces the same format, so the round trip works: export, edit prices in a
spreadsheet, re-import.

### Image lookup

Tick *look up card images* and blank `image` cells are filled from
[api.pokemontcg.io](https://api.pokemontcg.io). Matching widens until something hits:
exact set + number, then number, then set, then name alone. The confidence is shown per
row — treat **name only** and **ambiguous** as "check the art before going live".

Set names are the usual trap. The API's `set.name` filter matches loosely, so `"Base"`
also matches `"Base Set 2"` — and returns it *first*. Candidates are therefore scored,
with the `/102` in a number like `4/102` used to pin down which set is meant, since it
gives the set's card count.

Quota is roughly **1,000 lookups a day** anonymously. A free key from
[dev.pokemontcg.io](https://dev.pokemontcg.io) raises it to 20,000 — put it in `.env`
as `POKEMON_TCG_API_KEY`. Results are cached in memory and requests are capped at 4 at
a time, and their API returns occasional 502s so failed lookups are retried twice
before giving up.

The API also reports TCGPlayer market prices, shown next to rows you left unpriced as
a reference. They are never applied automatically — your pricing is yours.

Limits: 500 rows and 2 MB per import.

## Payment flow

There is no payment gateway. Checkout reserves the cards and shows the buyer:

1. **Step 1 — Pay $X.XX** — your PayNow QR, plus the amount and the order ID written
   out as text (a shopper on a phone usually cannot scan a QR shown on that same phone).
2. **Step 2 — Send your payment screenshot** — a link to your Telegram, currently
   `@Cqvie`.

You then confirm the transfer in your banking app and click **Advance** in
Admin → Orders. Nothing marks itself paid.

**Unpaid orders expire.** An online order still *awaiting payment* after
**Reservation Minutes** (Settings, default 15) is cancelled automatically, its cards go
back on sale, and the bot posts a "⏰ Unpaid order released" message to the sales topic.
The clock runs until *you* mark the order paid, so mark payments promptly. If a buyer
paid just after expiry, restore it (below). Set the value to 0 to turn expiry off. Claim
sale bills never expire.

**Restoring a cancelled order.** Cancelled orders (shop orders and claim sale bills)
have a **Restore** button. It first checks every card is still on sale. Cards that sold
since, or that you hid, drafted or deleted, are listed with the reason, and you can
restore the order without them (the total, including any promo discount, is worked out
again). Choose whether the buyer still needs to pay (they get a fresh payment window
from now) or has already paid. The cards come off sale again exactly as at checkout, and
a buyer who logged in with Telegram is told their order is back on.

All of it is editable in Admin → Settings:

| Setting | Effect |
|---|---|
| PayNow QR Code | Image on the confirmation screen. Upload saves immediately |
| PayNow Payee Name | Optional caption under the QR, e.g. your registered name |
| Order Contact Telegram | The handle buyers are told to message |
| PayNow Instructions | The wording of Step 1 |

The QR lives at `uploads/paynow-qr.jpg` and is covered by `deploy/backup.sh`.

> **Verify the QR yourself.** Scan it with your own banking app and confirm the payee
> name is yours before taking real orders. Nothing in this app can check that a QR
> image points at your account — an incorrect one sends customer money elsewhere.

## Claim sales (Telegram)

Every 30 minutes the site reads the **Claim Sale Channel** through the userbot account.
Once a post is 2 hours old, a claim in its comments is added to that buyer's bill on
Admin → Claim Sales; a card nobody claimed is listed on `/leftovers` for a week.

- **Claimed after it was listed.** The card comes off the site and is added to the
  buyer's bill, including one already taken down after its week or hidden by you. If it
  had already been bought or reserved on the website, nobody is billed and you're told to
  sort it out with the buyer; if that web order is cancelled later, the card comes off the
  site again and goes on the buyer's bill. A card you removed from a bill by hand, or a
  late-claim bill you deleted, is never billed again.
- **Comments are re-read** whenever their count changes, and every few hours anyway
  (an edited comment keeps the count). Each run re-reads a limited number; the rest
  wait for the next run.
- **Settings → Claim Sale Leftovers: Off** only stops listing leftovers. Claims are
  still billed and late claims still handled.
- **Load This Sale** re-checks one sale day straight away and does the same: a card
  showing "Claimed" but still "Listed" (for example from before this fix) is taken down
  and billed the next time you load that sale, or on the next automatic run if the
  sale was in the last week.

## Deploying to a VPS

Assumes Ubuntu/Debian and a domain already pointed at the server.

```bash
# on the VPS, as root
adduser --system --group --home /opt/crazed-tcg crazedtcg
curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt install -y nodejs sqlite3

# upload the project to /opt/crazed-tcg (git clone, scp, rsync — your choice)
cd /opt/crazed-tcg
npm ci --omit=dev
cp .env.example .env && nano .env         # SESSION_SECRET, NODE_ENV=production, Telegram
npm run set-password -- admin "a-long-passphrase"
chown -R crazedtcg:crazedtcg /opt/crazed-tcg

cp deploy/crazed-tcg.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now crazed-tcg
journalctl -u crazed-tcg -f               # confirm it started
```

Then put HTTPS in front of it — `deploy/Caddyfile` is the shortest path (automatic
certificates), `deploy/nginx.conf.example` if you prefer nginx + certbot.

Finally, firewall the app port so nobody can bypass your proxy:

```bash
ufw allow 22 && ufw allow 80 && ufw allow 443 && ufw enable
```

`HOST=127.0.0.1` in `.env` is a good extra belt-and-braces once the proxy is working.

### Backups

`deploy/backup.sh` dumps the database and uploads nightly. Copy the archives off the
box — a backup sitting on the same disk is not a backup.

## Day-to-day

| Task | Where |
|---|---|
| Add a card | Admin → Products → Add Product |
| Fill details from card name | Add Product → Search API |
| Take a card off sale | Products → Hide |
| Mark an order paid/packed/mailed | Orders → Advance |
| Cancel and return cards to stock | Orders → View → Cancel & Restock |
| Change mailing fee, PayNow QR or contact | Admin → Settings |
| Change your password | `npm run set-password -- admin "new-passphrase"` |

Only products with status **live** *and* quantity above zero appear on the storefront.

## What the backend guarantees

- **No double-selling.** Reserving stock and writing the order happen in one SQLite
  transaction. Five simultaneous orders for a single card produce one sale and four
  "just sold" errors, verified by test.
- **Prices come from the database.** The browser sends only card IDs; a tampered cart
  that claims a $250 card costs $0.01 is still charged $250.
- **The admin is actually locked.** bcrypt-hashed password, httpOnly session cookie,
  rate-limited login, every `/api/admin/*` route guarded server-side.
- **Uploads are constrained.** Images only, 6 MB cap, random server-side filenames.

## Deliberately not included

- **Automatic payment confirmation.** The PayNow QR is a static image; it cannot tell
  the app that money arrived, and it cannot pre-fill the amount or reference in the
  buyer's banking app. You verify each transfer by hand. Automating this needs either
  a payment provider (Stripe, HitPay) or a dynamic SGQR generated per order.
- **Passwords and order-status emails.** Customers have no password accounts. Optional
  login is through Telegram only, and order updates go out over Telegram.
