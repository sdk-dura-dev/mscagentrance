// Learner progress tracking: attempt history, weak topics, wrong-answer review and optional Supabase sync.
// Everything works on this device without sign-in; sync turns on when config.js is filled in.
(() => {
  const ATTEMPTS = 'mscag:attempts';
  const SUPABASE_JS = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.js';
  const cfg = window.MSCAG_CONFIG || {};
  const cloudOn = !!(cfg.supabaseUrl && cfg.supabaseAnonKey);
  let db = null, user = null, status = '', timer = null, syncing = null;

  const read = (k, fallback) => {
    try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
  };
  const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };

  // ---------- attempts ----------
  // A question is referred to by where it lives, so generated and review sets point back to the original.
  function refOf(set, q, idx) {
    if (q.ref) return q.ref;
    if (set.kind === 'topic') return { kind: 'topic', title: set.title, n: idx };
    if (set.kind === 'generated' && q.topic) {
      const t = QUIZ_DATA.find(s => s.kind === 'topic' && s.title === q.topic);
      const n = t ? t.questions.findIndex(x => x.qn === q.qn && x.q === q.q) : -1;
      return { kind: 'topic', title: q.topic, n };
    }
    return { kind: set.kind, title: set.title, n: idx };
  }
  function findQuestion(ref) {
    const set = QUIZ_DATA.find(s => s.kind === ref.kind && s.title === ref.title);
    return set && set.questions[ref.n];
  }
  function record(i, p) {
    const set = QUIZ_DATA[i];
    const elapsed = p.elapsedFrozen || 0;
    const items = set.questions.map((q, idx) => {
      if (q.answer === null) return null;
      const a = p.answers[idx];
      return { r: refOf(set, q, idx), s: !a ? 'skipped' : a === q.answer ? 'correct' : 'incorrect', f: p.flagged.includes(idx) };
    }).filter(Boolean);
    const attempt = {
      id: `${setId(set)}@${p.startTime}`, title: set.title, at: p.startTime + elapsed * 1000, elapsed,
      correct: items.filter(x => x.s === 'correct').length, scored: items.length, items
    };
    const all = read(ATTEMPTS, []).filter(a => a.id !== attempt.id);
    all.push(attempt);
    write(ATTEMPTS, all);
  }

  // ---------- hook into the app's saves ----------
  const origSaveProgress = saveProgress;
  saveProgress = (i, data) => {
    data.updatedAt = Date.now();
    if (data.submitted && !data.recorded) { record(i, data); data.recorded = true; }
    origSaveProgress(i, data);
    schedule();
  };
  const origSaveGenerated = saveGeneratedSets;
  saveGeneratedSets = list => { origSaveGenerated(list); schedule(); };
  const origSaveUsed = saveUsedQuestions;
  saveUsedQuestions = arr => { origSaveUsed(arr); schedule(); };

  // Count results that were submitted before tracking was added.
  QUIZ_DATA.forEach((set, i) => {
    const p = loadProgress(i);
    if (p && p.submitted && !p.recorded) { record(i, p); p.recorded = true; origSaveProgress(i, p); }
  });

  // ---------- sync ----------
  function schedule() {
    if (!user) return;
    clearTimeout(timer);
    timer = setTimeout(sync, 1500);
  }
  function setStatus(s) {
    status = s;
    const el = document.getElementById('sync-status');
    if (el) el.textContent = s;
  }
  function localProgressKeys() {
    const out = [];
    try {
      for (let n = 0; n < localStorage.length; n++) {
        const k = localStorage.key(n);
        if (k.startsWith('mscag:progress:') && k !== 'mscag:progress:review') out.push(k);
      }
    } catch (e) {}
    return out;
  }
  const check = res => { if (res.error) throw res.error; return res.data; };
  // Supabase returns at most 1000 rows per request.
  async function pull(table) {
    const rows = [];
    for (let from = 0; ; from += 1000) {
      const page = check(await db.from(table).select('*').order(table === 'attempts' ? 'id' : 'key').range(from, from + 999));
      rows.push(...page);
      if (page.length < 1000) return rows;
    }
  }
  function sync() {
    if (!user) return Promise.resolve();
    if (syncing) { schedule(); return syncing; }
    syncing = doSync().finally(() => { syncing = null; });
    return syncing;
  }
  async function doSync() {
    setStatus('Syncing…');
    try {
      const [rows, cloudAttempts] = [await pull('user_state'), await pull('attempts')];
      const cloud = new Map(rows.map(r => [r.key, r]));
      const up = [];
      const now = Date.now();
      let changed = false;

      // Progress: the newer copy of each set wins.
      const keys = new Set([...localProgressKeys(), ...rows.map(r => r.key).filter(k => k.startsWith('mscag:progress:'))]);
      keys.forEach(k => {
        const mine = read(k, null), theirs = cloud.get(k);
        const mineAt = mine ? mine.updatedAt || 1 : 0, theirsAt = theirs ? theirs.updated_at : 0;
        if (theirsAt > mineAt) { write(k, theirs.data); changed = true; }
        else if (mineAt > theirsAt) up.push({ key: k, data: mine, updated_at: mineAt });
      });

      // Generated sets and used questions: keep everything from both sides.
      const mergeList = (k, idOf) => {
        const mine = read(k, []), theirs = cloud.has(k) ? cloud.get(k).data : [];
        const map = new Map([...theirs, ...mine].map(x => [idOf(x), x]));
        const merged = [...map.values()];
        if (merged.length > mine.length) { write(k, merged); changed = true; }
        if (merged.length > theirs.length) up.push({ key: k, data: merged, updated_at: now });
        return merged;
      };
      const gen = mergeList('mscag:generatedSets', x => x.id);
      mergeList('mscag:usedQuestions', x => x);

      const mine = read(ATTEMPTS, []);
      const cloudIds = new Set(cloudAttempts.map(r => r.id));
      const mineIds = new Set(mine.map(a => a.id));
      const incoming = cloudAttempts.filter(r => !mineIds.has(r.id)).map(r => r.data);
      if (incoming.length) { write(ATTEMPTS, [...mine, ...incoming]); changed = true; }
      const outgoing = mine.filter(a => !cloudIds.has(a.id)).map(a => ({ id: a.id, data: a }));

      if (up.length) check(await db.from('user_state').upsert(up, { onConflict: 'user_id,key' }));
      if (outgoing.length) check(await db.from('attempts').upsert(outgoing, { onConflict: 'user_id,id' }));

      if (changed) {
        const open = state.setIndex === null ? null : setId(QUIZ_DATA[state.setIndex]);
        const review = QUIZ_DATA.filter(s => s.kind === 'review');
        QUIZ_DATA = QUIZ_DATA.filter(s => s.kind !== 'generated' && s.kind !== 'review')
          .concat(gen.slice().sort((a, b) => a.id - b.id), review);
        if (open) state.setIndex = QUIZ_DATA.findIndex(s => setId(s) === open);
        render();
      }
      setStatus('Synced');
    } catch (e) {
      console.error('Sync failed', e);
      setStatus('Not synced yet. It will retry.');
    }
  }
  async function startCloud() {
    try {
      if (!window.supabase) {
        await new Promise((ok, fail) => {
          const s = document.createElement('script');
          s.src = SUPABASE_JS; s.onload = ok; s.onerror = fail;
          document.head.appendChild(s);
        });
      }
      db = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
      const onSession = async session => {
        const next = session ? session.user : null;
        if (next && user && next.id === user.id) return;
        user = next;
        if (user) {
          const allowed = await db.from('allowed_users').select('email');
          if (!allowed.error && !allowed.data.length) {
            status = `${user.email} is not allowed to sync.`;
            user = null;
            await db.auth.signOut();
          }
        }
        if (state.view !== 'quiz') render();
        if (user) sync();
      };
      // Deferred: Supabase calls made inside this callback can deadlock.
      db.auth.onAuthStateChange((_event, session) => setTimeout(() => onSession(session), 0));
    } catch (e) {
      console.error('Sign-in unavailable', e);
      status = 'Sign-in could not load. Check your connection.';
    }
  }

  // ---------- progress screen ----------
  function stats() {
    const attempts = read(ATTEMPTS, []).sort((a, b) => a.at - b.at);
    const topics = new Map(), latest = new Map();
    attempts.forEach(a => a.items.forEach(it => {
      const id = `${it.r.kind}|${it.r.title}|${it.r.n}`;
      // Skipping a question does not clear it from the review list.
      if (it.s === 'skipped' && !it.f) return;
      latest.set(id, it);
      if (it.r.kind !== 'topic' || it.s === 'skipped') return;
      const t = topics.get(it.r.title) || { right: 0, total: 0 };
      t.total++; if (it.s === 'correct') t.right++;
      topics.set(it.r.title, t);
    }));
    // To review: wrong or flagged the last time it was attempted.
    const review = [...latest.values()].filter(it => (it.s === 'incorrect' || it.f) && findQuestion(it.r));
    return { attempts, topics, review };
  }
  const pct = (a, b) => b ? Math.round(a / b * 100) : 0;
  const muted = 'style="color:var(--ink-soft)"';
  function accountPanel() {
    if (!cloudOn) return `<p class="text-sm" ${muted}>Progress is saved on this device only. Sync is not set up yet.</p>`;
    if (user) return `<p class="text-sm" ${muted}>Signed in as ${escapeHtml(user.email)} · <span id="sync-status">${escapeHtml(status)}</span></p>
      <button class="btn btn-ghost" data-track="sign-out">Sign out</button>`;
    return `<p class="text-sm" ${muted}>${escapeHtml(status || 'Sign in to keep your progress across devices.')}</p>
      <button class="btn btn-primary" data-track="sign-in">Sign in with Google</button>`;
  }
  function renderProgress() {
    stopTimer();
    const { attempts, topics, review } = stats();
    const right = attempts.reduce((n, a) => n + a.correct, 0), total = attempts.reduce((n, a) => n + a.scored, 0);
    const topicRows = [...topics].sort((a, b) => pct(a[1].right, a[1].total) - pct(b[1].right, b[1].total)).map(([name, t]) => `
      <div class="mb-3">
        <div class="flex justify-between gap-3 text-sm"><span>${escapeHtml(name)}</span><span class="mono" ${muted}>${pct(t.right, t.total)}% of ${t.total} answered</span></div>
        <div class="h-1 mt-1" style="background:var(--hair)"><div class="h-1" style="width:${pct(t.right, t.total)}%;background:${pct(t.right, t.total) < 50 ? 'var(--rust)' : 'var(--leaf)'}"></div></div>
      </div>`).join('') || `<p class="text-sm" ${muted}>Submit a topic or generated test to see this.</p>`;
    const history = attempts.slice().reverse().slice(0, 50).map(a => `
      <div class="flex justify-between gap-3 py-2 text-sm" style="border-top:1px solid var(--hair)">
        <span>${escapeHtml(a.title)}<br><span ${muted}>${new Date(a.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })} · ${fmtTime(a.elapsed)}</span></span>
        <span class="mono">${a.correct}/${a.scored} · ${pct(a.correct, a.scored)}%</span>
      </div>`).join('') || `<p class="text-sm" ${muted}>No tests submitted yet.</p>`;
    app.innerHTML = `
      <div class="flex justify-between items-start gap-3 mb-5">
        <h1 class="serif text-2xl">My progress</h1>
        <button class="btn btn-ghost" data-action="go-home">Back to sets</button>
      </div>
      <div class="panel p-4 mb-4 flex flex-wrap items-center justify-between gap-3">${accountPanel()}</div>
      <div class="panel p-4 mb-4 flex flex-wrap gap-x-8 gap-y-1 items-baseline">
        <p class="serif text-3xl">${pct(right, total)}%</p>
        <p class="mono text-sm" ${muted}>${attempts.length} test${attempts.length === 1 ? '' : 's'} · ${right}/${total} correct</p>
      </div>
      <div class="panel p-4 mb-4">
        <h2 class="font-semibold mb-2">Review wrong and flagged</h2>
        <p class="text-sm mb-3" ${muted}>${review.length} question${review.length === 1 ? '' : 's'} waiting. A question leaves the list once you answer it correctly without flagging it.</p>
        <button class="btn btn-primary" data-track="review" ${review.length ? '' : 'disabled'}>Practise ${Math.min(review.length, 50)}</button>
      </div>
      <div class="panel p-4 mb-4"><h2 class="font-semibold mb-3">Topics, weakest first</h2>${topicRows}</div>
      <div class="panel p-4 mb-4"><h2 class="font-semibold mb-2">History</h2>${history}</div>`;
  }
  function startReview() {
    const picked = shuffle(stats().review).slice(0, 50).map(it => ({ ...findQuestion(it.r), ref: it.r }));
    if (!picked.length) return;
    QUIZ_DATA = QUIZ_DATA.filter(s => s.kind !== 'review')
      .concat([{ kind: 'review', title: 'Review', subtitle: 'Wrong and flagged questions', questions: picked }]);
    startSet(QUIZ_DATA.length - 1, true);
  }

  const origRender = render;
  render = () => {
    if (state.view === 'progress') {
      renderProgress();
      app.classList.remove('quiz-mode', 'max-w-6xl');
      app.classList.add('max-w-3xl');
      return;
    }
    origRender();
    if (state.view === 'home') {
      const header = app.querySelector('header');
      if (header) header.insertAdjacentHTML('beforeend', '<button class="btn btn-ghost mt-3" data-track="open">My progress</button>');
    }
  };
  app.addEventListener('click', async e => {
    const el = e.target.closest('[data-track]');
    if (!el) return;
    const what = el.dataset.track;
    if (what === 'open') { state.view = 'progress'; render(); window.scrollTo(0, 0); }
    else if (what === 'review') startReview();
    else if (what === 'sign-in') {
      if (!db) return;
      const { error } = await db.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + location.pathname } });
      if (error) { status = 'Sign-in failed. Try again.'; render(); }
    } else if (what === 'sign-out') {
      await sync();
      await db.auth.signOut();
      user = null; status = ''; render();
    }
  });
  window.addEventListener('online', sync);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync(); else if (timer) sync(); });

  render();
  if (cloudOn) startCloud();
})();
