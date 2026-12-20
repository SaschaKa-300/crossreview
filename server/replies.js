import { useUnicode } from './screen.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { sessionFile, readPaneSession } from './sessions.js';
import { markedReview, withoutFooter } from '../public/review-text.js';
import { linesOf, preserveHistory, resizeTerminal } from '../public/terminal-view.js';

function prose(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => ['text', 'input_text', 'output_text'].includes(b?.type))
    .map((b) => b.text).join('\n\n');
}

// Match an actual user turn, never a tool result, reasoning trace, or an
// unrelated "latest" reply. Some Codex versions log each message twice.
export function sessionReply(jsonl, key, requireComplete = false) {
  if (!/^[a-f0-9]{8}$/.test(key)) return '';
  let matched = false;
  let parts = [];
  let started = false, complete = false, final = false;
  for (const line of jsonl.split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || row.isSidechain) continue;
    if (row.isApiErrorMessage && matched) return '';
    const event = row.type === 'event_msg' || row.type === 'response_item' ? row.payload : row.message;
    if (!event) continue;
    const blocks = Array.isArray(event.content) ? event.content : [];
    if (blocks.some((b) => b?.type === 'tool_result') || /_call(?:_output)?$/.test(event.type)) {
      parts = [];
      if (matched) started = true;
      complete = final = false;
      continue;
    }
    const text = prose(event.content ?? event.message).trim();
    if (event.role === 'user' || event.type === 'user_message' || row.type === 'user') {
      if (!text) continue;
      if (matched && (started || !text.includes(key))) break;
      matched = new RegExp('\\b' + key + '\\b').test(text);
      if (matched) parts = [];
      continue;
    }
    if (!matched) continue;
    if (event.type === 'task_complete') {
      complete = true;
      if (!parts.length && event.last_agent_message) parts.push(event.last_agent_message);
      break;
    }
    if (event.type === 'turn_aborted') return '';
    if (event.role !== 'assistant' && event.type !== 'agent_message' && row.type !== 'assistant') continue;
    started = true;
    complete = event.stop_reason === 'end_turn';
    if (blocks.some((b) => b?.type === 'tool_use') || event.stop_reason === 'tool_use') {
      parts = [];
      final = false;
      continue;
    }
    if (event.phase === 'commentary' || !text) continue;
    if (event.phase === 'final_answer' && !final) {
      parts = [];
      final = true;
    }
    if (parts.at(-1) !== text) parts.push(text);
  }
  const answer = parts.join('\n\n');
  const marked = markedReview(answer, key);
  if (requireComplete && (!complete || (!marked && answer.includes(key)))) return '';
  return marked || answer;
}

// The workspace's latest conversation is just a candidate. Only use text
// after this request's USER_INPUT, never thinking, tool arguments or results.
export function agyReply(jsonl, key) {
  if (!/^[a-f0-9]{8}$/.test(key)) return '';
  let matched = false;
  const parts = [];
  for (const line of jsonl.split('\n')) {
    let step;
    try { step = JSON.parse(line); } catch { continue; }
    if (!step || step.isSidechain) continue;
    const text = prose(step.content).trim();
    if (step.type === 'USER_INPUT') {
      if (matched) break;
      const prompt = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] ?? text;
      matched = new RegExp('\\bReview ' + key + '\\b', 'i').test(prompt);
    } else if (matched) {
      if (step.type !== 'PLANNER_RESPONSE' || step.tool_calls?.length || step.toolCalls?.length) {
        if (!['CHECKPOINT', 'SYSTEM_MESSAGE'].includes(step.type)) parts.length = 0;
        continue;
      }
      if (step.status && step.status !== 'DONE') continue;
      if (text && text !== parts.at(-1)) parts.push(text);
    }
  }
  const answer = parts.join('\n\n');
  return markedReview(answer, key) || answer;
}

