// node-pty ships a `spawn-helper` binary for macOS that sometimes loses its
// execute bit during install, which makes every spawn fail with
// "posix_spawnp failed". Restore it.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let root;
try {
  root = path.dirname(require.resolve('node-pty/package.json'));
} catch {
  process.exit(0);
}
for (const dir of ['prebuilds/darwin-arm64', 'prebuilds/darwin-x64', 'build/Release']) {
  const helper = path.join(root, dir, 'spawn-helper');
  try {
    fs.chmodSync(helper, 0o755);
  } catch {}
}
