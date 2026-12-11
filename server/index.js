#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { loadConfig, saveConfig, resolveRepos, expandHome, CONFIG_PATH, DEFAULT_PROMPTS } from './config.js';
import { TerminalManager } from './pty.js';
import { repoStatus, fileDiff, isInside } from './git.js';
import { JobRunner } from './jobs.js';
import { resolveCommand, clearResolveCache, candidatesFor, inheritedAgentVars, summarizeVars } from './env.js';
import { loadLoop, saveLoop, freshLoop, buildReviewPrompts, buildFeedbackPrompt, reviewStatus } from './loop.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let cfg = loadConfig();
let loop = loadLoop();
const PORT = Number(process.env.PORT || cfg.port || 4777);
const HOST = '127.0.0.1';

const terms = new TerminalManager();
const clients = new Set();
const broadcast = (msg) => {
  const s = JSON.stringify(msg);
  for (const c of clients) if (c.readyState === 1) c.send(s);
};
const jobs = new JobRunner(broadcast);

const repos = () => resolveRepos(cfg);
const workspaceRoot = () => path.resolve(expandHome(cfg.workspaceRoot || '~'));
const agentCwd = (agent) => path.resolve(expandHome(agent?.cwd || cfg.workspaceRoot || '~'));
const agentById = (id) => cfg.agents.find((a) => a.id === id);
const allowedRoots = () => [workspaceRoot(), ...repos().map((r) => r.path)];
const isAllowed = (p) => allowedRoots().some((root) => isInside(root, p));
const persistLoop = () => { saveLoop(loop); broadcast({ type: 'loop', loop }); };

// ---- Security: this server can run commands, so only accept requests from our own page on localhost.
const okHost = (h) => h === `127.0.0.1:${PORT}` || h === `localhost:${PORT}`;
const okOrigin = (o) => !o || o === `http://127.0.0.1:${PORT}` || o === `http://localhost:${PORT}`;

const app = express();
app.use((req, res, next) => {
  if (!okHost(req.headers.host) || !okOrigin(req.headers.origin)) return res.status(403).send('Forbidden');
  if (req.method !== 'GET' && req.headers['x-workbench'] !== '1') return res.status(403).send('Missing header');
  next();
});
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(ROOT, 'public')));
app.use('/vendor/xterm', express.static(path.join(ROOT, 'node_modules/@xterm/xterm')));
app.use('/vendor/addon-fit', express.static(path.join(ROOT, 'node_modules/@xterm/addon-fit')));
app.use('/vendor/addon-web-links', express.static(path.join(ROOT, 'node_modules/@xterm/addon-web-links')));

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => res.status(400).json({ error: e.message }));

app.get('/api/state', (req, res) => {
  res.json({
    config: cfg,
    configPath: CONFIG_PATH,
    defaultPrompts: DEFAULT_PROMPTS,
    workspaceRoot: workspaceRoot(),
    repos: repos(),
    agents: cfg.agents.map((a) => ({ ...a, cwd: agentCwd(a) })),
    loop,
    terminals: terms.status(),
    jobs: jobs.list(),
  });
});

app.put('/api/config', wrap((req, res) => {
  const next = req.body;
  if (!next || !Array.isArray(next.agents) || !next.prompts) throw new Error('Config needs agents and prompts');
  cfg = { ...cfg, ...next };
  saveConfig(cfg);
  broadcast({ type: 'config-changed' });
  res.json({ ok: true });
}));

app.post('/api/repos', wrap((req, res) => {
  const p = path.resolve(expandHome(String(req.body.path || '')));
  if (!fs.existsSync(p)) throw new Error(`No such folder: ${p}`);
  const list = cfg.repos?.length ? cfg.repos : repos().map((r) => ({ name: r.name, path: r.path }));
  if (!list.some((r) => path.resolve(expandHome(r.path)) === p)) list.push({ name: req.body.name || path.basename(p), path: p });
  cfg.repos = list;
  saveConfig(cfg);
  broadcast({ type: 'config-changed' });
  res.json({ ok: true });
}));

