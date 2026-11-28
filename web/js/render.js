/* Result visualisations, shared by the presenter screen and the results page. */
window.R = (function () {
  const { esc, COLORS } = window.P;

  function bars(el, slide, res, opts = {}) {
    const max = Math.max(1, ...res.counts);
    const total = res.total || 0;
    const reveal = opts.reveal;
    const existing = el.querySelector('.bars');
    if (!existing || existing.dataset.n !== String(slide.options.length) || existing.dataset.reveal !== String(!!reveal)) {
      el.innerHTML = `<div class="bars" data-n="${slide.options.length}" data-reveal="${!!reveal}">${slide.options.map((o, i) => `
        <div class="bar ${reveal ? (i === slide.correct ? 'correct' : 'wrong') : ''}">
          <div class="track"><div class="val"></div><div class="fill" style="background:${COLORS[i % COLORS.length]};height:0"></div></div>
          <div class="lbl">${esc(o.text || `Option ${i + 1}`)}</div></div>`).join('')}</div>`;
    }
    const barsEl = el.querySelectorAll('.bar');
    res.counts.forEach((c, i) => {
      const b = barsEl[i];
      if (!b) return;
      b.querySelector('.fill').style.height = `${(c / max) * 85}%`;
      b.querySelector('.val').textContent = opts.percent && total ? `${Math.round((c / total) * 100)}%` : c;
    });
  }

  function cloud(el, slide, res, opts = {}) {
    if (!res.words.length) { el.innerHTML = `<div class="center-msg">Waiting for words…</div>`; return; }
    const max = res.words[0].count;
    const min = res.words[res.words.length - 1].count;
    // Interleave big and small words so the cloud looks balanced.
    const sorted = res.words.slice();
    const arranged = [];
    sorted.forEach((w, i) => (i % 2 ? arranged.push(w) : arranged.unshift(w)));
    const scale = el.clientHeight > 400 ? 1 : 0.6;
    el.innerHTML = `<div class="cloud">${arranged.map((w, i) => {
      const t = max === min ? 1 : (w.count - min) / (max - min);
      const size = (1.1 + t * 3.6) * scale;
      return `<span class="${opts.moderate ? 'mod' : ''}" data-w="${esc(w.text)}" title="${w.count}"
        style="font-size:${size}rem;color:${COLORS[i % COLORS.length]}">${esc(w.text)}</span>`;
    }).join('')}</div>`;
  }

  function wall(el, slide, res, opts = {}) {
    if (!res.entries.length) { el.innerHTML = `<div class="center-msg">Waiting for answers…</div>`; return; }
    el.innerHTML = `<div class="wall">${res.entries.map((e, i) => `
      <div class="note" style="border-top-color:${COLORS[i % COLORS.length]}">${esc(e.text)}
      ${opts.moderate ? `<button class="x" data-hide="${esc(e.key)}" title="Hide">✕</button>` : ''}</div>`).join('')}</div>`;
  }

  function scale(el, slide, res) {
    const span = slide.max - slide.min;
    el.innerHTML = `<div class="scale-list">${slide.statements.map((t, i) => {
      const s = res.stats[i] || {};
      const pct = s.avg == null ? 0 : ((s.avg - slide.min) / span) * 100;
      return `<div class="scale-item"><div class="head"><span>${esc(t || `Statement ${i + 1}`)}</span>
        <b>${s.avg == null ? '–' : s.avg.toFixed(1)}</b></div>
        <div class="scale-track"><div class="fill" style="width:${pct}%"></div></div>
        <div class="scale-ends"><span>${slide.min} ${esc(slide.minLabel)}</span><span>${s.n || 0} responses</span><span>${esc(slide.maxLabel)} ${slide.max}</span></div></div>`;
    }).join('')}</div>`;
  }

  function qa(el, slide, res, opts = {}) {
    if (!res.questions.length) { el.innerHTML = `<div class="center-msg">No questions yet. Ask from your phone.</div>`; return; }
    el.innerHTML = `<div class="qa-list">${res.questions.map((x) => `
      <div class="qa-item ${x.answered ? 'answered' : ''}"><div class="votes">${x.votes}<small>votes</small></div>
      <div class="txt">${esc(x.text)}<div class="who">${x.author ? esc(x.author) : 'Anonymous'}${x.answered ? ' · answered' : ''}</div></div>
      ${opts.moderate ? `<button class="btn sm" data-answered="${x.id}">${x.answered ? 'Reopen' : 'Mark answered'}</button>
      <button class="btn sm" data-hide="${x.id}" title="Hide">✕</button>` : ''}</div>`).join('')}</div>`;
  }

  function board(el, list) {
    if (!list.length) { el.innerHTML = `<div class="center-msg">No scores yet. Run a quiz question first.</div>`; return; }
    el.innerHTML = `<div class="board">${list.map((p, i) => `
      <div class="r" style="animation-delay:${i * 60}ms"><div class="pos">${p.rank}</div><div class="nm">${esc(p.name)}</div><div class="sc">${p.score}</div></div>`).join('')}</div>`;
  }

  function render(el, slide, res, opts = {}) {
    if (!slide) { el.innerHTML = ''; return; }
    switch (slide.type) {
      case 'poll': return bars(el, slide, res, opts);
      case 'quiz': return bars(el, slide, res, opts);
      case 'wordcloud': return cloud(el, slide, res, opts);
      case 'open': return wall(el, slide, res, opts);
      case 'scale': return scale(el, slide, res, opts);
      case 'qa': return qa(el, slide, res, opts);
      case 'leaderboard': return board(el, res.leaderboard || opts.leaderboard || []);
      case 'content': el.innerHTML = `<div class="content-body">${esc(slide.body)}</div>`; return undefined;
      default: el.innerHTML = '';
    }
    return undefined;
  }

  return { render, board, bars };
})();
