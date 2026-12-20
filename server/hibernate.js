import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { splitCommand } from './command.js';
import { sessionFile, readPaneSession } from './sessions.js';
import { kindOf } from './usage.js';

// The UI's "Ready" state is an estimate. Silence alone cannot distinguish
// idle from a long-running tool. Require a completed turn in the exact session.
export function finishedTurn(kind, tail, since) {
  const lines = tail.trimEnd().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { return false; }
    if (kind === 'claude') {
      if (['file-history-snapshot', 'last-prompt', 'summary'].includes(entry.type) ||
          (entry.type === 'system' && entry.subtype === 'turn_duration')) continue;
      return entry.type === 'assistant' && entry.message?.stop_reason === 'end_turn' &&
        Date.parse(entry.timestamp) >= since && !entry.message.content?.some((part) => part.type === 'tool_use');
    }
    if (kind === 'codex') {
      if (entry.type === 'event_msg' && entry.payload?.type === 'token_count') continue;
      return entry.type === 'event_msg' && entry.payload?.type === 'task_complete' && Date.parse(entry.timestamp) >= since;
    }
  }
  return false;
}

// Return a durable resume key, or "unused" for a fresh, untouched interactive CLI.
export async function sleepKey(t, cfg) {
  const agent = cfg.agents.find((a) => a.id === t.id.split('|')[1]);
  if (!agent || agent.command !== t.originalCommand || !t.command || t.draft) return;
  const kind = kindOf(agent.command);
  if (!['claude', 'codex', 'agy'].includes(kind)) return;
  const bare = !splitCommand(agent.command).rest.trim();
  if (bare && !t.lastInput && !t.resumed) {
    // A replacement process may have no keystrokes yet, even though its
    // pane has a conversation we cannot reliably reopen by ID.
    if (kind === 'agy' && readPaneSession(t.id)?.used) return;
    return 'unused';
  }
  if (cfg.resumeSessions === false || kind === 'agy') return;
  const saved = readPaneSession(t.id);
  const id = saved?.[kind];
  if (!id || !/^[a-f0-9-]{36}$/i.test(id)) return;
  const file = await sessionFile(kind, saved);
  if (!file || !path.basename(file).endsWith(id + '.jsonl')) return;
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    const length = Math.min(256 * 1024, stat.size);
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buf, 0, length, stat.size - length);
    if (bytesRead !== length || !finishedTurn(kind, buf.toString('utf8'), t.lastInput || 0)) return;
    if (stat.size !== (await handle.stat()).size || readPaneSession(t.id)?.[kind] !== id) return;
    return { kind, id };
  } finally { await handle.close(); }
}

export function lowMemory(free = os.freemem(), total = os.totalmem(), platform = process.platform) {
  // macOS keeps very few pages completely free even at normal pressure.
  // Honor the configured idle count and timeout there.
  return platform !== 'darwin' && free < Math.min(2 * 1024 ** 3, total * 0.1);
}

function candidate(t, thread, state, now) {
  if (!thread || t.exited || !t.command || t.draft || thread.archived) return false;
  if (t.clients.size && (thread.phase !== 'complete' || t.keepVisible)) return false;
  if (thread.phase === 'reviewing' && thread.reviewers.includes(t.id.split('|')[1])) return false;
  if (!['idle', 'ready', 'reviewed'].includes(state)) return false;
  const grace = t.lastInput || t.resumed ? 10000 : 3000;
  return now - Math.max(t.lastOutput, t.lastInput || 0, t.lastKey || 0, t.detachedAt || 0) >= grace;
}

// Recheck after each asynchronous file read. A new keystroke, client or
// permission request takes priority over cleanup, even under memory pressure.
export async function hibernate({ terms, threads, activity, cfg, sleep, pendingFeedback, now = Date.now(), pressure = lowMemory(), keyFor = sleepKey }) {
  const options = [];
  const eligible = (t, thread) => terms.terms.get(t.id) === t &&
    pendingFeedback?.get(t.id.split('|')[0])?.target !== t && candidate(t, thread, activity.live.get(t.id)?.state, now);
  for (const t of terms.terms.values()) {
    const thread = threads.get(t.id.split('|')[0]);
    if (eligible(t, thread)) options.push({ t, thread });
  }
  const limit = pressure ? 0 : Math.max(0, cfg.maxIdleAgents ?? 2);
  const delay = Math.max(1, cfg.hibernateMinutes ?? 5) * 60000;
  options.sort((a, b) => (b.t.detachedAt || b.t.lastOutput) - (a.t.detachedAt || a.t.lastOutput));
  let kept = 0;
  for (const { t, thread } of options) {
    if (thread.phase !== 'complete' && now - Math.max(t.detachedAt || 0, t.lastOutput) < delay && kept++ < limit) continue;
    if (t.retryAfter > now || !eligible(t, thread)) continue;
    let key;
    try { key = await keyFor(t, cfg); } catch { /* Missing or changing session file: keep running. */ }
    if (!key) { t.retryAfter = now + 30000; continue; }
    if (eligible(t, thread)) sleep(t, thread, key);
  }
}
