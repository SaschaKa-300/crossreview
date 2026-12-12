import { Terminal } from '/vendor/xterm/lib/xterm.mjs';
import { FitAddon } from '/vendor/addon-fit/lib/addon-fit.mjs';
import { WebLinksAddon } from '/vendor/addon-web-links/lib/addon-web-links.mjs';

// ---------------------------------------------------------------- helpers
const $ = (s, el = document) => el.querySelector(s);
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
/** Shortcut labels: ⌃⇧R on a Mac, Ctrl+Shift+R elsewhere. */
const keyLabel = (s) => (IS_MAC ? s : String(s).replace(/⌃⇧/g, 'Ctrl+Shift+').replace(/⌥(?=[0-9A-Z])/g, 'Alt+').replace(/⌥/g, 'Alt').replace(/⌘/g, 'Ctrl+'));
function localizeKeys(root = document) {
  if (IS_MAC) return;
  for (const el of root.querySelectorAll('[title]')) el.title = keyLabel(el.title);
  for (const el of root.querySelectorAll('kbd')) el.textContent = keyLabel(el.textContent);
}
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
  // Every request carries the current thread; endpoints that don't care ignore it.
  if (S.thread) url += (url.includes('?') ? '&' : '?') + 't=' + encodeURIComponent(S.thread);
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
// Paths come from the server in the OS's own form (backslashes on Windows).
const SEP = () => S.sep || '/';
const joinPath = (dir, rel) => dir.replace(/[\\/]+$/, '') + SEP() + rel.replace(/\//g, SEP());
const relTo = (base, p) => {
  if (!base) return p;
  const b = /[\\/]$/.test(base) ? base : base + SEP();
  if (p === base) return '.';
  const win = SEP() === '\\';
  const starts = win ? p.toLowerCase().startsWith(b.toLowerCase()) : p.startsWith(b);
  return starts ? p.slice(b.length) : p;
};
const basename = (p) => p.split(/[\\/]/).filter(Boolean).pop() || p;
const tilde = (p) => (S.home && p.startsWith(S.home) ? '~' + p.slice(S.home.length) : p);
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
  repo: localStorage.getItem('aw.repo') || '*', // current repo: its path, or "*" for all repos
  thread: null, // current thread id
  threads: [], // open (not archived) threads of the current repo
  running: {}, // thread id -> last terminal output time
  usage: {},
  panes: {}, // id -> { term, fit, el, marker }
  sock: null,
};
const termId = (agentId) => `${S.thread}|${agentId}`;
const paneFor = (tid) => {
  const i = String(tid).lastIndexOf('|');
  return tid.slice(0, i) === S.thread ? S.panes[tid.slice(i + 1)] : null;
};
const currentRepo = () => S.repos.find((r) => r.path === S.repo) || null;

// ---------------------------------------------------------------- websocket
function connect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  S.sock = ws;
  ws.onopen = () => {
    for (const id of Object.keys(S.panes)) attachPane(id);
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    const pane = msg.id ? paneFor(msg.id) : null;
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
        if (pane) { pane.term.write(msg.data); markBusy(msg.id.slice(msg.id.lastIndexOf('|') + 1)); }
        break;
      case 'exit':
        if (pane) pane.term.write(`\r\n\x1b[90m[process exited with code ${msg.exitCode}. Use ↻ to restart]\x1b[0m\r\n`);
        break;
      case 'thread': {
        const t = msg.thread;
        if (t.id === S.thread) { S.loop = t; renderLoop(); }
        if (t.repo === S.repo) {
          const i = S.threads.findIndex((x) => x.id === t.id);
          if (t.archived) { if (i >= 0) S.threads.splice(i, 1); }
          else if (i >= 0) S.threads[i] = t;
          else S.threads.push(t);
          renderThreadTabs();
        }
        if (!$('#tab-threads').classList.contains('hidden')) loadThreadList();
        break;
      }
      case 'thread-deleted':
        S.threads = S.threads.filter((t) => t.id !== msg.id);
        if (msg.id === S.thread) { S.thread = null; if (S.threads[0]) selectThread(S.threads[0].id); else newThread(); }
        else renderThreadTabs();
        if (!$('#tab-threads').classList.contains('hidden')) loadThreadList();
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
const send = (msg) => S.sock?.readyState === 1 && S.sock.send(JSON.stringify(msg));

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
        h('span', { class: 'cwd', title: agent.cwd }, tilde(agent.cwd)),
        h('div', { class: 'spacer' }),
        h('button', { class: 'ghost small', title: 'Focus this pane (Alt+number)', onclick: () => { setActive(agent.id); toggleFocusLayout(true); } }, '⤢'),
        h('button', { class: 'ghost small', title: `Restart ${agent.command}`, onclick: () => restartPane(agent.id) }, '↻'),
        h('button', { class: 'ghost small', title: 'Open a plain shell here instead', onclick: () => restartPane(agent.id, true) }, '>_'),
      ),
      body,
    );
    wrap.append(el);

    const term = new Terminal({
      fontFamily: "'JetBrains Mono', 'SF Mono', Menlo, 'Cascadia Mono', Consolas, monospace",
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
    if (!IS_MAC) {
      // Windows/Linux habits: Ctrl+C copies when text is selected (else it interrupts), Ctrl+V and
      // Ctrl+Shift+V paste, Ctrl+Shift+C copies.
      term.attachCustomKeyEventHandler((e) => {
        if (e.type !== 'keydown' || !e.ctrlKey || e.altKey || e.metaKey) return true;
        const k = e.key.toLowerCase();
        if (k === 'c' && (e.shiftKey || term.hasSelection())) {
          if (term.hasSelection()) navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
          if (!e.shiftKey) term.clearSelection();
          e.preventDefault();
          return false;
        }
        if (k === 'v') return false; // let the browser's paste event reach the terminal
        return true;
      });
    }
    term.onData((data) => send({ type: 'input', id: termId(agent.id), data }));
    term.textarea?.addEventListener('focus', () => setActive(agent.id, false));
    const pane = { term, fit, el, marker: null };
    S.panes[agent.id] = pane;

    new ResizeObserver(debounce(() => {
      try { fit.fit(); } catch {}
      send({ type: 'resize', id: termId(agent.id), cols: term.cols, rows: term.rows });
    }, 60)).observe(body);

    el.addEventListener('mousedown', () => setActive(agent.id, false));
    // Drop a path from the file tree / changes list.
    el.addEventListener('dragover', (e) => {
      const t = e.dataTransfer.types;
      if (t.includes('text/x-aw-path') || t.includes('Files')) { e.preventDefault(); el.classList.add('drop'); }
    });
    el.addEventListener('dragleave', () => el.classList.remove('drop'));
    el.addEventListener('drop', (e) => {
      el.classList.remove('drop');
      const p = e.dataTransfer.getData('text/x-aw-path');
      if (p) { e.preventDefault(); insertPath(agent.id, p); return; }
      const files = [...(e.dataTransfer.files || [])];
      if (files.length) { e.preventDefault(); attachFiles(agent.id, files); }
    });
    // Pictures (a screenshot, an image copied in a browser) and files copied in Finder/Explorer.
    el.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.items || [])].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      attachFiles(agent.id, files);
    }, true);
    if (S.sock?.readyState === 1) attachPane(agent.id);
  }
  setActive(S.activeId, false);
  renderRoles();
}

