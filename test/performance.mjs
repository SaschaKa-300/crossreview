// Run with node test/performance.mjs. Local fixtures only, no real agent sessions.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function measure(label, run) {
  await run(); // Warm filesystem and JIT caches.
  const times = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    await run();
    times.push(performance.now() - start);
  }
  console.log(times.sort((a, b) => a - b)[2].toFixed(2).padStart(9) + ' ms  ' + label);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crossreview-bench-'));
process.env.AW_HOME = process.env.CODEX_HOME = root;
for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];
process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
let history;
try {
  const { Activity } = await import('../server/activity.js');
  const { buildReviewPrompts } = await import('../server/loop.js');
  const { DEFAULT_CONFIG } = await import('../server/config.js');
  const { matchByCwd } = await import('../server/sessions.js');
  const { History } = await import('../server/history.js');
  console.log(process.platform, process.arch, process.version, '· median of five runs');
  const activity = new Activity(path.join(root, 'inbox.json'), () => {}, {});
  const ids = ['t|codex', 't|claude', 't|agy'];
  for (const id of ids) {
    activity.signal(id, 'start');
    activity.beginReview(id, 'bada55ee');
    activity.signal(id, 'output', '• Ran test\r\n Results from the task.\r\n'.repeat(3200));
  }
  const chunk = '\x1b[2K\r• Working on the API. Searching for issues…\x1b[0m\r\n';
  await measure('Review tracking, three panes × 3,000 small writes', () => {
    for (let i = 0; i < 3000; i++) for (const id of ids) activity.signal(id, 'output', chunk);
  });

  const day = new Date();
  const dir = path.join(root, 'sessions', String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  const line = JSON.stringify({ payload: { cwd: root, prompt: 'metadata test '.repeat(4500) } }) + '\n';
  for (let i = 0; i < 120; i++) fs.writeFileSync(path.join(dir, 'rollout-2026-01-01T00-00-00-' + randomUUID() + '.jsonl'), line);
  const panes = ['1|codex', '2|codex'].map(termId => ({ termId, cwd: root, startedAt: 1 }));
  await measure('Windows session matching, 120 unchanged rollouts', () => matchByCwd(panes));

  const cwd = path.join(root, 'app');
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true });
  git('init', '-q', '-b', 'main', '--template=');
  fs.writeFileSync(path.join(cwd, 'main.txt'), 'welcome\n');
  git('add', 'main.txt');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-qm', 'Initial');
  fs.appendFileSync(path.join(cwd, 'main.txt'), 'updated\n');
  for (let i = 0; i < 120; i++) fs.writeFileSync(path.join(cwd, 'test ' + i + '.js'), 'export const id = ' + i + ';\n');
  const thread = { id: '123', taskId: '123', repo: cwd, root, round: 1, dev: 'claude' };
  await measure('Review preparation, one modified and 120 new files', async () => {
    const result = await buildReviewPrompts(DEFAULT_CONFIG, [{ path: cwd, exists: true }], thread,
      { reviewers: ['codex'], agentCwd: cwd, custom: 'Check', reviewId: 'abcddcba' });
    assert.equal(result.fileCount, 121);
  });
  const diff = fs.readFileSync(path.join(root, '.workbench/123/round-1.diff'), 'utf8');
  assert.equal(diff.match(/^diff --git /gm)?.length, 121);

  history = new History(root, ['codex']);
  if (history.db) {
    fs.mkdirSync(path.join(root, 'transcripts'));
    for (let i = 0; i < 1000; i++) {
      const id = 'thread' + i;
      history.save({ id, repo: '*', title: 'Engineering task ' + i, updatedAt: i });
      const text = ('• Running npm test in a large checkout #' + i + '\n✔ successful. Fixed test, updated file, räumen, docs \n').repeat(530);
      fs.writeFileSync(path.join(root, 'transcripts', id + '--codex.log'), text);
    }
    await measure('Common search, first 40 of 1,000 indexed transcripts', async () => {
      const hits = await history.search({ limit: 40, offset: 0, query: 'npm test' });
      assert.equal(hits.length, 40);
      assert.equal(hits[0].id, 'thread999');
    });
  }
} finally {
  await history?.close();
  fs.rmSync(root, { force: true, recursive: true, maxRetries: 3 });
}
