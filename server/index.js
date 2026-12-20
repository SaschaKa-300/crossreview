#!/usr/bin/env node
import { splitCommand } from './command.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { loadConfig, mergeConfig, saveConfig, resolveRepos, expandHome, CONFIG_PATH, CONFIG_DIR, DEFAULT_PROMPTS, AGENT_PRESETS, activeAgents } from './config.js';
import { createFile, createFolder, mediaFile, readFileView, saveFile } from './files.js';
import { htmlPreviews } from './html-preview.js';
import { Changes } from './changes.js';
import { currentReview, markedReview } from '../public/review-text.js';
import { antigravityReply, nativeReply, reviewOutput, terminalOutput } from './replies.js';
import { Activity } from './activity.js';
import { TerminalManager } from './pty.js';
import { repoStatus, fileDiff, isInside } from './git.js';
import { describe, expression } from './schedule-text.js';
import { Scheduler, previewCron } from './scheduler.js';
import { JobRunner } from './jobs.js';
import { AGY_ENV, IS_WIN, defaultShell, COMMIT_COMMAND, resolveCommand, clearResolveCache, candidatesFor, inheritedAgentVars, summarizeVars, loginWhich } from './env.js';
import { usageFor, kindOf, claudeLaunchExtras } from './usage.js';
import { reveal, revealTarget } from './reveal.js';
import { pickFolders } from './picker.js';
import { nameThread } from './naming.js';
import { resumeCommand, paneSessionFile, scanCodexSessions, noteAgentUse, lastThreadFor } from './sessions.js';
import { decodeTranscript } from './transcript.js';
import { hibernate, sleepKey } from './hibernate.js';
import { chooseDeveloper, submittedPrompt, modelOptions, roleFlags } from './roles.js';
import { History } from './history.js';
import { newThread, buildReviewPrompts, buildFeedbackPrompt, reviewStatus } from './loop.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let cfg = loadConfig();
const threads = new History(CONFIG_DIR, cfg.agents.map((a) => a.id));
const PORT = Number(process.env.PORT || cfg.port || 4777);
const HOST = '127.0.0.1';

const clients = new Set();
const broadcast = (msg) => {
  const s = JSON.stringify(msg);
  for (const c of clients) if (c.readyState === 1) c.send(s);
};
const activity = new Activity(path.join(CONFIG_DIR, 'inbox.json'), broadcast, threads);
const terms = new TerminalManager((...args) => activity.signal(...args), (id, final) => threads.changed(parseTermId(id).key, final));
const jobs = new JobRunner(broadcast);

const changes = new Changes();
const stopped = new Set();
let cachedRepos, discoveredAt;
function repos() {
  if (!cachedRepos || Date.now() - discoveredAt > 5000) {
    cachedRepos = resolveRepos(cfg);
    discoveredAt = Date.now();
  }
  return cachedRepos;
}
const workspaceRoot = () => path.resolve(expandHome(cfg.workspaceRoot || '~'));
// A repo space is one repo (key = its path) or "*" = all repos under the workspace root.
// Each space holds any number of threads; each thread has its own three agent terminals
// and its own review loop (dev, reviewers, rounds).
function space(key = '*') {
  if (key === '*') return { key, root: workspaceRoot(), repos: repos() };
  const repo = repos().find((r) => r.path === key);
  if (!repo) throw new Error('Unknown repo');
  return { key, root: repo.path, repos: [repo], repo };
}
/** Context for one thread: its space plus the thread itself (which is also its loop state). */
function ctxFor(threadId) {
  const thread = threads.get(threadId);
  if (!thread) throw new Error('Unknown thread');
  const sp = space(thread.repo);
  thread.root = sp.root;
  assignRoles(thread);
  return { ...sp, key: thread.id, repoKey: sp.key, thread };
}
function assignRoles(thread) {
  // Agents can be turned off in Settings; keep the thread's roles pointing at enabled ones.
  const ids = activeAgents(cfg).map((a) => a.id);
  if (!ids.includes(thread.preferredDev)) thread.preferredDev = ids[0];
  if (thread.dev && !ids.includes(thread.dev)) thread.dev = ids[0];
  thread.reviewers = (thread.reviewers || []).filter((r) => ids.includes(r) && r !== thread.dev);
}
const wsOf = (req) => ctxFor(String(req.query.t || req.body?.t || ''));
const agentCwd = (agent, ws) => (ws.repoKey === '*' || ws.key === '*' ? path.resolve(expandHome(agent?.cwd || cfg.workspaceRoot || '~')) : ws.root);
const termId = (ws, agentId) => `${ws.key}|${agentId}`;
function parseTermId(id) {
  const i = String(id).lastIndexOf('|');
  return { key: id.slice(0, i), agentId: id.slice(i + 1) };
}
const loopFor = (ws) => ws.thread;
const TRANSCRIPTS = path.join(CONFIG_DIR, 'transcripts');
const transcriptPath = (threadId, agentId) => path.join(TRANSCRIPTS, `${threadId.replace(/[^\w-]/g, '_')}--${agentId}.log`);
/** How to launch an agent: claude panes get a status line that reports plan limits to us. */
function launchSpec(agent, ws, shellOnly = false, expected) {
  const tid = termId(ws, agent?.id);
  const spec = { command: shellOnly ? '' : agent?.command, name: agent?.name, cwd: agentCwd(agent, ws), transcript: transcriptPath(ws.key, agent?.id), env: {} };
  if (shellOnly || !agent) return spec;
  // Pick up the conversation this pane had before (after a restart or reopening a closed thread).
  spec.originalCommand = agent.command;
  const kind = kindOf(agent.command);
  spec.kind = kind;
  if (kind === 'agy') Object.assign(spec.env, AGY_ENV);
  spec.flags = roleFlags(agent, !ws.thread.dev || agent.id === ws.thread.dev ? 'dev' : 'review');
  if (expected && cfg.resumeSessions === false) throw new Error('Session resume is disabled.');
  if (cfg.resumeSessions !== false) Object.assign(spec, resumeCommand(agent, tid, {
    threadId: ws.key, lastThread: lastThreadFor(agent.id), expected,
  }));
  // Keep the interactive Codex UI in normal scrollback. Leave custom
  // subcommands and wrappers alone.
  if (kind === 'codex' && !splitCommand(agent.command).rest.trim()) {
    if (cfg.codexInline !== false) spec.command += ' --no-alt-screen';
    if (!spec.resumed && agent.approveForMe === true) spec.command += ' --approve-for-me';
  }
  spec.command += spec.flags;
  if (kind === 'claude') {
    // ConPTY can leave stale cells after incremental fullscreen repaints.
    if (IS_WIN) {
      spec.env.CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT = process.env.CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT ?? '1';
      if (cfg.claudeFullscreen !== false && !splitCommand(agent.command).rest.trim()) {
        spec.env.CLAUDE_CODE_NO_FLICKER = process.env.CLAUDE_CODE_NO_FLICKER ?? '1';
      }
    }
    spec.env.AW_PANE_SESSION_FILE = paneSessionFile(tid);
    if (cfg.trackUsage !== false) {
      const x = claudeLaunchExtras();
      spec.command += x.flags;
      Object.assign(spec.env, x.env);
    }
  }
  return spec;
}

