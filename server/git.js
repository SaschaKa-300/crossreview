import { execFile } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';

function countLines(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 1024 * 1024) return 0;
    const buf = fs.readFileSync(file);
    if (buf.subarray(0, 8000).includes(0)) return 0;
    let n = 0;
    for (const b of buf) if (b === 10) n++;
    return n + (buf.length && buf[buf.length - 1] !== 10 ? 1 : 0);
  } catch {
    return 0;
  }
}

function git(cwd, args, { allowFail = false, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, (err, stdout, stderr) => {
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

export async function repoStatus(cwd) {
  const isRepo = (await git(cwd, ['rev-parse', '--is-inside-work-tree'], { allowFail: true })).trim() === 'true';
  if (!isRepo) return { isRepo: false, files: [] };

  const base = await diffBase(cwd);
  const [branch, aheadBehind, nameStatus, numstat, untracked] = await Promise.all([
    git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true }),
    git(cwd, ['rev-list', '--left-right', '--count', '@{u}...HEAD'], { allowFail: true }),
    git(cwd, ['diff', '--name-status', '-z', '-M', base.sha]),
    git(cwd, ['diff', '--numstat', '-z', '-M', base.sha]),
    git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);

  const files = new Map();
  const ns = nameStatus.split('\0').filter((x) => x !== '');
  for (let i = 0; i < ns.length; ) {
    const code = ns[i++];
    if (code.startsWith('R') || code.startsWith('C')) {
      const from = ns[i++];
      const to = ns[i++];
      files.set(to, { path: to, from, status: 'R', add: 0, del: 0 });
    } else {
      const p = ns[i++];
      files.set(p, { path: p, status: code[0], add: 0, del: 0 });
    }
  }
  // numstat -z: "add\tdel\tpath\0" or for renames "add\tdel\t\0from\0to\0"
  const parts = numstat.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec) continue;
    const m = rec.match(/^(-|\d+)\t(-|\d+)\t(.*)$/);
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
  for (const p of untracked.split('\0').filter(Boolean)) {
    if (!files.has(p)) files.set(p, { path: p, status: '?', add: countLines(path.join(cwd, p)), del: 0 });
  }

  let ahead = 0, behind = 0;
  const ab = aheadBehind.trim().split(/\s+/);
  if (ab.length === 2) { behind = Number(ab[0]) || 0; ahead = Number(ab[1]) || 0; }

  return {
    isRepo: true,
    branch: branch.trim(),
    base: base.label,
    ahead,
    behind,
    files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
  };
}

async function untrackedDiff(cwd, rel) {
  // `git diff --no-index` exits 1 when files differ, so allow failure.
  return git(cwd, ['diff', '--no-index', '--', '/dev/null', rel], { allowFail: true });
}

export async function fileDiff(cwd, rel) {
  const base = await diffBase(cwd);
  const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard', '--', rel], { allowFail: true })).trim();
  if (untracked) return untrackedDiff(cwd, rel);
  return git(cwd, ['diff', '-M', base.sha, '--', rel], { allowFail: true });
}

/** Full diff of everything not yet pushed, including untracked files. */
export async function fullDiff(cwd) {
  const base = await diffBase(cwd);
  let out = await git(cwd, ['diff', '-M', base.sha]);
  const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
  for (const rel of untracked) out += await untrackedDiff(cwd, rel);
  return out;
}

export function isInside(root, p) {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
