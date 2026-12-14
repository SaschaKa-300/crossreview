import { decodeTranscript } from './transcript.js';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { CONFIG_DIR } from './config.js';

const sqlite = await import('node:sqlite').catch((err) => {
  if (err.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw err;
});

export const summary = (t) => ({
  id: t.id, repo: t.repo, title: t.title, dev: t.dev, preferredDev: t.preferredDev, reviewers: t.reviewers, round: t.round, phase: t.phase,
  archived: !!t.archived, createdAt: t.createdAt, updatedAt: t.updatedAt, historyCount: t.history?.length || 0,
});

export function excerpt(text, query, title) {
  const i = text.toLowerCase().indexOf(query);
  if (i < 0) return null;
  return { snippet: text.slice(Math.max(0, i - 60), i + query.length + 80).replace(/\s+/g, ' ').trim(),
    titleMatch: (title || '').toLowerCase().includes(query) };
}

export const stripAnsi = (s) => s
  .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
  .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ' ')
  .replace(/\x1b[@-_]/g, '')
  .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
  .replace(/[ \t]{2,}/g, ' ');

export async function searchText(t, home, agents, live = {}) {
  const parts = [t.title || '', ...(t.history || []).map((e) => e.custom || '')];
  const dir = t.root && path.join(t.root, '.workbench', t.taskId || t.id);
  try {
    for (const f of await fs.promises.readdir(dir)) {
      if (f.endsWith('.md')) parts.push(await fs.promises.readFile(path.join(dir, f), 'utf8'));
    }
  } catch { /* No file-based reviews. */ }
  for (const id of agents) {
    const file = path.join(home, 'transcripts', `${t.id.replace(/[^\w-]/g, '_')}--${id}.log`);
    try { parts.push(stripAnsi(live[id] ?? decodeTranscript(await fs.promises.readFile(file, 'utf8')).data)); } catch {}
  }
  return parts.join('\n');
}

