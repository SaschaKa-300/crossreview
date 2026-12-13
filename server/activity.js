import { currentReview, markedReview } from '../public/review-text.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';

// PTYs have no portable busy flag. Only consider fresh output, never replayed scrollback.
const prompt = /(?:do you want to (?:allow|proceed|run|make|trust|continue)|would you like to (?:run|allow|proceed)|allow (?:this|once)|requires? (?:your )?(?:permission|approval)|waiting for (?:your )?(?:input|approval)|press enter to (?:confirm|continue)|\[y\/n\]|\(y\/n\))/i;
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
    s.tail = '';
    this.set(id, 'reviewing');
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
      this.set(id, value.includes('\r') ? 'working' : 'idle');
    }
    if (kind === 'output') {
      const text = stripVTControlCharacters(s.key ? value : value.slice(-1500));
      if (s.key && s.state !== 'reviewed') {
        s.answer = (s.answer + text).slice(-100000);
        const complete = (text.includes(s.key) || s.answer.slice(-1500).includes(s.key)) && markedReview(s.answer, s.key);
        if (complete) {
          s.complete = complete;
          this.set(id, 'reviewed');
          s.reviewAt = currentReview(this.thread(id.split('|')[0]))?.at;
          s.answer = '';
          return;
        }
      }
      if (!text.trim()) return;
      s.last = now;
      s.tail = (s.tail + text).slice(-600);
      if (s.state !== 'reviewed' && prompt.test(s.tail)) this.set(id, 'waiting');
      else if (s.state === 'ready' && text.trim().length > 20) this.set(id, 'working');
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
      if (review && s.state !== 'reviewed') this.set(id, 'reviewing');
      if (!review && (['reviewing', 'reviewed'].includes(s.state) ||
        (s.state === 'working' && now - s.last >= 5000))) this.set(id, 'ready');
    }
  }
}