let scanningSessions = false;
// Codex doesn't tell us its session id, so look at which session file each codex pane has open.
setInterval(() => {
  if (scanningSessions || cfg.resumeSessions === false) return;
  const live = [...terms.terms.values()].filter(t => !t.exited && t.kind === 'codex');
  // Keep the entire batch for unambiguous Windows matching. Back off only
  // when every pane is matched and none has received input since the scan.
  const now = Date.now();
  if (live.every(t => t.nextScan > now && t.scanEdit === t.edit)) return;
  const panes = live.map(t => ({ termId: t.id, pid: t.proc.pid, cwd: t.cwd, startedAt: t.startedAt, edit: t.edit }));
  const current = () => live.every(t => terms.terms.get(t.id) === t && !t.exited);
  scanningSessions = true;
  scanCodexSessions(panes, current).then(() => {
    panes.forEach((pane, i) => {
      if (!pane.found) return;
      live[i].nextScan = now + 60000;
      live[i].scanEdit = pane.edit;
    });
  }).catch(() => {}).finally(() => { scanningSessions = false; });
}, 10000).unref();

function noteInput(id) {
  const { key, agentId } = parseTermId(id);
  const kind = kindOf(agentById(agentId)?.command);
  if (kind !== 'claude' && kind !== 'codex') noteAgentUse(id, key, agentId);
}

// The first submitted task owns the thread. Automated review pastes go
// straight to the PTY and cannot claim a role or trigger another title.
function noteTyping(term, data, waiting) {
  if (term.hasTask || !term.command) return;
  const { key, agentId } = parseTermId(term.id);
  const t = threads.get(key);
  if (!t || (t.dev && (t.dev !== agentId || t.messageCount || t.autoNameTried))) return;
  const prompt = submittedPrompt(term, data, waiting);
  if (!prompt) return;
  if (!t.dev) {
    chooseDeveloper(t, agentId, activeAgents(cfg).map((a) => a.id));
    // Unused warm panes can now start with the correct review profile.
    for (const a of activeAgents(cfg)) {
      const other = terms.terms.get(t.id + '|' + a.id);
      if (!other?.command || other === term || other.lastInput || other.resumed || other.exited ||
          other.flags === roleFlags(a, 'review') || splitCommand(a.command).rest.trim() ||
          activity.live.get(other.id)?.state === 'waiting') continue;
      if (terms.kill(other.id, true)) {
        stopped.add(other.id);
        for (const c of clients) if (c.watching?.has(other.id)) c.send(JSON.stringify({ type: 'stopped', id: other.id }));
      }
    }
  }
  term.hasTask = true;
  t.messageCount = 1;
  const name = cfg.autoNameThreads !== false && !t.title && !t.autoNameTried;
  if (name) t.autoNameTried = true;
  persistLoop({ thread: t });
  if (name) maybeAutoName(t, prompt).catch((e) => console.error('Thread title:', e.message));
}
async function maybeAutoName(t, context) {
  const dev = agentById(t.dev);
  if (!dev) return;
  let title = '';
  try { title = await nameThread({ agent: dev, cwd: path.resolve(expandHome(t.root || cfg.workspaceRoot || '~')), context }); } catch {}
  if (!title || !threads.get(t.id) || t.dev !== dev.id || t.title) return; // deleted meanwhile, or the user named it
  t.title = title;
  t.autoNamed = true;
  t.updatedAt = Date.now();
  threads.save(t);
  broadcast({ type: 'thread', thread: t });
}
function ensureAgent(ws, agentId, size = {}) {
  const id = termId(ws, agentId);
  const expected = ws.thread.sleeping?.[agentId];
  const term = terms.ensure(id, () => ({ ...launchSpec(agentById(agentId), ws, false, expected), ...size }));
  if (expected) {
    delete ws.thread.sleeping[agentId];
    threads.save(ws.thread, false);
  }
  return term;
}
function requireAgent(ws, agentId) {
  const agent = agentById(agentId);
  const id = termId(ws, agentId);
  if (!agent || agent.enabled === false || !terms.hasAgent(id)) {
    throw new Error(`Start ${agent?.name || agentId} in its pane before sending a prompt.`);
  }
  const term = terms.terms.get(id);
  if (term.draft) throw new Error(`Finish or clear the input in the ${agent.name} terminal first.`);
  if (activity.live.get(id)?.state === 'waiting') throw new Error(`Answer the prompt in the ${agent.name} terminal first.`);
  return term;
}
const agentById = (id) => cfg.agents.find((a) => a.id === id);
const allowedRoots = () => [workspaceRoot(), ...repos().map((r) => r.path)];
const isAllowed = (p) => allowedRoots().some((root) => isInside(root, p));
const persistLoop = (ws) => {
  ws.thread.updatedAt = Date.now();
  activity.reconcile(ws.thread);
  threads.save(ws.thread);
  broadcast({ type: 'thread', thread: ws.thread });
};

// ---- Security: this server can run commands, so only accept requests from our own page on localhost.
const okHost = (h) => h === `127.0.0.1:${PORT}` || h === `localhost:${PORT}`;
const okOrigin = (o) => !o || o === `http://127.0.0.1:${PORT}` || o === `http://localhost:${PORT}`;

const app = express();
const previews = htmlPreviews(PORT);
app.use(previews.serve);
app.use((req, res, next) => {
  if (!okHost(req.headers.host) || !okOrigin(req.headers.origin)) return res.status(403).send('Forbidden');
  if (req.method !== 'GET' && req.headers['x-workbench'] !== '1') return res.status(403).send('Missing header');
  res.set('Content-Security-Policy', "frame-ancestors 'none'");
  next();
});
// Even JSON attachments are files. Preserve their bytes instead of parsing them as an API body.
app.use('/api/attachment', express.raw({ type: () => true, limit: '50mb' }));
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(ROOT, 'public')));
app.use('/vendor/dompurify', express.static(path.join(ROOT, 'node_modules/dompurify/dist')));
app.use('/vendor/magick', express.static(path.join(ROOT, 'node_modules/@imagemagick/magick-wasm/dist')));
app.use('/vendor/xterm', express.static(path.join(ROOT, 'node_modules/@xterm/xterm')));
app.use('/vendor/addon-unicode11', express.static(path.join(ROOT, 'node_modules/@xterm/addon-unicode11/lib')));
app.use('/vendor/addon-fit', express.static(path.join(ROOT, 'node_modules/@xterm/addon-fit')));
app.use('/vendor/addon-web-links', express.static(path.join(ROOT, 'node_modules/@xterm/addon-web-links')));

const wrap = (fn) => (req, res) => Promise.resolve().then(() => fn(req, res)).catch((e) => res.status(400).json({ error: e.message }));

app.get('/api/state', wrap(async (req, res) => {
  // `t` selects the thread whose agents' working folders are reported; falls back to all repos.
  let ws;
  try { ws = wsOf(req); } catch { ws = { ...space('*'), repoKey: '*', key: '' }; }
  res.json({
    thread: ws.thread || null,
    running: runningByThread(),
    config: cfg,
    home: os.homedir(),
    sep: path.sep,
    platform: process.platform,
    windowsBuild: process.platform === 'win32' ? Number(os.release().split('.')[2]) : undefined,
    shell: defaultShell(),
    configPath: CONFIG_PATH,
    defaultPrompts: DEFAULT_PROMPTS,
    workspaceRoot: workspaceRoot(),
    repos: await Promise.all(repos().map(async (r) => ({ ...r, detectedLogo: !r.logo && r.exists && !!await detectLogo(r.path) }))),
    agents: activeAgents(cfg).map((a) => ({ ...a, cwd: agentCwd(a, ws), kind: kindOf(a.command) })),
    presets: AGENT_PRESETS,
    terminals: terms.status(),
    jobs: req.query.jobs === '0' ? [] : jobs.list(),
  });
}));

