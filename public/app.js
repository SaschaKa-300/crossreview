import { bindTerminal, guardRightEdge, linesOf, preserveHistory, recentPanes, resizeTerminal } from './terminal-view.js';
import { currentReview, markedReview, finalReply } from './review-text.js';
import DOMPurify from '/vendor/dompurify/purify.es.mjs';
import { workspace } from './layout.js';
import { sourceView } from './source.js';
import { composer, forgetDrafts } from './composer.js';
import { binaryMedia } from './media-formats.js';
import { mediaView } from './media-view.js';
import { repoPins } from './repo-pins.js';
import { palette } from './palette.js';
import { attention } from './attention.js';
import { schedulePanel } from './schedules.js';
import { icon } from './icons.js';
import { Terminal } from '/vendor/xterm/lib/xterm.mjs';
import { FitAddon } from '/vendor/addon-fit/lib/addon-fit.mjs';
import { Unicode11Addon } from '/vendor/addon-unicode11/addon-unicode11.mjs';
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
  const target = $('#modal').open && kind !== 'ok' ? $('#modal .modal-card') : $('#toasts');
  target.append(t);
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
  threadTabs: new Map(),
  usage: {},
  panes: {}, // id -> { term, fit, el, marker }
  sock: null,
};
const pins = repoPins({ $, h, S, logoEl, selectRepo });
const schedules = schedulePanel({ h, api, modal, toast, state: S });
const layout = workspace({ $, h, S, setActive, restartPane, stopPane, toast, readOutput, sendFrom: (id) => guarded(() => sendFeedback({ only: id, forcePreview: true })) });
const inbox = attention({ $, h, S, api, modal, toast, selectThread, setActive, agentName, schedules, basename, closeViewer });
const termId = (agentId) => `${S.thread}|${agentId}`;
const recent = recentPanes();
const paneFor = (tid) => {
  const i = String(tid).lastIndexOf('|');
  const p = S.panes[tid.slice(i + 1)];
  return tid.slice(0, i) === S.thread && p?.id === tid ? p : null;
};
function forgetPanes(thread) {
  recent.forget(thread);
  for (const p of Object.values(S.panes)) if (p.id.startsWith(thread + '|')) p.closed = true;
}
const currentRepo = () => S.repos.find((r) => r.path === S.repo) || null;

// ---------------------------------------------------------------- websocket
let nextAttach = 0;
const terminalFrames = new Set(['snapshot', 'stopped', 'replay', 'grid', 'mark', 'output', 'exit']);
function connect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  S.sock = ws;
  ws.onopen = () => {
    inbox.load().catch((e) => toast(e.message, 'err'));
    schedules.refresh();
    if (S.config) watchChanges();
    $('#connection').textContent = 'Connected';
    $('#connection').classList.add('online');
    for (const id of Object.keys(S.panes)) attachPane(id);
    reportVisible();
  };
  ws.onmessage = (ev) => {
    if (ws !== S.sock) return;
    const msg = JSON.parse(ev.data);
    const pane = msg.id ? paneFor(msg.id) : null;
    // A rapid A → B → A switch can leave several replies for the very
    // same PTY and byte offset in flight. Only the latest subscription
    // can advance our parser. Its replay includes any earlier output.
    if (pane && terminalFrames.has(msg.type)) {
      if ((pane.awaitingReplay || msg.attachId != null) && msg.attachId !== pane.attachId) return;
      if (msg.type !== 'snapshot') pane.awaitingReplay = false;
    }
    switch (msg.type) {
      case 'changes': {
        const repo = S.repos.find((r) => r.path === msg.path);
        if (!repo || (!S.otherRepos && S.repo !== '*' && S.repo !== msg.path)) break;
        const item = { ...repo, ...msg.status };
        const i = S.changes.findIndex((r) => r.path === msg.path);
        if (i < 0) S.changes.push(item);
        else S.changes[i] = item;
        queueChanges();
        break;
      }
      case 'activity':
      case 'inbox':
        inbox.receive(msg);
        if (pane && msg.state === 'reviewed' && S.loop?.phase === 'reviewing') pollReviews();
        break;
      case 'reopen':
        if (S.thread === msg.thread) {
          for (const [id, p] of Object.entries(S.panes)) if (p.stopped) attachPane(id);
        }
        break;
      case 'snapshot':
        if (pane) {
          pane.term.options.disableStdin = true;
          pane.el.classList.remove('missing');
          pane.notice.classList.add('hidden');
          pane.replay(msg);
        }
        break;
      case 'stopped':
        if (pane) {
          pane.suspended = false;
          pane.stopped = true;
          pane.canStart = msg.canStart;
          pane.instance = null;
          pane.asleep = msg.asleep;
          pane.term.options.disableStdin = true;
          pane.el.classList.toggle('missing', !msg.history);
          pane.notice.replaceChildren(h('button', { onclick: () => attachPane(pane.agent.id, true) }, (msg.asleep ? 'Resume ' : 'Start ') + pane.agent.name));
          if (msg.history && pane.agent.kind === 'agy') pane.notice.append('Use /resume after starting to find your conversation.');
          pane.notice.classList.remove('hidden');
          inbox.status();
          updateReviewAction();
        }
        break;
      case 'replay':
        if (pane) {
          pane.stopped = false;
          pane.instance = msg.instance;
          pane.offset = msg.total;
          pane.gridVersion = msg.gridVersion;
          pane.hasOutput = msg.hasOutput;
          pane.composer.mode(msg.shellOnly);
          pane.asleep = false;
          pane.exited = false;
          inbox.status();
          updateReviewAction();
          pane.el.classList.remove('missing');
          pane.notice.classList.add('hidden');
          pane.shellOnly = msg.shellOnly;
          pane.cwd = msg.cwd;
          $('.cwd', pane.el).textContent = tilde(msg.cwd);
          $('.cwd', pane.el).title = msg.cwd;
          renderRoles();
          pane.reply = null;
          pane.replay(msg, () => {
            if (S.loop?.phase === 'reviewing') pane.term.write('', checkReplies);
          });
          if (msg.exited) showExit(pane, msg);
        }
        break;
      case 'grid':
        if (pane && !pane.suspended && pane.instance === msg.instance) {
          pane.gridVersion = msg.gridVersion;
          pane.grid(msg);
        }
        break;
      case 'mark':
        // Queued behind earlier output, so the marker lands exactly where the prompt was pasted.
        if (pane && !pane.suspended) {
          pane.reply = null;
          pane.afterReplay(() => pane.term.write('', () => { pane.marker?.dispose(); pane.marker = pane.term.registerMarker(0); }));
        }
        break;
      case 'output':
        if (pane && !pane.suspended) {
          pane.offset += msg.data.length;
          pane.hasOutput = msg.hasOutput;
          const instance = pane.instance;
          pane.write(msg.data, msg.ack == null ? undefined : () => {
            if (ws === S.sock && !pane.suspended && !pane.disposed && pane.instance === instance) {
              send({ type: 'parsed', id: msg.id, instance, offset: msg.ack });
            }
          });
          if (S.loop?.phase === 'reviewing' && S.loop.reviewers.includes(pane.agent.id)) checkReplies();
        }
        break;
      case 'exit':
        if (pane) showExit(pane, msg);
        break;
      case 'thread': {
        const t = msg.thread;
        if (t.archived) forgetPanes(t.id);
        if (t.id === S.thread) {
          const changeDev = S.loop?.dev !== t.dev;
          S.loop = t;
          if (changeDev && S.panes[t.dev]?.stopped && t.phase !== 'complete') attachPane(t.dev, true);
          renderLoop();
        }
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
        forgetPanes(msg.id);
        forgetDrafts(msg.id);
        drafts.delete(msg.id);
        S.threads = S.threads.filter((t) => t.id !== msg.id);
        if (msg.id === S.thread) { S.thread = null; if (S.threads[0]) selectThread(S.threads[0].id); else newThread(); }
        else renderThreadTabs();
        if (!$('#tab-threads').classList.contains('hidden')) loadThreadList();
        break;
      case 'job':
      case 'job-output':
        onJobMessage(msg);
        break;
      case 'schedules-changed':
        schedules.refresh();
        break;
      case 'config-changed':
        reloadState();
        refreshUsage();
        break;
    }
  };
  ws.onclose = () => {
    for (const p of Object.values(S.panes)) {
      if (!p.instance || p.replaying || p.exited) continue;
      p.suspended = true;
      p.term.options.disableStdin = true;
    }
    $('#connection').classList.remove('online');
    $('#connection').textContent = 'Reconnecting…';
    setTimeout(connect, 1200);
  };
}
const send = (msg) => S.sock?.readyState === 1 && S.sock.send(JSON.stringify(msg));

// ---------------------------------------------------------------- panes
function showExit(pane, msg) {
  const missing = msg.exitCode === 127;
  const name = pane.agent.name;
  pane.exited = true;
  pane.term.options.disableStdin = true;
  inbox.status();
  pane.el.classList.toggle('missing', missing);
  pane.notice.replaceChildren(
    ...(missing ? [icon('terminal', 26)] : []),
    h('strong', {}, missing ? `${name} unavailable` : msg.error || `Process exited (${msg.exitCode})`),
    ...(!missing && pane.agent.kind === 'agy' && !pane.shellOnly ? ['Use /resume after restarting to find your conversation.'] : []),
    ...(missing ? [h('p', {}, `Install ${name} or check the command in Settings. Then restart this pane.`)] : []),
    h('div', { class: 'notice-actions' },
      h('button', { onclick: settingsDialog }, 'Settings'),
      h('button', { onclick: () => restartPane(pane.agent.id) }, icon('retry', 14), 'Restart')));
  pane.notice.classList.remove('hidden');
}

