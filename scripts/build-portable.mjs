// Build the portable Windows folder: Crossreview\Start Crossreview.cmd, its own node.exe, and the app
// with its production dependencies (node-pty ships prebuilt Windows binaries, so nothing is compiled).
// Usage: node scripts/build-portable.mjs [x64|arm64]   → dist/Crossreview-windows-<arch>/
// Runs on any OS; CI builds it on Windows and starts it once as a check.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arch = process.argv[2] || 'x64';
const nodeVersion = process.env.CR_NODE_VERSION || process.version;
const out = path.join(root, 'dist', `Crossreview-windows-${arch}`);
const app = path.join(out, 'app');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(app, { recursive: true });
for (const f of ['server', 'public', 'scripts', 'package.json', 'package-lock.json', 'README.md', 'LICENSE', 'WINDOWS.md']) {
  if (fs.existsSync(path.join(root, f))) fs.cpSync(path.join(root, f), path.join(app, f), { recursive: true });
}
fs.rmSync(path.join(app, 'scripts/build-portable.mjs'), { force: true });

// Production dependencies only, without install scripts (no compiler needed, prebuilt binaries are in the package).
execSync('npm ci --omit=dev --ignore-scripts --no-audit --no-fund', { cwd: app, stdio: 'inherit' });

// Keep only the Windows binaries of node-pty for this architecture.
const pty = path.join(app, 'node_modules/node-pty');
for (const d of ['build', 'deps', 'src', 'third_party', 'scripts', 'node-addon-api']) fs.rmSync(path.join(pty, d), { recursive: true, force: true });
for (const d of fs.readdirSync(path.join(pty, 'prebuilds'))) {
  if (d !== `win32-${arch}`) fs.rmSync(path.join(pty, 'prebuilds', d), { recursive: true, force: true });
}
for (const f of fs.readdirSync(path.join(pty, 'prebuilds', `win32-${arch}`), { recursive: true })) {
  if (String(f).endsWith('.pdb')) fs.rmSync(path.join(pty, 'prebuilds', `win32-${arch}`, f), { force: true });
}

// Its own Node, so the work machine needs no Node install and no admin rights.
fs.mkdirSync(path.join(out, 'node'));
const url = `https://nodejs.org/dist/${nodeVersion}/win-${arch}/node.exe`;
console.log(`Downloading ${url}`);
const res = await fetch(url);
if (!res.ok) throw new Error(`${url}: ${res.status}`);
fs.writeFileSync(path.join(out, 'node/node.exe'), Buffer.from(await res.arrayBuffer()));

const crlf = (s) => s.trim().split('\n').join('\r\n') + '\r\n';
fs.writeFileSync(path.join(out, 'Start Crossreview.cmd'), crlf(`
@echo off
title Crossreview
cd /d "%~dp0app"
"%~dp0node\\node.exe" server\\index.js --open %*
if errorlevel 1 (
  echo.
  echo Crossreview stopped with an error. See the message above.
  pause
)
`));
fs.writeFileSync(path.join(out, 'README.txt'), crlf(`
Crossreview for Windows (portable)

1. Double-click "Start Crossreview.cmd". It opens Crossreview in its own window.
2. Keep the black console window open while you work. Closing it stops the agents.

Nothing is installed and no admin rights are needed. Settings live in %USERPROFILE%\\.crossreview.
More help: app\\WINDOWS.md
`));
console.log(`Built ${out}`);
