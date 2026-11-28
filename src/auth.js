'use strict';
const crypto = require('crypto');
const db = require('./db');

const TOKEN_DAYS = 30;
const COOKIE = 'pulse_auth';

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(password, salt, 64);
  const known = Buffer.from(hash, 'hex');
  return known.length === test.length && crypto.timingSafeEqual(known, test);
}

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function createToken(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO auth_tokens (token, user_id, expires_at) VALUES (?, ?, ?)')
    .run(token, userId, Date.now() + TOKEN_DAYS * 864e5);
  return token;
}

function userFromCookieHeader(header) {
  const token = parseCookies(header)[COOKIE];
  if (!token) return null;
  const row = db.prepare(`SELECT u.id, u.name, u.email, t.expires_at FROM auth_tokens t
    JOIN users u ON u.id = t.user_id WHERE t.token = ?`).get(token);
  if (!row) return null;
  if (row.expires_at < Date.now()) {
    db.prepare('DELETE FROM auth_tokens WHERE token = ?').run(token);
    return null;
  }
  return { id: row.id, name: row.name, email: row.email };
}

function setAuthCookie(res, token) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie',
    `${COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${TOKEN_DAYS * 86400}${secure}`);
}

function clearAuthCookie(req, res) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) db.prepare('DELETE FROM auth_tokens WHERE token = ?').run(token);
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
}

function requireUser(req, res, next) {
  const user = userFromCookieHeader(req.headers.cookie);
  if (!user) {
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Please sign in.' });
    return res.redirect('/login');
  }
  req.user = user;
  next();
}

module.exports = {
  hashPassword, verifyPassword, createToken, userFromCookieHeader,
  setAuthCookie, clearAuthCookie, requireUser,
};
