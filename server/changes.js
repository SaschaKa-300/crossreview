import fs from 'node:fs';
import { repoStatus } from './git.js';

export function relevantChange(file) {
  if (!file) return true;
  const name = String(file).replaceAll('\\', '/');
  if (name.startsWith('.git/')) {
    return /^\.git\/(?:HEAD|index|packed-refs|info\/exclude|config|refs\/.+)$/.test(name) && !name.endsWith('.lock');
  }
  return !/(^|\/)(?:node_modules|\.workbench|\.venv|__pycache__|\.cache)(?:\/|$)/.test(name);
}

// A single subscription per directory, shared across tabs. Release the watcher
// and its snapshot when the last visible client leaves.
export class Changes {
  constructor(scan = repoStatus, watch = fs.watch) {
    this.scan = scan;
    this.watch = watch;
    this.entries = new Map();
    this.pending = new Set();
    this.running = 0;
  }

  subscribe(client, repos, force = false) {
    const paths = new Set(repos.map((r) => r.path));
    for (const [dir, entry] of this.entries) {
      if (paths.has(dir) || !entry.clients.delete(client) || entry.clients.size) continue;
      clearTimeout(entry.timer);
      clearInterval(entry.fallback);
      entry.watcher?.close();
      this.pending.delete(entry);
      this.entries.delete(dir);
    }
    for (const repo of repos) {
      let entry = this.entries.get(repo.path);
      if (!entry) {
        entry = { repo, clients: new Set(), last: 0 };
        this.entries.set(repo.path, entry);
        this.observe(entry);
      }
      entry.repo = repo;
      // A refresh of an existing subscription already has the last snapshot.
      // Re-sending it can replace the Changes row the user just began dragging.
      if (entry.snapshot && (!force || !entry.clients.has(client))) client.send(entry.snapshot);
      entry.clients.add(client);
      if ((!entry.snapshot && !entry.busy) || force) this.queue(entry);
    }
  }

  observe(entry) {
    const recursive = ['win32', 'darwin'].includes(process.platform);
    const fallback = (delay) => {
      clearInterval(entry.fallback);
      entry.fallback = setInterval(() => this.queue(entry), delay);
      entry.fallback.unref();
    };
    try {
      // Avoid Node's per-subdirectory recursive walker on Linux.
      entry.watcher = this.watch(entry.repo.path, { recursive, persistent: false }, (_, file) => {
        if (!relevantChange(file) || entry.timer) return;
        // Coalesce save bursts. Keep a minimum gap between scans under sustained writes.
        const delay = Math.max(450, entry.last + 2500 - Date.now());
        entry.timer = setTimeout(() => { entry.timer = null; this.queue(entry); }, delay);
      });
      entry.watcher.on('error', () => {
        entry.watcher.close();
        if (entry.clients.size) fallback(30000);
      });
      // Reconcile missed notifications, linked worktrees and ignored directories.
      fallback(recursive ? 180000 : 30000);
    } catch { fallback(30000); }
  }

  queue(entry) {
    if (!entry.clients.size) return;
    if (entry.busy) { entry.dirty = true; return; }
    this.pending.add(entry);
    this.pump();
  }

  pump() {
    while (this.running < 2 && this.pending.size) {
      const entry = this.pending.values().next().value;
      this.pending.delete(entry);
      this.running++;
      entry.busy = true;
      entry.last = Date.now();
      this.refresh(entry).finally(() => {
        this.running--;
        entry.busy = false;
        if (entry.dirty) { entry.dirty = false; this.queue(entry); }
        this.pump();
      });
    }
  }

  async refresh(entry) {
    const { path, exists } = entry.repo;
    let status;
    try {
      status = exists ? await this.scan(path) : { error: 'Folder not found' };
    } catch (e) { status = { error: e.message }; }
    const snapshot = JSON.stringify({ type: 'changes', path, status });
    if (entry.snapshot === snapshot) return;
    entry.snapshot = snapshot;
    for (const client of entry.clients) if (client.readyState === 1) client.send(snapshot);
  }
}
