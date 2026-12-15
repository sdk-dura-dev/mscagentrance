// Progress tracking: attempt history, progress views, Google sign-in and Supabase sync.
// Local-first: everything is saved in this browser and synced to your account.
// When Supabase is configured (see SETUP.md) the app is locked until you sign in
// with an allowed account. The lock hides the screens; it does not encrypt the data.
(function () {
  'use strict';
  const SUPABASE_JS = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/dist/umd/supabase.js';
  const K = { attempts: 'mscag:attempts', dirty: 'mscag:dirty', stamps: 'mscag:stamps', owner: 'mscag:owner', backfilled: 'mscag:backfilled', access: 'mscag:access' };

  let db = null, user = null, role = null;
  let status = 'local'; // local | signed-out | syncing | synced | offline | denied
  let pushTimer = null, syncing = null, applying = false;
  let tab = 'overview', adminRows = null;
  let connecting = false;

  const read = (k, fallback) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; } };
  const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
  const uid = () => (crypto.randomUUID ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => (Math.random() * 16 | 0).toString(16)));
  const attempts = () => read(K.attempts, []);
  // checking | signed-out | denied | unreachable | open. A browser that has already been
  // let in starts open, so the app keeps working offline until you sign out.
  let gate = read(K.access, null) ? 'open' : 'checking';
  const locked = () => gate !== 'open';

  // ---------- set identity ----------
  // Saved progress is indexed by position; positions of generated sets differ between
  // devices, so the cloud uses a stable key per set instead.
  const setKey = set => set.kind === 'generated' ? `gen:${set.id}` : `${set.kind}:${set.title}`;
  const indexOfKey = k => QUIZ_DATA.findIndex(s => setKey(s) === k);
  const sourceOf = (q, set) => q.src || (set.kind === 'generated' && q.topic) || set.title;

  // ---------- recording attempts ----------
  function buildAttempt(i, submittedAt) {
    const set = QUIZ_DATA[i];
    const r = computeResults(i);
    return {
      id: uid(), setKey: setKey(set), setTitle: set.title, kind: set.kind, submittedAt,
      elapsed: r.progress.elapsedFrozen || 0, total: r.total, scored: r.scored,
      correct: r.correct, incorrect: r.incorrect, skipped: r.skipped, synced: false,
      items: r.rows.filter(row => row.status !== 'excluded')
        .map(row => ({ s: sourceOf(row.q, set), n: row.q.qn, r: row.status[0], a: row.userAnswer }))
    };
  }
  function onSubmit(i) {
    write(K.attempts, attempts().concat(buildAttempt(i, Date.now())));
    schedulePush();
  }
  // Sets submitted before tracking existed get one history entry each.
  function backfill() {
    // Once per browser, so an attempt deleted later is not recreated.
    if (read(K.backfilled, false)) return;
    write(K.backfilled, true);
    const have = new Set(attempts().map(a => a.setKey));
    const added = [];
    QUIZ_DATA.forEach((set, i) => {
      const p = loadProgress(i);
      if (p && p.submitted && !have.has(setKey(set))) added.push(buildAttempt(i, p.updatedAt || p.startTime));
    });
    if (added.length) write(K.attempts, attempts().concat(added));
  }

  // ---------- change tracking (called by the app's save functions) ----------
  function mark(key, at) {
    if (applying) return;
    const dirty = read(K.dirty, {});
    dirty[key] = at || Date.now();
    write(K.dirty, dirty);
    const stamps = read(K.stamps, {});
    stamps[key] = dirty[key];
    write(K.stamps, stamps);
    schedulePush();
  }
  const onProgress = (i, data) => mark(`progress:${setKey(QUIZ_DATA[i])}`, data.updatedAt);
  const onGenerated = list => { const last = list[list.length - 1]; if (last) mark(`genset:${last.id}`); };
  const onUsed = () => mark('used');

  // ---------- local snapshot <-> cloud rows ----------
  function localValue(key) {
    if (key === 'used') return loadUsedQuestions();
    if (key.startsWith('genset:')) return loadGeneratedSets().find(s => `genset:${s.id}` === key) || null;
    const i = indexOfKey(key.slice('progress:'.length));
    return i < 0 ? null : loadProgress(i);
  }
  function localKeys() {
    const keys = [];
    QUIZ_DATA.forEach((set, i) => { if (loadProgress(i)) keys.push(`progress:${setKey(set)}`); });
    loadGeneratedSets().forEach(s => keys.push(`genset:${s.id}`));
    if (loadUsedQuestions().length) keys.push('used');
    return keys;
  }
  function localStamp(key) {
    const stamps = read(K.stamps, {});
    if (stamps[key]) return stamps[key];
    if (key.startsWith('progress:')) { const p = localValue(key); return (p && (p.updatedAt || p.startTime)) || 0; }
    return 1;
  }

  // Merge newer cloud rows into this browser.
  function applyRemote(rows) {
    applying = true;
    try {
      const openKey = state.setIndex != null && QUIZ_DATA[state.setIndex] ? setKey(QUIZ_DATA[state.setIndex]) : null;
      const progress = new Map();
      QUIZ_DATA.forEach((set, i) => { const p = loadProgress(i); if (p) progress.set(setKey(set), p); });
      const gens = new Map(loadGeneratedSets().map(s => [`genset:${s.id}`, s]));
      const used = new Set(loadUsedQuestions());
      const stamps = read(K.stamps, {});
      let changed = false;
      for (const row of rows) {
        if (row.key === 'used') {
          (row.value || []).forEach(x => { if (!used.has(x)) { used.add(x); changed = true; } });
        } else if (row.key.startsWith('genset:')) {
          if (!gens.has(row.key)) { gens.set(row.key, row.value); changed = true; }
        } else {
          const sk = row.key.slice('progress:'.length);
          const mine = progress.get(sk);
          if (!mine || row.updated_at > localStamp(row.key)) {
            progress.set(sk, row.value); stamps[row.key] = row.updated_at; changed = true;
          }
        }
      }
      if (!changed) return false;
      // Rebuild generated sets in creation order, then re-file progress under the new positions.
      const list = [...gens.values()].sort((a, b) => a.id - b.id);
      saveGeneratedSets(list);
      saveUsedQuestions([...used]);
      QUIZ_DATA = QUIZ_DATA.filter(s => s.kind !== 'generated').concat(list);
      Object.keys(localStorage).filter(k => k.startsWith('mscag:progress:')).forEach(k => localStorage.removeItem(k));
      QUIZ_DATA.forEach((set, i) => { const p = progress.get(setKey(set)); if (p) localStorage.setItem(`mscag:progress:${i}`, JSON.stringify(p)); });
      write(K.stamps, stamps);
      if (openKey) state.setIndex = indexOfKey(openKey);
      return true;
    } finally { applying = false; }
  }

  // ---------- cloud sync ----------
  const must = async query => { const { data, error } = await query; if (error) throw error; return data; };
  const toRow = a => ({
    id: a.id, user_id: user.id, set_key: a.setKey, set_title: a.setTitle, kind: a.kind,
    submitted_at: a.submittedAt, elapsed: a.elapsed, total: a.total, scored: a.scored,
    correct: a.correct, incorrect: a.incorrect, skipped: a.skipped, items: a.items
  });
  const fromRow = r => ({
    id: r.id, setKey: r.set_key, setTitle: r.set_title, kind: r.kind, submittedAt: Number(r.submitted_at),
    elapsed: r.elapsed, total: r.total, scored: r.scored, correct: r.correct,
    incorrect: r.incorrect, skipped: r.skipped, items: r.items, synced: true
  });

  async function pushKeys(keys) {
    const rows = keys.map(key => ({ user_id: user.id, key, value: localValue(key), updated_at: localStamp(key) }))
      .filter(r => r.value !== null);
    if (rows.length) await must(db.from('app_state').upsert(rows, { onConflict: 'user_id,key' }));
  }
  async function pushAttempts() {
    const pending = attempts().filter(a => !a.synced);
    if (!pending.length) return;
    await must(db.from('attempts').upsert(pending.map(toRow), { onConflict: 'id', ignoreDuplicates: true }));
    const sent = new Set(pending.map(a => a.id));
    write(K.attempts, attempts().map(a => sent.has(a.id) ? { ...a, synced: true } : a));
  }
  function clearDirty(sent) {
    const now = read(K.dirty, {});
    Object.keys(sent).forEach(k => { if (now[k] === sent[k]) delete now[k]; });
    write(K.dirty, now);
  }

  async function push() {
    const dirty = read(K.dirty, {});
    await pushKeys(Object.keys(dirty));
    await pushAttempts();
    clearDirty(dirty);
  }
  function schedulePush() {
    if (!db || !user || !role) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      push().then(() => setStatus('synced')).catch(fail);
    }, 1500);
  }

  async function fetchAll(table, columns, filter) {
    const out = [];
    for (let from = 0; ; from += 500) {
      const page = await must(filter(db.from(table).select(columns)).range(from, from + 499));
      out.push(...page);
      if (page.length < 500) return out;
    }
  }

  async function syncNow() {
    if (!db || !user) return;
    if (syncing) return syncing;
    syncing = (async () => {
      setStatus('syncing');
      const me = await must(db.from('allowed_users').select('role'));
      role = me[0] ? me[0].role : null;
      if (!role) { write(K.access, null); setStatus('denied'); setGate('denied'); return; }
      claimBrowser(user.id);
      write(K.access, user.email);
      setGate('open');

      const mine = q => q.eq('user_id', user.id);
      const rows = await fetchAll('app_state', 'key,value,updated_at', q => mine(q).order('key'));
      rows.forEach(r => { r.updated_at = Number(r.updated_at); });
      const changedState = applyRemote(rows);

      // Push whatever this browser has that is missing or newer than the cloud copy.
      const remote = new Map(rows.map(r => [r.key, r.updated_at]));
      const dirty = read(K.dirty, {});
      await pushKeys(localKeys().filter(k => !remote.has(k) || localStamp(k) > remote.get(k) || (k === 'used' && dirty[k])));
      clearDirty(dirty);

      await pushAttempts();
      const cloud = (await fetchAll('attempts', '*', q => mine(q).order('submitted_at').order('id'))).map(fromRow);
      const ids = new Set(cloud.map(a => a.id));
      // Entries synced earlier but gone from the cloud were deleted in the admin view.
      const unsent = attempts().filter(a => !a.synced && !ids.has(a.id));
      const before = attempts().map(a => a.id).sort().join();
      write(K.attempts, cloud.concat(unsent).sort((a, b) => a.submittedAt - b.submittedAt));
      const changed = changedState || before !== attempts().map(a => a.id).sort().join();
      setStatus('synced', changed);
    })().catch(fail).finally(() => { syncing = null; });
    return syncing;
  }

  function fail(e) {
    console.error('Sync failed', e);
    if (gate === 'checking') setGate('unreachable');
    setStatus(navigator.onLine === false ? 'offline' : 'error');
  }
  // Redraw home and progress screens only; redrawing a test or results screen would
  // close open explanations.
  function setStatus(next, dataChanged) {
    const was = status;
    status = next;
    if ((was !== next || dataChanged) && (state.view === 'home' || state.view === 'progress')) render();
  }

  // ---------- auth ----------
  function setGate(next) {
    if (gate === next) return;
    gate = next;
    if (locked()) { state.view = 'home'; adminRows = null; }
    render();
  }
  // The session ended or there is none: lock the app.
  function lock() {
    role = null; adminRows = null;
    write(K.access, null);
    setStatus('signed-out');
    setGate('signed-out');
  }
  function signIn() {
    if (!db) return;
    db.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: location.origin + location.pathname, queryParams: { prompt: 'select_account' } }
    }).then(({ error }) => { if (error) showConfirm(`Sign-in failed: ${error.message}`, { hideCancel: true }); });
  }
  async function signOut() {
    if (!locked() && !(await showConfirm('Sign out? The app locks until you sign in again. Your progress stays saved.', { confirmLabel: 'Sign out' }))) return;
    const { error } = await db.auth.signOut({ scope: 'local' });
    if (error) showConfirm('Could not sign out. Check your connection and try again.', { hideCancel: true });
  }
  // A different account on the same browser must not inherit the previous one's progress.
  // Only called for allowed accounts, so a refused sign-in never clears anything.
  function claimBrowser(id) {
    const owner = read(K.owner, null);
    if (owner && owner !== id) {
      Object.keys(localStorage).filter(k => /^mscag:(progress:|attempts|generatedSets|usedQuestions|dirty|stamps)/.test(k))
        .forEach(k => localStorage.removeItem(k));
      QUIZ_DATA = QUIZ_DATA.filter(s => s.kind !== 'generated');
      state.view = 'home';
      render();
    }
    write(K.owner, id);
  }

  async function connect() {
    if (db || connecting) return;
    connecting = true;
    try {
      let config = null;
      const res = await fetch('/api/config', { cache: 'no-store' });
      // No cloud configured (local copy or GitHub Pages): there is nothing to sign in to.
      if (res.status === 404) { setGate('open'); return; }
      if (res.ok) config = await res.json();
      if (!config || !config.url || !config.key) throw new Error('Sign-in settings unavailable');
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = SUPABASE_JS; s.onload = resolve; s.onerror = () => reject(new Error('Could not load Supabase'));
        document.head.appendChild(s);
      });
      db = window.supabase.createClient(config.url, config.key, { auth: { flowType: 'pkce' } });
      db.auth.onAuthStateChange((event, session) => {
        const next = session ? session.user : null;
        const switched = (next && next.id) !== (user && user.id);
        user = next;
        // An empty session can also mean "offline", so only a real sign-out locks here.
        if (event === 'SIGNED_OUT') { lock(); return; }
        if (!user) return;
        if (!read(K.access, null)) setGate('checking');
        // Supabase must not be called from inside this callback, hence the timeout.
        if (switched) setTimeout(syncNow, 0);
      });
      const { data, error } = await db.auth.getSession();
      if (!data.session) {
        if (error) fail(error);
        else lock();
      }
    } catch (e) { fail(e); }
    finally { connecting = false; }
  }
  function init() {
    backfill();
    return connect();
  }

  window.addEventListener('online', () => { if (db) syncNow(); else connect(); });
  document.addEventListener('visibilitychange', () => {
    if (!user) return;
    if (document.visibilityState === 'visible') syncNow();
    else if (role) { clearTimeout(pushTimer); push().catch(fail); }
  });

  // ---------- views ----------
  const soft = 'style="color:var(--ink-soft)"';
  const pctOf = (c, t) => t ? Math.round((c / t) * 100) : 0;
  const when = ms => new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const statusText = () => ({
    local: 'Saved on this device', 'signed-out': 'Not signed in: saved on this device only',
    syncing: 'Syncing…', synced: `Synced · ${user ? user.email : ''}`,
    offline: 'Offline: will sync later', error: 'Sync failed: saved on this device',
    denied: `${user ? user.email : 'This account'} is not on the allowed list`
  })[status];

  function accountBar() {
    const button = !db ? '' : user
      ? `<button class="btn btn-ghost btn-sm" data-action="pg-signout">Sign out</button>`
      : `<button class="btn btn-ghost btn-sm" data-action="pg-signin">Sign in with Google</button>`;
    return `
      <div class="flex flex-wrap items-center gap-2 mt-3">
        <button class="btn btn-primary btn-sm" data-action="pg-open">My progress</button>
        ${button}
        <span class="text-xs mono wrap-any" ${soft}>${escapeHtml(statusText())}</span>
      </div>`;
  }

  // Look up a recorded question in the current question bank.
  function findQuestion(source, qn) {
    for (const set of QUIZ_DATA) {
      if (set.kind === 'generated' || set.title !== source) continue;
      const q = set.questions.find(x => x.qn === qn);
      if (q) return q;
    }
    return null;
  }
  const norm = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
  let topicByText = null;
  function topicOf(source, qn) {
    const set = QUIZ_DATA.find(s => s.title === source && s.kind !== 'generated');
    if (set && set.kind === 'topic') return source;
    if (!topicByText) {
      topicByText = new Map();
      QUIZ_DATA.filter(s => s.kind === 'topic').forEach(s => s.questions.forEach(q => topicByText.set(norm(q.q), s.title)));
    }
    const q = findQuestion(source, qn);
    return (q && topicByText.get(norm(q.q))) || null;
  }
  // Latest answered result for every question ever attempted (skips don't overwrite it).
  function latestByQuestion() {
    const map = new Map();
    attempts().slice().sort((a, b) => a.submittedAt - b.submittedAt).forEach(att => {
      att.items.forEach(it => { if (it.r !== 's') map.set(`${it.s}::${it.n}`, { ...it, at: att.submittedAt }); });
    });
    return [...map.values()];
  }
  function wrongQuestions() {
    return latestByQuestion().filter(it => it.r === 'i').sort((a, b) => b.at - a.at)
      .map(it => ({ it, q: findQuestion(it.s, it.n), topic: topicOf(it.s, it.n) }))
      .filter(x => x.q);
  }

  function overviewView() {
    const all = attempts().slice().sort((a, b) => b.submittedAt - a.submittedAt);
    if (!all.length) return `<p class="text-center py-10" ${soft}>No submitted tests yet.</p>`;
    const answered = all.reduce((n, a) => n + a.correct + a.incorrect, 0);
    const correct = all.reduce((n, a) => n + a.correct, 0);
    const minutes = Math.round(all.reduce((n, a) => n + a.elapsed, 0) / 60);
    const stat = (v, label) => `<div class="panel p-4"><p class="serif text-2xl">${v}</p><p class="text-xs mono" ${soft}>${label}</p></div>`;
    return `
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-5">
        ${stat(all.length, 'tests submitted')}${stat(answered, 'answers given')}
        ${stat(pctOf(correct, answered) + '%', 'accuracy')}${stat(minutes, 'minutes spent')}
      </div>
      <h2 class="font-semibold mb-2">History</h2>
      <div class="flex flex-col gap-2">${all.map(a => `
        <div class="panel p-3 flex justify-between gap-3">
          <div class="min-w-0"><p class="font-semibold wrap-any">${escapeHtml(a.setTitle)}</p><p class="text-xs mono" ${soft}>${when(a.submittedAt)} · ${fmtTime(a.elapsed)}</p></div>
          <p class="mono text-sm" style="flex:none">${a.correct}/${a.scored} · ${pctOf(a.correct, a.scored)}%</p>
        </div>`).join('')}
      </div>`;
  }

  function topicsView() {
    const by = new Map();
    let untagged = 0;
    latestByQuestion().forEach(it => {
      const topic = topicOf(it.s, it.n);
      if (!topic) { untagged++; return; }
      const t = by.get(topic) || { right: 0, total: 0 };
      t.total++; if (it.r === 'c') t.right++;
      by.set(topic, t);
    });
    const rows = [...by.entries()].sort((a, b) => a[1].right / a[1].total - b[1].right / b[1].total);
    const note = untagged ? `<p class="text-sm mt-3" ${soft}>${untagged} answered mock-set questions have no topic tag, so they are not counted here.</p>` : '';
    if (!rows.length) return `<p class="text-center py-10" ${soft}>Practise a topic or a generated mock to see your weak topics.</p>${note}`;
    return `
      <p class="text-sm mb-3" ${soft}>Weakest first, using your latest answer to each question.</p>
      <div class="flex flex-col gap-2">${rows.map(([topic, t]) => {
        const pct = pctOf(t.right, t.total);
        const color = pct < 50 ? 'var(--rust)' : pct < 70 ? 'var(--wheat)' : 'var(--leaf)';
        return `
        <div class="panel p-3">
          <div class="flex justify-between gap-3 mb-2"><p class="font-semibold wrap-any">${escapeHtml(topic)}</p><p class="mono text-sm" style="flex:none">${pct}% of ${t.total}</p></div>
          <div class="h-1" style="background:var(--hair)"><div class="h-1" style="width:${pct}%;background:${color}"></div></div>
        </div>`;
      }).join('')}</div>${note}`;
  }

  function wrongView() {
    const wrong = wrongQuestions();
    if (!wrong.length) return `<p class="text-center py-10" ${soft}>No wrong answers waiting for review.</p>`;
    const shown = wrong.slice(0, 50);
    return `
      <div class="flex flex-col sm:flex-row sm:items-center gap-2 mb-4">
        <p class="text-sm flex-1" ${soft}>${wrong.length} question${wrong.length > 1 ? 's' : ''} to review. A question leaves this list once you answer it correctly.</p>
        <button class="btn btn-primary" data-action="pg-practise">Practise ${Math.min(wrong.length, 50)} now</button>
      </div>
      <div class="flex flex-col gap-3">${shown.map(({ it, q, topic }) => `
        <div class="panel p-4">
          <p class="text-xs mono mb-1" style="color:var(--wheat)">${escapeHtml(topic || it.s)}</p>
          <p class="mb-2 wrap-any">${escapeHtml(q.q)}</p>
          <p class="text-sm wrap-any" style="color:var(--rust)">Your answer: ${escapeHtml(q.options[it.a] || '')}</p>
          <p class="text-sm wrap-any" style="color:var(--leaf)">Correct: ${escapeHtml(q.options[q.answer] || '')}</p>
          ${q.explanation ? `<details class="mt-2"><summary class="btn btn-ghost btn-sm">Explanation</summary><p class="mt-2 text-sm wrap-any" ${soft}>${escapeHtml(q.explanation)}</p></details>` : ''}
        </div>`).join('')}
      </div>
      ${wrong.length > shown.length ? `<p class="text-sm mt-3" ${soft}>Showing the latest 50.</p>` : ''}`;
  }

  function adminView() {
    if (adminRows === null) return `<p class="text-center py-10" ${soft}>Loading…</p>`;
    const rows = adminRows.map(r => `
      <div class="panel p-3 flex justify-between items-center gap-3">
        <div class="min-w-0"><p class="font-semibold wrap-any">${escapeHtml(r.set_title)} · ${r.correct}/${r.scored}</p><p class="text-xs mono wrap-any" ${soft}>${escapeHtml(r.email || '')} · ${when(Number(r.submitted_at))}</p></div>
        <button class="btn btn-ghost btn-sm" style="flex:none" data-action="pg-delete" data-id="${escapeHtml(r.id)}">Delete</button>
      </div>`).join('');
    return `
      <div class="flex gap-2 mb-4">
        <button class="btn btn-ghost btn-sm" data-action="pg-sync">Sync now</button>
        <button class="btn btn-ghost btn-sm" data-action="pg-export">Export backup</button>
      </div>
      <p class="text-sm mb-3" ${soft}>Every attempt stored in the database, newest first.</p>
      <div class="flex flex-col gap-2">${rows || `<p class="py-6" ${soft}>Nothing stored yet.</p>`}</div>`;
  }
  async function loadAdmin() {
    try {
      await syncNow();
      adminRows = await fetchAll('attempts', 'id,email,set_title,submitted_at,correct,scored', q => q.order('submitted_at', { ascending: false }).order('id'));
    } catch (e) { fail(e); adminRows = []; }
    if (state.view === 'progress' && tab === 'admin') render();
  }

  function renderGate() {
    stopTimer();
    const message = {
      checking: 'Checking your sign-in…',
      'signed-out': 'Sign in to use the app.',
      denied: statusText(),
      unreachable: 'Could not check your sign-in. Connect to the internet and try again.'
    }[gate];
    const button = (action, label, style) => `<button class="btn ${style}" data-action="${action}">${label}</button>`;
    const buttons = {
      checking: '',
      'signed-out': button('pg-signin', 'Sign in with Google', 'btn-primary'),
      denied: button('pg-signout', 'Use another account', 'btn-primary'),
      unreachable: button('pg-retry', 'Try again', 'btn-primary')
    }[gate];
    app.innerHTML = `
      <div class="panel p-5 text-center flex flex-col items-center gap-4 mt-6">
        <h1 class="serif text-2xl">MSc Ag Entrance Prep</h1>
        <p class="text-sm wrap-any" role="status" ${soft}>${escapeHtml(message)}</p>
        ${buttons}
      </div>`;
  }

  function renderView() {
    stopTimer();
    const tabs = [['overview', 'Scores'], ['topics', 'Weak topics'], ['wrong', 'Wrong answers']];
    if (role === 'admin' && user) tabs.push(['admin', 'Admin']);
    if (!tabs.some(t => t[0] === tab)) tab = 'overview';
    const body = { overview: overviewView, topics: topicsView, wrong: wrongView, admin: adminView }[tab]();
    app.innerHTML = `
      <div class="flex justify-between items-start gap-3 mb-4">
        <div><h1 class="serif text-2xl">My progress</h1><p class="text-xs mono wrap-any" ${soft}>${escapeHtml(statusText())}</p></div>
        <button class="btn btn-ghost" data-action="go-home">Back to sets</button>
      </div>
      <div class="flex flex-wrap gap-2 mb-5">${tabs.map(([k, label]) => `<button class="btn btn-sm ${tab === k ? 'btn-primary' : 'btn-ghost'}" data-action="pg-tab" data-tab="${k}">${label}</button>`).join('')}</div>
      ${body}`;
  }

  // ---------- actions ----------
  function practiseWrong() {
    const picked = shuffle(wrongQuestions()).slice(0, 50)
      .map(({ it, q, topic }) => ({ ...q, src: it.s, ...(topic ? { topic } : {}) }));
    if (!picked.length) return;
    const list = loadGeneratedSets();
    const set = {
      kind: 'generated', id: Date.now(), title: `Review ${list.filter(s => s.title.startsWith('Review ')).length + 1}`,
      subtitle: `${picked.length} questions you answered wrong`, questions: picked
    };
    list.push(set);
    saveGeneratedSets(list);
    QUIZ_DATA = QUIZ_DATA.concat([set]);
    startSet(QUIZ_DATA.length - 1, false);
  }
  async function exportBackup() {
    const data = JSON.stringify({ exportedAt: new Date().toISOString(), attempts: attempts() }, null, 2);
    const url = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url; a.download = 'mscag-progress.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function deleteAttempt(id) {
    if (!(await showConfirm('Delete this attempt from your history? This cannot be undone.', { confirmLabel: 'Delete' }))) return;
    try {
      await must(db.from('attempts').delete().eq('id', id));
      write(K.attempts, attempts().filter(a => a.id !== id));
      adminRows = adminRows.filter(r => r.id !== id);
      render();
    } catch (e) { fail(e); showConfirm('Could not delete. Check your connection and try again.', { hideCancel: true }); }
  }

  document.addEventListener('click', e => {
    const el = e.target.closest('[data-action^="pg-"]');
    if (!el) return;
    const action = el.dataset.action;
    if (action === 'pg-open') { state.view = 'progress'; render(); }
    else if (action === 'pg-tab') { tab = el.dataset.tab; adminRows = null; render(); if (tab === 'admin') loadAdmin(); }
    else if (action === 'pg-signin') signIn();
    else if (action === 'pg-signout') signOut();
    else if (action === 'pg-retry') location.reload();
    else if (action === 'pg-practise') practiseWrong();
    else if (action === 'pg-sync') { adminRows = null; render(); loadAdmin(); }
    else if (action === 'pg-export') exportBackup();
    else if (action === 'pg-delete') deleteAttempt(el.dataset.id);
  });

  window.Progress = { init, onSubmit, onProgress, onGenerated, onUsed, accountBar, renderView, locked, renderGate };
})();
