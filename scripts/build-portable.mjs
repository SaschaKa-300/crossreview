// Build the portable Windows folder: Crossreview\Start Crossreview.cmd, its own node.exe, and the app
// with its production dependencies (node-pty ships prebuilt Windows binaries, so nothing is compiled).
// Usage: node scripts/build-portable.mjs [x64|arm64]   → dist/Crossreview-windows-<arch>/
// Runs on any OS; CI builds it on Windows and starts it once as a check.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arch = process.argv[2] || 'x64';
if (!['x64', 'arm64'].includes(arch)) throw new Error('Choose x64 or arm64');
const nodeVersion = process.env.CR_NODE_VERSION || process.version;
const out = path.join(root, 'dist', `Crossreview-windows-${arch}`);
const app = path.join(out, 'app');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(app, { recursive: true });
for (const f of ['server', 'public', 'scripts', 'docs', 'package.json', 'package-lock.json', 'README.md', 'LICENSE', 'WINDOWS.md']) {
  if (fs.existsSync(path.join(root, f))) fs.cpSync(path.join(root, f), path.join(app, f), { recursive: true });
}
fs.rmSync(path.join(app, 'scripts/build-portable.mjs'), { force: true });

// Production dependencies only, without install scripts (no compiler needed, prebuilt binaries are in the package).
execSync('npm ci --omit=dev --ignore-scripts --no-audit --no-fund', { cwd: app, stdio: 'inherit' });

// Both browser architectures use the same wasm32 image decoder.
fs.rmSync(path.join(app, 'node_modules/@imagemagick/magick-wasm/dist/x64'), { recursive: true, force: true });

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
const base = `https://nodejs.org/dist/${nodeVersion}/`;
const target = `win-${arch}/node.exe`;
const url = base + target;
const sums = await fetch(base + 'SHASUMS256.txt');
if (!sums.ok) throw new Error(`Could not load Node checksums (${sums.status})`);
const expected = (await sums.text()).split(/\r?\n/).find((s) => s.endsWith('  ' + target))?.split(' ')[0];
if (!expected) throw new Error(`No checksum for ${target}`);
console.log(`Downloading ${url}`);
const res = await fetch(url);
if (!res.ok) throw new Error(`${url}: ${res.status}`);
const binary = Buffer.from(await res.arrayBuffer());
if (createHash('sha256').update(binary).digest('hex') !== expected) throw new Error(`Checksum mismatch for ${target}`);
fs.writeFileSync(path.join(out, 'node/node.exe'), binary);
const license = await fetch(`https://raw.githubusercontent.com/nodejs/node/${nodeVersion}/LICENSE`);
if (!license.ok) throw new Error(`Could not load Node license (${license.status})`);
fs.writeFileSync(path.join(out, 'node/LICENSE.txt'), await license.text());

const crlf = (s) => s.trim().split('\n').join('\r\n') + '\r\n';
fs.writeFileSync(path.join(out, 'Start Crossreview.cmd'), crlf(`
@echo off
setlocal DisableDelayedExpansion
title Crossreview
if not exist "%~dp0node\\node.exe" goto incomplete
if not exist "%~dp0app\\server\\index.js" goto incomplete
echo Starting Crossreview...
set "PATH=%PATH%;%~dp0node"
"%~dp0node\\node.exe" "%~dp0app\\server\\index.js" --open %*
if errorlevel 1 (
  echo.
  echo Crossreview stopped with an error. See the message above.
  pause
  exit /b 1
)
exit /b 0

:incomplete
echo Crossreview is missing files. Choose Extract All on the ZIP, then start it from the extracted folder.
pause
exit /b 1
`));
fs.writeFileSync(path.join(out, 'README.txt'), crlf(`
Crossreview for Windows (portable)

1. Double-click "Start Crossreview.cmd". It opens Crossreview in its own window.
2. Keep this console window open while you work. Closing it stops the agents.
3. In Settings, choose the workspace folder and check your installed agent commands.
4. Use Alt+B to hide the sidebar or Alt+0 to focus a terminal.

Nothing is installed and no admin rights are needed. Settings live in %USERPROFILE%\\.crossreview.
More help: app\\WINDOWS.md
`));
console.log(`Built ${out}`);
