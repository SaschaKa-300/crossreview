import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { isInside } from './git.js';

const execute = promisify(execFile);

// Check both the requested path and the resolved path, including junctions.
// A removed file in Changes can still have an existing containing directory.
export async function revealTarget(input, roots) {
  if (typeof input !== 'string' || !path.isAbsolute(input)) throw new Error('Expected an absolute workspace path');
  let target = path.resolve(input);
  const candidates = roots.filter((root) => isInside(root, target));
  if (!candidates.length) throw new Error('Path outside workspace');
  let stat;
  try { stat = await fs.lstat(target); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    target = path.dirname(target);
    stat = await fs.stat(target);
    if (!stat.isDirectory()) throw new Error('Folder no longer exists');
  }
  const real = await fs.realpath(target);
  for (const root of candidates) {
    if (!isInside(root, target)) continue;
    const base = await fs.realpath(root).catch(() => null);
    if (base && isInside(base, real)) return { target, folder: stat.isDirectory() };
  }
  throw new Error('Path outside workspace');
}

export async function reveal({ target, folder }, { platform = process.platform, launch = spawn, run = execute } = {}) {
  if (platform === 'win32') {
    // Explorer expects the quotes around the path only, after the comma.
    // It may reuse a window or keep running, so wait only for process startup.
    if (target.includes('"')) throw new Error('Invalid Windows path');
    const explorer = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
    return new Promise((resolve, reject) => {
      const child = launch(explorer, [folder ? `"${target}"` : `/select,"${target}"`], {
        windowsVerbatimArguments: true, stdio: 'ignore',
      });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
  }
  if (platform === 'darwin') {
    await run('/usr/bin/open', folder ? [target] : ['-R', target]);
    return;
  }
  if (!folder) {
    const uri = pathToFileURL(target).href.replaceAll(',', '%2C');
    try {
      await run('dbus-send', ['--session', '--print-reply', '--reply-timeout=2000',
        '--dest=org.freedesktop.FileManager1', '/org/freedesktop/FileManager1',
        'org.freedesktop.FileManager1.ShowItems', 'array:string:' + uri, 'string:']);
      return;
    } catch { /* The desktop may not implement ShowItems. */ }
  }
  await run('xdg-open', [folder ? target : path.dirname(target)]);
}
