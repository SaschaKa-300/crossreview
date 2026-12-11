import { Terminal } from '/vendor/xterm/lib/xterm.mjs';
import { FitAddon } from '/vendor/addon-fit/lib/addon-fit.mjs';
import { WebLinksAddon } from '/vendor/addon-web-links/lib/addon-web-links.mjs';

// ---------------------------------------------------------------- helpers
const $ = (s, el = document) => el.querySelector(s);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'style' && typeof v === 'object') {
      for (const [sk, sv] of Object.entries(v)) sk.startsWith('--') ? el.style.setProperty(sk, sv) : (el.style[sk] = sv);
    } else if (k === 'class') el.className = v;
    else if (k === 'value' || k === 'checked' || (k in el && typeof v !== 'string')) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k.nodeType ? k : String(k));
  return el;
}
async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Workbench': '1' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
function toast(msg, kind = '') {
  const t = h('div', { class: `toast ${kind}` }, msg);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), kind === 'err' ? 7000 : 3500);
}
const relTo = (base, p) => {
  if (!base) return p;
  const b = base.endsWith('/') ? base : base + '/';
  if (p === base) return '.';
  return p.startsWith(b) ? p.slice(b.length) : p;
};
const basename = (p) => p.split('/').filter(Boolean).pop() || p;
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

// ---------------------------------------------------------------- state
const S = {
  config: null,
  agents: [],
  repos: [],
  loop: null,
  changes: [], // per repo status
  changeIndex: new Map(), // abs path -> status letter
  activeId: localStorage.getItem('aw.active') || null,
  panes: {}, // id -> { term, fit, el, marker }
  ws: null,
};

// ---------------------------------------------------------------- websocket
function connect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  S.ws = ws;
  ws.onopen = () => {
    for (const id of Object.keys(S.panes)) attachPane(id);
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    const pane = S.panes[msg.id];
    switch (msg.type) {
      case 'replay':
        if (pane) {
          pane.term.reset();
          pane.marker = null;
          if (msg.markOffset != null) {
            pane.term.write(msg.data.slice(0, msg.markOffset), () => { pane.marker = pane.term.registerMarker(0); });
            pane.term.write(msg.data.slice(msg.markOffset));
          } else pane.term.write(msg.data);
        }
        break;
      case 'mark':
        // Queued behind earlier output, so the marker lands exactly where the prompt was pasted.
        if (pane) pane.term.write('', () => { pane.marker?.dispose(); pane.marker = pane.term.registerMarker(0); });
        break;
      case 'output':
        if (pane) { pane.term.write(msg.data); markBusy(msg.id); }
        break;
      case 'exit':
        if (pane) pane.term.write(`\r\n\x1b[90m[process exited with code ${msg.exitCode}. Use ↻ to restart]\x1b[0m\r\n`);
        break;
      case 'loop':
        S.loop = msg.loop;
        renderLoop();
        break;
      case 'job':
      case 'job-output':
        onJobMessage(msg);
        break;
      case 'config-changed':
        reloadState();
        break;
    }
  };
  ws.onclose = () => setTimeout(connect, 1000);
}
const send = (msg) => S.ws?.readyState === 1 && S.ws.send(JSON.stringify(msg));

// ---------------------------------------------------------------- panes
const busyTimers = {};
function markBusy(id) {
  const dot = $(`.pane[data-id="${id}"] .busy`);
  if (!dot) return;
  dot.classList.add('on');
  clearTimeout(busyTimers[id]);
  busyTimers[id] = setTimeout(() => dot.classList.remove('on'), 1200);
}

function buildPanes() {
  const wrap = $('#panes');
  for (const p of Object.values(S.panes)) p.term.dispose();
  S.panes = {};
  wrap.innerHTML = '';
  if (!S.activeId || !S.agents.find((a) => a.id === S.activeId)) S.activeId = S.agents[0]?.id;

  for (const agent of S.agents) {
    const body = h('div', { class: 'pane-body' });
    const el = h('div', { class: 'pane', 'data-id': agent.id, style: { '--pane-color': agent.color || '#6aa5ff' } },
      h('div', { class: 'pane-head' },
        h('span', { class: 'pdot' }),
        h('span', { class: 'pname' }, agent.name),
        h('span', { class: 'role' }),
        h('span', { class: 'busy', title: 'Producing output' }),
        h('span', { class: 'cwd', title: agent.cwd }, agent.cwd.replace(/^\/Users\/[^/]+/, '~')),
        h('div', { class: 'spacer' }),
        h('button', { class: 'ghost small', title: 'Focus this pane (Alt+number)', onclick: () => { setActive(agent.id); toggleFocusLayout(true); } }, '⤢'),
        h('button', { class: 'ghost small', title: `Restart ${agent.command}`, onclick: () => restartPane(agent.id) }, '↻'),
        h('button', { class: 'ghost small', title: 'Open a plain shell here instead', onclick: () => restartPane(agent.id, true) }, '>_'),
      ),
      body,
    );
    wrap.append(el);

    const term = new Terminal({
      fontFamily: "'JetBrains Mono', 'SF Mono', Menlo, monospace",
      fontSize: Number(localStorage.getItem('aw.fontSize')) || 12.5,
      cursorBlink: true,
      scrollback: 10000,
      allowProposedApi: true,
      macOptionIsMeta: true,
      theme: { background: '#0b0d10', foreground: '#d7dce3', cursor: agent.color, selectionBackground: '#3a4a6a' },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(body);
    term.onData((data) => send({ type: 'input', id: agent.id, data }));
    term.textarea?.addEventListener('focus', () => setActive(agent.id, false));
    const pane = { term, fit, el, marker: null };
    S.panes[agent.id] = pane;

    new ResizeObserver(debounce(() => {
      try { fit.fit(); } catch {}
      send({ type: 'resize', id: agent.id, cols: term.cols, rows: term.rows });
    }, 60)).observe(body);

    el.addEventListener('mousedown', () => setActive(agent.id, false));
    // Drop a path from the file tree / changes list.
    el.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('text/x-aw-path')) { e.preventDefault(); el.classList.add('drop'); } });
    el.addEventListener('dragleave', () => el.classList.remove('drop'));
    el.addEventListener('drop', (e) => {
      el.classList.remove('drop');
      const p = e.dataTransfer.getData('text/x-aw-path');
      if (!p) return;
      e.preventDefault();
      insertPath(agent.id, p);
    });
    if (S.ws?.readyState === 1) attachPane(agent.id);
  }
  setActive(S.activeId, false);
  renderRoles();
}

