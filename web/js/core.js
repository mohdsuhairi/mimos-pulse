/* Shared browser code for the Netlify + Supabase edition:
 *   P   – small DOM/format helpers and branding
 *   SB  – a tiny Supabase client (email/password auth + database functions)
 *   AGG – turns raw answers into chart data (same rules as the server edition)
 */
window.P = (function () {
  const cfg = window.PULSE_CONFIG || {};
  const brand = { app: cfg.appName || 'MIMOS Pulse', org: cfg.orgName || 'MIMOS Academy' };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  function applyBrand() {
    $$('[data-brand=app]').forEach((el) => { el.textContent = brand.app; });
    $$('[data-brand=org]').forEach((el) => { el.textContent = brand.org; });
    document.title = document.title.replace('{app}', brand.app);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', applyBrand); else applyBrand();

  function toast(msg, ms = 2400) {
    const t = document.createElement('div');
    t.className = 'toast';
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), ms);
  }

  const TYPE_INFO = {
    poll: { label: 'Multiple choice', hint: 'Vote on options' },
    quiz: { label: 'Quiz question', hint: 'Timed, scored, leaderboard' },
    wordcloud: { label: 'Word cloud', hint: 'Short words grow with votes' },
    open: { label: 'Open ended', hint: 'Free text answers' },
    scale: { label: 'Rating scale', hint: 'Rate statements 1 to 5' },
    qa: { label: 'Q&A', hint: 'Audience asks and upvotes' },
    content: { label: 'Text slide', hint: 'Heading and message' },
    leaderboard: { label: 'Leaderboard', hint: 'Quiz standings' },
  };
  const COLORS = ['var(--c1)', 'var(--c2)', 'var(--c3)', 'var(--c4)', 'var(--c5)', 'var(--c6)', 'var(--c7)', 'var(--c8)'];

  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } },
  };
  let memPid = null;
  const pid = () => {
    let id = store.get('pulse_pid', null) || memPid;
    if (!id) {
      id = Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => b.toString(16).padStart(2, '0')).join('');
      memPid = id;
      store.set('pulse_pid', id);
    }
    return id;
  };
  const fmtDate = (t) => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const pathId = () => decodeURIComponent(location.pathname.split('/').filter(Boolean).pop() || '');

  function qrSvg(text, dark = '#1c1a1b') {
    const qr = window.qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true }).replace(/fill="black"/g, `fill="${dark}"`);
  }

  return { brand, cfg, esc, $, $$, toast, TYPE_INFO, COLORS, store, pid, fmtDate, pathId, qrSvg };
})();

