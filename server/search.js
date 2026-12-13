// Keep both the one-time transcript import and expensive searches off the PTY event loop.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { searchText, excerpt } from './history.js';

const db = new DatabaseSync(workerData.file);
db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL');
const next = db.prepare('SELECT seq, data, revision FROM threads WHERE indexed != revision LIMIT 1');
const mark = db.prepare('UPDATE threads SET indexed=? WHERE seq=? AND id=? AND revision=?');
const replace = db.prepare('INSERT OR REPLACE INTO thread_text(rowid,body) VALUES(?,?)');
const read = db.prepare('SELECT data,summary FROM threads WHERE id=?');

async function index(agents) {
  for (let row; (row = next.get());) {
    const t = JSON.parse(row.data);
    const text = await searchText(t, workerData.home, agents);
    // Never race a checkpoint or resurrect a deleted thread.
    db.exec('BEGIN IMMEDIATE');
    try {
      if (mark.run(row.revision, row.seq, t.id, row.revision).changes) replace.run(row.seq, text);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
}

async function find({ options, live, agents }) {
  const { query, repo, open, limit, offset } = options;
  // Trigram LIKE narrows the candidate set, excerpt verifies literal matches
  // (including % and _) and preserves the original case for display.
  const ascii = /^[\x20-\x7e]+$/.test(query);
  const filters = [ascii && 'body LIKE ?', repo && 'repo=?', open && 'archived=0'].filter(Boolean);
  const params = [...(ascii ? ['%' + query + '%'] : []), ...(repo ? [repo] : [])];
  // Sort just row IDs. Broad matches must not spool every transcript into
  // a temporary sort table before returning the first page.
  const body = db.prepare('SELECT body FROM thread_text WHERE rowid=?');
  const rows = db.prepare(`SELECT t.id, t.summary, t.seq FROM thread_text f JOIN threads t ON t.seq=f.rowid
    ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''}
    ORDER BY t.updated DESC,t.id DESC`);
  const hits = [];
  function add(row, text) {
    const t = JSON.parse(row.summary);
    if ((repo && repo !== t.repo) || (open && t.archived)) return;
    const match = excerpt(text, query, t.title);
    if (match) hits.push({ ...t, ...match });
  }
  for (const [id, buffers] of Object.entries(live)) {
    const row = read.get(id);
    if (row) add(row, await searchText(JSON.parse(row.data), workerData.home, agents, buffers));
  }
  let remaining = limit + offset;
  for (const row of rows.iterate(...params)) {
    if (Object.hasOwn(live, row.id)) continue;
    const n = hits.length;
    add(row, body.get(row.seq).body);
    if (hits.length > n && --remaining === 0) break;
  }
  return hits.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id)).slice(offset, offset + limit);
}

let queue = Promise.resolve();
parentPort.on('message', (job) => {
  queue = queue.then(async () => {
    await index(job.agents);
    const result = job.id && await find(job);
    parentPort.postMessage({ id: job.id, result });
  }).catch((e) => parentPort.postMessage({ id: job.id, error: e.message }));
});
