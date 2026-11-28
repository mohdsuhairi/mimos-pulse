'use strict';
// Slide definitions, validation and result aggregation (shared by live sessions and results pages).
const crypto = require('crypto');

const TYPES = ['poll', 'quiz', 'wordcloud', 'open', 'qa', 'scale', 'content', 'leaderboard'];
const INTERACTIVE = new Set(['poll', 'quiz', 'wordcloud', 'open', 'scale']);

const str = (v, max) => String(v == null ? '' : v).slice(0, max);
const int = (v, min, max, dflt) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
};
const newId = () => crypto.randomBytes(6).toString('hex');

// Normalise whatever the editor sends into a safe slide object.
function sanitizeSlide(s) {
  const type = TYPES.includes(s && s.type) ? s.type : 'poll';
  const out = { id: /^[a-z0-9]{4,20}$/i.test(s && s.id) ? s.id : newId(), type, question: str(s.question, 300) };
  if (type === 'poll' || type === 'quiz') {
    let opts = Array.isArray(s.options) ? s.options : [];
    opts = opts.slice(0, 8).map((o) => ({
      id: /^[a-z0-9]{4,20}$/i.test(o && o.id) ? o.id : newId(),
      text: str(o && o.text, 150),
    }));
    out.options = opts;
  }
  if (type === 'poll') out.allowMultiple = !!s.allowMultiple;
  if (type === 'quiz') {
    out.correct = int(s.correct, 0, Math.max(0, out.options.length - 1), 0);
    out.timeLimit = int(s.timeLimit, 5, 300, 20);
    out.points = int(s.points, 100, 5000, 1000);
  }
  if (type === 'wordcloud') out.maxEntries = int(s.maxEntries, 1, 10, 3);
  if (type === 'open') out.maxEntries = int(s.maxEntries, 1, 10, 1);
  if (type === 'scale') {
    out.statements = (Array.isArray(s.statements) ? s.statements : []).slice(0, 10).map((t) => str(t, 150));
    out.min = int(s.min, 0, 9, 1);
    out.max = int(s.max, out.min + 1, 10, 5);
    out.minLabel = str(s.minLabel, 40);
    out.maxLabel = str(s.maxLabel, 40);
  }
  if (type === 'qa') out.allowAnonymous = s.allowAnonymous !== false;
  if (type === 'content') out.body = str(s.body, 2000);
  return out;
}

function sanitizeSlides(list) {
  const seen = new Set();
  return (Array.isArray(list) ? list : []).slice(0, 100).map(sanitizeSlide).map((s) => {
    if (seen.has(s.id)) s.id = newId();
    seen.add(s.id);
    return s;
  });
}

// Validate a participant response for a slide. Returns cleaned data or null.
function cleanResponse(slide, data, previous) {
  data = data || {};
  switch (slide.type) {
    case 'poll': {
      let choices = Array.isArray(data.choices) ? data.choices : [data.choice];
      choices = [...new Set(choices.map((c) => parseInt(c, 10)))]
        .filter((c) => c >= 0 && c < slide.options.length);
      if (!slide.allowMultiple) choices = choices.slice(0, 1);
      return choices.length ? { choices } : null;
    }
    case 'quiz': {
      const c = parseInt(data.choice, 10);
      return c >= 0 && c < slide.options.length ? { choice: c } : null;
    }
    case 'wordcloud':
    case 'open': {
      const max = slide.type === 'wordcloud' ? 30 : 500;
      const text = String(data.text || '').replace(/\s+/g, ' ').trim().slice(0, max);
      if (!text) return null;
      const items = previous && Array.isArray(previous.items) ? previous.items.slice() : [];
      if (items.length >= slide.maxEntries) return null;
      items.push(text);
      return { items };
    }
    case 'scale': {
      const r = Array.isArray(data.ratings) ? data.ratings : [];
      const ratings = slide.statements.map((_, i) => {
        const n = parseInt(r[i], 10);
        return n >= slide.min && n <= slide.max ? n : null;
      });
      return ratings.some((n) => n != null) ? { ratings } : null;
    }
    default:
      return null;
  }
}

// responses: Map pid -> data ; questions: array ; participants: Map pid -> {name, score}
function aggregate(slide, responses, questions, participants, extra = {}) {
  const total = responses ? responses.size : 0;
  switch (slide.type) {
    case 'poll': {
      const counts = slide.options.map(() => 0);
      for (const r of responses.values()) for (const c of r.choices) if (counts[c] != null) counts[c]++;
      return { total, counts };
    }
    case 'quiz': {
      const counts = slide.options.map(() => 0);
      let correct = 0;
      for (const r of responses.values()) {
        if (counts[r.choice] != null) counts[r.choice]++;
        if (r.choice === slide.correct) correct++;
      }
      return { total, counts, correct };
    }
    case 'wordcloud': {
      const freq = new Map();
      const hidden = new Set(extra.hidden || []);
      for (const r of responses.values()) {
        for (const w of r.items) {
          const k = w.toLowerCase();
          if (!hidden.has(k)) freq.set(k, (freq.get(k) || 0) + 1);
        }
      }
      const words = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 120)
        .map(([text, count]) => ({ text, count }));
      return { total, words };
    }
    case 'open': {
      const hidden = new Set(extra.hidden || []);
      const entries = [];
      for (const [pid, r] of responses.entries()) {
        r.items.forEach((text, i) => {
          const key = `${pid}:${i}`;
          if (!hidden.has(key)) entries.push({ key, text, at: (r.at || 0) + i });
        });
      }
      entries.sort((a, b) => b.at - a.at);
      return { total, entries: entries.slice(0, 200) };
    }
    case 'scale': {
      const stats = slide.statements.map(() => ({ sum: 0, n: 0, dist: {} }));
      for (const r of responses.values()) {
        r.ratings.forEach((v, i) => {
          if (v == null || !stats[i]) return;
          stats[i].sum += v; stats[i].n++; stats[i].dist[v] = (stats[i].dist[v] || 0) + 1;
        });
      }
      return {
        total,
        stats: stats.map((s) => ({ avg: s.n ? +(s.sum / s.n).toFixed(2) : null, n: s.n, dist: s.dist })),
      };
    }
    case 'qa': {
      const list = (questions || []).filter((q) => !q.hidden).map((q) => ({
        id: q.id, text: q.text, votes: q.voters.size, answered: q.answered, at: q.at,
        author: q.name || null,
      }));
      list.sort((a, b) => (a.answered - b.answered) || (b.votes - a.votes) || (a.at - b.at));
      return { total: list.length, questions: list };
    }
    case 'leaderboard':
      return { leaderboard: leaderboard(participants, 10) };
    default:
      return {};
  }
}

function leaderboard(participants, limit = 10) {
  return [...participants.entries()]
    .filter(([, p]) => p.score > 0)
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, limit)
    .map(([pid, p], i) => ({ rank: i + 1, pid, name: p.name, score: p.score }));
}

// What participants are allowed to see of a slide (no correct answers).
function publicSlide(slide) {
  const s = { ...slide };
  delete s.correct;
  return s;
}

module.exports = {
  TYPES, INTERACTIVE, sanitizeSlides, sanitizeSlide, cleanResponse, aggregate, leaderboard, publicSlide, newId,
};
