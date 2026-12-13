import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-home-'));
process.env.AW_HOME = home;
const { fill, displayPath, buildReviewPrompts, buildFeedbackPrompt, freshLoop, reviewFile } = await import('../server/loop.js');
const { repoStatus, fileDiff } = await import('../server/git.js');
const { DEFAULT_CONFIG } = await import('../server/config.js');

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-ws-'));
  const repo = path.join(root, 'app');
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync('git', a, { cwd: repo });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(repo, 'old name.txt'), 'x\n'.repeat(20));
  git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'n1\nn2\n');
  git('mv', 'old name.txt', 'new name.txt');
  return { root, repo };
}

test('fill drops blank optional lines and squeezes gaps', () => {
  assert.equal(fill('a {{x}}\n{{custom}}\n\n\n\nb', { x: 1, custom: '' }), 'a 1\n\nb');
});

test('displayPath is relative inside the agent cwd, absolute outside', () => {
  assert.equal(displayPath(path.resolve('/w/app/x.js'), path.resolve('/w')), path.join('app', 'x.js'));
  assert.equal(displayPath(path.resolve('/other/x.js'), path.resolve('/w')), path.resolve('/other/x.js'));
});

test('repoStatus reports modified, renamed (with spaces) and untracked files', async () => {
  const { repo } = makeRepo();
  const st = await repoStatus(repo);
  const by = Object.fromEntries(st.files.map((f) => [f.path, f]));
  assert.equal(by['a.txt'].status, 'M');
  assert.equal(by['a.txt'].add, 1);
  assert.equal(by['new name.txt'].status, 'R');
  assert.equal(by['new.txt'].status, '?');
  assert.equal(by['new.txt'].add, 2);
  assert.match(await fileDiff(repo, 'new.txt'), /\+n2/);
  assert.match(await fileDiff(repo, 'a.txt'), /-one\n\+two/);
});

