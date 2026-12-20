import { programName, splitCommand } from './command.js';
import { AGY_ENV, cleanEnv, defaultShell, IS_WIN, jobArgs, psQuote, resolveCommand, shQuote } from './env.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_DIR } from './config.js';

/**
 * Plan limits left per agent CLI, from what each CLI exposes locally:
 * - Claude Code passes `rate_limits.five_hour` / `seven_day` to its status line (Pro/Max/Ultra plans,
 *   after the first response). Our panes start claude with a status line that saves that JSON and
 *   then runs the user's own status line, so their footer stays the same.
 * - Codex writes `rate_limits.primary` (5 h) / `secondary` (weekly) into its session rollout files.
 * - Antigravity CLI 1.5.22+ reports a pair of limits per model group via `agy usage --json`.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const USAGE_DIR = path.join(CONFIG_DIR, 'usage');
export const CLAUDE_USAGE_FILE = path.join(USAGE_DIR, 'claude.json');
export const STATUSLINE_SCRIPT = path.resolve(__dirname, '../scripts/statusline.js');

export function kindOf(command = '') {
  const prog = programName(command);
  if (prog === 'claude') return 'claude';
  if (prog === 'codex') return 'codex';
  if (prog === 'agy' || prog === 'antigravity') return 'agy';
  if (prog === 'gemini') return 'gemini';
  return 'other';
}

function userClaudeStatusLine() {
  for (const f of ['.claude/settings.local.json', '.claude/settings.json']) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(os.homedir(), f), 'utf8'));
      if (s.statusLine?.command) return s.statusLine.command;
    } catch {}
  }
  return '';
}

/** Extra flags and env for a claude pane so its status line reports limits to us. */
export function claudeLaunchExtras() {
  fs.mkdirSync(USAGE_DIR, { recursive: true });
  const quote = (p) => IS_WIN ? `"${p.replaceAll('\\', '/')}"` : shQuote(p);
  const settings = { statusLine: { type: 'command', command: `${quote(process.execPath)} ${quote(STATUSLINE_SCRIPT)}` } };
  const file = path.join(USAGE_DIR, 'claude-pane-settings.json');
  fs.writeFileSync(file, JSON.stringify(settings));
  return {
    flags: ` --settings ${IS_WIN ? psQuote(file) : shQuote(file)}`,
    env: { AW_USAGE_FILE: CLAUDE_USAGE_FILE, AW_USER_STATUSLINE: userClaudeStatusLine() },
  };
}

function windowOut(w, label, minutes) {
  if (!w || w.used == null) return null;
  const resetsAt = w.resetsAt ? w.resetsAt * 1000 : null;
  const expired = resetsAt && resetsAt < Date.now();
  return { label, minutes, usedPct: expired ? 0 : w.used, leftPct: expired ? 100 : Math.max(0, 100 - w.used), resetsAt: expired ? null : resetsAt };
}

function claudeUsage() {
  try {
    const st = fs.statSync(CLAUDE_USAGE_FILE);
    const d = JSON.parse(fs.readFileSync(CLAUDE_USAGE_FILE, 'utf8'));
    const rl = d.rate_limits || {};
    const windows = [
      windowOut(rl.five_hour && { used: rl.five_hour.used_percentage, resetsAt: rl.five_hour.resets_at }, '5h', 300),
      windowOut(rl.seven_day && { used: rl.seven_day.used_percentage, resetsAt: rl.seven_day.resets_at }, 'week', 10080),
    ].filter(Boolean);
    if (!windows.length) return { available: false, reason: 'Claude Code reports limits only on Pro, Max and Ultra plans, after its first reply in a session.' };
    return { available: true, updatedAt: st.mtimeMs, windows };
  } catch {
    return { available: false, reason: 'Waiting for the first reply in a Claude pane.' };
  }
}

async function newestCodexRollouts(limit = 5) {
  const root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  const out = [];
  const walk = async (dir, depth) => {
    let ents;
    try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    // Folders are YYYY/MM/DD, so walking newest-first by name finds recent files fast.
    ents.sort((a, b) => b.name.localeCompare(a.name));
    for (const e of ents) {
      if (out.length >= limit * 4) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) await walk(p, depth + 1);
      else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) out.push(p);
    }
  };
  await walk(root, 0);
  const files = await Promise.all(out.map(async p => {
    try { return { p, m: (await fs.promises.stat(p)).mtimeMs }; } catch { return null; }
  }));
  return files
    .filter(Boolean)
    .sort((a, b) => b.m - a.m)
    .slice(0, limit);
}

async function tail(file, bytes = 512 * 1024) {
  const fd = await fs.promises.open(file, 'r');
  try {
    const size = (await fd.stat()).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fd.read(buf, 0, len, size - len);
    return buf.toString('utf8', 0, bytesRead);
  } finally {
    await fd.close();
  }
}