function attachPane(id) {
  const p = S.panes[id];
  if (!p) return;
  try { p.fit.fit(); } catch {}
  send({ type: 'attach', id, cols: p.term.cols, rows: p.term.rows });
}

async function restartPane(id, shellOnly = false) {
  const p = S.panes[id];
  await api('POST', `/api/terminal/${id}/restart`, { shellOnly, cols: p.term.cols, rows: p.term.rows });
  p.term.focus();
}

function setActive(id, focus = true) {
  if (!id || !S.panes[id]) return;
  S.activeId = id;
  localStorage.setItem('aw.active', id);
  for (const [pid, p] of Object.entries(S.panes)) p.el.classList.toggle('active', pid === id);
  if (focus) S.panes[id].term.focus();
}

function toggleFocusLayout(force) {
  const panes = $('#panes');
  const on = force ?? !panes.classList.contains('focus');
  panes.classList.toggle('focus', on);
  localStorage.setItem('aw.focus', on ? '1' : '');
}

function insertPath(agentId, absPath) {
  const agent = S.agents.find((a) => a.id === agentId);
  if (!agent) return;
  let p = relTo(agent.cwd, absPath);
  if (/\s/.test(p)) p = `"${p}"`;
  const text = `${agent.pathPrefix || ''}${p} `;
  send({ type: 'input', id: agentId, data: `\x1b[200~${text}\x1b[201~` });
  setActive(agentId);
  toast(`→ ${agent.name}: ${text.trim()}`);
}

function renderRoles() {
  if (!S.loop) return;
  for (const [id, p] of Object.entries(S.panes)) {
    const role = $('.role', p.el);
    const isDev = id === S.loop.dev;
    const isRev = S.loop.reviewers.includes(id);
    role.className = `role ${isDev ? 'dev' : isRev ? 'rev' : ''}`;
    role.textContent = isDev ? 'dev' : isRev ? 'reviewer' : '';
  }
}

