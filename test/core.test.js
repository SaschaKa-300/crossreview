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

test('workspace paths distinguish parent traversal from names beginning with two dots', async () => {
  const { isInside } = await import('../server/git.js');
  const root = path.join(home, 'project');
  assert.ok(isInside(root, root));
  assert.ok(isInside(root, path.join(root, '..notes', 'todo.md')));
  assert.ok(!isInside(root, home));
  assert.ok(!isInside(root, path.join(home, 'project-other')));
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

test('batch review diff preserves new files and leaves the real index and ignored files alone', async () => {
  const { fullDiff } = await import('../server/git.js');
  const { repo } = makeRepo();
  const index = path.join(repo, '.git', 'index');
  fs.writeFileSync(path.join(repo, '.git/info/exclude'), 'ignored.txt\n');
  for (const [file, text] of [
    ['new [1].txt', 'literal brackets\n'], ['-option.txt', 'leading dash'],
    ['empty.txt', ''], ['binary.dat', Buffer.from([0, 1, 2])], ['ignored.txt', 'ignored content'],
  ]) fs.writeFileSync(path.join(repo, file), text);
  const before = fs.readFileSync(index);
  const diff = await fullDiff(repo, await repoStatus(repo));
  assert.match(diff, /\+literal brackets/);
  assert.match(diff, /\+leading dash/);
  assert.match(diff, /empty\.txt\nnew file mode/);
  assert.match(diff, /Binary files .*binary\.dat differ/);
  assert.match(diff, /\+n1\n\+n2/);
  assert.match(diff, /rename to new name.txt/);
  assert.doesNotMatch(diff, /ignored/);
  assert.deepEqual(fs.readFileSync(index), before);
});

test('review and feedback prompts', async () => {
  const { root, repo } = makeRepo();
  const cfg = { ...DEFAULT_CONFIG, workspaceRoot: root };
  const loop = freshLoop();
  loop.dev = 'claude';
  loop.reviewers = ['codex', 'agy'];
  const repos = [{ name: 'app', path: repo, exists: true }];
  const { prompts, fileCount } = await buildReviewPrompts(cfg, repos, loop, { reviewers: ['codex'], custom: 'Focus on X.', agentCwd: root, reviewId: '0123abcd' });
  assert.equal(fileCount, 3);
  assert.match(prompts.codex, /app[\\/]a\.txt \(modified, \+1 -1\)/);
  assert.match(prompts.codex, /```diff/);
  assert.match(prompts.codex, /Focus on X\./);
  assert.match(prompts.codex, /End review 0123abcd/);
  assert.doesNotMatch(prompts.codex, /round-1-review-codex\.md/);
  const preview = async review => (await buildReviewPrompts({ ...cfg, prompts: { review } }, repos, loop,
    { reviewers: ['codex'], agentCwd: root, reviewId: '0123abcd' })).prompts.codex;
  assert.match(await preview('Please review this branch.'), /^Please review this branch\.\n\n.*"Review 0123abcd".*"End review 0123abcd"/);
  assert.equal(await preview('Review {{review_id}}'), 'Review 0123abcd');
  assert.doesNotMatch(await preview('Save to {{review_file}}'), /0123abcd/);

  fs.writeFileSync(reviewFile(cfg, loop, 'codex'), '1. a.txt is wrong\n');
  const fb = buildFeedbackPrompt(cfg, loop, { reviewers: ['codex', 'agy'], custom: '', overrides: { agy: 'agy says fine' } });
  assert.deepEqual(fb.used, ['Codex', 'Antigravity']);
  assert.match(fb.prompt, /### Review from Codex\n\n1\. a\.txt is wrong/);
  assert.match(fb.prompt, /### Review from Antigravity\n\nagy says fine/);
  for (const feedback of ['', 'Address the findings.']) {
    const custom = { ...cfg, prompts: { ...cfg.prompts, feedback } };
    const { prompt } = buildFeedbackPrompt(custom, loop, { reviewers: ['agy'], overrides: { agy: 'One.\n\nTwo.' } });
    assert.ok(prompt.includes('One.\n\nTwo.'));
  }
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
  const u = await usageFor([{ id: 'codex', name: 'Codex', command: 'codex' }, { id: 'agy', name: 'Antigravity', command: 'agy' }], false);
  assert.deepEqual(u.codex.windows.map((w) => [w.label, w.leftPct]), [['5h', 70], ['week', 10]]);
  assert.equal(u.agy.available, false);
});

test('Antigravity reports only Gemini, including exhausted and partially available limits', async () => {
  const { parseAgyUsage } = await import('../server/usage.js');
  const thirdParty = { name: 'Claude and GPT models', buckets: [
    { id: '3p-5h', window: '5h', remaining_fraction: 1 },
    { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.97 },
  ] };
  const parse = (...buckets) => parseAgyUsage({ command: { data: { groups: [thirdParty, { name: 'Gemini Models', buckets }] } } });
  const weekly = { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0 };
  const blocked = parse(weekly, { id: 'gemini-5h', window: '5h', remaining_fraction: 1, disabled: true });
  assert.deepEqual(blocked.windows.map(w => [w.label, w.leftPct]), [['5h', 0], ['week', 0]]);
  assert.equal(parse().available, false);
  assert.equal(parse({ window: '5h', remaining_fraction: null }).available, false);
  assert.equal(parseAgyUsage({}).available, false);
  assert.deepEqual(parse(weekly).windows.map(w => w.label), ['week']);
});

test('Antigravity runs a single isolated usage command across concurrent panes and refreshes', async () => {
  const { usageFor } = await import('../server/usage.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy with spaces '));
  const win = process.platform === 'win32';
  const program = path.join(dir, win ? 'agy.cmd' : 'agy');
  const calls = path.join(dir, 'calls');
  fs.writeFileSync(program, win
    ? '@echo off\r\n>>"%~dp0calls" echo %* %AGY_CLI_DISABLE_AUTO_UPDATE%\r\ntype "%~dp0usage.json"\r\n'
    : '#!/bin/sh\ncd "$(dirname "$0")"\necho "$@" >> calls\ncat usage.json\n', { mode: 0o755 });
  const reset = Date.now() + 3600000;
  const groups = [{ name: 'Gemini Models', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.72 },
    { id: 'gemini-5h', window: '5h', remaining_fraction: 0.25, reset_time: new Date(reset).toISOString() },
  ] }];
  fs.writeFileSync(path.join(dir, 'usage.json'), JSON.stringify({ command: { name: 'usage', data: { groups } } }));
  const agents = [{ id: 'a', command: `"${program}" --continue` }, { id: 'b', command: `"${program}" --model example` }];
  assert.equal((await usageFor(agents, false)).a.available, false);
  assert.equal(fs.existsSync(calls), false);
  const [first, second] = await Promise.all([usageFor(agents), usageFor(agents)]);
  assert.deepEqual(first.a.windows.map(w => [w.label, w.leftPct, w.resetsAt]), [['5h', 25, reset], ['week', 72, null]]);
  assert.deepEqual(first.a, second.b);
  assert.deepEqual((await usageFor(agents)).b, first.a);
  assert.equal(fs.readFileSync(calls, 'utf8').trim(), win ? 'usage --json true' : 'usage --json');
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

test('Antigravity names stay local, including Windows shims and explicit title commands', async () => {
  const { nameThread } = await import('../server/naming.js');
  for (const command of ['agy', 'agy.cmd', '"C:\\Program Files\\AGY.EXE" --model example', 'antigravity']) {
    const agent = { command, get nameCommand() { assert.fail('must not launch a title command'); } };
    const context = '\n  ## Fix the login bug.\r\nMore context for the agent';
    assert.equal(await nameThread({ agent, context }), 'Fix the login bug');
    assert.equal(await nameThread({ agent, context: 'one two three four five six seven eight nine' }), 'one two three four five six seven eight');
    assert.equal(await nameThread({ agent, context: '🧪'.repeat(100) }), '🧪'.repeat(64));
  }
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
    const file = path.join(dir, `rollout-2026-03-03T13-22-10-${one}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ payload: { cwd: 'C:/Projects/Other' } }) + '\n');
    matchByCwd([pane]);
    assert.equal(readPaneSession(pane.termId), null);
    add(one);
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

test('Codex scans across midnight without guessing between two matching days', async () => {
  const { matchByCwd, readPaneSession } = await import('../server/sessions.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-midnight-'));
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = root;
  try {
    const now = new Date(2025, 0, 1, 0, 0, 5);
    const pane = { termId: 'midnight|codex', cwd: root, startedAt: now.getTime() - 15000 };
    const add = (day, id) => {
      const dir = path.join(root, 'sessions', day);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'rollout-2024-12-31T23-59-58-' + id + '.jsonl'), JSON.stringify({ payload: { cwd: root } }));
    };
    const id = '02000000-0000-0000-0000-000000000001';
    add('2024/12/31', id);
    matchByCwd([pane], now);
    assert.equal(readPaneSession(pane.termId).codex, id);
    add('2025/01/01', '02000000-0000-0000-0000-000000000002');
    const other = { termId: 'ambiguous|codex', cwd: root, startedAt: pane.startedAt };
    matchByCwd([other], now);
    assert.equal(readPaneSession(other.termId), null);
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
  a.signal(id, 'output', 'The CLI printed “Do you want to proceed?” and `(y/n)`.\n');
  assert.equal(a.events.length, 0);
  // The opening quote drops out of the 40-character overlap first.
  a.signal(id, 'output', 'x'.repeat(32));
  a.signal(id, 'output', '.');
  assert.equal(a.events.length, 0);
  a.signal(id, 'output', '\x1b[34mDo you want to');
  a.signal(id, 'output', ' ');
  a.signal(id, 'output', 'proceed?\x1b[0m');
  assert.equal(a.events.length, 1);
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
  assert.equal(restored.events.length, 1);
  assert.equal(restored.events[0].kind, 'reviewed');
  restored.signal(id, 'stop');
  restored.removeThread('t');
  assert.equal(make().events.length, 0);
});