function attachPane(id) {
  const p = S.panes[id];
  if (!p) return;
  try { p.fit.fit(); } catch {}
  send({ type: 'attach', id: termId(id), cols: p.term.cols, rows: p.term.rows });
}

async function restartPane(id, shellOnly = false) {
  const p = S.panes[id];
  await api('POST', '/api/terminal/restart', { id: termId(id), shellOnly, cols: p.term.cols, rows: p.term.rows });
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
  send({ type: 'input', id: termId(agentId), data: `\x1b[200~${text}\x1b[201~` });
  setActive(agentId);
  toast(`→ ${agent.name}: ${text.trim()}`);
}

/** Save pasted/dropped files on the server and paste their paths into the agent, like a terminal does. */
async function attachFiles(agentId, files) {
  const agent = S.agents.find((a) => a.id === agentId);
  const id = termId(agentId);
  const paths = [];
  for (const f of files) {
    try {
      const res = await fetch(`/api/attachment?id=${encodeURIComponent(id)}&name=${encodeURIComponent(f.name || '')}`, {
        method: 'POST', headers: { 'X-Workbench': '1', 'Content-Type': f.type || 'application/octet-stream' }, body: f,
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || res.statusText);
      paths.push(/\s/.test(j.path) ? `"${j.path}"` : j.path);
    } catch (e) { toast(`Could not attach ${f.name || 'the picture'}: ${e.message}`, 'err'); }
  }
  if (!paths.length) return;
  const text = `${paths.join(' ')} `;
  send({ type: 'input', id, data: `\x1b[200~${text}\x1b[201~` });
  setActive(agentId);
  toast(`→ ${agent?.name || agentId}: ${paths.length === 1 ? 'picture attached' : `${paths.length} files attached`}`);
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
    tree.append(h('div', { class: 'empty' }, `No repos found in ${S.config.workspaceRoot}. Add one from the repo menu in the top left, or set workspaceRoot in Settings.`));
    return;
  }
  const cur = currentRepo();
  if (cur && !expanded.has(cur.path)) { expanded.add(cur.path); saveExpanded(); }
  const ordered = cur ? [cur, ...S.repos.filter((r) => r !== cur)] : S.repos;
  ordered.forEach((r, i) => {
    if (cur && i === 1) tree.append(h('div', { class: 'group-label' }, 'Other repos'));
    const ch = S.changes.find((c) => c.path === r.path);
    tree.append(fileNode({ name: r.name, path: r.path, dir: true }, 0, { root: true, branch: ch?.branch || '' }));
  });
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
      S.changeIndex.set(joinPath(r.path, f.path), f.status);
      total++;
    }
  }
  $('#changes-count').textContent = total || '';
  if (S.repo !== '*') $('#repo-branch').textContent = S.changes.find((c) => c.path === S.repo)?.branch ? `⎇ ${S.changes.find((c) => c.path === S.repo).branch}` : '';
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
  const sorted = [...S.changes].sort((a, b) => (b.path === S.repo) - (a.path === S.repo) || (b.files?.length || 0) - (a.files?.length || 0));
  sorted.forEach((r, i) => { if (S.repo !== '*' && i === 1) box.append(h('div', { class: 'group-label' }, 'Other repos')); renderRepoCard(r); });
  function renderRepoCard(r) {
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
        const abs = joinPath(r.path, f.path);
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
  void 0;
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
    const title = `${tilde(p)}  ·  ${(f.size / 1024).toFixed(1)} KB${f.truncated ? ' (truncated)' : ''}`;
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
    openViewer(`${repo.name}/${f.path}  ·  diff vs ${repo.base}`, node, joinPath(repo.path, f.path));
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
  S.loop = await api('PATCH', `/api/threads/${S.thread}`, patch);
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
        actions: [{ label: 'Cancel' }, { label: keyLabel('Send ⌘↵'), class: 'primary', onClick: () => doReview(reviewers, custom, Object.fromEntries(reviewers.map((id) => [id, areas[id].value]))) }],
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
      actions: [{ label: 'Cancel' }, { label: keyLabel('Send ⌘↵'), class: 'primary', onClick: () => doFeedback({ custom, text: area.value }).catch((e) => { toast(e.message, 'err'); return false; }) }],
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

async function newThread(title = '') {
  const t = await api('POST', '/api/threads', { repo: S.repo, title });
  if (!S.threads.some((x) => x.id === t.id)) S.threads.push(t);
  await selectThread(t.id);
  $('#task-title').focus();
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
      actions: [{ label: 'Cancel' }, { label: keyLabel('Deploy ⌘↵'), class: 'primary', onClick: go }],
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
      label: keyLabel('Commit ⌘↵'), class: 'primary',
      onClick: () => api('POST', '/api/jobs', { repo: repo.path, kind: 'commit', message: input.value }).catch((e) => { toast(e.message, 'err'); return false; }),
    }],
  });
}

