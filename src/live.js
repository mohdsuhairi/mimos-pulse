'use strict';
// Live session engine: in-memory state per session, persisted to SQLite, broadcast over Socket.IO.
const crypto = require('crypto');
const db = require('./db');
const S = require('./slides');
const { userFromCookieHeader } = require('./auth');

const sessions = new Map(); // code -> live
const BROADCAST_MS = 250;

const q = {
  insertSession: db.prepare(`INSERT INTO live_sessions (presentation_id, user_id, code, title, slides, state, started_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`),
  activeByCode: db.prepare('SELECT * FROM live_sessions WHERE code = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1'),
  activeByPres: db.prepare('SELECT * FROM live_sessions WHERE presentation_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1'),
  saveState: db.prepare('UPDATE live_sessions SET state = ? WHERE id = ?'),
  end: db.prepare('UPDATE live_sessions SET ended_at = ? WHERE id = ?'),
  upsertParticipant: db.prepare(`INSERT INTO participants (session_id, pid, name, score, joined_at) VALUES (?, ?, ?, 0, ?)
    ON CONFLICT(session_id, pid) DO UPDATE SET name = excluded.name`),
  setScore: db.prepare('UPDATE participants SET score = ? WHERE session_id = ? AND pid = ?'),
  resetScores: db.prepare('UPDATE participants SET score = 0 WHERE session_id = ?'),
  participants: db.prepare('SELECT pid, name, score FROM participants WHERE session_id = ?'),
  upsertResponse: db.prepare(`INSERT INTO responses (session_id, slide_id, pid, data, created_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(session_id, slide_id, pid) DO UPDATE SET data = excluded.data, created_at = excluded.created_at`),
  responses: db.prepare('SELECT slide_id, pid, data FROM responses WHERE session_id = ?'),
  clearResponses: db.prepare('DELETE FROM responses WHERE session_id = ? AND slide_id = ?'),
  insertQuestion: db.prepare(`INSERT INTO questions (id, session_id, slide_id, pid, text, voters, created_at)
    VALUES (?, ?, ?, ?, ?, '[]', ?)`),
  updateQuestion: db.prepare('UPDATE questions SET voters = ?, answered = ?, hidden = ? WHERE id = ?'),
  questions: db.prepare('SELECT * FROM questions WHERE session_id = ? ORDER BY created_at'),
  clearQuestions: db.prepare('DELETE FROM questions WHERE session_id = ? AND slide_id = ?'),
};

function genCode() {
  for (let i = 0; i < 50; i++) {
    const code = String(crypto.randomInt(100000, 1000000));
    if (!sessions.has(code) && !q.activeByCode.get(code)) return code;
  }
  throw new Error('Could not allocate a join code');
}

function defaultState() {
  return { current: 0, showResults: true, locked: false, quiz: {}, hidden: {} };
}

// Build an in-memory live object from a DB row (used at start and after a server restart).
function hydrate(row) {
  const live = {
    id: row.id, code: row.code, userId: row.user_id, presentationId: row.presentation_id,
    title: row.title, slides: JSON.parse(row.slides),
    state: { ...defaultState(), ...JSON.parse(row.state || '{}') },
    participants: new Map(), responses: new Map(), questions: new Map(),
    dirty: new Set(), timer: null, quizTimer: null,
  };
  for (const p of q.participants.all(row.id)) live.participants.set(p.pid, { name: p.name, score: p.score });
  for (const r of q.responses.all(row.id)) respMap(live, r.slide_id).set(r.pid, JSON.parse(r.data));
  for (const x of q.questions.all(row.id)) {
    qList(live, x.slide_id).push({
      id: x.id, pid: x.pid, text: x.text, voters: new Set(JSON.parse(x.voters)),
      answered: !!x.answered, hidden: !!x.hidden, at: x.created_at,
      name: live.participants.get(x.pid) ? live.participants.get(x.pid).name : null,
    });
  }
  sessions.set(row.code, live);
  scheduleQuizClose(live);
  return live;
}

function respMap(live, slideId) {
  if (!live.responses.has(slideId)) live.responses.set(slideId, new Map());
  return live.responses.get(slideId);
}
function qList(live, slideId) {
  if (!live.questions.has(slideId)) live.questions.set(slideId, []);
  return live.questions.get(slideId);
}