test('thread activity follows all agents, including background reviews, waits and interruptions', async () => {
  const { Activity } = await import('../server/activity.js');
  const { attention } = await import('../public/attention.js');
  const agents = [{ id: 'dev', name: 'Claude Code' }, { id: 'check', name: 'Codex' }];
  const dot = {
    classList: { toggle(key, on) { dot[key] = on; } },
    setAttribute(k, v) { this[k] = v; }, removeAttribute(k) { delete this[k]; },
  };
  const tab = { el: {}, hint: 'First task' };
  const S = { agents, thread: 'other', threadTabs: new Map([['t', tab]]) };
  const inbox = attention({ S, $: (sel) => sel === '.cdot' ? dot : {} });
  const thread = { id: 't', phase: 'reviewing', reviewers: ['check'], round: 1,
    history: [{ kind: 'review', round: 1, at: 1, reviewId: '1234abcd', terminalOnly: true }] };
  const a = new Activity(path.join(home, 'tab-inbox.json'), msg => {
    if (msg.type === 'activity') inbox.receive(msg);
  }, { t: thread });
  const dev = 't|dev', check = 't|check';
  a.signal(dev, 'start');
  a.signal(check, 'start');
  a.beginReview(check, '1234abcd');
  a.tick();
  assert.equal(dot.live, false);
  a.signal(dev, 'input', '\r');
  a.signal(check, 'input', '\r');
  assert.equal(dot.live, true);
  assert.equal(dot['aria-label'], 'Claude Code working · Codex reviewing');
  assert.equal(inbox.busy('other'), false);
  a.signal(dev, 'output', 'Do you want to proceed?');
  assert.equal(dot.live, true);
  assert.equal(tab.el.title, 'Codex reviewing\nFirst task');
  a.signal(check, 'input', '\x03');
  a.tick();
  assert.equal(dot.live, false);
  assert.equal(tab.el.title, tab.hint);
  a.signal(dev, 'input', 'y');
  assert.equal(dot.live, true);
  a.signal(dev, 'stop');
  assert.equal(dot.live, false);
  a.signal(check, 'input', '\r');
  a.signal(check, 'output', 'Review 1234abcd\r\nDone\r\nEnd review 1234abcd\r\n');
  assert.equal(dot.live, false);
  assert.equal(dot['aria-label'], undefined);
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

test('extract the whole final reply and exclude the prompt, tools, stale rounds and footer', async () => {
  const { finalReply, markedReview } = await import('../public/review-text.js');
  const body = '1. Keep the token.\n\n2. Fix the route.\n\nMore detail\non a separate line.';
  const prompt = 'Start with "Review abcd1234" and finish with "End review abcd1234".';
  const echo = 'Review 00000000\nOld\nEnd review 00000000\n' + prompt;
  assert.equal(markedReview(echo, 'abcd1234'), '');
  assert.equal(markedReview(`${echo}\n• Ran git status\n  └ clean\n• Review abcd1234\n${body}\nEnd review abcd1234\n› Ask Codex`, 'abcd1234'), body);
  assert.equal(finalReply(`› Review the code\n• I’ll check\n• Ran git diff\n  └ output\n\n• ${body}\n\n› Ask Codex to do anything\n  gpt-6 · 40% left\n  ← for agents · ? for shortcuts    ⚠ 2 warnings · f2 to view`), body);
  assert.equal(finalReply(`● Bash(npm test)\n  ⎿  4 tests passed\n\n● ${body}\n\n───────────\n❯\n─────────────\n  Opus 5.5`), body);
});

test('one live alert per actionable issue, cleared by input, recovery or feedback', async () => {
  const { Activity } = await import('../server/activity.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-live-'));
  const t = { id: 't', root, repo: root, round: 1, phase: 'implementing', reviewers: ['codex'], history: [] };
  const a = new Activity(path.join(root, 'inbox.json'), () => {}, { t });
  const id = 't|codex';
  a.signal(id, 'start');
  a.signal(id, 'output', 'Do you want to proceed?');
  assert.equal(a.events[0].kind, 'waiting');
  a.signal(id, 'input', '\r');
  assert.equal(a.events.length, 0);
  a.signal(id, 'exit', 1);
  assert.equal(a.events[0].kind, 'error');
  a.signal(id, 'stop');
  a.signal(id, 'start');
  assert.equal(a.events.length, 0);
  t.phase = 'reviewing';
  t.history.push({ kind: 'review', at: 1, reviewId: '1234abcd', round: 1, terminalOnly: true });
  a.beginReview(id, '1234abcd');
  a.signal(id, 'output', '• Review 1234abcd\r\nFirst\r\n\r\nSecond\r\nEnd review 123');
  assert.equal(a.events.length, 0);
  a.signal(id, 'output', '4abcd\r\n');
  t.history.push({ kind: 'deploy', at: 2, round: 1 });
  a.tick();
  a.reconcile(t);
  assert.equal(a.live.get(id).complete, 'First\n\nSecond');
  assert.equal(a.events[0].kind, 'reviewed');
  t.phase = 'fixing';
  a.reconcile(t);
  assert.equal(a.events.length, 0);
  a.add({ kind: 'failed', run: 'a' });
  const schedules = [{ id: 's' }];
  const history = [{ id: 'a', status: 'failed', scheduleId: 's' }];
  a.scheduleChanged({ schedules, history });
  assert.equal(a.events.length, 1);
  history.unshift({ id: 'b', status: 'running', scheduleId: 's' });
  a.scheduleChanged({ schedules, history });
  assert.equal(a.events.length, 0);
  history[0].status = 'ok';
  a.scheduleChanged({ schedules, history });
  assert.equal(a.events.length, 0);
});

test('long streaming reviews survive quoted instructions, buffer trims and a split closing marker', async () => {
  const { Activity } = await import('../server/activity.js');
  const t = { id: 't', history: [{ kind: 'review', round: 1, at: 1 }], round: 1 };
  const a = new Activity(path.join(home, 'stream-inbox.json'), () => {}, { t });
  const id = 't|codex';
  a.signal(id, 'start');
  a.beginReview(id, '1234abcd');
  a.signal(id, 'output', '• Ran tests\r\n'.repeat(10000));
  for (let i = 0; i < 100; i++) a.signal(id, 'output', 'End with "End review 1234abcd".\r\n');
  assert.equal(a.events.length, 0);
  a.signal(id, 'output', '• Review 1234abcd\r\nFirst\r\n\r\nSecond\r\n');
  for (const c of 'End review 1234abcd') a.signal(id, 'output', c);
  assert.equal(a.live.get(id).complete, 'First\n\nSecond');
  assert.equal(a.events.length, 1);
});

test('status watcher coalesces bursts, bounds parallelism and stops on unsubscribe', async () => {
  const { Changes, relevantChange } = await import('../server/changes.js');
  assert.ok(relevantChange('.git\\refs\\heads\\main'));
  assert.ok(!relevantChange('.git/index.lock'));
  assert.ok(!relevantChange('sub/node_modules/scripts/foo.js'));
  let active = 0, peak = 0, closed = 0;
  const calls = [], releases = [], frames = [];
  const c = new Changes(async (path) => {
    peak = Math.max(peak, ++active);
    calls.push(path);
    await new Promise((resolve) => releases.push(resolve));
    active--;
    return { files: [] };
  }, () => ({ on() {}, close() { closed++; } }));
  const repos = ['a', 'b', 'c'].map((path) => ({ path, exists: true }));
  const client = { readyState: 1, send: (msg) => frames.push(msg) };
  c.subscribe(client, repos);
  for (let n = 0; n < 20; n++) c.queue(c.entries.get('a'));
  assert.equal(active, 2);
  while (releases.length) {
    releases.shift()();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(peak, 2);
  assert.equal(calls.length, 4);
  assert.equal(frames.length, 3);
  // Opening Changes refreshes Git status. Do not redraw the same rows
  // beneath an in-progress drag when the results have not changed.
  c.subscribe(client, repos, true);
  while (releases.length) {
    releases.shift()();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(calls.length, 7);
  assert.equal(frames.length, 3);
  c.subscribe(client, []);
  assert.equal(c.entries.size, 0);
  assert.equal(closed, 3);
});

test('history migrates once, pages beyond 200, indexes transcript changes and never revives deleted threads', async () => {
  const { History } = await import('../server/history.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-history-'));
  const rows = {};
  for (let i = 0; i < 250; i++) {
    const id = 'task' + i;
    rows[id] = { id, root, title: 'Title ' + i, repo: 'app', archived: i > 5, updatedAt: i, history: [{ custom: 'fix ' + i }] };
  }
  const file = path.join(root, 'threads.json');
  fs.writeFileSync(file, JSON.stringify(rows));
  const output = path.join(root, 'transcripts', 'task3--dev.log');
  fs.mkdirSync(path.dirname(output));
  fs.writeFileSync(output, '\x1b[34mCheck the cache/Key_1.\x1b[0m\n"a%b" _%_ Über\nabc bcd cde\n');
  let store = new History(root, ['dev']);
  try {
    assert.equal(store.list({ repo: 'app', offset: 240 }).length, 10);
    assert.equal(store.list({ open: true })[0].id, 'task5');
    const find = (query, live) => store.search({ query, limit: 10, offset: 0 }, live);
    assert.equal((await find('cache/key_1'))[0].id, 'task3');
    assert.equal((await find('fix 229'))[0].id, 'task229');
    assert.equal((await find('cache/key%1')).length, 0);
    for (const q of ['"a%b"', '_%_', 'über', '%_', 'a%b']) assert.equal((await find(q))[0].id, 'task3');
    assert.equal((await find('abcde')).length, 0); // all trigrams present, wrong order
    assert.deepEqual((await store.search({ query: 'fix', open: true, repo: 'app', offset: 2, limit: 2 })).map(t => t.id), ['task3', 'task2']);
    assert.equal((await find('xyz', { task4: { dev: 'xyZ' } }))[0].id, 'task4');
    const t = store.get('task3');
    t.title = 'New name';
    store.save(t);
    fs.writeFileSync(output, 'Changed transcript');
    store.changed(t.id);
    assert.equal((await find('cache/key_1')).length, 0);
    assert.equal((await find('new name'))[0].titleMatch, true);
    assert.equal((await find('changed'))[0].id, 'task3');
    store.remove(t.id);
    await store.close();
    store = new History(root, ['dev']);
    assert.equal(store.get(t.id), undefined);
    assert.equal((await find('changed')).length, 0);
    if (store.db) assert.deepEqual(JSON.parse(fs.readFileSync(file)), rows);
  } finally { await store.close(); }
});

test('hibernation protects active clients, pending approvals, drafts, busy and ambiguous agents even under pressure', async () => {
  const { hibernate, lowMemory } = await import('../server/hibernate.js');
  const threads = new Map(), terms = { terms: new Map() }, activity = { live: new Map() };
  const make = (name, state, phase = 'implementing', watched = false, overrides = {}) => {
    threads.set(name, { phase, reviewers: ['dev'] });
    const id = name + '|dev';
    terms.terms.set(id, { id, clients: new Set(watched ? [1] : []), command: 'codex', lastOutput: 0, ...overrides });
    activity.live.set(id, { state });
  };
  make('older', 'ready');
  make('newer', 'ready', undefined, false, { detachedAt: 15000 });
  make('watching', 'idle', undefined, true);
  make('approval', 'waiting', 'complete');
  make('busy', 'working', 'complete');
  make('review', 'ready', 'reviewing');
  make('handoff', 'ready', 'reviewing');
  threads.get('handoff').reviewers = ['other'];
  const pending = new Map([['handoff', { target: terms.terms.get('handoff|dev') }]]);
  make('recent', 'ready', undefined, false, { lastInput: 29999 });
  make('draft', 'ready', 'complete', false, { draft: true });
  make('shell', 'idle', undefined, false, { command: '' });
  make('uncertain', 'ready');
  make('race', 'ready');
  make('done', 'ready', 'complete', true);
  const slept = [];
  const run = (now, pressure) => hibernate({
    terms, activity, threads, pendingFeedback: pending, cfg: { maxIdleAgents: 1, hibernateMinutes: 1 }, now, pressure,
    keyFor: async (t) => {
      if (t.id === 'uncertain|dev') return;
      if (t.id === 'race|dev') t.clients.add(1);
      return 'unused';
    },
    sleep: (t) => { slept.push(t.id); terms.terms.delete(t.id); },
  });
  assert.equal(lowMemory(100, 10000, 'darwin'), false);
  assert.equal(lowMemory(100, 10000, 'win32'), true);
  assert.equal(lowMemory(2000, 10000, 'linux'), false);
  await run(30000, false);
  assert.deepEqual(slept, ['older|dev', 'done|dev']);
  await run(31000, true);
  assert.deepEqual(slept, ['older|dev', 'done|dev', 'newer|dev']);
  pending.clear();
  await run(32000, true);
  assert.equal(slept.at(-1), 'handoff|dev');
  await run(110000, false);
  assert.equal(slept.at(-1), 'recent|dev');
});

test('hibernation requires a known CLI and a terminal event newer than the prompt', async () => {
  const { finishedTurn, sleepKey } = await import('../server/hibernate.js');
  const { writePaneSession, resumeCommand } = await import('../server/sessions.js');
  const timestamp = new Date().toISOString();
  const since = Date.parse(timestamp);
  const codex = JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'task_complete' } });
  const claude = JSON.stringify({ timestamp, type: 'assistant', message: { stop_reason: 'end_turn', content: [] } });
  assert.ok(finishedTurn('codex', codex, since));
  assert.ok(finishedTurn('claude', claude, since));
  assert.ok(!finishedTurn('claude', claude.replace('end_turn', 'tool_use'), since));
  assert.ok(!finishedTurn('codex', codex, since + 1));
  assert.ok(!finishedTurn('codex', codex + '\n{"type":"tool_call"}', since));
  assert.ok(!finishedTurn('codex', codex + '\n{"partial":', since));
  const agent = { id: 'dev', command: 'codex' };
  const cfg = { agents: [agent] };
  const t = { id: 'sleep|dev', originalCommand: 'codex', command: 'codex' };
  assert.equal(await sleepKey(t, cfg), 'unused');
  t.lastInput = since;
  assert.equal(await sleepKey(t, cfg), undefined);
  const id = 'a7e02a31-4c3a-481e-bcb1-000000000001';
  const file = path.join(home, 'rollout-' + id + '.jsonl');
  fs.writeFileSync(file, codex);
  writePaneSession(t.id, { codex: id, codexFile: file });
  const expected = await sleepKey(t, cfg);
  assert.deepEqual(expected, { kind: 'codex', id });
  assert.equal(resumeCommand(agent, t.id, { expected }).command, 'codex resume ' + id);
  assert.throws(() => resumeCommand(agent, t.id, { expected: { ...expected, id: 'other' } }));
  fs.unlinkSync(file);
  assert.throws(() => resumeCommand(agent, t.id, { expected }));
  t.command = t.originalCommand = agent.command = 'agy';
  assert.equal(await sleepKey(t, cfg), undefined);
  delete t.lastInput;
  assert.equal(await sleepKey(t, cfg), 'unused');
  writePaneSession(t.id, { used: true });
  assert.equal(await sleepKey(t, cfg), undefined);
});