// Keep full objects only while a caller is using them. Shared references
// prevent overlapping requests from overwriting each other's thread updates.
export class History {
  constructor(home = CONFIG_DIR, agents = []) {
    this.home = home;
    this.agents = agents;
    this.file = path.join(home, 'threads.sqlite');
    this.json = path.join(home, 'threads.json');
    this.cache = new Map();
    this.pending = new Map();
    this.sequence = 0;
    fs.mkdirSync(home, { recursive: true });
    const legacy = () => fs.existsSync(this.json) ? JSON.parse(fs.readFileSync(this.json, 'utf8')) : {};
    if (!sqlite) {
      // Retain compatibility for installations on Node 20. Never fork a migrated history.
      if (fs.existsSync(this.file)) throw new Error('This history requires SQLite. Start Crossreview with Node 22.13+ or the portable build.');
      this.legacy = legacy();
      return;
    }
    const db = this.db = new sqlite.DatabaseSync(this.file);
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS threads(
        seq INTEGER PRIMARY KEY, id TEXT UNIQUE, repo TEXT, archived INTEGER, updated INTEGER,
        summary TEXT, data TEXT, revision INTEGER DEFAULT 1, indexed INTEGER DEFAULT 0);
      CREATE INDEX IF NOT EXISTS recent ON threads(updated DESC,id DESC);
      CREATE INDEX IF NOT EXISTS by_repo ON threads(repo,updated DESC,id DESC);
      CREATE INDEX IF NOT EXISTS by_open ON threads(repo,archived,updated DESC,id DESC);
      CREATE INDEX IF NOT EXISTS dirty ON threads(seq) WHERE indexed != revision;
      CREATE VIRTUAL TABLE IF NOT EXISTS thread_text USING fts5(body, tokenize='trigram', detail=none);`);
    this.read = db.prepare('SELECT data FROM threads WHERE id=?');
    this.put = db.prepare(`INSERT INTO threads(id,repo,archived,updated,summary,data) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET repo=excluded.repo, archived=excluded.archived, updated=excluded.updated,
      summary=excluded.summary, data=excluded.data, revision=threads.revision+?`);
    this.dirty = db.prepare('UPDATE threads SET revision=revision+1 WHERE id=?');
    if (!db.prepare('PRAGMA user_version').get().user_version) {
      const rows = Object.values(legacy());
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const t of rows) this.write(t, true);
        db.exec('PRAGMA user_version=1; COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      // The original JSON stays intact as a backup. user_version prevents re-import after deletion.
    }
    if (db.prepare('SELECT 1 FROM threads WHERE indexed != revision LIMIT 1').get()) this.schedule();
  }

  get(id) {
    if (this.legacy) return Object.hasOwn(this.legacy, id) ? this.legacy[id] : undefined;
    if (!id) return;
    let t = this.cache.get(id)?.deref();
    if (t) return t;
    const row = this.read.get(id);
    if (!row) return;
    t = JSON.parse(row.data);
    this.cache.set(id, new WeakRef(t));
    return t;
  }

  write(t, reindex) {
    this.put.run(t.id, t.repo, +!!t.archived, t.updatedAt || 0, JSON.stringify(summary(t)), JSON.stringify(t), +reindex);
  }

  save(t, reindex = true) {
    if (this.legacy) {
      this.legacy[t.id] = t;
      this.saveLegacy();
      return;
    }
    this.write(t, reindex);
    this.cache.set(t.id, new WeakRef(t));
    if (reindex) this.schedule();
  }

  saveLegacy() {
    fs.writeFileSync(this.json + '.tmp', JSON.stringify(this.legacy), { mode: 0o600 });
    fs.renameSync(this.json + '.tmp', this.json);
  }

  remove(id) {
    this.cache.delete(id);
    if (this.legacy) { delete this.legacy[id]; this.saveLegacy(); return; }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM thread_text WHERE rowid=(SELECT seq FROM threads WHERE id=?)').run(id);
      this.db.prepare('DELETE FROM threads WHERE id=?').run(id);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  list({ repo, open, limit = 50, offset = 0 } = {}) {
    if (this.legacy) return Object.values(this.legacy)
      .filter((t) => (!repo || repo === t.repo) && (!open || !t.archived))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
      .slice(offset, offset + limit).map(summary);
    const filters = [repo && 'repo=?', open && 'archived=0'].filter(Boolean);
    return this.db.prepare(`SELECT summary FROM threads ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''}
      ORDER BY updated DESC,id DESC LIMIT ? OFFSET ?`).all(...(repo ? [repo] : []), limit, offset)
      .map((row) => JSON.parse(row.summary));
  }

  changed(id, final = true) {
    // A busy terminal can checkpoint every 15s. Don't keep rebuilding the
    // index until somebody searches or the session ends.
    if (this.dirty?.run(id).changes && final) this.schedule();
  }

  schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.worker().postMessage({ agents: this.agents });
    }, 1500);
    this.timer.unref();
  }

  worker() {
    if (this.background) return this.background;
    const worker = this.background = new Worker(new URL('./search.js', import.meta.url), {
      workerData: { file: this.file, home: this.home },
    });
    worker.on('message', ({ id, result, error }) => {
      if (error && !id) console.error('History indexing:', error);
      const job = this.pending.get(id);
      this.pending.delete(id);
      if (job) error ? job.reject(new Error(error)) : job.resolve(result);
      if (!this.pending.size) worker.unref();
    });
    worker.on('error', (err) => {
      console.error('Search worker:', err);
      for (const job of this.pending.values()) job.reject(err);
      this.pending.clear();
      this.background = null;
    });
    worker.unref();
    return worker;
  }

  async search(options, live = {}) {
    if (!options.query) return this.list(options);
    if (this.legacy) {
      const hits = [];
      for (const t of this.list({ ...options, offset: 0, limit: Infinity })) {
        const text = await searchText(this.get(t.id), this.home, this.agents, live[t.id]);
        const match = excerpt(text, options.query, t.title);
        if (match) hits.push({ ...t, ...match });
        if (hits.length >= options.offset + options.limit) break;
      }
      return hits.slice(options.offset);
    }
    const worker = this.worker();
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.ref();
      worker.postMessage({ id, options, live, agents: this.agents });
    });
  }

  close() {
    clearTimeout(this.timer);
    this.db?.close();
    return this.background?.terminate();
  }
}