/** Plain text an agent printed since we last sent it a prompt. Fallback when it did not write its review file. */
function grabTerminalText(id) {
  const p = S.panes[id];
  if (!p) return '';
  const buf = p.term.buffer.active;
  const start = p.marker && !p.marker.isDisposed && buf.type === 'normal' ? p.marker.line : Math.max(0, buf.length - 300);
  const lines = [];
  for (let i = start; i < buf.length; i++) {
    const line = buf.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    // Soft-wrapped rows belong to the previous line.
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---------------------------------------------------------------- file tree
const expanded = new Set(JSON.parse(localStorage.getItem('aw.expanded') || '[]'));
const saveExpanded = debounce(() => localStorage.setItem('aw.expanded', JSON.stringify([...expanded])), 300);

function fileNode(entry, depth, { root = false, branch = '' } = {}) {
  const wrap = h('div', { class: 'tnode', 'data-path': entry.path, 'data-name': entry.name.toLowerCase() });
  const st = S.changeIndex.get(entry.path);
  const row = h('div', {
    class: `node ${root ? 'root' : ''}`,
    style: { paddingLeft: `${4 + depth * 12}px` },
    draggable: true,
    title: entry.path,
    'data-branch': branch,
    ondragstart: (e) => { e.dataTransfer.setData('text/x-aw-path', entry.path); e.dataTransfer.setData('text/plain', entry.path); },
  },
  h('span', { class: 'twisty' }, entry.dir ? (expanded.has(entry.path) ? '▾' : '▸') : ''),
  h('span', { class: `name ${st ? 'st-' + st : ''}` }, root ? entry.name : entry.name),
  h('span', { class: 'acts' },
    h('button', { title: 'Insert path into active agent', onclick: (e) => { e.stopPropagation(); insertPath(S.activeId, entry.path); } }, '⤵'),
    !entry.dir && h('button', { title: 'View file', onclick: (e) => { e.stopPropagation(); viewFile(entry.path); } }, '👁'),
  ));
  const kids = h('div', { class: 'kids' });
  wrap.append(row, kids);

  const load = async () => {
    kids.innerHTML = '';
    try {
      const list = await api('GET', `/api/tree?path=${encodeURIComponent(entry.path)}`);
      for (const c of list) kids.append(fileNode(c, depth + 1));
      if (!list.length) kids.append(h('div', { class: 'empty', style: { paddingLeft: `${20 + depth * 12}px` } }, 'empty'));
      applyFilter();
    } catch (e) { kids.append(h('div', { class: 'empty' }, e.message)); }
  };
  row.addEventListener('click', (e) => {
    if (entry.dir) {
      if (e.altKey) return insertPath(S.activeId, entry.path);
      if (expanded.has(entry.path)) { expanded.delete(entry.path); kids.innerHTML = ''; }
      else { expanded.add(entry.path); load(); }
      $('.twisty', row).textContent = expanded.has(entry.path) ? '▾' : '▸';
      saveExpanded();
    } else if (e.altKey || e.metaKey) {
      viewFile(entry.path);
    } else {
      insertPath(S.activeId, entry.path);
      row.classList.add('flash');
      setTimeout(() => row.classList.remove('flash'), 300);
    }
  });
  row.addEventListener('dblclick', () => !entry.dir && viewFile(entry.path));
  if (entry.dir && expanded.has(entry.path)) load();
  return wrap;
}

function renderTree() {
  const tree = $('#tree');
  tree.innerHTML = '';
  if (!S.repos.length) {
    tree.append(h('div', { class: 'empty' }, `No repos found in ${S.config.workspaceRoot}. Use “+ repo” to add one, or set workspaceRoot in Settings.`));
    return;
  }
  for (const r of S.repos) {
    const ch = S.changes.find((c) => c.path === r.path);
    tree.append(fileNode({ name: r.name, path: r.path, dir: true }, 0, { root: true, branch: ch?.branch || '' }));
  }
}

function applyFilter() {
  const q = $('#tree-filter').value.trim().toLowerCase();
  for (const n of document.querySelectorAll('#tree .tnode')) {
    if (!q) { n.style.display = ''; continue; }
    const match = n.dataset.name.includes(q) || n.querySelector(`.tnode[data-name*="${CSS.escape(q)}"]`);
    n.style.display = match || n.parentElement.id === 'tree' ? '' : 'none';
  }
}

function recolorTree() {
  for (const n of document.querySelectorAll('#tree .tnode')) {
    const name = $(':scope > .node .name', n);
    if (!name) continue;
    const st = S.changeIndex.get(n.dataset.path);
    name.className = `name ${st ? 'st-' + st : ''}`;
  }
}

// ---------------------------------------------------------------- changes
async function refreshChanges() {
  try {
    S.changes = await api('GET', '/api/changes');
  } catch { return; }
  S.changeIndex = new Map();
  let total = 0;
  for (const r of S.changes) {
    for (const f of r.files || []) {
      S.changeIndex.set(`${r.path}/${f.path}`, f.status);
      total++;
    }
  }
  $('#changes-count').textContent = total || '';
  renderChanges();
  recolorTree();
  for (const root of document.querySelectorAll('#tree > .tnode > .node.root')) {
    const r = S.changes.find((c) => c.path === root.parentElement.dataset.path);
    root.dataset.branch = r?.branch ? `⎇ ${r.branch}` : '';
  }
}

function renderChanges() {
  const box = $('#changes');
  const openState = JSON.parse(localStorage.getItem('aw.repoOpen') || '{}');
  box.innerHTML = '';
  const sorted = [...S.changes].sort((a, b) => (b.files?.length || 0) - (a.files?.length || 0));
  for (const r of sorted) {
    const n = r.files?.length || 0;
    const card = h('div', { class: 'repo-card' },
      h('div', { class: 'repo-head' },
        h('span', { class: 'rname' }, r.name),
        h('span', { class: 'meta' }, r.error ? r.error : r.isRepo === false ? 'not a git repo' : `⎇ ${r.branch}${r.ahead ? ` ↑${r.ahead}` : ''}${r.behind ? ` ↓${r.behind}` : ''}`),
        h('div', { class: 'spacer' }),
        h('span', { class: 'count' }, n || ''),
        h('button', { class: 'ghost small', title: 'Repo settings (push / deploy commands)', onclick: () => repoSettings(r) }, '⚙'),
      ));
    if (n) {
      for (const f of r.files) {
        const abs = `${r.path}/${f.path}`;
        card.append(h('div', {
          class: 'file-row', title: `${f.path}\nClick: view diff · Alt-click: insert path · drag onto an agent`, draggable: true,
          ondragstart: (e) => { e.dataTransfer.setData('text/x-aw-path', abs); e.dataTransfer.setData('text/plain', abs); },
          onclick: (e) => (e.altKey ? insertPath(S.activeId, abs) : viewDiff(r, f)),
        },
        h('span', { class: `st st-${f.status}` }, f.status === '?' ? 'U' : f.status),
        h('span', { class: 'fp' }, h('bdi', {}, f.path)),
        h('span', { class: 'nums' }, f.binary ? 'bin' : f.add || f.del ? [h('span', { class: 'a' }, `+${f.add}`), ' ', h('span', { class: 'd' }, `-${f.del}`)] : ''),
        ));
      }
    } else if (!r.error) {
      card.append(h('div', { class: 'empty' }, r.ahead ? 'Working tree clean, commits waiting to be pushed.' : 'No changes'));
    }
    if (!r.error && r.isRepo !== false) {
      card.append(h('div', { class: 'repo-actions' },
        h('button', { disabled: !n, onclick: () => commitDialog(r) }, 'Commit…'),
        h('button', { onclick: () => runJob(r, 'push'), title: r.push || 'no push command' }, `Push${r.ahead ? ` (${r.ahead})` : ''}`),
        h('button', { onclick: () => runJob(r, 'deploy'), title: r.deploy || 'no deploy command set', disabled: false }, 'Deploy'),
        h('div', { class: 'spacer' }),
        h('button', { class: 'ghost small', title: 'Insert repo path into active agent', onclick: () => insertPath(S.activeId, r.path) }, '⤵'),
      ));
    }
    box.append(card);
    void openState;
  }
  if (!S.changes.length) box.append(h('div', { class: 'empty' }, 'No repos configured.'));
}

// ---------------------------------------------------------------- viewer
let viewerPath = null;
function openViewer(title, node, insertable) {
  viewerPath = insertable;
  $('#viewer-title').textContent = title;
  $('#viewer-insert').classList.toggle('hidden', !insertable);
  const body = $('#viewer-body');
  body.innerHTML = '';
  body.append(node);
  body.scrollTop = 0;
  $('#viewer').classList.remove('hidden');
}
function closeViewer() { $('#viewer').classList.add('hidden'); }

function codeView(text, classify) {
  const box = h('div', { class: 'code' });
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const frag = document.createDocumentFragment();
  let n = 0;
  for (const line of lines) {
    const cls = classify ? classify(line) : '';
    frag.append(h('div', { class: `l ${cls}` }, h('span', { class: 'n' }, classify ? '' : ++n), h('span', { class: 't' }, line || ' ')));
  }
  box.append(frag);
  return box;
}

async function viewFile(p) {
  try {
    const f = await api('GET', `/api/file?path=${encodeURIComponent(p)}`);
    const title = `${p.replace(/^\/Users\/[^/]+/, '~')}  ·  ${(f.size / 1024).toFixed(1)} KB${f.truncated ? ' (truncated)' : ''}`;
    if (f.binary) return openViewer(title, h('div', { class: 'empty' }, 'Binary file'), p);
    openViewer(title, codeView(f.content), p);
  } catch (e) { toast(e.message, 'err'); }
}

async function viewDiff(repo, f) {
  try {
    const { diff } = await api('GET', `/api/diff?repo=${encodeURIComponent(repo.path)}&file=${encodeURIComponent(f.path)}`);
    const node = diff.trim()
      ? codeView(diff, (l) => (l.startsWith('@@') ? 'hunk' : /^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(l) ? 'meta' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : ''))
      : h('div', { class: 'empty' }, 'No textual diff.');
    openViewer(`${repo.name}/${f.path}  ·  diff vs ${repo.base}`, node, `${repo.path}/${f.path}`);
  } catch (e) { toast(e.message, 'err'); }
}

// ---------------------------------------------------------------- modal
function modal({ title, body, actions }) {
  const card = $('#modal .modal-card');
  card.innerHTML = '';
  const close = () => $('#modal').classList.add('hidden');
  const foot = h('div', { class: 'modal-foot' });
  let busy = false;
  for (const a of actions) {
    foot.append(h('button', {
      class: a.class || '',
      onclick: async () => {
        if (busy) return;
        busy = true;
        try { if ((await a.onClick?.()) !== false) close(); } catch {} finally { busy = false; }
      },
    }, a.label));
  }
  card.append(h('div', { class: 'modal-head' }, title), h('div', { class: 'modal-body' }, body), foot);
  $('#modal').classList.remove('hidden');
  const first = card.querySelector('textarea, input');
  first?.focus();
  card.onkeydown = (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); foot.querySelector('.primary')?.click(); }
  };
  return close;
}
const field = (label, input, help) => h('label', { class: 'field' }, h('span', {}, label, help ? h('span', { class: 'help' }, ` · ${help}`) : ''), input);

