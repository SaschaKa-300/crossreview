import { currentReview, markedReview } from '../public/review-text.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';

// PTYs have no portable busy flag. Only consider fresh output, never replayed scrollback.
// A reply quoting a prompt in prose or inline code isn't itself a request.
const prompt = /(?:do you want to (?:allow|proceed|run|make|trust|continue)|would you like to (?:run|allow|proceed)|allow (?:this|once)|requires? (?:your )?(?:permission|approval)|waiting for (?:your )?(?:input|approval)|press enter to (?:confirm|continue)|\[y\/n\]|\(y\/n\))/gi;
const answerLimit = 100000;

function newPrompt(s, text) {
  // Retain enough overlap for the longest phrase plus its opening quote.
  // Never reinterpret an old match after its quote scrolls out of the tail.
  const before = text.length > 600 ? 0 : s.tail.length;
  const window = before ? s.tail + text : text.slice(-600);
  s.tail = window.slice(-40);
  prompt.lastIndex = 0;
  let match;
  while ((match = prompt.exec(window))) {
    if (prompt.lastIndex <= before) continue;
    if (!match.index || !/["'‘“`]/.test(window[match.index - 1])) return true;
  }
  return false;
}

// Keep small PTY writes cheap. A quoted prompt or a partial marker should
// never cause a full transcript scan on each subsequent spinner frame.
function appendReview(s, text) {
  if (!text) return '';
  s.answer += text;
  if (s.answer.length > answerLimit + 16384) s.answer = s.answer.slice(-answerLimit);
  const end = s.overlap + text;
  s.overlap = end.slice(-18); // "End review " and up to seven key characters
  if (!/end review [a-f0-9]{8}(?=[\s*:│┃.]*(?:[\r\n]|$))/i.test(end)) return '';
  return markedReview(s.answer.slice(-answerLimit), s.key);
}

export class Activity {
  constructor(file, publish, threads) {
    Object.assign(this, { file, publish, threads });
    this.live = new Map();
    this.events = [];
    if (fs.existsSync(file)) {
      try { this.events = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (err) { console.error('Cannot load inbox:', err.message); }
    }
  }

  thread(id) {
    return this.threads.get ? this.threads.get(id) : this.threads[id];
  }

  resolve(matches) {
    const next = this.events.filter((e) => !matches(e));
    if (next.length === this.events.length) return;
    this.events = next;
    this.save();
  }

  reconcile(thread) {
    const request = currentReview(thread)?.at;
    for (const [id, s] of this.live) {
      if (!id.startsWith(thread.id + '|') || !s.key) continue;
      if (thread.phase !== 'reviewing' || thread.archived || !thread.reviewers.includes(id.split('|')[1]) ||
          s.key !== currentReview(thread)?.reviewId) {
        s.key = null;
        s.answer = s.complete = '';
        if (s.state === 'reviewed' || s.state === 'reviewing') this.set(id, 'ready');
      }
    }
    this.resolve((e) => e.thread === thread.id && (thread.archived ||
      (e.kind === 'reviewed' && (thread.phase !== 'reviewing' || e.round !== thread.round ||
        e.request !== request || !thread.reviewers.includes(e.agent)))));
  }

  scheduleChanged({ schedules, history }) {
    // Older inboxes only have run IDs. Resolve them against the retained history.
    const latest = new Map();
    for (const r of history) if (!latest.has(r.scheduleId)) latest.set(r.scheduleId, r);
    this.resolve((e) => {
      if (!e.run) return false;
      const run = history.find((r) => r.id === e.run);
      return !run || !schedules.some((s) => s.id === run.scheduleId) || latest.get(run.scheduleId) !== run;
    });
  }

  beginReview(id, key) {
    const s = this.live.get(id);
    if (!s) return;
    s.key = key;
    s.complete = '';
    s.answer = '';
    s.overlap = '';
    s.tail = '';
    // Pasting can leave an editable draft. The PTY reports Enter separately.
    this.set(id, 'idle');
  }

  save(event) {
    try {
      fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.events), { mode: 0o600 });
      fs.renameSync(this.file + '.tmp', this.file);
    } catch (err) { console.error('Cannot save inbox:', err.message); }
    this.publish({ type: 'inbox', events: this.events, event });
  }

  add(details) {
    const event = { id: randomUUID(), at: Date.now(), read: false, ...details };
    this.events = [event, ...this.events].slice(0, 100);
    this.save(event);
  }

  read(id) {
    for (const e of this.events) if (id === 'all' || id === e.id) e.read = true;
    this.save();
  }

  removeThread(thread) {
    this.resolve((e) => e.thread === thread);
  }

  snapshot() {
    return { events: this.events, states: Object.fromEntries([...this.live].map(([id, s]) => [id, s.state])) };
  }

  set(id, state) {
    const s = this.live.get(id);
    if (s?.state === state) return;
    if (s) s.state = state;
    this.publish({ type: 'activity', id, state });
    const [thread, agent] = id.split('|');
    this.resolve((e) => e.thread === thread && e.agent === agent &&
      (e.kind === 'waiting' || e.kind === 'error') && e.kind !== state);
    if (!['waiting', 'error', 'reviewed'].includes(state)) return;
    const t = this.thread(thread);
    if (!t) return;
    const request = currentReview(t)?.at;
    if (state === 'reviewed' && this.events.some((e) => e.thread === thread && e.agent === agent &&
        e.kind === state && e.round === t.round && e.request === request)) return;
    this.add({ kind: state, thread, agent, title: t.title, repo: t.repo, round: t.round, request });
  }

  signal(id, kind, value, now = Date.now()) {
    if (kind === 'stop') {
      this.set(id, null);
      this.live.delete(id);
      return;
    }
    if (!this.live.has(id)) this.live.set(id, { tail: '' });
    const s = this.live.get(id);
    if (kind === 'start') this.set(id, 'idle');
    if (kind === 'exit') this.set(id, value ? 'error' : 'finished');
    if (kind === 'input' && (/[\r\x03]/.test(value) || value === '\x1b' || (s.state === 'waiting' && /^[yn]$/i.test(value)))) {
      s.tail = '';
      s.last = now;
      const submitted = value.includes('\r') || (s.state === 'waiting' && /^y$/i.test(value));
      this.set(id, submitted ? (s.key && !s.complete ? 'reviewing' : 'working') : 'idle');
    }
    if (kind === 'output') {
      const reviewing = s.key && s.state !== 'reviewed';
      const text = stripVTControlCharacters(reviewing ? value : value.slice(-1500));
      if (reviewing) {
        const complete = appendReview(s, text);
        if (complete) {
          s.complete = complete;
          this.set(id, 'reviewed');
          s.reviewAt = currentReview(this.thread(id.split('|')[0]))?.at;
          s.answer = '';
          return;
        }
      }
      if (!text) return;
      const waiting = s.state !== 'reviewed' && s.state !== 'waiting' && newPrompt(s, text);
      const length = text.trim().length;
      if (!length) return;
      s.last = now;
      if (waiting) this.set(id, 'waiting');
      else if (s.state === 'ready' && length > 20) this.set(id, 'working');
    }
  }

  tick(now = Date.now()) {
    for (const [id, s] of this.live) {
      if (['error', 'finished'].includes(s.state)) continue;
      const [thread, agent] = id.split('|');
      const t = this.thread(thread);
      const review = t?.phase === 'reviewing' && t.reviewers.includes(agent);
      if (!review && s.key) { s.key = null; s.answer = ''; s.complete = ''; }
      if (review && s.state === 'reviewed' && s.reviewAt !== currentReview(t)?.at) this.set(id, 'reviewing');
      if (review && s.state !== 'reviewed' && currentReview(t)?.terminalOnly !== true) {
        const name = `round-${t.round}-review-${agent}.md`;
        try {
          const file = fs.statSync(path.join(t.root, '.workbench', t.taskId || thread, name), { throwIfNoEntry: false });
          if (file?.size) { s.reviewAt = currentReview(t)?.at; this.set(id, 'reviewed'); continue; }
        } catch { /* repo temporarily unavailable */ }
      }
      if (s.state === 'waiting') continue;
      // An idle, interrupted or reopened pane isn't busy just because the
      // thread is still in the review phase.
      if (review && s.state === 'working' && !currentReview(t)?.terminalOnly) this.set(id, 'reviewing');
      if ((!review && ['reviewing', 'reviewed'].includes(s.state)) ||
        (s.state === 'working' && now - s.last >= 5000)) this.set(id, 'ready');
    }
  }
}