test('navigation and mode keys cannot create a draft or discard existing text', async () => {
  const { TerminalManager } = await import('../server/pty.js');
  const terms = new TerminalManager();
  clearInterval(terms.flusher);
  const pane = { command: 'claude', proc: { write() {} } };
  terms.terms.set('tab', pane);
  const keys = ['\x1b', '\x1b[Z', '\x1b[A', '\x1bOD', '\x1b[1;5C', '\x7f', '\b', '\t'];
  for (const key of keys) {
    terms.write('tab', key);
    assert.ok(!pane.draft);
  }
  assert.ok(!pane.lastInput);
  terms.write('tab', 'y', false, true);
  assert.ok(!pane.draft);
  for (const text of ['hello', 'y', '字', '\x1b[200~first\rsecond\x1b[201~']) {
    terms.write('tab', text);
    for (const key of keys) {
      terms.write('tab', key);
      assert.equal(pane.draft, true);
    }
    terms.write('tab', '\x15');
    assert.equal(pane.draft, false);
  }
});

test('pasting multiline input and inserting a line break do not submit a task', async () => {
  const { TerminalManager } = await import('../server/pty.js');
  const { Activity } = await import('../server/activity.js');
  const { submittedPrompt } = await import('../server/roles.js');
  const activity = new Activity(path.join(home, 'paste.json'), () => {}, {});
  const terms = new TerminalManager((...args) => activity.signal(...args));
  clearInterval(terms.flusher);
  const pane = { command: 'claude', proc: { write() {} } };
  terms.terms.set('tab', pane);
  activity.signal('tab', 'start');
  for (const data of ['\x1b[200~a\rb\x1b[201~', '\x1b\r', 'c']) {
    assert.ok(!terms.write('tab', data));
    assert.equal(submittedPrompt(pane, data), undefined);
    assert.equal(activity.live.get('tab').state, 'idle');
    assert.ok(pane.draft);
  }
  assert.ok(terms.write('tab', '\r'));
  assert.equal(submittedPrompt(pane, '\r'), 'a\rb\nc');
  assert.equal(activity.live.get('tab').state, 'working');
});

test('plain shell commands only get paste markers when the shell requests them', async () => {
  const { TerminalManager, trackShellPaste } = await import('../server/pty.js');
  const terms = new TerminalManager(), writes = [];
  clearInterval(terms.flusher);
  const t = { command: '', clients: new Set(), proc: { write: data => writes.push(data) } };
  terms.terms.set('shell', t);
  terms.paste('shell', 'dir');
  assert.throws(() => terms.paste('shell', 'first\nsecond'), /one line/);
  for (const ch of '\x1b[?25;2004h') trackShellPaste(t, ch);
  terms.paste('shell', 'first\nsecond');
  trackShellPaste(t, '\x1b[?2004l\x1b[?25h');
  terms.paste('shell', 'ls');
  assert.deepEqual(writes, ['dir', '\x1b[200~first\nsecond\x1b[201~', 'ls']);
});

test('message submissions preserve multiline text and cancel delayed Enter on edit or restart', async () => {
  const { TerminalManager } = await import('../server/pty.js');
  const terms = new TerminalManager();
  clearInterval(terms.flusher);
  const id = 'thread|agent', writes = [];
  const pane = () => ({ clients: new Set(), proc: { write: data => writes.push(data) } });
  terms.terms.set(id, pane());
  const submit = text => new Promise(resolve => terms.paste(id, text, true, resolve));
  const text = 'First line\r\n\r\n  Second line 🚀\twith spaces  ';
  const sent = submit(text);
  terms.write(id, '\x1b[<64;32;16M');
  const expected = '\x1b[200~' + text.replaceAll('\r\n', '\n') + '\x1b[201~';
  assert.equal(await sent, expected);
  assert.deepEqual(writes, [expected, '\x1b[<64;32;16M', '\r']);
  const interrupted = submit('interrupted');
  terms.write(id, 'x');
  assert.equal(await interrupted, null);
  const stale = submit('before restart');
  terms.terms.set(id, pane());
  assert.equal(await stale, null);
  const closed = submit('closed before Enter');
  terms.terms.get(id).proc.write = () => { throw new Error('closed'); };
  assert.equal(await closed, null);
  assert.equal(writes.filter(data => data === '\r').length, 1);
});

test('terminal transcripts preserve grid boundaries across restarts and scrollback trimming', async () => {
  const { recordSize, replaySizes, encodeTranscript, decodeTranscript } = await import('../server/transcript.js');
  const t = { total: 0, sizes: [], cols: 120, rows: 35, buffer: '' };
  recordSize(t);
  t.buffer = 'output 🧪';
  t.total = t.buffer.length;
  t.cols = 80;
  recordSize(t);
  t.cols = 70;
  recordSize(t); // two resizes without intervening output
  const mark = t.total;
  t.buffer += '\r\nnext';
  t.total = t.buffer.length;
  const saved = decodeTranscript(encodeTranscript(t));
  assert.deepEqual(saved.sizes, [[0, 120, 35], [mark, 80, 35], [mark, 70, 35]]);
  assert.equal(saved.data, t.buffer);
  assert.deepEqual(decodeTranscript(t.buffer), { data: t.buffer, sizes: [] });
  t.buffer = t.buffer.slice(2);
  assert.deepEqual(replaySizes(t), [[0, 120, 35], [mark - 2, 80, 35], [mark - 2, 70, 35]]);
  t.buffer = 'next';
  assert.deepEqual(replaySizes(t), [[0, 70, 35]]);
});