// ---------------------------------------------------------------- loop
function agentName(id) { return S.agents.find((a) => a.id === id)?.name || id; }

function renderLoop() {
  const L = S.loop;
  if (!L) return;
  if (S.pendingTitle != null) L.title = S.pendingTitle;
  else if (document.activeElement !== $('#task-title')) $('#task-title').value = L.title || '';
  const phaseText = { implementing: 'implementing', reviewing: 'in review', fixing: 'fixing review comments' }[L.phase] || L.phase;
  $('#round-badge').innerHTML = '';
  $('#round-badge').append('Round ', h('b', {}, L.round), ` · ${phaseText}`);

  const dev = $('#dev-pick');
  dev.innerHTML = '';
  for (const a of S.agents) {
    dev.append(h('span', { class: `chip ${L.dev === a.id ? 'on' : ''}`, style: { '--c': a.color }, onclick: () => updateLoop({ dev: a.id, reviewers: L.reviewers.filter((r) => r !== a.id) }) },
      h('span', { class: 'cdot', style: { background: a.color } }), a.name));
  }
  const rev = $('#rev-pick');
  rev.innerHTML = '';
  for (const a of S.agents) {
    const isDev = a.id === L.dev;
    const on = L.reviewers.includes(a.id);
    rev.append(h('span', {
      class: `chip ${on ? 'on' : ''} ${isDev ? 'disabled' : ''}`, style: { '--c': a.color },
      onclick: () => !isDev && updateLoop({ reviewers: on ? L.reviewers.filter((r) => r !== a.id) : [...L.reviewers, a.id] }),
    }, h('span', { class: 'cdot', style: { background: a.color } }), a.name));
  }
  renderRoles();
  pollReviews();
}

async function updateLoop(patch) {
  Object.assign(S.loop, patch);
  renderLoop();
  S.loop = await api('POST', '/api/loop', patch);
  renderLoop();
}

