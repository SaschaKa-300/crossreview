import { execFile } from 'node:child_process';
import os from 'node:os';

/**
 * Open the operating system's own folder picker (Finder / Explorer) on the machine running the
 * server, which is the user's own machine. Resolves to an array of absolute paths ([] if cancelled).
 */
export function pickFolders({ prompt = 'Choose a folder', multiple = false, start } = {}) {
  const run = (cmd, args) => new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 10 * 60 * 1000, windowsHide: true }, (err, stdout, stderr) => {
      if (err && /cancel|-128/i.test(String(stderr) + err.message)) return resolve('');
      if (err && err.code === 1 && !stdout) return resolve(''); // zenity/kdialog cancel
      if (err) return reject(new Error(stderr || err.message));
      resolve(stdout);
    });
  });
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  if (process.platform === 'darwin') {
    const loc = start ? ` default location (POSIX file "${esc(start)}")` : '';
    const script = multiple
      ? `set fs to choose folder with prompt "${esc(prompt)}"${loc} with multiple selections allowed
set out to ""
repeat with f in fs
set out to out & POSIX path of f & linefeed
end repeat
return out`
      : `POSIX path of (choose folder with prompt "${esc(prompt)}"${loc})`;
    // `activate` brings the dialog in front of the browser window.
    return run('osascript', ['-e', `tell me to activate\n${script}`]).then(split);
  }
  if (process.platform === 'win32') {
    const ps = `
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.FolderBrowserDialog
$f.Description = '${String(prompt).replace(/'/g, "''")}'
$f.UseDescriptionForTitle = $true
${start ? `$f.SelectedPath = '${String(start).replace(/'/g, "''")}'` : ''}
$owner = New-Object System.Windows.Forms.Form -Property @{TopMost = $true}
if ($f.ShowDialog($owner) -eq 'OK') { $f.SelectedPath }`;
    return run('powershell.exe', ['-NoProfile', '-STA', '-Command', ps]).then(split);
  }
  return run('zenity', ['--file-selection', '--directory', `--title=${prompt}`, ...(multiple ? ['--multiple', '--separator=\n'] : []), ...(start ? [`--filename=${start}/`] : [])])
    .catch(() => run('kdialog', ['--getexistingdirectory', start || os.homedir()]))
    .catch(() => { throw new Error('No folder picker found. Install zenity or kdialog, or type the path.'); })
    .then(split);
}

function split(out) {
  return String(out || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => (p.length > 1 ? p.replace(/[\\/]+$/, '') : p));
}
