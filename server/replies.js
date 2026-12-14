import fs from 'node:fs/promises';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { sessionFile, readPaneSession } from './sessions.js';
import { markedReview } from '../public/review-text.js';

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
  let started = false, complete = false;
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
      complete = false;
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
      continue;
    }
    if (event.phase === 'commentary' || !text || parts.at(-1) === text) continue;
    if (event.phase === 'final_answer') parts = [];
    parts.push(text);
  }
  const answer = parts.join('\n\n');
  const marked = markedReview(answer, key);
  if (requireComplete && (!complete || (!marked && answer.includes(key)))) return '';
  return marked || answer;
}

// On-demand only. Bound disk I/O even for multi-day sessions.
export async function nativeReply(id, kind, key, requireComplete = false) {
  if (!key || !['claude', 'codex'].includes(kind)) return '';
  try {
    const saved = readPaneSession(id);
    const uuid = saved?.[kind];
    if (!/^[a-f0-9-]{36}$/i.test(uuid)) return '';
    const file = await sessionFile(kind, saved);
    if (!file || !path.basename(file).endsWith(uuid + '.jsonl')) return '';
    const handle = await fs.open(file, 'r');
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, 4 * 1024 * 1024);
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, size - length);
      if (readPaneSession(id)?.[kind] !== uuid) return '';
      return sessionReply(buffer.toString('utf8', 0, bytesRead), key, requireComplete);
    } finally { await handle.close(); }
  } catch { return ''; }
}

// Unlike an xterm cursor marker, this offset survives redraws and alternate
// screen switches. Keep the stream available even after a CLI clears its UI.
export function terminalOutput(data) {
  return stripVTControlCharacters(data.replace(/\x1b\[\d+;\d+[Hf]/g, '\n'))
    .replace(/\r+\n?|\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .replace(/\n{3,}/g, '\n\n').trim();
}
