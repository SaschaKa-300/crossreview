import { execFile } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

// Recount only files whose size or timestamps changed. Cache numbers, never file contents.
const counts = new Map();
async function countLines(file) {
  try {
    const st = await fs.promises.lstat(file);
    if (!st.isFile() || st.size > 1024 * 1024) return 0;
    const key = [st.size, st.mtimeMs, st.ctimeMs, st.ino].join('/');
    const cached = counts.get(file);
    if (cached?.key === key) return cached.lines;
    const buf = await fs.promises.readFile(file);
    let lines = 0;
    if (!buf.subarray(0, 8000).includes(0)) {
      for (const byte of buf) if (byte === 10) lines++;
      if (buf.length && buf.at(-1) !== 10) lines++;
    }
    if (counts.size >= 10000) counts.delete(counts.keys().next().value);
    counts.set(file, { key, lines });
    return lines;
  } catch { return 0; }
}

// Share the subprocess budget between status, previews and review requests.
const waiting = [];
let active = 0;
async function git(cwd, args, options) {
  if (active >= 3) await new Promise((start) => waiting.push(start));
  else active++;
  try { return await runGit(cwd, args, options); }
  finally {
    if (waiting.length) waiting.shift()();
    else active--;
  }
}

function runGit(cwd, args, { allowFail = false, maxBuffer = 64 * 1024 * 1024, env } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer, windowsHide: true, env: { ...process.env, ...env, GIT_OPTIONAL_LOCKS: '0' } }, (err, stdout, stderr) => {
      if (err && !allowFail) return reject(new Error(stderr || err.message));
      resolve(stdout);
    });
  });
}

/**
 * The diff base is "what has not been pushed yet": the merge-base with the upstream branch
 * (or origin's default branch for a new branch), falling back to HEAD. So the list covers both
 * uncommitted edits and commits the agent made but nobody pushed.
 */
export async function diffBase(cwd) {
  for (const ref of ['@{u}', 'origin/HEAD']) {
    const mb = (await git(cwd, ['merge-base', 'HEAD', ref], { allowFail: true })).trim();
    if (mb) return { sha: mb, label: ref === '@{u}' ? 'upstream' : 'origin/HEAD' };
  }
  const head = (await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true })).trim();
  if (head) return { sha: head, label: 'HEAD' };
  // Fresh repo without commits: diff against the empty tree.
  return { sha: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', label: 'empty' };
}

const scans = new Map();
export function repoStatus(cwd) {
  if (!scans.has(cwd)) scans.set(cwd, scanRepo(cwd).finally(() => scans.delete(cwd)));
  return scans.get(cwd);
}

async function scanRepo(cwd) {
  const isRepo = (await git(cwd, ['rev-parse', '--is-inside-work-tree'], { allowFail: true })).trim() === 'true';
  if (!isRepo) return { isRepo: false, files: [] };

  const base = await diffBase(cwd);
  const [branch, aheadBehind, diff, untracked] = await Promise.all([
    git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true }),
    git(cwd, ['rev-list', '--left-right', '--count', '@{u}...HEAD'], { allowFail: true }),
    git(cwd, ['diff', '--raw', '--numstat', '-z', '-M', base.sha, '--']),
    git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);

  const files = new Map();
  // --raw -z gives status and names first, then --numstat -z gives the counts.
  const parts = diff.split('\0');
  let i = 0;
  while (parts[i]?.startsWith(':')) {
    const code = parts[i++].split(' ').at(-1)[0];
    const name = parts[i++];
    if (code === 'R' || code === 'C') {
      const to = parts[i++];
      files.set(to, { path: to, from: name, status: 'R', add: 0, del: 0 });
    } else files.set(name, { path: name, status: code, add: 0, del: 0 });
  }
  for (; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec) continue;
    const m = rec.match(/^(-|\d+)\t(-|\d+)\t(.*)$/s);
    if (!m) continue;
    let p = m[3];
    if (p === '') { i += 2; p = parts[i]; }
    const f = files.get(p);
    if (f) {
      f.add = m[1] === '-' ? 0 : Number(m[1]);
      f.del = m[2] === '-' ? 0 : Number(m[2]);
      f.binary = m[1] === '-';
    }
  }
  const paths = untracked.split('\0').filter((p) => p && !files.has(p));
  for (let start = 0; start < paths.length; start += 6) {
    await Promise.all(paths.slice(start, start + 6).map(async (p) => {
      files.set(p, { path: p, status: '?', add: await countLines(path.join(cwd, p)), del: 0 });
    }));
  }

  let ahead = 0, behind = 0;
  const ab = aheadBehind.trim().split(/\s+/);
  if (ab.length === 2) { behind = Number(ab[0]) || 0; ahead = Number(ab[1]) || 0; }

  return {
    isRepo: true,
    branch: branch.trim(),
    base: base.label,
    baseSha: base.sha,
    ahead,
    behind,
    files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
  };
}

async function untrackedDiff(cwd, rel) {
  // `git diff --no-index` exits 1 when files differ, so allow failure.
  return git(cwd, ['diff', '--no-index', '--', '/dev/null', rel], { allowFail: true });
}

// Ask Git to diff all new paths together. Intent-to-add needs an index and
// an empty blob, so isolate both in a private directory outside the repo.
async function newFilesDiff(cwd, files) {
  if (files.length >= 3 && !files.some((f) => f.endsWith('/'))) {
    let dir;
    try {
      dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'crossreview-diff-'));
      const env = { GIT_INDEX_FILE: path.join(dir, 'index'), GIT_OBJECT_DIRECTORY: dir };
      const paths = path.join(dir, 'paths');
      await fs.promises.writeFile(paths, files.join('\0') + '\0');
      const flags = ['--literal-pathspecs', '-c', 'core.hooksPath=' + dir, '-c', 'core.splitIndex=false', '-c', 'core.fsmonitor=false'];
      await git(cwd, [...flags, 'add', '--intent-to-add', '--pathspec-file-nul', '--pathspec-from-file=' + paths], { env });
      return await git(cwd, [...flags, 'diff', '--ita-invisible-in-index', '--'], { env });
    } catch { /* Older Git, disappearing paths or large output: retry individually. */ }
    finally { if (dir) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}); }
  }
  let out = '';
  for (const rel of files) out += await untrackedDiff(cwd, rel);
  return out;
}

export async function fileDiff(cwd, rel) {
  const base = await diffBase(cwd);
  const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard', '--', rel], { allowFail: true })).trim();
  if (untracked) return untrackedDiff(cwd, rel);
  return git(cwd, ['diff', '-M', base.sha, '--', rel], { allowFail: true });
}

/** Full diff of everything not yet pushed, including untracked files. */
export async function fullDiff(cwd, status) {
  const sha = status?.baseSha || (await diffBase(cwd)).sha;
  const out = await git(cwd, ['diff', '-M', sha, '--']);
  const untracked = status ? status.files.filter((f) => f.status === '?').map((f) => f.path) : (await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
  return out + await newFilesDiff(cwd, untracked);
}

export function isInside(root, p) {
  const rel = path.relative(root, p);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}
