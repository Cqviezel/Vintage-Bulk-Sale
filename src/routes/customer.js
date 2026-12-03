'use strict';

const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');

const { getSettings } = require('../db');
const orders = require('../orders');
const storeCredit = require('../storeCredit');
const pickup = require('../pickup');
const telegram = require('../telegram');

const router = express.Router();

const LOGIN_MAX_AGE_SECONDS = 24 * 60 * 60;

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please try again shortly.' },
});

/**
 * Checks the payload from Telegram's Login Widget. The hash is an HMAC over the other
 * fields, keyed by SHA-256 of the bot token, so only Telegram can produce a valid one.
 * https://core.telegram.org/widgets/login#checking-authorization
 */
function verifyLoginPayload(data) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !data || typeof data.hash !== 'string' || !/^[0-9a-f]{64}$/.test(data.hash)) return null;

  const checkString = Object.keys(data)
    .filter((k) => k !== 'hash' && data[k] !== undefined && data[k] !== null)
    .sort()
    .map((k) => `${k}=${data[k]}`)
    .join('\n');
  const secret = crypto.createHash('sha256').update(token).digest();
  const expected = crypto.createHmac('sha256', secret).update(checkString).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(data.hash, 'hex'))) return null;

  const id = Number(data.id);
  const authDate = Number(data.auth_date);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  if (!Number.isFinite(authDate) || now - authDate > LOGIN_MAX_AGE_SECONDS) return null;

  return {
    id,
    username: String(data.username || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 32),
    firstName: String(data.first_name || '').slice(0, 64),
  };
}

/**
 * Checks the init data Telegram hands the shop when it's opened as a Mini App. Like the
 * login widget's, but keyed by HMAC("WebAppData", bot token), over the URL-encoded
 * fields. https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
function verifyWebAppData(initData) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || typeof initData !== 'string' || !initData || initData.length > 8192) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
  params.delete('hash');
  const checkString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  const expected = crypto.createHmac('sha256', secret).update(checkString).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(hash, 'hex'))) return null;

  const authDate = Number(params.get('auth_date'));
  if (!Number.isFinite(authDate) || Math.floor(Date.now() / 1000) - authDate > LOGIN_MAX_AGE_SECONDS) return null;
  let user;
  try {
    user = JSON.parse(params.get('user') || 'null');
  } catch {
    return null;
  }
  const id = Number(user && user.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return {
    id,
    username: String(user.username || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 32),
    firstName: String(user.first_name || '').slice(0, 64),
  };
}

// Every page of the Mini App checks in, so this allows more than the login widget's limit.
const webAppLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please try again shortly.' },
});

function publicCustomer(c) {
  return { id: c.id, username: c.username, firstName: c.firstName };
}

/** The logged-in buyer's store credit: balance, progress to the next reward, expiry. */
function creditForSession(c) {
  const rules = storeCredit.publicRules();
  if (!rules.enabled) return { ...rules, balance: 0 };
  return { ...rules, ...storeCredit.creditFor({ id: c.id, handle: c.username ? '@' + c.username : '' }) };
}

router.get('/me', async (req, res) => {
  await telegram.ensureBotIdentity();
  const c = req.session && req.session.customer;
  res.json({
    botId: telegram.getBotId(),
    botUsername: telegram.getBotUsername(),
    customer: c ? publicCustomer(c) : null,
    credit: c ? creditForSession(c) : null,
  });
});

router.post('/login', loginLimiter, (req, res, next) => {
  const customer = verifyLoginPayload(req.body);
  if (!customer) return res.status(401).json({ error: 'Telegram login could not be verified. Please try again.' });

  req.session.regenerate((err) => {
    if (err) return next(err);
    req.session.customer = customer;
    res.json({ customer: publicCustomer(customer) });
  });
});

// The shop opened inside Telegram (public/js/tgapp.js): logged in as that Telegram user.
router.post('/webapp-login', webAppLimiter, (req, res, next) => {
  const customer = verifyWebAppData(req.body && req.body.initData);
  if (!customer) return res.status(401).json({ error: 'Telegram login could not be verified.' });
  const current = req.session && req.session.customer;
  if (current && current.id === customer.id) {
    req.session.customer = customer; // keeps a changed @username up to date
    return res.json({ customer: publicCustomer(customer) });
  }
  req.session.regenerate((err) => {
    if (err) return next(err);
    req.session.customer = customer;
    res.json({ customer: publicCustomer(customer) });
  });
});

router.post('/logout', (req, res, next) => {
  req.session.regenerate((err) => {
    if (err) return next(err);
    res.json({ ok: true });
  });
});

router.get('/orders', (req, res) => {
  if (!req.session || !req.session.customer) {
    return res.status(401).json({ error: 'Log in with Telegram to see your orders.' });
  }
  const rows = orders.listOrdersForCustomer(req.session.customer.id, req.session.customer.username);
  const minutes = getSettings().reservation;
  res.json(
    rows.map((order) => ({
      id: order.id,
      status: order.status,
      delivery: order.delivery,
      pickupLabel: order.pickup_label,
      source: order.source,
      subtotal: order.subtotal,
      discount: order.discount,
      promoCode: order.promo_code,
      creditUsed: order.credit_used || 0,
      fee: order.fee,
      total: order.total,
      createdAt: order.created_at,
      // When an unpaid shop order's cards go back on sale (ISO, or null), and the
      // SingPost tracking number and link ('' until the order is mailed with one).
      ...orders.reservationFields(order, minutes),
      ...orders.trackingFields(order),
      items: orders.getOrderItems(order.id).map((i) => ({
        name: i.name,
        set: i.set_name,
        number: i.number,
        condition: i.condition,
        variant: i.variant,
        price: i.price,
        image: i.image,
      })),
    }))
  );
});

// Claim sale bills: mail them, or collect at an upcoming event (src/pickup.js). Until paid.
router.get('/claim-delivery', (req, res) => {
  if (!req.session || !req.session.customer) return res.status(401).json({ error: 'Log in with Telegram first.' });
  res.json(pickup.claimDeliveryState(req.session.customer));
});

router.post('/claim-delivery', (req, res) => {
  if (!req.session || !req.session.customer) return res.status(401).json({ error: 'Log in with Telegram first.' });
  const body = req.body || {};
  const result = pickup.chooseForBuyer(req.session.customer, String(body.choice || ''), String(body.eventId || ''));
  if (!result.ok) return res.status(result.status || 400).json({ error: result.error });
  res.json({ ...pickup.claimDeliveryState(req.session.customer), changed: result.changed });
});

module.exports = { router, verifyLoginPayload, verifyWebAppData };