function getLive(code) {
  code = String(code || '').replace(/\D/g, '');
  if (sessions.has(code)) return sessions.get(code);
  const row = q.activeByCode.get(code);
  return row ? hydrate(row) : null;
}

function startSession(pres, userId) {
  const existing = q.activeByPres.get(pres.id);
  if (existing) {
    const live = getLive(existing.code);
    // Pick up slide edits made since the session started, keeping responses for slides that still exist.
    live.slides = JSON.parse(pres.slides);
    live.title = pres.title;
    db.prepare('UPDATE live_sessions SET slides = ?, title = ? WHERE id = ?').run(pres.slides, pres.title, live.id);
    live.state.current = Math.min(live.state.current, Math.max(0, live.slides.length - 1));
    return live;
  }
  const code = genCode();
  const info = q.insertSession.run(pres.id, userId, code, pres.title, pres.slides,
    JSON.stringify(defaultState()), Date.now());
  return hydrate({ id: Number(info.lastInsertRowid), code, user_id: userId, presentation_id: pres.id,
    title: pres.title, slides: pres.slides, state: JSON.stringify(defaultState()) });
}

function endSession(live) {
  q.end.run(Date.now(), live.id);
  clearTimeout(live.quizTimer);
  sessions.delete(live.code);
}

const saveState = (live) => q.saveState.run(JSON.stringify(live.state), live.id);
const currentSlide = (live) => live.slides[live.state.current] || null;

function quizState(live, slideId) {
  return live.state.quiz[slideId] || { phase: 'ready' };
}

function slideAggregate(live, slide) {
  return S.aggregate(slide, respMap(live, slide.id), live.questions.get(slide.id) || [],
    live.participants, { hidden: live.state.hidden[slide.id] });
}