app.get('/api/model-options', wrap((req, res) => res.json(modelOptions(cfg.agents))));

app.put('/api/config', wrap((req, res) => {
  const next = req.body;
  if (!next || !Array.isArray(next.agents) || !next.prompts) throw new Error('Config needs agents and prompts');
  const seen = new Set();
  for (const a of next.agents) {
    roleFlags(a, 'dev');
    roleFlags(a, 'review');
    if (!a.id || !/^[\w-]+$/.test(a.id)) throw new Error(`Agent "${a.name}" needs an id made of letters, digits, - or _`);
    if (seen.has(a.id)) throw new Error(`Two agents share the id "${a.id}"`);
    if (!String(a.command || '').trim()) throw new Error(`Agent "${a.name}" needs a command`);
    seen.add(a.id);
  }
  cfg = mergeConfig(cfg, next);
  threads.agents = cfg.agents.map((a) => a.id);
  saveConfig(cfg);
  cachedRepos = null;
  // Stop the terminals of agents that were switched off or removed.
  const active = new Set(activeAgents(cfg).map((a) => a.id));
  for (const t of terms.status()) if (!active.has(parseTermId(t.id).agentId)) terms.kill(t.id);
  activity.resolve((e) => e.agent && !active.has(e.agent));
  broadcast({ type: 'config-changed' });
  res.json({ ok: true });
}));

const repoEntry = (p) => {
  cfg.repos ||= [];
  let e = cfg.repos.find((r) => path.resolve(expandHome(r.path)) === p);
  if (!e) cfg.repos.push((e = { path: p }));
  return e;
};

app.post('/api/repos', wrap((req, res) => {
  const raw = String(req.body.path || '').trim().replace(/^"(.*)"$/, '$1');
  if (!raw) throw new Error('Enter a folder path or browse for a folder.');
  const p = path.resolve(expandHome(raw));
  if (!safeIsDir(p)) throw new Error(`No such folder: ${p}`);
  const e = repoEntry(p);
  delete e.hidden;
  if (req.body.name) e.name = req.body.name;
  saveConfig(cfg);
  cachedRepos = null;
  broadcast({ type: 'config-changed' });
  res.json({ ok: true, path: p });
}));

// Native Finder / Explorer folder picker.
app.post('/api/pick-folder', wrap(async (req, res) => {
  const paths = await pickFolders({ prompt: req.body.prompt || 'Choose a folder', multiple: !!req.body.multiple, start: expandHome(req.body.start) || workspaceRoot() });
  res.json({ paths });
}));

app.post('/api/repos/many', wrap((req, res) => {
  const added = [];
  for (const raw of req.body.paths || []) {
    const p = path.resolve(expandHome(String(raw)));
    if (!safeIsDir(p)) continue;
    const e = repoEntry(p);
    delete e.hidden;
    added.push(p);
  }
  saveConfig(cfg);
  cachedRepos = null;
  broadcast({ type: 'config-changed' });
  res.json({ added });
}));

app.patch('/api/repos', wrap((req, res) => {
  const { path: p, push, deploy, name, remove, color, logo } = req.body;
  if (!repos().some((r) => r.path === p)) throw new Error('Unknown repo');
  const e = repoEntry(p);
  if (remove) e.hidden = true;
  else {
    Object.assign(e, push !== undefined && { push }, deploy !== undefined && { deploy }, name && { name }, color && { color });
    if (logo !== undefined) {
      if (logo && String(logo).length > 400_000) throw new Error('Logo image is too large');
      if (logo) e.logo = logo; else delete e.logo;
    }
  }
  saveConfig(cfg);
  cachedRepos = null;
  broadcast({ type: 'config-changed' });
  res.json({ ok: true });
}));

// ---- Repo logos: a configured one (emoji or data URL) wins, else a logo/favicon found in the repo.
const LOGO_CANDIDATES = [
  'logo.svg', 'logo.png', 'icon.svg', 'icon.png', 'assets/logo.svg', 'assets/logo.png', 'docs/logo.svg', 'docs/logo.png',
  'public/logo.svg', 'public/logo.png', 'public/icon.svg', 'public/icon.png', 'public/favicon.svg', 'public/favicon.png',
  'public/apple-touch-icon.png', 'app/icon.svg', 'app/icon.png', 'src/app/icon.svg', 'src/app/icon.png', 'static/logo.png',
  'static/favicon.png', 'src/assets/logo.svg', 'src/assets/logo.png', 'public/favicon.ico', 'app/favicon.ico', 'src/app/favicon.ico',
];
const logos = new Map();
async function detectLogo(repoPath) {
  const prior = logos.get(repoPath);
  if (prior && prior.until > Date.now()) return prior.value;
  const value = (async () => {
    for (const c of LOGO_CANDIDATES) {
      const file = path.join(repoPath, c);
      const stat = await fs.promises.stat(file).catch(() => null);
      if (stat?.isFile() && stat.size < 1_000_000) return file;
    }
    return null;
  })();
  if (logos.size >= 500) logos.delete(logos.keys().next().value);
  logos.set(repoPath, { until: Date.now() + 300000, value });
  return value;
}
app.get('/api/repo-logo', async (req, res) => {
  const repo = repos().find((r) => r.path === req.query.repo);
  const f = repo && await detectLogo(repo.path);
  if (!f) return res.status(404).end();
  res.set('Cache-Control', 'max-age=300');
  res.sendFile(f);
});

// ---- Files
app.get('/api/find', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const ignore = new Set(['.git', 'node_modules', ...cfg.ignore || []]);
  const dirs = wsOf(req).repos.filter((r) => r.exists).map((r) => r.path);
  const files = [];
  if (q) for (let i = 0; i < dirs.length && i < 5000 && !res.destroyed; i++) {
    const entries = await fs.promises.readdir(dirs[i], { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (ignore.has(e.name) || e.isSymbolicLink()) continue;
      const full = path.join(dirs[i], e.name);
      if (e.isDirectory()) dirs.push(full);
      else if (e.isFile() && e.name.toLowerCase().includes(q)) files.push(full);
      if (files.length >= 50) return res.json(files);
    }
  }
  res.json(files);
}));
app.get('/api/tree', wrap(async (req, res) => {
  const dir = path.resolve(String(req.query.path || ''));
  if (!isAllowed(dir)) throw new Error('Path outside workspace');
  const ignore = new Set(cfg.ignore || []);
  const ents = await fs.promises.readdir(dir, { withFileTypes: true });
  const out = ents
    .filter((e) => !ignore.has(e.name))
    .map((e) => ({ name: e.name, path: path.join(dir, e.name), dir: e.isDirectory() || (e.isSymbolicLink() && safeIsDir(path.join(dir, e.name))) }))
    .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.dir ? -1 : 1));
  res.json(out);
}));
function safeIsDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }

app.post('/api/reveal', wrap(async (req, res) => {
  const item = await revealTarget(req.body?.path, allowedRoots());
  await reveal(item);
  res.json({ ok: true });
}));

