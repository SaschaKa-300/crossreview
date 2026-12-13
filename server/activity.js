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
    this.events = this.events.filter((e) => e.thread !== thread);
    this.save();
  }

  snapshot() {
    return { events: this.events, states: Object.fromEntries([...this.live].map(([id, s]) => [id, s.state])) };
  }

  set(id, state) {
    const s = this.live.get(id);
    if (s?.state === state) return;
    if (s) s.state = state;
    this.publish({ type: 'activity', id, state });
    if (!['waiting', 'error', 'reviewed'].includes(state)) return;
    const [thread, agent] = id.split('|');
    const t = this.threads[thread];
    if (!t) return;
    const request = t.history?.findLast((e) => e.kind === 'review')?.at;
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
    if (kind === 'input' && (/[\r\x03]/.test(value) || value === '\x1b')) {
      s.tail = '';
      s.last = now;
      this.set(id, value.includes('\r') ? 'working' : 'idle');
    }
    if (kind === 'output') {
      const text = stripVTControlCharacters(value.slice(-1500));
      if (!text.trim()) return;
      s.last = now;
      s.tail = (s.tail + text).slice(-600);
      if (prompt.test(s.tail)) this.set(id, 'waiting');
      else if (s.state === 'ready' && text.trim().length > 20) this.set(id, 'working');
    }
  }

  tick(now = Date.now()) {
    for (const [id, s] of this.live) {
      if (['error', 'finished'].includes(s.state)) continue;
      const [thread, agent] = id.split('|');
      const t = this.threads[thread];
      const review = t?.phase === 'reviewing' && t.reviewers.includes(agent);
      if (review && s.state === 'reviewed' && s.reviewAt !== t.history?.at(-1)?.at) this.set(id, 'reviewing');
      if (review && s.state !== 'reviewed') {
        const name = `round-${t.round}-review-${agent}.md`;
        try {
          const file = fs.statSync(path.join(t.root, '.workbench', t.taskId || thread, name), { throwIfNoEntry: false });
          if (file?.size) { s.reviewAt = t.history?.at(-1)?.at; this.set(id, 'reviewed'); continue; }
        } catch { /* repo temporarily unavailable */ }
      }
      if (s.state === 'waiting') continue;
      if (review && s.state !== 'reviewed') this.set(id, 'reviewing');
      if (!review && (['reviewing', 'reviewed'].includes(s.state) ||
        (s.state === 'working' && now - s.last >= 5000))) this.set(id, 'ready');
    }
  }
}
