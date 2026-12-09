/* EchoScript front end.
 *
 * Two storage modes:
 *   "server" - the Node + SQLite API in server.js (used when the API answers)
 *   "local"  - IndexedDB in the browser (used on static hosts, e.g. GitHub Pages)
 *
 * Live transcription uses the browser's own speech engine (Web Speech API),
 * which streams interim + final results and handles Hindi/English mixing.
 */
(() => {
  'use strict';

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const $ = (id) => document.getElementById(id);

  const el = {
    micBtn: $('micBtn'), micLabel: $('micLabel'), langSelect: $('langSelect'), autoSave: $('autoSave'),
    live: $('live'), finalText: $('finalText'), interimText: $('interimText'), liveHint: $('liveHint'),
    titleInput: $('titleInput'), saveBtn: $('saveBtn'), clearBtn: $('clearBtn'), speakBtn: $('speakBtn'),
    recMeta: $('recMeta'), list: $('list'), empty: $('empty'), sampleBtn: $('sampleBtn'), moreBtn: $('moreBtn'), exportBtn: $('exportBtn'),
    searchInput: $('searchInput'), sortSelect: $('sortSelect'), modeBadge: $('modeBadge'), statLine: $('statLine'),
    dialog: $('editDialog'), editTitle: $('editTitle'), editText: $('editText'),
    editSave: $('editSave'), editCancel: $('editCancel'), footerNote: $('footerNote')
  };

  let mode = 'server';        // 'server' | 'local'
  const PAGE_SIZE = 25;       // transcripts fetched per request
  let cache = [];             // transcripts currently on screen
  let total = 0;              // how many exist on the server
  let loading = false;
  let editingId = null;
  let running = false;
  let manualStop = false;
  let rec = null;
  let finalBuffer = '';
  let startedAt = 0;
  let ticker = null;
  let restartTimer = null;
  let pendingInterim = '';

  /* ------------------------------------------------------------------ */
  /* IndexedDB fallback                                                  */
  /* ------------------------------------------------------------------ */
  const idb = (() => {
    let dbp = null;
    function open() {
      if (!dbp) {
        dbp = new Promise((resolve, reject) => {
          const req = indexedDB.open('echoscript', 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains('transcripts')) {
              db.createObjectStore('transcripts', { keyPath: 'id' });
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      }
      return dbp;
    }
    function run(modeName, fn) {
      return open().then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction('transcripts', modeName);
        const req = fn(tx.objectStore('transcripts'));
        tx.oncomplete = () => resolve(req ? req.result : undefined);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }));
    }
    return {
      all: () => run('readonly', (s) => s.getAll()),
      put: (row) => run('readwrite', (s) => s.put(row)),
      del: (id) => run('readwrite', (s) => s.delete(id)),
      get: (id) => run('readonly', (s) => s.get(id))
    };
  })();

  /* ------------------------------------------------------------------ */
  /* Storage layer                                                       */
  /* ------------------------------------------------------------------ */
  const store = {
    async list({ limit = PAGE_SIZE, offset = 0 } = {}) {
      if (mode === 'server') {
        const r = await fetch('api/transcripts?limit=' + limit + '&offset=' + offset,
          { headers: { accept: 'application/json' } });
        if (!r.ok) throw new Error('list failed: ' + r.status);
        const body = await r.json();
        const transcripts = body.transcripts || [];
        return { transcripts, total: Number.isFinite(body.total) ? body.total : transcripts.length };
      }
      const rows = (await idb.all())
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return { transcripts: rows.slice(offset, offset + limit), total: rows.length };
    },

    async create(payload) {
      if (mode === 'server') {
        const r = await fetch('api/transcripts', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload)
        });
        if (!r.ok) throw new Error('create failed: ' + r.status);
        return (await r.json()).transcript;
      }
      const now = new Date().toISOString();
      const row = Object.assign({ id: crypto.randomUUID(), createdAt: now, updatedAt: now }, payload);
      await idb.put(row);
      return row;
    },

    async update(id, patch) {
      if (mode === 'server') {
        const r = await fetch('api/transcripts/' + encodeURIComponent(id), {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch)
        });
        if (!r.ok) throw new Error('update failed: ' + r.status);
        return (await r.json()).transcript;
      }
      const row = await idb.get(id);
      if (!row) throw new Error('not found');
      const next = Object.assign({}, row, patch, { updatedAt: new Date().toISOString() });
      await idb.put(next);
      return next;
    },

    async remove(id) {
      if (mode === 'server') {
        const r = await fetch('api/transcripts/' + encodeURIComponent(id), { method: 'DELETE' });
        if (!r.ok) throw new Error('delete failed: ' + r.status);
        return;
      }
      await idb.del(id);
    }
  };

  /* ------------------------------------------------------------------ */
  /* Helpers                                                             */
  /* ------------------------------------------------------------------ */
  const words = (t) => (t || '').trim().split(/\s+/).filter(Boolean).length;

  function when(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    return d.toLocaleString(undefined, {
      day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit'
    });
  }

  function setBadge() {
    if (mode === 'server') {
      el.modeBadge.textContent = 'SQLite database connected';
      el.modeBadge.className = 'badge server';
      el.footerNote.textContent = 'stored in SQLite on the server';
    } else {
      el.modeBadge.textContent = 'Local browser storage (static demo)';
      el.modeBadge.className = 'badge local';
      el.footerNote.textContent = 'static build: transcripts live in this browser';
    }
  }

  /* Remember the two settings a returning user should not have to re-pick. */
  const PREFS_KEY = 'echoscript:prefs';

  function readPrefs() {
    try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}; } catch (e) { return {}; }
  }

  function writePrefs(patch) {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(Object.assign(readPrefs(), patch))); } catch (e) { /* storage can be blocked */ }
  }

  function toast(msg, ms) {
    el.recMeta.textContent = msg;
    if (ms) setTimeout(() => { if (el.recMeta.textContent === msg) el.recMeta.textContent = ''; }, ms);
  }

  /* ------------------------------------------------------------------ */
  /* Live transcription                                                  */
  /* ------------------------------------------------------------------ */
  function renderLive() {
    el.finalText.textContent = finalBuffer;
    el.interimText.textContent = '';
    el.saveBtn.disabled = !finalBuffer.trim();
  }

  function startTicker() {
    stopTicker();
    ticker = setInterval(() => {
      const secs = Math.round((Date.now() - startedAt) / 1000);
      el.recMeta.textContent = 'Listening… ' + secs + 's · ' + words(finalBuffer) + ' words';
    }, 500);
  }
  function stopTicker() {
    if (ticker) clearInterval(ticker);
    ticker = null;
  }

  function buildRecognizer() {
    const r = new SR();
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    r.lang = el.langSelect.value;

    r.onstart = () => {
      running = true;
      el.micBtn.classList.add('recording');
      el.micLabel.textContent = 'Stop listening';
      el.live.classList.add('active');
      el.liveHint.style.display = 'none';
      startTicker();
    };

    r.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        const text = (res[0] && res[0].transcript) || '';
        if (res.isFinal) {
          const clean = text.trim();
          if (clean) finalBuffer = finalBuffer ? finalBuffer + ' ' + clean : clean;
        } else {
          interim += text;
        }
      }
      pendingInterim = interim;
      el.finalText.textContent = finalBuffer;
      el.interimText.textContent = interim;
      el.saveBtn.disabled = !(finalBuffer.trim() || interim.trim());
    };

    r.onerror = (event) => {
      const err = event.error;
      if (err === 'no-speech' || err === 'aborted') return;
      if (err === 'not-allowed' || err === 'service-not-allowed') {
        manualStop = true;
        stopListening();
        el.liveHint.style.display = '';
        el.liveHint.textContent = 'Microphone permission was blocked. Allow mic access for this site in your browser settings, then try again.';
        return;
      }
      if (err === 'network') {
        manualStop = true;
        stopListening();
        el.liveHint.style.display = '';
        el.liveHint.textContent = 'The browser speech service could not be reached. Check your connection, or use Chrome/Edge.';
        return;
      }
      toast('Speech error: ' + err, 4000);
    };

    r.onend = () => {
      running = false;
      el.micBtn.classList.remove('recording');
      el.micLabel.textContent = 'Start listening';
      el.live.classList.remove('active');
      stopTicker();
      if (!manualStop) {
        // Chrome ends the stream after a pause; keep listening until the user stops.
        restartTimer = setTimeout(() => { try { r.start(); } catch (e) { /* already started */ } }, 350);
      } else {
        afterStop();
      }
    };

    return r;
  }

  function startListening() {
    if (!SR) {
      el.liveHint.style.display = '';
      el.liveHint.textContent = 'This browser has no speech recognition engine. Use Chrome or Edge on desktop, or Android Chrome.';
      return;
    }
    manualStop = false;
    // Continue an unfinished session: keep its original start time.
    if (!finalBuffer.trim()) startedAt = Date.now();
    rec = buildRecognizer();
    try {
      rec.start();
    } catch (e) {
      toast('Could not start the microphone: ' + e.message, 5000);
    }
  }

  function stopListening() {
    manualStop = true;
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (rec) { try { rec.stop(); } catch (e) { /* ignore */ } }
    running = false;
    el.micBtn.classList.remove('recording');
    el.micLabel.textContent = 'Start listening';
    el.live.classList.remove('active');
    stopTicker();
  }

  async function afterStop() {
    // The browser streams interim text that it may never finalise, and stopping
    // the recognizer throws it away. Keep the tail the user actually spoke.
    const tail = pendingInterim.trim();
    if (tail && !finalBuffer.trim().endsWith(tail)) {
      finalBuffer = finalBuffer.trim() ? finalBuffer.trim() + ' ' + tail : tail;
      renderLive();
    }
    pendingInterim = '';
    const text = finalBuffer.trim();
    if (!text) { toast('Nothing captured.', 3000); return; }
    if (el.autoSave.checked) {
      await saveCurrent();
    } else {
      el.saveBtn.disabled = false;
      toast('Session ready to save.', 4000);
    }
  }

  async function saveCurrent() {
    const text = finalBuffer.trim();
    if (!text) return;
    const title = (el.titleInput.value || '').trim() ||
      'Session · ' + new Date().toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
    try {
      const row = await store.create({
        title,
        text,
        lang: el.langSelect.value,
        durationMs: startedAt ? Date.now() - startedAt : 0
      });
      el.titleInput.value = '';
      finalBuffer = '';
      el.finalText.textContent = '';
      el.interimText.textContent = '';
      el.saveBtn.disabled = true;
      el.liveHint.style.display = '';
      el.liveHint.textContent = 'Saved. Press Start listening to record again.';
      await refresh(row && row.id);
      toast('Saved “' + title + '”', 4000);
    } catch (e) {
      toast('Could not save: ' + e.message, 5000);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Dashboard                                                           */
  /* ------------------------------------------------------------------ */
  function visibleRows() {
    const q = el.searchInput.value.trim().toLowerCase();
    let rows = cache.slice();
    if (q) {
      rows = rows.filter((r) =>
        (r.title || '').toLowerCase().includes(q) || (r.text || '').toLowerCase().includes(q));
    }
    rows.sort((a, b) => el.sortSelect.value === 'old'
      ? String(a.createdAt).localeCompare(String(b.createdAt))
      : String(b.createdAt).localeCompare(String(a.createdAt)));
    return rows;
  }

  function renderList(openId) {
    const rows = visibleRows();
    el.list.innerHTML = '';
    el.empty.style.display = cache.length ? 'none' : '';

    const totalWords = cache.reduce((n, r) => n + words(r.text), 0);
    if (!total) {
      el.statLine.textContent = '—';
    } else if (cache.length < total) {
      el.statLine.textContent = 'showing ' + cache.length + ' of ' + total + ' transcripts · ' + totalWords + ' words loaded';
    } else {
      el.statLine.textContent = total + (total === 1 ? ' transcript · ' : ' transcripts · ') + totalWords + ' words total';
    }
    el.moreBtn.hidden = cache.length >= total;

    rows.forEach((row) => {
      const li = document.createElement('li');
      li.className = 'item' + (row.id === openId ? ' open' : '');
      li.dataset.id = row.id;

      const top = document.createElement('div');
      top.className = 'itemTop';
      const title = document.createElement('span');
      title.className = 'itemTitle';
      title.textContent = row.title || 'Untitled';
      const whenEl = document.createElement('span');
      whenEl.className = 'itemWhen';
      whenEl.textContent = when(row.createdAt);
      top.append(title, whenEl);
      li.append(top);

      const body = document.createElement('p');
      body.className = row.id === openId ? 'fullText' : 'snippet';
      const text = row.text || '';
      body.textContent = row.id === openId ? text : (text.length > 180 ? text.slice(0, 180) + '…' : text);
      li.append(body);

      const meta = document.createElement('div');
      meta.className = 'itemMeta';
      meta.textContent = [row.lang || '', words(text) + ' words',
        row.durationMs ? Math.round(row.durationMs / 1000) + 's' : ''].filter(Boolean).join(' · ');
      li.append(meta);

      const actions = document.createElement('div');
      actions.className = 'itemActions';
      actions.append(
        btn(row.id === openId ? 'Close' : 'Open', () => renderList(row.id === openId ? null : row.id)),
        btn('Edit', () => openEditor(row)),
        btn('Copy', () => copyRow(row)),
        btn('Read aloud', () => speak(row.text, row.lang)),
        btn('Download', () => download(row)),
        btn('Delete', () => removeRow(row), 'danger')
      );
      li.append(actions);
      el.list.append(li);
    });
  }

  function btn(label, onClick, extra) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'rowBtn' + (extra ? ' ' + extra : '');
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  }

  async function refresh(openId) {
    try {
      const page = await store.list({ limit: PAGE_SIZE, offset: 0 });
      cache = page.transcripts;
      total = page.total;
      renderList(openId || null);
    } catch (e) {
      toast('Could not load transcripts: ' + e.message, 5000);
    }
  }

  async function loadMore() {
    if (loading) return;
    loading = true;
    el.moreBtn.disabled = true;
    try {
      const page = await store.list({ limit: PAGE_SIZE, offset: cache.length });
      cache = cache.concat(page.transcripts);
      total = page.total;
      renderList();
    } catch (e) {
      toast('Could not load more: ' + e.message, 5000);
    } finally {
      loading = false;
      el.moreBtn.disabled = false;
    }
  }

  async function copyRow(row) {
    try {
      await navigator.clipboard.writeText(row.text || '');
      toast('Copied to clipboard.', 2500);
    } catch (e) {
      toast('Copy blocked by the browser.', 3000);
    }
  }

  function saveBlob(filename, body, type) {
    const blob = new Blob([body], { type: type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  function download(row) {
    const name = ((row.title || 'transcript').replace(/[^\w\-]+/g, '-').slice(0, 60) || 'transcript') + '.txt';
    saveBlob(name, (row.title || 'transcript') + '\n\n' + (row.text || ''), 'text/plain');
  }

  /** Every transcript in one file, paging through the API so it works beyond one page. */
  async function exportAll() {
    try {
      const rows = [];
      const pageSize = 200;
      let pageTotal = 0;
      for (let offset = 0; ; offset += pageSize) {
        const page = await store.list({ limit: pageSize, offset });
        pageTotal = page.total;
        rows.push(...page.transcripts);
        if (rows.length >= pageTotal || page.transcripts.length === 0) break;
      }
      const payload = {
        app: 'EchoScript',
        exportedAt: new Date().toISOString(),
        count: rows.length,
        transcripts: rows
      };
      const stamp = new Date().toISOString().slice(0, 10);
      saveBlob('echoscript-transcripts-' + stamp + '.json', JSON.stringify(payload, null, 2), 'application/json');
      toast('Exported ' + rows.length + ' transcript' + (rows.length === 1 ? '' : 's') + ' as JSON.', 4000);
    } catch (e) {
      toast('Export failed: ' + e.message, 5000);
    }
  }

  function speak(text, lang) {
    if (!('speechSynthesis' in window)) { toast('Speech output is not available in this browser.', 3000); return; }
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text || '');
    u.lang = lang || 'en-IN';
    speechSynthesis.speak(u);
    toast('Reading aloud…', 2500);
  }

  function openEditor(row) {
    editingId = row.id;
    el.editTitle.value = row.title || '';
    el.editText.value = row.text || '';
    if (typeof el.dialog.showModal === 'function') el.dialog.showModal();
    else el.dialog.setAttribute('open', '');
  }

  function closeEditor() {
    editingId = null;
    if (typeof el.dialog.close === 'function') el.dialog.close();
    else el.dialog.removeAttribute('open');
  }

  async function saveEdit() {
    if (!editingId) return;
    const id = editingId;
    const patch = {
      title: el.editTitle.value.trim() || 'Untitled',
      text: el.editText.value.trim()
    };
    if (!patch.text) { toast('Transcript text cannot be empty.', 3000); return; }
    try {
      await store.update(id, patch);
      closeEditor();
      await refresh(id);
      toast('Transcript updated.', 3000);
    } catch (e) {
      toast('Could not update: ' + e.message, 5000);
    }
  }

  async function removeRow(row) {
    const ok = window.confirm('Delete “' + (row.title || 'Untitled') + '”? This cannot be undone.');
    if (!ok) return;
    try {
      await store.remove(row.id);
      await refresh();
      toast('Transcript deleted.', 3000);
    } catch (e) {
      toast('Could not delete: ' + e.message, 5000);
    }
  }

  async function addSample() {
    const sample = {
      title: 'Sample · Hindi + English mix',
      text: 'आज हमने एक real-time speech to text application बनाया है जो Hindi और English दोनों समझता है, ' +
        'aur har transcript database में save हो जाता है. This row is here so you can try edit, copy and delete.',
      lang: 'hi-IN',
      durationMs: 12000
    };
    try {
      const row = await store.create(sample);
      await refresh(row && row.id);
      toast('Sample row added.', 3000);
    } catch (e) {
      toast('Could not add sample: ' + e.message, 5000);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Wiring                                                              */
  /* ------------------------------------------------------------------ */
  el.micBtn.addEventListener('click', () => {
    if (running || el.micBtn.classList.contains('recording')) stopListening();
    else startListening();
  });

  el.saveBtn.addEventListener('click', saveCurrent);

  el.clearBtn.addEventListener('click', () => {
    stopListening();
    finalBuffer = '';
    renderLive();
    el.interimText.textContent = '';
    el.liveHint.style.display = '';
    el.liveHint.textContent = 'Cleared. Press Start listening to record again.';
  });

  el.speakBtn.addEventListener('click', () => speak(finalBuffer, el.langSelect.value));
  el.sampleBtn.addEventListener('click', addSample);
  el.langSelect.addEventListener('change', () => writePrefs({ lang: el.langSelect.value }));
  el.autoSave.addEventListener('change', () => writePrefs({ autoSave: el.autoSave.checked }));
  el.moreBtn.addEventListener('click', loadMore);
  el.exportBtn.addEventListener('click', exportAll);
  el.searchInput.addEventListener('input', () => renderList());
  el.sortSelect.addEventListener('change', () => renderList());
  el.editSave.addEventListener('click', saveEdit);
  el.editCancel.addEventListener('click', closeEditor);
  el.dialog.addEventListener('cancel', (e) => { e.preventDefault(); closeEditor(); });

  /* ------------------------------------------------------------------ */
  /* Boot                                                                */
  /* ------------------------------------------------------------------ */
  (async function boot() {
    renderLive();
    const prefs = readPrefs();
    if (prefs.lang && Array.from(el.langSelect.options).some((o) => o.value === prefs.lang)) {
      el.langSelect.value = prefs.lang;
    }
    if (typeof prefs.autoSave === 'boolean') el.autoSave.checked = prefs.autoSave;
    try {
      const probe = await fetch('api/health', { headers: { accept: 'application/json' } });
      mode = probe.ok ? 'server' : 'local';
    } catch (e) {
      mode = 'local';
    }
    setBadge();
    await refresh();
    if (!SR) {
      el.liveHint.textContent = 'This browser has no speech engine, so live capture is unavailable. Use Chrome or Edge to record; the dashboard still works here.';
    }
  })();
})();