let reviewPoll;
async function pollReviews() {
  clearTimeout(reviewPoll);
  const box = $('#review-status');
  const L = S.loop;
  if (L.phase !== 'reviewing') { box.innerHTML = ''; return; }
  let st = {};
  try { st = await api('GET', '/api/loop/reviews'); } catch {}
  box.innerHTML = '';
  for (const id of L.reviewers) {
    const s = st[id] || {};
    if (s.ready) {
      box.append(h('span', { class: 'chip status ready', title: 'Review file written. Click to read it.', onclick: () => viewReview(id, s.path) }, `✓ ${agentName(id)}`));
    } else {
      box.append(h('span', { class: 'chip status waiting', title: 'Waiting for the reviewer to write its review file' }, `… ${agentName(id)}`,
        h('button', { class: 'ghost', title: 'Use what it printed in the terminal instead', onclick: () => sendFeedback({ forcePreview: true }) }, 'grab')));
    }
  }
  reviewPoll = setTimeout(pollReviews, 2500);
}

async function viewReview(id, p) {
  const f = await api('GET', `/api/file?path=${encodeURIComponent(p)}`).catch((e) => toast(e.message, 'err'));
  if (f) openViewer(`Review from ${agentName(id)} · round ${S.loop.round}`, h('div', { class: 'md-view' }, f.content), p);
}

let sending = false;
async function guarded(fn) {
  if (sending) return;
  sending = true;
  try { await fn(); } finally { sending = false; }
}

async function requestReview() {
  const L = S.loop;
  const reviewers = L.reviewers.filter((r) => r !== L.dev);
  if (!reviewers.length) return toast('Pick at least one reviewer first.', 'err');
  const custom = $('#custom-line').value.trim();
  try {
    if ($('#preview-toggle').checked) {
      const { prompts, fileCount } = await api('POST', '/api/loop/review', { reviewers, custom, preview: true });
      const areas = {};
      const body = reviewers.map((id) => field(`To ${agentName(id)}`, (areas[id] = h('textarea', { rows: 12, value: prompts[id] }))));
      body.unshift(h('div', { class: 'empty', style: { padding: 0 } }, `${fileCount} changed file(s) in scope.`));
      modal({
        title: `Request review · round ${L.round}`, body,
        actions: [{ label: 'Cancel' }, { label: 'Send ⌘↵', class: 'primary', onClick: () => doReview(reviewers, custom, Object.fromEntries(reviewers.map((id) => [id, areas[id].value]))) }],
      });
    } else {
      await doReview(reviewers, custom);
    }
  } catch (e) { toast(e.message, 'err'); }
}

async function doReview(reviewers, custom, overrides) {
  const r = await api('POST', '/api/loop/review', { reviewers, custom, overrides });
  $('#custom-line').value = '';
  toast(`Review requested from ${reviewers.map(agentName).join(' & ')} (${r.fileCount} files).`, 'ok');
}

async function sendFeedback({ forcePreview = false } = {}) {
  const L = S.loop;
  const custom = $('#custom-line').value.trim();
  try {
    const st = await api('GET', '/api/loop/reviews');
    const overrides = {};
    const missing = [];
    for (const id of L.reviewers) {
      if (!st[id]?.ready) { missing.push(id); overrides[id] = grabTerminalText(id); }
    }
    const needPreview = forcePreview || missing.length || $('#preview-toggle').checked;
    if (!needPreview) {
      await doFeedback({ custom });
      return;
    }
    const { prompt } = await api('POST', '/api/loop/feedback', { custom, overrides, preview: true });
    const area = h('textarea', { rows: 22, value: prompt });
    const body = [area];
    if (missing.length) {
      body.unshift(h('div', { class: 'toast', style: { animation: 'none', maxWidth: 'none' } },
        `${missing.map(agentName).join(' & ')} did not write a review file, so their terminal output since the review request was pasted below. Trim it before sending.`));
    }
    modal({
      title: `Send round ${L.round} reviews to ${agentName(L.dev)}`, body,
      actions: [{ label: 'Cancel' }, { label: 'Send ⌘↵', class: 'primary', onClick: () => doFeedback({ custom, text: area.value }).catch((e) => { toast(e.message, 'err'); return false; }) }],
    });
  } catch (e) { toast(e.message, 'err'); }
}

async function doFeedback({ custom, text }) {
  await api('POST', '/api/loop/feedback', { custom, text });
  $('#custom-line').value = '';
  toast(`Reviews sent to ${agentName(S.loop.dev)}.`, 'ok');
}

function roundDialog() {
  const round = h('input', { type: 'number', min: '1', value: S.loop.round, style: { width: '90px' } });
  const phase = h('select', {}, ['implementing', 'reviewing', 'fixing'].map((p) => h('option', { value: p, selected: S.loop.phase === p }, p)));
  const hist = (S.loop.history || []).slice(-12).map((e) => h('div', { class: 'empty', style: { padding: 0 } },
    `${new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · round ${e.round} · ${e.kind}${e.to ? ' → ' + e.to.map(agentName).join(', ') : ''}${e.repo ? ' ' + e.repo : ''}${e.custom ? ` · “${e.custom}”` : ''}`));
  modal({
    title: 'Review rounds',
    body: [h('div', { style: { display: 'flex', gap: '12px' } }, field('Round', round), field('Phase', phase)), h('div', { class: 'field' }, h('span', {}, 'History'), hist.length ? hist : h('div', { class: 'empty', style: { padding: 0 } }, 'Nothing yet'))],
    actions: [{ label: 'Cancel' }, { label: 'Save', class: 'primary', onClick: () => updateLoop({ round: Number(round.value) || 1, phase: phase.value }) }],
  });
}