test('reattaching to a live terminal resumes inside a redraw and preserves markers and grid changes', async () => {
  const { TerminalManager } = await import('../server/pty.js');
  const manager = new TerminalManager();
  clearInterval(manager.flusher);
  const id = 'thread|agent', instance = 'live';
  const before = 'stale tail\x1b[', missed = '2KOutput 🧪\r\n';
  const offset = 500000;
  const term = { id, instance, clients: new Set(), total: offset + missed.length, buffer: before + missed,
    sizes: [[0, 65, 31], [offset + 2, 70, 32]], mark: offset + 3 };
  manager.terms.set(id, term);
  let frame;
  const socket = { send: msg => { frame = JSON.parse(msg); } };
  function resume(pos, processId = instance) {
    manager.detach(socket);
    manager.attach(id, socket, undefined, { instance: processId, offset: pos });
    return frame;
  }
  const delta = resume(offset);
  assert.equal(delta.continued, true);
  assert.equal(delta.data, missed);
  assert.equal(delta.markOffset, 3);
  assert.deepEqual(delta.sizes, [[0, 65, 31], [2, 70, 32]]);
  assert.equal(resume(term.total).data, '');
  assert.equal(frame.markOffset, null);
  for (const invalid of [resume(offset, 'old'), resume(0), resume(term.total + 1), resume(offset + 0.5)]) {
    assert.equal(invalid.continued, false);
    assert.equal(invalid.data, term.buffer);
  }
});

test('slow terminal readers catch up independently, including silent resizes, markers and exit', async () => {
  const { TerminalManager } = await import('../server/pty.js');
  const manager = new TerminalManager();
  clearInterval(manager.flusher);
  const id = 'stream', instance = 'live';
  const term = { id, instance, clients: new Set(), cols: 80, rows: 24, sizes: [[0, 80, 24]],
    total: 0, scrollback: '', get buffer() { return this.scrollback; }, proc: { resize() {}, write() {} } };
  manager.terms.set(id, term);
  const client = () => ({ delivery: new Map(), readyState: 1, frames: [],
    send(json) { this.frames.push(JSON.parse(json)); } });
  const slow = client(), fast = client();
  manager.attach(id, slow, null, null, 17);
  manager.attach(id, fast);
  function write(data) {
    term.scrollback += data;
    term.total += data.length;
    term.pending = data;
    manager.drain(term);
    manager.parsed(fast, { id, instance, offset: fast.frames.at(-1).ack });
  }
  for (let i = 0; i < 4; i++) write('x'.repeat(128 * 1024));
  const ack = { id, instance, offset: slow.frames.at(-1).ack };
  manager.resize(id, 32, 24);
  manager.resize(id, 80, 24);
  write('after resize');
  manager.paste(id, 'review');
  write('final');
  assert.equal(fast.frames.at(-1).data, 'final');
  manager.parsed(slow, { ...ack, instance: 'old' });
  manager.parsed(slow, { ...ack, offset: ack.offset + 1 });
  assert.equal(slow.frames.length, 5);
  manager.parsed(slow, ack);
  const replay = slow.frames.at(-1);
  assert.equal(replay.attachId, 17);
  assert.equal(replay.continued, true);
  assert.equal(replay.data, 'after resizefinal');
  assert.equal(replay.markOffset, 'after resize'.length);
  assert.deepEqual(replay.sizes, [[0, 80, 24], [0, 32, 24], [0, 80, 24]]);
  manager.parsed(slow, ack);
  assert.equal(slow.frames.length, 6);
  write('live');
  assert.equal(slow.frames.at(-1).data, 'live');
  // Start another stalled delivery, this time with an exit during the gap.
  write('x'.repeat(512 * 1024));
  const last = slow.frames.at(-1).ack;
  write('done');
  term.exited = true;
  term.exitCode = 4;
  manager.parsed(slow, { id, instance, offset: last });
  assert.equal(slow.frames.at(-1).exitCode, 4);
  assert.ok(slow.frames.at(-1).data.endsWith('done'));
  manager.detach(slow);
  assert.equal(slow.delivery.size, 0);
});

test('terminal shrink clips stale columns and split glyphs only on non-reflowing screens', async t => {
  const { default: xterm } = await import('@xterm/xterm');
  const { limitColumns } = await import('../public/terminal-view.js');
  const { compactScreen, useUnicode } = await import('../server/screen.js');
  const { recordSize } = await import('../server/transcript.js');
  const make = windowsPty => {
    const term = new xterm.Terminal({ allowProposedApi: true, cols: 65, rows: 12, windowsPty });
    useUnicode(term);
    limitColumns(term);
    t.after(() => term.dispose());
    return term;
  };
  const text = 'a'.repeat(31) + '🚀' + 'b'.repeat(32) + '\r\nsecond';
  for (const legacy of [true, false]) {
    const term = make(legacy ? { backend: 'conpty', buildNumber: 19045 } : undefined);
    await new Promise(resolve => term.write((legacy ? '' : '\x1b[?1049h') + text, resolve));
    term.resize(32, 12);
    const line = term.buffer.active.getLine(0);
    assert.equal(line.length, 32);
    assert.equal(line.getCell(31).getWidth(), 1);
    assert.equal(line.translateToString(true), 'a'.repeat(31));
    term.resize(65, 12);
    assert.equal(term.buffer.active.getLine(0).translateToString(true), 'a'.repeat(31));
  }
  const data = '\x1b[?1049h' + text;
  const p = { sizes: [[0, 65, 12]], rows: 12, scrollback: data, total: data.length };
  for (let i = 0; i < 64; i++) {
    p.cols = i % 2 ? 65 : 32;
    recordSize(p);
  }
  await compactScreen(p);
  assert.equal(p.sizes.length, 1);
  const restored = make();
  await new Promise(resolve => restored.write(p.scrollback, resolve));
  assert.equal(restored.buffer.active.getLine(0).translateToString(true), 'a'.repeat(31));
  assert.equal(restored.buffer.active.getLine(1).translateToString(true), 'second');
});

test('terminal reflow keeps streaming and saved cursors on the same text through focus and split', async () => {
  const { default: xterm } = await import('@xterm/xterm');
  const { resizeTerminal, linesOf } = await import('../public/terminal-view.js');
  const { useUnicode } = await import('../server/screen.js');
  for (const windowsPty of [undefined, { backend: 'conpty', buildNumber: 26100 }]) {
    const term = new xterm.Terminal({ allowProposedApi: true, cols: 65, rows: 18,
      windowsPty, scrollback: 100, reflowCursorLine: true });
    const write = data => new Promise(resolve => term.write(data, resolve));
    useUnicode(term);
    try {
      for (const text of ['a'.repeat(45), 'b'.repeat(65), 'c'.repeat(148), 'a🚀漢字d'.repeat(87)]) {
        term.reset();
        await write('history\r\n'.repeat(140) + text);
        for (const [width, height] of [[48, 15], [29, 21], [128, 13], [37, 13], [65, 18]]) {
          resizeTerminal(term, width, height);
        }
        await write('!');
        assert.ok(linesOf(term.buffer.normal).endsWith(text + '!'));
        assert.equal(term.buffer.normal.viewportY, term.buffer.normal.baseY);
        assert.equal(term.markers.length, 0);
      }
      term.reset();
      await write('a'.repeat(45) + '\x1b7\x1b[H');
      resizeTerminal(term, 32, 18);
      await write('\x1b8Z');
      assert.equal(linesOf(term.buffer.normal), 'a'.repeat(45) + 'Z');
    } finally { term.dispose(); }
  }
});

test('terminal reflow keeps the newest cells when a long line exceeds the scrollback limit', async t => {
  const { default: xterm } = await import('@xterm/xterm');
  const { resizeTerminal, linesOf } = await import('../public/terminal-view.js');
  const term = new xterm.Terminal({ allowProposedApi: true, cols: 65, rows: 18,
    scrollback: 100, reflowCursorLine: true });
  t.after(() => term.dispose());
  const write = data => new Promise(resolve => term.write(data, resolve));
  const data = Array.from({ length: 1500 }, (_, i) => String(i).padStart(6, '0') + '-').join('');
  await write(data);
  resizeTerminal(term, 30, 18);
  await write('DONE');
  const text = linesOf(term.buffer.normal);
  assert.ok(text.length > 3000);
  assert.ok((data + 'DONE').endsWith(text));
  assert.equal(term.markers.length, 0);
});

test('terminal reflow holds a reading position inside a long paragraph across repeated resizes', async t => {
  const { default: xterm } = await import('@xterm/xterm');
  const { resizeTerminal } = await import('../public/terminal-view.js');
  const term = new xterm.Terminal({ allowProposedApi: true, cols: 65, rows: 18, reflowCursorLine: true });
  t.after(() => term.dispose());
  const text = Array.from({ length: 400 }, (_, i) => 'word' + String(i).padStart(3, '0') + ' ').join('');
  await new Promise(resolve => term.write(text, resolve));
  const b = term.buffer.normal;
  for (const position of [15, 26, 3]) {
    term.scrollToLine(position);
    const first = b.getLine(position).translateToString(true);
    for (let n = 0; n < 4; n++) {
      resizeTerminal(term, 90, 18);
      resizeTerminal(term, 65, 18);
      assert.equal(b.viewportY, position);
      assert.equal(b.getLine(position).translateToString(true), first);
    }
  }
  term.scrollToBottom();
  resizeTerminal(term, 90, 18);
  await new Promise(resolve => term.write('\r\nnext', resolve));
  assert.equal(b.viewportY, b.baseY);
});

