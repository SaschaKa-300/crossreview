// End to end, on every OS in CI (including Windows): start the server with a fake agent CLI found on
// PATH, chat with it through the WebSocket, let it name the thread, see the diff, and commit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IS_WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}; last: ${last}`);
}

test('chat, auto-name, diff, commit and terminal review with fake agents', { timeout: 120000 }, async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-e2e-')));
  const home = path.join(tmp, 'home');
  const ws = path.join(tmp, 'ws');
  const repo = path.join(ws, 'app');
  const bin = path.join(tmp, 'CLI tools ü');
  for (const d of [home, repo, bin]) fs.mkdirSync(d, { recursive: true });
  const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'e2e@example.com');
  git('config', 'user.name', 'E2E');
  fs.writeFileSync(path.join(repo, 'login.js'), 'export const ok = 1;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');

  const fake = path.join(root, 'test/fixtures/fake-agent.mjs');
  let command;
  if (IS_WIN) {
    // Like an npm-installed CLI: a .cmd shim on PATH, found by name.
    fs.writeFileSync(path.join(bin, 'fakeagent.cmd'), `@"${process.execPath}" "${fake}" %*\r\n`);
    command = 'fakeagent';
  } else {
    fs.writeFileSync(path.join(bin, 'fakeagent'), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
    command = `"${path.join(bin, 'fakeagent')}"`;
  }
  const profile = path.join(tmp, 'mock-profile');
  const mock = path.join(tmp, IS_WIN ? 'claude.cmd' : 'claude');
  fs.copyFileSync(path.join(bin, IS_WIN ? 'fakeagent.cmd' : 'fakeagent'), mock);
  const gravity = path.join(bin, IS_WIN ? 'agy.cmd' : 'agy');
  if (IS_WIN) {
    fs.writeFileSync(gravity, '@echo updater-disabled=%AGY_CLI_DISABLE_AUTO_UPDATE%\r\n' + fs.readFileSync(mock, 'utf8'));
  } else fs.copyFileSync(mock, gravity);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    workspaceRoot: ws, trackUsage: false, prompts: { review: 'Review this branch.', feedback: 'Please address the findings.' },
    agents: [{ id: 'fake', name: 'Fake', command, nameCommand: `${command} -p {prompt}`, enabled: true },
      { id: 'check', name: 'Checker', command: `${command} --reviewer`, enabled: true },
      { id: 'gravity', name: 'Antigravity', command: `"${gravity}"`, enabled: true },
      { id: 'sleep', name: 'Sleeper', command: `"${mock}" --profile "${profile}"`, enabled: true }],
  }));

  const port = 20000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, AW_HOME: home, CLAUDE_CONFIG_DIR: profile, PORT: String(port), CROSSREVIEW_NAME_DELAY_MS: '300' };
  if (IS_WIN) env.PATH = `${bin};${env.PATH || env.Path}`;
  const server = spawn(process.execPath, [path.join(root, 'server/index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  const H = { 'Content-Type': 'application/json', 'X-Workbench': '1', Origin: base };
  const api = async (method, url, body) => {
    const r = await fetch(base + url, { method, headers: H, body: body && JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(`${method} ${url}: ${JSON.stringify(j)}`);
    return j;
  };
  let sock;
  try {
    await until(() => log.includes('running at'), 20000, `server start (log: ${log})`);
    const st = await api('GET', '/api/state');
    assert.equal(st.config.prompts.feedback, 'Please address the findings.\n\n{{reviews}}');
    const r = st.repos.find((x) => x.name === 'app');
    assert.ok(r, `repo discovered: ${JSON.stringify(st.repos)}`);

    await assert.rejects(api('POST', '/api/repos', { path: '' }), /Enter a folder path/);
    await assert.rejects(api('POST', '/api/repos', { path: path.join(repo, 'login.js') }), /No such folder/);
    await assert.rejects(api('POST', '/api/reveal', { path: path.join(home, 'config.json') }), /outside workspace/);
    await assert.rejects(api('POST', '/api/reveal', { path: 'relative.txt' }), /absolute workspace path/);
    const added = await api('POST', '/api/repos', { path: `"${repo}"` });
    assert.equal(added.path, repo);
    const doctor = await api('GET', '/api/doctor');
    assert.ok(doctor.shell);
    assert.ok(doctor.agents[0].found, JSON.stringify(doctor.agents[0]));
    assert.ok(doctor.agents[0].program.includes('CLI tools ü'));
    const thread = await api('POST', '/api/threads', { repo: r.path });
    assert.equal(thread.dev, null);
    const id = `${thread.id}|fake`;
    sock = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: base });
    let out = '', instance, continuation;
    const grids = [];
    sock.on('message', (m) => {
      const x = JSON.parse(m);
      if (x.type === 'replay' && x.id === id) instance = x.instance;
      if (x.type === 'grid' && x.id === id) grids.push([x.instance, x.cols, x.rows]);
      if (x.type === 'replay' && x.continued) continuation = x;
      if (x.type === 'output' || x.data) out += x.data || '';
    });
    await new Promise((res, rej) => { sock.on('open', res); sock.on('error', rej); });
    for (const bad of [null, { type: 'review-ready', id: 1 }, { type: 'attach', id: {} }]) {
      sock.send(JSON.stringify(bad));
    }
    sock.send(JSON.stringify({ type: 'attach', id, cols: 100, rows: 30 }));
    await until(() => out.includes('FAKE READY'), 30000, `agent start (output: ${JSON.stringify(out.slice(-800))})`);

    // A client sending an invalid frame must not take down the live PTY.
    const broken = new WebSocket(base.replace('http:', 'ws:') + '/ws', { origin: base });
    await new Promise((resolve, reject) => {
      broken.on('open', () => broken.send('invalid frame', { mask: false }));
      broken.on('error', reject);
      broken.on('close', resolve);
    });
    sock.send(JSON.stringify({ type: 'input', id, data: '\x1b' }));

    // The composer follows the same developer selection and title path as
    // direct typing. It must not merge a message into an unfinished prompt.
    const message = (text) => api('POST', '/api/terminal/message', { id, instance, text });
    assert.ok(instance);
    await assert.rejects(message('  \n'), /Enter a message/);
    await assert.rejects(api('POST', '/api/terminal/message', { id, instance: 'stale', text: 'old' }), /Terminal changed/);
    assert.equal((await api('GET', '/api/threads/' + thread.id)).dev, null);
    await message('please fix the login bug');
    await until(() => out.includes('you said: please fix the login bug'), 10000, 'composer submission');
    assert.equal((await api('GET', '/api/threads/' + thread.id)).dev, 'fake');
    // Switch away before the PTY echoes the next edit, then resume at the
    // exact stream offset. Exercise the real transport and ConPTY on Windows.
    sock.send(JSON.stringify({ type: 'input', id, data: 'unfinished' }));
    sock.send(JSON.stringify({ type: 'detach' }));
    const agentOutput = () => api('GET', `/api/terminal/output?t=${thread.id}&agent=fake`);
    await until(async () => (await agentOutput()).data.includes('unfinished'), 10000, 'background edit');
    const offset = out.length;
    sock.send(JSON.stringify({ type: 'attach', id, cols: 100, rows: 30, resume: { instance, offset } }));
    await until(() => continuation, 5000, 'incremental replay');
    assert.equal(continuation.total, offset + continuation.data.length);
    assert.ok(!continuation.data.includes('FAKE READY'));
    await until(() => out.includes('unfinished'), 10000, 'direct terminal draft');
    await assert.rejects(message('keep separate'), /Finish or clear/);
    sock.send(JSON.stringify({ type: 'input', id, data: '\r' }));
    await until(() => out.includes('you said: unfinished'), 10000, 'direct terminal submission');
    assert.ok(!out.includes('keep separate'));
    // Request a real redraw without sending an input character to the agent.
    sock.send(JSON.stringify({ type: 'resize', id, instance: 'stale', cols: 40, rows: 20 }));
    sock.send(JSON.stringify({ type: 'redraw', id, instance }));
    await until(() => grids.length >= 2, 5000, 'terminal redraw');
    assert.deepEqual(grids, [[instance, 101, 30], [instance, 100, 30]]);
    // A picture pasted onto the pane is saved and its path is handed to the agent.
    const up = await fetch(`${base}/api/attachment?id=${encodeURIComponent(id)}&name=image.png`, { method: 'POST', headers: { ...H, 'Content-Type': 'image/png' }, body: Buffer.from([0x89, 0x50, 0x4e, 0x47]) });
    const att = await up.json();
    assert.ok(up.ok && fs.existsSync(att.path) && att.path.endsWith('.png'), JSON.stringify(att));

    const bytes = '{ "name": "sample" }\r\n';
    const jsonFile = await fetch(`${base}/api/attachment?id=${encodeURIComponent(id)}&name=sample.json`,
      { method: 'POST', headers: H, body: bytes });
    assert.equal(fs.readFileSync((await jsonFile.json()).path, 'utf8'), bytes);

    const named = await until(async () => (await api('GET', `/api/threads/${thread.id}`)).title, 40000, 'thread title');
    assert.equal(named, 'Fix the login bug');

    fs.writeFileSync(path.join(repo, 'login.js'), 'export const ok = 2;\n');
    fs.writeFileSync(path.join(repo, 'login.test.js'), 'test\n');
    const changes = await api('GET', '/api/changes');
    const files = changes.find((x) => x.name === 'app').files.map((f) => f.path).sort();
    assert.deepEqual(files, ['login.js', 'login.test.js']);
    const diff = await api('GET', `/api/diff?repo=${encodeURIComponent(r.path)}&file=login.js`);
    assert.match(JSON.stringify(diff), /ok = 2/);

    await api('POST', '/api/jobs', { repo: r.path, kind: 'commit', message: 'Fix "login" bug & add test' });
    await until(() => git('log', '-1', '--format=%s') === 'Fix "login" bug & add test', 30000, 'commit');

    const found = await api('GET', `/api/find?t=${thread.id}&q=login.test`);
    assert.deepEqual(found, [path.join(repo, 'login.test.js')]);
    const preview = await api('POST', '/api/schedules/preview', { cron: 'Every weekday at 7 AM' });
    assert.equal(preview.cron, '0 7 * * 1-5');
    assert.equal(preview.times.length, 3);
    const schedule = await api('POST', '/api/schedules', { name: 'Branch', repo: r.path, cron: '12 5 * * 2', task: 'git rev-parse --abbrev-ref HEAD' });
    const run = await api('POST', `/api/schedules/${schedule.id}/run`, {});
    const result = await until(async () => (await api('GET', '/api/schedules')).history.find((h) => h.id === run.id && h.status !== 'running'), 20000, 'scheduled command');
    assert.equal(result.status, 'ok', result.output);
    assert.ok(result.output.includes(git('rev-parse', '--abbrev-ref', 'HEAD')));
    await api('DELETE', `/api/schedules/${schedule.id}`);

    const bad = await api('POST', '/api/schedules', { name: 'Failure', repo: r.path, cron: 'Every Friday at 7 AM', task: 'exit 1' });
    const failed = await api('POST', `/api/schedules/${bad.id}/run`, {});
    const alert = await until(async () => (await api('GET', '/api/inbox')).events.find((e) => e.run === failed.id), 20000, 'failure in inbox');
    assert.equal(alert.kind, 'failed');
    await api('POST', `/api/inbox/${alert.id}/read`, {});
    assert.ok((await api('GET', '/api/inbox')).events.find((e) => e.id === alert.id).read);
    await api('DELETE', `/api/schedules/${bad.id}`);

    // No browser or review files. A complete terminal answer should survive
    // a preview, reach the developer intact and resolve its alert.
    const checker = `${thread.id}|check`;
    let reviewOut = '', deferred = false, snapshot = '';
    sock.on('message', (m) => {
      const x = JSON.parse(m);
      if (x.id === checker && x.type === 'output') reviewOut += x.data;
      if (x.id === checker && x.type === 'stopped') deferred = true;
      if (x.id === checker && x.type === 'snapshot') snapshot = x.data;
    });
    sock.send(JSON.stringify({ type: 'attach', id: checker, cols: 120, rows: 30 }));
    await until(() => deferred, 5000, 'reviewer deferred by default');
    assert.ok(!(await api('GET', '/api/state')).terminals.some((term) => term.id === checker));
    sock.send(JSON.stringify({ type: 'attach', start: true, id: checker, cols: 120, rows: 30 }));
    await until(() => reviewOut.includes('FAKE READY'), 30000, 'reviewer start');
    const loop = (action) => `/api/loop/${action}?t=${thread.id}`;
    sock.send(JSON.stringify({ type: 'input', id: checker, data: 'unfinished review' }));
    await until(() => reviewOut.includes('unfinished review'), 5000, 'reviewer draft');
    await assert.rejects(api('POST', loop('review'), { reviewers: ['check'] }), /clear the input in the Checker/);
    sock.send(JSON.stringify({ type: 'input', id: checker, data: '\r' }));
    await until(() => reviewOut.includes('you said: unfinished review'), 5000, 'draft submitted');
    await api('POST', loop('review'), { reviewers: ['check'] });
    const expected = 'First finding.\n\nSecond finding.\n\nLast paragraph.';
    if (IS_WIN) {
      // ConPTY can represent newlines as cursor moves. Use the same message
      // the browser sends once xterm has rendered the reply.
      await until(() => reviewOut.includes('Last paragraph.'), 15000, 'reviewer output');
      const t = await api('GET', `/api/threads/${thread.id}`);
      sock.send(JSON.stringify({ type: 'review-ready', id: checker, reviewId: t.history.at(-1).reviewId, text: expected }));
    }
    const text = await until(async () => (await api('GET', loop('reviews'))).check?.text, 20000, 'terminal review');
    assert.equal(text, expected);
    const reviewPreview = (await api('GET', loop('reviews') + '&output=1')).check;
    assert.equal(reviewPreview.scoped, true);
    assert.equal(reviewPreview.reply, expected);
    assert.equal(reviewPreview.output.split('Last paragraph.').length, 2);
    const ready = async () => (await api('GET', '/api/inbox')).events.some((e) => e.kind === 'reviewed' && e.agent === 'check');
    const draft = await api('POST', loop('feedback'), { preview: true });
    assert.equal(draft.prompt, 'Please address the findings.\n\n### Review from Checker\n\n' + text);
    await api('PUT', '/api/config', { ...st.config, prompts: { ...st.config.prompts, feedback: 'Fix these issues.' } });
    const full = await api('POST', loop('feedback'), { preview: true, overrides: { check: 'Tool output\n' + text } });
    assert.equal(full.prompt, 'Fix these issues.\n\n### Review from Checker\n\nTool output\n' + text);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'config.json'))).prompts.feedback, 'Fix these issues.\n\n{{reviews}}');
    assert.ok(await ready());
    let devOut = '';
    sock.on('message', (m) => {
      const x = JSON.parse(m);
      if (x.id === id && x.type === 'output') devOut += x.data;
    });
    sock.send(JSON.stringify({ type: 'input', id, data: 'pending developer draft' }));
    await until(() => devOut.includes('pending developer draft'), 5000, 'developer draft');
    await assert.rejects(api('POST', loop('feedback'), {}), /clear the input in the Fake/);
    sock.send(JSON.stringify({ type: 'input', id, data: '\r' }));
    await until(() => devOut.includes('you said: pending developer draft'), 5000, 'draft submitted');
    // Cancel between paste and Enter. No phantom delivery or lost review.
    const interrupt = data => {
      const m = JSON.parse(data);
      if (m.id !== id || m.type !== 'mark') return;
      sock.off('message', interrupt);
      sock.send(JSON.stringify({ type: 'input', id, data: '\x15' }));
    };
    sock.on('message', interrupt);
    await assert.rejects(api('POST', loop('feedback'), { text: 'cancel delivery' }), /interrupted/);
    assert.equal((await api('GET', '/api/threads/' + thread.id)).round, 1);
    assert.ok(await ready());
    await api('POST', loop('feedback'), {});
    await until(() => /First finding\.[\s\S]*Second finding\.[\s\S]*Last paragraph\./.test(devOut), 15000, 'all findings in developer pane');
    assert.ok(!await ready());
    assert.equal((await api('GET', `/api/threads/${thread.id}`)).round, 2);

    // Opt in for this thread. Disabling while pending must cancel the
    // send, and an old preview must never deliver the same round twice.
    const optIn = (autoFeedback) => api('PATCH', `/api/threads/${thread.id}`, { autoFeedback });
    const automatic = async (cancel = false) => {
      reviewOut = '';
      const result = await api('POST', loop('review'), { reviewers: ['check'], autoFeedback: true });
      assert.equal(result.automatic, true);
      if (cancel) await optIn(false);
      const reviewId = (await api('GET', `/api/threads/${thread.id}`)).history.at(-1).reviewId;
      await until(() => reviewOut.includes('Last paragraph.'), 15000, 'reviewer finished');
      sock.send(JSON.stringify({ type: 'review-ready', id: checker, reviewId, text: expected }));
      return reviewId;
    };
    await until(async () => (await api('GET', '/api/inbox')).states[id] === 'ready', 15000, 'developer idle');
    await optIn(true);
    await automatic(true);
    await sleep(3000);
    assert.equal((await api('GET', `/api/threads/${thread.id}`)).round, 2);
    await optIn(true);
    const sent = await automatic();
    await until(async () => (await api('GET', `/api/threads/${thread.id}`)).round === 3, 15000, 'automatic feedback');
    const delivered = (await api('GET', `/api/threads/${thread.id}`)).history.at(-1);
    assert.equal(delivered.automatic, true);
    await assert.rejects(api('POST', loop('feedback'), { reviewId: sent, text: 'duplicate' }), /already sent/);

    // Stopped panes replay their transcript without spawning a new process.
    sock.send(JSON.stringify({ type: 'resize', id: checker, cols: 77, rows: 28 }));
    const historyUrl = `/api/terminal/output?t=${thread.id}&agent=check`;
    await until(async () => (await api('GET', historyUrl)).sizes.at(-1)?.[1] === 77, 5000, 'resized terminal');
    await api('POST', '/api/terminal/stop', { id: checker });
    const recorded = await api('GET', historyUrl);
    assert.deepEqual(recorded.sizes[0], [0, 120, 30]);
    assert.deepEqual(recorded.sizes.at(-1).slice(1), [77, 28]);
    assert.ok(recorded.data.includes('Last paragraph.'));
    const manual = await api('GET', `/api/loop/reviews?t=${thread.id}&output=1&agent=check`);
    assert.match(manual.check.output, /Last paragraph\./);
    assert.equal(manual.check.scoped, false);
    sock.send(JSON.stringify({ type: 'attach', id: checker, cols: 120, rows: 30 }));
    await until(() => snapshot.includes('Last paragraph.'), 5000, 'read-only transcript');
    assert.ok(!(await api('GET', '/api/state')).terminals.some((term) => term.id === checker));
    assert.equal((await api('GET', '/api/threads?q=paragraph'))[0].id, thread.id);

    // Complete a real PTY turn. Release the process, keep its transcript, then
    // verify the replacement process was launched with the exact same ID.
    const sleeper = `${thread.id}|sleep`;
    let cli = '', previous = '';
    sock.on('message', (m) => {
      const x = JSON.parse(m);
      if (x.id !== sleeper) return;
      if (x.type === 'output') cli += x.data;
      if (x.type === 'snapshot') previous = x.data;
    });
    const attach = (start) => sock.send(JSON.stringify({ type: 'attach', id: sleeper, start, cols: 120, rows: 30 }));
    attach(true);
    await until(() => cli.includes('FAKE READY'), 30000, 'mock Claude start');
    const session = JSON.parse(fs.readFileSync(path.join(home, 'sessions', thread.id + '_sleep.json'))).claude;
    sock.send(JSON.stringify({ type: 'input', id: sleeper, data: 'finish this' }));
    sock.send(JSON.stringify({ type: 'input', id: sleeper, data: '\r' }));
    await until(() => cli.includes('you said: finish this'), 10000, 'mock Claude answer');
    const patch = (phase) => api('PATCH', `/api/threads/${thread.id}`, { phase });
    await patch('complete');
    await until(async () => !(await api('GET', '/api/state')).terminals.some((term) => term.id === sleeper),
      30000, 'completed agent put to sleep');
    await patch('implementing');
    attach(false);
    await until(() => previous.includes('finish this'), 10000, 'restored transcript');
    await until(() => cli.includes('RESUMED ' + session), 30000, 'exact session resume');

    // File writes use the same local-only API on the Windows portable build.
    const folder = await api('POST', '/api/folder', { directory: r.path, name: 'Project notes' });
    const tree = await api('GET', '/api/tree?path=' + encodeURIComponent(r.path));
    assert.deepEqual(tree.find(entry => entry.name === 'Project notes'), folder);
    assert.equal(folder.dir, true);
    await assert.rejects(api('POST', '/api/folder', { directory: r.path, name: folder.name }), /already in use/);
    const empty = await api('POST', '/api/file', { directory: r.path, name: 'new notes.md' });
    const updated = await api('PUT', '/api/file', { path: empty.path, revision: empty.revision, content: '# New notes\n' });
    const opened = await api('GET', '/api/file?preview=1&path=' + encodeURIComponent(empty.path));
    assert.equal(opened.revision, updated.revision);
    assert.match(opened.preview.body, /<h1>New notes/);
    await assert.rejects(api('PUT', '/api/file', { path: empty.path, revision: empty.revision, content: 'stale' }), /changed on disk/);
    await assert.rejects(api('POST', '/api/file', { directory: r.path, name: 'new notes.md' }), /already in use/);

    // Interactive pages use a separate virtual host with only their local
    // web files, including large reports that exceed the source editor limit.
    const report = path.join(folder.path, 'Report #1 ü.html');
    fs.writeFileSync(report, '<!doctype html>' + ' '.repeat(2 * 1024 * 1024) + '<p>Last row</p>');
    fs.writeFileSync(path.join(folder.path, '.hidden.json'), '{}');
    fs.writeFileSync(path.join(folder.path, 'rows.json'), '[1,2,3]');
    fs.symlinkSync(home, path.join(folder.path, 'link'), IS_WIN ? 'junction' : 'dir');
    const htmlSession = await api('POST', '/api/html-preview', { path: report });
    const previewUrl = new URL(htmlSession.url);
    const requestPreview = (resource, headers = {}) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: resource, headers: { Host: previewUrl.host, ...headers } }, response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { body += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, body, headers: response.headers }));
      }).on('error', reject);
    });
    const reportPage = await requestPreview(previewUrl.pathname);
    assert.equal(reportPage.status, 200);
    assert.ok(reportPage.body.endsWith('<p>Last row</p>'));
    assert.match(reportPage.headers['content-security-policy'], /sandbox .*allow-scripts/);
    assert.equal((await requestPreview('/rows.json?v=1')).body, '[1,2,3]');
    for (const resource of ['/api/state', '/.hidden.json', '/link/config.json', '/%2e%2e/login.js', '/missing.js']) {
      assert.equal((await requestPreview(resource)).status, 404);
    }
    assert.equal((await requestPreview('/rows.json', { Origin: 'https://example.org' })).status, 404);
    await assert.rejects(api('POST', '/api/html-preview', { path: path.join(repo, 'login.js') }), /HTML file/);
    await api('DELETE', '/api/html-preview/' + htmlSession.id);
    assert.equal((await requestPreview('/rows.json')).status, 403);
    fs.unlinkSync(path.join(folder.path, 'link'));

    // The browser streams the media separately, including partial PDF requests.
    const media = (name) => base + '/api/file/media?path=' + encodeURIComponent(path.join(repo, name));
    const pdf = 'Report #1 ü.pdf';
    fs.writeFileSync(path.join(repo, pdf), '%PDF-1.7\n%%EOF\n');
    const range = await fetch(media(pdf), { headers: { Range: 'bytes=0-4' } });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-type'), 'application/pdf');
    assert.equal(await range.text(), '%PDF-');
    const vector = '<svg xmlns="http://www.w3.org/2000/svg"/>';
    fs.writeFileSync(path.join(repo, 'logo.svg'), vector);
    const svg = await fetch(media('logo.svg'));
    assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
    assert.match(svg.headers.get('content-security-policy'), /sandbox; default-src 'none'/);
    assert.equal(svg.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await svg.text(), vector);
    assert.equal((await fetch(media('login.js'))).status, 400);
    assert.equal((await fetch(media(pdf), { headers: { Origin: 'https://example.org' } })).status, 403);
    const decoder = await fetch(base + '/vendor/magick/x86/magick.wasm', { headers: { Range: 'bytes=0-3' } });
    assert.equal(decoder.status, 206);
    assert.equal(decoder.headers.get('content-type'), 'application/wasm');
    assert.equal(await decoder.text(), '\0asm');

    // An explicit plain shell must never receive review text as executable input.
    await api('POST', '/api/terminal/restart', { id, shellOnly: true });
    await assert.rejects(api('POST', `/api/loop/feedback?t=${thread.id}`, { text: 'comments' }), /Start Fake/);
    assert.equal((await api('GET', `/api/threads/${thread.id}`)).round, 3);

    // Switching back must not silently launch another Antigravity conversation.
    const old = await api('POST', '/api/threads', { repo: r.path, title: 'First task' });
    const agy = old.id + '|gravity';
    const send = (type, options = {}) => sock.send(JSON.stringify({ type, id: agy, ...options }));
    const current = async () => (await api('GET', '/api/state')).terminals.find(t => t.id === agy);
    const messages = [];
    sock.on('message', data => {
      const m = JSON.parse(data);
      if (m.id === agy) messages.push(m);
    });
    send('attach', { start: true, cols: 120, rows: 30 });
    const output = () => messages.map(m => m.data).join('');
    await until(() => output().includes('FAKE READY'), 20000, 'Antigravity started');
    if (IS_WIN) assert.match(output(), /updater-disabled=true/);
    send('input', { data: 'first task\r' });
    await until(() => output().includes('you said: first task'), 10000, 'Antigravity reply');
    const original = await current();
    assert.match(original.command, / --effort medium$/);
    send('detach');
    send('attach');
    await until(() => messages.some(m => m.type === 'replay' && m.data.includes('first task')), 5000, 'live pane');
    assert.equal((await current()).pid, original.pid);
    send('input', { data: '/test-exit\r' });
    send('detach');
    await until(async () => (await current())?.exited, 10000, 'background exit');
    send('attach');
    const ended = await until(() => messages.find(m => m.type === 'replay' && m.exited), 5000, 'exited pane');
    assert.match(ended.data, /you said: first task/);
    assert.equal((await current()).pid, original.pid);
    await api('PATCH', '/api/threads/' + old.id, { archived: true });
    messages.length = 0;
    send('attach');
    await until(() => messages.some(m => m.type === 'stopped' && m.history), 5000, 'cold pane');
    assert.ok(messages.some(m => m.type === 'snapshot' && m.data.includes('you said: first task')));
    assert.equal(await current(), undefined);
    send('attach', { start: true });
    await until(async () => (await current())?.pid, 10000, 'explicit restart');

    // Permission defaults apply only to new interactive Codex chats.
    const codex = path.join(bin, IS_WIN ? 'codex.cmd' : 'codex');
    fs.copyFileSync(mock, codex);
    const cfg = (await api('GET', '/api/state')).config;
    const agent = { id: 'codex', name: 'Codex', command: '"' + codex + '"' };
    cfg.agents.push(agent);
    const codexId = thread.id + '|codex';
    const restartCodex = async () => {
      await api('PUT', '/api/config', cfg);
      await api('POST', '/api/terminal/restart', { id: codexId });
      return (await api('GET', '/api/state')).terminals.find(t => t.id === codexId).command;
    };
    assert.equal(await restartCodex(), agent.command + ' --no-alt-screen -c model_reasoning_effort=medium');
    agent.approveForMe = true;
    cfg.codexInline = false;
    assert.equal(await restartCodex(), agent.command + ' --approve-for-me -c model_reasoning_effort=medium');
    const rollout = path.join(home, 'rollout.jsonl');
    fs.writeFileSync(rollout, '');
    fs.writeFileSync(path.join(home, 'sessions', thread.id + '_codex.json'), JSON.stringify({ codex: 'abc-123', codexFile: rollout }));
    assert.equal(await restartCodex(), agent.command + ' resume abc-123 -c model_reasoning_effort=medium');
    cfg.resumeSessions = false;
    agent.command += ' --sandbox read-only';
    assert.equal(await restartCodex(), agent.command);

    if (!IS_WIN) {
      send('input', { data: 'before hangup\r' });
      await until(() => output().includes('you said: before hangup'), 10000, 'last reply');
      const exited = new Promise(resolve => server.once('exit', resolve));
      server.kill('SIGHUP');
      assert.equal(await exited, 0);
      const saved = fs.readFileSync(path.join(home, 'transcripts', old.id + '--gravity.log'), 'utf8');
      assert.ok(saved.includes('you said: before hangup'));
    }
  } finally {
    sock?.close();
    server.kill();
    await sleep(500);
    if (process.exitCode && log) console.log(log);
  }
});

test('Windows folder picker code compiles', { skip: !IS_WIN }, async () => {
  const { winPickerScript, WIN_PICKER_CS } = await import('../server/picker.js');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', winPickerScript()], {
    env: { ...process.env, AW_PICKER_CS: WIN_PICKER_CS, AW_PICKER_COMPILE_ONLY: '1' }, encoding: 'utf8',
  });
  assert.match(out, /compiled/);
});
