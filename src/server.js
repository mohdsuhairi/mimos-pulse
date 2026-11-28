'use strict';
process.removeAllListeners('warning'); // silence node:sqlite experimental warning
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const db = require('./db');
const auth = require('./auth');
const S = require('./slides');
const live = require('./live');

const PORT = process.env.PORT || 3000;
const BRAND = {
  app: process.env.APP_NAME || 'MIMOS Pulse',
  org: process.env.ORG_NAME || 'MIMOS Academy',
};
const ALLOW_SIGNUP = process.env.ALLOW_SIGNUP !== 'false';
const SIGNUP_CODE = process.env.SIGNUP_CODE || ''; // optional invite code for trainer sign-up

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
const PUB = path.join(__dirname, '..', 'public');
app.use(express.static(PUB, { extensions: ['html'], maxAge: '1h' }));

const fs = require('fs');
const pageCache = new Map();
const page = (name) => (req, res) => {
  let html = pageCache.get(name);
  if (!html || process.env.NODE_ENV !== 'production') {
    const head = fs.readFileSync(path.join(PUB, 'pages', '_head.html'), 'utf8');
    html = fs.readFileSync(path.join(PUB, 'pages', `${name}.html`), 'utf8').replace('<!--HEAD-->', head);
    pageCache.set(name, html);
  }
  res.type('html').send(html);
};
const now = () => Date.now();

// ---------- Pages ----------
app.get('/', page('home'));
app.get('/login', page('login'));
app.get('/signup', page('login'));
app.get('/j/:code?', page('join'));
app.get('/join', page('join'));
app.get('/dashboard', auth.requireUser, page('dashboard'));
app.get('/edit/:id', auth.requireUser, page('editor'));
app.get('/present/:code', auth.requireUser, page('present'));
app.get('/results/:id', auth.requireUser, page('results'));

app.get('/api/config', (req, res) => res.json({ brand: BRAND, allowSignup: ALLOW_SIGNUP, signupCode: !!SIGNUP_CODE }));

// ---------- Auth ----------
const attempts = new Map();
function rateLimited(key) {
  const t = now();
  const list = (attempts.get(key) || []).filter((x) => t - x < 15 * 60e3);
  list.push(t);
  attempts.set(key, list);
  return list.length > 20;
}