const REPO_COLORS = ['#e5484d', '#f76b15', '#ffc53d', '#46a758', '#12a594', '#0090ff', '#3e63dd', '#8e4ec6', '#d6409f', '#a18072', '#6e7781', '#1f2937'];

function repoSettings(repo) {
  const name = h('input', { value: repo.name });
  const push = h('input', { value: repo.push || '', placeholder: 'git push' });
  const deploy = h('input', { value: repo.deploy || '', placeholder: 'e.g. npm run deploy, vercel --prod, fly deploy' });
  let color = repo.color;
  let logo = repo.logo || '';
  const preview = h('span');
  const colorInput = h('input', { type: 'color', value: color, style: { width: '36px', height: '28px', padding: '0 2px' } });
  const swatches = h('div', { class: 'swatches' });
  const emoji = h('input', { placeholder: 'emoji, e.g. 🚀', value: /^(data:|https?:)/.test(logo) ? '' : logo, style: { width: '130px' } });
  const file = h('input', { type: 'file', accept: 'image/*', class: 'hidden' });
  const redraw = () => {
    preview.replaceChildren(logoEl({ ...repo, color, logo, detectedLogo: !logo && repo.detectedLogo }, 'lg'));
    swatches.replaceChildren(...REPO_COLORS.map((c) => h('span', { class: `swatch ${c === color ? 'on' : ''}`, style: { background: c }, onclick: () => { color = c; colorInput.value = c; redraw(); } })), colorInput);
  };
  colorInput.oninput = () => { color = colorInput.value; redraw(); };
  emoji.oninput = () => { logo = emoji.value.trim(); redraw(); };
  file.onchange = async () => {
    const f = file.files[0];
    if (!f) return;
    logo = await shrinkImage(f, 96);
    emoji.value = '';
    redraw();
  };
  redraw();
  modal({
    title: `Repo settings · ${tilde(repo.path)}`,
    body: [
      h('div', { class: 'logo-edit' }, preview,
        h('div', { class: 'field', style: { flex: 1 } }, h('span', {}, 'Logo'),
          h('div', { class: 'logo-edit' }, emoji,
            h('button', { onclick: () => file.click() }, 'Upload image…'),
            h('button', { class: 'ghost', onclick: () => { logo = ''; emoji.value = ''; redraw(); } }, repo.detectedLogo ? 'Use logo found in repo' : 'Use initial'),
            file))),
      h('div', { class: 'field' }, h('span', {}, 'Color', h('span', { class: 'help' }, ' · tints the header bar while you are in this repo')), swatches),
      field('Name', name),
      field('Push command', push, 'runs in the repo folder via your login shell'),
      field('Deploy command', deploy),
    ],
    actions: [
      { label: 'Hide from workbench', class: 'danger', onClick: () => api('PATCH', '/api/repos', { path: repo.path, remove: true }) },
      { label: 'Cancel' },
      { label: 'Save', class: 'primary', onClick: () => api('PATCH', '/api/repos', { path: repo.path, name: name.value, push: push.value, deploy: deploy.value, color, logo }) },
    ],
  });
}