async function codexUsage() {
  for (const { p, m } of await newestCodexRollouts()) {
    let lines;
    try { lines = (await tail(p)).split('\n'); } catch { continue; }
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('rate_limits')) continue;
      let ev;
      try { ev = JSON.parse(lines[i]); } catch { continue; }
      const rl = ev?.payload?.rate_limits || ev?.rate_limits;
      if (!rl) continue;
      const win = (w) => {
        if (!w) return null;
        const minutes = w.window_minutes;
        const label = minutes && minutes <= 600 ? '5h' : minutes >= 10000 ? 'week' : minutes ? `${Math.round(minutes / 60)}h` : '?';
        const resetsAt = w.resets_at ?? (w.resets_in_seconds != null ? Math.floor(m / 1000) + w.resets_in_seconds : null);
        return windowOut({ used: w.used_percent, resetsAt }, label, minutes);
      };
      const windows = [win(rl.primary), win(rl.secondary)].filter(Boolean);
      if (windows.length) return { available: true, updatedAt: m, windows };
    }
  }
  return { available: false, reason: 'No Codex session with limit info found yet in ~/.codex/sessions.' };
}

export function parseAgyUsage(data) {
  const groups = data?.command?.data?.groups;
  const buckets = (Array.isArray(groups) ? groups : []).flatMap((g) =>
    Array.isArray(g?.buckets) ? g.buckets.filter((b) =>
      b && (b.id ? /^gemini-/i.test(b.id) : /^gemini\b/i.test(g.name))) : []);
  const windows = [];
  for (const [key, label, minutes] of [['5h', '5h', 300], ['weekly', 'week', 10080]]) {
    const b = buckets.find((b) => b.window === key);
    if (!b) continue;
    // A disabled bucket can still report a full fraction when the weekly limit is exhausted.
    const left = b.disabled ? 0 : b.remaining_fraction;
    if (!Number.isFinite(left) || left < 0 || left > 1) continue;
    const resetsAt = Date.parse(b.reset_time) || null;
    const leftPct = left * 100;
    windows.push({ label, minutes, usedPct: 100 - leftPct, leftPct, resetsAt });
  }
  if (!windows.length) return { available: false, reason: 'Antigravity reported no Gemini percentage limits.' };
  return { available: true, updatedAt: Date.now(), windows };
}

async function queryAgy(token) {
  const { found, program } = await resolveCommand(token);
  if (!found || !path.isAbsolute(program)) return { available: false, reason: 'Antigravity CLI (agy) not found.' };
  // Only the dedicated subcommand, never a prompt, resume flag or interactive pane.
  const shim = IS_WIN && /\.(cmd|bat)$/i.test(program);
  const args = shim ? jobArgs(`& ${psQuote(program)} usage --json`) : ['usage', '--json'];
  const options = { cwd: os.homedir(), env: cleanEnv(AGY_ENV), windowsHide: true, timeout: 10000, maxBuffer: 256 * 1024 };
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile(shim ? defaultShell() : program, args, options,
      (error, output) => error ? reject(error) : resolve(output));
    child.stdin?.end();
  });
  return parseAgyUsage(JSON.parse(stdout.trim()));
}

// Share the in-flight check across panes, threads and browser tabs. No background timer.
const agyCache = new Map();
function agyUsage(command) {
  // The "antigravity" binary can be the desktop editor. Only query the agy CLI.
  const token = programName(command) === 'agy' ? splitCommand(command).token : 'agy';
  const now = Date.now();
  for (const [key, entry] of agyCache) if (now >= entry.until) agyCache.delete(key);
  if (!agyCache.has(token)) {
    const entry = { until: Infinity };
    entry.value = queryAgy(token).catch(() => ({
      available: false, reason: 'Quota unavailable. Check agy usage --json with CLI 1.5.22+ and a Google sign-in.',
    })).then((result) => {
      entry.until = now + (result.available ? 60000 : 300000);
      return result;
    });
    agyCache.set(token, entry);
  }
  return agyCache.get(token).value;
}

export async function usageFor(agents, trackUsage = true) {
  const out = {};
  let codex;
  await Promise.all(agents.map(async (a) => {
    const kind = kindOf(a.command);
    if (kind === 'claude') out[a.id] = claudeUsage();
    else if (kind === 'codex') out[a.id] = await (codex ??= codexUsage());
    else if (kind === 'agy') out[a.id] = trackUsage ? await agyUsage(a.command) : { available: false, reason: 'Usage tracking is off.' };
    else out[a.id] = { available: false, reason: `${a.name} doesn't expose its plan limits locally.` };
  }));
  return out;
}