test('terminal right edge handles split emoji, wide overwrites and significant spaces', async t => {
  const { default: xterm } = await import('@xterm/xterm');
  const { useUnicode } = await import('../server/screen.js');
  const { linesOf } = await import('../public/terminal-view.js');
  const term = new xterm.Terminal({ allowProposedApi: true, cols: 10, rows: 6 });
  t.after(() => term.dispose());
  useUnicode(term);
  const write = data => new Promise(resolve => term.write(data, resolve));
  for (const [input, expected] of [
    ['\x1b[?7l123456789☕️X', '123456789X'],
    ['\x1b[?7l12345678🚀Z', '12345678 Z'],
    ['\x1b[?7l12345678🚀', '12345678🚀'],
    ['123456789🚀X', '123456789🚀X'],
    ['123456789 漢字', '123456789 漢字'],
    ['12345678  漢字', '12345678  漢字'],
  ]) {
    for (let at = 1; at <= input.length; at++) {
      term.reset();
      await write(input.slice(0, at));
      if (at < input.length) await write(input.slice(at));
      assert.equal(linesOf(term.buffer.normal), expected, 'split at ' + at + ' in ' + input);
    }
  }
});

test('long terminal recordings preserve static cells, alternate screen, wheel encoding and live offsets', async t => {
  const { default: xterm } = await import('@xterm/xterm');
  const { compactScreen, useUnicode } = await import('../server/screen.js');
  const { TerminalManager } = await import('../server/pty.js');
  const manager = new TerminalManager();
  clearInterval(manager.flusher);
  const id = 'thread|agent', instance = 'live';
  const history = Array.from({ length: 400 }, (_, i) => 'history ' + i + '\r\n').join('');
  const modes = '\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?2004h\x1b[?25l';
  const progress = '\x1b[8;1H\x1b[2KWorking...'.repeat(32000);
  const data = history + modes + '\x1b[HHEADER\r\n' + 'x'.repeat(38) + '🚀Z' + progress;
  const events = [];
  const pane = { id, instance, command: 'claude', cols: 40, rows: 15, clients: new Set(),
    proc: { pause: () => events.push('pause'), resume: () => events.push('resume') },
    scrollback: data, get buffer() { return this.scrollback; }, total: data.length, sizes: [[0, 40, 15]] };
  manager.terms.set(id, pane);
  const saving = compactScreen(pane);
  const extra = progress + '\x1b[8;1H\x1b[2KFinished';
  pane.scrollback += extra;
  pane.total += extra.length;
  assert.equal(compactScreen(pane), saving);
  await saving;
  assert.deepEqual(events, ['pause', 'resume']);
  assert.equal(pane.total, data.length + extra.length);
  assert.ok(pane.rawStart > data.length && pane.buffer.length < 560000);
  let replay;
  const ws = { send: frame => { replay = JSON.parse(frame); } };
  manager.attach(id, ws, null, { instance, offset: pane.total - 8 });
  assert.equal(replay.continued, true);
  assert.equal(replay.data, 'Finished');
  manager.attach(id, ws, null, { instance, offset: pane.rawStart - 1 });
  assert.equal(replay.continued, false);
  assert.deepEqual(replay.sizes, [[0, 40, 15]]);
  const term = new xterm.Terminal({ allowProposedApi: true, cols: 40, rows: 15 });
  t.after(() => term.dispose());
  useUnicode(term);
  await new Promise(resolve => term.write(replay.data, resolve));
  assert.equal(term.buffer.normal.getLine(0).translateToString(true), 'history 0');
  assert.equal(term.buffer.active.type, 'alternate');
  assert.equal(term.buffer.active.getLine(0).translateToString(true), 'HEADER');
  assert.equal(term.buffer.active.getLine(2).translateToString(true), 'Z');
  assert.equal(term.buffer.active.getLine(7).translateToString(true), 'Finished');
  assert.equal(term.modes.bracketedPasteMode, true);
  assert.equal(term.modes.mouseTrackingMode, 'vt200');
  assert.equal(term._core.coreMouseService.activeEncoding, 'SGR');
  assert.equal(term._core.coreService.isCursorHidden, true);
});

test('checkpoints preserve saved cursors, styles, margins and pending wide-character wraps', async t => {
  const { default: xterm } = await import('@xterm/xterm');
  const { compactScreen, useUnicode } = await import('../server/screen.js');
  const cell = (term, row) => term.buffer.active.getLine(row);
  const run = async data => {
    const term = new xterm.Terminal({ allowProposedApi: true, cols: 32, rows: 12 });
    t.after(() => term.dispose());
    useUnicode(term);
    await new Promise(resolve => term.write(data, resolve));
    return term;
  };
  for (const screen of ['', '\x1b[?1049h']) {
    const before = screen + '\x1b[11;1HUpdating'.repeat(20000) + '\x1b[HHEADER\x1b[3;11r\x1b[?6h\x1b[4;6H\x1b[1;32m\x1b7' +
      '\x1b[0m\x1b[8;1HFOOTER\x1b[6;31H🚀';
    const after = '\x1b[33mA\x1b8DONE';
    // Force a checkpoint at exactly the pending wrap, before a saved
    // cursor restore. The next update should leave the header untouched.
    const data = before + after + '\x07'.repeat(320000 - after.length);
    const sizes = [[0, 32, 12]];
    const pane = { command: 'agent', sizes, scrollback: data, total: data.length };
    await compactScreen(pane);
    assert.equal(pane.rawStart, before.length);
    const expected = await run(before + after);
    const actual = await run(pane.scrollback);
    assert.equal(actual.buffer.active.type, expected.buffer.active.type);
    for (let i = 0; i < 12; i++) {
      assert.equal(cell(actual, i).translateToString(true), cell(expected, i).translateToString(true));
    }
    assert.equal(cell(actual, 5).getCell(5).getFgColor(), 2);
    assert.ok(cell(actual, 5).getCell(5).isBold());
    assert.equal(cell(actual, 8).getCell(0).getFgColor(), 3);
  }
});

test('checkpoint matches a running terminal across redraws, mode changes and a return to the shell', async () => {
  const { default: xterm } = await import('@xterm/xterm');
  const { compactScreen, useUnicode } = await import('../server/screen.js');
  async function screen(data) {
    const term = new xterm.Terminal({ allowProposedApi: true, cols: 32, rows: 12 });
    try {
      useUnicode(term);
      await new Promise(resolve => term.write(data, resolve));
      const b = term.buffer.active;
      return [b.type, b.cursorX, b.cursorY, ...Array.from({ length: 12 },
        (_, i) => b.getLine(b.baseY + i).translateToString(true))];
    } finally { term.dispose(); }
  }
  for (const [head, tail] of [
    ['\x1b[3g\x1b[5G\x1bH\r\x1b[20h\x1b(0lqq', 'qk\x1b(B\n\ttext'],
    ['\x1b[?1049h\x1b)0\x0elqq', 'qk\x0f\r\nnormal'],
    ['shell\x1b[3;10r\x1b[5;1H\x1b[?1049h\x1b[Hprogress', '\x1b[?1049l\x1b[10;1H\nTest'],
    ['x'.repeat(32) + 'wrapped\x1b[H\x1b[2K', '\x1b[3;1Hnext'],
    ['x'.repeat(32) + 'wrapped\x1b[2;1H\x1b[1X', '\x1b[3;1Hnext'],
    ['\x1b[?1049hHeader\x1b[?7l\x1b[3;31H字x\x1b[12;1HFooter', '\x1b[6;1Hnext'],
  ]) {
    // Place the boundary immediately before a new escape, as in a
    // long-running application that is updating its progress display.
    const before = '\rworking'.repeat(31000) + '\r\x1b[2K' + head;
    const after = '\x1b[0m' + tail;
    const data = before + after + '\x07'.repeat(320000 - after.length);
    const p = { scrollback: data, total: data.length, sizes: [[0, 32, 12]] };
    await compactScreen(p);
    assert.ok(p.rawStart >= before.length);
    assert.deepEqual(await screen(p.scrollback), await screen(head + after));
  }
});

test('frequent terminal resizes compact old grids without losing a partial escape or later changes', async () => {
  const { compactScreen } = await import('../server/screen.js');
  const { replaySizes } = await import('../server/transcript.js');
  const data = '\x1b[HHEADER' + '\x1b[4;1HWorking'.repeat(65) + '\x1b[';
  const sizes = Array.from({ length: 65 }, (_, i) => [i ? 9 + 13 * i : 0, 60 + (i % 2), 20]);
  const p = { scrollback: data, get buffer() { return this.scrollback; }, total: data.length, sizes };
  const saving = compactScreen(p);
  p.sizes.push([p.total, 100, 30]);
  p.scrollback += '2K';
  p.total += 2;
  await saving;
  assert.ok(p.buffer.includes('HEADER'));
  assert.ok(p.buffer.endsWith('\x1b[2K'));
  assert.ok(p.sizes.length < 64);
  assert.deepEqual(replaySizes(p).at(-1), [p.buffer.length - 2, 100, 30]);
});

test('terminal mode reports and wheel events reach the agent without blocking the message box', async () => {
  const { TerminalManager } = await import('../server/pty.js');
  const manager = new TerminalManager();
  clearInterval(manager.flusher);
  const sent = [];
  const pane = { command: 'claude', proc: { write: data => sent.push(data) } };
  manager.terms.set('tab', pane);
  const reports = ['\x1b[?2026;2$y', '\x1b[0n', '\x1b[8;30;120t', '\x1b[<64;32;16M'];
  for (const data of reports) manager.write('tab', data);
  assert.deepEqual(sent, reports);
  assert.ok(!pane.draft);
  manager.write('tab', 'actual draft');
  manager.write('tab', reports[0]);
  assert.equal(pane.draft, true);
  assert.equal(pane.edit, 1);
  manager.write('tab', '\x1b[M\x60\x95\x21', true);
  manager.write('tab', 'never send this', true);
  assert.deepEqual(sent.at(-1), Buffer.from([27, 91, 77, 96, 149, 33]));
  assert.equal(pane.edit, 1);
});

test('shared terminal fits visible windows and grows back on hide or detach', async () => {
  const { TerminalManager } = await import('../server/pty.js');
  const manager = new TerminalManager();
  clearInterval(manager.flusher);
  const a = {}, b = {};
  const p = { id: 'tab', total: 0, sizes: [], clients: new Set([a, b]), proc: { resize() {} } };
  manager.terms.set(p.id, p);
  const dims = () => [p.cols, p.rows];
  manager.fitClients(p.id, a, 65, 36);
  manager.fitClients(p.id, b, 110, 31);
  assert.deepEqual(dims(), [65, 31]);
  manager.setVisible(a, []);
  assert.deepEqual(dims(), [110, 31]);
  manager.setVisible(a, [p.id]);
  assert.deepEqual(dims(), [65, 31]);
  manager.detach(b);
  assert.deepEqual(dims(), [65, 36]);
});

