/* Shared helpers */
window.P = (function () {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  async function api(method, url, body) {
    const res = await fetch(url, {
      method, headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin',
    });
    let data = {};
    try { data = await res.json(); } catch (e) { /* empty */ }
    if (res.status === 401 && !url.includes('/login')) { location.href = '/login'; throw new Error('Please sign in.'); }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  let config = null;
  async function brand() {
    if (!config) config = await api('GET', '/api/config');
    $$('[data-brand=app]').forEach((el) => { el.textContent = config.brand.app; });
    $$('[data-brand=org]').forEach((el) => { el.textContent = config.brand.org; });
    if (document.title.includes('{app}')) document.title = document.title.replace('{app}', config.brand.app);
    return config;
  }

  function toast(msg, ms = 2200) {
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

  const pid = () => {
    let id = null;
    try { id = localStorage.getItem('pulse_pid'); } catch (e) { /* private mode */ }
    if (!id) {
      id = Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => b.toString(16).padStart(2, '0')).join('');
      try { localStorage.setItem('pulse_pid', id); } catch (e) { /* ignore */ }
    }
    return id;
  };
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } },
  };

  const fmtDate = (t) => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

  return { esc, $, $$, api, brand, toast, TYPE_INFO, COLORS, pid, store, fmtDate };
})();