app.get('/api/file', wrap(async (req, res) => {
  res.json(await readFileView(req.query.path, allowedRoots(), req.query.preview === '1'));
}));
app.post('/api/html-preview', wrap(async (req, res) => {
  res.json(await previews.open(req.body.path, allowedRoots(), req.body.online));
}));
app.delete('/api/html-preview/:id', (req, res) => {
  previews.close(req.params.id);
  res.json({ ok: true });
});
app.get('/api/file/media', wrap(async (req, res) => {
  const file = req.query.path;
  const { actual, mime } = await mediaFile(file, allowedRoots());
  res.set({
    'Content-Type': mime,
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Disposition': "inline; filename*=UTF-8''" + encodeURIComponent(path.basename(file)).replaceAll("'", '%27'),
    // SVG must remain inert even if the image URL is opened directly.
    'Content-Security-Policy': mime === 'application/pdf' ? "frame-ancestors 'self'" :
      "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'",
  });
  if (/\.svgz$/i.test(file)) res.set('Content-Encoding', 'gzip');
  // sendFile streams byte ranges for the built-in PDF viewer.
  res.sendFile(actual, { dotfiles: 'allow', cacheControl: false });
}));
app.post('/api/file', wrap(async (req, res) => {
  res.status(201).json(await createFile(req.body, allowedRoots()));
}));
app.post('/api/folder', wrap(async (req, res) => {
  res.status(201).json(await createFolder(req.body, allowedRoots()));
}));
app.put('/api/file', wrap(async (req, res) => {
  res.json(await saveFile(req.body, allowedRoots()));
}));

// ---- Git
app.get('/api/changes', wrap(async (req, res) => {
  const scope = req.query.t ? wsOf(req).repos : repos();
  const list = await Promise.all(scope.map(async (r) => {
    if (!r.exists) return { ...r, error: 'folder not found' };
    try { return { ...r, ...(await repoStatus(r.path)) }; } catch (e) { return { ...r, error: e.message }; }
  }));
  res.json(list);
}));

app.get('/api/diff', wrap(async (req, res) => {
  const repo = path.resolve(String(req.query.repo || ''));
  if (!repos().some((r) => r.path === repo)) throw new Error('Unknown repo');
  const file = String(req.query.file || '');
  if (!isInside(repo, path.resolve(repo, file))) throw new Error('Bad path');
  res.json({ diff: await fileDiff(repo, file) });
}));

function runningByThread() {
  const running = {};
  for (const t of terms.status()) {
    if (t.exited) continue;
    const k = parseTermId(t.id).key;
    running[k] = Math.max(running[k] || 0, t.lastOutput);
  }
  return running; // thread id -> last output time
}

// ---- Threads
app.get('/api/threads', wrap(async (req, res) => {
  const query = String(req.query.q || '').trim().toLowerCase();
  const repo = req.query.repo ? String(req.query.repo) : null;
  const open = req.query.open === '1';
  const limit = Math.max(1, Math.min(200, parseInt(req.query.limit, 10) || 200));
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  const live = Object.create(null);
  if (query) for (const t of terms.terms.values()) {
    if (!t.dirty) continue;
    const { key, agentId } = parseTermId(t.id);
    (live[key] ||= {})[agentId] = t.buffer;
  }
  const rows = await threads.search({ query, repo, open, limit, offset }, live);
  res.json(rows);
}));

app.post('/api/threads', wrap((req, res) => {
  const sp = space(String(req.body.repo || '*'));
  const [prev] = threads.list({ repo: sp.key, limit: 1 });
  const t = newThread({ repo: sp.key, root: sp.root, title: req.body.title || '', prev });
  assignRoles(t);
  threads.save(t);
  broadcast({ type: 'thread', thread: t });
  res.json(t);
}));

app.get('/api/threads/:id', wrap((req, res) => res.json(ctxFor(req.params.id).thread)));

app.patch('/api/threads/:id', wrap((req, res) => {
  const ws = ctxFor(req.params.id);
  const t = ws.thread;
  if (req.body.dev && !activeAgents(cfg).some((a) => a.id === req.body.dev)) throw new Error('Unknown developer');
  if (req.body.reviewers) t.rolesEdited = true;
  if (typeof req.body.autoFeedback === 'boolean') t.autoFeedback = req.body.autoFeedback;
  if (req.body.manualReview && req.body.manualReview === currentReview(t)?.reviewId) pendingFeedback.delete(t.id);
  if (req.body.autoFeedback === false || ['dev', 'reviewers', 'phase', 'round', 'archived'].some((k) => k in req.body)) {
    pendingFeedback.delete(t.id);
  }
  const reopen = t.phase === 'complete' && req.body.phase && req.body.phase !== 'complete';
  for (const k of ['title', 'dev', 'reviewers', 'repos', 'round', 'phase', 'archived']) if (k in req.body) t[k] = req.body[k];
  t.reviewers = (t.reviewers || []).filter((r) => r !== t.dev);
  if (req.body.phase === 'complete') for (const a of cfg.agents) {
    const term = terms.terms.get(termId(ws, a.id));
    if (term) term.keepVisible = false;
  }
  if (req.body.archived) for (const a of cfg.agents) terms.kill(termId(ws, a.id)); // closing a thread stops its agents
  persistLoop(ws);
  if (reopen) broadcast({ type: 'reopen', thread: t.id });
  res.json(t);
}));

// Delete a thread for good: its terminals, saved output, review files and resume info.
// The agents' own conversation logs (in ~/.claude, ~/.codex, …) are left alone.
app.delete('/api/threads/:id', wrap((req, res) => {
  const ws = ctxFor(req.params.id);
  const t = ws.thread;
  for (const a of cfg.agents) {
    const tid = termId(ws, a.id);
    terms.kill(tid);
    fs.rmSync(transcriptPath(t.id, a.id), { force: true });
    fs.rmSync(paneSessionFile(tid), { force: true });
  }
  const reviewDir = path.join(path.resolve(expandHome(t.root || cfg.workspaceRoot || '~')), '.workbench', t.taskId || t.id);
  if (/[\\/]\.workbench[\\/][\w-]+$/.test(reviewDir)) fs.rmSync(reviewDir, { recursive: true, force: true });
  fs.rmSync(attachDir(t.id), { recursive: true, force: true });
  activity.removeThread(t.id);
  for (const id of stopped) if (parseTermId(id).key === t.id) stopped.delete(id);
  threads.remove(t.id);
  broadcast({ type: 'thread-deleted', id: t.id, repo: t.repo });
  res.json({ ok: true });
}));

// ---- Terminals
app.get('/api/terminal/output', wrap(async (req, res) => {
  const thread = wsOf(req).thread;
  const agent = agentById(req.query.agent);
  if (!agent) throw new Error('Unknown agent');
  res.set('Cache-Control', 'no-store');
  res.json(await terms.transcript(`${thread.id}|${agent.id}`, transcriptPath(thread.id, agent.id)));
}));

app.post('/api/terminal/stop', wrap((req, res) => {
  const id = String(req.body.id);
  if (!terms.terms.has(id)) throw new Error('Terminal is already stopped');
  terms.kill(id);
  stopped.add(id);
  for (const c of clients) if (c.watching?.has(id)) c.send(JSON.stringify({ type: 'stopped', id }));
  res.json({ ok: true });
}));