function newTask() {
  const input = h('input', { placeholder: 'Task name (optional)', value: '' });
  modal({
    title: 'Start a new task',
    body: [h('div', {}, 'Resets the round counter. Dev and reviewer choices are kept.'), field('Task', input)],
    actions: [{ label: 'Cancel' }, { label: 'Start', class: 'primary', onClick: async () => { S.loop = await api('POST', '/api/loop/new', { title: input.value }); renderLoop(); } }],
  });
}

// ---------------------------------------------------------------- jobs
const jobEls = {};
function onJobMessage(msg) {
  if (msg.type === 'job') {
    const j = msg.job;
    let el = jobEls[j.id];
    if (!el) {
      el = jobEls[j.id] = h('div', { class: 'job' },
        h('div', { class: 'job-head', onclick: () => el.classList.toggle('closed') },
          h('span', { class: 'jst' }), h('b', {}, j.title), h('span', { class: 'cmd' }, j.command)),
        h('pre', {}, j.output || ''));
      $('#jobs-list').prepend(el);
      $('#jobs').classList.remove('collapsed');
      $('#btn-jobs-toggle').textContent = '▾';
    }
    const stEl = $('.jst', el);
    stEl.className = `jst ${j.status}`;
    stEl.textContent = { running: '●', ok: '✓', failed: '✕' }[j.status];
    if (j.status !== 'running') toast(`${j.title}: ${j.status === 'ok' ? 'done' : `failed (exit ${j.exitCode})`}`, j.status === 'ok' ? 'ok' : 'err');
    if (j.status !== 'running') refreshChanges();
    updateJobsSummary();
  } else {
    const pre = jobEls[msg.id] && $('pre', jobEls[msg.id]);
    if (pre) { pre.textContent += msg.data; pre.scrollTop = pre.scrollHeight; }
  }
}
function updateJobsSummary() {
  const running = document.querySelectorAll('#jobs-list .jst.running').length;
  $('#jobs-summary').textContent = running ? `${running} running` : '';
}

async function runJob(repo, kind) {
  const cmd = repo[kind];
  if (!cmd) { toast(`No ${kind} command set for ${repo.name}.`, 'err'); return repoSettings(repo); }
  const go = () => api('POST', '/api/jobs', { repo: repo.path, kind }).catch((e) => toast(e.message, 'err'));
  if (kind === 'deploy') {
    modal({
      title: `Deploy ${repo.name}?`,
      body: [h('div', {}, 'This runs:'), h('pre', { class: 'code', style: { padding: '8px', whiteSpace: 'pre-wrap' } }, cmd), h('div', { class: 'empty', style: { padding: 0 } }, `in ${repo.path}`)],
      actions: [{ label: 'Cancel' }, { label: 'Deploy ⌘↵', class: 'primary', onClick: go }],
    });
  } else go();
}

function commitDialog(repo) {
  const title = S.loop?.title ? S.loop.title : '';
  const input = h('textarea', { rows: 3, value: title });
  modal({
    title: `Commit all changes in ${repo.name}`,
    body: [field('Message', input, 'runs git add -A && git commit'), h('div', { class: 'empty', style: { padding: 0 } }, `${repo.files.length} file(s) on ${repo.branch}`)],
    actions: [{ label: 'Cancel' }, {
      label: 'Commit ⌘↵', class: 'primary',
      onClick: () => api('POST', '/api/jobs', { repo: repo.path, kind: 'commit', message: input.value }).catch((e) => { toast(e.message, 'err'); return false; }),
    }],
  });
}

function repoSettings(repo) {
  const name = h('input', { value: repo.name });
  const push = h('input', { value: repo.push || '', placeholder: 'git push' });
  const deploy = h('input', { value: repo.deploy || '', placeholder: 'e.g. npm run deploy, vercel --prod, fly deploy' });
  modal({
    title: `Repo settings · ${repo.path}`,
    body: [field('Name', name), field('Push command', push, 'runs in the repo folder via your login shell'), field('Deploy command', deploy)],
    actions: [
      { label: 'Remove from workbench', class: 'danger', onClick: () => api('PATCH', '/api/repos', { path: repo.path, remove: true }) },
      { label: 'Cancel' },
      { label: 'Save', class: 'primary', onClick: () => api('PATCH', '/api/repos', { path: repo.path, name: name.value, push: push.value, deploy: deploy.value }) },
    ],
  });
}

function addRepoDialog() {
  const input = h('input', { placeholder: '~/Projects/my-repo' });
  modal({
    title: 'Add a repo',
    body: [field('Folder path', input, 'absolute or ~/…')],
    actions: [{ label: 'Cancel' }, { label: 'Add', class: 'primary', onClick: () => api('POST', '/api/repos', { path: input.value }).catch((e) => { toast(e.message, 'err'); return false; }) }],
  });
}

