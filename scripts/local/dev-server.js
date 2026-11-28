'use strict';
// Local stand-in for Netlify + Supabase, for development and automated tests only.
// Serves /web with the same redirects as netlify.toml, and emulates the two Supabase
// endpoints the app uses: /auth/v1/* (email + password) and /rest/v1/rpc/<function>.
// Database calls run against a local Postgres with the real supabase/schema.sql, using
// the same roles (anon / authenticated) and JWT-claims mechanism as Supabase.
//
//   DATABASE_URL=postgres://user:pass@localhost/pulse node scripts/local/dev-server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const PORT = process.env.PORT || 8888;
const WEB = path.join(__dirname, '..', '..', 'web');
const pool = new Pool({ connectionString: process.env.DATABASE_URL || 'postgres://tester:tester@localhost/pulse', max: 20 });
const ANON = 'local-anon-key';
const tokens = new Map(); // access token -> { sub, exp }
const refresh = new Map(); // refresh token -> sub

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };
const REWRITES = [[/^\/j(\/.*)?$/, '/join.html'], [/^\/edit\/.+/, '/editor.html'], [/^\/present\/.+/, '/present.html'], [/^\/results\/.+/, '/results.html']];

const send = (res, status, body, type = 'application/json') => {
  res.writeHead(status, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};
const readBody = (req) => new Promise((resolve) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { resolve({}); } });
});
const hash = (p) => crypto.createHash('sha256').update(p).digest('hex');

function issue(user) {
  const at = crypto.randomBytes(24).toString('hex');
  const rt = crypto.randomBytes(24).toString('hex');
  tokens.set(at, { sub: user.id, exp: Date.now() + 3600e3 });
  refresh.set(rt, user.id);
  return { access_token: at, refresh_token: rt, token_type: 'bearer', expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: user.id, email: user.email, user_metadata: { name: user.name } } };
}

async function auth(req, res, route, body) {
  const db = pool;
  if (route === 'signup') {
    if (!body.email || !body.password || body.password.length < 6) return send(res, 422, { msg: 'Password should be at least 6 characters.' });
    try {
      const r = await db.query('insert into auth.users (email, pass, name) values ($1, $2, $3) returning *',
        [String(body.email).toLowerCase(), hash(body.password), body.data && body.data.name]);
      return send(res, 200, issue(r.rows[0]));
    } catch (e) { return send(res, 422, { msg: 'User already registered' }); }
  }
  if (route === 'token') {
    const grant = new URL(req.url, 'http://x').searchParams.get('grant_type');
    if (grant === 'password') {
      const r = await db.query('select * from auth.users where email = $1 and pass = $2', [String(body.email).toLowerCase(), hash(body.password || '')]);
      if (!r.rows[0]) return send(res, 400, { error: 'invalid_grant', error_description: 'Invalid login credentials' });
      return send(res, 200, issue(r.rows[0]));
    }
    if (grant === 'refresh_token') {
      const sub = refresh.get(body.refresh_token);
      if (!sub) return send(res, 400, { error_description: 'Invalid Refresh Token' });
      const r = await db.query('select * from auth.users where id = $1', [sub]);
      return send(res, 200, issue(r.rows[0]));
    }
  }
  if (route === 'logout') return send(res, 204, '');
  return send(res, 404, { msg: 'not found' });
}

async function rpc(req, res, fn, body) {
  if (!/^[a-z_]+$/.test(fn) || fn.startsWith('_')) return send(res, 404, { message: 'Not found' });
  const bearer = (req.headers.authorization || '').replace(/^Bearer /, '');
  let role = 'anon';
  let claims = { role: 'anon' };
  if (bearer && bearer !== ANON) {
    const t = tokens.get(bearer);
    if (!t || t.exp < Date.now()) return send(res, 401, { message: 'JWT expired' });
    role = 'authenticated';
    claims = { role, sub: t.sub };
  }
  const keys = Object.keys(body).filter((k) => /^p_[a-z_]+$/.test(k));
  const args = keys.map((k, i) => `${k} => $${i + 1}`).join(', ');
  const vals = keys.map((k) => (body[k] !== null && typeof body[k] === 'object' ? JSON.stringify(body[k]) : body[k]));
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
    await client.query(`set local role ${role}`);
    const r = await client.query(`select to_json(public.${fn}(${args})) as out`, vals);
    await client.query('commit');
    return send(res, 200, JSON.stringify(r.rows[0].out));
  } catch (e) {
    await client.query('rollback').catch(() => {});
    return send(res, 400, { message: e.message, code: e.code });
  } finally { client.release(); }
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'POST, GET' });
    return res.end();
  }
  if (url.pathname.startsWith('/auth/v1/')) return auth(req, res, url.pathname.slice(9), await readBody(req));
  if (url.pathname.startsWith('/rest/v1/rpc/')) return rpc(req, res, url.pathname.slice(13), await readBody(req));
  if (url.pathname === '/config.js') {
    return send(res, 200, `window.PULSE_CONFIG = ${JSON.stringify({ supabaseUrl: `http://${req.headers.host}`, supabaseAnonKey: ANON, appName: 'MIMOS Pulse', orgName: 'MIMOS Academy', allowSignup: true })};`, 'text/javascript');
  }
  let p = url.pathname;
  for (const [re, to] of REWRITES) if (re.test(p)) p = to;
  if (p === '/') p = '/index.html';
  if (!path.extname(p)) p += '.html';
  const file = path.join(WEB, path.normalize(p));
  if (!file.startsWith(WEB) || !fs.existsSync(file)) return send(res, 404, 'Not found', 'text/plain');
  return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
}).listen(PORT, () => console.log(`Local Netlify+Supabase emulator on http://localhost:${PORT}`));