function buildPanes() {
  const wrap = $('#panes');
  // Claim the returning thread before the outgoing panes use the cache budget.
  // A fast round trip can also land back on the still-mounted thread.
  const outgoing = Object.values(S.panes);
  const same = p => p.id === termId(p.agent.id);
  for (const p of outgoing) if (same(p)) recent.put(p);
  const returning = S.agents.map(agent => recent.take(termId(agent.id), agent));
  for (const p of outgoing) if (!same(p)) recent.put(p);
  S.panes = {};
  wrap.replaceChildren();
  if (!S.agents.some((a) => a.id === S.activeId)) S.activeId = S.agents[0]?.id;
  $('#loopbar').classList.toggle('hidden', !S.agents.length);
  if (!S.agents.length) {
    layout.init();
    $('#path-target').textContent = 'No active agent';
    wrap.append(h('div', { class: 'no-agents' }, icon('terminal', 28), h('strong', {}, 'No agents enabled'),
      h('button', { onclick: settingsDialog }, 'Choose agents')));
    return;
  }
  for (const [i, agent] of S.agents.entries()) {
    const id = termId(agent.id);
    if (returning[i]) {
      const p = S.panes[agent.id] = returning[i];
      wrap.append(p.el);
      p.observer.observe($('.pane-body', p.el));
      continue;
    }
    const message = composer({ h, id, name: agent.name, toast,
      activate: () => setActive(agent.id, false),
      submit: (text) => sendMessage(pane, id, text),
    });
    const body = h('div', { class: 'pane-body' });
    const notice = h('div', { class: 'pane-notice hidden' });
    const upload = h('input', { type: 'file', multiple: true, class: 'hidden', onchange: () => {
      if (upload.files.length) attachFiles(pane, [...upload.files]);
      upload.value = '';
    } });
    const btn = (symbol, title, action) => h('button', { class: 'ghost small', title, 'aria-label': title, onclick: action }, icon(symbol, 15));
    const el = h('div', { class: 'pane', 'data-id': agent.id, style: { '--pane-color': agent.color || '#6aa5ff' } },
      h('div', { class: 'pane-head' },
        icon(['claude', 'codex', 'agy'].includes(agent.id) ? agent.id : 'terminal', 18),
        h('span', { class: 'pname', title: `${agent.name} · Alt+${i + 1}` }, agent.name),
        h('span', { class: 'role' }),
        h('div', { class: 'spacer' }),
        h('span', { class: 'state' }),
        btn('more', agent.name + ' options')),
      body, notice, message.el,
      h('div', { class: 'pane-foot' },
        upload, btn('attach', 'Attach files to ' + agent.name, () => upload.click()),
        h('span', { class: 'cwd', title: agent.cwd }, tilde(agent.cwd)),
        h('div', { class: 'spacer' }), h('span', { class: 'usage' })));
    wrap.append(el);

    const term = new Terminal({
      fontFamily: "'JetBrains Mono', 'SF Mono', Menlo, 'Cascadia Mono', Consolas, monospace",
      fontSize: Number(localStorage.getItem('aw.fontSize')) || (S.windows ? 14 : 12.5),
      cursorBlink: true,
      scrollback: 10000,
      reflowCursorLine: true,
      ...(S.windowsBuild ? { windowsPty: { backend: 'conpty', buildNumber: S.windowsBuild } } : {}),
      allowProposedApi: true,
      theme: {
        background: '#0c0e12', foreground: '#d7dce3', cursor: agent.color, selectionBackground: '#394d65',
        black: '#15191f', red: '#ff817d', green: '#69dba6', yellow: '#ebc16b', blue: '#80adff',
        magenta: '#c6a4ff', cyan: '#6edce4', white: '#d7dce3', brightBlack: '#909bab',
        brightRed: '#ff9893', brightGreen: '#8de9b5', brightYellow: '#ffdc93', brightBlue: '#aac6ff',
        brightMagenta: '#dabdff', brightCyan: '#96f0f3', brightWhite: '#f5f7fb',
      },
    });
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = '11';
    guardRightEdge(term);
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    if (!IS_MAC) {
      // Windows/Linux habits: Ctrl+C copies when text is selected (else it interrupts), Ctrl+V and
      // Ctrl+Shift+V paste, Ctrl+Shift+C copies.
      term.attachCustomKeyEventHandler((e) => {
        if (e.type !== 'keydown' || !e.ctrlKey || e.altKey || e.metaKey) return true;
        const k = e.key.toLowerCase();
        if (k === 'c' && (e.shiftKey || term.hasSelection())) {
          if (term.hasSelection()) {
            const selection = term.getSelection();
            if (!navigator.clipboard) toast('Use the browser Copy command for this selection.', 'err');
            else navigator.clipboard.writeText(selection).then(() => {
              if (!e.shiftKey && term.getSelection() === selection) term.clearSelection();
            }).catch(() => toast('Clipboard access was denied. The selection is still available.', 'err'));
          }
          e.preventDefault();
          return false;
        }
        if (k === 'v') return false; // let the browser's paste event reach the terminal
        return true;
      });
    }
    const pane = { id, term, fit, el, notice, agent, composer: message, marker: null };
    const input = (data, binary) => {
      if (pane.instance && pane.attached && !pane.suspended && !pane.replaying && !pane.stopped) {
        send({ type: 'input', id, instance: pane.instance, data, binary });
      }
    };
    term.onData(data => input(data, false));
    // xterm routes legacy mouse reports (including wheel events) separately.
    term.onBinary(data => input(data, true));
    pane.mount = () => {
      if (term.element || pane.disposed) return;
      term.open(body);
      term._core?._coreBrowserService?.onDprChange?.(() => pane.repaint());
      // xterm 6 starts the scrollbar at height zero when opened after writes.
      // Sync it before restoring a saved scroll position on the next frame.
      if (term.buffer.active.baseY) term._core?._viewport?.queueSync?.();
      term.textarea.addEventListener('focus', () => setActive(agent.id, false));
    };
    S.panes[agent.id] = pane;
    pane.resize = ({ cols, rows }) => send({ type: 'resize', id, instance: pane.instance, cols, rows });
    pane.redraw = () => {
      pane.repaint();
      if (pane.instance && !pane.stopped && !pane.exited && !pane.suspended && !pane.shellOnly) {
        send({ type: 'redraw', id, instance: pane.instance });
      }
    };
    const jump = h('button', { class: 'jump-latest', title: 'Jump to latest (Shift+End)', 'aria-label': 'Jump to latest', hidden: true }, icon('down', 16));
    body.append(jump);
    bindTerminal(pane, id, body, jump, () => readOutput(agent.id));

    pane.observer = new ResizeObserver(debounce(() => {
      reportVisible();
      if (term.element) pane.repaint();
    }, 60));
    pane.observer.observe(body);

    el.addEventListener('mousedown', () => { if (!el.classList.contains('folded')) setActive(agent.id, false); });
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
      if (files.length) { e.preventDefault(); attachFiles(pane, files); }
    });
    // Pictures (a screenshot, an image copied in a browser) and files copied in Finder/Explorer.
    el.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files || [])];
      if (!files.length) return;
      // Screenshots and copied images can also include a text fallback.
      e.preventDefault();
      e.stopPropagation();
      attachFiles(pane, files);
    }, true);
  }
  layout.init();
  inbox.status();
  setActive(S.activeId, false);
  renderRoles();
  // Measure only after all siblings, splitters and saved sizes are in place.
  if (S.sock?.readyState === 1) for (const id of Object.keys(S.panes)) attachPane(id);
  reportVisible();
}

async function sendMessage(pane, id, text) {
  const shell = !!pane.shellOnly;
  const socket = S.sock;
  const deadline = Date.now() + 15000;
  let instance = pane.instance;
  let starting = false;
  // Only an explicit send can start an unused pane. Wait for live output,
  // not a saved transcript or an early connection to the login shell.
  while (true) {
    if (socket !== S.sock || socket?.readyState !== 1) throw new Error('Reconnect before sending.');
    if (paneFor(id) !== pane || pane.disposed || shell !== !!pane.shellOnly) throw new Error('Pane changed. Your draft is saved.');
    if (pane.exited) throw new Error('Restart this pane before sending.');
    instance ||= pane.instance;
    if (instance !== pane.instance) throw new Error('Terminal changed. Check the pane and try again.');
    if (pane.stopped && !starting) {
      if (!pane.canStart) throw new Error('Start this pane before sending.');
      starting = true;
      attachPane(pane.agent.id, true);
    }
    if (pane.instance && !pane.suspended && !pane.replaying && pane.hasOutput) break;
    if (Date.now() > deadline) throw new Error('Terminal is still starting. Your draft is saved.');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await api('POST', '/api/terminal/message', { id, text, instance: pane.instance });
}

const reportVisible = debounce(() => {
  const ids = document.hidden ? [] : Object.values(S.panes)
    .filter((p) => p.el.clientWidth && !p.el.classList.contains('folded')).map((p) => termId(p.agent.id));
  send({ type: 'visible-panes', ids });
}, 80);

function attachPane(id, start = false) {
  const p = S.panes[id];
  if (!p || p.id !== termId(id)) return;
  if (start) {
    p.el.classList.remove('missing');
    p.notice.classList.add('hidden');
  }
  const deferred = !start && (S.loop?.phase === 'complete' || (S.config?.startOnDemand &&
    id !== (S.loop?.dev || S.loop?.preferredDev) && !S.loop?.sleeping?.[id]));
  const size = p.prepare(deferred);
  p.requested = size;
  p.attached = true;
  p.attachId = ++nextAttach;
  p.awaitingReplay = true;
  const resume = p.suspended && !start
    ? { instance: p.instance, offset: p.offset, gridVersion: p.gridVersion } : undefined;
  send({ type: 'attach', start, id: p.id, attachId: p.attachId, flowControl: true, ...size, resume });
}

function stopPane(id) {
  const tid = termId(id);
  modal({ title: `Stop ${agentName(id)}?`, body: 'This ends its current process. The thread and transcript stay available.',
    actions: [{ label: 'Cancel' }, { label: 'Stop agent', class: 'primary danger-btn',
      onClick: () => api('POST', '/api/terminal/stop', { id: tid }) }] });
}

async function restartPane(id, shellOnly = false) {
  const p = S.panes[id];
  try {
    await api('POST', '/api/terminal/restart', { id: termId(id), shellOnly, cols: p.term.cols, rows: p.term.rows });
  } catch (e) { return toast(e.message, 'err'); }
  p.mount();
  p.term.focus();
}

function setActive(id, focus = true) {
  if (!id || !S.panes[id]) return;
  if (focus) layout.reveal(id);
  S.activeId = id;
  localStorage.setItem('aw.active', id);
  for (const [pid, p] of Object.entries(S.panes)) p.el.classList.toggle('active', pid === id);
  const agent = S.panes[id].agent;
  $('#path-target').textContent = 'Draft · ' + agent.name;
  $('#path-target').style.setProperty('--target-color', agent.color);
  if (focus) {
    S.panes[id].el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (!S.panes[id].stopped) S.panes[id].mount();
    S.panes[id].term.focus();
  }
}

function toggleFocusLayout(force) { layout.focus(force); }

function insertPath(agentId, absPath) {
  const pane = paneFor(termId(agentId));
  const agent = S.agents.find(a => a.id === agentId);
  if (!pane || !agent) return toast('Select a pane to add the path.', 'err');
  let p = relTo(pane.cwd || agent.cwd, absPath);
  if (/\s/.test(p)) p = `"${p}"`;
  const prefix = pane.shellOnly ? '' : agent.pathPrefix || '';
  layout.reveal(agentId);
  pane.composer.insert(`${prefix}${p} `);
}

async function saveAttachments(id, files) {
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
  return paths;
}

/** A drop anywhere in a pane belongs to its draft, even before the agent starts. */
function attachFiles(pane, files) {
  const { id } = pane;
  if (paneFor(id) !== pane) return toast('Pane changed. Attach the files again in the intended pane.', 'err');
  const shell = !!pane.shellOnly;
  layout.reveal(pane.agent.id);
  return pane.composer.attach(async () => {
    const paths = await saveAttachments(id, files);
    if (paneFor(id) !== pane || shell !== !!pane.shellOnly) {
      toast('Pane changed. Attach the files again in the intended pane.', 'err');
      return [];
    }
    return paths;
  });
}

function renderRoles() {
  if (!S.loop) return;
  for (const [id, p] of Object.entries(S.panes)) {
    const role = $('.role', p.el);
    const isDev = id === S.loop.dev;
    const isRev = S.loop.dev && S.loop.reviewers.includes(id);
    role.className = `role ${isDev ? 'dev' : isRev ? 'rev' : ''}`;
    role.textContent = p.shellOnly ? 'Shell' : isDev ? 'Dev' : isRev ? 'Reviewer' : '';
  }
}

/** Read rendered rows, including scrollback and soft-wrapped paragraphs. */
function grabTerminalText(id) {
  const p = S.panes[id];
  if (!p) return '';
  const { active, normal } = p.term.buffer;
  // A full-screen repaint can put the entire answer above the paste marker.
  const text = [linesOf(normal, Math.max(0, normal.length - 1200)), active.type === 'alternate' ? linesOf(active) : ''];
  return text.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function readOutput(id) {
  const p = S.panes[id];
  if (!p) return;
  const b = p.term.buffer;
  const text = [linesOf(b.normal), b.active.type === 'alternate' ? linesOf(b.active) : ''].filter(Boolean).join('\n\n');
  const node = h('div', { class: 'output-reader' }, text);
  if (!openViewer(agentName(id), node)) return;
  const body = $('#viewer-body');
  body.scrollTop = body.scrollHeight;
  if (b.active.type === 'normal' && b.normal.baseY) return;
  // A full-screen app can discard every row as it scrolls. Reconstruct the
  // retained PTY stream only when requested, without touching the live CLI.
  let reader;
  try {
    const { data, sizes } = await api('GET', '/api/terminal/output?agent=' + encodeURIComponent(id));
    if (!node.isConnected || p.disposed) return;
    reader = new Terminal({ allowProposedApi: true, cols: p.term.cols, rows: p.term.rows,
      scrollback: 10000, reflowCursorLine: true, scrollOnEraseInDisplay: true, disableStdin: true });
    reader.loadAddon(new Unicode11Addon());
    reader.unicode.activeVersion = '11';
    guardRightEdge(reader);
    preserveHistory(reader, () => true);
    let offset = 0;
    for (const [end, cols, rows] of sizes) {
      if (end > offset) await new Promise((resolve) => reader.write(data.slice(offset, end), resolve));
      if (cols >= 2 && cols <= 1000 && rows > 0 && rows <= 500) resizeTerminal(reader, cols, rows);
      offset = end;
    }
    await new Promise((resolve) => reader.write(data.slice(offset), resolve));
    const history = linesOf(reader.buffer.normal);
    if (node.isConnected && !p.disposed && history.length > text.length) {
      const bottom = body.scrollHeight - body.scrollTop;
      node.textContent = history;
      body.scrollTop = body.scrollHeight - bottom;
    }
  } catch { /* The visible screen remains readable if the session has ended. */ }
  finally { reader?.dispose(); }
}

// ---------------------------------------------------------------- file tree
const expanded = new Set(JSON.parse(localStorage.getItem('aw.expanded') || '[]'));
const saveExpanded = debounce(() => localStorage.setItem('aw.expanded', JSON.stringify([...expanded])), 300);

function newEntry(directory, kind, refresh) {
  const folder = kind === 'folder';
  if (!folder && editing?.saving) return;
  const label = folder ? 'Folder name' : 'File name';
  const name = h('input', { placeholder: label, 'aria-label': label, autocomplete: 'off' });
  name.spellcheck = false;
  const close = modal({
    title: 'New ' + kind,
    body: [field(tilde(directory), name)],
    actions: [{ label: 'Cancel' }, { label: 'Create', class: 'primary', onClick: async () => {
      if (!folder && !canLeaveViewer()) return false;
      const created = await api('POST', '/api/' + kind, { directory, name: name.value.trim() });
      close();
      expanded.add(directory);
      saveExpanded();
      refresh(created);
      if (folder) return false;
      watchChanges(true);
      editing = null;
      showFile(created, null, true);
      return false;
    } }],
  });
  name.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing && !e.repeat && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      $('#modal .primary').click();
    }
  };
}