app.post('/api/terminal/restart', wrap((req, res) => {
  const { key, agentId } = parseTermId(req.body.id);
  const ws = ctxFor(key);
  const agent = agentById(agentId);
  if (!agent || agent.enabled === false) throw new Error('Agent is disabled or missing');
  stopped.delete(req.body.id);
  const bare = req.body?.shellOnly;
  if (ws.thread.sleeping?.[agentId]) {
    delete ws.thread.sleeping[agentId];
    threads.save(ws.thread, false);
  }
  const t = terms.start(termId(ws, agentId), { ...launchSpec(agent, ws, bare), cols: req.body?.cols, rows: req.body?.rows });
  for (const c of req.body.watchers === false ? [] : clients) if (c.watching?.has(t.id)) terms.attach(t.id, c);
  terms.fitClients(t.id);
  res.json({ ok: true });
}));

// ---- Pictures and files pasted or dropped onto a pane: saved here, and their path goes to the agent,
// the same way a terminal passes a dropped file. Claude Code and Codex attach image paths as images.
const ATTACH = path.join(CONFIG_DIR, 'attachments');
const attachDir = (threadId) => path.join(ATTACH, String(threadId).replace(/[^\w-]/g, '_'));
const EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp', 'image/svg+xml': '.svg', 'application/pdf': '.pdf' };
app.post('/api/attachment', wrap((req, res) => {
  const id = String(req.query.id || '');
  const { key } = parseTermId(id);
  if (!threads.get(key)) throw new Error('Unknown thread');
  if (!req.body?.length) throw new Error('Empty file');
  const type = String(req.headers['content-type'] || '').split(';')[0];
  let name = path.basename(String(req.query.name || '')).replace(/[^\w.-]+/g, '-').replace(/^[-.]+/, '').slice(-80);
  if (!name || name === 'image.png') name = `pasted${EXT[type] || ''}`;
  if (!path.extname(name) && EXT[type]) name += EXT[type];
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const dir = attachDir(key);
  fs.mkdirSync(dir, { recursive: true });
  let file = path.join(dir, `${stamp}-${name}`);
  for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, `${stamp}-${i}-${name}`);
  fs.writeFileSync(file, req.body);
  res.json({ path: file });
}));

app.post('/api/paste', wrap((req, res) => {
  const { id, text, submit } = req.body;
  if (!terms.paste(id, String(text), submit ?? cfg.autoSubmit)) throw new Error(`${id} terminal is not running`);
  res.json({ ok: true });
}));

// A draft belongs to the exact process shown when the user sent it. Never
// deliver a delayed message into a restarted agent or a replacement shell.
app.post('/api/terminal/message', wrap(async (req, res) => {
  const { id, instance, text } = req.body;
  const term = terms.terms.get(id);
  if (!term || term.exited || term.instance !== instance) throw new Error('Terminal changed. Check the pane and try again.');
  if (typeof text !== 'string' || !text.trim()) throw new Error('Enter a message.');
  if (term.draft) throw new Error('Finish or clear the input in the terminal first.');
  if (activity.live.get(id)?.state === 'waiting') throw new Error('Answer the prompt in the terminal first.');
  const paste = await submitText(id, text);
  if (term.command) {
    noteInput(id);
    noteTyping(term, paste + '\r', false);
  }
  res.json({ ok: true });
}));

async function submitText(id, text, valid = () => true) {
  const paste = await new Promise(resolve => {
    const started = terms.paste(id, text, true, resolve, () => activity.live.get(id)?.state !== 'waiting' && valid());
    if (!started) resolve(null);
  });
  if (!paste) throw new Error('Send interrupted. Check the terminal before retrying.');
  return paste;
}

// ---- Review loop
// An opt-in applies to one exact set of running panes. Never re-arm a
// pending send from saved history after a restart or role change.
const pendingFeedback = new Map();

async function renderedReview(ws, id, key) {
  const tid = termId(ws, id);
  const term = terms.terms.get(tid);
  const scoped = !!key && term?.reviewId === key && term.reviewMark != null;
  const offset = scoped && term.reviewMark >= (term.rawStart ?? 0)
    ? Math.max(0, term.reviewMark - term.total + term.buffer.length) : 0;
  const recording = await terms.transcript(tid, transcriptPath(ws.key, id)).catch(() => ({ data: '' }));
  const output = await reviewOutput(recording, offset).catch(() => terminalOutput(recording.data.slice(offset)));
  return { scoped, output, marked: markedReview(output, key) };
}

function unchanged(job) {
  const { ws, request, target, input, sources } = job;
  const t = ws.thread;
  const live = (term) => terms.terms.get(term.id) === term && !term.exited && term.command;
  return pendingFeedback.get(t.id) === job && threads.get(t.id) === t && t.autoFeedback &&
    !t.archived && cfg.autoSubmit && cfg.prompts.feedback.includes('{{reviews}}') &&
    t.phase === 'reviewing' && currentReview(t) === request && target.id === termId(ws, t.dev) &&
    live(target) && !target.draft && target.edit === input &&
    t.reviewers.length === sources.length && sources.every((s, i) => live(s) &&
      s.id === termId(ws, t.reviewers[i]) && s.reviewId === request.reviewId);
}

async function tryAutomatic(job) {
  const { ws, request, target, sources } = job;
  const t = ws.thread;
  const cancel = () => { if (pendingFeedback.get(t.id) === job) pendingFeedback.delete(t.id); };
  if (!unchanged(job)) return cancel();
  const idle = () => ['idle', 'ready'].includes(activity.live.get(target.id)?.state);
  if (!idle()) return;
  const replies = reviewReplies(ws);
  for (const source of sources) {
    const { agentId } = parseTermId(source.id);
    const kind = kindOf(source.originalCommand);
    if (source.draft || activity.live.get(source.id)?.state === 'waiting') return;
    if (['claude', 'codex'].includes(kind) && cfg.resumeSessions !== false) {
      // Only trust unmarked prose if this exact turn has finished. Avoid
      // rereading long histories while an agent is still streaming.
      if (!job.replies[agentId] && source.lastOutput !== job.checked[agentId] && await sleepKey(source, cfg)) {
        job.checked[agentId] = source.lastOutput;
        const answer = await nativeReply(source.id, kind, request.reviewId, true);
        if (answer && unchanged(job)) {
          job.replies[agentId] = answer;
          const state = activity.live.get(source.id);
          state.complete = answer;
          state.key = request.reviewId;
          state.reviewAt = request.at;
          activity.set(source.id, 'reviewed');
        }
      }
    }
    // Activity can spot the end marker before the browser finishes painting.
    // Resolve the completed review once, never on every progress update.
    if (!job.replies[agentId] && replies[agentId]) {
      const key = request.reviewId;
      job.replies[agentId] = (await renderedReview(ws, agentId, key)).marked || replies[agentId];
    }
    if (job.replies[agentId]) replies[agentId] = job.replies[agentId];
    if (!replies[agentId]?.trim()) return;
  }
  if (['claude', 'codex'].includes(kindOf(target.originalCommand)) && !await sleepKey(target, cfg)) return;
  if (!unchanged(job) || !idle() || sources.some((s) => s.draft || activity.live.get(s.id)?.state !== 'reviewed')) return;
  await deliverFeedback(ws, { reviewId: request.reviewId, overrides: replies }, job);
}

function checkAutomatic() {
  for (const job of pendingFeedback.values()) {
    if (job.checking) continue;
    job.checking = true;
    tryAutomatic(job).catch((e) => {
      if (pendingFeedback.get(job.ws.key) === job) pendingFeedback.delete(job.ws.key);
      console.error('Automatic feedback paused:', e.message);
    }).finally(() => { job.checking = false; });
  }
}