// ---------------------------------------------------------------- settings
function settingsDialog() {
  const c = S.config;
  const review = h('textarea', { rows: 12, value: c.prompts.review });
  const feedback = h('textarea', { rows: 8, value: c.prompts.feedback });
  const root = h('input', { value: c.workspaceRoot });
  const autoSubmit = h('input', { type: 'checkbox', checked: c.autoSubmit });
  const inlineMax = h('input', { type: 'number', value: c.inlineDiffMaxLines, style: { width: '90px' } });
  const fontSize = h('input', { type: 'number', step: '0.5', value: localStorage.getItem('aw.fontSize') || 12.5, style: { width: '70px' } });
  const agentRows = c.agents.map((a) => ({
    a,
    name: h('input', { value: a.name }),
    command: h('input', { value: a.command, placeholder: 'claude' }),
    prefix: h('input', { value: a.pathPrefix || '', placeholder: 'none' }),
    cwd: h('input', { value: a.cwd || '', placeholder: `(workspace root)` }),
  }));
  const json = h('textarea', { rows: 18 });
  const jsonWrap = h('div', { class: 'hidden' }, field('Raw config', json, S.configPath));
  const doctorOut = h('div', { class: 'doctor' });
  const runDoctor = async () => {
    doctorOut.innerHTML = '';
    doctorOut.append(h('div', { class: 'empty', style: { padding: 0 } }, 'Asking your login shell…'));
    try {
      const d = await api('GET', '/api/doctor');
      doctorOut.innerHTML = '';
      for (const a of d.agents) {
        const row = agentRows.find((r) => r.a.id === a.id);
        const status = a.found
          ? h('span', { class: 'st-A' }, a.via === 'search' ? `✓ not on PATH, will use ${a.program}` : `✓ ${a.program}`)
          : h('span', { class: 'st-D' }, `✕ "${a.command.split(/\s+/)[0]}" not found`);
        doctorOut.append(h('div', { class: 'doctor-row' }, h('b', {}, a.name), status,
          ...a.alternatives.filter((p) => p !== a.program).map((p) => h('button', { class: 'ghost small', title: 'Use this binary', onclick: () => { row.command.value = p + (a.command.match(/\s.*$/s)?.[0] || ''); } }, `use ${p}`))));
      }
      if (d.inheritedVars.length) {
        doctorOut.append(h('div', { class: 'empty', style: { padding: '4px 0 0' } },
          `The workbench was started with ${d.inheritedSummary} set (probably from inside another agent or IDE terminal). Agent panes get a clean login environment, so these are not passed on.`));
      }
    } catch (e) { doctorOut.innerHTML = ''; doctorOut.append(h('div', { class: 'st-D' }, e.message)); }
  };
  const doctorBox = h('div', { class: 'field' },
    h('span', {}, 'Agent CLIs ', h('button', { class: 'ghost small', onclick: runDoctor }, 'check again')),
    doctorOut);
  setTimeout(runDoctor, 0);
  const reset = (which, area) => h('button', { class: 'ghost small', onclick: () => { area.value = S.defaultPrompts[which]; } }, 'reset to default');

  modal({
    title: 'Settings',
    body: [
      field('Workspace root', root, 'agents start here; repos directly inside are auto-detected when none are listed'),
      h('div', { class: 'field' }, h('span', {}, 'Agents'),
        h('div', { class: 'grid3' }, h('span', { class: 'hdr' }, 'Name'), h('span', { class: 'hdr' }, 'Command'), h('span', { class: 'hdr' }, 'Path prefix'), h('span', { class: 'hdr' }, 'Working dir'),
          agentRows.flatMap((r) => [r.name, r.command, r.prefix, r.cwd]))),
      doctorBox,
      h('div', { class: 'field' },
        h('span', {}, 'Review request prompt ', reset('review', review)),
        h('span', { class: 'help' }, 'Variables: {{dev}} {{round}} {{changed_files}} {{diff}} {{diff_file}} {{review_file}} {{custom}}'),
        review),
      h('div', { class: 'field' },
        h('span', {}, 'Send-back-to-dev prompt ', reset('feedback', feedback)),
        h('span', { class: 'help' }, 'Variables: {{round}} {{reviewers}} {{reviews}} {{custom}}'),
        feedback),
      h('div', { style: { display: 'flex', gap: '18px', alignItems: 'center', flexWrap: 'wrap' } },
        h('label', { class: 'check', style: { display: 'flex', gap: '6px', alignItems: 'center' } }, autoSubmit, 'Press Enter after pasting prompts'),
        h('label', { style: { display: 'flex', gap: '6px', alignItems: 'center' } }, 'Inline diffs up to', inlineMax, 'lines'),
        h('label', { style: { display: 'flex', gap: '6px', alignItems: 'center' } }, 'Terminal font size', fontSize),
        h('button', { class: 'ghost small', onclick: () => { json.value = JSON.stringify(collect(), null, 2); jsonWrap.classList.toggle('hidden'); } }, 'Edit raw JSON…')),
      jsonWrap,
    ],
    actions: [{ label: 'Cancel' }, {
      label: 'Save', class: 'primary', onClick: async () => {
        let next;
        try { next = jsonWrap.classList.contains('hidden') ? collect() : JSON.parse(json.value); } catch (e) { toast(`Invalid JSON: ${e.message}`, 'err'); return false; }
        localStorage.setItem('aw.fontSize', fontSize.value);
        const commandsChanged = next.agents.some((a) => c.agents.find((o) => o.id === a.id)?.command !== a.command || (c.agents.find((o) => o.id === a.id)?.cwd || '') !== (a.cwd || ''));
        await api('PUT', '/api/config', next).catch((e) => { toast(e.message, 'err'); throw e; });
        toast(commandsChanged ? 'Saved. Restart a pane (↻) to use its new command or folder.' : 'Saved.', 'ok');
      },
    }],
  });

  function collect() {
    return {
      ...c,
      workspaceRoot: root.value,
      autoSubmit: autoSubmit.checked,
      inlineDiffMaxLines: Number(inlineMax.value) || 300,
      prompts: { ...c.prompts, review: review.value, feedback: feedback.value },
      agents: agentRows.map((r) => {
        const out = { ...r.a, name: r.name.value, command: r.command.value, pathPrefix: r.prefix.value };
        if (r.cwd.value.trim()) out.cwd = r.cwd.value.trim(); else delete out.cwd;
        return out;
      }),
    };
  }
}

