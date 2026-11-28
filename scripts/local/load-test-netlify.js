'use strict';
// Load test for the Netlify + Supabase edition: a trainer plus N phones that poll like the real page.
// Usage: node scripts/local/load-test-netlify.js [baseUrl] [participants] [anonKey]
// Works against the local emulator (default) or a real Supabase project URL + anon key.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const BASE = (process.argv[2] || 'http://localhost:8888').replace(/\/$/, '');
const N = parseInt(process.argv[3] || '150', 10);
const KEY = process.argv[4] || 'local-anon-key';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let calls = 0;
const lat = [];

async function call(fn, args, token) {
  const t = Date.now();
  calls++;
  const res = await fetch(`${BASE}/rest/v1/rpc/${fn}`, { method: 'POST',
    headers: { apikey: KEY, 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(args) });
  const j = await res.json().catch(() => null);
  lat.push(Date.now() - t);
  if (!res.ok) throw new Error(`${fn}: ${j && j.message}`);
  return j;
}
const check = (label, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) process.exitCode = 1; };

async function main() {
  const email = `load${Date.now()}@test.local`;
  const su = await (await fetch(`${BASE}/auth/v1/signup`, { method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123', data: { name: 'Load Tester' } }) })).json();
  const T = su.access_token;
  if (!T) throw new Error('signup did not return a session (turn off email confirmation for load tests)');

  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'js', 'sample.js'), 'utf8'), ctx);
  const sample = ctx.window.SAMPLE();
  const presId = await call('create_presentation', { p_title: sample.title, p_slides: sample.slides }, T);
  const code = await call('start_session', { p_id: presId }, T);
  console.log(`Session ${code}: ${N} phones joining…`);

  const t0 = Date.now();
  const phones = await Promise.all(Array.from({ length: N }, async (_, i) => {
    const pid = `ltpid${String(i).padStart(8, '0')}`;
    const v = await call('join_session', { p_code: code, p_pid: pid, p_name: `Person ${i + 1}` });
    return { pid, v };
  }));
  console.log(`${N} joined in ${Date.now() - t0} ms`);

  // Background polling, like real phones (every 1.5 s, staggered).
  let running = true;
  let fullViews = 0;
  const pollers = phones.map(async (p, i) => {
    await sleep((i * 1500) / N);
    while (running) {
      const r = await call('participant_poll', { p_code: code, p_pid: p.pid, p_v: p.v.v }).catch(() => null);
      if (r && r.slide !== undefined) { p.v = r; fullViews++; }
      await sleep(1500);
    }
  });
  const host = () => call('presenter_poll', { p_code: code }, T);
  const cmd = (c, a = {}) => call('presenter_cmd', { p_code: code, p_cmd: c, p_args: a }, T);
  const waitSlide = async (id) => { for (let k = 0; k < 20 && phones.some((p) => !p.v.slide || p.v.slide.id !== id); k++) await sleep(250); };
  const all = (fn) => Promise.all(phones.map(fn));

  let h = await host();
  check(`presenter sees ${h.joined} joined, ${h.online} online`, h.joined === N && h.online === N);

  for (let i = 0; i < h.slides.length; i++) {
    await cmd('goto', { index: i });
    const slide = h.slides[i];
    const ts = Date.now();
    await waitSlide(slide.id);
    const propagation = Date.now() - ts;
    let res;
    if (slide.type === 'wordcloud') {
      res = await all((p, k) => call('submit_response', { p_code: code, p_pid: p.pid, p_slide: slide.id, p_data: { text: ['happy', 'curious', 'ready'][k % 3] } }));
    } else if (slide.type === 'poll') {
      res = await all((p, k) => call('submit_response', { p_code: code, p_pid: p.pid, p_slide: slide.id, p_data: { choices: [k % 4] } }));
    } else if (slide.type === 'quiz') {
      await cmd('quizStart');
      await sleep(3100);
      res = await all((p, k) => call('submit_response', { p_code: code, p_pid: p.pid, p_slide: slide.id, p_data: { choice: k % 3 === 0 ? 1 : 0 } }));
      await cmd('quizReveal');
    } else if (slide.type === 'scale') {
      res = await all((p, k) => call('submit_response', { p_code: code, p_pid: p.pid, p_slide: slide.id, p_data: { ratings: [1 + (k % 5), 3, 4] } }));
    } else if (slide.type === 'open') {
      res = await all((p, k) => call('submit_response', { p_code: code, p_pid: p.pid, p_slide: slide.id, p_data: { text: `Idea ${k}` } }));
    } else if (slide.type === 'qa') {
      await all((p, k) => (k < 20 ? call('ask_question', { p_code: code, p_pid: p.pid, p_text: `Question ${k}?`, p_anonymous: k % 2 === 0 }) : null));
      h = await host();
      const qid = h.questions[0].id;
      res = await all((p) => call('toggle_vote', { p_code: code, p_pid: p.pid, p_question: qid }));
    }
    h = await host();
    const errs = (res || []).filter((r) => r && r.error);
    const detail = slide.type === 'qa' ? `${h.questions.length} questions, top ${Math.max(...h.questions.map((q) => q.votes))} votes`
      : slide.type === 'leaderboard' ? `${h.leaderboard.length} on leaderboard, leader ${h.leaderboard[0] && h.leaderboard[0].score} pts`
      : `${h.responses.length} responses`;
    const okCount = ['content', 'leaderboard', 'qa'].includes(slide.type) || h.responses.length === N;
    check(`slide ${i + 1} ${slide.type}: phones updated in ${propagation} ms, ${detail}, ${errs.length} errors${errs[0] ? ` (${errs[0].error})` : ''}`, okCount && errs.length === 0);
    if (slide.type === 'quiz') {
      await waitSlide(slide.id);
      await sleep(1700);
      const winners = phones.filter((p) => p.v.quiz && p.v.quiz.phase === 'revealed' && p.v.quiz.gained > 0).length;
      check(`quiz reveal reached phones: ${winners} saw points`, winners === Math.ceil(N / 3));
    }
  }
  running = false;
  await Promise.all(pollers);
  const end = await cmd('end');
  const r = await call('session_results', { p_session: end.sessionId }, T);
  check(`results saved: ${r.participants.length} participants, ${r.responses.length} answers`, r.participants.length === N);
  lat.sort((a, b) => a - b);
  console.log(`${calls} database calls (${fullViews} full view refreshes). Latency median ${lat[lat.length >> 1]} ms, p95 ${lat[Math.floor(lat.length * 0.95)]} ms, max ${lat[lat.length - 1]} ms`);
}

main().catch((e) => { console.error(e); process.exit(1); });
