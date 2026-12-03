'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db } = require('./db');

// Real hashes use cost 12 (setPassword below). A lookup for a username that doesn't
// exist is compared against this throwaway hash of the same cost, so a wrong username
// and a wrong password take the same amount of time. It has to be a well-formed hash:
// bcryptjs returns false instantly, without hashing, for anything that isn't 60 chars.
const BCRYPT_COST = 12;
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(18).toString('base64'), BCRYPT_COST);

const findUser = db.prepare('SELECT * FROM admin_users WHERE username = ?');
const countUsers = db.prepare('SELECT COUNT(*) AS n FROM admin_users');
const upsertUser = db.prepare(
  'INSERT INTO admin_users (username, password_hash) VALUES (@username, @hash) ' +
    'ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash'
);

function hasAdmin() {
  return countUsers.get().n > 0;
}

function setPassword(username, plainPassword) {
  if (!username || !plainPassword) throw new Error('username and password are required');
  if (plainPassword.length < 10) {
    throw new Error('password must be at least 10 characters');
  }
  const hash = bcrypt.hashSync(plainPassword, BCRYPT_COST);
  upsertUser.run({ username, hash });
}

/** Synchronous check. Blocks the event loop for the whole bcrypt run, so request
    handlers should prefer verifyAsync. */
function verify(username, plainPassword) {
  const user = findUser.get(username);
  // Hash even when the user is missing so a wrong username and a wrong password
  // take the same amount of time.
  const ok = bcrypt.compareSync(plainPassword, user ? user.password_hash : DUMMY_HASH);
  return ok && Boolean(user);
}

/** Same result as verify(), but bcryptjs yields between rounds so other requests keep
    being served while a sign-in attempt is checked. Resolves to a boolean. */
async function verifyAsync(username, plainPassword) {
  const user = findUser.get(username);
  const ok = await bcrypt.compare(plainPassword, user ? user.password_hash : DUMMY_HASH);
  return ok && Boolean(user);
}

/** Route guard for the admin API — returns JSON so the frontend can react. */
function requireAuth(req, res, next) {
  if (req.session && req.session.user) return next();
  res.status(401).json({ error: 'Not signed in' });
}

/** Page guard for /admin — redirects a browser to the login screen. */
function requireAuthPage(req, res, next) {
  if (req.session && req.session.user) return next();
  res.redirect('/admin/login');
}

module.exports = { hasAdmin, setPassword, verify, verifyAsync, requireAuth, requireAuthPage };