/** Downscale an uploaded logo to a small PNG data URL so it fits in the config file. */
function shrinkImage(fileObj, size) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(fileObj);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, size / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.width * scale));
      c.height = Math.max(1, Math.round(img.height * scale));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/png'));
    };
    img.onerror = reject;
    img.src = url;
  });
}

async function pickFolders(opts) {
  toast('Opening the folder picker… (check your Dock if it opens behind the browser)');
  const { paths } = await api('POST', '/api/pick-folder', opts);
  return paths;
}

function addRepoDialog() {
  const input = h('input', { placeholder: '~/Projects/my-repo', style: { flex: 1 } });
  const close = modal({
    title: 'Add repos',
    body: [
      h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
        h('button', { class: 'primary', onclick: async () => {
          try {
            const paths = await pickFolders({ prompt: 'Choose one or more repo folders', multiple: true });
            if (!paths.length) return;
            const { added } = await api('POST', '/api/repos/many', { paths });
            toast(`Added ${added.map(basename).join(', ')}`, 'ok');
            close();
            if (added.length === 1) selectRepo(added[0]);
          } catch (e) { toast(e.message, 'err'); }
        } }, navigator.platform.startsWith('Win') ? 'Choose in Explorer…' : 'Choose in Finder…'),
        h('span', { class: 'empty', style: { padding: 0 } }, 'you can select several folders at once')),
      field('…or type a path', input, 'absolute or ~/…'),
    ],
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
  // ---- Agents: any number of CLIs, each can be switched off, reordered or removed.
  const makeRow = (a) => ({
    a,
    enabled: h('input', { type: 'checkbox', checked: a.enabled !== false, title: 'Show this agent' }),
    color: h('input', { type: 'color', value: a.color || '#6aa5ff', title: 'Pane color' }),
    name: h('input', { value: a.name, placeholder: 'Name' }),
    command: h('input', { value: a.command, placeholder: 'command, e.g. claude --model opus' }),
    prefix: h('input', { value: a.pathPrefix || '', placeholder: 'none' }),
    cont: h('input', { value: a.continueArgs || '', placeholder: a.id === 'claude' || a.id === 'codex' ? 'automatic' : 'e.g. --continue' }),
    cwd: h('input', { value: a.cwd || '', placeholder: '(repo / workspace root)' }),
  });
  let agentRows = c.agents.map(makeRow);
  const agentList = h('div', { class: 'agent-list' });
  const drawAgents = () => {
    agentList.replaceChildren(
      h('div', { class: 'agent-row hdr' }, h('span'), h('span'), h('span', {}, 'Name'), h('span', {}, 'Command'), h('span', { title: 'Put in front of inserted paths, e.g. @ for @-mentions' }, 'Path prefix'), h('span', { title: 'Flags that reopen the last conversation when a thread is reopened' }, 'Resume flags'), h('span', {}, 'Working dir'), h('span')),
      ...agentRows.map((r, i) => h('div', { class: `agent-row ${r.enabled.checked ? '' : 'off'}` },
        r.enabled, r.color, r.name, r.command, r.prefix, r.cont, r.cwd,
        h('span', { class: 'row-acts' },
          h('button', { class: 'ghost small', title: 'Move left', disabled: i === 0, onclick: () => { [agentRows[i - 1], agentRows[i]] = [agentRows[i], agentRows[i - 1]]; drawAgents(); } }, '↑'),
          h('button', { class: 'ghost small', title: 'Remove', onclick: () => { agentRows.splice(i, 1); drawAgents(); } }, '✕')))),
    );
    for (const r of agentRows) r.enabled.onchange = drawAgents;
  };
  const addAgent = (preset) => {
    let id = preset.id || 'agent';
    const taken = new Set(agentRows.map((r) => r.a.id));
    for (let n = 2; taken.has(id); n++) id = `${preset.id || 'agent'}-${n}`;
    const { install, ...rest } = preset;
    agentRows.push(makeRow({ ...rest, id, enabled: true }));
    drawAgents();
    agentRows[agentRows.length - 1].name.focus();
    if (install) toast(`If ${preset.name} isn't installed yet: ${install}`);
  };
  const presetPick = h('select', { onchange: (e) => {
    const v = e.target.value;
    e.target.value = '';
    if (v === '__custom') addAgent({ id: 'custom', name: 'My CLI', command: '', pathPrefix: '', color: '#6aa5ff' });
    else if (v) addAgent(S.presets.find((p) => p.id === v));
  } },
  h('option', { value: '' }, '+ Add agent…'),
  ...(S.presets || []).map((p) => h('option', { value: p.id }, `${p.name} (${p.command})`)),
  h('option', { value: '__custom' }, 'Any other CLI…'));
  drawAgents();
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
        if (!row) continue;
        const status = a.found
          ? h('span', { class: 'st-A' }, a.via === 'search' ? `✓ not on PATH, will use ${a.program}` : `✓ ${a.program}`)
          : h('span', { class: 'st-D' }, `✕ "${a.command.split(/\s+/)[0]}" not found`);
        doctorOut.append(h('div', { class: 'doctor-row' }, h('b', {}, a.name), status,
          ...a.alternatives.filter((p) => p !== a.program).map((p) => h('button', { class: 'ghost small', title: 'Use this binary', onclick: () => { row.command.value = p + (a.command.match(/\s.*$/s)?.[0] || ''); } }, `use ${p}`))));
      }
      if (!d.git) {
        doctorOut.append(h('div', { class: 'st-D', style: { padding: '4px 0 0' } },
          'git was not found. The Changes list, diffs and commits need it. Install Git (on Windows: Git for Windows, which Claude Code also needs) and restart Crossreview.'));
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
      field('Workspace root', h('div', { style: { display: 'flex', gap: '6px' } }, Object.assign(root, { style: 'flex:1' }),
        h('button', { onclick: async () => { try { const [p] = await pickFolders({ prompt: 'Folder that holds your repos', start: root.value }); if (p) root.value = p; } catch (e) { toast(e.message, 'err'); } } }, 'Browse…')),
        'the folder that holds your repos; git repos directly inside it appear automatically'),
      h('div', { class: 'field' }, h('span', {}, 'Agents', h('span', { class: 'help' }, ' · one pane per enabled agent, in this order')), agentList, h('div', {}, presetPick)),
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
        const out = { ...r.a, name: r.name.value.trim() || r.a.id, command: r.command.value.trim(), pathPrefix: r.prefix.value, color: r.color.value, enabled: r.enabled.checked };
        if (r.cwd.value.trim()) out.cwd = r.cwd.value.trim(); else delete out.cwd;
        if (r.cont.value.trim()) out.continueArgs = r.cont.value.trim(); else delete out.continueArgs;
        return out;
      }),
    };
  }
}

