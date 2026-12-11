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
 * - Antigravity: no way to read its conversation id, so `agy --continue` is used only when this
 *   thread was the last one that used Antigravity (then "most recent" is this conversation).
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

function claudeSessionExists(id) {
  const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'projects');
  try {
    return fs.readdirSync(root).some((d) => fs.existsSync(path.join(root, d, `${id}.jsonl`)));
  } catch {
    return false;
  }
}

function codexRolloutExists(file) {
  return !!file && fs.existsSync(file);
}

/** Insert words right after the program name of a command line. */
function afterProgram(command, words) {
  const m = String(command).trim().match(/^(\S+)(.*)$/s);
  return m ? `${m[1]} ${words}${m[2]}` : command;
}

/**
 * Turn an agent's configured command into the one to launch for this pane.
 * Returns { command, resumed, note }.
 */
export function resumeCommand(agent, termId, { lastThread: lastAgyThread, threadId } = {}) {
  const kind = kindOf(agent.command);
  const saved = readPaneSession(termId) || {};
  if (kind === 'claude') {
    if (saved.claude && claudeSessionExists(saved.claude)) {
      return { command: `${agent.command} --resume ${saved.claude}`, resumed: true };
    }
    // Choose the id now so we can always find this conversation again.
    const id = crypto.randomUUID();
    writePaneSession(termId, { claude: id });
    return { command: `${agent.command} --session-id ${id}`, resumed: false };
  }
  if (kind === 'codex') {
    if (saved.codex && codexRolloutExists(saved.codexFile)) {
      return { command: afterProgram(agent.command, `resume ${saved.codex}`), resumed: true };
    }
    return { command: agent.command, resumed: false };
  }
  // Any other CLI: if it has a "continue most recent conversation" flag, use it only when this
  // thread was the last one that talked to that agent, so "most recent" is this thread's conversation.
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
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(16384);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    return JSON.parse(buf.subarray(0, n).toString('utf8').split('\n')[0]);
  } catch {
    return null;
  }
}

/** Fallback when lsof isn't available: a rollout started after the pane, in the pane's folder, not claimed by another pane. */
function matchByCwd(panes) {
  const root = path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'sessions');
  const d = new Date();
  const dayDir = path.join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  let files = [];
  try { files = fs.readdirSync(dayDir).filter((f) => ROLLOUT_ID.test(f)).map((f) => path.join(dayDir, f)); } catch { return; }
  const claimed = new Set(panes.map((p) => readPaneSession(p.termId)?.codex).filter(Boolean));
  for (const pane of panes) {
    if (readPaneSession(pane.termId)?.codex && pane.knownSinceStart) continue;
    const cands = files.filter((f) => {
      const id = f.match(ROLLOUT_ID)[1];
      if (claimed.has(id)) return false;
      const st = fs.statSync(f);
      if (st.birthtimeMs < pane.startedAt - 2000 && st.ctimeMs < pane.startedAt - 2000) return false;
      const meta = firstLine(f);
      return meta?.payload?.cwd === pane.cwd;
    });
    if (cands.length === 1) {
      const id = cands[0].match(ROLLOUT_ID)[1];
      claimed.add(id);
      writePaneSession(pane.termId, { codex: id, codexFile: cands[0] });
    }
  }
}

/** panes: [{ termId, pid, cwd, startedAt }]. Records the codex session id of each codex pane. */
export async function scanCodexSessions(panes) {
  if (!panes.length) return;
  if (process.platform === 'win32') return matchByCwd(panes);
  const tree = await descendants(panes.map((p) => p.pid));
  const pids = [...tree.keys()];
  if (!pids.length) return;
  const out = await run('lsof', ['-w', '-Fn', '-p', pids.join(',')]);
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
  const missing = panes.filter((p) => !p.found);
  if (missing.length) matchByCwd(missing);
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