test('terminal resize orders pending bytes before grid changes and real layout supersedes redraw', async () => {
  const { TerminalManager } = await import('../server/pty.js');
  const manager = new TerminalManager();
  clearInterval(manager.flusher);
  const events = [];
  const ws = { readyState: 1, send(msg) {
    const m = JSON.parse(msg);
    events.push(m.type === 'grid' ? [m.instance, m.cols, m.rows] : m.data);
  } };
  const pane = { id: 'tab', instance: 'live', command: 'agent', cols: 80, rows: 30, clients: new Set([ws]),
    total: 3, scrollback: 'old', pending: 'old', sizes: [[0, 80, 30]], proc: { resize() {} } };
  manager.terms.set('tab', pane);
  manager.resize('tab', 90, 32);
  pane.pending = 'new';
  pane.total += 3;
  pane.scrollback += 'new';
  manager.drain(pane);
  assert.deepEqual(events, ['old', ['live', 90, 32], 'new']);
  assert.deepEqual(pane.sizes, [[0, 80, 30], [3, 90, 32]]);
  manager.redraw('tab');
  manager.resize('tab', 100, 34);
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.deepEqual(events.slice(3), [['live', 91, 32], ['live', 100, 34]]);
});

test('recent live panes are bounded by count and scrollback, released on close and isolated by agent', async () => {
  const { recentPanes } = await import('../public/terminal-view.js');
  const cache = recentPanes(), agent = { id: 'dev' };
  const pane = (n, lines = 40) => ({
    id: n + '|dev', instance: 'live', offset: 1, agent, observer: { disconnect() {} },
    term: { cols: 150, options: {}, buffer: { normal: { length: lines }, alternate: { length: 0 } } },
    dispose() { this.disposed = true; },
  });
  const panes = Array.from({ length: 9 }, (_, i) => pane(i));
  panes.forEach(p => cache.put(p));
  assert.equal(panes.filter(p => !p.disposed).length, 6);
  assert.equal(cache.take(panes[0].id, agent), undefined);
  assert.equal(cache.take(panes[6].id, { ...agent, command: 'changed' }), undefined);
  assert.ok(panes[6].disposed);
  cache.forget('7');
  assert.ok(panes[7].disposed);
  assert.equal(cache.take(panes[8].id, agent), panes[8]);
  const large = pane(10, 10000);
  cache.put(large);
  cache.put(pane(11, 10000));
  assert.ok(large.disposed);
  cache.forget('11');
});

test('Antigravity history keeps full-screen replies and survives a redraw without changing live modes', async (t) => {
  const { default: xterm } = await import('@xterm/xterm');
  const { preserveHistory, linesOf } = await import('../public/terminal-view.js');
  const term = new xterm.Terminal({ allowProposedApi: true, scrollOnEraseInDisplay: true });
  t.after(() => term.dispose());
  const write = data => new Promise(resolve => term.write(data, resolve));
  let recorded = true, agent = true;
  preserveHistory(term, () => recorded, () => agent);
  term.reset();
  await write('Welcome\x1b[?1049h\x1b[2J\x1b[HOriginal reply\x1b[?1049l');
  assert.match(linesOf(term.buffer.active), /Original reply/);
  recorded = false;
  await write('\x1b[2J\x1b[3');
  await write('J\x1b[HReady\x1b[?1049hLive UI');
  assert.equal(term.buffer.active.type, 'alternate');
  await write('\x1b[?1049l');
  assert.match(linesOf(term.buffer.active), /Original reply\nReady/);
  agent = false;
  await write('\x1b[3J');
  assert.equal(linesOf(term.buffer.active), 'Ready');
});

test('terminal replay reuses only measured grids and mounts before live writes', async (t) => {
  const { bindTerminal } = await import('../public/terminal-view.js');
  globalThis.document = { hidden: false };
  globalThis.devicePixelRatio = 1.25;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => {
    delete globalThis.document;
    delete globalThis.devicePixelRatio;
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  });
  const body = { clientWidth: 701, clientHeight: 450, addEventListener() {},
    getBoundingClientRect: () => ({ width: 701, height: 450 }) };
  const size = { cols: 86, rows: 25 };
  const make = (fontSize = 14) => {
    const calls = [];
    const term = {
      cols: 80, rows: 24, options: { fontSize }, onScroll() {}, dispose() {},
      buffer: { active: { type: 'normal', viewportY: 0, baseY: 0 }, onBufferChange() {} },
      resize(cols, rows) { Object.assign(this, { cols, rows }); },
      write(data, cb) { calls.push([data, this.cols]); this.flush = cb; },
    };
    const pane = {
      term, calls, el: { classList: { contains: () => false } }, observer: { disconnect() {} },
      mount() { if (!term.element) calls.push('mount'); term.element = {}; },
      fit: { proposeDimensions: () => size, fit: () => term.resize(size.cols, size.rows) },
    };
    bindTerminal(pane, 'grid-test', body, {});
    return pane;
  };
  const first = make();
  assert.deepEqual(first.prepare(false), size);
  assert.deepEqual(first.calls, ['mount']);
  first.dispose();
  const pane = make();
  assert.deepEqual(pane.prepare(false), size);
  pane.replay({ data: 'oldnew', sizes: [[0, 100, 25], [3, 86, 25]] });
  pane.write('live');
  assert.deepEqual(pane.calls, [['old', 100]]);
  pane.term.flush();
  pane.term.flush();
  assert.deepEqual(pane.calls, [['old', 100], ['new', 86], 'mount', ['live', 86]]);
  pane.dispose();
  const pending = make(17);
  assert.equal(pending.prepare(true), undefined);
  pending.replay({ data: 'queued', sizes: [[0, 80, 24]] });
  pending.dispose();
  pending.term.flush();
  assert.deepEqual(pending.calls, [['queued', 80]]);
  const palette = make();
  palette.replay({ data: '\x1b]11;#000000\x07', sizes: [[0, 86, 25]] });
  assert.equal(palette.calls[0], 'mount');
  palette.dispose();
  const moved = make();
  const dimensions = { device: { cell: { width: 8, height: 16 }, canvas: { height: 384 } },
    css: { canvas: { height: 384 } } };
  moved.term._core = { _renderService: { dimensions, handleDevicePixelRatioChange() {
    dimensions.device = { cell: { width: 10, height: 20 }, canvas: { height: 480 } };
  } } };
  assert.deepEqual(moved.fit.proposeDimensions(), { cols: 85, rows: 28 });
  moved.dispose();
});

test('switching mid-escape keeps the full-screen buffer and orders catch-up before new output', async t => {
  const { default: xterm } = await import('@xterm/xterm');
  const { bindTerminal } = await import('../public/terminal-view.js');
  globalThis.document = { hidden: false };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => {
    p.dispose();
    delete globalThis.document;
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  });
  const term = new xterm.Terminal({ allowProposedApi: true, cols: 65, rows: 31 });
  const p = { term, mount() {}, observer: { disconnect() {} },
    fit: { proposeDimensions: () => ({ cols: 65, rows: 31 }), fit() {} } };
  bindTerminal(p, 'switch', { clientWidth: 800, clientHeight: 450, addEventListener() {} }, {});
  const sizes = [[0, 65, 31]];
  await new Promise(done => p.replay({ data: '\x1b[?1049h\x1b[?2004h\x1b[HStill working', sizes }, done));
  p.write('\x1b[15;1HProgress\x1b[');
  const resumed = new Promise(done => p.replay({ continued: true, data: '2K\rNext ', sizes }, done));
  p.write('step');
  await resumed;
  await new Promise(done => term.write('', done));
  assert.equal(term.buffer.active.type, 'alternate');
  assert.equal(term.modes.bracketedPasteMode, true);
  assert.equal(term.buffer.active.getLine(0).translateToString(true), 'Still working');
  assert.equal(term.buffer.active.getLine(14).translateToString(true), 'Next step');
  p.write('\x1b[16;65HX');
  p.grid({ cols: 74, rows: 31 });
  p.write('\x1b[16;74HY');
  await new Promise(done => term.write('', done));
  assert.equal(term.buffer.active.getLine(15).translateToString(true).trim(), 'X        Y');
  for (const unfinished of ['\x1b[12;', '\x1b]0;title', '\x1bP$q', '\ud83d']) {
    p.write(unfinished);
    await new Promise(done => p.replay({ data: 'Replacement', orderedResize: true, sizes }, done));
    assert.equal(term.buffer.active.type, 'normal');
    assert.equal(term.buffer.active.getLine(0).translateToString(true), 'Replacement');
  }
});

test('terminal recovery waits for queued output, coalesces redraws and skips hidden panes', async (t) => {
  const { bindTerminal } = await import('../public/terminal-view.js');
  const frames = new Map(), writes = [], paints = [];
  let id = 0;
  globalThis.document = { hidden: false };
  globalThis.requestAnimationFrame = (fn) => { frames.set(++id, fn); return id; };
  globalThis.cancelAnimationFrame = (key) => frames.delete(key);
  t.after(() => {
    delete globalThis.document;
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  });
  function draw() {
    assert.equal(frames.size, 1);
    const [key, fn] = frames.entries().next().value;
    frames.delete(key);
    fn();
  }
  const body = { clientWidth: 800, clientHeight: 450, addEventListener() {} };
  const pane = {
    term: {
      cols: 80, rows: 25, onScroll() {}, dispose() {},
      buffer: { active: { type: 'normal', viewportY: 0, baseY: 0 }, onBufferChange() {} },
      write: (data, done) => writes.push({ data, done }),
      refresh: (start, end) => paints.push([start, end]),
    },
    fit: { proposeDimensions: () => ({ cols: 80, rows: 25 }), fit: () => assert.fail('unexpected resize') },
    observer: { disconnect() {} },
  };
  bindTerminal(pane, 'test', body, {});
  document.hidden = true;
  pane.write('background');
  pane.repaint();
  assert.equal(frames.size, 0);
  document.hidden = false;
  pane.repaint();
  pane.repaint();
  draw();
  assert.deepEqual(writes.map(w => w.data), ['background', '']);
  assert.deepEqual(paints, []);
  writes.at(-1).done();
  assert.deepEqual(paints, [[0, 24]]);

  pane.repaint();
  body.clientWidth = 0;
  draw();
  assert.equal(writes.length, 2);
  body.clientWidth = 800;
  for (let i = 0; i < 10; i++) pane.write('x'.repeat(512));
  assert.equal(frames.size, 0);
  await new Promise(resolve => setTimeout(resolve, 350));
  draw();
  writes.at(-1).done();
  assert.deepEqual(paints, [[0, 24], [0, 24]]);
  pane.repaint();
  pane.dispose();
  assert.equal(frames.size, 0);
});