app.post('/api/signup', (req, res) => {
  if (!ALLOW_SIGNUP) return res.status(403).json({ error: 'Sign-up is closed. Ask your administrator for an account.' });
  if (SIGNUP_CODE && req.body.inviteCode !== SIGNUP_CODE) return res.status(403).json({ error: 'The invite code is not correct.' });
  const name = String(req.body.name || '').trim().slice(0, 80);
  const email = String(req.body.email || '').trim().toLowerCase().slice(0, 160);
  const password = String(req.body.password || '');
  if (!name || !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Enter your name and a valid email.' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) return res.status(409).json({ error: 'An account with this email already exists.' });
  const info = db.prepare('INSERT INTO users (name, email, pass_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(name, email, auth.hashPassword(password), now());
  const userId = Number(info.lastInsertRowid);
  createSample(userId);
  auth.setAuthCookie(res, auth.createToken(userId));
  res.json({ ok: true });
});

app.post('/api/login', (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (rateLimited(`${req.ip}:${email}`)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !auth.verifyPassword(String(req.body.password || ''), user.pass_hash)) {
    return res.status(401).json({ error: 'Email or password is not correct.' });
  }
  auth.setAuthCookie(res, auth.createToken(user.id));
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => { auth.clearAuthCookie(req, res); res.json({ ok: true }); });
app.get('/api/me', auth.requireUser, (req, res) => res.json(req.user));

// ---------- Presentations ----------
const ownPres = (req) => db.prepare('SELECT * FROM presentations WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);

app.get('/api/presentations', auth.requireUser, (req, res) => {
  const rows = db.prepare(`SELECT p.id, p.title, p.slides, p.updated_at,
      (SELECT code FROM live_sessions l WHERE l.presentation_id = p.id AND l.ended_at IS NULL ORDER BY id DESC LIMIT 1) AS live_code,
      (SELECT COUNT(*) FROM live_sessions l WHERE l.presentation_id = p.id) AS runs
    FROM presentations p WHERE p.user_id = ? ORDER BY p.updated_at DESC`).all(req.user.id);
  res.json(rows.map((r) => ({ id: r.id, title: r.title, slideCount: JSON.parse(r.slides).length,
    updatedAt: r.updated_at, liveCode: r.live_code, runs: r.runs })));
});

app.post('/api/presentations', auth.requireUser, (req, res) => {
  const title = String(req.body.title || 'Untitled presentation').slice(0, 120);
  const slides = S.sanitizeSlides(req.body.slides || [{ type: 'poll', question: '', options: [{ text: '' }, { text: '' }] }]);
  const info = db.prepare('INSERT INTO presentations (user_id, title, slides, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(req.user.id, title, JSON.stringify(slides), now(), now());
  res.json({ id: Number(info.lastInsertRowid) });
});

app.get('/api/presentations/:id', auth.requireUser, (req, res) => {
  const p = ownPres(req);
  if (!p) return res.status(404).json({ error: 'Not found' });
  res.json({ id: p.id, title: p.title, slides: JSON.parse(p.slides), updatedAt: p.updated_at });
});

app.put('/api/presentations/:id', auth.requireUser, (req, res) => {
  const p = ownPres(req);
  if (!p) return res.status(404).json({ error: 'Not found' });
  const title = String(req.body.title || p.title).slice(0, 120) || 'Untitled presentation';
  const slides = S.sanitizeSlides(req.body.slides);
  db.prepare('UPDATE presentations SET title = ?, slides = ?, updated_at = ? WHERE id = ?')
    .run(title, JSON.stringify(slides), now(), p.id);
  res.json({ ok: true, slides });
});

app.post('/api/presentations/:id/duplicate', auth.requireUser, (req, res) => {
  const p = ownPres(req);
  if (!p) return res.status(404).json({ error: 'Not found' });
  const slides = JSON.parse(p.slides).map((s) => ({ ...s, id: S.newId() }));
  const info = db.prepare('INSERT INTO presentations (user_id, title, slides, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(req.user.id, `${p.title} (copy)`.slice(0, 120), JSON.stringify(slides), now(), now());
  res.json({ id: Number(info.lastInsertRowid) });
});

app.delete('/api/presentations/:id', auth.requireUser, (req, res) => {
  const p = ownPres(req);
  if (!p) return res.status(404).json({ error: 'Not found' });
  const active = db.prepare('SELECT code FROM live_sessions WHERE presentation_id = ? AND ended_at IS NULL').all(p.id);
  for (const a of active) { const l = live.getLive(a.code); if (l) live.endSession(l); }
  db.prepare('DELETE FROM presentations WHERE id = ?').run(p.id);
  res.json({ ok: true });
});

app.post('/api/presentations/:id/start', auth.requireUser, (req, res) => {
  const p = ownPres(req);
  if (!p) return res.status(404).json({ error: 'Not found' });
  if (!JSON.parse(p.slides).length) return res.status(400).json({ error: 'Add at least one slide first.' });
  const l = live.startSession(p, req.user.id);
  res.json({ code: l.code });
});

// ---------- Past sessions & results ----------
app.get('/api/presentations/:id/sessions', auth.requireUser, (req, res) => {
  const p = ownPres(req);
  if (!p) return res.status(404).json({ error: 'Not found' });
  res.json(db.prepare(`SELECT l.id, l.code, l.started_at, l.ended_at,
      (SELECT COUNT(*) FROM participants x WHERE x.session_id = l.id) AS participants
    FROM live_sessions l WHERE l.presentation_id = ? ORDER BY l.id DESC`).all(p.id));
});

function loadResults(sessionId, userId) {
  const row = db.prepare('SELECT * FROM live_sessions WHERE id = ? AND user_id = ?').get(sessionId, userId);
  if (!row) return null;
  const inMem = row.ended_at ? null : live.getLive(row.code);
  const slides = inMem ? inMem.slides : JSON.parse(row.slides);
  const state = inMem ? inMem.state : JSON.parse(row.state || '{}');
  const participants = new Map(db.prepare('SELECT pid, name, score FROM participants WHERE session_id = ?')
    .all(row.id).map((p) => [p.pid, { name: p.name, score: p.score }]));
  const resp = new Map();
  for (const r of db.prepare('SELECT slide_id, pid, data FROM responses WHERE session_id = ?').all(row.id)) {
    if (!resp.has(r.slide_id)) resp.set(r.slide_id, new Map());
    resp.get(r.slide_id).set(r.pid, JSON.parse(r.data));
  }
  const qs = new Map();
  for (const x of db.prepare('SELECT * FROM questions WHERE session_id = ? ORDER BY created_at').all(row.id)) {
    if (!qs.has(x.slide_id)) qs.set(x.slide_id, []);
    qs.get(x.slide_id).push({ id: x.id, pid: x.pid, text: x.text, voters: new Set(JSON.parse(x.voters)),
      answered: !!x.answered, hidden: !!x.hidden, at: x.created_at, name: (participants.get(x.pid) || {}).name });
  }
  const results = slides.map((s) => ({ slide: s,
    results: S.aggregate(s, resp.get(s.id) || new Map(), qs.get(s.id) || [], participants, { hidden: (state.hidden || {})[s.id] }) }));
  return { row, slides, participants, resp, qs, results };
}

app.get('/api/sessions/:id/results', auth.requireUser, (req, res) => {
  const r = loadResults(req.params.id, req.user.id);
  if (!r) return res.status(404).json({ error: 'Not found' });
  res.json({ id: r.row.id, title: r.row.title, code: r.row.code, startedAt: r.row.started_at, endedAt: r.row.ended_at,
    participants: r.participants.size, leaderboard: S.leaderboard(r.participants, 50), slides: r.results });
});

const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : s;
};

app.get('/api/sessions/:id/export.csv', auth.requireUser, (req, res) => {
  const r = loadResults(req.params.id, req.user.id);
  if (!r) return res.status(404).send('Not found');
  const rows = [['Slide #', 'Slide type', 'Question', 'Participant', 'Answer', 'Correct', 'Points']];
  r.slides.forEach((s, i) => {
    const m = r.resp.get(s.id) || new Map();
    for (const [pid, d] of m) {
      const name = (r.participants.get(pid) || {}).name || pid;
      let answer = '';
      if (s.type === 'poll') answer = d.choices.map((c) => (s.options[c] || {}).text).join(' | ');
      if (s.type === 'quiz') answer = (s.options[d.choice] || {}).text;
      if (s.type === 'wordcloud' || s.type === 'open') answer = d.items.join(' | ');
      if (s.type === 'scale') answer = s.statements.map((t, j) => `${t}: ${d.ratings[j] == null ? '-' : d.ratings[j]}`).join(' | ');
      rows.push([i + 1, s.type, s.question, name, answer,
        s.type === 'quiz' ? (d.choice === s.correct ? 'yes' : 'no') : '', s.type === 'quiz' ? d.points || 0 : '']);
    }
    for (const x of r.qs.get(s.id) || []) {
      rows.push([i + 1, s.type, s.question, x.name || 'Anonymous', x.text, '', `${x.voters.size} votes${x.answered ? ', answered' : ''}`]);
    }
  });
  rows.push([]);
  rows.push(['Leaderboard']);
  S.leaderboard(r.participants, 1e9).forEach((p) => rows.push([p.rank, '', '', p.name, '', '', p.score]));
  const fname = `${r.row.title.replace(/[^a-z0-9]+/gi, '-').slice(0, 50)}-${r.row.code}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
  res.send('﻿' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n'));
});

// QR code for the join link
app.get('/qr/:code.svg', async (req, res) => {
  const code = String(req.params.code).replace(/\D/g, '').slice(0, 8);
  const url = `${req.protocol}://${req.get('host')}/j/${code}`;
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, color: { dark: '#1c1a1b', light: '#ffffff' } });
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(svg);
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

// A ready-made demo presentation for new trainers.
function createSample(userId) {
  const slides = S.sanitizeSlides([
    { type: 'content', question: 'Welcome to today\'s session', body: 'Join on your phone using the code at the top of the screen.' },
    { type: 'wordcloud', question: 'In one word, how are you feeling today?', maxEntries: 2 },
    { type: 'poll', question: 'How much experience do you have with this topic?', options: [{ text: 'None yet' }, { text: 'A little' }, { text: 'Quite a lot' }, { text: 'I could teach it' }] },
    { type: 'quiz', question: 'Which of these is a renewable energy source?', options: [{ text: 'Coal' }, { text: 'Solar' }, { text: 'Natural gas' }, { text: 'Diesel' }], correct: 1, timeLimit: 20 },
    { type: 'quiz', question: 'What does "AI" stand for?', options: [{ text: 'Automated Input' }, { text: 'Artificial Intelligence' }, { text: 'Applied Information' }], correct: 1, timeLimit: 15 },
    { type: 'leaderboard', question: 'Leaderboard' },
    { type: 'scale', question: 'Rate today\'s session', statements: ['Content was relevant', 'Trainer was clear', 'I can apply this at work'], min: 1, max: 5, minLabel: 'Disagree', maxLabel: 'Agree' },
    { type: 'open', question: 'What is one thing you will do differently after today?', maxEntries: 1 },
    { type: 'qa', question: 'Any questions for the trainer?' },
  ]);
  db.prepare('INSERT INTO presentations (user_id, title, slides, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(userId, 'Sample: Interactive training session', JSON.stringify(slides), now(), now());
}

const server = http.createServer(app);
const io = new Server(server, { pingInterval: 20000, pingTimeout: 25000, maxHttpBufferSize: 1e5 });
live.init(io, { brand: BRAND });

server.listen(PORT, () => console.log(`${BRAND.app} running on http://localhost:${PORT}`));
module.exports = server;