// On-demand only. Bound disk I/O even for multi-day sessions.
async function tail(file) {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, 4 * 1024 * 1024);
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    return buffer.toString('utf8', 0, bytesRead);
  } finally { await handle.close(); }
}

export async function antigravityReply(cwd, key, home = os.homedir()) {
  if (!cwd || !key) return '';
  const root = path.join(home, '.gemini', 'antigravity-cli');
  try {
    const cache = JSON.parse(await fs.readFile(path.join(root, 'cache', 'last_conversations.json'), 'utf8'));
    const workspace = Object.keys(cache).find(dir => path.isAbsolute(dir) && !path.relative(dir, cwd));
    const id = cache[workspace];
    if (!workspace || !/^[a-f0-9-]{36}$/i.test(id)) return '';
    const logs = path.join(root, 'brain', id, '.system_generated', 'logs');
    for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const data = await tail(path.join(logs, name)).catch(() => '');
      const answer = agyReply(data, key);
      if (answer) return answer;
    }
  } catch { /* Older CLI or no local conversation for this workspace. */ }
  return '';
}

export async function nativeReply(id, kind, key, requireComplete = false) {
  if (!key || !['claude', 'codex'].includes(kind)) return '';
  try {
    const saved = readPaneSession(id);
    const uuid = saved?.[kind];
    if (!/^[a-f0-9-]{36}$/i.test(uuid)) return '';
    const file = await sessionFile(kind, saved);
    if (!file || !path.basename(file).endsWith(uuid + '.jsonl')) return '';
    const data = await tail(file);
    if (readPaneSession(id)?.[kind] !== uuid) return '';
    return sessionReply(data, key, requireComplete);
  } catch { return ''; }
}

// Plain logs and a last resort for unreadable recordings.
export function terminalOutput(data) {
  return stripVTControlCharacters(data.replace(/\x1b\[(?:\d*;\d*|\d*)[Hf]/g, '\n'))
    .replace(/\r+\n?|\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .replace(/\n{3,}/g, '\n\n').trim();
}

// A PTY records paint operations. Stripping the escape codes would concatenate
// every spinner frame, partial token and in-place edit. Replay only on demand,
// starting with a blank grid at the review boundary to exclude previous turns.
export async function reviewOutput({ data, sizes = [] }, offset = 0) {
  const raw = data.slice(offset);
  if (!/[\x1b\b]|\r(?![\r\n])/.test(raw)) return withoutFooter(terminalOutput(raw));
  const { default: xterm } = await import('@xterm/xterm');
  const start = sizes.findLastIndex(([at]) => at <= offset);
  const [, cols, rows] = sizes[start] || [0, 100, 30];
  const term = new xterm.Terminal({
    allowProposedApi: true, disableStdin: true, scrollback: 10000, reflowCursorLine: true,
    cols: Math.min(cols, 1000), rows: Math.min(rows, 500),
  });
  try {
    useUnicode(term);
    preserveHistory(term, () => true);
    // Some CLIs erase the last page just before leaving full-screen mode.
    // Retain one page, never a stack of intermediate repaints.
    let erased = '';
    const b = term.buffer.normal;
    term.parser.registerCsiHandler({ final: 'J' }, ([mode]) => {
      if (mode === 2 || (mode === 0 && !b.cursorX && !b.cursorY)) {
        erased = linesOf(b, b.baseY) || erased;
      }
      return false;
    });
    const write = (chunk) => chunk && new Promise(done => term.write(chunk, done));
    for (const [at, width, height] of sizes.slice(start + 1)) {
      await write(data.slice(offset, at));
      resizeTerminal(term, Math.min(width, 1000), Math.min(height, 500));
      offset = at;
    }
    await write(data.slice(offset));
    const text = erased && !withoutFooter(linesOf(b, b.baseY))
      ? linesOf(b, 0, b.baseY) + '\n' + erased : linesOf(b);
    return withoutFooter(text).trim();
  } finally { term.dispose(); }
}
