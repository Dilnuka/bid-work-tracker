/* Bid work tracker – vanilla JS, no build step.
 * Data lives in a private GitHub repository (data/tracker.json). Each engineer signs in with their own
 * GitHub token; every save is a commit through the GitHub Contents API. This code holds no bid data. */
'use strict';
(() => {
  const API = 'https://api.github.com';
  const DATA_PATH = 'data/tracker.json';
  const POLL_MS = 45000, SAVE_DELAY = 1500;
  const DEV = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && new URLSearchParams(location.search).has('dev');

  // ---------- small helpers ----------
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clone = o => JSON.parse(JSON.stringify(o));
  const color = c => (/^#[0-9a-f]{3,8}$/i.test(c || '') ? c : '#9ca3af');
  const cls = s => String(s).replace(/[^A-Za-z]/g, '');
  const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
  const setPath = (o, p, v) => { const ks = p.split('.'); let a = o; ks.slice(0, -1).forEach(k => { if (typeof a[k] !== 'object' || a[k] === null) a[k] = {}; a = a[k]; }); a[ks[ks.length - 1]] = v; };
  const store = {
    get(k) { try { return sessionStorage.getItem(k) ?? localStorage.getItem(k); } catch { return null; } },
    set(k, v, persist) { try { (persist ? localStorage : sessionStorage).setItem(k, v); } catch { /* storage blocked */ } },
    del(k) { try { sessionStorage.removeItem(k); localStorage.removeItem(k); } catch { /* ignore */ } },
  };
  const b64ToUtf8 = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\s/g, '')), c => c.charCodeAt(0)));
  const utf8ToB64 = s => { const b = new TextEncoder().encode(s); let out = ''; for (let i = 0; i < b.length; i += 0x8000) out += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(out); };
  const ago = iso => {
    if (!iso) return '';
    const s = (Date.now() - new Date(iso).getTime()) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  };
  const fmtDate = iso => (iso ? new Date(iso).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

  // ---------- app state ----------
  const S = {
    repo: '', token: '', user: null, canPush: false,
    doc: null, sha: '', pending: new Map(), // id -> Set of field paths changed locally
    sync: 'idle', syncMsg: '', saving: false, saveTimer: 0, lastSaved: '',
    view: 'overview', openId: null, commits: null,
    f: { q: '', ws: 'all', owner: 'all', pri: 'all', open: true, crit: false, over: false, group: 'ws', showNA: false },
  };
  try { Object.assign(S.f, JSON.parse(localStorage.getItem('bwt.filters') || '{}')); } catch { /* ignore */ }
  const saveFilters = () => { try { localStorage.setItem('bwt.filters', JSON.stringify(S.f)); } catch { /* ignore */ } };

  // ---------- backends ----------
  class GitHubError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
  async function gh(path, opts = {}) {
    const res = await fetch(API + path, {
      cache: 'no-store', ...opts,
      headers: { Authorization: `Bearer ${S.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
    });
    if (!res.ok) {
      let msg = res.statusText; try { msg = (await res.json()).message || msg; } catch { /* ignore */ }
      throw new GitHubError(res.status, msg);
    }
    return res.status === 204 ? null : res.json();
  }
  const githubBackend = {
    async user() { return gh('/user'); },
    async repoInfo() { return gh(`/repos/${S.repo}`); },
    async load() { const j = await gh(`/repos/${S.repo}/contents/${DATA_PATH}`); return { doc: JSON.parse(b64ToUtf8(j.content)), sha: j.sha }; },
    async put(doc, sha, message) {
      const j = await gh(`/repos/${S.repo}/contents/${DATA_PATH}`, { method: 'PUT', body: JSON.stringify({ message, sha, content: utf8ToB64(JSON.stringify(doc, null, 1) + '\n') }) });
      return { sha: j.content.sha, commit: j.commit };
    },
    async commits() { return gh(`/repos/${S.repo}/commits?path=${encodeURIComponent(DATA_PATH)}&per_page=30`); },
    historyUrl() { return `https://github.com/${S.repo}/commits/HEAD/${DATA_PATH}`; },
  };
  // Local development only (localhost + ?dev): loads ./dev-data.json, keeps saves in memory.
  const devBackend = {
    _doc: null, _n: 1, _log: [],
    async user() { return { login: 'dev-user', avatar_url: '', name: 'Local developer' }; },
    async repoInfo() { return { permissions: { push: true } }; },
    async load() { if (!this._doc) { const r = await fetch('dev-data.json', { cache: 'no-store' }); if (!r.ok) throw new GitHubError(404, 'dev-data.json not found'); this._doc = await r.json(); } return { doc: clone(this._doc), sha: 'dev' + this._n }; },
    async put(doc, sha, message) { if (sha !== 'dev' + this._n) throw new GitHubError(409, 'conflict'); this._doc = clone(doc); this._n++; this._log.unshift({ sha: 'dev' + this._n, commit: { message, author: { date: new Date().toISOString() } }, author: { login: 'dev-user' }, html_url: '#' }); return { sha: 'dev' + this._n, commit: {} }; },
    async commits() { return this._log; },
    historyUrl() { return '#'; },
  };
  // Share-link mode (#api=https://NAME.workers.dev&key=SECRET): no login. A Cloudflare Worker holds the
  // GitHub token; the long key in the link is what grants access, like an "anyone with the link" document.
  const LINK = (() => {
    const h = new URLSearchParams(location.hash.slice(1)), api = (h.get('api') || '').replace(/\/+$/, ''), key = h.get('key') || '';
    const localOk = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(api); // local testing only
    return (/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.workers\.dev$/i.test(api) || localOk) && key.length >= 16 ? { api, key } : null;
  })();
  const linkBackend = {
    async call(p, init = {}) {
      const res = await fetch(LINK.api + p, { cache: 'no-store', ...init, headers: { 'X-Link-Key': LINK.key, ...(init.body ? { 'Content-Type': 'application/json' } : {}) } });
      let body = null; try { body = await res.json(); } catch { /* empty */ }
      if (!res.ok) throw new GitHubError(res.status, (body && body.message) || res.statusText);
      return body;
    },
    async user() { return { login: S.name, avatar_url: '' }; },
    async repoInfo() { return { permissions: { push: true } }; },
    async load() { const j = await this.call('/data'); return { doc: JSON.parse(b64ToUtf8(j.content)), sha: j.sha }; },
    async put(doc, sha, message) { const j = await this.call('/data', { method: 'PUT', body: JSON.stringify({ message, sha, name: S.name, content: utf8ToB64(JSON.stringify(doc, null, 1) + '\n') }) }); return { sha: j.sha }; },
    async commits() { const l = await this.call('/commits'); return l.map(c => ({ commit: { message: String(c.message).replace(/\n\nEdited by [^\n]* via share link$/, ''), author: { name: c.name, date: c.date } }, author: {}, html_url: '' })); },
    historyUrl() { return ''; },
  };
  const backend = DEV ? devBackend : LINK ? linkBackend : githubBackend;
  const hashBase = () => (LINK ? `api=${encodeURIComponent(LINK.api)}&key=${encodeURIComponent(LINK.key)}` : `repo=${S.repo}`);

  // ---------- derived data ----------
  const D = () => S.doc;
  const wsMap = () => Object.fromEntries(D().workstreams.map(w => [w.key, w]));
  const cpMap = () => Object.fromEntries(D().checkpoints.map(c => [c.key, c]));
  const PRI = { Critical: 0, High: 1, Medium: 2, Low: 3 };
  const isClosed = t => t.status === 'Done' || t.status === 'N/A';
  const isOver = t => { const c = cpMap()[t.due]; return !isClosed(t) && c && c.at && Date.now() > new Date(c.at).getTime(); };
  const inScope = t => t.ws !== 'F';
  const owners = () => [...new Set(D().tasks.map(t => t.owner).filter(Boolean))].sort();
  const decPending = () => D().tasks.filter(t => t.decision && t.decision.needed && !isClosed(t));
  const cpIndex = k => D().checkpoints.findIndex(c => c.key === k);
  const sortTasks = ts => ts.slice().sort((a, b) => (cpIndex(a.due) - cpIndex(b.due)) || (PRI[a.priority] - PRI[b.priority]) || a.id.localeCompare(b.id, undefined, { numeric: true }));
  function match(t) {
    const f = S.f, q = f.q.trim().toLowerCase();
    if (f.ws !== 'all' && t.ws !== f.ws) return false;
    if (f.owner !== 'all' && t.owner !== f.owner) return false;
    if (f.pri !== 'all' && t.priority !== f.pri) return false;
    if (f.open && isClosed(t)) return false;
    if (f.crit && t.priority !== 'Critical') return false;
    if (f.over && !isOver(t)) return false;
    if (q && ![t.id, t.title, t.details, t.approach, t.owner, t.notes, t.source, t.decision && t.decision.recommended, t.decision && t.decision.taken].join(' ').toLowerCase().includes(q)) return false;
    return true;
  }

  // ---------- editing and saving ----------
  function edit(id, field, value) {
    if (!S.canPush) return;
    const t = D().tasks.find(x => x.id === id); if (!t) return;
    if (getPath(t, field) === value) return;
    setPath(t, field, value);
    if (!S.pending.has(id)) S.pending.set(id, new Set());
    S.pending.get(id).add(field);
    scheduleSave();
  }
  function scheduleSave(delay = SAVE_DELAY) {
    clearTimeout(S.saveTimer);
    setSync('pending');
    S.saveTimer = setTimeout(save, delay);
  }
  function describe(snapshot, doc) {
    const parts = [];
    for (const [id, fields] of snapshot) {
      const t = doc.tasks.find(x => x.id === id);
      if (fields.has('__new')) { parts.push(`${id}: added "${t ? t.title : ''}"`); continue; }
      const f = [...fields];
      if (f.includes('status') && t) parts.push(`${id}: status → ${t.status}`);
      const rest = f.filter(x => x !== 'status').map(x => x.replace('decision.', 'decision '));
      if (rest.length) parts.push(`${id}: ${rest.join(', ')}`);
    }
    if (parts.length === 1) return parts[0];
    const head = snapshot.size === 1 ? parts.join('; ') : `Update ${snapshot.size} tasks`;
    return snapshot.size === 1 ? head : `${head}\n\n${parts.join('\n')}`;
  }
  // Re-apply local (unsaved) field edits on top of a newer server document.
  function rebase(remote, pendingMap, local) {
    const out = clone(remote);
    for (const [id, fields] of pendingMap) {
      const mine = local.tasks.find(x => x.id === id); if (!mine) continue;
      let r = out.tasks.find(x => x.id === id);
      if (fields.has('__new')) {
        if (r) { // id taken by someone else meanwhile: renumber ours
          const n = Math.max(0, ...out.tasks.filter(x => x.ws === mine.ws).map(x => parseInt(x.id.slice(1), 10) || 0)) + 1;
          const newId = mine.ws + n;
          pendingMap.delete(id); pendingMap.set(newId, fields);
          if (S.openId === id) S.openId = newId;
          mine.id = newId;
        }
        out.tasks.push(clone(mine)); continue;
      }
      if (!r) continue;
      for (const f of fields) setPath(r, f, clone(getPath(mine, f) ?? ''));
    }
    return out;
  }
  async function save() {
    if (S.saving) { S.again = true; return; }
    if (!S.pending.size) { setSync('saved'); return; }
    S.saving = true; S.again = false; setSync('saving');
    const snapshot = new Map([...S.pending].map(([k, v]) => [k, new Set(v)]));
    S.pending.clear();
    const stamp = new Date().toISOString(), who = S.user ? S.user.login : '';
    try {
      let done = false;
      for (let attempt = 0; attempt < 4 && !done; attempt++) {
        const { doc: remote, sha } = await backend.load();
        const merged = rebase(remote, snapshot, S.doc);
        for (const id of snapshot.keys()) { const t = merged.tasks.find(x => x.id === id); if (t) { t.updatedBy = who; t.updatedAt = stamp; } }
        try {
          const r = await backend.put(merged, sha, describe(snapshot, merged));
          S.sha = r.sha;
          // keep edits made while this save was in flight
          S.doc = rebase(merged, S.pending, S.doc);
          done = true;
        } catch (e) {
          if (!(e instanceof GitHubError) || ![409, 422].includes(e.status)) throw e;
        }
      }
      if (!done) throw new Error('The file kept changing; try again.');
      S.lastSaved = stamp; S.commits = null;
      setSync('saved'); render({ drawer: !$('#drawer-host').contains(document.activeElement) });
    } catch (e) {
      for (const [id, f] of snapshot) { if (!S.pending.has(id)) S.pending.set(id, new Set()); f.forEach(x => S.pending.get(id).add(x)); }
      setSync('error', e.status === 401 ? 'Token expired or revoked: sign in again.' : e.status === 403 || e.status === 404 ? 'Your token cannot write to this repository.' : `Not saved: ${e.message}`);
      toast(S.syncMsg, 'Retry', () => save());
    } finally {
      S.saving = false;
      if (S.again || S.pending.size) { if (S.sync !== 'error') scheduleSave(400); }
    }
  }
  async function poll() {
    if (document.hidden || S.saving || !S.doc) return;
    try {
      const { doc, sha } = await backend.load();
      if (sha === S.sha) return;
      S.doc = rebase(doc, S.pending, S.doc); S.sha = sha; S.commits = null;
      render({ drawer: !$('#drawer-host').contains(document.activeElement) }); toast('Tracker updated with changes from your team.');
    } catch { /* offline or rate-limited: try again next round */ }
  }

  function setSync(state, msg = '') { S.sync = state; S.syncMsg = msg; $$('[data-sync]').forEach(el => { el.outerHTML = syncHtml(); }); }
  function syncHtml() {
    if (!S.canPush) return '<span class="sync ro" data-sync><i></i>View only</span>';
    const label = { idle: 'All changes saved', saved: S.lastSaved ? `Saved ${ago(S.lastSaved)}` : 'All changes saved', pending: 'Unsaved changes…', saving: 'Saving…', error: S.syncMsg || 'Not saved' }[S.sync];
    return `<span class="sync ${S.sync}" data-sync title="${esc(S.syncMsg)}" role="status"><i></i>${esc(label)}</span>`;
  }
  function toast(msg, action, fn) {
    const el = document.createElement('div'); el.className = 'toast';
    el.innerHTML = `<span>${esc(msg)}</span>${action ? `<button>${esc(action)}</button>` : ''}`;
    if (action) el.querySelector('button').onclick = () => { el.remove(); fn(); };
    $('#toasts').append(el); setTimeout(() => el.remove(), action ? 9000 : 4000);
  }

  // ---------- sign in ----------
  function repoFromHash() { const m = location.hash.match(/repo=([\w.-]+\/[\w.-]+)/); return m ? m[1] : ''; }
  function signInView(err = '') {
    const repo = repoFromHash() || store.get('bwt.repo') || '';
    $('#root').innerHTML = `<div class="auth"><form class="auth-card" id="signin" novalidate>
      <div class="brand"><span class="logo">${checkSvg()}</span>Bid work tracker</div>
      <div><h1>Sign in to the team tracker</h1><p class="mut" style="margin:6px 0 0">The task list lives in a private GitHub repository. Use your own GitHub token; every change you make is saved as a commit under your name.</p></div>
      ${err ? `<div class="alert" role="alert">${esc(err)}</div>` : ''}
      <label class="field">Data repository (owner/name)<input type="text" name="repo" value="${esc(repo)}" placeholder="owner/repository" autocomplete="off" spellcheck="false" required></label>
      <label class="field">GitHub personal access token<input type="password" name="token" placeholder="ghp_… or github_pat_…" autocomplete="off" spellcheck="false" required></label>
      <label class="check"><input type="checkbox" name="remember"> Remember on this device (otherwise only until you close this tab)</label>
      <button class="btn primary" type="submit">Sign in</button>
      <details><summary>How to get access</summary><ol>
        <li>Ask the repository owner to add your GitHub account as a collaborator, then accept the email invitation.</li>
        <li>Create a token: <a href="https://github.com/settings/tokens/new?scopes=repo&description=Bid%20work%20tracker" target="_blank" rel="noopener">classic token with the <b>repo</b> scope</a>, expiry 30 days. Repository owners can use a <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">fine-grained token</a> limited to this repository with Contents: read and write.</li>
        <li>Paste it above. It is kept in your browser and sent only to api.github.com. Revoke it when the bid is over.</li>
      </ol></details>
    </form></div>`;
    $('#signin').addEventListener('submit', async e => {
      e.preventDefault();
      const fd = new FormData(e.target), r = String(fd.get('repo')).trim(), t = String(fd.get('token')).trim();
      if (!/^[\w.-]+\/[\w.-]+$/.test(r)) return signInView('Enter the repository as owner/name.');
      if (!t) return signInView('Paste your token.');
      store.set('bwt.repo', r, true); store.set('bwt.token', t, !!fd.get('remember'));
      S.repo = r; S.token = t; start();
    });
  }
  // Link mode: no login, just a display name so the history shows who changed what.
  function nameView(changing = false) {
    $('#root').innerHTML = `<div class="auth"><form class="auth-card" id="nameform">
      <div class="brand"><span class="logo">${checkSvg()}</span>Bid work tracker</div>
      <div><h1>${changing ? 'Change your name' : 'Welcome to the team tracker'}</h1><p class="mut" style="margin:6px 0 0">No login needed. Enter your name once; it is shown next to the changes you make. Anyone with this link can view and edit, so do not forward it outside the team.</p></div>
      <label class="field">Your name<input type="text" name="name" value="${esc(S.name || '')}" maxlength="60" autocomplete="name" required></label>
      <button class="btn primary" type="submit">Open the tracker</button></form></div>`;
    const inp = $('#nameform input'); inp.focus();
    $('#nameform').addEventListener('submit', e => {
      e.preventDefault(); const n = inp.value.replace(/[<>\r\n]/g, '').trim().slice(0, 60);
      if (!n) { inp.focus(); return; }
      S.name = n; store.set('bwt.name', n, true); start();
    });
  }
  function messageView(title, text) {
    $('#root').innerHTML = `<div class="auth"><div class="auth-card"><div class="brand"><span class="logo">${checkSvg()}</span>Bid work tracker</div><h1>${esc(title)}</h1><p class="mut" style="margin:0">${esc(text)}</p><button class="btn" id="retry">Try again</button></div></div>`;
    $('#retry').onclick = () => start();
  }
  const initials = n => String(n || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('');
  function signOut() { store.del('bwt.token'); S.token = ''; S.doc = null; clearInterval(S.pollTimer); closeDrawer(); signInView(); }

  async function start() {
    $('#root').innerHTML = '<p class="boot">Loading the tracker…</p>';
    try {
      S.user = await backend.user();
      const info = await backend.repoInfo();
      S.canPush = !!(info.permissions && info.permissions.push);
      const { doc, sha } = await backend.load();
      if (!doc || !Array.isArray(doc.tasks)) throw new Error('data/tracker.json has an unexpected format.');
      S.doc = doc; S.sha = sha;
      if (!location.hash.includes('repo=') && !DEV && !LINK) history.replaceState(null, '', `#repo=${S.repo}`);
      const v = (location.hash.match(/view=(\w+)/) || [])[1]; if (v) S.view = v;
      render();
      clearInterval(S.pollTimer); S.pollTimer = setInterval(poll, POLL_MS);
    } catch (e) {
      const msg = e.status === 401 ? 'GitHub did not accept this token. Check it has not expired.'
        : e.status === 404 ? `Cannot open ${S.repo}/${DATA_PATH}. Check the repository name and that your account has been added as a collaborator (and the token has the repo scope).`
          : e.status === 403 ? 'GitHub refused the request (rate limit or token permissions).' : `Could not load the tracker: ${e.message}`;
      if (LINK) {
        return messageView(e.status === 401 ? 'This link no longer works' : 'Could not load the tracker',
          e.status === 401 ? 'The access key in this link is wrong or has been changed. Ask the tracker owner for the current link.' : `The tracker service did not respond (${e.message}). Check your connection and try again.`);
      }
      if (!DEV) store.del('bwt.token');
      signInView(msg);
    }
  }

  // ---------- rendering ----------
  const checkSvg = () => '<svg width="16" height="16" viewBox="0 0 32 32" aria-hidden="true"><path d="M8 16.5l5 5L24 10.5" stroke="white" stroke-width="3.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const VIEWS = [['overview', 'Overview'], ['board', 'Board'], ['list', 'List'], ['decisions', 'Decisions'], ['reference', 'Reference'], ['activity', 'Activity']];
  function countdown() {
    const ms = new Date(D().project.deadline).getTime() - Date.now();
    if (!(ms > 0)) return { big: 'Deadline passed', cls: 'danger' };
    const h = Math.floor(ms / 36e5), d = Math.floor(h / 24);
    return { big: d ? `${d} d ${h % 24} h` : `${h} h ${Math.floor(ms / 6e4) % 60} min`, cls: h < 24 ? 'danger' : h < 48 ? 'warn' : '' };
  }
  function render(opts = {}) {
    if (!S.doc) return;
    const p = D().project, cd = countdown(), act = document.activeElement, focusId = act && act.id;
    const open = D().tasks.filter(t => inScope(t) && !isClosed(t)).length;
    $('#root').innerHTML = `
      <header class="topbar"><div class="topbar-row">
        <span class="logo" aria-hidden="true">${checkSvg()}</span>
        <div class="proj"><b>${esc(p.name)}</b><span>${esc(p.subtitle || '')}</span></div>
        <span class="spacer"></span>
        <span class="chip ${cd.cls}" title="${esc(p.deadlineNote || '')}">⏱ ${esc(cd.big)} to deadline</span>
        ${syncHtml()}
        ${S.canPush ? '<button class="btn primary" id="new-task" title="New task (N)">+ New task</button>' : ''}
        ${LINK || DEV ? `<button class="btn ghost" id="signout" title="Change your name">${esc(S.name || (S.user && S.user.login) || '')}<span class="avatar initials">${esc(initials(S.name || (S.user && S.user.login)))}</span></button>`
          : `<button class="btn ghost icon-btn" id="signout" title="Sign out ${esc(S.user ? S.user.login : '')}">${S.user && S.user.avatar_url ? `<img class="avatar" src="${esc(S.user.avatar_url)}" alt="">` : '⎋'}<span class="sr">Sign out</span></button>`}
      </div>
      <nav class="tabs" aria-label="Views">${VIEWS.map(([k, l]) => `<a href="#${esc(hashBase())}&view=${k}" data-view="${k}" ${S.view === k ? 'aria-current="page"' : ''}>${l}${k === 'decisions' ? `<span class="count">${decPending().length}</span>` : k === 'list' ? `<span class="count">${open}</span>` : ''}</a>`).join('')}</nav></header>
      <main id="main">${({ overview: overviewView, board: boardView, list: listView, decisions: decisionsView, reference: referenceView, activity: activityView }[S.view] || overviewView)()}</main>`;
    if (S.view === 'overview') drawMetro();
    if (S.view === 'activity' && !S.commits) loadActivity();
    if (focusId) { const el = document.getElementById(focusId); if (el) { el.focus(); if (el.setSelectionRange && el.type === 'search') el.setSelectionRange(el.value.length, el.value.length); } }
    if (S.openId && opts.drawer !== false) renderDrawer();
  }

  function pill(t, kind) {
    if (kind === 'pri') return `<span class="pill pri pri-${cls(t.priority)}">${esc(t.priority)}</span>`;
    if (kind === 'st') return `<span class="pill st-${cls(t.status)}">${esc(t.status)}</span>`;
    if (kind === 'due') { const c = cpMap()[t.due]; return `<span class="pill ${isOver(t) ? 'due-over' : ''}" title="${esc(c ? c.label : t.due)}">${isOver(t) ? 'Overdue · ' : ''}${esc(c ? c.short : t.due)}</span>`; }
    if (kind === 'dec') return t.decision && t.decision.needed && !isClosed(t) ? '<span class="pill dec-pill">Decision</span>' : '';
    return '';
  }
  const tline = t => `<button class="tline" data-open="${esc(t.id)}"><span class="dot" style="background:${color(wsMap()[t.ws] && wsMap()[t.ws].color)}"></span><span><span class="tid">${esc(t.id)}</span> ${esc(t.title)}<br><span class="mut small">${esc(t.owner)}</span></span><span>${pill(t, 'pri')} ${pill(t, 'due')}</span></button>`;

  function overviewView() {
    const ts = D().tasks.filter(inScope), open = ts.filter(t => !isClosed(t));
    const crit = open.filter(t => t.priority === 'Critical'), blocked = open.filter(t => t.status === 'Blocked'), over = open.filter(isOver), dec = decPending();
    const done = ts.filter(isClosed).length, pct = ts.length ? Math.round(100 * done / ts.length) : 0, cd = countdown(), p = D().project;
    const nextCp = D().checkpoints.find(c => c.at && new Date(c.at).getTime() > Date.now());
    const attention = sortTasks(open.filter(t => t.status === 'Blocked' || isOver(t) || (t.priority === 'Critical' && nextCp && t.due === nextCp.key))).slice(0, 10);
    const wsRows = D().workstreams.filter(w => w.key !== 'F').map(w => {
      const all = ts.filter(t => t.ws === w.key), cl = all.filter(isClosed).length, prog = all.filter(t => t.status === 'In progress').length, oc = all.filter(t => !isClosed(t) && t.priority === 'Critical').length;
      return `<div class="ws-row" role="button" tabindex="0" data-ws="${esc(w.key)}"><span class="ws-name"><span class="dot" style="background:${color(w.color)}"></span>${esc(w.name)}</span>
        <span class="progress" title="${cl} done, ${prog} in progress of ${all.length}"><i style="width:${all.length ? 100 * cl / all.length : 0}%;background:var(--ok)"></i><i style="width:${all.length ? 100 * prog / all.length : 0}%;background:var(--accent)"></i></span>
        <span class="num">${cl}/${all.length}</span><span class="num" style="color:${oc ? 'var(--crit)' : 'var(--mut)'}">${oc} crit</span></div>`;
    }).join('');
    return `<section class="grid">
      <div class="card hero"><div><h1>${esc(open.length)} tasks open, ${esc(crit.length)} critical</h1><p>${esc(p.bidder || '')}. ${esc(p.deadlineNote || '')}</p>
        <div class="progress" style="margin-top:12px;max-width:520px" title="${pct}% done"><i style="width:${pct}%;background:var(--ok)"></i></div><p class="small">${pct}% of ${ts.length} pre-submission tasks closed</p></div>
        <div class="countdown"><span class="mut small">Time to deadline</span><b style="color:${cd.cls === 'danger' ? 'var(--crit)' : 'inherit'}">${esc(cd.big)}</b><span class="mut small">${esc(fmtDate(p.deadline))}</span></div></div>
      <div class="grid kpis">
        ${kpi('Open tasks', open.length, '', 'list', { open: true })}
        ${kpi('Critical and open', crit.length, crit.length ? 'crit' : '', 'list', { open: true, crit: true })}
        ${kpi('Overdue', over.length, over.length ? 'crit' : '', 'list', { open: true, over: true })}
        ${kpi('Blocked', blocked.length, blocked.length ? 'warn' : '', 'board', {})}
        ${kpi('Decisions pending', dec.length, dec.length ? 'warn' : '', 'decisions', {})}
      </div>
      <div class="card"><div class="card-head"><h2>Checkpoint map</h2><span class="mut small">Open tasks per workstream at each checkpoint · filled = all closed</span></div><div class="card-pad"><div class="fig"><svg id="metro" role="img" aria-label="Open tasks per workstream at each checkpoint"></svg></div></div></div>
      <div class="grid two">
        <div class="card"><div class="card-head"><h2>Needs attention</h2><span class="mut small">Blocked, overdue, or critical and due at the next checkpoint${nextCp ? ` (${esc(nextCp.short)})` : ''}</span></div>${attention.length ? attention.map(tline).join('') : '<p class="empty">Nothing needs attention right now.</p>'}</div>
        <div class="card"><div class="card-head"><h2>Workstreams</h2><span class="mut small">Done / total</span></div>${wsRows}</div>
      </div>
      ${dec.length ? `<div class="card"><div class="card-head"><h2>Decisions pending</h2><a href="#${esc(hashBase())}&view=decisions" data-view="decisions">Open decisions</a></div>${sortTasks(dec).slice(0, 6).map(tline).join('')}</div>` : ''}
    </section>`;
  }
  const kpi = (label, n, c, view, f) => `<button class="kpi ${c}" data-kpi='${esc(JSON.stringify({ view, f }))}'><b>${esc(n)}</b><span>${esc(label)}</span></button>`;

  function drawMetro() {
    const s = $('#metro'); if (!s) return;
    const W = s.clientWidth, H = s.clientHeight; if (!W) return;
    const lanes = D().workstreams.filter(w => w.key !== 'F'), cps = D().checkpoints.filter(c => c.key !== 'after');
    const stK = cps.slice(0, -1).map(c => c.key), last = cps[cps.length - 1];
    if (W < 620) {
      const xs = cps.map((_, i) => 30 + i * (W - 60) / (cps.length - 1)), cy = H / 2;
      let g = `<line x1="${xs[0]}" y1="${cy}" x2="${xs[xs.length - 1]}" y2="${cy}" stroke="currentColor" stroke-width="8" stroke-linecap="round" style="color:var(--ink)"/>`;
      cps.forEach((c, i) => {
        const op = D().tasks.filter(t => inScope(t) && t.due === c.key && !isClosed(t)).length;
        g += `<circle cx="${xs[i]}" cy="${cy}" r="18" style="fill:${op ? 'var(--panel)' : 'var(--ink)'};stroke:var(--ink)" stroke-width="4"/><text x="${xs[i]}" y="${cy + 5}" text-anchor="middle" font-size="14" font-weight="700" style="fill:${op ? 'var(--ink)' : 'var(--panel)'}">${op || '✓'}</text><text x="${xs[i]}" y="${cy - 32}" text-anchor="${i === 0 ? 'start' : i === cps.length - 1 ? 'end' : 'middle'}" font-size="12" font-weight="600" style="fill:var(--ink)">${esc(c.short)}</text>`;
      });
      s.innerHTML = g; return;
    }
    const lw = Math.min(210, W * 0.24), top = 44, gap = Math.min(32, (H - top - 16) / lanes.length), cy = top + gap * (lanes.length - 1) / 2, xe = W - 80;
    const xs = stK.map((_, i) => lw + 40 + (xe - lw - 170) * (stK.length > 1 ? i / (stK.length - 1) : 0) * 0.9);
    let g = [...stK, last.key].map((k, i) => { const x = i < stK.length ? xs[i] : xe; return `<line x1="${x}" y1="${top - 12}" x2="${x}" y2="${H - 4}" style="stroke:var(--line)"/><text x="${x}" y="${top - 22}" text-anchor="middle" font-size="12" font-weight="600" style="fill:var(--ink-2)">${esc(cpMap()[k].short)}</text>`; }).join('');
    lanes.forEach((w, i) => { const y = top + i * gap, dy = Math.abs(cy - y), bx = xe - dy - 24; g += `<path class="metro-line" d="M${lw} ${y} H${bx} L${bx + dy} ${cy} H${xe}" fill="none" style="stroke:${color(w.color)}" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/><text x="${lw - 12}" y="${y + 4}" text-anchor="end" font-size="12.5" font-weight="500" style="fill:var(--ink)">${esc(w.name)}</text>`; });
    lanes.forEach((w, i) => {
      const y = top + i * gap;
      stK.forEach((k, j) => {
        const ts = D().tasks.filter(t => t.ws === w.key && t.due === k); if (!ts.length) return;
        const op = ts.filter(t => !isClosed(t)).length, c = color(w.color);
        g += `<g class="station" data-ws="${esc(w.key)}" data-cp="${esc(k)}" style="cursor:pointer"><title>${esc(w.name)} · ${esc(cpMap()[k].label)}: ${op} open of ${ts.length}</title><circle cx="${xs[j]}" cy="${y}" r="11" style="fill:${op ? 'var(--panel)' : c};stroke:${c}" stroke-width="3.5"/><text x="${xs[j]}" y="${y + 4}" text-anchor="middle" font-size="11.5" font-weight="700" style="fill:${op ? 'var(--ink)' : '#fff'}">${op || '✓'}</text></g>`;
      });
    });
    const fin = D().tasks.filter(t => t.due === last.key && !isClosed(t)).length;
    g += `<rect x="${xe - 15}" y="${cy - 24}" width="30" height="48" rx="15" style="fill:var(--panel);stroke:var(--ink)" stroke-width="4"/><text x="${xe}" y="${cy + 5}" text-anchor="middle" font-size="13" font-weight="700" style="fill:var(--ink)">${fin || '✓'}</text><text x="${xe + 22}" y="${cy - 4}" font-size="12.5" font-weight="700" style="fill:var(--ink)">Submit</text><text x="${xe + 22}" y="${cy + 12}" font-size="11.5" style="fill:var(--mut)">${esc(last.short)}</text>`;
    s.innerHTML = g;
  }

  function filtersBar(extra = '', board = false) {
    const f = S.f, ts = D().tasks.filter(match).length;
    return `<div class="filters" role="search">
      <div class="search"><input type="search" id="f-q" placeholder="Search tasks  ( / )" value="${esc(f.q)}" aria-label="Search tasks"></div>
      <select id="f-ws" aria-label="Workstream"><option value="all">All workstreams</option>${D().workstreams.map(w => `<option value="${esc(w.key)}" ${f.ws === w.key ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select>
      <select id="f-owner" aria-label="Owner"><option value="all">All owners</option>${owners().map(o => `<option ${f.owner === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>
      <select id="f-pri" aria-label="Priority"><option value="all">All priorities</option>${D().priorities.map(o => `<option ${f.pri === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>
      ${board ? '' : `<button class="toggle" data-toggle="open" aria-pressed="${f.open}">Open only</button>`}
      <button class="toggle" data-toggle="crit" aria-pressed="${f.crit}">Critical</button>
      <button class="toggle" data-toggle="over" aria-pressed="${f.over}">Overdue</button>
      ${extra}
      <button class="btn ghost" id="f-clear">Clear</button>
      <span class="result-count">${ts} task${ts === 1 ? '' : 's'}</span>
    </div>`;
  }

  function boardView() {
    const sts = D().statuses.filter(s => s !== 'N/A' || S.f.showNA);
    const keepOpen = S.f.open; S.f.open = false;
    const shown = D().tasks.filter(match);
    const bar = filtersBar(`<button class="toggle" data-toggle="showNA" aria-pressed="${S.f.showNA}">Show N/A</button>`, true);
    S.f.open = keepOpen;
    return `<div class="page-head"><div><h1>Board</h1><p>Drag a card to another column to change its status, or select it to edit. Done tasks stay visible so the team can see progress.</p></div></div>
      ${bar}
      <div class="board" style="--cols:${sts.length}">${sts.map(st => {
        const col = sortTasks(shown.filter(t => t.status === st));
        return `<section class="col" data-status="${esc(st)}" aria-label="${esc(st)}"><div class="col-head"><span class="pill st-${cls(st)}">${esc(st)}</span><span class="count">${col.length}</span></div>
          ${col.map(t => `<button class="tcard" draggable="${S.canPush}" data-open="${esc(t.id)}" style="--c:${color(wsMap()[t.ws] && wsMap()[t.ws].color)}"><span class="t"><span class="tid">${esc(t.id)}</span> ${esc(t.title)}</span><span class="meta">${pill(t, 'pri')}${pill(t, 'due')}${pill(t, 'dec')}<span>${esc(t.owner)}</span></span></button>`).join('') || '<p class="empty small">No tasks</p>'}</section>`;
      }).join('')}</div>`;
  }

  function listView() {
    const g = S.f.group, ts = sortTasks(D().tasks.filter(match));
    const keyOf = { ws: t => t.ws, due: t => t.due, owner: t => t.owner, status: t => t.status }[g] || (t => t.ws);
    const order = g === 'ws' ? D().workstreams.map(w => w.key) : g === 'due' ? D().checkpoints.map(c => c.key) : g === 'status' ? D().statuses : owners();
    const label = k => g === 'ws' ? (wsMap()[k] || {}).name : g === 'due' ? (cpMap()[k] || {}).label : k;
    const groups = order.map(k => [k, ts.filter(t => keyOf(t) === k)]).filter(x => x[1].length);
    const rows = groups.map(([k, list]) => `<tr class="grp"><td colspan="7">${g === 'ws' ? `<span class="dot" style="background:${color((wsMap()[k] || {}).color)}"></span> ` : ''}${esc(label(k))} <span class="mut small">· ${list.length}</span></td></tr>` + list.map(t => `
      <tr class="row" data-open="${esc(t.id)}" tabindex="0">
        <td class="tid">${esc(t.id)}</td>
        <td class="title"><span class="t">${esc(t.title)}</span> ${pill(t, 'dec')}<div class="mut small">${esc((t.approach || '').slice(0, 140))}${(t.approach || '').length > 140 ? '…' : ''}</div></td>
        <td class="hide-sm">${esc(t.owner)}</td><td>${pill(t, 'pri')}</td><td>${pill(t, 'due')}</td>
        <td><select data-inline="${esc(t.id)}" aria-label="Status of ${esc(t.id)}" ${S.canPush ? '' : 'disabled'}>${D().statuses.map(s => `<option ${s === t.status ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></td>
        <td class="hide-sm mut small" title="${esc(t.updatedAt ? fmtDate(t.updatedAt) : '')}">${t.updatedBy ? `${esc(t.updatedBy)}<br>${esc(ago(t.updatedAt))}` : ''}</td>
      </tr>`).join('')).join('');
    return `<div class="page-head"><div><h1>All tasks</h1><p>Each task carries what is needed and the approach to close it. Select a row for the full detail and to edit.</p></div><span class="spacer"></span><button class="btn" id="export-csv">Export CSV</button><button class="btn" id="copy-tsv">Copy for Excel</button></div>
      ${filtersBar(`<select id="f-group" aria-label="Group by">${[['ws', 'Group: workstream'], ['due', 'Group: checkpoint'], ['owner', 'Group: owner'], ['status', 'Group: status']].map(([k, l]) => `<option value="${k}" ${g === k ? 'selected' : ''}>${l}</option>`).join('')}</select>`)}
      <div class="card table-wrap">${ts.length ? `<table class="stack"><thead><tr><th>ID</th><th>Task</th><th class="hide-sm">Owner</th><th>Priority</th><th>Due</th><th>Status</th><th class="hide-sm">Updated</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="empty">No tasks match these filters. <button class="btn ghost" id="f-clear2">Clear filters</button></p>'}</div>`;
  }

  function decisionsView() {
    const all = sortTasks(D().tasks.filter(t => t.decision && t.decision.needed));
    const pend = all.filter(t => !isClosed(t)), done = all.filter(isClosed);
    const card = t => `<div class="card dec-card"><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><span class="dot" style="background:${color((wsMap()[t.ws] || {}).color)}"></span><span class="tid">${esc(t.id)}</span>${pill(t, 'pri')}${pill(t, 'due')}${pill(t, 'st')}</div>
      <h3 style="font-size:15px">${esc(t.title)}</h3>
      <div class="rec"><b>Recommended:</b> ${esc(t.decision.recommended || '—')}</div>
      <label class="field">Decision taken<textarea id="dec-${esc(t.id)}" data-dec="${esc(t.id)}" rows="2" placeholder="Record what was decided, by whom" ${S.canPush ? '' : 'disabled'}>${esc(t.decision.taken || '')}</textarea></label>
      <div class="foot"><span class="mut small">${esc(t.owner)}</span><span style="display:flex;gap:6px">${!isClosed(t) && S.canPush ? `<button class="btn" data-accept="${esc(t.id)}">Accept recommendation</button><button class="btn primary" data-decided="${esc(t.id)}">Mark decided</button>` : ''}<button class="btn ghost" data-open="${esc(t.id)}">Details</button></span></div></div>`;
    return `<div class="page-head"><div><h1>Decisions</h1><p>These block other work. Record the decision taken, then mark it decided: the task moves to Done.</p></div></div>
      ${pend.length ? `<div class="dec-grid">${pend.map(card).join('')}</div>` : '<div class="card empty">All decisions have been taken.</div>'}
      ${done.length ? `<h2 style="font-size:16px;margin:24px 0 12px">Decided</h2><div class="dec-grid">${done.map(card).join('')}</div>` : ''}`;
  }

  function referenceView() {
    const b = D().bom, pl = D().plan, kf = D().keyFacts || [];
    return `<div class="page-head"><div><h1>Reference</h1><p>${esc(D().project.sourceOfTruth || '')} To change this page, edit data/tracker.json in the repository.</p></div></div>
      <section class="grid">
      ${pl ? `<div class="card"><div class="card-head"><h2>Approach and plan</h2></div><div class="card-pad grid"><p style="margin:0"><b>Critical path.</b> ${esc(pl.criticalPath)}</p><p style="margin:0"><b>Pass / fail risks.</b> ${esc(pl.risks)}</p>
        <div class="days">${(pl.days || []).map(d => `<div><h3 style="font-size:14px">${esc(d.title)}</h3><ol>${d.items.map(i => `<li>${esc(i)}</li>`).join('')}</ol></div>`).join('')}</div></div></div>
        <div class="grid two">${(pl.package || []).map(p => `<div class="card"><div class="card-head"><h2>${esc(p.title)}</h2><span class="mut small">${esc(p.to)}</span></div><div class="card-pad"><ol style="margin:0;padding-left:18px">${p.items.map(i => `<li>${esc(i)}</li>`).join('')}</ol><p class="mut small" style="margin:10px 0 0">PDF only, subject = exact RFP title.</p></div></div>`).join('')}</div>` : ''}
      ${b ? `<div class="card"><div class="card-head"><h2>${esc(b.title)}</h2></div><p class="card-pad mut small" style="margin:0;padding-bottom:0">${esc(b.note)}</p><div class="table-wrap"><table class="ref-table stack"><thead><tr><th>Item</th><th>Proposal (use this)</th><th>Supplier BOM</th><th>Gap</th><th>Task</th></tr></thead><tbody>
        ${b.rows.map(r => `<tr class="row"><td class="title"><b>${esc(r.item)}</b></td><td>${esc(r.proposal)}</td><td>${esc(r.bom)}</td><td class="${r.ok ? 'gap-ok' : 'gap-bad'}">${esc(r.gap)}</td><td>${r.task ? `<button class="btn ghost" data-open="${esc(r.task)}">${esc(r.task)}</button>` : ''}</td></tr>`).join('')}</tbody></table></div></div>` : ''}
      ${kf.length ? `<div class="card"><div class="card-head"><h2>Key facts</h2></div><dl class="facts">${kf.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl></div>` : ''}
      </section>`;
  }

  function activityView() {
    const c = S.commits;
    return `<div class="page-head"><div><h1>Activity</h1><p>Every save is a commit in the data repository. Latest 30 changes.</p></div><span class="spacer"></span>${backend.historyUrl() ? `<a class="btn" href="${esc(backend.historyUrl())}" target="_blank" rel="noopener">Full history on GitHub</a>` : ''}</div>
      <div class="card">${c === null ? '<p class="empty">Loading activity…</p>' : c.length ? c.map(x => {
        const a = x.author || {}, msg = (x.commit && x.commit.message) || '', when = x.commit && x.commit.author && x.commit.author.date;
        return `<div class="act">${a.avatar_url ? `<img src="${esc(a.avatar_url)}" alt="">` : '<span class="avatar"></span>'}<div><b>${esc(a.login || (x.commit && x.commit.author && x.commit.author.name) || 'Unknown')}</b><div class="msg">${esc(msg)}</div></div><a class="mut small" href="${/^https:\/\//.test(x.html_url || '') ? esc(x.html_url) : '#'}" target="_blank" rel="noopener" title="${esc(fmtDate(when))}">${esc(ago(when))}</a></div>`;
      }).join('') : '<p class="empty">No changes yet.</p>'}</div>`;
  }
  async function loadActivity() { try { S.commits = await backend.commits(); } catch { S.commits = []; } if (S.view === 'activity') render(); }

  // ---------- drawer ----------
  function openTask(id) { S.openId = id; renderDrawer(); }
  function closeDrawer() { S.openId = null; $('#drawer-host').innerHTML = ''; }
  function renderDrawer() {
    const t = D().tasks.find(x => x.id === S.openId); if (!t) { closeDrawer(); return; }
    const host = $('#drawer-host'), ro = S.canPush ? '' : 'disabled', w = wsMap()[t.ws] || {};
    const act = document.activeElement, keep = act && host.contains(act) ? act.id : null, scroll = $('.drawer-body') ? $('.drawer-body').scrollTop : 0;
    const ta = (f, label, rows = 3, ph = '') => `<label class="field">${label}<textarea id="d-${f.replace('.', '-')}" data-f="${f}" rows="${rows}" placeholder="${esc(ph)}" ${ro}>${esc(getPath(t, f) || '')}</textarea></label>`;
    host.innerHTML = `<div class="scrim" data-close></div><aside class="drawer" role="dialog" aria-modal="true" aria-labelledby="d-title">
      <div class="drawer-head"><span class="dot" style="background:${color(w.color)}"></span><span class="tid">${esc(t.id)} · ${esc(w.name || t.ws)}</span><span class="spacer"></span>
        ${backend.historyUrl() ? `<a class="btn ghost small" href="${esc(backend.historyUrl())}" target="_blank" rel="noopener">History</a>` : ''}<button class="btn ghost icon-btn" data-close aria-label="Close (Esc)">✕</button></div>
      <div class="drawer-body">
        <input type="text" class="title-input" id="d-title" data-f="title" value="${esc(t.title)}" aria-label="Task title" ${ro}>
        <div><div class="section-label" style="margin-bottom:6px">Status</div><div class="seg" role="group" aria-label="Status">${D().statuses.map(s => `<button class="st-${cls(s)}" data-status="${esc(s)}" aria-pressed="${t.status === s}" ${ro}>${esc(s)}</button>`).join('')}</div></div>
        <div class="fgrid">
          <label class="field">Owner<input type="text" id="d-owner" data-f="owner" list="owners-dl" value="${esc(t.owner)}" ${ro}><datalist id="owners-dl">${owners().map(o => `<option value="${esc(o)}">`).join('')}</datalist></label>
          <label class="field">Priority<select id="d-priority" data-f="priority" ${ro}>${D().priorities.map(p => `<option ${p === t.priority ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select></label>
          <label class="field">Due<select id="d-due" data-f="due" ${ro}>${D().checkpoints.map(c => `<option value="${esc(c.key)}" ${c.key === t.due ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}</select></label>
        </div>
        ${isOver(t) ? '<div class="alert">This task is past its checkpoint and still open.</div>' : ''}
        <div class="dec-box"><label class="check"><input type="checkbox" id="d-decneeded" data-fbool="decision.needed" ${t.decision && t.decision.needed ? 'checked' : ''} ${ro}> This task needs a management decision</label>
          ${t.decision && t.decision.needed ? `${ta('decision.recommended', 'Recommended answer', 2)}${ta('decision.taken', 'Decision taken', 2, 'What was decided, by whom')}` : ''}</div>
        ${ta('details', 'What is needed', 4)}
        ${ta('approach', 'Approach – how to close it', 4)}
        ${ta('notes', 'Notes and updates', 3, 'Progress, blockers, links')}
        ${ta('source', 'Source / reference', 2)}
        <p class="mut small" style="margin:0">${t.updatedBy ? `Last updated by <b>${esc(t.updatedBy)}</b> · ${esc(fmtDate(t.updatedAt))}` : 'Not changed since the tracker was set up.'}</p>
      </div>
      <div class="drawer-foot">${S.canPush ? `<button class="btn danger" data-status="N/A" ${t.status === 'N/A' ? 'disabled' : ''}>Mark N/A</button>` : '<span class="mut small">View only: your token cannot write to this repository.</span>'}<span class="spacer"></span>${syncHtml()}<button class="btn primary" data-close>Done</button></div>
    </aside>`;
    if ($('.drawer-body')) $('.drawer-body').scrollTop = scroll;
    const k = keep && document.getElementById(keep); (k || $('#d-title')).focus({ preventScroll: true });
  }

  // ---------- export ----------
  function table(sep) {
    const q = v => { v = String(v ?? ''); return sep === ',' ? `"${v.replace(/"/g, '""')}"` : v.replace(/[\t\r\n]+/g, ' '); };
    const cols = ['ID', 'Workstream', 'Task', 'What is needed', 'Approach', 'Source', 'Owner', 'Priority', 'Due', 'Status', 'Decision recommended', 'Decision taken', 'Notes', 'Updated by', 'Updated at'];
    const rows = sortTasks(D().tasks).map(t => [t.id, (wsMap()[t.ws] || {}).name, t.title, t.details, t.approach, t.source, t.owner, t.priority, (cpMap()[t.due] || {}).label, t.status, t.decision && t.decision.needed ? t.decision.recommended : '', t.decision ? t.decision.taken : '', t.notes, t.updatedBy, t.updatedAt]);
    return [cols, ...rows].map(r => r.map(q).join(sep)).join('\r\n');
  }

  // ---------- events ----------
  function setView(v) { S.view = v; history.replaceState(null, '', `#${hashBase()}&view=${v}`); render(); window.scrollTo(0, 0); }
  function newTask() {
    if (!S.canPush) return;
    const ws = S.f.ws !== 'all' ? S.f.ws : (D().workstreams[0] || {}).key;
    const n = Math.max(0, ...D().tasks.filter(t => t.ws === ws).map(t => parseInt(t.id.slice(1), 10) || 0)) + 1;
    const cp = D().checkpoints.find(c => c.at && new Date(c.at).getTime() > Date.now()) || D().checkpoints[0];
    const t = { id: ws + n, ws, title: 'New task', details: '', approach: '', source: '', owner: S.user ? S.user.login : '', priority: 'Medium', due: cp.key, status: 'Not started', decision: { needed: false, recommended: '', taken: '' }, notes: '', updatedBy: '', updatedAt: '' };
    D().tasks.push(t); S.pending.set(t.id, new Set(['__new'])); scheduleSave(4000);
    render(); openTask(t.id); const el = $('#d-title'); if (el) el.select();
    toast(`${t.id} added to "${(wsMap()[ws] || {}).name}". To move it to another workstream, set the workstream filter first.`);
  }

  document.addEventListener('click', e => {
    const el = e.target.closest('[data-view],[data-open],[data-close],[data-kpi],[data-toggle],[data-status],[data-ws],[data-accept],[data-decided],#new-task,#signout,#f-clear,#f-clear2,#export-csv,#copy-tsv,.station');
    if (!el) return;
    if (el.matches('.station')) { S.f = { ...S.f, ws: el.dataset.ws, open: true, crit: false, over: false, pri: 'all', owner: 'all', q: '', group: 'due' }; saveFilters(); setView('list'); return; }
    if (el.dataset.view && el.tagName === 'A') { e.preventDefault(); setView(el.dataset.view); return; }
    if (el.dataset.open !== undefined && !el.dataset.status) { if (e.target.closest('select')) return; openTask(el.dataset.open); return; }
    if (el.dataset.close !== undefined) { closeDrawer(); render(); return; }
    if (el.dataset.kpi) { const k = JSON.parse(el.dataset.kpi); S.f = { ...S.f, q: '', ws: 'all', owner: 'all', pri: 'all', open: false, crit: false, over: false, ...k.f }; saveFilters(); setView(k.view); return; }
    if (el.dataset.toggle) { S.f[el.dataset.toggle] = !S.f[el.dataset.toggle]; saveFilters(); render(); return; }
    if (el.dataset.status && S.openId && el.closest('.drawer')) { edit(S.openId, 'status', el.dataset.status); render(); return; }
    if (el.dataset.ws && el.classList.contains('ws-row')) { S.f = { ...S.f, ws: el.dataset.ws, open: true, crit: false, over: false, q: '' }; saveFilters(); setView('list'); return; }
    if (el.dataset.accept) { const t = D().tasks.find(x => x.id === el.dataset.accept); edit(t.id, 'decision.taken', `Accepted recommendation: ${t.decision.recommended}`); edit(t.id, 'status', 'Done'); render(); return; }
    if (el.dataset.decided) { const t = D().tasks.find(x => x.id === el.dataset.decided); if (!(t.decision.taken || '').trim()) { toast('Record the decision taken first.'); const ta = document.getElementById('dec-' + t.id); if (ta) ta.focus(); return; } edit(t.id, 'status', 'Done'); render(); return; }
    if (el.id === 'new-task') { newTask(); return; }
    if (el.id === 'signout') { if (S.pending.size && !confirmLeave()) return; if (LINK || DEV) { clearInterval(S.pollTimer); closeDrawer(); nameView(true); } else signOut(); return; }
    if (el.id === 'f-clear' || el.id === 'f-clear2') { S.f = { ...S.f, q: '', ws: 'all', owner: 'all', pri: 'all', open: true, crit: false, over: false }; saveFilters(); render(); return; }
    if (el.id === 'export-csv') { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['﻿' + table(',')], { type: 'text/csv' })); a.download = 'bid-tasks.csv'; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); return; }
    if (el.id === 'copy-tsv') { navigator.clipboard.writeText(table('\t')).then(() => toast('Copied. Paste into Excel.'), () => toast('The browser blocked the copy.')); }
  });
  const confirmLeave = () => { toast('Changes are still saving. Wait a moment, then sign out.'); return false; };
  document.addEventListener('input', e => {
    const el = e.target;
    if (el.id === 'f-q') { S.f.q = el.value; clearTimeout(S.qT); S.qT = setTimeout(render, 150); return; }
    if (el.dataset.f && S.openId) { edit(S.openId, el.dataset.f, el.value); if (el.dataset.f === 'title' || el.dataset.f === 'owner') { clearTimeout(S.rT); S.rT = setTimeout(() => render({ drawer: false }), 600); } return; }
    if (el.dataset.dec) { edit(el.dataset.dec, 'decision.taken', el.value); }
  });
  document.addEventListener('change', e => {
    const el = e.target;
    if (el.id === 'f-ws' || el.id === 'f-owner' || el.id === 'f-pri' || el.id === 'f-group') { S.f[{ 'f-ws': 'ws', 'f-owner': 'owner', 'f-pri': 'pri', 'f-group': 'group' }[el.id]] = el.value; saveFilters(); render(); return; }
    if (el.dataset.inline) { edit(el.dataset.inline, 'status', el.value); render(); return; }
    if (el.dataset.fbool && S.openId) { edit(S.openId, el.dataset.fbool, el.checked); render(); return; }
    if (el.dataset.f && S.openId && el.tagName === 'SELECT') { edit(S.openId, el.dataset.f, el.value); render(); }
  });
  document.addEventListener('keydown', e => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
    if (e.key === 'Escape' && S.openId) { closeDrawer(); render(); return; }
    if (e.key === 'Enter' && e.target.matches('tr.row,.ws-row')) { e.target.click(); return; }
    if (typing || e.ctrlKey || e.metaKey || e.altKey || !S.doc) return;
    if (e.key === '/') { if (!['board', 'list'].includes(S.view)) setView('list'); e.preventDefault(); const q = $('#f-q'); if (q) q.focus(); }
    if (e.key === 'n' || e.key === 'N') { e.preventDefault(); newTask(); }
  });
  // drag and drop on the board
  document.addEventListener('dragstart', e => { const c = e.target.closest && e.target.closest('.tcard'); if (!c) return; e.dataTransfer.setData('text/plain', c.dataset.open); e.dataTransfer.effectAllowed = 'move'; c.setAttribute('aria-grabbed', 'true'); });
  document.addEventListener('dragend', e => { const c = e.target.closest && e.target.closest('.tcard'); if (c) c.removeAttribute('aria-grabbed'); $$('.col.drop').forEach(x => x.classList.remove('drop')); });
  document.addEventListener('dragover', e => { const col = e.target.closest && e.target.closest('.col'); if (!col || !S.canPush) return; e.preventDefault(); $$('.col.drop').forEach(x => x !== col && x.classList.remove('drop')); col.classList.add('drop'); });
  document.addEventListener('drop', e => { const col = e.target.closest && e.target.closest('.col'); if (!col) return; e.preventDefault(); const id = e.dataTransfer.getData('text/plain'); col.classList.remove('drop'); if (id) { edit(id, 'status', col.dataset.status); render(); } });
  window.addEventListener('beforeunload', e => { if (S.pending.size || S.saving) { e.preventDefault(); e.returnValue = ''; } });
  window.addEventListener('resize', () => { clearTimeout(S.zT); S.zT = setTimeout(() => S.view === 'overview' && drawMetro(), 120); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
  window.addEventListener('hashchange', () => { if (!LINK && /(^|[#&])key=/.test(location.hash)) { location.reload(); return; } const v = (location.hash.match(/view=(\w+)/) || [])[1]; if (S.doc && v && v !== S.view && VIEWS.some(x => x[0] === v)) { S.view = v; render(); } });
  setInterval(() => { if (S.doc && !S.openId && !/^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '')) { const c = $('.chip'); if (c) c.textContent = `⏱ ${countdown().big} to deadline`; } }, 30000);

  // ---------- boot ----------
  S.repo = repoFromHash() || store.get('bwt.repo') || '';
  S.token = store.get('bwt.token') || '';
  S.name = store.get('bwt.name') || '';
  if (DEV) { S.repo = 'local/dev'; S.token = 'dev'; S.name = S.name || 'Local developer'; start(); }
  else if (LINK) { if (S.name) start(); else nameView(); }
  else if (S.repo && S.token) start();
  else signInView();
})();