// ---------------------------------------------------------------- boot
async function reloadState({ rebuild = false } = {}) {
  const st = await api('GET', '/api/state');
  const agentsChanged = JSON.stringify(st.agents.map((a) => [a.id, a.name, a.color, a.cwd])) !== JSON.stringify(S.agents.map((a) => [a.id, a.name, a.color, a.cwd]));
  const reposChanged = JSON.stringify(st.repos.map((r) => [r.path, r.name, r.color, r.logo])) !== JSON.stringify(S.repos.map((r) => [r.path, r.name, r.color, r.logo]));
  S.config = st.config;
  S.home = st.home;
  S.sep = st.sep;
  S.configPath = st.configPath;
  S.defaultPrompts = st.defaultPrompts;
  S.agents = st.agents;
  S.presets = st.presets;
  S.repos = st.repos;
  S.running = st.running || {};
  if (st.thread) S.loop = st.thread;
  if (S.repo !== '*' && !S.repos.some((r) => r.path === S.repo)) { await selectRepo('*'); return; }
  if (agentsChanged || rebuild) { buildPanes(); if (agentsChanged) refreshUsage(); }
  else for (const a of S.agents) { const p = S.panes[a.id]; if (p) $('.pname', p.el).textContent = a.name; }
  applyRepoTheme();
  await refreshChanges();
  if (reposChanged || rebuild || !$('#tree').children.length) renderTree();
  renderLoop();
  renderThreadTabs();
  renderUsage();
  for (const j of st.jobs || []) if (!jobEls[j.id]) onJobMessage({ type: 'job', job: j });
}

// ---------------------------------------------------------------- repos & threads
function logoEl(repo, size = '') {
  const el = h('span', { class: `logo ${size}`, style: { background: repo?.color || '#3a4352' } });
  if (!repo) { el.textContent = '∗'; return el; }
  const logo = repo.logo || '';
  if (/^(data:|https?:)/.test(logo)) { el.style.background = 'transparent'; el.append(h('img', { src: logo, alt: '' })); }
  else if (logo) { el.style.background = 'transparent'; el.textContent = logo; }
  else if (repo.detectedLogo) {
    el.style.background = 'transparent';
    const img = h('img', { src: `/api/repo-logo?repo=${encodeURIComponent(repo.path)}`, alt: '' });
    img.onerror = () => { img.remove(); el.style.background = repo.color; el.textContent = repo.name[0]?.toUpperCase() || '?'; };
    el.append(img);
  } else el.textContent = repo.name[0]?.toUpperCase() || '?';
  return el;
}

