import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('a terminal runs a command through the platform shell', async () => {
  process.env.AW_HOME ||= fs.mkdtempSync(path.join(os.tmpdir(), 'aw-smoke-'));
  const { TerminalManager } = await import('../server/pty.js');
  const terms = new TerminalManager();
  const out = await new Promise((resolve, reject) => {
    const t = terms.start('smoke|a', { command: 'echo workbench-ok', cwd: os.tmpdir(), name: 'smoke' });
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`no output, got: ${JSON.stringify(buf.slice(-500))}`)), 20000);
    t.proc.onData((d) => {
      buf += d;
      if (/workbench-ok/.test(buf.replace(/echo workbench-ok/g, ''))) { clearTimeout(timer); resolve(buf); }
    });
  });
  terms.killAll();
  clearInterval(terms.flusher);
  assert.match(out, /workbench-ok/);
});

test('server starts and serves state', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-srv-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [path.join(root, 'server/index.js')], { env: { ...process.env, AW_HOME: home, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server did not start')), 15000);
      child.stdout.on('data', (d) => { if (String(d).includes('running at')) { clearTimeout(timer); resolve(); } });
      child.on('exit', (c) => reject(new Error(`server exited ${c}`)));
    });
    const st = await (await fetch(`http://localhost:${port}/api/state`)).json();
    assert.ok(Array.isArray(st.agents) && st.agents.length === 3);
    const page = await (await fetch(`http://localhost:${port}/`)).text();
    assert.match(page, /repo-switch/);
    const xterm = await fetch(`http://localhost:${port}/vendor/xterm/lib/xterm.mjs`);
    assert.equal(xterm.status, 200);
    // Requests from other sites are refused.
    const evil = await fetch(`http://localhost:${port}/api/threads`, { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json', 'X-Workbench': '1' }, body: '{}' });
    assert.equal(evil.status, 403);
  } finally {
    child.kill();
  }
});
