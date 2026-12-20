import { splitCommand } from './command.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { CONFIG_DIR } from './config.js';
import { kindOf } from './usage.js';

/**
 * Agent conversation ids per thread pane, so reopening a thread (after a workbench restart or
 * after closing it) resumes the same conversation instead of starting a new one.
 *
 * - Claude Code: we pick the id up front (`--session-id`), resume with `--resume <id>`. If the
 *   user switches conversation inside the pane (/clear, /resume), the status line reports the
 *   new id and we follow it.
 * - Codex: the rollout file the codex process has open names its session; resume with
 *   `codex resume <id>`.
 * - Antigravity: the CLI tracks the latest conversation per workspace, not per pane.
 *   Only the last thread that used it is eligible for `agy --continue`.
 */

export const SESSIONS_DIR = path.join(CONFIG_DIR, 'sessions');
const home = os.homedir();
const safe = (s) => String(s).replace(/[^\w.-]/g, '_');
export const paneSessionFile = (termId) => path.join(SESSIONS_DIR, `${safe(termId)}.json`);

export function readPaneSession(termId) {
  try { return JSON.parse(fs.readFileSync(paneSessionFile(termId), 'utf8')); } catch { return null; }
}

export function writePaneSession(termId, data) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  const f = paneSessionFile(termId);
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...readPaneSession(termId), ...data, at: Date.now() }));
  fs.renameSync(tmp, f);
}

// The child login shell may use the default profile even if the parent
// supplied CLAUDE_CONFIG_DIR. Only accept an exact conversation ID.
export function claudeRoots() {
  return [...new Set([process.env.CLAUDE_CONFIG_DIR, path.join(home, '.claude')].filter(Boolean))]
    .map((base) => path.join(base, 'projects'));
}

export async function sessionFile(kind, saved) {
  if (kind === 'codex') return saved.codexFile;
  for (const root of claudeRoots()) {
    for (const dir of await fs.promises.readdir(root).catch(() => [])) {
      const file = path.join(root, dir, saved.claude + '.jsonl');
      try { if ((await fs.promises.stat(file)).isFile()) return file; } catch {}
    }
  }
}

function claudeSessionExists(id) {
  for (const root of claudeRoots()) {
    try {
      if (fs.readdirSync(root).some((d) => fs.existsSync(path.join(root, d, `${id}.jsonl`)))) return true;
    } catch {}
  }
  return false;
}

function codexRolloutExists(file) {
  return !!file && fs.existsSync(file);
}

/** Insert words right after the program name of a command line. */
function afterProgram(command, words) {
  const { token, rest } = splitCommand(command);
  return token ? token + ' ' + words + rest : command;
}

/**
 * Turn an agent's configured command into the one to launch for this pane.
 * Returns { command, resumed, note }.
 */
export function resumeCommand(agent, termId, { lastThread: lastAgyThread, threadId, expected } = {}) {
  const kind = kindOf(agent.command);
  const saved = readPaneSession(termId) || {};
  if (expected && (expected.kind !== kind || saved[kind] !== expected.id)) throw new Error('The saved session has changed.');
  if (kind === 'claude') {
    if (saved.claude && claudeSessionExists(saved.claude)) {
      return { command: `${agent.command} --resume ${saved.claude}`, resumed: true };
    }
    if (expected) throw new Error('The saved Claude session is unavailable.');
    // Choose the id now so we can always find this conversation again.
    const id = crypto.randomUUID();
    writePaneSession(termId, { claude: id });
    return { command: `${agent.command} --session-id ${id}`, resumed: false };
  }
  if (kind === 'codex') {
    if (saved.codex && codexRolloutExists(saved.codexFile)) {
      return { command: afterProgram(agent.command, `resume ${saved.codex}`), resumed: true };
    }
    if (expected) throw new Error('The saved Codex session is unavailable.');
    return { command: agent.command, resumed: false };
  }
  // Any other CLI: if it has a "continue most recent conversation" flag, use it only when this
  // thread was the last one that talked to that agent. External runs can change the latest session.
  const cont = agent.continueArgs ?? (kind === 'agy' ? '--continue' : '');
  if (cont && saved.used && lastAgyThread && lastAgyThread === threadId) {
    return { command: `${agent.command} ${cont}`, resumed: true };
  }
  return { command: agent.command, resumed: false };
}

// ---- Codex: find the rollout file each codex process has open.

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err && !stdout ? '' : stdout || ''));
  });
}

async function descendants(rootPids) {
  const out = await run('ps', ['-A', '-o', 'pid=,ppid=']);
  const children = new Map();
  for (const line of out.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid) continue;
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const result = new Map(); // pid -> root pid
  for (const root of rootPids) {
    const stack = [root];
    while (stack.length) {
      const p = stack.pop();
      result.set(p, root);
      for (const c of children.get(p) || []) stack.push(c);
    }
  }
  return result;
}

const ROLLOUT_ID = /rollout-[\dT:-]+-([0-9a-f-]{36})\.jsonl$/i;