function reviewReplies(ws) {
  const request = currentReview(ws.thread);
  const out = {};
  if (ws.thread.phase === 'reviewing' && request?.reviewId) {
    for (const id of ws.thread.reviewers) {
      const current = activity.live.get(termId(ws, id));
      if (current?.key === request.reviewId && current.complete) out[id] = current.complete;
    }
  }
  return out;
}

app.get('/api/loop/reviews', wrap(async (req, res) => {
  const ws = wsOf(req);
  const st = ws.thread.phase !== 'reviewing' || currentReview(ws.thread)?.terminalOnly ? {} : reviewStatus(cfg, ws.thread);
  for (const [id, text] of Object.entries(reviewReplies(ws))) st[id] = { ready: true, text };
  if (req.query.output === '1') {
    const request = ws.thread.phase === 'reviewing' ? currentReview(ws.thread) : null;
    // The pane menu also works outside a round and for unassigned reviewers.
    const ids = req.query.agent ? [req.query.agent] : ws.thread.reviewers;
    await Promise.all(ids.map(async (id) => {
      const agent = agentById(id);
      if (!agent || id === ws.thread.dev) return;
      const tid = termId(ws, id);
      const term = terms.terms.get(tid);
      if (term && !term.command) return;
      const key = request?.to?.includes(id) ? request.reviewId : null;
      const result = st[id] ||= {};
      const kind = kindOf(agent.command);
      const [{ scoped, output, marked }, reply] = await Promise.all([
        renderedReview(ws, id, key),
        kind === 'agy' ? antigravityReply(term?.cwd || agentCwd(agent, ws), key) : nativeReply(tid, kind, key),
      ]);
      const live = activity.live.get(tid);
      result.scoped = scoped;
      result.output = output || reply || result.text || (key && live?.key === key && live.answer?.trim()) || '';
      if (reply || marked) result.reply = reply || marked;
    }));
  }
  res.json(st);
}));

app.post('/api/loop/review', wrap(async (req, res) => {
  const ws = wsOf(req);
  const loop = loopFor(ws);
  if (!loop.dev) throw new Error('Send a message to an agent first.');
  const reviewers = [...new Set(req.body.reviewers || loop.reviewers)].filter((r) => r !== loop.dev);
  const { dev, round, phase } = loop;
  const previous = currentReview(loop);
  if (!reviewers.length) throw new Error('Pick at least one reviewer');
  // Verify the whole batch before preparing a diff, then recheck the same
  // processes after Git finishes. A blocked reviewer must not cause a
  // partial send or redirect a prompt into a newly restarted pane.
  const targets = req.body.preview ? [] : reviewers.map(id => requireAgent(ws, id));
  const custom = req.body.custom || '';
  const reviewId = /^[a-f0-9]{8}$/.test(req.body.reviewId) ? req.body.reviewId : randomUUID().slice(0, 8);
  const { prompts, fileCount } = await buildReviewPrompts(cfg, ws.repos, loop, {
    reviewers, custom, reviewId, agentCwd: (id) => agentCwd(agentById(id), ws),
  });
  if (loop.dev !== dev || loop.round !== round || loop.phase !== phase || currentReview(loop) !== previous ||
      loop.archived || threads.get(loop.id) !== loop) {
    throw new Error('Thread changed. Request the review again.');
  }
  for (const id of reviewers) prompts[id] = req.body.overrides?.[id] || prompts[id];
  if (req.body.preview) return res.json({ prompts, fileCount, reviewId });
  for (const [i, id] of reviewers.entries()) {
    const term = requireAgent(ws, id);
    if (targets[i] !== term) throw new Error('Reviewer restarted. Request the review again.');
    const agent = agentById(id);
    if (term.flags !== roleFlags(agent, 'review')) {
      throw new Error(`Restart ${agent.name} to apply its review settings.`);
    }
  }
  const terminalOnly = !cfg.prompts.review.includes('{{review_file}}');
  const old = terminalOnly ? {} : reviewStatus(cfg, loop);
  const submissions = [];
  for (const id of reviewers) {
    // Remove a stale review file from an earlier attempt at the same round.
    const st = old[id];
    if (st?.ready) fs.rmSync(st.path, { force: true });
    const term = terms.terms.get(termId(ws, id));
    activity.beginReview(term.id, reviewId);
    if (cfg.autoSubmit) {
      const valid = () => loop.dev === dev && loop.phase === 'reviewing' &&
        currentReview(loop)?.reviewId === reviewId && loop.reviewers.includes(id);
      submissions.push(submitText(term.id, prompts[id], valid).then(() => null, () => id));
    } else terms.paste(term.id, prompts[id], false);
    term.reviewId = reviewId;
    term.reviewMark = term.mark;
    noteInput(term.id);
  }
  pendingFeedback.delete(loop.id);
  loop.reviewers = reviewers;
  loop.phase = 'reviewing';
  loop.history.push({ round: loop.round, kind: 'review', reviewId, terminalOnly, to: reviewers, custom, at: Date.now(), files: fileCount });
  const target = terms.terms.get(termId(ws, dev));
  if (loop.autoFeedback && req.body.autoFeedback === true && cfg.autoSubmit && terminalOnly &&
      !req.body.overrides && target?.command && !target.draft && !target.exited &&
      cfg.prompts.feedback.includes('{{reviews}}') && reviewers.every((id) => prompts[id].includes(reviewId))) {
    pendingFeedback.set(loop.id, {
      ws, request: currentReview(loop), target, input: target.edit,
      replies: Object.create(null), checked: Object.create(null),
      sources: reviewers.map((id) => terms.terms.get(termId(ws, id))),
    });
  }
  persistLoop(ws);
  const interrupted = (await Promise.all(submissions)).filter(Boolean);
  if (interrupted.length) {
    if (pendingFeedback.get(loop.id)?.request.reviewId === reviewId) pendingFeedback.delete(loop.id);
    throw new Error('Review send interrupted. Check ' + interrupted.map(id => agentById(id)?.name || id).join(', ') + ' before retrying.');
  }
  res.json({ ok: true, prompts, fileCount, automatic: pendingFeedback.has(loop.id) });
}));

async function deliverFeedback(ws, body, job) {
  const loop = loopFor(ws);
  if (body.reviewId && (loop.phase !== 'reviewing' || currentReview(loop)?.reviewId !== body.reviewId)) {
    throw new Error('Review changed or already sent.');
  }
  const reviewers = body.reviewers || loop.reviewers;
  const overrides = { ...reviewReplies(ws), ...body.overrides };
  const { prompt, used } = buildFeedbackPrompt(cfg, loop, { reviewers, custom: body.custom || '', overrides });
  if (body.preview) {
    if (body.reviewId) pendingFeedback.delete(loop.id);
    return { prompt, used };
  }
  if (!used.length && !body.text) throw new Error('No review text yet. Select the reply in the reviewer pane and try again.');
  const text = body.text ?? prompt;
  if (!text.trim()) throw new Error('Review text is empty.');
  const target = requireAgent(ws, loop.dev);
  if (!job) pendingFeedback.delete(loop.id);
  const { dev, round, phase } = loop;
  const request = currentReview(loop);
  if (cfg.autoSubmit) {
    // The delayed Enter is part of delivery. Keep the round open when the
    // user edits, changes roles or cancels an automatic handoff mid-paste.
    await submitText(target.id, text, () => loop.dev === dev && loop.round === round &&
      loop.phase === phase && currentReview(loop) === request && (!job || pendingFeedback.get(loop.id) === job));
  } else terms.paste(target.id, text, false);
  if (job) pendingFeedback.delete(loop.id);
  noteInput(target.id);
  const automatic = !!job;
  loop.history.push({ round: loop.round, kind: 'feedback', automatic, to: [loop.dev], from: used, custom: body.custom || '', at: Date.now() });
  loop.round += 1;
  loop.phase = 'fixing';
  persistLoop(ws);
  return { ok: true, prompt: text };
}