function fileMenu(event, path, { create, edit = true } = {}) {
  event.preventDefault();
  const label = S.windows ? 'Reveal in Explorer' : S.platform === 'darwin' ? 'Reveal in Finder' : 'Reveal in File Manager';
  layout.popup(event, [
    create ? ['New file…', () => create('file')] : edit && !binaryMedia(path) && ['Edit file', () => viewFile(path, null, true)],
    create && ['New folder…', () => create('folder')],
    [label, async () => {
      try { await api('POST', '/api/reveal', { path }); }
      catch (e) { toast(e.message, 'err'); }
    }],
  ]);
}

function fileNode(entry, depth, { root = false, branch = '' } = {}) {
  const wrap = h('div', { class: 'tnode', 'data-path': entry.path, 'data-name': entry.name.toLowerCase() });
  const st = S.changeIndex.get(entry.path);
  const create = entry.dir && ((kind) => newEntry(entry.path, kind, (created) => {
    $('.twisty', row).replaceChildren(icon('down', 13));
    load(created);
  }));
  const row = h('div', {
    class: `node ${root ? 'root' : ''}`,
    style: { paddingLeft: `${4 + depth * 12}px` },
    draggable: true,
    title: entry.path,
    'data-branch': branch,
    oncontextmenu: (e) => fileMenu(e, entry.path, { create }),
    ondragstart: (e) => { e.dataTransfer.setData('text/x-aw-path', entry.path); e.dataTransfer.setData('text/plain', entry.path); },
  },
  h('span', { class: 'twisty' }, entry.dir && icon(expanded.has(entry.path) ? 'down' : 'right', 13)),
  icon(entry.dir ? 'folder' : /\.(m?js|tsx?|jsx|css|html|py|rs|go|cs|json)$/i.test(entry.name) ? 'code' : 'file', 15),
  h('span', { class: `name ${st ? 'st-' + st : ''}` }, entry.name),
  h('span', { class: 'acts' },
    h('button', { title: 'Insert path into draft', onclick: (e) => { e.stopPropagation(); insertPath(S.activeId, entry.path); } }, icon('insert', 14)),
    entry.dir && ['file', 'folder'].map(kind => h('button', {
      title: 'New ' + kind + '…', 'aria-label': 'New ' + kind + ' in ' + entry.name,
      onclick: (e) => { e.stopPropagation(); create(kind); },
    }, icon(kind === 'file' ? 'plus' : 'folder-plus', 14))),
    !entry.dir && h('button', { title: 'View file', onclick: (e) => { e.stopPropagation(); viewFile(entry.path); } }, icon('eye', 14)),
  ));
  const kids = h('div', { class: 'kids' });
  wrap.append(row, kids);

  let generation = 0;
  const load = async (created) => {
    const request = ++generation;
    kids.innerHTML = '';
    try {
      const list = await api('GET', `/api/tree?path=${encodeURIComponent(entry.path)}`);
      if (request !== generation || !expanded.has(entry.path) || !wrap.isConnected) return;
      let added;
      for (const c of list) {
        const node = fileNode(c, depth + 1);
        kids.append(node);
        if (created?.dir && created.name === c.name) added = node.firstElementChild;
      }
      if (!list.length) kids.append(h('div', { class: 'empty', style: { paddingLeft: `${20 + depth * 12}px` } }, 'empty'));
      const filter = $('#tree-filter');
      if (added && !created.name.toLowerCase().includes(filter.value.trim().toLowerCase())) filter.value = '';
      applyFilter();
      if (added) {
        added.scrollIntoView({ block: 'nearest' });
        added.classList.add('flash');
        setTimeout(() => added.classList.remove('flash'), 1200);
      } else if (created?.dir) toast('Folder created but hidden by the file tree ignore list.');
    } catch (e) { kids.append(h('div', { class: 'empty' }, e.message)); }
  };
  row.addEventListener('click', (e) => {
    if (entry.dir) {
      if (e.altKey) return insertPath(S.activeId, entry.path);
      if (expanded.has(entry.path)) { expanded.delete(entry.path); kids.innerHTML = ''; }
      else { expanded.add(entry.path); load(); }
      $('.twisty', row).replaceChildren(icon(expanded.has(entry.path) ? 'down' : 'right', 13));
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
    tree.append(h('div', { class: 'empty empty-repos' }, icon('folder', 24), h('strong', {}, 'Open a repository'),
      h('span', {}, `No repositories found in ${S.config.workspaceRoot}.`),
      h('button', { onclick: addRepoDialog }, icon('plus', 14), 'Add folder'),
      h('button', { class: 'ghost', onclick: settingsDialog }, 'Set workspace root')));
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
function watchChanges(force = false) {
  send({ type: 'watch-changes', repo: document.hidden ? null : S.otherRepos ? '*' : S.repo, force });
}

let paintTimer, holdingChange = false, changePending = false;
function queueChanges() {
  paintTimer ??= setTimeout(() => {
    paintTimer = null;
    // Replacing a file row between mouse-down and drop cancels the drag.
    if (holdingChange) changePending = true;
    else paintChanges();
  }, 90);
}

function releaseChange() {
  holdingChange = false;
  if (changePending) queueChanges();
  changePending = false;
}

function paintChanges() {
  S.changeIndex = new Map();
  let total = 0;
  for (const r of S.changes) {
    for (const f of r.files || []) {
      S.changeIndex.set(joinPath(r.path, f.path), f.status);
      total++;
    }
  }
  $('#changes-count').textContent = total || '';
  const repo = S.repo !== '*' && S.changes.find((r) => r.path === S.repo);
  const files = S.changes.flatMap((r) => r.files || []);
  const sum = (k) => files.reduce((n, f) => n + (f[k] || 0), 0);
  $('#git-summary').replaceChildren(icon('branch', 14), h('span', {}, repo?.branch || `${total} changes`),
    ...[repo && (repo.ahead || repo.behind) ? `↑${repo.ahead} ↓${repo.behind}` : null,
      total && h('span', { class: 'st-A' }, '+' + sum('add')), total && h('span', { class: 'st-D' }, '−' + sum('del'))].filter(Boolean));
  if (S.repo !== '*') $('#repo-branch').textContent = S.changes.find((c) => c.path === S.repo)?.branch ? `⎇ ${S.changes.find((c) => c.path === S.repo).branch}` : '';
  if (!$('#tab-changes').classList.contains('hidden')) renderChanges();
  recolorTree();
  for (const root of document.querySelectorAll('#tree > .tnode > .node.root')) {
    const r = S.changes.find((c) => c.path === root.parentElement.dataset.path);
    root.dataset.branch = r?.branch ? `⎇ ${r.branch}` : '';
  }
}

function renderChanges() {
  const box = $('#changes');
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
        h('button', { class: 'ghost small', title: 'Repo settings (push / deploy commands)', onclick: () => repoSettings(r) }, icon('settings', 14)),
      ));
    if (n) {
      const rows = h('div');
      card.append(rows);
      let shown = 0;
      const more = h('button', { class: 'ghost small', onclick: () => appendPage() });
      const appendPage = () => {
        more.remove();
        for (const f of r.files.slice(shown, shown + 150)) {
          shown++;
          const abs = joinPath(r.path, f.path);
          const preview = f.status !== 'D' && binaryMedia(abs);
          rows.append(h('div', {
            class: 'file-row', title: `${f.path}\nClick: ${preview ? 'preview file' : 'view diff'} · Alt-click: insert path · drag onto an agent`, draggable: true,
            ondragstart: (e) => { e.dataTransfer.setData('text/x-aw-path', abs); e.dataTransfer.setData('text/plain', abs); },
            oncontextmenu: (e) => fileMenu(e, abs, { edit: f.status !== 'D' }),
            onclick: (e) => (e.altKey ? insertPath(S.activeId, abs) : preview ? viewFile(abs) : viewDiff(r, f)),
          },
          h('span', { class: `st st-${f.status}` }, f.status === '?' ? 'U' : f.status),
          h('span', { class: 'fp' }, h('bdi', {}, f.path)),
          h('span', { class: 'nums' }, f.binary ? 'bin' : f.add || f.del ? [h('span', { class: 'a' }, `+${f.add}`), ' ', h('span', { class: 'd' }, `-${f.del}`)] : ''),
          ));
        }
        if (shown < n) {
          more.textContent = `Show more (${n - shown} remaining)`;
          rows.append(more);
        }
      };
      appendPage();
    } else if (!r.error) {
      card.append(h('div', { class: 'empty' }, r.ahead ? 'Working tree clean, commits waiting to be pushed.' : 'No changes'));
    }
    if (!r.error && r.isRepo !== false) {
      card.append(h('div', { class: 'repo-actions' },
        h('button', { disabled: !n, onclick: () => commitDialog(r) }, 'Commit…'),
        h('button', { onclick: () => runJob(r, 'push'), title: r.push || 'no push command' }, `Push${r.ahead ? ` (${r.ahead})` : ''}`),
        h('button', { onclick: () => runJob(r, 'deploy'), title: r.deploy || 'no deploy command set', disabled: false }, 'Deploy'),
        h('div', { class: 'spacer' }),
        h('button', { class: 'ghost small', title: 'Insert repo path into draft', onclick: () => insertPath(S.activeId, r.path) }, icon('insert', 14)),
      ));
    }
    box.append(card);
  }
  if (!S.changes.length) box.append(h('div', { class: 'empty' }, S.repos.length ? 'Checking changes…' : 'No repos configured.'));
  if (S.repo !== '*' && S.repos.length > 1) box.append(h('button', { class: 'ghost small', onclick: () => {
    S.otherRepos = !S.otherRepos;
    if (!S.otherRepos) S.changes = S.changes.filter((r) => r.path === S.repo);
    paintChanges();
    watchChanges();
  } }, S.otherRepos ? 'Hide other repositories' : 'Show other repositories', icon('right', 13)));
}

// ---------------------------------------------------------------- viewer
let viewerPath = null, editing = null;

function canLeaveViewer() {
  if (editing?.saving) return false;
  return !editing?.dirty || window.confirm(`Discard unsaved changes to ${basename(viewerPath)}?`);
}

function showContent(node) {
  const body = $('#viewer-body');
  body.firstElementChild?.dispose?.();
  if (node.tagName === 'IFRAME') {
    // The sandbox owns its selection. Focus the loaded document only if
    // the user hasn't already moved to another control while it loaded.
    node.onload = () => {
      if (document.activeElement === body && node.isConnected) node.focus({ preventScroll: true });
    };
  }
  body.replaceChildren(node);
  body.scrollTop = 0;
  ($('textarea', node) || body).focus({ preventScroll: true });
}

function openViewer(title, node, insertable) {
  if (!canLeaveViewer()) { node.dispose?.(); return false; }
  editing = null;
  viewerPath = insertable;
  $('#viewer-title').textContent = title;
  $('#viewer-title').title = title;
  $('#viewer-title').oncontextmenu = insertable ? (e) => fileMenu(e, insertable, { edit: false }) : null;
  $('#viewer-tools').replaceChildren();
  $('#viewer-insert').classList.toggle('hidden', !insertable);
  $('#viewer').classList.remove('hidden');
  showContent(node);
  return true;
}

function closeViewer() {
  if (!canLeaveViewer()) return false;
  editing = null;
  viewerPath = null;
  $('#viewer').classList.add('hidden');
  $('#viewer-body').firstElementChild?.dispose?.();
  $('#viewer-body').replaceChildren();
  $('#viewer-tools').replaceChildren();
  return true;
}

function showFile(file, heading, edit = false) {
  const path = file.path;
  let running;
  const size = () => file.size >= 1048576 ? (file.size / 1048576).toFixed(1) + ' MB' : (file.size / 1024).toFixed(1) + ' KB';
  const title = (name = tilde(path)) => (heading || `${name}  ·  ${size()}`) + (file.truncated && !running ? ' (truncated)' : '');
  if (file.binary) return openViewer(title(), file.media ? mediaView(h, file) : h('div', { class: 'empty' }, 'Binary file'), path);
  const html = /\.html?$/i.test(path);
  let preview = !!(file.preview || file.media);
  const read = () => {
    if (!preview) return sourceView(h, file.content, false);
    return file.media ? mediaView(h, file) : previewFrame(file.preview);
  };
  if (!openViewer(title(), edit ? sourceView(h, file.content, true) : read(), path)) return;
  const tools = $('#viewer-tools');
  const insert = $('#viewer-insert');

  async function runHtml(button, online) {
    button.disabled = true;
    try {
      const { id, url } = await api('POST', '/api/html-preview', { path, online });
      const release = () => api('DELETE', '/api/html-preview/' + id).catch(() => {});
      if (!button.isConnected) { release(); return; }
      const frame = h('iframe', {
        title: 'Interactive HTML', src: url, referrerpolicy: 'no-referrer',
        sandbox: 'allow-scripts allow-forms allow-same-origin', style: { background: 'white' },
      });
      frame.dispose = () => {
        running = null;
        $('#viewer').classList.remove('expanded');
        release();
      };
      running = frame;
      showContent(frame);
      controls();
    } catch (e) { toast(e.message, 'err'); }
    finally { button.disabled = false; }
  }

  function controls() {
    tools.replaceChildren();
    const label = $('#viewer-title');
    label.title = title();
    label.textContent = html ? title(basename(path)) : label.title;
    insert.classList.remove('hidden');
    if (running) {
      insert.classList.add('hidden');
      const expand = h('button', { class: 'ghost small', title: 'Expand', 'aria-label': 'Expand',
        onclick: () => {
          const full = $('#viewer').classList.toggle('expanded');
          expand.title = full ? 'Restore' : 'Expand';
          expand.setAttribute('aria-label', expand.title);
          expand.replaceChildren(icon(full ? 'columns' : 'expand', 15));
        },
      }, icon('expand', 15));
      tools.append(
        h('button', { class: 'ghost small', title: 'Reload HTML', 'aria-label': 'Reload HTML',
          onclick: () => { running.src = running.src; } }, icon('retry', 15)),
        expand,
        h('button', { class: 'ghost small', onclick: () => { showContent(read()); controls(); } }, 'Stop'),
      );
    } else if (html) {
      const online = h('input', { type: 'checkbox' });
      tools.append(
        h('label', { class: 'html-online',
          title: 'Allow HTTPS requests and third-party scripts for this run. Only enable for trusted pages.',
        }, online, 'Online'),
        h('button', { class: 'primary small',
          title: 'Run trusted HTML with scripts and local web and data files from this folder',
          onclick: e => runHtml(e.currentTarget, online.checked),
        }, icon('play', 14), 'Run HTML'),
      );
    }
    if (file.preview || file.media || running) tools.append(h('button', { id: 'viewer-toggle', class: 'ghost small', onclick: () => {
      preview = running ? false : !preview;
      showContent(read());
      controls();
    } }, running || preview ? 'Source' : 'Preview'));
    if (file.revision) tools.append(h('button', { class: 'ghost small', onclick: () => {
      const current = $('#viewer-body textarea');
      const top = current?.scrollTop, left = current?.scrollLeft;
      const node = sourceView(h, file.content, true);
      showContent(node);
      const area = $('textarea', node);
      if (current) {
        area.setSelectionRange(current.selectionStart, current.selectionEnd);
        area.scrollTop = top;
        area.scrollLeft = left;
      }
      editControls();
    } }, icon('edit', 14), 'Edit'));
  }

  function editControls() {
    const area = $('#viewer-body textarea');
    const session = editing = { dirty: false, saving: false, save };
    const update = () => {
      session.dirty = area.value !== baseline;
      saveButton.disabled = session.saving || !session.dirty;
      done.textContent = session.dirty ? 'Discard' : 'Done';
      $('#viewer-title').textContent = (session.dirty ? '● ' : '') + title();
    };
    let baseline = area.value;
    const done = h('button', { class: 'ghost small', onclick: () => {
      if (!canLeaveViewer()) return;
      editing = null;
      $('#viewer-title').textContent = title();
      controls();
      showContent(read());
    } }, 'Done');
    const saveButton = h('button', { class: 'small primary', title: keyLabel('Save (⌘S)'), onclick: save }, 'Save');
    insert.classList.add('hidden');
    tools.replaceChildren(done, saveButton);
    area.addEventListener('input', update);
    update();
    async function save() {
      if (session.saving || !session.dirty) return;
      const content = area.value;
      session.saving = done.disabled = true;
      update();
      try {
        file = await api('PUT', '/api/file', { path, content, revision: file.revision });
        baseline = content;
        preview = !!(file.preview || file.media) && preview;
        $('#viewer-title').title = title();
        watchChanges(true);
        toast('Saved.', 'ok');
      } catch (e) { toast(e.message, 'err'); }
      finally {
        session.saving = done.disabled = false;
        update();
        area.focus({ preventScroll: true });
      }
    }
  }
  if (edit) editControls(); else controls();
}

function diffView(text, classify) {
  const box = h('div', { class: 'code' });
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const frag = document.createDocumentFragment();
  for (const line of lines) {
    frag.append(h('div', { class: `l ${classify(line)}` }, h('span', { class: 't' }, line || ' ')));
  }
  box.append(frag);
  return box;
}

// Parse into an inert template so even images cannot load before sanitization.
function staticMarkup(body) {
  const template = document.createElement('template');
  template.innerHTML = body;
  const clean = DOMPurify.sanitize(template.content, {
    RETURN_DOM_FRAGMENT: true,
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['link', 'meta', 'base', 'form', 'video', 'audio', 'source', 'picture', 'noscript'],
    FORBID_ATTR: ['srcset', 'ping', 'target', 'action', 'formaction', 'autofocus', 'background'],
  });
  for (const el of clean.querySelectorAll('[href]')) {
    if (!el.getAttribute('href').startsWith('#')) el.removeAttribute('href');
  }
  for (const el of clean.querySelectorAll('[src]')) {
    if (!/^data:image\/(?:gif|png|jpe?g|webp|avif);base64,/i.test(el.getAttribute('src'))) el.removeAttribute('src');
  }
  for (const el of clean.querySelectorAll('input, button, select, textarea')) el.disabled = true;
  template.content.replaceChildren(clean);
  return template.innerHTML;
}

function previewFrame({ markdown, body }) {
  const light = document.documentElement.dataset.theme === 'light';
  const css = markdown ? `
    :root { color-scheme: ${light ? 'light' : 'dark'}; }
    body { font: 15px/1.65 system-ui, sans-serif; margin: 0 auto; padding: 18px clamp(16px,5vw,46px) 48px;
      max-width: 760px; overflow-wrap: anywhere; color: ${light ? '#19212c' : '#e3e7ed'}; }
    h1,h2,h3,h4 { line-height: 1.3; margin: 1.3em 0 .55em; }
    body > :first-child { margin-top: 0; }
    h1,h2 { padding-bottom: .28em; border-bottom: 1px solid #8894a540; }
    a { color: ${light ? '#1762ad' : '#8dbaff'}; }
    img { max-width: 100%; }
    pre,code,kbd { font: .9em/1.6 Consolas, Menlo, monospace; background: #8995a61a; padding: .15em .35em; border-radius: 5px; }
    pre { padding: 14px; overflow: auto; } pre code { background: none; padding: 0; font-size: inherit; }
    blockquote { margin-left: 0; border-left: 3px solid #8995a68c; padding-left: 16px; }
    table { border-collapse: collapse; display: block; overflow: auto; }
    th,td { border: 1px solid #8995a65c; padding: 5px 12px; }
    th,tr:nth-child(even) { background: #8995a611; }
    summary { cursor: pointer; }` : '';
  const srcdoc = `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
    <style>${css}</style>${staticMarkup(body)}`;
  return h('iframe', { title: markdown ? 'Markdown preview' : 'HTML preview', sandbox: '', referrerpolicy: 'no-referrer', srcdoc,
    style: { background: markdown ? 'var(--bg2)' : 'white' } });
}

async function viewFile(p, heading, edit = false) {
  try {
    const f = await api('GET', `/api/file?preview=1&path=${encodeURIComponent(p)}`);
    if (edit && !f.revision) toast('Only regular UTF-8 text files up to 2 MB can be edited.', 'err');
    showFile(f, heading, edit && !!f.revision);
  } catch (e) { toast(e.message, 'err'); }
}

async function viewDiff(repo, f) {
  try {
    const { diff } = await api('GET', `/api/diff?repo=${encodeURIComponent(repo.path)}&file=${encodeURIComponent(f.path)}`);
    const node = diff.trim()
      ? diffView(diff, (l) => (l.startsWith('@@') ? 'hunk' : /^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(l) ? 'meta' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : ''))
      : h('div', { class: 'empty' }, 'No textual diff.');
    openViewer(`${repo.name}/${f.path}  ·  diff vs ${repo.base}`, node, joinPath(repo.path, f.path));
  } catch (e) { toast(e.message, 'err'); }
}

// ---------------------------------------------------------------- modal
function modal({ title, body, actions }) {
  const card = $('#modal .modal-card');
  card.innerHTML = '';
  const close = () => $('#modal').close();
  const foot = h('div', { class: 'modal-foot' });
  let busy = false;
  for (const a of actions) {
    foot.append(h('button', {
      class: a.class || '',
      onclick: async () => {
        if (busy) return;
        busy = true;
        try { if ((await a.onClick?.()) !== false && card.contains(foot)) close(); } catch (e) { toast(e.message, 'err'); } finally { busy = false; }
      },
    }, a.label));
  }
  card.append(h('div', { class: 'modal-head', id: 'modal-heading' }, title, h('div', { class: 'spacer' }),
    h('button', { class: 'ghost', title: 'Close (Esc)', onclick: close }, icon('close'))), h('div', { class: 'modal-body' }, body), foot);
  $('#modal').showModal();
  const first = card.querySelector('textarea, input:not([type=file])');
  first?.focus();
  card.onkeydown = (e) => {
    if (!e.isComposing && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); (foot.querySelector('.primary') || card.querySelector('form button[type=submit]'))?.click(); }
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
  const reviewing = L.phase === 'reviewing';
  const complete = L.phase === 'complete';
  const step = ['implementing','reviewing','fixing','complete'].indexOf(L.phase);
  $('#steps').replaceChildren(...['Implement','Review','Fix','Complete'].map((text, i) =>
    h('span', { class: i < step || complete ? 'done' : i === step ? 'current' : '' }, i < step || complete ? icon('check', 13) : null, text)));
  $('#round-badge').replaceChildren(icon('retry', 14), `Round ${L.round}`);
  $('#btn-roles').replaceChildren(h('span', {}, reviewing || !L.dev ? 'Roles' : [agentName(L.dev), L.reviewers.map(agentName).join(' + ') || 'Choose reviewers'].join(' → ')), icon('down', 14));
  // Revealing an extra row on first submit resizes the PTY. Some CLIs
  // clear their scrollback on resize, so keep this row in the layout.
  $('#btn-review').classList.toggle('hidden', reviewing || complete);
  $('#btn-review').disabled = !L.dev;
  $('#custom-line').disabled = !L.dev;
  updateReviewAction();
  $('#btn-feedback').classList.toggle('hidden', !reviewing);
  $('#btn-feedback').textContent = 'Send reviews to ' + agentName(L.dev);
  $('#next-thread').classList.toggle('hidden', !complete);
  $('#complete').textContent = complete ? 'Reopen' : 'Mark complete';
  $('#repeat').classList.toggle('hidden', !reviewing);
  $('#custom-line').classList.toggle('hidden', complete);
  $('#custom-line').placeholder = reviewing ? 'Instructions for ' + agentName(L.dev) : 'Review instructions';
  const auto = $('#auto-feedback');
  auto.checked = !!L.autoFeedback;
  auto.disabled = (!S.config.autoSubmit || reviewing) && !auto.checked;
  $('#preview-toggle').checked = !L.autoFeedback && localStorage.getItem('aw.preview') === '1';
  auto.onchange = async () => {
    if (await updateLoop({ autoFeedback: auto.checked }) === false) auto.checked = !!L.autoFeedback;
  };
  const dev = $('#dev-pick');
  dev.replaceChildren(...(L.dev ? [] : [h('option', { value: '', selected: true, disabled: true }, 'First message')]),
    ...S.agents.map((a) => h('option', { value: a.id, selected: L.dev === a.id }, a.name)));
  dev.onchange = () => updateLoop({ dev: dev.value, reviewers: L.reviewers.filter((id) => id !== dev.value) });
  const rev = $('#rev-pick');
  rev.replaceChildren();
  for (const a of S.agents) {
    if (a.id === L.dev) continue;
    const on = L.reviewers.includes(a.id);
    rev.append(h('button', {
      class: `chip ${on ? 'on' : ''}`, style: { '--c': a.color }, 'aria-pressed': String(on),
      onclick: () => updateLoop({ reviewers: on ? L.reviewers.filter((r) => r !== a.id) : [...L.reviewers, a.id] }),
    }, h('span', { class: 'cdot' }), a.name, on && icon('check', 13)));
  }
  if (!rev.children.length) rev.append(h('button', { class: 'small', onclick: settingsDialog }, 'Enable another agent'));
  renderRoles();
  pollReviews();
}

async function updateLoop(patch) {
  const thread = S.thread;
  try {
    const next = await api('PATCH', `/api/threads/${thread}`, patch);
    if (thread === S.thread) { S.loop = next; renderLoop(); }
  } catch (e) { toast(e.message, 'err'); return false; }
}

function terminalReview(id, key) {
  const pane = S.panes[id];
  if (!pane || !key || pane.shellOnly) return '';
  if (pane.reply?.key === key) return pane.reply.text;
  const text = markedReview(grabTerminalText(id), key);
  if (text) {
    pane.reply = { key, text };
    send({ type: 'review-ready', id: termId(id), reviewId: key, text });
  }
  return text;
}

const checkReplies = debounce(() => {
  if (S.loop?.phase === 'reviewing' && !document.hidden) pollReviews();
}, 650);

let reviewPoll, reviewSequence = 0;
async function pollReviews() {
  clearTimeout(reviewPoll);
  const seq = ++reviewSequence;
  const box = $('#review-status');
  const L = S.loop;
  if (!L || L.phase !== 'reviewing') { box.replaceChildren(); return; }
  if (document.hidden) return;
  const key = currentReview(L)?.reviewId;
  const replies = L.reviewers.map((id) => terminalReview(id, key));
  // Older prompts can still explicitly request a Markdown file.
  const legacy = !currentReview(L)?.terminalOnly;
  const serverReply = L.reviewers.some((id, i) => !replies[i] && inbox.reviewed(termId(id)));
  const st = legacy || serverReply ? await api('GET', '/api/loop/reviews').catch(() => ({})) : {};
  if (seq !== reviewSequence || L !== S.loop) return;
  box.replaceChildren(...L.reviewers.map((id, i) => {
    const title = `Review from ${agentName(id)} · round ${L.round}`;
    const text = replies[i] || st[id]?.text;
    if (text || st[id]?.ready) {
      return h('button', { class: 'chip status ready', title,
        onclick: () => text ? openViewer(title, h('div', { class: 'review-text' }, text)) : viewFile(st[id].path, title) }, `✓ ${agentName(id)}`);
    }
    return h('button', { class: 'chip status waiting', title: 'Preview terminal reply',
      onclick: () => guarded(() => sendFeedback({ only: id, forcePreview: true })) }, agentName(id));
  }));
  if (legacy && L.reviewers.some((id, i) => !replies[i] && !st[id]?.ready)) reviewPoll = setTimeout(pollReviews, 5000);
}

let sending = false;
async function guarded(fn) {
  if (sending) return;
  sending = true;
  try { await fn(); } finally { sending = false; }
}

function updateReviewAction() {
  const L = S.loop;
  if (!L) return;
  $('#btn-review').textContent = L.reviewers.some((id) => S.panes[id]?.stopped)
    ? 'Start reviewers' : L.phase === 'fixing' ? 'Request another review' : 'Request review';
}

async function requestReview() {
  const L = S.loop;
  if (!L?.dev) return toast('Send a message to an agent first.');
  const reviewers = L.reviewers.filter((r) => r !== L.dev);
  const stopped = reviewers.filter((id) => S.panes[id]?.stopped);
  if (stopped.length) { stopped.forEach((id) => attachPane(id, true)); return; }
  if (!reviewers.length) return toast('Pick at least one reviewer first.', 'err');
  const custom = $('#custom-line').value.trim();
  try {
    if ($('#preview-toggle').checked) {
      const { prompts, fileCount, reviewId } = await api('POST', '/api/loop/review', { reviewers, custom, preview: true });
      if (S.thread !== L.id) return;
      const areas = {};
      const body = reviewers.map((id) => field(`To ${agentName(id)}`, (areas[id] = h('textarea', { rows: 12, value: prompts[id] }))));
      body.unshift(h('div', { class: 'empty', style: { padding: 0 } }, `${fileCount} changed file(s) in scope.`));
      modal({
        title: `Request review · round ${L.round}`, body,
        actions: [{ label: 'Cancel' }, { label: keyLabel('Send ⌘↵'), class: 'primary', onClick: () => doReview(L, reviewers, custom, Object.fromEntries(reviewers.map((id) => [id, areas[id].value])), reviewId) }],
      });
    } else {
      await doReview(L, reviewers, custom);
    }
  } catch (e) { toast(e.message, 'err'); }
}

// A send can finish after a thread switch or while the next instruction
// is already being typed. Clear only the draft that was actually sent.
function clearInstruction(thread, sent) {
  if (S.thread === thread) {
    const box = $('#custom-line');
    if (box.value.trim() === sent) box.value = '';
  }
  if (drafts.get(thread)?.trim() === sent) drafts.delete(thread);
}

async function doReview(L, reviewers, custom, overrides, reviewId) {
  if (S.thread !== L.id || S.loop.round !== L.round || S.loop.dev !== L.dev ||
      currentReview(S.loop)?.reviewId !== currentReview(L)?.reviewId) {
    throw new Error('Review changed. Open the preview again.');
  }
  const autoFeedback = !!S.loop.autoFeedback && !$('#preview-toggle').checked;
  const r = await api('POST', '/api/loop/review', { reviewers, custom, overrides, reviewId, autoFeedback });
  clearInstruction(L.id, custom);
  if (S.thread !== L.id) return;
  if (autoFeedback && !r.automatic) return toast('Review requested. Send feedback manually this round.');
  toast(`Review requested from ${reviewers.map(agentName).join(' & ')} (${r.fileCount} files).`, 'ok');
}

async function sendFeedback({ only, forcePreview = false } = {}) {
  const L = S.loop;
  if (!L?.dev) return toast('Send a message to an agent first.');
  const reviewers = only ? [only] : L?.reviewers || [];
  if (!reviewers.length) return toast('Pick at least one reviewer first.', 'err');
  const custom = $('#custom-line').value.trim();
  const key = L.phase === 'reviewing' && currentReview(L)?.reviewId;
  try {
    const overrides = {};
    const choices = [];
    const url = '/api/loop/reviews?output=1' + (only ? '&agent=' + encodeURIComponent(only) : '');
    const st = await api('GET', url);
    if (S.thread !== L.id) return;
    if (S.loop.dev !== L.dev || S.loop.round !== L.round || currentReview(L)?.reviewId !== currentReview(S.loop)?.reviewId) {
      throw new Error('Review changed. Open the preview again.');
    }
    for (const id of reviewers) {
      const pane = S.panes[id];
      const selection = pane?.term.getSelection().trim();
      if (selection) { overrides[id] = selection; forcePreview = true; continue; }
      const result = st[id] || {};
      const exact = terminalReview(id, key) || result.text;
      if (!exact && result.ready && !result.reply) continue; // Explicit review file.
      const output = result.output || result.reply || exact ||
        (result.scoped || pane?.shellOnly ? '' : grabTerminalText(id));
      const reply = result.reply || exact || markedReview(output, key) || finalReply(output) || output;
      if (!exact) forcePreview = true;
      overrides[id] = reply;
      choices.push({ id, output, reply });
    }
    const args = { custom, reviewers, overrides, reviewId: key || undefined };
    if (!forcePreview && !$('#preview-toggle').checked) return await doFeedback(args);

    const draft = async () => {
      const { prompt, used } = await api('POST', '/api/loop/feedback', { ...args, preview: true });
      if (used.length && prompt.trim()) return prompt;
      return reviewers.map(id => overrides[id]).filter(Boolean).join('\n\n');
    };
    const initial = await draft();
    if (S.thread !== L.id) return;
    const area = h('textarea', { rows: 22, value: initial, placeholder: 'Paste the reviewer’s reply here' });
    const body = [];
    const sources = [];
    let updating = false;
    for (const { id, output, reply } of choices) {
      const select = h('select', { 'aria-label': agentName(id) + ' output' },
        h('option', { value: 'reply' }, 'Final reply'), h('option', { value: 'all' }, 'Full terminal output'));
      select.onchange = async () => {
        const old = overrides[id];
        overrides[id] = select.value === 'all' ? output : reply;
        updating = area.readOnly = true;
        for (const node of sources) node.disabled = true;
        try {
          area.value = await draft();
          area.scrollTop = 0;
        } catch (e) {
          overrides[id] = old;
          select.value = old === reply ? 'reply' : 'all';
          toast(e.message, 'err');
        } finally {
          updating = area.readOnly = false;
          for (const node of sources) node.disabled = false;
        }
      };
      sources.push(select);
      body.push(h('div', { class: 'review-source' }, agentName(id), select, !reply && 'No reply detected'));
    }
    if (!initial) {
      const retry = h('button', { class: 'small', onclick: () => {
        if (S.thread === L.id && !area.value.trim()) guarded(() => sendFeedback({ only, forcePreview: true }));
      } }, icon('retry', 14), 'Check again');
      area.oninput = () => retry.classList.toggle('hidden', !!area.value.trim());
      body.at(-1)?.append(retry);
    }
    body.push(area);
    modal({
      title: `Send reviews to ${agentName(L.dev)}`, body,
      actions: [{ label: 'Cancel' }, { label: keyLabel('Send ⌘↵'), class: 'primary', onClick: async () => {
        if (updating) return false;
        if (!area.value.trim()) { area.focus(); return false; }
        if (S.thread !== L.id || S.loop.round !== L.round || S.loop.dev !== L.dev) throw new Error('Review changed. Open the preview again.');
        await doFeedback({ ...args, text: area.value });
      } }],
    });
  } catch (e) { toast(e.message, 'err'); }
}

async function doFeedback(args) {
  const { id, dev } = S.loop;
  await api('POST', '/api/loop/feedback', args);
  clearInstruction(id, args.custom);
  if (S.thread === id) toast(`Reviews sent to ${agentName(dev)}.`, 'ok');
}

function roundDialog() {
  const round = h('input', { type: 'number', min: '1', value: S.loop.round, style: { width: '90px' } });
  const phase = h('select', {}, ['implementing', 'reviewing', 'fixing', 'complete'].map((p) => h('option', { value: p, selected: S.loop.phase === p }, p)));
  const hist = (S.loop.history || []).slice(-12).map((e) => h('div', { class: 'empty', style: { padding: 0 } },
    `${new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · round ${e.round} · ${e.automatic ? 'auto-sent feedback' : e.kind}${e.to ? ' → ' + e.to.map(agentName).join(', ') : ''}${e.repo ? ' ' + e.repo : ''}${e.custom ? ` · “${e.custom}”` : ''}`));
  modal({
    title: 'Review rounds',
    body: [h('div', { style: { display: 'flex', gap: '12px' } }, field('Round', round), field('Phase', phase)), h('div', { class: 'field' }, h('span', {}, 'History'), hist.length ? hist : h('div', { class: 'empty', style: { padding: 0 } }, 'Nothing yet'))],
    actions: [{ label: 'Cancel' }, { label: 'Save', class: 'primary', onClick: () => updateLoop({ round: Number(round.value) || 1, phase: phase.value }) }],
  });
}

async function newThread(title = '') {
  const t = await api('POST', '/api/threads', { repo: S.repo, title });
  if (t.repo !== S.repo) return; // A different shortcut won while the thread was being created.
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

    }
    const stEl = $('.jst', el);
    stEl.className = `jst ${j.status}`;
    stEl.textContent = { running: '●', ok: '✓', failed: '✕' }[j.status];
    if (!msg.replay && j.status !== 'running') toast(`${j.title}: ${j.status === 'ok' ? 'done' : `failed (exit ${j.exitCode})`}`, j.status === 'ok' ? 'ok' : 'err');
    if (!msg.replay && j.status !== 'running' && (S.repo === '*' || S.repo === j.cwd)) watchChanges(true);
    if (j.status !== 'running') {
      $('pre', el).textContent = j.output || '';
      const history = Object.keys(jobEls).filter((id) => !$('.jst.running', jobEls[id]));
      for (const id of history.slice(0, -20)) { jobEls[id].remove(); delete jobEls[id]; }
    }
    updateJobsSummary();
  } else {
    const pre = jobEls[msg.id] && $('pre', jobEls[msg.id]);
    if (pre) {
      const text = pre.firstChild || pre.appendChild(document.createTextNode(''));
      text.appendData(msg.data);
      if (text.length > 200000) text.deleteData(0, text.length - 200000);
      if (!$('#jobs').classList.contains('collapsed')) pre.scrollTop = pre.scrollHeight;
    }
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
  toast(S.windows ? 'Opening Explorer…' : 'Opening the folder picker…');
  const { paths } = await api('POST', '/api/pick-folder', opts);
  return paths;
}

