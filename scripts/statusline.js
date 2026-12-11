#!/usr/bin/env node
// Status line for Claude Code panes inside Agent Workbench.
// Saves the session JSON (which carries rate_limits) for the workbench, then hands the same
// input to the user's own status line command so their footer looks exactly as usual.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const input = Buffer.concat(chunks).toString('utf8');

try {
  const data = JSON.parse(input);
  const file = process.env.AW_USAGE_FILE;
  if (file && data.rate_limits) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ rate_limits: data.rate_limits, at: Date.now() }));
    fs.renameSync(tmp, file);
  }
  const user = process.env.AW_USER_STATUSLINE;
  if (user) {
    const r = spawnSync(process.env.SHELL || '/bin/sh', ['-c', user], { input, encoding: 'utf8', timeout: 5000 });
    process.stdout.write(r.stdout || '');
  } else {
    const model = data.model?.display_name || '';
    const ctx = data.context_window?.used_percentage;
    process.stdout.write([model, ctx != null ? `ctx ${Math.round(ctx)}%` : ''].filter(Boolean).join(' · '));
  }
} catch {
  // Never break the footer.
}