test('read output joins wrapped rows with spaces while preserving hard line breaks', async () => {
  const { linesOf } = await import('../public/terminal-view.js');
  const rows = ['one  ', 'two  ', '     ', 'three'];
  const b = { length: rows.length, getLine: (i) => i >= rows.length ? undefined :
    { isWrapped: i === 1, translateToString: (trim) => trim ? rows[i].trimEnd() : rows[i] } };
  assert.equal(linesOf(b), 'one  two\n\nthree');
});

test('first task picks the developer, preserving other reviewer choices', async () => {
  const { chooseDeveloper, submittedPrompt } = await import('../server/roles.js');
  const term = { command: 'codex' };
  const t = freshLoop({ dev: 'claude', reviewers: ['codex', 'agy'] });
  assert.equal(t.dev, null);
  for (const data of ['\x1b[I', '\x1b[3;4R', '\r', '/model\r', 'old\x03\r']) {
    assert.equal(submittedPrompt(term, data), undefined);
  }
  assert.equal(submittedPrompt(term, 'y\r', true), undefined);
  assert.equal(submittedPrompt(term, '\x1b[200~check login\nand registration\x1b[201~'), undefined);
  assert.equal(submittedPrompt(term, '\r'), 'check login\nand registration');
  chooseDeveloper(t, 'codex', ['codex', 'claude', 'agy']);
  assert.equal(t.dev, 'codex');
  assert.deepEqual(t.reviewers, ['claude', 'agy']);
});

test('development and review settings use CLI-specific flags and reject command fragments', async () => {
  const { roleFlags } = await import('../server/roles.js');
  const profiles = { dev: { model: 'gpt-6.3-astra', effort: 'high' }, review: { model: 'gpt-6.2-sol', effort: 'medium' } };
  const agent = { command: 'codex', profiles };
  assert.equal(roleFlags(agent, 'dev'), ' --model gpt-6.3-astra -c model_reasoning_effort=high');
  assert.equal(roleFlags(agent, 'review'), ' --model gpt-6.2-sol -c model_reasoning_effort=medium');
  assert.equal(roleFlags({ command: 'claude', profiles: { review: { model: 'opus', effort: 'high' } } }, 'review'), ' --model opus --effort high');
  assert.throws(() => roleFlags({ command: 'codex -m old', profiles }, 'dev'));
  profiles.dev.model = 'bad; echo foo';
  assert.throws(() => roleFlags(agent, 'dev'));
  profiles.review.effort = 'high & echo foo';
  assert.throws(() => roleFlags(agent, 'review'));
});

test('built-in panes default to medium for both roles and respect CLI defaults and custom commands', async () => {
  const { modelOptions, roleFlags } = await import('../server/roles.js');
  const agents = ['claude', '"C:\\Program Files\\codex.cmd"', 'agy', 'antigravity.exe', 'codex --sandbox read-only', 'other']
    .map((command, id) => ({ id, command }));
  const options = modelOptions(agents);
  assert.deepEqual(options.map(o => o.defaultEffort), ['medium', 'medium', 'medium', 'medium', '']);
  assert.deepEqual(options.filter(o => o.canApprove).map(o => o.id), [1]);
  assert.deepEqual(options[2].models, []);
  for (const role of ['dev', 'review']) {
    assert.deepEqual(agents.map(a => roleFlags(a, role)), [
      ' --effort medium', ' -c model_reasoning_effort=medium', ' --effort medium', ' --effort medium', '', '',
    ]);
  }
  assert.equal(roleFlags({ command: 'agy', profiles: { review: { effort: 'low' } } }, 'review'), ' --effort low');
  assert.equal(roleFlags({ command: 'claude', profiles: { dev: { effort: '' } } }, 'dev'), '');
  assert.equal(roleFlags({ command: 'claude --effort high' }, 'review'), '');
});

test('recover only the matching final answer after tools, even across a terminal clear', async () => {
  const { sessionReply, terminalOutput } = await import('../server/replies.js');
  const key = 'abcd1234', prompt = 'Start with "Review ' + key + '"', answer = 'One.\n\nTwo.\n\nThree.';
  const jsonl = (...rows) => rows.map((r) => JSON.stringify(r)).join('\n');
  const event = (type, message) => ({ type: 'event_msg', payload: { type, message } });
  const codex = jsonl(event('user_message', 'another task'), event('agent_message', 'old reply'),
    event('user_message', prompt), { type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: prompt }] } },
    event('agent_message', 'Checking'), { type: 'response_item', payload: { type: 'function_call_output', output: 'private' } },
    event('agent_message', answer), { type: 'response_item', payload: { role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: answer }] } },
    event('task_complete'), event('user_message', 'later'), event('agent_message', 'unrelated'));
  const claude = jsonl({ type: 'user', message: { content: prompt } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Checking' }, { type: 'tool_use' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'tool output' }] } },
    { type: 'assistant', isSidechain: true, message: { content: 'side' } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'One.' }, { type: 'text', text: 'Two.\n\nThree.' }] } },
    { type: 'user', message: { content: 'next' } }, { type: 'assistant', message: { content: 'later' } });
  assert.equal(sessionReply(codex, key, true), answer);
  const paragraph = text => ({ type: 'response_item', payload: { role: 'assistant', phase: 'final_answer', content: text } });
  assert.equal(sessionReply(jsonl(event('user_message', prompt), event('agent_message', 'Checking'),
    event('agent_message', 'One.'), paragraph('One.'), paragraph('Two.'), paragraph('Three.'), event('task_complete')), key, true), answer);
  assert.equal(sessionReply(claude, key, true), ''); // No end_turn.
  const unfinished = jsonl(event('user_message', prompt), event('agent_message', 'Review ' + key + '\\nOne.'), event('task_complete'));
  assert.equal(sessionReply(unfinished, key, true), '');
  for (const log of [claude, codex]) {
    assert.equal(sessionReply(log, key), answer);
    assert.equal(sessionReply(log, '00001234'), '');
  }
  assert.equal(terminalOutput('\x1b[?1049htool output\r\n' + answer + '\x1b[2J\x1b[H\x1b[?1049l'), 'tool output\n' + answer);
});

test('review previews replay redraws, preserve real repetitions and recover a cleared final screen', async () => {
  const { reviewOutput } = await import('../server/replies.js');
  const { markedReview, finalReply } = await import('../public/review-text.js');
  const prior = 'Earlier turn that should stay private.\r\n';
  const intro = '\x1b[?1049h\x1b[2J\x1b[HWorking (1m 14s • esc to interrupt)';
  const tool = 'Tool result: git status';
  const body = '1. Keep all findings, including the ones that wrap across multiple terminal rows.\n\n  repeated\n  repeated\n\n2. Last paragraph.';
  const banner = 'Review abcd1234\n' + body + '\nEnd review abcd1234';
  const paint = text => '\x1b[H\x1b[2J' + tool + '\r\n' + text.replaceAll('\n', '\r\n');
  const redraws = Array.from({ length: 100 }, (_, i) => paint(banner.slice(0, i)) + '\r\n⣟ Loading...').join('');
  const footer = '\r\n  Worked for 1m 38s • 12:00\r\n─────────\r\n› Ask Codex to do anything\r\n  GPT-6 medium · repo\r\n  ← for agents · esc to interrupt';
  const sizes = [[0, 60, 26], [prior.length + intro.length, 48, 23]];
  const data = prior + intro + redraws + paint(banner) + footer;
  for (const end of ['', '\x1b[2J\x1b[H\x1b[?1049l']) {
    const output = await reviewOutput({ data: data + end, sizes }, prior.length);
    assert.equal(output, tool + '\n' + banner);
    assert.equal(markedReview(output, 'abcd1234'), body);
  }
  const agy = '▸ Thought for 13s\r\n\r\n' + body.replaceAll('\n', '\r\n') +
    '\r\n───────────\r\n>\r\n───────────\r\n? for shortcuts   auto · Gemini';
  const output = await reviewOutput({ data: '⣯ Loading...\r\x1b[2K' + agy });
  assert.equal(finalReply(output), body);
  assert.equal(await reviewOutput({ data: 'draft\rfinal\r\nKeep me' }), 'final\nKeep me');
});

test('Antigravity recovers only final prose for the requested review, even with no visible terminal', async () => {
  const { agyReply, antigravityReply, terminalOutput } = await import('../server/replies.js');
  const { markedReview } = await import('../public/review-text.js');
  const cwd = path.join(home, 'Test repo');
  const key = '8bad003a', answer = 'One.\n\nTwo.\n\nThree.';
  const user = content => ({ type: 'USER_INPUT', content: '<USER_REQUEST>' + content + '</USER_REQUEST>' });
  const reply = content => ({ type: 'PLANNER_RESPONSE', status: 'DONE', content, thinking: 'private' });
  const data = [
    user('Unrelated'), reply('Old'), { type: 'RUN_COMMAND', content: 'Review ' + key },
    user('Start with "Review ' + key + '"'), reply('Let me check.'),
    { ...reply('Calling tool'), tool_calls: [{}] }, { type: 'RUN_COMMAND', content: 'tool output' },
    reply('One.'), reply('Two.\n\nThree.'), user('Next question'), reply('Wrong turn'),
  ].map(row => JSON.stringify(row)).join('\n');
  assert.equal(agyReply(data, key), answer);
  assert.equal(agyReply(data, 'aaaaaaaa'), '');
  assert.equal(agyReply(JSON.stringify(user('Other')) + '\n' + JSON.stringify(reply('Review ' + key)), key), '');
  const raw = '\x1b[?1049h\x1b[HReview ' + key + '\x1b[2;1HOne.\r\n\r\nTwo.\r\n\r\nThree.\x1b[7;1HEnd review ' + key + '\x1b[HReady';
  assert.equal(markedReview(terminalOutput(raw), key), answer);
  const id = 'a7e02a31-4c3a-481e-bcb1-000000000001';
  const dir = path.join(home, '.gemini', 'antigravity-cli');
  const logs = path.join(dir, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'cache', 'last_conversations.json'), JSON.stringify({ [cwd]: id }));
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), data);
  assert.equal(await antigravityReply(cwd, key, home), answer);
  assert.equal(await antigravityReply(cwd, '00000000', home), '');
  assert.equal(await antigravityReply(home, key, home), '');
});