function addRepoDialog() {
  const input = h('input', { placeholder: S.windows ? 'C:\\Projects\\my-repo' : '~/Projects/my-repo', style: { flex: 1 } });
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
        } }, S.windows ? 'Choose in Explorer…' : IS_MAC ? 'Choose in Finder…' : 'Choose folders…'),
        h('span', { class: 'empty', style: { padding: 0 } }, 'Select one or more folders.')),
      field('Or paste a full folder path', input),
    ],
    actions: [{ label: 'Cancel' }, { label: 'Add', class: 'primary', onClick: async () => {
      const { path } = await api('POST', '/api/repos', { path: input.value });
      await selectRepo(path);
    } }],
  });
}

// ---------------------------------------------------------------- settings
function settingsDialog() {
  const c = S.config;
  const theme = h('select', {}, ['system', 'dark', 'light'].map((value) =>
    h('option', { value, selected: value === localStorage.getItem('aw.theme') }, value[0].toUpperCase() + value.slice(1))));
  const notify = h('input', { type: 'checkbox', checked: localStorage.getItem('aw.notify') === '1' });
  notify.onchange = async () => {
    if (!notify.checked) return;
    if (await window.Notification?.requestPermission() !== 'granted') {
      notify.checked = false;
      toast('Allow notifications in your browser settings.', 'err');
    }
  };
  const review = h('textarea', { rows: 12, value: c.prompts.review });
  const feedback = h('textarea', { rows: 8, value: c.prompts.feedback });
  const root = h('input', { value: c.workspaceRoot });
  const openAsTab = h('input', { type: 'checkbox', checked: c.openAs === 'tab' });
  const onDemand = h('input', { type: 'checkbox', checked: !!c.startOnDemand });
  const idleLimit = h('input', { type: 'number', min: 0, max: 100, value: c.maxIdleAgents, style: { width: '70px' } });
  const idleDelay = h('input', { type: 'number', min: 1, max: 1440, value: c.hibernateMinutes, style: { width: '70px' } });
  const autoSubmit = h('input', { type: 'checkbox', checked: c.autoSubmit });
  const inlineMax = h('input', { type: 'number', value: c.inlineDiffMaxLines, style: { width: '90px' } });
  const fontSize = h('input', { type: 'number', min: 8, max: 36, step: '0.5', value: localStorage.getItem('aw.fontSize') || (S.windows ? 14 : 12.5), style: { width: '70px' } });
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
  const profiles = h('details', { class: 'hidden' }, h('summary', {}, 'Models, thinking & permissions'));
  api('GET', '/api/model-options').then((options) => {
    for (const { id, models, efforts, defaultEffort, canApprove } of options) {
      const row = agentRows.find((r) => r.a.id === id);
      if (!row) continue;
      const list = h('datalist', { id: 'models-' + id }, models.map((m) => h('option', { value: m.id })));
      profiles.append(list, h('strong', {}, row.name.value));
      row.profiles = {};
      for (const [role, label] of [['dev', 'Development'], ['review', 'Review']]) {
        const saved = row.a.profiles?.[role];
        const prefix = row.name.value + ' ' + label;
        const model = h('input', { list: list.id, value: saved?.model || '', placeholder: 'Default model', 'aria-label': prefix + ' model' });
        const effort = h('select', { 'aria-label': prefix + ' thinking' });
        const populate = (selected) => {
          const levels = models.find((m) => m.id === model.value.trim())?.efforts || efforts;
          effort.replaceChildren(h('option', { value: '' }, 'CLI default'),
            ...levels.filter((v) => efforts.includes(v)).map((v) => h('option', { selected: v === selected, value: v }, v)));
        };
        populate(saved?.effort ?? defaultEffort);
        model.oninput = () => populate(effort.value);
        profiles.append(h('div', { class: 'model-row' }, label, model, effort));
        row.profiles[role] = { model, effort, defaultEffort };
      }
      if (canApprove) {
        row.approval = h('select', { 'aria-label': row.name.value + ' new chat permissions' },
          h('option', { value: '' }, 'Codex default'),
          h('option', { value: 'auto', selected: row.a.approveForMe === true }, 'Approve for me'));
        profiles.append(h('label', { class: 'model-row' }, h('span', { class: 'permission-label' }, 'New chat permissions'), row.approval));
      }
      profiles.classList.remove('hidden');
    }
  }).catch((e) => toast(e.message, 'err'));
  const agentList = h('div', { class: 'agent-list' });
  const drawAgents = () => {
    agentList.replaceChildren(
      h('div', { class: 'agent-row hdr' }, h('span'), h('span'), h('span', {}, 'Name'), h('span', {}, 'Command'), h('span', { title: 'Put in front of inserted paths, e.g. @ for @-mentions' }, 'Path prefix'), h('span', { title: 'Flags that reopen the last conversation when a thread is reopened' }, 'Resume flags'), h('span', {}, 'Working dir'), h('span')),
      ...agentRows.map((r, i) => h('div', { class: `agent-row ${r.enabled.checked ? '' : 'off'}` },
        r.enabled, r.color, r.name, r.command, r.prefix, r.cont, r.cwd,
        h('span', { class: 'row-acts' },
          h('button', { class: 'ghost small', title: 'Move left', disabled: i === 0, onclick: () => { [agentRows[i - 1], agentRows[i]] = [agentRows[i], agentRows[i - 1]]; drawAgents(); } }, '↑'),
          h('button', { class: 'ghost small', title: 'Remove', onclick: () => { agentRows.splice(i, 1); drawAgents(); } }, icon('close', 14))))),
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
    doctorOut.append(h('div', { class: 'empty', style: { padding: 0 } }, 'Checking saved commands…'));
    try {
      const d = await api('GET', '/api/doctor');
      doctorOut.innerHTML = '';
      doctorOut.append(h('div', { class: 'doctor-row' }, h('b', {}, 'Shell'), h('span', {}, d.shell)));
      if (d.git) doctorOut.append(h('div', { class: 'doctor-row' }, h('b', {}, 'Git'), h('span', { class: 'st-A' }, `✓ ${d.git}`)));
      for (const a of d.agents) {
        const row = agentRows.find((r) => r.a.id === a.id);
        if (!row) continue;
        const status = a.found
          ? h('span', { class: 'st-A' }, a.via === 'search' ? `✓ not on PATH, will use ${a.program}` : `✓ ${a.program}`)
          : h('span', { class: 'st-D' }, `${a.program} not found. Check the command above.`);
        doctorOut.append(h('div', { class: 'doctor-row' }, h('b', {}, a.name), status,
          ...a.alternatives.filter((p) => p !== a.program).map((p) => h('button', { class: 'ghost small', title: 'Use this binary', onclick: () => { row.command.value = `"${p}"${a.rest}`; row.command.focus(); } }, `use ${p}`))));
      }
      if (!d.git) {
        doctorOut.append(h('div', { class: 'st-D', style: { padding: '4px 0 0' } },
          'git was not found. The Changes list, diffs and commits need it. Install Git (on Windows: Git for Windows, which Claude Code also needs) and restart Crossreview.'));
      }
      if (!S.windows && d.inheritedVars.length) {
        doctorOut.append(h('div', { class: 'empty', style: { padding: '4px 0 0' } },
          `The workbench was started with ${d.inheritedSummary} set (probably from inside another agent or IDE terminal). Agent panes get a clean login environment, so these are not passed on.`));
      }
    } catch (e) { doctorOut.innerHTML = ''; doctorOut.append(h('div', { class: 'st-D' }, e.message)); }
  };
  const doctorBox = h('div', { class: 'field' },
    h('span', {}, 'Agent CLIs · saved commands ', h('button', { class: 'ghost small', onclick: runDoctor }, 'check again')),
    doctorOut);
  setTimeout(runDoctor, 0);
  const reset = (which, area) => h('button', { class: 'ghost small', onclick: () => { area.value = S.defaultPrompts[which]; } }, 'reset to default');

  modal({
    title: 'Settings',
    body: [
      field('Workspace root', h('div', { style: { display: 'flex', gap: '6px' } }, Object.assign(root, { style: 'flex:1' }),
        h('button', { onclick: async () => { try { const [p] = await pickFolders({ prompt: 'Folder that holds your repos', start: root.value }); if (p) root.value = p; } catch (e) { toast(e.message, 'err'); } } }, 'Browse…')),
        'Git repositories directly inside this folder appear automatically'),
      h('div', { class: 'field' }, h('span', {}, 'Agents', h('span', { class: 'help' }, S.windows ? ' · use commands or paths like "C:\\Program Files\\Tool\\agent.exe" --flag' : ' · one pane per enabled agent, in this order')), agentList, h('div', {}, presetPick)),
      doctorBox, profiles,
      h('div', { class: 'preferences' },
        h('label', { class: 'check' }, 'Theme', theme),
        h('label', { class: 'check' }, notify, 'Desktop notifications'),
        h('label', { class: 'check' }, 'Terminal font size', fontSize),
        S.windows && h('label', { class: 'check' }, openAsTab, 'Open in a browser tab on next launch'),
        h('label', { class: 'check' }, onDemand, 'Start only one agent in new threads'),
        h('label', { class: 'check', title: 'Applies to idle agents that can safely resume.' }, 'Idle background agents', idleLimit),
        h('label', { class: 'check' }, 'Sleep after', idleDelay, 'min'),
        h('label', { class: 'check' }, autoSubmit, 'Press Enter after pasting prompts'),
        h('label', { class: 'check' }, 'Inline diffs up to', inlineMax, 'lines')),
      h('details', {}, h('summary', {}, 'Review prompts'),
      h('div', { class: 'field' },
        h('span', {}, 'Review request prompt ', reset('review', review)),
        h('span', { class: 'help' }, 'Variables: {{dev}} {{round}} {{changed_files}} {{diff}} {{diff_file}} {{review_id}} {{review_file}} {{custom}}'),
        review),
      h('div', { class: 'field' },
        h('span', {}, 'Send-back-to-dev prompt ', reset('feedback', feedback)),
        h('span', { class: 'help' }, 'Variables: {{round}} {{reviewers}} {{reviews}} {{custom}}'),
        feedback)),
      h('button', { class: 'ghost small raw-edit', onclick: (event) => {
        json.value = JSON.stringify(collect(), null, 2);
        const hidden = jsonWrap.classList.toggle('hidden');
        event.currentTarget.textContent = hidden ? 'Edit raw JSON…' : 'Discard JSON edits';
        if (!hidden) { json.focus(); jsonWrap.scrollIntoView({ block: 'nearest' }); }
      } }, 'Edit raw JSON…'),
      jsonWrap,
    ],
    actions: [{ label: 'Cancel' }, {
      label: 'Save', class: 'primary', onClick: async () => {
        let next;
        try { next = jsonWrap.classList.contains('hidden') ? collect() : JSON.parse(json.value); } catch (e) { toast(`Invalid JSON: ${e.message}`, 'err'); return false; }
        if (!fontSize.value || !fontSize.checkValidity()) { fontSize.reportValidity(); return false; }
        if (!Array.isArray(next?.agents)) throw new Error('Config needs a list of agents.');
        const commandsChanged = next.agents.some((a) => {
          const old = c.agents.find((o) => o.id === a.id);
          return old?.command !== a.command || (old?.cwd || '') !== (a.cwd || '') ||
            JSON.stringify(old?.profiles) !== JSON.stringify(a.profiles);
        });
        await api('PUT', '/api/config', next);
        localStorage.setItem('aw.theme', theme.value);
        localStorage.setItem('aw.notify', notify.checked ? '1' : '');
        layout.theme();
        if (fontSize.value !== String(localStorage.getItem('aw.fontSize') || (S.windows ? 14 : 12.5))) {
          localStorage.setItem('aw.fontSize', fontSize.value);
          for (const id of Object.keys(S.panes)) layout.zoom(id, 0);
        }
        toast(commandsChanged ? 'Saved. Restart affected panes to apply changes.' : 'Saved.', 'ok');
      },
    }],
  });

  function collect() {
    return {
      ...c,
      workspaceRoot: S.windows ? root.value.trim().replace(/^"(.*)"$/, '$1') : root.value,
      startOnDemand: onDemand.checked,
      maxIdleAgents: Math.max(0, Math.min(100, Math.floor(idleLimit.valueAsNumber || 0))),
      hibernateMinutes: Math.max(1, Math.min(1440, Math.floor(idleDelay.valueAsNumber || 5))),
      autoSubmit: autoSubmit.checked,
      ...(S.windows && { openAs: openAsTab.checked ? 'tab' : 'app' }),
      inlineDiffMaxLines: Number(inlineMax.value) || 300,
      prompts: { ...c.prompts, review: review.value, feedback: feedback.value },
      agents: agentRows.map((r) => {
        const out = { ...r.a, name: r.name.value.trim() || r.a.id, command: r.command.value.trim(), pathPrefix: r.prefix.value, color: r.color.value, enabled: r.enabled.checked };
        if (r.profiles) {
          delete out.profiles;
          for (const [role, { model, effort, defaultEffort }] of Object.entries(r.profiles)) {
            if (model.value.trim() || effort.value !== defaultEffort) (out.profiles ||= {})[role] = { model: model.value.trim(), effort: effort.value };
          }
        }
        if (r.approval) {
          if (r.approval.value === 'auto') out.approveForMe = true;
          else delete out.approveForMe;
        }
        if (r.cwd.value.trim()) out.cwd = S.windows ? r.cwd.value.trim().replace(/^"(.*)"$/, '$1') : r.cwd.value.trim(); else delete out.cwd;
        if (r.cont.value.trim()) out.continueArgs = r.cont.value.trim(); else delete out.continueArgs;
        return out;
      }),
    };
  }
}

// ---------------------------------------------------------------- boot
async function reloadState({ rebuild = false } = {}) {
  const current = S.thread;
  const st = await api('GET', '/api/state?jobs=0');
  if (S.thread !== current) return;
  const agentsChanged = JSON.stringify(st.agents.map((a) => [a.id, a.name, a.color, a.cwd])) !== JSON.stringify(S.agents.map((a) => [a.id, a.name, a.color, a.cwd]));
  const reposChanged = JSON.stringify(st.repos.map((r) => [r.path, r.name, r.color, r.logo])) !== JSON.stringify(S.repos.map((r) => [r.path, r.name, r.color, r.logo]));
  if (!S.config && st.config.startOnDemand && st.thread) S.activeId = st.thread.dev || st.thread.preferredDev;
  S.config = st.config;
  S.home = st.home;
  S.sep = st.sep;
  S.platform = st.platform;
  S.windows = st.platform === 'win32';
  S.windowsBuild = st.windowsBuild;
  const shell = basename(st.shell).replace(/\.exe$/i, '');
  $('#shell-name').textContent = ({ pwsh: 'PowerShell 7', powershell: 'Windows PowerShell' })[shell] || shell;
  $('#shell-name').title = st.shell;
  S.configPath = st.configPath;
  S.defaultPrompts = st.defaultPrompts;
  S.agents = st.agents;
  S.presets = st.presets;
  S.repos = st.repos;
  if (st.thread) S.loop = st.thread;
  if (S.repo !== '*' && !S.repos.some((r) => r.path === S.repo)) { await selectRepo('*'); return; }
  if (agentsChanged || rebuild) { buildPanes(); if (agentsChanged) refreshUsage(); }
  else for (const a of S.agents) { const p = S.panes[a.id]; if (p) $('.pname', p.el).textContent = a.name; }
  applyRepoTheme();
  const changedScope = S.changeScope !== S.repo || reposChanged;
  if (changedScope) {
    S.changeScope = S.repo;
    S.otherRepos = false;
    S.changes = [];
    paintChanges();
    watchChanges();
  } else if (!rebuild) watchChanges();
  if (changedScope || !$('#tree').children.length) renderTree();
  renderLoop();
  renderThreadTabs();
  renderUsage();
}

// ---------------------------------------------------------------- repos & threads
function logoEl(repo, size = '') {
  const el = h('span', { class: `logo ${size}`, style: { background: repo?.color || '#3a4352' } });
  if (!repo) { el.append(icon('stack', 17)); return el; }
  el.style.color = readableOn(repo.color);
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
  pins.render();
  const repo = currentRepo();
  document.body.classList.toggle('tinted', !!repo);
  document.body.style.setProperty('--ws-color', repo?.color || '#6aa5ff');
  const logo = $('#repo-logo');
  logo.replaceWith(Object.assign(logoEl(repo), { id: 'repo-logo' }));
  $('#repo-name').textContent = repo ? repo.name : 'All repos';
  const ch = repo && S.changes.find((c) => c.path === repo.path);
  $('#repo-branch').textContent = ch?.branch ? `⎇ ${ch.branch}` : '';
  document.title = `${repo ? repo.name : 'All repos'} · Crossreview`;
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.content = '#16191f';
}

async function selectRepo(key) {
  $('#repo-menu').classList.add('hidden');
  S.repo = key;
  localStorage.setItem('aw.repo', key);
  const tabs = await api('GET', `/api/threads?open=1&repo=${encodeURIComponent(key)}`);
  if (key !== S.repo) return;
  S.threads = tabs;
  const last = localStorage.getItem(`aw.thread.${key}`);
  const pick = S.threads.find((t) => t.id === last) || S.threads[0];
  if (pick) await selectThread(pick.id);
  else await newThread();
  if (!$('#tab-threads').classList.contains('hidden')) loadThreadList();
}

async function saveThreadTitle(id, title) {
  try {
    await api('PATCH', `/api/threads/${id}`, { title });
    if (S.thread === id && S.pendingTitle === title) S.pendingTitle = null;
  } catch (e) { toast(e.message, 'err'); }
}

const drafts = new Map();
let threadRequest = 0;
async function selectThread(id) {
  const request = ++threadRequest;
  if (id === S.thread && Object.keys(S.panes).length) return;
  const requestedRepo = S.repo;
  if (S.thread && S.pendingTitle != null) await saveThreadTitle(S.thread, S.pendingTitle);
  // Keep the visible stream intact until we know which navigation won.
  if (request !== threadRequest || S.repo !== requestedRepo) return;
  const thread = await api('GET', `/api/threads/${id}`);
  if (request !== threadRequest || S.repo !== requestedRepo) return;
  if (S.thread) {
    const draft = $('#custom-line').value;
    if (draft) drafts.set(S.thread, draft); else drafts.delete(S.thread);
  }
  $('#custom-line').value = drafts.get(id) || '';
  send({ type: 'detach' });
  const sameRepo = S.config && S.loop?.repo === S.repo;
  S.thread = id;
  S.loop = thread;
  if (S.config?.startOnDemand) S.activeId = thread.dev || thread.preferredDev;
  if (S.loop.repo !== S.repo) {
    // Opened from search in another repo.
    S.repo = S.loop.repo;
    localStorage.setItem('aw.repo', S.repo);
    const tabs = await api('GET', `/api/threads?open=1&repo=${encodeURIComponent(S.repo)}`);
    if (S.thread !== id) return;
    S.threads = tabs;
  }
  localStorage.setItem(`aw.thread.${S.repo}`, id);
  if (!S.threads.some((t) => t.id === id)) S.threads.unshift(S.loop);
  S.loop.archived = false;
  S.pendingTitle = null;
  $('#task-title').value = S.loop.title || '';
  if (sameRepo && S.changeScope === S.repo) {
    buildPanes();
    renderLoop();
    renderThreadTabs();
    renderUsage();
  } else await reloadState({ rebuild: true });
}

function renderThreadTabs() {
  const bar = $('#thread-tabs');
  const prev = S.threadTabs;
  S.threadTabs = new Map();
  for (const t of S.threads) {
    const dev = S.agents.find((a) => a.id === t.dev);
    const old = prev.get(t.id);
    const tab = old?.thread === t && old.dev === dev ? old.el : makeTab(t, dev);
    tab.classList.toggle('on', t.id === S.thread);
    if (old && old.el !== tab) old.el.replaceWith(tab);
    if (tab === old?.el) S.threadTabs.set(t.id, old);
    else {
      S.threadTabs.set(t.id, { el: tab, thread: t, dev, hint: tab.title });
      inbox.updateTab(t.id);
    }
  }
  for (const [id, { el }] of prev) if (!S.threadTabs.has(id)) el.remove();
  let next = bar.firstChild;
  for (const { el } of S.threadTabs.values()) {
    if (el === next) next = next.nextSibling;
    else bar.insertBefore(el, next);
  }
  S.threadTabs.get(S.thread)?.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });

  function makeTab(t, dev) {
    return h('div', { class: 'ttab', title: `${t.title || 'Untitled thread'}\nDev: ${dev?.name || t.dev || 'First message'} · round ${t.round} · ${t.phase}\nRight-click to rename or delete`, onclick: () => selectThread(t.id), oncontextmenu: (e) => threadMenu(t, e) },
      h('span', { class: 'cdot', style: { background: dev?.color || '#888' } }),
      h('span', { class: 'tt' }, t.title || 'Untitled thread'),
      t.round > 1 || t.phase !== 'implementing' ? h('span', { class: 'tr' }, `R${t.round}`) : null,
      h('button', { class: 'tx', title: 'Close thread (stops its agents; it stays in Threads history)', onclick: (e) => { e.stopPropagation(); closeThread(t.id); } }, icon('close', 14)));
  }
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
  const items = [{ path: '*', name: 'All repos', color: '#61dfc1' }, ...S.repos];
  let sel = 0;
  const draw = () => {
    list.innerHTML = '';
    const q = filter.value.trim().toLowerCase();
    const shown = items.filter((r) => !q || r.name.toLowerCase().includes(q));
    sel = Math.min(sel, shown.length - 1);
    shown.forEach((r, i) => {
      const ch = S.changes.find((c) => c.path === r.path);
      const n = r.path === '*' ? S.changes.reduce((a, c) => a + (c.files?.length || 0), 0) : ch?.files?.length || 0;
      const live = Object.values(S.allThreads || {}).some((t) => t.repo === r.path && inbox.busy(t.id));
      const el = h('div', { class: `repo-item ${r.path === S.repo ? 'current' : ''} ${i === sel ? 'kbd' : ''}`, style: { '--c': r.color }, onclick: () => selectRepo(r.path) },
        r.path === '*' ? logoEl(null) : logoEl(r),
        h('div', { class: 'ri-main' },
          h('span', { class: 'ri-name' }, r.name),
          h('span', { class: 'ri-meta' }, r.path === '*' ? `${S.repos.length} repos` : [ch?.branch ? `⎇ ${ch.branch}` : '', n ? `${n} changed` : ch?.isRepo ? 'clean' : '', ch?.ahead ? `↑${ch.ahead}` : ''].filter(Boolean).join(' · '))),
        live ? h('span', { class: 'ri-live', title: 'Agents working' }) : null,
        r.path !== '*' && pins.toggle(r),
        r.path !== '*' ? h('button', { class: 'ghost small', title: 'Logo, color, push & deploy', onclick: (e) => { e.stopPropagation(); menu.classList.add('hidden'); repoSettings(r); } }, icon('settings', 14)) : null);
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

let threadQuery = 0;
async function loadThreadList(offset = 0) {
  const request = ++threadQuery;
  const pageSize = 40;
  const q = $('#thread-q').value.trim();
  const all = $('#thread-all').checked;
  const url = `/api/threads?${all ? '' : `repo=${encodeURIComponent(S.repo)}&`}q=${encodeURIComponent(q)}&limit=${pageSize + 1}&offset=${offset}`;
  let list;
  try { list = await api('GET', url); } catch (e) { return toast(e.message, 'err'); }
  if (request !== threadQuery || q !== $('#thread-q').value.trim()) return;
  const more = list.length > pageSize;
  list = list.slice(0, pageSize);
  if (!offset) S.allThreads = {};
  for (const t of list) S.allThreads[t.id] = t;
  const box = $('#thread-list');
  if (!offset) box.replaceChildren();
  $('.more-threads', box)?.remove();
  if (!offset && !list.length) { box.append(h('div', { class: 'empty' }, q ? 'No thread mentions that.' : 'No threads yet.')); return; }
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const day = (ts) => {
    const d = new Date(ts), now = new Date();
    const diff = Math.floor((new Date(now.toDateString()) - new Date(d.toDateString())) / 864e5);
    return diff === 0 ? 'Today' : diff === 1 ? 'Yesterday' : diff < 7 ? 'This week' : d.toLocaleDateString([], { month: 'long', year: 'numeric' });
  };
  let lastGroup = [...box.querySelectorAll('.group-label')].at(-1)?.textContent || '';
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
        h('button', { class: 'ghost small th-del', title: 'Delete thread', onclick: (e) => { e.stopPropagation(); deleteThread(t); } }, icon('trash', 14))),
      h('div', { class: 'th-meta' }, [all ? (repo?.name || 'All repos') : '', t.dev && `dev ${dev?.name || t.dev}`, `round ${t.round}`, t.archived ? 'closed' : 'open',
        new Date(t.updatedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })].filter(Boolean).join(' · ')),
      t.snippet && !t.titleMatch ? snip : null));
  }
  if (more) box.append(h('button', { class: 'ghost small more-threads',
    onclick: () => loadThreadList(offset + pageSize) }, 'Show more threads'));
}