test('review and feedback prompts', async () => {
  const { root, repo } = makeRepo();
  const cfg = { ...DEFAULT_CONFIG, workspaceRoot: root };
  const loop = freshLoop();
  loop.dev = 'claude';
  loop.reviewers = ['codex', 'agy'];
  const repos = [{ name: 'app', path: repo, exists: true }];
  const { prompts, fileCount } = await buildReviewPrompts(cfg, repos, loop, { reviewers: ['codex'], custom: 'Focus on X.', agentCwd: root });
  assert.equal(fileCount, 3);
  assert.match(prompts.codex, /app[\\/]a\.txt \(modified, \+1 -1\)/);
  assert.match(prompts.codex, /```diff/);
  assert.match(prompts.codex, /Focus on X\./);
  assert.match(prompts.codex, /\.workbench[\\/].+[\\/]round-1-review-codex\.md/);

  fs.writeFileSync(reviewFile(cfg, loop, 'codex'), '1. a.txt is wrong\n');
  const fb = buildFeedbackPrompt(cfg, loop, { reviewers: ['codex', 'agy'], custom: '', overrides: { agy: 'agy says fine' } });
  assert.deepEqual(fb.used, ['Codex', 'Antigravity']);
  assert.match(fb.prompt, /### Review from Codex\n\n1\. a\.txt is wrong/);
  assert.match(fb.prompt, /### Review from Antigravity\n\nagy says fine/);
  // review folder is excluded from git when workspace root is itself a repo
  assert.ok(!fs.existsSync(path.join(root, '.git')) || fs.readFileSync(path.join(root, '.git/info/exclude'), 'utf8').includes('.workbench/'));
});

test('usage: codex rollout and claude status line files', async () => {
  const { usageFor } = await import('../server/usage.js');
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-codex-'));
  const dir = path.join(codexHome, 'sessions/2026/12/11');
  fs.mkdirSync(dir, { recursive: true });
  const future = Math.floor(Date.now() / 1000) + 3600;
  fs.writeFileSync(path.join(dir, 'rollout-a.jsonl'), JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 30, window_minutes: 300, resets_at: future }, secondary: { used_percent: 90, window_minutes: 10080, resets_at: future } } } }) + '\n');
  process.env.CODEX_HOME = codexHome;
  const u = usageFor([{ id: 'codex', name: 'Codex', command: 'codex' }, { id: 'agy', name: 'Antigravity', command: 'agy' }]);
  assert.deepEqual(u.codex.windows.map((w) => [w.label, w.leftPct]), [['5h', 70], ['week', 10]]);
  assert.equal(u.agy.available, false);
});

test('resume commands per agent', async () => {
  const { resumeCommand, writePaneSession } = await import('../server/sessions.js');
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-claude-'));
  process.env.CLAUDE_CONFIG_DIR = fakeHome;
  const first = resumeCommand({ command: 'claude' }, 't1|claude');
  const id = first.command.match(/--session-id (\S+)/)[1];
  assert.equal(first.resumed, false);
  // Once the conversation file exists, the same pane resumes it.
  fs.mkdirSync(path.join(fakeHome, 'projects/-tmp-x'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, `projects/-tmp-x/${id}.jsonl`), '{}\n');
  assert.equal(resumeCommand({ command: 'claude' }, 't1|claude').command, `claude --resume ${id}`);

  const rollout = path.join(fakeHome, 'rollout.jsonl');
  fs.writeFileSync(rollout, '{}');
  writePaneSession('t1|codex', { codex: 'abc-123', codexFile: rollout });
  assert.equal(resumeCommand({ command: 'codex --full-auto' }, 't1|codex').command, 'codex resume abc-123 --full-auto');

  writePaneSession('t1|agy', { used: true });
  assert.equal(resumeCommand({ command: 'agy' }, 't1|agy', { threadId: 't1', lastThread: 't1' }).command, 'agy --continue');
  assert.equal(resumeCommand({ command: 'agy' }, 't1|agy', { threadId: 't1', lastThread: 't2' }).command, 'agy');
  writePaneSession('t1|copilot', { used: true });
  assert.equal(resumeCommand({ command: 'copilot', continueArgs: '--continue' }, 't1|copilot', { threadId: 't1', lastThread: 't1' }).command, 'copilot --continue');
  assert.equal(resumeCommand({ command: 'aider' }, 't1|aider', { threadId: 't1', lastThread: 't1' }).command, 'aider');
});

test('thread titles from a headless run', async () => {
  const { cleanTitle, looksLikeError } = await import('../server/naming.js');
  assert.equal(cleanTitle('Title: "Add request logging middleware."'), 'Add request logging middleware');
  assert.equal(cleanTitle('thinking\nFix flaky auth test\n'), 'Fix flaky auth test');
  assert.ok(looksLikeError('Not logged in · Please run /login'));
  assert.ok(!looksLikeError('Add request logging'));
});

test('Windows CLI paths retain spaces, arguments and agent identity through resume', async () => {
  const { splitCommand } = await import('../server/command.js');
  const { kindOf } = await import('../server/usage.js');
  const { resumeCommand, writePaneSession } = await import('../server/sessions.js');
  const file = String.raw`C:\Program Files\O'Brien\Codex.CMD`;
  const flags = ' --model "my model"';
  const command = `"${file}"${flags}`;
  assert.deepEqual(splitCommand(command), { token: `"${file}"`, program: file, rest: flags });
  assert.equal(splitCommand(file + flags).program, file);
  assert.equal(splitCommand(String.raw`'C:\O''Brien\agent.exe' -v`).program, String.raw`C:\O'Brien\agent.exe`);
  assert.equal(kindOf(command), 'codex');
  assert.equal(kindOf(String.raw`'C:\User Tools\Claude.exe' --debug`), 'claude');
  assert.equal(kindOf('agy.cmd'), 'agy');
  assert.equal(kindOf('node codex.js'), 'other');
  const rollout = path.join(home, 'sample.jsonl');
  fs.writeFileSync(rollout, '{}');
  writePaneSession('win|codex', { codex: 'abc-123', codexFile: rollout });
  assert.equal(resumeCommand({ command }, 'win|codex').command, `"${file}" resume abc-123${flags}`);
});

test('folder picker preserves drive roots and Unicode, including multiple selections', async () => {
  const { split } = await import('../server/picker.js');
  assert.deepEqual(split('C:\\\r\nD:\\My projects\\München\\\r\n\\\\host\\share\\app\r\n'), [
    'C:\\', 'D:\\My projects\\München', '\\\\host\\share\\app',
  ]);
  assert.deepEqual(split('/\n/tmp/one/\n'), ['/', '/tmp/one']);
  assert.deepEqual(split(''), []);
});

test('Windows session matching handles large metadata, path variants and competing panes', async () => {
  const { matchByCwd, readPaneSession } = await import('../server/sessions.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-sessions-'));
  const d = new Date();
  const dir = path.join(root, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = root;
  try {
    const pane = { termId: 'w1|codex', cwd: 'C:/Projects/App', startedAt: Date.now() };
    const second = { ...pane, termId: 'w2|codex' };
    const add = (id) => fs.writeFileSync(path.join(dir, `rollout-2026-03-03T13-22-10-${id}.jsonl`),
      JSON.stringify({ payload: { cwd: String.raw`\\?\c:\projects\app`, prompt: 'a'.repeat(50000) } }) + '\n{}\n');
    const one = '01000000-0000-0000-0000-000000000001';
    const two = '01000000-0000-0000-0000-000000000002';
    add(one);
    matchByCwd([pane, second]);
    assert.equal(readPaneSession(pane.termId), null);
    matchByCwd([pane]);
    assert.equal(readPaneSession(pane.termId).codex, one);
    add(two);
    matchByCwd([pane, second]);
    assert.equal(readPaneSession(pane.termId).codex, one);
    assert.equal(readPaneSession(second.termId).codex, two);
  } finally {
    if (old === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = old;
  }
});

test('inbox survives reload, recognizes split prompts and deduplicates reviews', async () => {
  const { Activity } = await import('../server/activity.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-activity-'));
  const file = path.join(root, 'inbox.json');
  const thread = { root, repo: root, round: 1, title: 'Search', phase: 'implementing', reviewers: ['codex'] };
  const make = () => new Activity(file, () => {}, { t: thread });
  const a = make(), id = 't|codex';
  a.signal(id, 'start');
  a.signal(id, 'input', '\r', 0);
  assert.equal(a.snapshot().states[id], 'working');
  a.tick(6000);
  assert.equal(a.snapshot().states[id], 'ready');
  a.signal(id, 'output', '\x1b[34mDo you want to ');
  a.signal(id, 'output', 'proceed?\x1b[0m');
  a.signal(id, 'output', ' [y/n]');
  assert.equal(a.events.length, 1);
  assert.equal(a.events[0].kind, 'waiting');
  a.read('all');
  a.signal(id, 'input', '\r');
  thread.phase = 'reviewing';
  a.tick();
  assert.equal(a.snapshot().states[id], 'reviewing');
  const dir = path.join(root, '.workbench', 't');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'round-1-review-codex.md'), 'Done');
  a.tick();
  assert.equal(a.events[0].kind, 'reviewed');
  const restored = make();
  restored.signal(id, 'start');
  restored.tick();
  assert.equal(restored.events.length, 2);
  assert.ok(restored.events[1].read);
  restored.signal(id, 'stop');
  restored.removeThread('t');
  assert.equal(make().events.length, 0);
});

test('file previews format Markdown and select HTML by extension', async () => {
  const { preview } = await import('../server/preview.js');
  const md = preview('Review.MD', '# Results\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n- [x] **done**\n\n```js\nx < y\n```');
  assert.match(md.body, /<h1>Results<\/h1>/);
  assert.match(md.body, /<table>/);
  assert.match(md.body, /<strong>done/);
  assert.match(md.body, /x &lt; y/);
  assert.deepEqual(preview('demo.html', '<p>Hello</p>'), { markdown: false, body: '<p>Hello</p>' });
  assert.equal(preview('foo.js', 'hello'), null);
});
