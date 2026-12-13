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
    // The modern Explorer-style folder dialog (IFileOpenDialog), parented to the browser window so it
    // opens in front. If C# can't be compiled here (e.g. Constrained Language Mode), fall back to the
    // classic folder tree. The C# source travels in an env var so the command line has no double quotes.
    const env = { ...process.env, AW_PICKER_CS: WIN_PICKER_CS, AW_PICKER_MULTI: multiple ? '1' : '0', AW_PICKER_TITLE: prompt, AW_PICKER_START: start || '' };
    return runWin(winPickerScript(), env).then(split);
  }
  return run('zenity', ['--file-selection', '--directory', `--title=${prompt}`, ...(multiple ? ['--multiple', '--separator=\n'] : []), ...(start ? [`--filename=${start}/`] : [])])
    .catch(() => run('kdialog', ['--getexistingdirectory', start || os.homedir()]))
    .catch(() => { throw new Error('No folder picker found. Install zenity or kdialog, or type the path.'); })
    .then(split);
}

function runWin(script, env) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], { env, timeout: 10 * 60 * 1000, windowsHide: true }, (err, stdout, stderr) => {
      if (err && !stdout) return reject(new Error(String(stderr || err.message).trim()));
      resolve(stdout);
    });
  });
}

/** PowerShell for the Windows picker. Exported for tests: with AW_PICKER_COMPILE_ONLY=1 it only compiles the dialog code. */
export function winPickerScript() {
  return [
    '$ErrorActionPreference = \'Stop\'',
    'try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}',
    'try {',
    '  Add-Type -TypeDefinition $env:AW_PICKER_CS -Language CSharp',
    '  if ($env:AW_PICKER_COMPILE_ONLY) { \'compiled\'; exit 0 }',
    '  [AwPicker]::Pick($env:AW_PICKER_TITLE, $env:AW_PICKER_START, ($env:AW_PICKER_MULTI -eq 1))',
    '} catch {',
    '  if ($env:AW_PICKER_COMPILE_ONLY) { throw }',
    '  Add-Type -AssemblyName System.Windows.Forms',
    '  $f = New-Object System.Windows.Forms.FolderBrowserDialog',
    '  $f.Description = $env:AW_PICKER_TITLE',
    '  if ($env:AW_PICKER_START) { $f.SelectedPath = $env:AW_PICKER_START }',
    '  $owner = New-Object System.Windows.Forms.Form -Property @{TopMost = $true}',
    '  if ($f.ShowDialog($owner) -eq \'OK\') { $f.SelectedPath }',
    '}',
  ].join('\n');
}

export const WIN_PICKER_CS = `
using System;
using System.Runtime.InteropServices;
public static class AwPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class FileOpenDialogCo {}
  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
    void GetAttributes(uint mask, out uint attribs);
    void Compare(IShellItem psi, uint hint, out int order);
  }
  [ComImport, Guid("d57c7288-d4ad-4768-be02-9d969532d960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(uint c, IntPtr specs);
    void SetFileTypeIndex(uint i);
    void GetFileTypeIndex(out uint i);
    void Advise(IntPtr events, out uint cookie);
    void Unadvise(uint cookie);
    void SetOptions(uint fos);
    void GetOptions(out uint fos);
    void SetDefaultFolder(IShellItem si);
    void SetFolder(IShellItem si);
    void GetFolder(out IShellItem si);
    void GetCurrentSelection(out IShellItem si);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void GetResult(out IShellItem si);
    void AddPlace(IShellItem si, uint where);
    void SetDefaultExtension(IntPtr ext);
    void Close(int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr filter);
    void GetResults(out IShellItemArray items);
  }
  [ComImport, Guid("b63ea76d-1f85-456f-a19c-48159efa858b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItemArray {
    void BindToHandler(IntPtr bc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetPropertyStore(int flags, ref Guid riid, out IntPtr ppv);
    void GetPropertyDescriptionList(IntPtr key, ref Guid riid, out IntPtr ppv);
    void GetAttributes(int flags, uint mask, out uint attrs);
    void GetCount(out uint count);
    void GetItemAt(uint index, out IShellItem item);
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, ref Guid riid, out IShellItem item);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  public static string[] Pick(string title, string start, bool multiple) {
    IFileOpenDialog d = (IFileOpenDialog)new FileOpenDialogCo();
    uint opts; d.GetOptions(out opts);
    d.SetOptions(opts | 0x20 | 0x40 | (multiple ? 0x200u : 0u)); // folders, filesystem, optional multi-select
    if (!string.IsNullOrEmpty(title)) d.SetTitle(title);
    if (!string.IsNullOrEmpty(start)) {
      try { Guid g = typeof(IShellItem).GUID; IShellItem si; SHCreateItemFromParsingName(start, IntPtr.Zero, ref g, out si); d.SetFolder(si); } catch {}
    }
    int hr = d.Show(GetForegroundWindow());
    if (hr != 0) return new string[0];
    IShellItemArray items; d.GetResults(out items);
    uint count; items.GetCount(out count);
    string[] paths = new string[count];
    for (uint i = 0; i < count; i++) {
      IShellItem item; items.GetItemAt(i, out item);
      item.GetDisplayName(0x80058000, out paths[i]); // SIGDN_FILESYSPATH
    }
    return paths;
  }
}
`;

export function split(out) {
  return String(out || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => (p.length > 1 && !/^[a-z]:[\\/]$/i.test(p) ? p.replace(/[\\/]+$/, '') : p));
}