function readableOn(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return '#fff';
  const n = parseInt(m[1], 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return (0.299 * r + 0.587 * g + 0.114 * b) > 160 ? '#111' : '#fff';
}

function applyRepoTheme() {
  const repo = currentRepo();
  document.body.classList.toggle('tinted', !!repo);
  document.body.style.setProperty('--ws-color', repo?.color || '#6aa5ff');
  document.body.style.setProperty('--ws-fg', readableOn(repo?.color));
  const logo = $('#repo-logo');
  logo.replaceWith(Object.assign(logoEl(repo), { id: 'repo-logo' }));
  $('#repo-name').textContent = repo ? repo.name : 'All repos';
  const ch = repo && S.changes.find((c) => c.path === repo.path);
  $('#repo-branch').textContent = ch?.branch ? `⎇ ${ch.branch}` : '';
  document.title = `${repo ? repo.name : 'All repos'} · Crossreview`;
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.content = repo?.color || '#111418';
}

async function selectRepo(key) {
  $('#repo-menu').classList.add('hidden');
  S.repo = key;
  localStorage.setItem('aw.repo', key);
  S.threads = (await api('GET', `/api/threads?repo=${encodeURIComponent(key)}`)).filter((t) => !t.archived);
  const last = localStorage.getItem(`aw.thread.${key}`);
  const pick = S.threads.find((t) => t.id === last) || S.threads[0];
  if (pick) await selectThread(pick.id);
  else await newThread();
  if (!$('#tab-threads').classList.contains('hidden')) loadThreadList();
}

async function selectThread(id) {
  if (id === S.thread && Object.keys(S.panes).length) return;
  send({ type: 'detach' });
  S.thread = id;
  localStorage.setItem(`aw.thread.${S.repo}`, id);
  S.loop = await api('GET', `/api/threads/${id}`);
  if (S.loop.repo !== S.repo) {
    // Opened from search in another repo.
    S.repo = S.loop.repo;
    localStorage.setItem('aw.repo', S.repo);
    S.threads = (await api('GET', `/api/threads?repo=${encodeURIComponent(S.repo)}`)).filter((t) => !t.archived || t.id === id);
  }
  if (!S.threads.some((t) => t.id === id)) S.threads.unshift(S.loop);
  S.loop.archived = false;
  S.pendingTitle = null;
  $('#task-title').value = S.loop.title || '';
  await reloadState({ rebuild: true });
}

function renderThreadTabs() {
  const bar = $('#thread-tabs');
  bar.innerHTML = '';
  const now = Date.now();
  for (const t of S.threads) {
    const dev = S.agents.find((a) => a.id === t.dev);
    const live = S.running[t.id] && now - S.running[t.id] < 4000;
    bar.append(h('div', { class: `ttab ${t.id === S.thread ? 'on' : ''}`, title: `${t.title || 'Untitled thread'}\nDev: ${dev?.name || t.dev} · round ${t.round} · ${t.phase}\nRight-click to rename or delete`, onclick: () => selectThread(t.id), oncontextmenu: (e) => threadMenu(t, e) },
      h('span', { class: 'cdot', style: { width: '7px', height: '7px', borderRadius: '50%', background: dev?.color || '#888' } }),
      h('span', { class: 'tt' }, t.title || 'Untitled thread'),
      t.round > 1 || t.phase !== 'implementing' ? h('span', { class: 'tr' }, `R${t.round}`) : null,
      live ? h('span', { class: 'live', title: 'Agents are producing output' }) : null,
      h('button', { class: 'tx', title: 'Close thread (stops its agents; it stays in Threads history)', onclick: (e) => { e.stopPropagation(); closeThread(t.id); } }, '✕')));
  }
  bar.append(h('button', { class: 'ttab-new', title: keyLabel('New thread in this repo (⌃⇧T)'), onclick: () => newThread() }, '+'));
}

function deleteThread(t) {
  modal({
    title: `Delete “${t.title || 'Untitled thread'}”?`,
    body: [h('div', {}, 'This stops its agents and deletes the thread with its saved terminal output, review files and resume info. It can’t be undone.'),
      h('div', { class: 'empty', style: { padding: 0 } }, 'Your code changes and the agents’ own conversation logs are not touched.')],
    actions: [{ label: 'Cancel' }, { label: 'Delete thread', class: 'primary danger-btn', onClick: () => api('DELETE', `/api/threads/${t.id}`).then(() => toast('Thread deleted.', 'ok')).catch((e) => { toast(e.message, 'err'); return false; }) }],
  });
}

function threadMenu(t, e) {
  e.preventDefault();
  const title = h('input', { value: t.title || '', placeholder: 'Untitled thread' });
  modal({
    title: 'Thread',
    body: [field('Name', title)],
    actions: [
      { label: 'Delete…', class: 'danger', onClick: () => { setTimeout(() => deleteThread(t), 0); } },
      { label: 'Close', onClick: () => closeThread(t.id) },
      { label: 'Save', class: 'primary', onClick: () => api('PATCH', `/api/threads/${t.id}`, { title: title.value }).then((nt) => { if (t.id === S.thread) { S.loop = nt; $('#task-title').value = nt.title; } }) },
    ],
  });
}

async function closeThread(id) {
  const idx = S.threads.findIndex((t) => t.id === id);
  await api('PATCH', `/api/threads/${id}`, { archived: true });
  S.threads = S.threads.filter((t) => t.id !== id);
  if (id === S.thread) {
    const next = S.threads[Math.min(idx, S.threads.length - 1)];
    S.thread = null;
    if (next) await selectThread(next.id); else await newThread();
  } else renderThreadTabs();
}

function openRepoMenu() {
  const menu = $('#repo-menu');
  if (!menu.classList.contains('hidden')) { menu.classList.add('hidden'); return; }
  menu.innerHTML = '';
  const filter = h('input', { placeholder: 'Switch repo…', spellcheck: false });
  const list = h('div');
  const items = [{ path: '*', name: 'All repos', color: '#6aa5ff' }, ...S.repos];
  let sel = 0;
  const draw = () => {
    list.innerHTML = '';
    const q = filter.value.trim().toLowerCase();
    const shown = items.filter((r) => !q || r.name.toLowerCase().includes(q));
    sel = Math.min(sel, shown.length - 1);
    shown.forEach((r, i) => {
      const ch = S.changes.find((c) => c.path === r.path);
      const n = r.path === '*' ? S.changes.reduce((a, c) => a + (c.files?.length || 0), 0) : ch?.files?.length || 0;
      const live = Object.entries(S.running).some(([tid, at]) => Date.now() - at < 4000 && (S.allThreads?.[tid]?.repo === r.path));
      const el = h('div', { class: `repo-item ${r.path === S.repo ? 'current' : ''} ${i === sel ? 'kbd' : ''}`, style: { '--c': r.color }, onclick: () => selectRepo(r.path) },
        r.path === '*' ? logoEl(null) : logoEl(r),
        h('div', { class: 'ri-main' },
          h('span', { class: 'ri-name' }, r.name),
          h('span', { class: 'ri-meta' }, r.path === '*' ? `${S.repos.length} repos` : [ch?.branch ? `⎇ ${ch.branch}` : '', n ? `${n} changed` : 'clean', ch?.ahead ? `↑${ch.ahead}` : ''].filter(Boolean).join(' · '))),
        live ? h('span', { class: 'ri-live', title: 'Agents working' }) : null,
        r.path !== '*' ? h('button', { class: 'ghost small', title: 'Logo, color, push & deploy', onclick: (e) => { e.stopPropagation(); menu.classList.add('hidden'); repoSettings(r); } }, '⚙') : null);
      list.append(el);
      el.dataset.key = r.path;
    });
    return shown;
  };
  filter.addEventListener('input', () => { sel = 0; draw(); });
  filter.addEventListener('keydown', (e) => {
    const shown = items.filter((r) => !filter.value.trim() || r.name.toLowerCase().includes(filter.value.trim().toLowerCase()));
    if (e.key === 'ArrowDown') { sel = Math.min(sel + 1, shown.length - 1); draw(); e.preventDefault(); }
    if (e.key === 'ArrowUp') { sel = Math.max(sel - 1, 0); draw(); e.preventDefault(); }
    if (e.key === 'Enter' && shown[sel]) selectRepo(shown[sel].path);
    if (e.key === 'Escape') menu.classList.add('hidden');
  });
  menu.append(filter, list, h('div', { class: 'menu-sep' }), h('div', { class: 'repo-item', onclick: () => { menu.classList.add('hidden'); addRepoDialog(); } }, h('span', { class: 'logo', style: { background: 'var(--bg3)' } }, '+'), 'Add a repo folder…'));
  draw();
  menu.classList.remove('hidden');
  filter.focus();
}

let threadQueryTimer;
async function loadThreadList() {
  const q = $('#thread-q').value.trim();
  const all = $('#thread-all').checked;
  const url = `/api/threads?${all ? '' : `repo=${encodeURIComponent(S.repo)}&`}q=${encodeURIComponent(q)}`;
  let list;
  try { list = await api('GET', url); } catch (e) { return toast(e.message, 'err'); }
  S.allThreads = Object.fromEntries(list.map((t) => [t.id, t]));
  const box = $('#thread-list');
  box.innerHTML = '';
  if (!list.length) { box.append(h('div', { class: 'empty' }, q ? 'No thread mentions that.' : 'No threads yet.')); return; }
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const day = (ts) => {
    const d = new Date(ts), now = new Date();
    const diff = Math.floor((new Date(now.toDateString()) - new Date(d.toDateString())) / 864e5);
    return diff === 0 ? 'Today' : diff === 1 ? 'Yesterday' : diff < 7 ? 'This week' : d.toLocaleDateString([], { month: 'long', year: 'numeric' });
  };
  let lastGroup = '';
  for (const t of list) {
    const g = day(t.updatedAt);
    if (g !== lastGroup) { box.append(h('div', { class: 'group-label' }, g)); lastGroup = g; }
    const repo = S.repos.find((r) => r.path === t.repo);
    const dev = S.agents.find((a) => a.id === t.dev);
    const snip = h('div', { class: 'th-snip' });
    if (t.snippet && !t.titleMatch) {
      snip.innerHTML = t.snippet.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])).replace(new RegExp(esc(q.replace(/[&<>]/g, '')), 'ig'), (m) => `<mark>${m}</mark>`);
    }
    box.append(h('div', { class: `th-item ${t.id === S.thread ? 'on' : ''} ${t.archived ? 'archived' : ''}`, style: { '--c': repo?.color || '#6aa5ff' }, onclick: () => selectThread(t.id), oncontextmenu: (e) => threadMenu(t, e) },
      h('div', { class: 'th-title' }, all ? logoEl(repo, 'sm') : null, h('span', { class: 't' }, t.title || 'Untitled thread'),
        h('button', { class: 'ghost small th-del', title: 'Delete thread', onclick: (e) => { e.stopPropagation(); deleteThread(t); } }, '🗑')),
      h('div', { class: 'th-meta' }, [all ? (repo?.name || 'All repos') : '', `dev ${dev?.name || t.dev}`, `round ${t.round}`, t.archived ? 'closed' : 'open',
        new Date(t.updatedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })].filter(Boolean).join(' · ')),
      t.snippet && !t.titleMatch ? snip : null));
  }
}

