import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

export async function browserProject(t, agents = []) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crossreview-browser-')));
  const workspaceRoot = path.join(home, 'repos');
  const repo = path.join(workspaceRoot, 'project');
  execFileSync('git', ['init', '-q', repo]);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    agents, workspaceRoot, trackUsage: false,
    startOnDemand: false,
  }));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const url = 'http://127.0.0.1:' + port;
  const server = spawn(process.execPath, [path.join(root, 'server/index.js')], {
    env: { ...process.env, AW_HOME: home, PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => server.kill());
  await new Promise((resolve, reject) => {
    server.stdout.on('data', data => { if (data.toString().includes('running at')) resolve(); });
    server.on('exit', code => reject(new Error('Server exited ' + code)));
  });
  const createThread = async title => {
    const response = await fetch(url + '/api/threads', { method: 'POST',
      headers: { 'X-Workbench': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ repo, title }) });
    assert.ok(response.ok);
    return response.json();
  };
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  return { browser, createThread, repo, url };
}