app.post('/api/loop/feedback', wrap(async (req, res) => res.json(await deliverFeedback(wsOf(req), req.body))));

// ---- Recurring commands and independent agent runs
const scheduler = new Scheduler({
  file: path.join(CONFIG_DIR, 'schedules.json'), jobs, repos: () => resolveRepos(cfg), agents: () => activeAgents(cfg),
  notify: () => {
    activity.scheduleChanged(scheduler.data);
    broadcast({ type: 'schedules-changed' });
  },
  failed: (run) => activity.add({ kind: run.status, run: run.id, title: run.name, repo: run.repo }),
});
app.get('/api/inbox', (req, res) => res.json(activity.snapshot()));
app.post('/api/inbox/:id/read', wrap((req, res) => {
  activity.read(req.params.id);
  res.json({ ok: true });
}));
app.get('/api/schedules/next', (req, res) => {
  const next = scheduler.data.schedules.filter((s) => s.enabled).sort((a, b) => a.nextAt - b.nextAt)[0];
  res.json({ name: next?.name, nextAt: next?.nextAt });
});
app.get('/api/schedules', wrap((req, res) => res.json(scheduler.snapshot())));
app.post('/api/schedules/preview', wrap((req, res) => {
  const cron = expression(String(req.body.cron || '').slice(0, 201));
  res.json({ cron, times: previewCron(cron, Date.now(), scheduler.zone), description: describe(cron) });
}));
app.post('/api/schedules', wrap((req, res) => res.json(scheduler.saveSchedule(req.body))));
app.put('/api/schedules/:id', wrap((req, res) => res.json(scheduler.saveSchedule(req.body, req.params.id))));
app.patch('/api/schedules/:id', wrap((req, res) => {
  scheduler.enable(req.params.id, req.body.enabled);
  res.json({ ok: true });
}));
app.delete('/api/schedules/:id', wrap((req, res) => {
  scheduler.remove(req.params.id);
  res.json({ ok: true });
}));
app.post('/api/schedules/:id/run', wrap((req, res) => res.json({ id: scheduler.run(req.params.id) })));

// ---- Push / deploy / commit
app.post('/api/jobs', wrap((req, res) => {
  const repo = repos().find((r) => r.path === req.body.repo);
  if (!repo) throw new Error('Unknown repo');
  const kind = req.body.kind;
  let job;
  if (kind === 'commit') {
    const msg = String(req.body.message || '').trim();
    if (!msg) throw new Error('Commit message is empty');
    job = jobs.run({ title: `commit · ${repo.name}`, cwd: repo.path, command: COMMIT_COMMAND, commitMessage: msg });
  } else if (kind === 'push' || kind === 'deploy') {
    const command = repo[kind];
    if (!command) throw new Error(`No ${kind} command configured for ${repo.name}. Set one in the repo settings.`);
    job = jobs.run({ title: `${kind} · ${repo.name}`, cwd: repo.path, command });
  } else throw new Error('Unknown job kind');
  const tid = req.body.t || req.query.t;
  if (kind === 'deploy' && tid && threads.get(tid)) {
    const ws = ctxFor(tid);
    ws.thread.history.push({ round: ws.thread.round, kind: 'deploy', repo: repo.name, at: Date.now() });
    persistLoop(ws);
  }
  res.json({ id: job.id });
}));

// ---- Doctor: where each agent CLI is found, as the user's login shell sees it.
app.get('/api/doctor', wrap(async (req, res) => {
  clearResolveCache();
  const agents = await Promise.all(cfg.agents.map(async (a) => {
    const r = await resolveCommand(a.command);
    const { program, rest } = splitCommand(a.command);
    return { ...r, id: a.id, name: a.name, command: a.command, rest, alternatives: /[\\/]/.test(program) ? [] : candidatesFor(program) };
  }));
  const git = await loginWhich('git');
  res.json({ agents, git, inheritedVars: inheritedAgentVars(), inheritedSummary: summarizeVars(inheritedAgentVars()), shell: defaultShell() });
}));

app.get('/api/running', (req, res) => res.json(runningByThread()));

let usage;
app.get('/api/usage', wrap(async (req, res) => {
  if (usage?.config !== cfg || Date.now() - usage.at >= 15000) {
    usage = { config: cfg, at: Date.now(), value: usageFor(activeAgents(cfg), cfg.trackUsage !== false) };
  }
  res.json(await usage.value);
}));

app.get('/api/jobs', (req, res) => res.json(jobs.list()));

// ---- HTTP + WebSocket
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (!okHost(req.headers.host) || !okOrigin(req.headers.origin) || !req.headers.origin) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