window.SB = (function () {
  const url = (P.cfg.supabaseUrl || '').replace(/\/$/, '');
  const key = P.cfg.supabaseAnonKey || '';
  const KEY = 'pulse_auth';
  let session = P.store.get(KEY, null);

  const configured = () => !!(url && key);
  const authMsg = (j, status) => j.error_description || j.msg || j.message || j.error || `Request failed (${status})`;

  async function auth(path, body, token) {
    if (!configured()) throw new Error('The app is not connected to its database yet. See the setup guide.');
    const res = await fetch(`${url}/auth/v1/${path}`, {
      method: 'POST',
      // Only the user's own token goes in Authorization: new Supabase "publishable" keys are not JWTs.
      headers: { apikey: key, 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body || {}),
    });
    let j = {};
    try { j = await res.json(); } catch (e) { /* empty body */ }
    if (!res.ok) {
      const m = authMsg(j, res.status);
      throw new Error(/invalid login credentials/i.test(m) ? 'Email or password is not correct.'
        : /email not confirmed/i.test(m) ? 'Please confirm your email first. Check your inbox for the link.' : m);
    }
    return j;
  }

  function save(j) {
    session = {
      access_token: j.access_token, refresh_token: j.refresh_token,
      expires_at: j.expires_at || Math.floor(Date.now() / 1000) + (j.expires_in || 3600),
      user: { id: j.user && j.user.id, email: j.user && j.user.email, name: j.user && j.user.user_metadata && j.user.user_metadata.name },
    };
    P.store.set(KEY, session);
  }

  async function signUp(email, password, name) {
    const j = await auth('signup', { email, password, data: { name } });
    if (j.access_token) { save(j); return { signedIn: true }; }
    return { confirmEmail: true }; // Supabase is set to require email confirmation
  }
  async function signIn(email, password) { save(await auth('token?grant_type=password', { email, password })); }
  async function signOut() {
    try { if (session) await auth('logout', {}, session.access_token); } catch (e) { /* ignore */ }
    session = null; P.store.del(KEY);
  }

  let refreshing = null;
  async function token() {
    if (!session) return null;
    if (session.expires_at - 60 > Date.now() / 1000) return session.access_token;
    if (!refreshing) {
      refreshing = auth('token?grant_type=refresh_token', { refresh_token: session.refresh_token })
        .then(save).catch(() => { session = null; P.store.del(KEY); }).finally(() => { refreshing = null; });
    }
    await refreshing;
    return session && session.access_token;
  }

  // Call a database function. Trainer pages pass {auth: true}.
  async function rpc(fn, args = {}, opts = {}) {
    if (!configured()) throw new Error('The app is not connected to its database yet. See the setup guide.');
    let bearer = null;
    if (opts.auth) {
      bearer = await token();
      if (!bearer) { location.href = '/login'; throw new Error('Please sign in.'); }
    }
    const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: { apikey: key, 'Content-Type': 'application/json', Accept: 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(args),
    });
    const text = await res.text();
    let j = null;
    try { j = text ? JSON.parse(text) : null; } catch (e) { j = text; }
    if (!res.ok) {
      const m = (j && (j.message || j.msg)) || `Request failed (${res.status})`;
      if (res.status === 401 || /JWT|sign in/i.test(m)) { if (opts.auth) { session = null; P.store.del(KEY); location.href = '/login'; } }
      throw new Error(m);
    }
    return j;
  }

  function requireUser() {
    if (!session) { location.href = '/login'; throw new Error('Please sign in.'); }
    return session.user;
  }

  return { configured, signUp, signIn, signOut, rpc, requireUser, user: () => session && session.user };
})();

window.AGG = (function () {
  // responses: [{pid, data}], questions: [{id,text,author,votes,answered,hidden,at}], hidden: [] from state
  function aggregate(slide, responses, questions, hidden, leaderboard) {
    responses = responses || [];
    const total = responses.length;
    const hid = new Set(hidden || []);
    switch (slide.type) {
      case 'poll': {
        const counts = slide.options.map(() => 0);
        responses.forEach((r) => (r.data.choices || []).forEach((c) => { if (counts[c] != null) counts[c]++; }));
        return { total, counts };
      }
      case 'quiz': {
        const counts = slide.options.map(() => 0);
        let correct = 0;
        responses.forEach((r) => { if (counts[r.data.choice] != null) counts[r.data.choice]++; if (r.data.choice === slide.correct) correct++; });
        return { total, counts, correct };
      }
      case 'wordcloud': {
        const freq = new Map();
        responses.forEach((r) => (r.data.items || []).forEach((w) => {
          const k = w.toLowerCase();
          if (!hid.has(k)) freq.set(k, (freq.get(k) || 0) + 1);
        }));
        const words = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 120).map(([text, count]) => ({ text, count }));
        return { total, words };
      }
      case 'open': {
        const entries = [];
        responses.forEach((r) => (r.data.items || []).forEach((text, i) => {
          const k = `${r.pid}:${i}`;
          if (!hid.has(k)) entries.push({ key: k, text, at: (r.data.at || 0) + i });
        }));
        entries.sort((a, b) => b.at - a.at);
        return { total, entries: entries.slice(0, 200) };
      }
      case 'scale': {
        const stats = slide.statements.map(() => ({ sum: 0, n: 0 }));
        responses.forEach((r) => (r.data.ratings || []).forEach((v, i) => {
          if (v == null || !stats[i]) return;
          stats[i].sum += v; stats[i].n++;
        }));
        return { total, stats: stats.map((s) => ({ avg: s.n ? +(s.sum / s.n).toFixed(2) : null, n: s.n })) };
      }
      case 'qa': {
        const list = (questions || []).filter((q) => !q.hidden)
          .sort((a, b) => (a.answered - b.answered) || (b.votes - a.votes) || (a.at - b.at));
        return { total: list.length, questions: list };
      }
      case 'leaderboard':
        return { leaderboard: leaderboard || [] };
      default:
        return {};
    }
  }
  return { aggregate };
})();