function init(io, { brand }) {
  const roomP = (live) => `p:${live.code}`;
  const roomH = (live) => `h:${live.code}`;

  function onlineCount(live) {
    const room = io.sockets.adapter.rooms.get(roomP(live));
    return room ? room.size : 0;
  }

  function presenterState(live) {
    const slide = currentSlide(live);
    return {
      code: live.code, title: live.title, slides: live.slides, state: live.state,
      online: onlineCount(live), joined: live.participants.size,
      quiz: slide ? quizState(live, slide.id) : null,
      results: slide ? slideAggregate(live, slide) : null,
      leaderboard: S.leaderboard(live.participants, 10),
      now: Date.now(),
    };
  }

  // Throttled push of results to presenters (keeps 100+ simultaneous answers cheap).
  function markDirty(live) {
    if (live.timer) return;
    live.timer = setTimeout(() => {
      live.timer = null;
      io.to(roomH(live)).emit('h:state', presenterState(live));
    }, BROADCAST_MS);
  }

  function participantView(live, pid) {
    const slide = currentSlide(live);
    const view = {
      title: live.title, brand, index: live.state.current, count: live.slides.length,
      locked: live.state.locked, slide: slide ? S.publicSlide(slide) : null,
    };
    if (!slide) return view;
    const mine = respMap(live, slide.id).get(pid) || null;
    view.mine = mine;
    if (slide.type === 'quiz') {
      const qs = quizState(live, slide.id);
      view.quiz = { phase: qs.phase, startedAt: qs.startedAt, endsAt: qs.endsAt, now: Date.now() };
      if (qs.phase === 'revealed') {
        view.quiz.correct = slide.correct;
        const me = live.participants.get(pid);
        view.quiz.score = me ? me.score : 0;
        view.quiz.gained = mine ? mine.points || 0 : 0;
        const board = S.leaderboard(live.participants, 1e9);
        const pos = board.findIndex((b) => b.pid === pid);
        view.quiz.rank = pos >= 0 ? pos + 1 : null;
      }
    }
    if (slide.type === 'qa') view.questions = qaForParticipant(live, slide, pid);
    if (slide.type === 'leaderboard') {
      const board = S.leaderboard(live.participants, 1e9);
      const pos = board.findIndex((b) => b.pid === pid);
      view.rank = pos >= 0 ? pos + 1 : null;
      view.score = live.participants.get(pid) ? live.participants.get(pid).score : 0;
    }
    return view;
  }

  function qaForParticipant(live, slide, pid) {
    return S.aggregate(slide, null, live.questions.get(slide.id) || [], live.participants).questions
      .map((x) => {
        const full = live.questions.get(slide.id).find((y) => y.id === x.id);
        return { ...x, voted: full.voters.has(pid), mine: full.pid === pid };
      });
  }

  // Send every participant their personalised view (used on slide change / reveal).
  async function pushParticipants(live) {
    const sockets = await io.in(roomP(live)).fetchSockets();
    for (const s of sockets) s.emit('p:view', participantView(live, s.data.pid));
  }

  function broadcastAll(live) {
    saveState(live);
    io.to(roomH(live)).emit('h:state', presenterState(live));
    pushParticipants(live);
  }

  function scheduleQuizCloseLocal(live) {
    clearTimeout(live.quizTimer);
    const slide = currentSlide(live);
    if (!slide || slide.type !== 'quiz') return;
    const qs = quizState(live, slide.id);
    if (qs.phase !== 'open') return;
    live.quizTimer = setTimeout(() => closeQuiz(live, slide.id), Math.max(0, qs.endsAt - Date.now()) + 300);
  }
  hooks.scheduleQuizClose = scheduleQuizCloseLocal;

  function closeQuiz(live, slideId) {
    const qs = live.state.quiz[slideId];
    if (!qs || qs.phase !== 'open') return;
    qs.phase = 'closed';
    broadcastAll(live);
  }

  function revealQuiz(live, slide) {
    const qs = quizState(live, slide.id);
    if (qs.phase === 'revealed' || qs.phase === 'ready') return;
    clearTimeout(live.quizTimer);
    // Score: correct answers earn between 50% and 100% of the points, faster = more.
    for (const [pid, r] of respMap(live, slide.id)) {
      if (r.choice !== slide.correct) { r.points = 0; continue; }
      const frac = Math.min(1, Math.max(0, (r.ms || 0) / (slide.timeLimit * 1000)));
      r.points = Math.round(slide.points * (1 - frac / 2));
    }
    live.state.quiz[slide.id] = { ...qs, phase: 'revealed' };
    recomputeScores(live);
    broadcastAll(live);
  }

  function recomputeScores(live) {
    for (const p of live.participants.values()) p.score = 0;
    for (const slide of live.slides) {
      if (slide.type !== 'quiz' || !live.responses.has(slide.id)) continue;
      const qs = live.state.quiz[slide.id];
      if (!qs || qs.phase !== 'revealed') continue;
      for (const [pid, r] of live.responses.get(slide.id)) {
        const p = live.participants.get(pid);
        if (p) p.score += r.points || 0;
      }
    }
    q.resetScores.run(live.id);
    for (const slide of live.slides) {
      const m = live.responses.get(slide.id);
      if (slide.type === 'quiz' && m) for (const [pid, r] of m) q.upsertResponse.run(live.id, slide.id, pid, JSON.stringify(r), Date.now());
    }
    for (const [pid, p] of live.participants) if (p.score) q.setScore.run(p.score, live.id, pid);
  }

  io.on('connection', (socket) => {
    // ---------- Participant ----------
    socket.on('p:join', (msg, ack) => {
      ack = typeof ack === 'function' ? ack : () => {};
      const live = getLive(msg && msg.code);
      if (!live) return ack({ error: 'That code is not active. Check the code on the screen.' });
      const pid = /^[a-z0-9]{8,40}$/i.test(msg.pid) ? msg.pid : crypto.randomBytes(10).toString('hex');
      const name = String(msg.name || '').replace(/\s+/g, ' ').trim().slice(0, 24) || 'Guest';
      if (!live.participants.has(pid)) live.participants.set(pid, { name, score: 0 });
      else live.participants.get(pid).name = name;
      q.upsertParticipant.run(live.id, pid, name, Date.now());
      socket.data = { role: 'p', code: live.code, pid };
      socket.join(roomP(live));
      ack({ ok: true, pid, view: participantView(live, pid) });
      markDirty(live);
    });

    socket.on('p:respond', (msg, ack) => {
      ack = typeof ack === 'function' ? ack : () => {};
      const { code, pid } = socket.data || {};
      const live = code && getLive(code);
      if (!live) return ack({ error: 'Session ended.' });
      const slide = currentSlide(live);
      if (!slide || slide.id !== (msg && msg.slideId) || !S.INTERACTIVE.has(slide.type)) {
        return ack({ error: 'This question is no longer open.' });
      }
      if (live.state.locked) return ack({ error: 'Voting is closed.' });
      const map = respMap(live, slide.id);
      const prev = map.get(pid);
      let data;
      if (slide.type === 'quiz') {
        const qs = quizState(live, slide.id);
        if (qs.phase !== 'open' || Date.now() > qs.endsAt + 500) return ack({ error: 'Time is up.' });
        if (Date.now() < qs.startedAt - 300) return ack({ error: 'Wait for the countdown.' });
        if (prev) return ack({ error: 'You already answered.' });
        data = S.cleanResponse(slide, msg.data);
        if (data) data.ms = Date.now() - qs.startedAt;
      } else {
        data = S.cleanResponse(slide, msg.data, prev);
        if (data && (slide.type === 'open' || slide.type === 'wordcloud')) data.at = Date.now();
      }
      if (!data) {
        const full = (slide.type === 'open' || slide.type === 'wordcloud') && prev && prev.items.length >= slide.maxEntries;
        return ack({ error: full ? 'You have used all your entries.' : 'Please choose an answer.' });
      }
      map.set(pid, data);
      q.upsertResponse.run(live.id, slide.id, pid, JSON.stringify(data), Date.now());
      ack({ ok: true, mine: data });
      markDirty(live);
      // Close the quiz early once everyone online has answered.
      if (slide.type === 'quiz' && map.size >= onlineCount(live)) closeQuiz(live, slide.id);
    });

    socket.on('p:ask', (msg, ack) => {
      ack = typeof ack === 'function' ? ack : () => {};
      const { code, pid } = socket.data || {};
      const live = code && getLive(code);
      const slide = live && currentSlide(live);
      if (!slide || slide.type !== 'qa') return ack({ error: 'Questions are not open.' });
      if (live.state.locked) return ack({ error: 'Questions are closed.' });
      const text = String((msg && msg.text) || '').replace(/\s+/g, ' ').trim().slice(0, 280);
      if (!text) return ack({ error: 'Type a question first.' });
      const list = qList(live, slide.id);
      if (list.filter((x) => x.pid === pid).length >= 10) return ack({ error: 'Question limit reached.' });
      const anon = slide.allowAnonymous && msg.anonymous;
      const item = { id: S.newId(), pid, text, voters: new Set(), answered: false, hidden: false, at: Date.now(),
        name: anon ? null : (live.participants.get(pid) || {}).name };
      list.push(item);
      q.insertQuestion.run(item.id, live.id, slide.id, pid, text, item.at);
      ack({ ok: true });
      pushQa(live, slide);
    });

    socket.on('p:vote', (msg, ack) => {
      ack = typeof ack === 'function' ? ack : () => {};
      const { code, pid } = socket.data || {};
      const live = code && getLive(code);
      const slide = live && currentSlide(live);
      if (!slide || slide.type !== 'qa') return ack({ error: 'Questions are not open.' });
      const item = qList(live, slide.id).find((x) => x.id === (msg && msg.id));
      if (!item) return ack({ error: 'Question not found.' });
      if (item.voters.has(pid)) item.voters.delete(pid); else item.voters.add(pid);
      q.updateQuestion.run(JSON.stringify([...item.voters]), item.answered ? 1 : 0, item.hidden ? 1 : 0, item.id);
      ack({ ok: true });
      pushQa(live, slide);
    });

    // Q&A updates are throttled per session as well.
    function pushQa(live, slide) {
      markDirty(live);
      if (live.qaTimer) return;
      live.qaTimer = setTimeout(async () => {
        live.qaTimer = null;
        const cur = currentSlide(live);
        if (!cur || cur.id !== slide.id) return;
        const sockets = await io.in(roomP(live)).fetchSockets();
        for (const s of sockets) s.emit('p:qa', { slideId: slide.id, questions: qaForParticipant(live, slide, s.data.pid) });
      }, BROADCAST_MS);
    }

    // ---------- Presenter ----------
    const owner = () => {
      const user = userFromCookieHeader(socket.handshake.headers.cookie);
      const live = socket.data && socket.data.role === 'h' ? getLive(socket.data.code) : null;
      return user && live && live.userId === user.id ? live : null;
    };

    socket.on('h:attach', (msg, ack) => {
      ack = typeof ack === 'function' ? ack : () => {};
      const user = userFromCookieHeader(socket.handshake.headers.cookie);
      const live = getLive(msg && msg.code);
      if (!user || !live || live.userId !== user.id) return ack({ error: 'Not allowed.' });
      socket.data = { role: 'h', code: live.code };
      socket.join(roomH(live));
      ack({ ok: true, state: presenterState(live) });
    });

    socket.on('h:cmd', (msg, ack) => {
      ack = typeof ack === 'function' ? ack : () => {};
      const live = owner();
      if (!live) return ack({ error: 'Not allowed.' });
      const slide = currentSlide(live);
      const st = live.state;
      switch (msg && msg.cmd) {
        case 'goto': {
          const i = parseInt(msg.index, 10);
          if (!(i >= 0 && i < live.slides.length)) return ack({ error: 'No such slide.' });
          st.current = i;
          st.locked = false;
          scheduleQuizCloseLocal(live);
          break;
        }
        case 'toggle':
          if (!['showResults', 'locked', 'hideCode'].includes(msg.key)) return ack({ error: 'Unknown option.' });
          st[msg.key] = !st[msg.key];
          break;
        case 'quizStart':
          if (!slide || slide.type !== 'quiz') return ack({ error: 'Not a quiz slide.' });
          respMap(live, slide.id).clear();
          q.clearResponses.run(live.id, slide.id);
          st.quiz[slide.id] = { phase: 'open', startedAt: Date.now() + 3000, endsAt: Date.now() + 3000 + slide.timeLimit * 1000 };
          recomputeScores(live);
          scheduleQuizCloseLocal(live);
          break;
        case 'quizClose':
          if (slide && slide.type === 'quiz') { closeQuiz(live, slide.id); return ack({ ok: true }); }
          break;
        case 'quizReveal':
          if (slide && slide.type === 'quiz') { revealQuiz(live, slide); return ack({ ok: true }); }
          break;
        case 'reset':
          if (!slide) break;
          respMap(live, slide.id).clear();
          q.clearResponses.run(live.id, slide.id);
          live.questions.set(slide.id, []);
          q.clearQuestions.run(live.id, slide.id);
          delete st.quiz[slide.id];
          delete st.hidden[slide.id];
          recomputeScores(live);
          break;
        case 'hide': // moderate a word, an open answer or a question
          if (!slide) break;
          if (slide.type === 'qa') {
            const item = qList(live, slide.id).find((x) => x.id === msg.id);
            if (item) { item.hidden = true; q.updateQuestion.run(JSON.stringify([...item.voters]), item.answered ? 1 : 0, 1, item.id); }
          } else {
            st.hidden[slide.id] = [...new Set([...(st.hidden[slide.id] || []), String(msg.id).slice(0, 60)])];
          }
          break;
        case 'answered': {
          const item = slide && slide.type === 'qa' && qList(live, slide.id).find((x) => x.id === msg.id);
          if (item) { item.answered = !item.answered; q.updateQuestion.run(JSON.stringify([...item.voters]), item.answered ? 1 : 0, item.hidden ? 1 : 0, item.id); }
          break;
        }
        case 'end':
          endSession(live);
          io.to(roomP(live)).emit('p:ended');
          io.to(roomH(live)).emit('h:ended', { sessionId: live.id });
          return ack({ ok: true, sessionId: live.id });
        default:
          return ack({ error: 'Unknown command.' });
      }
      broadcastAll(live);
      ack({ ok: true });
    });

    socket.on('disconnect', () => {
      const d = socket.data || {};
      if (d.role === 'p') { const live = sessions.get(d.code); if (live) markDirty(live); }
    });
  });
}

const hooks = { scheduleQuizClose: () => {} };
function scheduleQuizClose(live) { hooks.scheduleQuizClose(live); }

module.exports = { init, getLive, startSession, endSession, slideAggregate, sessions };