// Send saved output before launching a cold CLI. Never start a pane if the
// user switched away while its transcript was being read.
async function attach(ws, msg) {
  const { key, agentId } = parseTermId(msg.id);
  const ctx = ctxFor(key);
  const agent = agentById(agentId);
  if (!agent || agent.enabled === false) return;
  if (ctx.thread.archived) { ctx.thread.archived = false; persistLoop(ctx); }
  (ws.watching ||= new Set()).add(msg.id);
  (ws.pending ||= new Map()).set(msg.id, msg);
  let snapshot;
  if (!terms.terms.has(msg.id)) {
    try { snapshot = decodeTranscript(await fs.promises.readFile(transcriptPath(key, agentId), 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (ws.readyState !== 1 || ws.pending.get(msg.id) !== msg || ctx.thread.archived ||
        !threads.get(key) || agentById(agentId)?.enabled === false || !agentById(agentId)) return;
    if (snapshot?.data) ws.send(JSON.stringify({ type: 'snapshot', id: msg.id, attachId: msg.attachId, ...snapshot }));
  }
  ws.pending.delete(msg.id);
  // Viewing an old Antigravity pane must never start a replacement CLI.
  // --continue is workspace-wide and may now belong to a different thread.
  const existing = terms.terms.get(msg.id);
  const agy = kindOf(agent.command) === 'agy';
  if (!msg.start && agy && existing?.exited) {
    terms.attach(msg.id, ws, null, null, msg.attachId);
    return;
  }
  const asleep = !!ctx.thread.sleeping?.[agentId];
  const defer = stopped.has(msg.id) || ctx.thread.phase === 'complete' || (agy && snapshot?.data) ||
    (cfg.startOnDemand && agentId !== (ctx.thread.dev || ctx.thread.preferredDev) && !asleep);
  if (!msg.start && defer && !existing) {
    ws.send(JSON.stringify({ type: 'stopped', id: msg.id, attachId: msg.attachId, history: !!snapshot?.data, asleep,
      canStart: ctx.thread.phase !== 'complete' && !stopped.has(msg.id) && (asleep || !snapshot?.data) }));
    return;
  }
  stopped.delete(msg.id);
  const term = ensureAgent(ctx, agentId, { cols: msg.cols, rows: msg.rows, snapshot });
  if (msg.start && ctx.thread.phase === 'complete') term.keepVisible = true;
  if (msg.start) {
    for (const c of clients) if (c !== ws && c.watching?.has(msg.id)) terms.attach(msg.id, c);
  }
  terms.attach(msg.id, ws, snapshot, msg.resume, msg.attachId);
  terms.fitClients(msg.id, ws, msg.cols, msg.rows);
}

let cleaning = false;
async function trimAgents() {
  if (cleaning) return;
  cleaning = true;
  try {
    await hibernate({ terms, threads, activity, cfg, pendingFeedback, sleep(t, thread, key) {
      if (!terms.kill(t.id, true)) return;
      if (key !== 'unused') {
        (thread.sleeping ||= {})[parseTermId(t.id).agentId] = key;
        threads.save(thread, false);
      }
      for (const c of clients) if (c.watching?.has(t.id)) {
        c.send(JSON.stringify({ type: 'stopped', id: t.id, history: true, asleep: key !== 'unused' }));
      }
    } });
  } catch (e) { console.error('Agent cleanup:', e.message); }
  finally { cleaning = false; }
}

wss.on('connection', (ws) => {
  clients.add(ws);
  // A malformed frame should close only this connection.
  ws.on('error', () => ws.terminate());
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (typeof msg?.type !== 'string') return;
    if (!['detach', 'watch-changes', 'visible-panes'].includes(msg.type) &&
        (typeof msg.id !== 'string' || !msg.id.includes('|'))) return;
    try { handleMessage(msg); }
    catch (e) { console.error('Terminal message:', e.message); }
  });
  function handleMessage(msg) {
    switch (msg.type) {
      case 'review-ready': {
        const { key, agentId } = parseTermId(msg.id);
        const t = threads.get(key);
        if (ws.watching?.has(msg.id) && msg.reviewId && t?.phase === 'reviewing' &&
            t.reviewers.includes(agentId) && currentReview(t)?.reviewId === msg.reviewId) {
          const s = activity.live.get(msg.id);
          if (s && !['error', 'finished'].includes(s.state)) {
            if (typeof msg.text === 'string' && msg.text.length <= 400000) {
              s.complete = msg.text;
              s.key = msg.reviewId;
            }
            s.reviewAt = currentReview(t).at;
            activity.set(msg.id, 'reviewed');
          }
        }
        break;
      }
      case 'visible-panes':
        terms.setVisible(ws, Array.isArray(msg.ids) ? msg.ids : []);
        break;
      case 'watch-changes': {
        const scope = msg.repo === '*' ? repos() : msg.repo ? repos().filter((r) => r.path === msg.repo) : [];
        changes.subscribe(ws, scope, !!msg.force);
        break;
      }
      case 'attach':
        if (msg.flowControl) ws.delivery ??= new Map();
        attach(ws, msg).catch((e) => {
          if (!ws.watching?.has(msg.id) || ws.readyState !== 1) return;
          activity.signal(msg.id, 'exit', 1);
          ws.send(JSON.stringify({ type: 'exit', id: msg.id, attachId: msg.attachId, error: e.message }));
        });
        break;
      case 'parsed':
        terms.parsed(ws, msg);
        break;
      case 'detach':
        terms.detach(ws);
        ws.watching?.clear();
        ws.pending?.clear();
        break;
      case 'input': {
        const term = terms.terms.get(msg.id);
        if (!term?.clients.has(ws) || term.exited || typeof msg.data !== 'string') break;
        if (msg.instance && msg.instance !== term.instance) break;
        if (msg.binary) { terms.write(msg.id, msg.data, true); break; }
        const waiting = activity.live.get(msg.id)?.state === 'waiting';
        if (terms.write(msg.id, msg.data, false, waiting)) noteInput(msg.id);
        noteTyping(term, msg.data, waiting);
        break;
      }
      case 'redraw':
      case 'resize': {
        const term = terms.terms.get(msg.id);
        if (!term?.clients.has(ws) || (msg.instance && term.instance !== msg.instance)) break;
        if (msg.type === 'redraw') terms.redraw(msg.id);
        else terms.fitClients(msg.id, ws, msg.cols, msg.rows);
        break;
      }
    }
  }
  ws.on('close', () => { clients.delete(ws); terms.detach(ws); changes.subscribe(ws, []); });
});

function openBrowser(url) {
  import('node:child_process').then(({ spawn }) => {
    const go = (cmd, args) => spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref();
    if (process.platform === 'darwin') return go('open', [url]);
    if (process.platform !== 'win32') return go('xdg-open', [url]);
    // On Windows, open as an app window (no tabs, so Ctrl+Shift+T and friends reach Crossreview).
    const pf = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
    const browsers = pf.flatMap((d) => [path.join(d, 'Microsoft/Edge/Application/msedge.exe'), path.join(d, 'Google/Chrome/Application/chrome.exe')]);
    const app = cfg.openAs !== 'tab' && browsers.find((b) => fs.existsSync(b));
    if (app) go(app, [`--app=${url}`]);
    else go('cmd', ['/c', 'start', '', url]);
  });
}

server.on('error', async (err) => {
  if (err.code !== 'EADDRINUSE') throw err;
  // Already running (e.g. the start script was double-clicked twice): just open it.
  const url = `http://127.0.0.1:${PORT}`;
  const ours = await fetch(`${url}/api/state`, { signal: AbortSignal.timeout(2500), redirect: 'error' })
    .then(async (r) => {
      if (!r.ok) return false;
      const state = await r.json();
      return !!state.configPath && Array.isArray(state.agents) && Array.isArray(state.repos);
    }).catch(() => false);
  if (ours) {
    console.log(`\n  Crossreview is already running at ${url}\n`);
    if (process.argv.includes('--open')) openBrowser(url);
    setTimeout(() => process.exit(0), 1500);
  } else {
    console.error(`\n  Port ${PORT} is in use by another program. Choose another "port" in ${CONFIG_PATH} and restart Crossreview.\n`);
    process.exit(1);
  }
});

server.listen(PORT, HOST, () => {
  activity.resolve((e) => e.thread && (!threads.get(e.thread) || e.kind !== 'reviewed'));
  for (const id of new Set(activity.events.map((e) => e.thread).filter(Boolean))) activity.reconcile(threads.get(id));
  scheduler.start();
  activity.scheduleChanged(scheduler.data);
  setInterval(() => activity.tick(), 1000).unref();
  setInterval(checkAutomatic, 2500).unref();
  setInterval(trimAgents, 5000).unref();
  setInterval(() => {
    try { scheduler.tick(); } catch (e) { console.error('Scheduler:', e.message); }
  }, 2000).unref();
  console.log(`\n  Crossreview running at http://localhost:${PORT}\n  Config: ${CONFIG_PATH}\n`);
  const leaked = inheritedAgentVars();
  if (leaked.length) {
    console.log(`  Note: started with ${summarizeVars(leaked)} set. Agent terminals get a clean login environment, so these are not passed on.\n`);
  }
  if (process.platform === 'win32') console.log('  Keep this window open while you use Crossreview. Closing it stops the agents.\n');
  if (process.argv.includes('--open')) openBrowser(`http://127.0.0.1:${PORT}`);
});

// Synchronous final checkpoint on console close and normal Node exits,
// including uncaught errors. Leave Node's fatal error handling intact.
process.once('exit', () => { terms.killAll(); threads.close(); });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(0));