// ---------------------------------------------------------------- plan limits
let usageRequest = 0;
async function refreshUsage() {
  if (document.hidden) return;
  const request = ++usageRequest;
  const usage = await api('GET', '/api/usage').catch(() => null);
  if (!usage || request !== usageRequest) return;
  S.usage = usage;
  renderUsage();
}
function renderUsage() {
  for (const [i, a] of S.agents.entries()) {
    const p = S.panes[a.id];
    if (!p) continue;
    const box = $('.usage', p.el);
    box.innerHTML = '';
    const u = S.usage[a.id];
    if (!u) continue;
    $('.pname', p.el).title = `${a.name} · ${u.available ? 'Alt+' + (i + 1) : u.reason}`;
    if (!u.available) continue;
    const prefix = a.kind === 'agy' ? 'Gemini · ' : '';
    const fmt = (ts) => {
      if (!ts) return '';
      const mins = Math.max(0, Math.round((ts - Date.now()) / 60000));
      return mins < 60 ? `${mins} min` : mins < 48 * 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${Math.round(mins / 1440)} days`;
    };
    for (const w of u.windows) {
      const left = Math.round(w.leftPct);
      const cls = left > 50 ? 'ok' : left > 20 ? 'mid' : 'low';
      box.append(h('span', { class: `u ${cls}`, title: `${prefix}${w.label === '5h' ? '5-hour' : w.label === 'week' ? 'Weekly' : w.label} limit: ${left}% left${w.resetsAt ? `, resets in ${fmt(w.resetsAt)}` : ''}\nAs of ${new Date(u.updatedAt).toLocaleTimeString()}` }, `${w.label === 'week' ? 'wk' : w.label} ${left}%`));
    }
  }
}

function setSidebar(show) {
  $('#main').classList.toggle('collapsed', !show);
  $('#btn-sidebar').setAttribute('aria-expanded', show);
  if (window.innerWidth > 760) localStorage.setItem('aw.collapsed', show ? '' : '1');
}

function shortcutDialog() {
  const keys = [
    ['Commands', '⌘K'], ['Zoom active terminal', '⌘+ / ⌘− / ⌘0'], ['Switch repository', '⌃⇧O'], ['New thread', '⌃⇧T'], ['Search threads', '⌃⇧H'],
    ['Focus an agent', '⌥1 – ⌥9'], ['Toggle focus layout', '⌥0'], ['Toggle sidebar', '⌥B'],
    ['Request review', '⌃⇧R'], ['Send reviews to dev', '⌃⇧F'],
    ['Preview a file', '⌥ + click'], ['Copy selection', '⌘C'], ['Paste text or files', '⌘V'],
    ['Confirm dialog', '⌘Enter'], ['Close dialog or viewer', 'Esc'],
  ];
  modal({ title: 'Keyboard shortcuts', body: h('div', { class: 'shortcuts' },
    keys.map(([label, key]) => h('div', {}, label, h('kbd', {}, keyLabel(key))))), actions: [{ label: 'Done' }] });
}

function commands() {
  palette({ h, api, modal, toast, S, basename, viewFile, selectThread, selectRepo, commands: [
    ['New thread', 'plus', () => newThread()],
    ...S.agents.map((a) => ['Focus ' + a.name, 'terminal', () => setActive(a.id)]),
    ['Request review', 'review', () => guarded(requestReview)],
    ['Send reviews to developer', 'send', () => guarded(sendFeedback)],
    ['Create scheduled task', 'clock', () => schedules.show({ create: true })],
    ['Schedules and history', 'clock', () => schedules.show()],
    ['Open inbox', 'inbox', inbox.show],
    ['Agent activity', 'terminal', inbox.agents],
    ['Redraw terminal', 'retry', () => S.panes[S.activeId]?.redraw()],
    ['Layout · side by side', 'columns', () => layout.layout('columns')],
    ['Layout · stacked', 'stack', () => layout.layout('rows')],
    ['Layout · toggle focus', 'expand', () => layout.focus()],
    ['Toggle full screen', 'expand', layout.fullscreen],
    ['Settings', 'settings', settingsDialog],
    ['Keyboard shortcuts', 'keys', shortcutDialog],
  ] });
}

function wireUi() {
  for (const el of document.querySelectorAll('[data-icon]')) el.prepend(icon(el.dataset.icon));
  setSidebar(window.innerWidth > 760 && localStorage.getItem('aw.collapsed') !== '1');
  $('#btn-sidebar').onclick = () => setSidebar($('#main').classList.contains('collapsed'));
  $('#changes').addEventListener('mousedown', e => {
    if (e.button === 0 && e.target.closest('.file-row')) holdingChange = true;
  });
  for (const event of ['mouseup', 'dragend', 'blur']) window.addEventListener(event, releaseChange);
  for (const b of document.querySelectorAll('.tabs button[data-tab]')) {
    b.addEventListener('click', () => {
      $('.sidebar-hint').classList.toggle('hidden', b.dataset.tab !== 'files');
      for (const x of document.querySelectorAll('.tabs button[data-tab]')) x.classList.toggle('active', x === b);
      for (const t of ['threads', 'files', 'changes']) $(`#tab-${t}`).classList.toggle('hidden', b.dataset.tab !== t);
      localStorage.setItem('aw.tab', b.dataset.tab);
      if (b.dataset.tab === 'changes') { renderChanges(); watchChanges(true); }
      else if (S.otherRepos) {
        S.otherRepos = false;
        S.changes = S.changes.filter((r) => r.path === S.repo);
        paintChanges();
        watchChanges();
      }
      if (b.dataset.tab === 'threads') { loadThreadList(); $('#thread-q').focus(); }
    });
  }
  $('#tree-filter').addEventListener('input', debounce(applyFilter, 120));
  
  $('#btn-settings').onclick = settingsDialog;
  $('#repo-switch').onclick = openRepoMenu;
  document.addEventListener('mousedown', (e) => {
    if (window.innerWidth <= 760 && e.target.closest('#workspace')) setSidebar(false);
    if (!e.target.closest('#repo-menu, #repo-switch')) $('#repo-menu').classList.add('hidden');
  });
  $('#thread-q').addEventListener('input', debounce(() => loadThreadList(), 200));
  $('#thread-all').onchange = () => loadThreadList();
  $('#btn-palette').onclick = commands;
  $('#steps').onclick = roundDialog;
  $('#btn-roles').onclick = () => {
    const hidden = $('.roles').classList.toggle('hidden');
    $('#btn-roles').setAttribute('aria-expanded', !hidden);
  };
  $('#btn-review').addEventListener('click', () => {
    if (!S.loop?.reviewers.length && $('.roles').classList.contains('hidden')) $('#btn-roles').click();
  });
  $('#next-thread').onclick = () => newThread();
  $('#complete').onclick = () => {
    updateLoop({ phase: S.loop.phase === 'complete' ? 'implementing' : 'complete' });
    $('#btn-roles').click();
  };
  $('#repeat').onclick = () => guarded(requestReview);
  $('#btn-review').onclick = () => guarded(requestReview);
  $('#btn-feedback').onclick = () => guarded(sendFeedback);
  $('#round-badge').onclick = roundDialog;
  $('#btn-new-task').onclick = () => newThread();
  $('#viewer-close').onclick = closeViewer;
  window.addEventListener('beforeunload', (e) => {
    if (editing?.dirty) { e.preventDefault(); e.returnValue = true; }
  });
  $('#viewer').addEventListener('keydown', (e) => {
    if (e.isComposing || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    if (e.key.toLowerCase() === 's' && editing) {
      e.preventDefault();
      editing.save();
    }
    if (e.key.toLowerCase() !== 'a') return;
    e.preventDefault();
    const body = $('#viewer-body');
    const source = $('textarea', body);
    if (source) { source.focus(); source.select(); }
    else if ($('iframe', body)) $('iframe', body).focus();
    else window.getSelection().selectAllChildren(body);
  });
  $('#viewer-insert').onclick = () => {
    const path = viewerPath;
    if (path && closeViewer()) insertPath(S.activeId, path);
  };
  $('#btn-schedules').onclick = (e) => { e.stopPropagation(); schedules.show(); };
  $('#git-summary').onclick = () => { setSidebar(true); $('[data-tab="changes"]').click(); };
  $('#connection').onclick = () => modal({ title: $('#connection').textContent,
    body: [h('code', {}, location.origin), h('span', {}, $('#shell-name').title)], actions: [{ label: 'Done' }] });
  $('#btn-jobs-toggle').onclick = () => {
    const c = $('#jobs').classList.toggle('collapsed');
    $('#btn-jobs-toggle').setAttribute('aria-expanded', !c);
  };
  const saveTitle = debounce(async () => {
    if (S.pendingTitle != null && S.thread) await saveThreadTitle(S.thread, S.pendingTitle);
  }, 400);
  $('#task-title').addEventListener('input', (e) => { S.pendingTitle = e.target.value; saveTitle(); });
  $('#modal').addEventListener('mousedown', (e) => { if (e.target.id === 'modal') $('#modal').close(); });
  $('#preview-toggle').checked = localStorage.getItem('aw.preview') === '1';
  $('#preview-toggle').onchange = (e) => {
    localStorage.setItem('aw.preview', e.target.checked ? '1' : '');
    if (e.target.checked && S.loop.autoFeedback) updateLoop({ autoFeedback: false });
  };
  $('#custom-line').addEventListener('input', () => {
    const key = S.loop?.phase === 'reviewing' && currentReview(S.loop)?.reviewId;
    if (key && S.loop.autoFeedback && S.manualReview !== key) {
      S.manualReview = key;
      updateLoop({ manualReview: key });
    }
  });
  $('#custom-line').addEventListener('keydown', (e) => {
    if (S.loop && e.key === 'Enter' && !e.shiftKey && !e.isComposing && !e.repeat) { e.preventDefault(); guarded(S.loop.phase === 'reviewing' ? sendFeedback : requestReview); }
  });

  // Sidebar resize
  const rz = $('#resizer');
  const saved = localStorage.getItem('aw.sidebar');
  if (saved) document.documentElement.style.setProperty('--sidebar-w', saved);
  rz.addEventListener('mousedown', (e) => {
    e.preventDefault();
    rz.classList.add('drag');
    const move = (ev) => document.documentElement.style.setProperty('--sidebar-w', `${Math.max(230, Math.min(620, ev.clientX))}px`);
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
    if ($('#modal').open || e.isComposing || $('.popup:popover-open')) return;
    if ((IS_MAC ? e.metaKey : e.ctrlKey) && !e.altKey) {
      if (e.code === 'KeyK' && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); commands(); return; }
      if (['=', '+', '-', '0'].includes(e.key)) {
        e.preventDefault(); e.stopPropagation();
        layout.zoom(S.activeId, e.key === '0' ? 0 : e.key === '-' ? -1 : 1);
        return;
      }
    }
    if (e.key === 'Escape' && document.body.classList.contains('zen')) {
      e.stopPropagation(); layout.fullscreen(); return;
    }
    if (e.altKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyB') {
      e.preventDefault(); e.stopPropagation(); $('#btn-sidebar').click(); return;
    }
    if (e.key === 'Escape') {
      if (!$('#repo-menu').classList.contains('hidden')) { $('#repo-menu').classList.add('hidden'); $('#repo-switch').focus(); e.preventDefault(); return; }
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
    if (e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey && !e.repeat) {
      if (e.code === 'KeyR') { e.preventDefault(); e.stopPropagation(); guarded(requestReview); }
      if (e.code === 'KeyF') { e.preventDefault(); e.stopPropagation(); guarded(sendFeedback); }
      if (e.code === 'KeyO') { e.preventDefault(); e.stopPropagation(); openRepoMenu(); }
      if (e.code === 'KeyT') { e.preventDefault(); e.stopPropagation(); newThread(); }
      if (e.code === 'KeyH') { e.preventDefault(); e.stopPropagation(); setSidebar(true); $('.tabs button[data-tab="threads"]').click(); }
    }
  }, true);
}

wireUi();
localizeKeys();
{
  const st = await api('GET', '/api/state');
  S.repos = st.repos;
  S.agents = st.agents; // The inbox can arrive before the first thread loads.
  for (const j of st.jobs || []) onJobMessage({ type: 'job', job: j, replay: true });
  if (S.repo !== '*' && !S.repos.some((r) => r.path === S.repo)) S.repo = '*';
}
connect();
await selectRepo(S.repo);
const savedTab = localStorage.getItem('aw.tab');
if (savedTab && savedTab !== 'files') document.querySelector(`.tabs button[data-tab="${savedTab}"]`)?.click();
refreshUsage();
function repaintTerminals() {
  for (const pane of Object.values(S.panes)) pane.repaint();
}
window.addEventListener('focus', repaintTerminals);
window.addEventListener('pageshow', repaintTerminals);
document.addEventListener('visibilitychange', () => {
  reportVisible();
  watchChanges();
  if (!document.hidden) { repaintTerminals(); refreshUsage(); pollReviews(); }
});
setInterval(() => { if (!document.hidden) refreshUsage(); }, 60000);