app.patch('/api/repos', wrap((req, res) => {
  const { path: p, push, deploy, name, remove } = req.body;
  const list = cfg.repos?.length ? cfg.repos : repos().map((r) => ({ name: r.name, path: r.path }));
  const idx = list.findIndex((r) => path.resolve(expandHome(r.path)) === p);
  if (idx < 0) throw new Error('Unknown repo');
  if (remove) list.splice(idx, 1);
  else Object.assign(list[idx], push !== undefined && { push }, deploy !== undefined && { deploy }, name && { name });
  cfg.repos = list;
  saveConfig(cfg);
  broadcast({ type: 'config-changed' });
  res.json({ ok: true });
}));

// ---- Files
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

app.get('/api/file', wrap(async (req, res) => {
  const p = path.resolve(String(req.query.path || ''));
  if (!isAllowed(p)) throw new Error('Path outside workspace');
  const st = await fs.promises.stat(p);
  const LIMIT = 2 * 1024 * 1024;
  const fd = await fs.promises.open(p, 'r');
  const buf = Buffer.alloc(Math.min(st.size, LIMIT));
  await fd.read(buf, 0, buf.length, 0);
  await fd.close();
  const binary = buf.subarray(0, 8000).includes(0);
  res.json({ path: p, size: st.size, truncated: st.size > LIMIT, binary, content: binary ? '' : buf.toString('utf8') });
}));

