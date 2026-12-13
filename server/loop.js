import fs from 'node:fs';
import { currentReview } from '../public/review-text.js';
import path from 'node:path';
import { CONFIG_DIR, expandHome } from './config.js';
import { repoStatus, fullDiff, isInside } from './git.js';

const THREADS_PATH = path.join(CONFIG_DIR, 'threads.json');

function newId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const rand = Math.random().toString(36).slice(2, 6);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${rand}`;
}

/**
 * A thread is one piece of work in one repo ("*" = all repos): its own three agent terminals,
 * its own dev / reviewers and its own review rounds. `root` is the folder its agents run in;
 * review files go in `<root>/.workbench/<thread id>/`.
 */
export function newThread({ repo = '*', root, title = '', prev = {} } = {}) {
  const id = newId();
  return {
    id,
    taskId: id,
    repo,
    root,
    title,
    dev: prev.dev || 'claude',
    reviewers: prev.reviewers || ['codex'],
    repos: [],
    round: 1,
    phase: 'implementing', // implementing | reviewing | fixing
    history: [],
    archived: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

/** Kept for tests and older callers: a fresh loop is a fresh thread. */
export function freshLoop(prev = {}, root = prev.root) {
  return newThread({ repo: prev.repo || '*', root, prev });
}

export function loadThreads() {
  try {
    return JSON.parse(fs.readFileSync(THREADS_PATH, 'utf8'));
  } catch {
    return {};
  }
}

export function saveThreads(threads) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const tmp = THREADS_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(threads, null, 2));
  fs.renameSync(tmp, THREADS_PATH);
}

/** Folder where review files and diff snapshots live. Kept out of git via .git/info/exclude. */
export function workDir(cfg, loop) {
  const root = path.resolve(expandHome(loop.root || cfg.workspaceRoot || '~'));
  const dir = path.join(root, '.workbench', loop.taskId);
  fs.mkdirSync(dir, { recursive: true });
  const exclude = path.join(root, '.git', 'info', 'exclude');
  if (fs.existsSync(path.dirname(exclude))) {
    const cur = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
    if (!cur.split(/\r?\n/).includes('.workbench/')) fs.appendFileSync(exclude, (cur.endsWith('\n') || !cur ? '' : '\n') + '.workbench/\n');
  }
  return dir;
}

export function reviewFile(cfg, loop, reviewerId, round = loop.round) {
  return path.join(workDir(cfg, loop), `round-${round}-review-${reviewerId}.md`);
}

/** Show a path the way the agent will understand it: relative to its cwd when inside, else absolute. */
export function displayPath(p, agentCwd) {
  if (agentCwd && isInside(agentCwd, p)) return path.relative(agentCwd, p) || '.';
  return p;
}

export function fill(template, vars) {
  let out = template.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] ?? ''));
  // Drop lines that ended up empty only because an optional variable was blank, and squeeze blank runs.
  out = out.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  return out;
}

export async function collectChanges(repos, loop) {
  const scope = loop.repos?.length ? repos.filter((r) => loop.repos.includes(r.path)) : repos;
  const result = [];
  for (const r of scope) {
    if (!r.exists) continue;
    const st = await repoStatus(r.path).catch(() => null);
    if (st?.isRepo && st.files.length) result.push({ repo: r, status: st });
  }
  return result;
}

export async function buildReviewPrompts(cfg, repos, loop, { reviewers, custom, agentCwd, reviewId }) {
  const changes = await collectChanges(repos, loop);
  const dir = workDir(cfg, loop);
  const devName = cfg.agents.find((a) => a.id === loop.dev)?.name || loop.dev;
  let diffText = '';
  for (const { repo, status } of changes) {
    const d = await fullDiff(repo.path, status).catch(() => '');
    if (d) diffText += `# repo: ${repo.path}\n${d}\n`;
  }
  const diffPath = path.join(dir, `round-${loop.round}.diff`);
  await fs.promises.writeFile(diffPath, diffText);
  const diffLines = diffText.split('\n').length;
  const prompts = {};
  for (const id of reviewers) {
    const cwd = typeof agentCwd === 'function' ? agentCwd(id) : agentCwd;
    const fileLines = [];
    for (const { repo, status } of changes) {
      fileLines.push(`${displayPath(repo.path, cwd)} (branch ${status.branch}):`);
      for (const f of status.files) {
        const abs = path.join(repo.path, f.path);
        const tag = { A: 'added', D: 'deleted', R: 'renamed', '?': 'new' }[f.status] || 'modified';
        fileLines.push(`  - ${displayPath(abs, cwd)} (${tag}${f.add || f.del ? `, +${f.add} -${f.del}` : ''})`);
      }
    }
    const diffVar = !diffText ? '' : diffLines <= (cfg.inlineDiffMaxLines ?? 300)
      ? 'Diff:\n```diff\n' + diffText.trimEnd() + '\n```'
      : `The full diff (${diffLines} lines) is in ${displayPath(diffPath, cwd)}`;
    prompts[id] = fill(cfg.prompts.review, {
      dev: devName, round: loop.round, review_id: reviewId,
      changed_files: fileLines.join('\n') || '(no uncommitted or unpushed changes found in the selected repos)',
      diff: diffVar, diff_file: displayPath(diffPath, cwd),
      review_file: displayPath(path.join(dir, `round-${loop.round}-review-${id}.md`), cwd),
      custom: custom || '',
    });
  }
  return { prompts, fileCount: changes.reduce((n, c) => n + c.status.files.length, 0) };
}

export function reviewStatus(cfg, loop, round = loop.round) {
  const dir = path.join(path.resolve(expandHome(loop.root || cfg.workspaceRoot || '~')), '.workbench', loop.taskId || loop.id);
  const out = {};
  for (const id of new Set([...(loop.reviewers || []), ...cfg.agents.map((a) => a.id)])) {
    if (id === loop.dev) continue;
    const f = path.join(dir, `round-${round}-review-${id}.md`);
    if (fs.existsSync(f)) {
      const st = fs.statSync(f);
      out[id] = { ready: st.size > 0, path: f, size: st.size, mtime: st.mtimeMs };
    } else {
      out[id] = { ready: false, path: f };
    }
  }
  return out;
}

export function buildFeedbackPrompt(cfg, loop, { reviewers, custom, overrides = {} }) {
  const status = currentReview(loop)?.terminalOnly || reviewers.every((id) => Object.hasOwn(overrides, id)) ? {} : reviewStatus(cfg, loop);
  const blocks = [];
  const used = [];
  for (const id of reviewers) {
    const name = cfg.agents.find((a) => a.id === id)?.name || id;
    let text = overrides[id];
    if (!Object.hasOwn(overrides, id) && status[id]?.ready) text = fs.readFileSync(status[id].path, 'utf8');
    if (!text || !text.trim()) continue;
    used.push(name);
    blocks.push(`### Review from ${name}\n\n${text.trim()}`);
  }
  const prompt = fill(cfg.prompts.feedback, {
    round: loop.round,
    reviewers: used.join(', ') || 'none',
    custom: custom || '',
    reviews: blocks.join('\n\n'),
  });
  return { prompt, used, missing: reviewers.filter((id) => !used.includes(cfg.agents.find((a) => a.id === id)?.name || id)) };
}