// ---------------------------------------------------------------- plan limits
async function refreshUsage() {
  try { S.usage = await api('GET', '/api/usage'); } catch { return; }
  renderUsage();
}
function renderUsage() {
  for (const a of S.agents) {
    const p = S.panes[a.id];
    if (!p) continue;
    let box = $('.usage', p.el);
    if (!box) { box = h('span', { class: 'usage' }); $('.pane-head .spacer', p.el).before(box); }
    box.innerHTML = '';
    const u = S.usage[a.id];
    if (!u) continue;
    if (!u.available) { box.append(h('span', { class: 'u na', title: u.reason }, 'limits —')); continue; }
    const fmt = (ts) => {
      if (!ts) return '';
      const mins = Math.max(0, Math.round((ts - Date.now()) / 60000));
      return mins < 60 ? `${mins} min` : mins < 48 * 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${Math.round(mins / 1440)} days`;
    };
    for (const w of u.windows) {
      const left = Math.round(w.leftPct);
      const cls = left > 50 ? 'ok' : left > 20 ? 'mid' : 'low';
      box.append(h('span', { class: `u ${cls}`, title: `${w.label === '5h' ? '5-hour' : w.label === 'week' ? 'Weekly' : w.label} limit: ${left}% left${w.resetsAt ? `, resets in ${fmt(w.resetsAt)}` : ''}\nAs of ${new Date(u.updatedAt).toLocaleTimeString()}` }, `${w.label === 'week' ? 'wk' : w.label} ${left}%`));
    }
  }
}

function wireUi() {
  for (const b of document.querySelectorAll('.tabs button[data-tab]')) {
    b.addEventListener('click', () => {
      for (const x of document.querySelectorAll('.tabs button[data-tab]')) x.classList.toggle('active', x === b);
      for (const t of ['threads', 'files', 'changes']) $(`#tab-${t}`).classList.toggle('hidden', b.dataset.tab !== t);
      localStorage.setItem('aw.tab', b.dataset.tab);
      if (b.dataset.tab === 'changes') refreshChanges();
      if (b.dataset.tab === 'threads') { loadThreadList(); $('#thread-q').focus(); }
    });
  }
  $('#tree-filter').addEventListener('input', debounce(applyFilter, 120));
  
  $('#btn-settings').onclick = settingsDialog;
  $('#repo-switch').onclick = openRepoMenu;
  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('#repo-menu, #repo-switch')) $('#repo-menu').classList.add('hidden');
  });
  $('#thread-q').addEventListener('input', debounce(loadThreadList, 200));
  $('#thread-all').onchange = loadThreadList;
  $('#btn-layout').onclick = () => toggleFocusLayout();
  $('#btn-review').onclick = () => guarded(requestReview);
  $('#btn-feedback').onclick = () => guarded(sendFeedback);
  $('#round-badge').onclick = roundDialog;
  $('#btn-new-task').onclick = () => newThread();
  $('#viewer-close').onclick = closeViewer;
  $('#viewer-insert').onclick = () => viewerPath && insertPath(S.activeId, viewerPath);
  $('#jobs-head').onclick = () => {
    const c = $('#jobs').classList.toggle('collapsed');
    $('#btn-jobs-toggle').textContent = c ? '▴' : '▾';
  };
  const saveTitle = debounce(async () => {
    const title = S.pendingTitle;
    if (S.thread) await api('PATCH', `/api/threads/${S.thread}`, { title }).catch(() => {});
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
      if (e.code === 'KeyO') { e.preventDefault(); e.stopPropagation(); openRepoMenu(); }
      if (e.code === 'KeyT') { e.preventDefault(); e.stopPropagation(); newThread(); }
      if (e.code === 'KeyH') { e.preventDefault(); e.stopPropagation(); document.querySelector('.tabs button[data-tab="threads"]').click(); }
    }
  }, true);
}

wireUi();
localizeKeys();
{
  const st = await api('GET', '/api/state');
  S.repos = st.repos;
  if (S.repo !== '*' && !S.repos.some((r) => r.path === S.repo)) S.repo = '*';
}
connect();
await selectRepo(S.repo);
const savedTab = localStorage.getItem('aw.tab');
if (savedTab && savedTab !== 'files') document.querySelector(`.tabs button[data-tab="${savedTab}"]`)?.click();
refreshUsage();
setInterval(refreshChanges, 4000);
setInterval(refreshUsage, 30000);
setInterval(async () => {
  try { S.running = await api('GET', '/api/running'); renderThreadTabs(); } catch {}
}, 5000);