// ---- Git
app.get('/api/changes', wrap(async (req, res) => {
  const list = await Promise.all(repos().map(async (r) => {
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

// ---- Terminals
app.post('/api/terminal/:id/restart', wrap((req, res) => {
  const agent = agentById(req.params.id);
  const bare = req.body?.shellOnly;
  const t = terms.start(req.params.id, { command: bare ? '' : agent?.command, name: agent?.name, cwd: agentCwd(agent), cols: req.body?.cols, rows: req.body?.rows });
  for (const c of clients) terms.attach(t.id, c);
  res.json({ ok: true });
}));

app.post('/api/paste', wrap((req, res) => {
  const { id, text, submit } = req.body;
  if (!terms.paste(id, String(text), submit ?? cfg.autoSubmit)) throw new Error(`${id} terminal is not running`);
  res.json({ ok: true });
}));

// ---- Review loop
app.post('/api/loop', wrap((req, res) => {
  const allowed = ['title', 'dev', 'reviewers', 'repos', 'round', 'phase'];
  for (const k of allowed) if (k in req.body) loop[k] = req.body[k];
  loop.reviewers = (loop.reviewers || []).filter((r) => r !== loop.dev);
  persistLoop();
  res.json(loop);
}));

app.post('/api/loop/new', wrap((req, res) => {
  loop = freshLoop(loop);
  if (req.body?.title) loop.title = req.body.title;
  persistLoop();
  res.json(loop);
}));

app.get('/api/loop/reviews', wrap((req, res) => res.json(reviewStatus(cfg, loop))));

app.post('/api/loop/review', wrap(async (req, res) => {
  const reviewers = (req.body.reviewers || loop.reviewers).filter((r) => r !== loop.dev);
  if (!reviewers.length) throw new Error('Pick at least one reviewer');
  const custom = req.body.custom || '';
  const prompts = {};
  let fileCount = 0;
  for (const id of reviewers) {
    // Paths are written relative to each reviewer's own working directory.
    const r = await buildReviewPrompts(cfg, repos(), loop, { reviewers: [id], custom, agentCwd: agentCwd(agentById(id)) });
    prompts[id] = req.body.overrides?.[id] || r.prompts[id];
    fileCount = r.fileCount;
  }
  if (req.body.preview) return res.json({ prompts, fileCount });
  for (const id of reviewers) {
    terms.ensure(id, { command: agentById(id)?.command, name: agentById(id)?.name, cwd: agentCwd(agentById(id)) });
    // Remove a stale review file from an earlier attempt at the same round.
    const st = reviewStatus(cfg, loop)[id];
    if (st?.ready) fs.rmSync(st.path, { force: true });
    terms.paste(id, prompts[id], cfg.autoSubmit);
  }
  loop.reviewers = reviewers;
  loop.phase = 'reviewing';
  loop.history.push({ round: loop.round, kind: 'review', to: reviewers, custom, at: Date.now(), files: fileCount });
  persistLoop();
  res.json({ ok: true, prompts, fileCount });
}));

app.post('/api/loop/feedback', wrap(async (req, res) => {
  const reviewers = req.body.reviewers || loop.reviewers;
  const { prompt, used } = buildFeedbackPrompt(cfg, loop, { reviewers, custom: req.body.custom || '', overrides: req.body.overrides || {} });
  if (req.body.preview) return res.json({ prompt, used });
  if (!used.length && !req.body.text) throw new Error('No reviews found yet. Wait for the reviewers to finish, or grab their output from the terminal.');
  const text = req.body.text || prompt;
  terms.ensure(loop.dev, { command: agentById(loop.dev)?.command, name: agentById(loop.dev)?.name, cwd: agentCwd(agentById(loop.dev)) });
  terms.paste(loop.dev, text, cfg.autoSubmit);
  loop.history.push({ round: loop.round, kind: 'feedback', to: [loop.dev], from: used, custom: req.body.custom || '', at: Date.now() });
  loop.round += 1;
  loop.phase = 'fixing';
  persistLoop();
  res.json({ ok: true, prompt: text });
}));

// ---- Push / deploy / commit
app.post('/api/jobs', wrap((req, res) => {
  const repo = repos().find((r) => r.path === req.body.repo);
  if (!repo) throw new Error('Unknown repo');
  const kind = req.body.kind;
  let job;
  if (kind === 'commit') {
    const msg = String(req.body.message || '').trim();
    if (!msg) throw new Error('Commit message is empty');
    job = jobs.run({ title: `commit · ${repo.name}`, cwd: repo.path, command: 'git add -A && git commit -m "$AW_COMMIT_MSG"', env: { AW_COMMIT_MSG: msg } });
  } else if (kind === 'push' || kind === 'deploy') {
    const command = repo[kind];
    if (!command) throw new Error(`No ${kind} command configured for ${repo.name}. Set one in the repo settings.`);
    job = jobs.run({ title: `${kind} · ${repo.name}`, cwd: repo.path, command });
  } else throw new Error('Unknown job kind');
  if (kind === 'deploy' && loop.phase !== 'implementing') { loop.history.push({ round: loop.round, kind: 'deploy', repo: repo.name, at: Date.now() }); persistLoop(); }
  res.json({ id: job.id });
}));

// ---- Doctor: where each agent CLI is found, as the user's login shell sees it.
app.get('/api/doctor', wrap(async (req, res) => {
  clearResolveCache();
  const agents = await Promise.all(cfg.agents.map(async (a) => {
    const r = await resolveCommand(a.command);
    const program = String(a.command || '').trim().split(/\s+/)[0];
    return { id: a.id, name: a.name, command: a.command, ...r, alternatives: program.includes('/') ? [] : candidatesFor(program) };
  }));
  res.json({ agents, inheritedVars: inheritedAgentVars(), inheritedSummary: summarizeVars(inheritedAgentVars()), shell: process.env.SHELL || '' });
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

wss.on('connection', (ws) => {
  clients.add(ws);
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    switch (msg.type) {
      case 'attach': {
        const agent = agentById(msg.id);
        terms.ensure(msg.id, { command: agent?.command, name: agent?.name, cwd: agentCwd(agent), cols: msg.cols, rows: msg.rows });
        terms.attach(msg.id, ws);
        terms.resize(msg.id, msg.cols, msg.rows);
        break;
      }
      case 'input': terms.write(msg.id, msg.data); break;
      case 'resize': terms.resize(msg.id, msg.cols, msg.rows); break;
    }
  });
  ws.on('close', () => { clients.delete(ws); terms.detach(ws); });
});

server.listen(PORT, HOST, () => {
  console.log(`\n  Agent Workbench running at http://localhost:${PORT}\n  Config: ${CONFIG_PATH}\n`);
  const leaked = inheritedAgentVars();
  if (leaked.length) {
    console.log(`  Note: started with ${summarizeVars(leaked)} set. Agent terminals get a clean login environment, so these are not passed on.\n`);
  }
  if (process.argv.includes('--open')) {
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
    import('node:child_process').then(({ spawn }) => spawn(opener, [`http://localhost:${PORT}`], { stdio: 'ignore', detached: true }).unref());
  }
});

const shutdown = () => { terms.killAll(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