function firstLine(file) {
  const fd = fs.openSync(file, 'r');
  try {
    // Session metadata may include a large base prompt. Stop at the first newline.
    const buf = Buffer.allocUnsafe(512 * 1024);
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, Math.min(16384, buf.length - offset), offset);
      if (!n) break;
      const end = buf.subarray(offset, offset + n).indexOf(10);
      if (end !== -1) return JSON.parse(buf.toString('utf8', 0, offset + end));
      offset += n;
    }
    return JSON.parse(buf.toString('utf8', 0, offset));
  } finally { fs.closeSync(fd); }
}

function folderKey(dir) {
  if (!dir || typeof dir !== 'string') return '';
  // Windows CLI metadata can have different casing, slashes or the extended-length prefix.
  return path.win32.isAbsolute(dir) && !dir.startsWith('/')
    ? path.win32.toNamespacedPath(dir).toLowerCase()
    : dir;
}

// Ambiguous Windows panes are retried every ten seconds. Cache only the
// workspace, never the large system prompt in the same JSON record.
const rolloutFolders = new Map();
function rolloutFolder(file, stat) {
  const version = [stat.dev, stat.ino, stat.birthtimeMs, stat.ctimeMs, stat.mtimeMs, stat.size].join('/');
  const cached = rolloutFolders.get(file);
  if (cached?.version === version) return cached.folder;
  const folder = folderKey(firstLine(file)?.payload?.cwd);
  if (folder) {
    if (rolloutFolders.size >= 512) rolloutFolders.delete(rolloutFolders.keys().next().value);
    rolloutFolders.set(file, { version, folder });
  }
  return folder;
}

function* recentRollouts(waiting, now) {
  const root = path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'sessions');
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  // A rollout can predate the first scan by a few seconds across midnight.
  const days = waiting.some(p => p.source.startedAt - 2000 < day.getTime()) ? 2 : 1;
  for (let i = 0; i < days; i++, day.setDate(day.getDate() - 1)) {
    const dir = path.join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const id = name.match(ROLLOUT_ID)?.[1];
      if (id) yield { id, file: path.join(dir, name) };
    }
  }
}

/** Fallback without lsof. Only pair a new rollout if the match is unique in both directions. */
export function matchByCwd(panes, now = Date.now()) {
  const claimed = new Set();
  const waiting = [];
  for (const pane of panes) {
    const saved = readPaneSession(pane.termId);
    if (saved?.codex && codexRolloutExists(saved.codexFile)) {
      claimed.add(saved.codex);
      pane.found = true;
    } else if (!pane.found) waiting.push({ source: pane, folder: folderKey(pane.cwd), matches: [] });
  }
  if (!waiting.length) return;
  for (const { id, file } of recentRollouts(waiting, now)) {
    if (claimed.has(id)) continue;
    try {
      const stat = fs.statSync(file);
      const created = stat.birthtimeMs || stat.ctimeMs;
      const candidates = waiting.filter((p) => created >= p.source.startedAt - 2000);
      if (!candidates.length) continue;
      const folder = rolloutFolder(file, stat);
      const matches = candidates.filter((p) => folder && folder === p.folder);
      for (const pane of matches) pane.matches.push(matches.length === 1 ? { codex: id, codexFile: file } : null);
    } catch { /* The CLI may still be writing metadata. Retry on the next scan. */ }
  }
  for (const pane of waiting) {
    if (pane.matches.length !== 1 || !pane.matches[0]) continue;
    writePaneSession(pane.source.termId, pane.matches[0]);
    pane.source.found = true;
  }
}

/** panes: [{ termId, pid, cwd, startedAt }]. Records the codex session id of each codex pane. */
export async function scanCodexSessions(panes, current = () => true) {
  if (!panes.length) return;
  if (process.platform === 'win32') return matchByCwd(panes);
  const tree = await descendants(panes.map((p) => p.pid));
  const pids = [...tree.keys()];
  if (!pids.length) return;
  const out = await run('lsof', ['-w', '-Fn', '-p', pids.join(',')]);
  // Never publish stale IDs if the pane restarted during ps/lsof.
  if (!current()) return;
  let pid = 0;
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && line.includes('rollout-') && line.endsWith('.jsonl')) {
      const file = line.slice(1);
      const m = file.match(ROLLOUT_ID);
      const root = tree.get(pid);
      const pane = panes.find((p) => p.pid === root);
      if (m && pane) {
        const saved = readPaneSession(pane.termId) || {};
        if (saved.codex !== m[1]) writePaneSession(pane.termId, { codex: m[1], codexFile: file });
        pane.found = true;
      }
    }
  }
  if (panes.some((p) => !p.found)) matchByCwd(panes);
}

// ---- Agents without session ids: remember which thread used each one last.
const lastUseFile = (agentId) => path.join(SESSIONS_DIR, `_last-${safe(agentId)}.json`);
export function noteAgentUse(termId, threadId, agentId) {
  const saved = readPaneSession(termId);
  if (!saved?.used) writePaneSession(termId, { used: true });
  try {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    fs.writeFileSync(lastUseFile(agentId), JSON.stringify({ threadId, at: Date.now() }));
  } catch {}
}
export function lastThreadFor(agentId) {
  try { return JSON.parse(fs.readFileSync(lastUseFile(agentId), 'utf8')).threadId; } catch { return null; }
}