// ---------------------------------------------------------------- boot
async function reloadState() {
  const st = await api('GET', '/api/state');
  const agentsChanged = JSON.stringify(st.agents.map((a) => [a.id, a.name, a.color, a.cwd])) !== JSON.stringify(S.agents.map((a) => [a.id, a.name, a.color, a.cwd]));
  const reposChanged = JSON.stringify(st.repos.map((r) => r.path)) !== JSON.stringify(S.repos.map((r) => r.path));
  S.config = st.config;
  S.configPath = st.configPath;
  S.defaultPrompts = st.defaultPrompts;
  S.agents = st.agents;
  S.repos = st.repos;
  S.loop = st.loop;
  if (agentsChanged) buildPanes();
  else for (const a of S.agents) { const p = S.panes[a.id]; if (p) $('.pname', p.el).textContent = a.name; }
  await refreshChanges();
  if (reposChanged || !$('#tree').children.length) renderTree();
  renderLoop();
  for (const j of st.jobs || []) if (!jobEls[j.id]) onJobMessage({ type: 'job', job: j });
}

function wireUi() {
  for (const b of document.querySelectorAll('.tabs button[data-tab]')) {
    b.addEventListener('click', () => {
      for (const x of document.querySelectorAll('.tabs button[data-tab]')) x.classList.toggle('active', x === b);
      $('#tab-files').classList.toggle('hidden', b.dataset.tab !== 'files');
      $('#tab-changes').classList.toggle('hidden', b.dataset.tab !== 'changes');
      if (b.dataset.tab === 'changes') refreshChanges();
    });
  }
  $('#tree-filter').addEventListener('input', debounce(applyFilter, 120));
  $('#btn-add-repo').onclick = addRepoDialog;
  $('#btn-settings').onclick = settingsDialog;
  $('#btn-layout').onclick = () => toggleFocusLayout();
  $('#btn-review').onclick = () => guarded(requestReview);
  $('#btn-feedback').onclick = () => guarded(sendFeedback);
  $('#round-badge').onclick = roundDialog;
  $('#btn-new-task').onclick = newTask;
  $('#viewer-close').onclick = closeViewer;
  $('#viewer-insert').onclick = () => viewerPath && insertPath(S.activeId, viewerPath);
  $('#jobs-head').onclick = () => {
    const c = $('#jobs').classList.toggle('collapsed');
    $('#btn-jobs-toggle').textContent = c ? '▴' : '▾';
  };
  const saveTitle = debounce(async () => {
    const title = S.pendingTitle;
    await api('POST', '/api/loop', { title }).catch(() => {});
    if (S.pendingTitle === title) S.pendingTitle = null;
  }, 400);
  $('#task-title').addEventListener('input', (e) => { S.pendingTitle = e.target.value; saveTitle(); });
  $('#modal').addEventListener('mousedown', (e) => { if (e.target.id === 'modal') $('#modal').classList.add('hidden'); });
  $('#preview-toggle').checked = localStorage.getItem('aw.preview') === '1';
  $('#preview-toggle').onchange = (e) => localStorage.setItem('aw.preview', e.target.checked ? '1' : '');
  $('#custom-line').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); guarded(S.loop.phase === 'reviewing' ? sendFeedback : requestReview); }
  });
  if (localStorage.getItem('aw.focus')) toggleFocusLayout(true);

  // Sidebar resize
  const rz = $('#resizer');
  const saved = localStorage.getItem('aw.sidebar');
  if (saved) document.documentElement.style.setProperty('--sidebar-w', saved);
  rz.addEventListener('mousedown', (e) => {
    e.preventDefault();
    rz.classList.add('drag');
    const move = (ev) => document.documentElement.style.setProperty('--sidebar-w', `${Math.max(180, Math.min(700, ev.clientX))}px`);
    const up = () => {
      rz.classList.remove('drag');
      localStorage.setItem('aw.sidebar', getComputedStyle(document.documentElement).getPropertyValue('--sidebar-w'));
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });

  // Shortcuts. Captured before xterm so they work while a terminal has focus.
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('#modal').classList.contains('hidden')) { $('#modal').classList.add('hidden'); e.preventDefault(); return; }
      if (!$('#viewer').classList.contains('hidden')) { closeViewer(); e.preventDefault(); return; }
    }
    if (e.altKey && !e.metaKey && !e.ctrlKey && /^Digit[0-9]$/.test(e.code)) {
      e.preventDefault(); e.stopPropagation();
      const n = Number(e.code.slice(5));
      if (n === 0) return toggleFocusLayout();
      const a = S.agents[n - 1];
      if (a) setActive(a.id);
      return;
    }
    if (e.ctrlKey && e.shiftKey && !e.metaKey) {
      if (e.code === 'KeyR') { e.preventDefault(); e.stopPropagation(); guarded(requestReview); }
      if (e.code === 'KeyF') { e.preventDefault(); e.stopPropagation(); guarded(sendFeedback); }
    }
  }, true);
}

wireUi();
await reloadState();
connect();
setInterval(refreshChanges, 4000);