test('repo pins keep their order and skip duplicates, removed repos and extra slots', async () => {
  const { pinnedPaths } = await import('../public/repo-pins.js');
  const repos = ['a', 'b', 'c', 'd', 'e'].map((path) => ({ path }));
  assert.deepEqual(pinnedPaths(['c', 'b', 'missing', 'b', 'e', 'd', 'a'], repos), ['c', 'b', 'e', 'd']);
  assert.deepEqual(pinnedPaths(null, repos), []);
});

test('Reveal checks workspace boundaries, junctions and deleted files', async () => {
  const { revealTarget } = await import('../server/reveal.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-reveal-'));
  const repo = path.join(root, 'repo');
  const file = path.join(repo, 'résumé, final & notes.txt');
  fs.mkdirSync(repo);
  fs.writeFileSync(file, 'notes');
  assert.deepEqual(await revealTarget(file, [repo]), { target: file, folder: false });
  assert.deepEqual(await revealTarget(repo, [repo]), { target: repo, folder: true });
  assert.deepEqual(await revealTarget(path.join(repo, 'deleted.txt'), [repo]), { target: repo, folder: true });
  await assert.rejects(revealTarget(path.join(repo, '..', 'outside'), [repo]), /outside workspace/);
  const external = path.join(root, 'other');
  fs.mkdirSync(external);
  fs.symlinkSync(external, path.join(repo, 'link'), 'junction');
  await assert.rejects(revealTarget(path.join(repo, 'link', 'deleted.txt'), [repo]), /outside workspace/);
});

test('Reveal selects files without opening them or passing their names to a shell', async () => {
  const { reveal } = await import('../server/reveal.js');
  const { EventEmitter } = await import('node:events');
  const target = String.raw`C:\My Repo\Budget, costs & notes ü.txt`;
  const calls = [];
  const launch = (...args) => {
    calls.push(args);
    const child = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  await reveal({ target, folder: false }, { platform: 'win32', launch });
  assert.equal(path.win32.basename(calls[0][0]), 'explorer.exe');
  assert.deepEqual(calls[0][1], [`/select,"${target}"`]);
  assert.equal(calls[0][2].windowsVerbatimArguments, true);
  assert.ok(!calls[0][2].shell);
  const folder = path.win32.dirname(target);
  await reveal({ target: folder, folder: true }, { platform: 'win32', launch });
  assert.deepEqual(calls[1][1], [`"${folder}"`]);
  const run = async (...args) => {
    calls.push(args);
    if (args[0] === 'dbus-send') throw new Error('No desktop service');
  };
  const file = { target: path.join(home, 'test, file.md'), folder: false };
  await reveal(file, { platform: 'darwin', run });
  assert.deepEqual(calls[2], ['/usr/bin/open', ['-R', file.target]]);
  await reveal(file, { platform: 'linux', run });
  assert.match(calls[3][1].at(-2), /test%2C%20file.md$/);
  assert.deepEqual(calls[4], ['xdg-open', [home]]);
});

test('media previews bypass the text limit, retain SVG editing and check workspace boundaries', async () => {
  const { mediaFile, readFileView, saveFile } = await import('../server/files.js');
  const { binaryMedia, mediaType } = await import('../public/media-formats.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-media-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const pdf = path.join(repo, 'A #1 ü.PDF');
  fs.writeFileSync(pdf, '%PDF-1.7\n');
  fs.truncateSync(pdf, 3 * 1024 * 1024);
  const data = await readFileView(pdf, [repo], true);
  assert.equal(data.media.mime, 'application/pdf');
  assert.equal(data.content, undefined);
  assert.equal(data.revision, undefined);
  assert.equal(data.truncated, false);
  assert.equal(data.size, 3 * 1024 * 1024);
  for (const ext of ['PNG', 'jpeg', 'jfif', 'gif', 'webp', 'AVIF', 'bmp', 'ico', 'svgz', 'heic', 'tif', 'psd', 'jp2', 'dng']) {
    assert.ok(binaryMedia('C:\\Folder.Name\\image.' + ext));
  }
  assert.equal(mediaType('large.TIF').format, 'TIFF');
  assert.equal(mediaType('app.png.js'), undefined);
  const svg = path.join(repo, 'image.SvG');
  fs.writeFileSync(svg, '<svg/>');
  const source = await readFileView(svg, [repo], true);
  assert.equal(source.media.mime, 'image/svg+xml');
  assert.equal(binaryMedia(svg), false);
  assert.equal(source.content, '<svg/>');
  const saved = await saveFile({ ...source, content: '<svg width="200"/>' }, [repo]);
  assert.equal(saved.media.mime, 'image/svg+xml');
  const unknown = path.join(repo, 'file.bin');
  fs.writeFileSync(unknown, Buffer.from([0, 1, 2]));
  assert.equal((await readFileView(unknown, [repo], true)).binary, true);
  await assert.rejects(mediaFile(unknown, [repo]), /PDF or image/);
  fs.symlinkSync(root, path.join(repo, 'jump'), 'junction');
  fs.writeFileSync(path.join(root, 'outside.png'), '');
  const outside = path.join(repo, 'jump', 'outside.png');
  await assert.rejects(mediaFile(outside, [repo]), /outside workspace/);
  await assert.rejects(readFileView(outside, [repo], true), /outside workspace/);
});

test('file editing preserves UTF-8, BOM and Windows line endings and rejects stale versions', async () => {
  const { readFileView, saveFile } = await import('../server/files.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-edit-'));
  const file = path.join(root, 'test.md');
  fs.writeFileSync(file, '\uFEFF# Start\r\n\r\nTest\r\n', { mode: 0o755 });
  const initial = await readFileView(file, [root], true);
  assert.equal(initial.content, '# Start\r\n\r\nTest\r\n');
  const changes = { path: file, revision: initial.revision, content: '# Überschrift\n\nNew\n' };
  const saved = await saveFile(changes, [root]);
  assert.match(saved.preview.body, /Überschrift/);
  assert.equal(fs.readFileSync(file, 'utf8'), '\uFEFF# Überschrift\r\n\r\nNew\r\n');
  if (process.platform !== 'win32') assert.ok(fs.statSync(file).mode & 0o100);
  await assert.rejects(saveFile(changes, [root]), /changed on disk/);
  fs.writeFileSync(file, 'updated by agent');
  await assert.rejects(saveFile({ ...changes, revision: saved.revision }, [root]), /changed on disk/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'updated by agent');
  assert.deepEqual(fs.readdirSync(root), ['test.md']);
});

test('new folders accept files and subfolders, reject duplicates and stay inside the workspace', async () => {
  const { createFolder, createFile } = await import('../server/files.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-folder-'));
  const directory = path.join(root, 'repo');
  fs.mkdirSync(directory);
  const roots = [directory];
  const name = 'Überblick & notes';
  const folder = await createFolder({ directory, name }, roots);
  assert.deepEqual(folder, { path: path.join(directory, name), name, dir: true });
  const nested = await createFolder({ directory: folder.path, name: 'child' }, roots);
  const file = await createFile({ directory: nested.path, name: 'notes.md' }, roots);
  assert.ok(fs.statSync(file.path).isFile());
  await assert.rejects(createFolder({ directory, name }, roots), /already in use/);
  await assert.rejects(createFolder({ directory: nested.path, name: 'notes.md' }, roots), /already in use/);
  const bad = ['', '  ', '.', '..', '../out', 'a/b', 'a\\b', 'C:\\temp', 'a\0b'];
  if (process.platform === 'win32') bad.push('COM1', 'nul.txt', 'bad.', 'a:b', 'a*');
  for (const name of bad) await assert.rejects(createFolder({ directory, name }, roots), /folder name/);
  const link = path.join(directory, 'link');
  fs.symlinkSync(root, link, 'junction');
  await assert.rejects(createFolder({ directory: link, name: 'escaped' }, roots), /outside workspace/);
  assert.equal(fs.existsSync(path.join(root, 'escaped')), false);
});

test('file creation is exclusive, limited to a child of the selected directory and cannot escape via a junction', async () => {
  const { createFile, readFileView, saveFile } = await import('../server/files.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-create-'));
  const directory = path.join(root, 'repo');
  fs.mkdirSync(directory);
  const name = 'Überblick & notes.txt';
  const file = await createFile({ directory, name }, [directory]);
  assert.equal(file.path, path.join(directory, name));
  const saved = await saveFile({ ...file, content: 'hello' }, [directory]);
  assert.equal(saved.content, 'hello');
  await assert.rejects(createFile({ directory, name }, [directory]), /already in use/);
  assert.equal(fs.readFileSync(file.path, 'utf8'), 'hello');
  for (const bad of ['', '..', '.', '../out', '..\\out', '/root/file', 'a/b', 'C:\\text']) {
    await assert.rejects(createFile({ directory, name: bad }, [directory]));
  }
  const link = path.join(directory, 'link');
  fs.symlinkSync(root, link, 'junction');
  await assert.rejects(createFile({ directory: link, name: 'outside' }, [directory]), /outside workspace/);
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'hello');
  await assert.rejects(saveFile({ ...saved, path: path.join(link, 'outside.txt'), content: 'bad' }, [directory]), /outside workspace/);
  for (const value of [Buffer.from([0, 1]), Buffer.from([0xff, 0xee]), Buffer.alloc(2 * 1024 * 1024 + 1, 'a')]) {
    fs.writeFileSync(file.path, value);
    assert.equal((await readFileView(file.path, [directory])).revision, undefined);
  }
});
