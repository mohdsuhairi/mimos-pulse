'use strict';
// Simulates a trainer plus N participants running through the sample presentation.
// Usage: node scripts/load-test.js [baseUrl] [participants]
const { io } = require('socket.io-client');

const BASE = process.argv[2] || 'http://localhost:3000';
const N = parseInt(process.argv[3] || '150', 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (s, ev, data) => new Promise((res) => s.emit(ev, data, res));

async function main() {
  const email = `load${Date.now()}@test.local`;
  const r = await fetch(`${BASE}/api/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Load Tester', email, password: 'password123' }) });
  if (!r.ok) throw new Error(`signup failed: ${await r.text()}`);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const H = { cookie };
  const list = await (await fetch(`${BASE}/api/presentations`, { headers: H })).json();
  const presId = list[0].id;
  const { code } = await (await fetch(`${BASE}/api/presentations/${presId}/start`, { method: 'POST', headers: H })).json();
  console.log(`Session code ${code}, connecting ${N} participants…`);

  const host = io(BASE, { transports: ['websocket'], extraHeaders: H });
  let state = null;
  let stateEvents = 0;
  host.on('h:state', (s) => { state = s; stateEvents++; });
  await new Promise((res) => host.on('connect', res));
  const att = await emit(host, 'h:attach', { code });
  if (att.error) throw new Error(att.error);
  state = att.state;

  const t0 = Date.now();
  const people = await Promise.all(Array.from({ length: N }, async (_, i) => {
    const s = io(BASE, { transports: ['websocket'], forceNew: true });
    await new Promise((res) => s.on('connect', res));
    const j = await emit(s, 'p:join', { code, pid: `loadtestpid${String(i).padStart(6, '0')}`, name: `Person ${i + 1}` });
    if (j.error) throw new Error(j.error);
    s.views = 0;
    s.on('p:view', () => { s.views++; });
    return s;
  }));
  console.log(`${N} joined in ${Date.now() - t0} ms`);
  await sleep(600);
  console.log(`Presenter sees online=${state.online}, joined=${state.joined}`);

  const latency = [];
  const answerAll = async (fn) => {
    const ts = Date.now();
    const res = await Promise.all(people.map(async (s, i) => {
      const a = Date.now();
      const out = await fn(s, i);
      latency.push(Date.now() - a);
      return out;
    }));
    const errors = res.filter((x) => x && x.error);
    return { ms: Date.now() - ts, errors: errors.length, sample: errors[0] };
  };
  const goto = async (i) => { await emit(host, 'h:cmd', { cmd: 'goto', index: i }); await sleep(300); return state.slides[i]; };
  const check = (label, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) process.exitCode = 1; };

  for (let i = 0; i < state.slides.length; i++) {
    const slide = await goto(i);
    let r = null;
    if (slide.type === 'wordcloud') {
      const words = ['happy', 'curious', 'tired', 'excited', 'ready'];
      r = await answerAll((s, k) => emit(s, 'p:respond', { slideId: slide.id, data: { text: words[k % 5] } }));
      await sleep(400);
      check(`word cloud: ${r.errors} errors, top word "${state.results.words[0].text}" x${state.results.words[0].count}`, r.errors === 0 && state.results.total === N);
    } else if (slide.type === 'poll') {
      r = await answerAll((s, k) => emit(s, 'p:respond', { slideId: slide.id, data: { choices: [k % slide.options.length] } }));
      await sleep(400);
      const sum = state.results.counts.reduce((a, b) => a + b, 0);
      check(`poll: ${r.ms} ms for all answers, counts ${state.results.counts.join('/')}`, r.errors === 0 && sum === N);
    } else if (slide.type === 'quiz') {
      await emit(host, 'h:cmd', { cmd: 'quizStart' });
      await sleep(3100);
      r = await answerAll((s, k) => emit(s, 'p:respond', { slideId: slide.id, data: { choice: k % 3 === 0 ? slide.correct : (slide.correct + 1) % slide.options.length } }));
      await sleep(500);
      check(`quiz answers: ${r.errors} errors, auto-closed=${state.quiz.phase === 'closed'}`, r.errors === 0 && state.quiz.phase === 'closed');
      await emit(host, 'h:cmd', { cmd: 'quizReveal' });
      await sleep(400);
      check(`quiz reveal: ${state.results.correct} correct, leader ${state.leaderboard[0] && state.leaderboard[0].score} pts`, state.results.correct === Math.ceil(N / 3) && state.leaderboard.length > 0);
    } else if (slide.type === 'scale') {
      r = await answerAll((s, k) => emit(s, 'p:respond', { slideId: slide.id, data: { ratings: slide.statements.map((_, j) => 1 + ((k + j) % 5)) } }));
      await sleep(400);
      check(`rating scale: averages ${state.results.stats.map((x) => x.avg).join(', ')}`, r.errors === 0 && state.results.total === N);
    } else if (slide.type === 'open') {
      r = await answerAll((s, k) => emit(s, 'p:respond', { slideId: slide.id, data: { text: `I will apply idea #${k}` } }));
      await sleep(400);
      check(`open ended: ${state.results.entries.length} entries shown`, r.errors === 0 && state.results.total === N);
    } else if (slide.type === 'qa') {
      r = await answerAll((s, k) => (k < 30 ? emit(s, 'p:ask', { text: `Question ${k}?` }) : null));
      await sleep(400);
      const firstId = state.results.questions[0].id;
      r = await answerAll((s) => emit(s, 'p:vote', { id: firstId }));
      await sleep(500);
      check(`Q&A: ${state.results.questions.length} questions, top has ${state.results.questions[0].votes} votes`, state.results.questions.length === 30 && state.results.questions[0].votes === N);
    } else if (slide.type === 'leaderboard') {
      check(`leaderboard slide shows ${state.results.leaderboard.length} rows`, state.results.leaderboard.length === 10);
    }
  }

  latency.sort((a, b) => a - b);
  const pct = (p) => latency[Math.floor(latency.length * p)];
  console.log(`Answer round-trip: median ${pct(0.5)} ms, p95 ${pct(0.95)} ms, max ${latency[latency.length - 1]} ms`);
  console.log(`Presenter received ${stateEvents} throttled updates; each participant got ~${people[0].views} slide pushes`);
  const mem = await (await fetch(`${BASE}/healthz`)).json();
  check('server healthy', mem.ok);
  const end = await emit(host, 'h:cmd', { cmd: 'end' });
  const results = await (await fetch(`${BASE}/api/sessions/${end.sessionId}/results`, { headers: H })).json();
  check(`results page data: ${results.participants} participants saved`, results.participants === N);
  const csv = await (await fetch(`${BASE}/api/sessions/${end.sessionId}/export.csv`, { headers: H })).text();
  check(`CSV export: ${csv.split('\n').length} lines`, csv.split('\n').length > N * 5);
  people.forEach((s) => s.disconnect());
  host.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
