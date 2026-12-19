import { splitCommand } from './command.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

/**
 * Environment for agent terminals and jobs: start from what a fresh Terminal.app window gets
 * and let the login shell build the rest (PATH, conda, nvm, …). Inheriting the server's own
 * environment leaks whatever launched `npm start` (another Claude Code session, VS Code's
 * terminal, a sandbox) into the agents, which can change how they authenticate.
 */
const KEEP = /^(HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_\w+|SSH_AUTH_SOCK|__CF_USER_TEXT_ENCODING|DISPLAY|XDG_\w+|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS)$/;

export const IS_WIN = process.platform === 'win32';
// agy's updater can open its own console on Windows, even for a hidden
// usage check. Opt out only in Antigravity children launched by Crossreview.
export const AGY_ENV = IS_WIN ? { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : {};
const AGENT_VARS = /^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_AGENT_|CLAUDE_CONFIG_DIR$|CODEX_THREAD|CODEX_SANDBOX|ANTHROPIC_BASE_URL$|VSCODE_|TERM_PROGRAM)/;

export function cleanEnv(extra = {}) {
  if (IS_WIN) {
    // Windows has no login shell that rebuilds PATH, so keep the inherited environment
    // (PATH comes from the registry) and only drop variables of a parent agent session.
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!AGENT_VARS.test(k)) env[k] = v;
    return { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Crossreview', ...extra };
  }
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (KEEP.test(k)) env[k] = v;
  env.HOME ||= os.homedir();
  env.USER ||= os.userInfo().username;
  env.LOGNAME ||= env.USER;
  env.SHELL ||= defaultShell();
  env.LANG ||= 'en_US.UTF-8';
  env.PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'Crossreview';
  return { ...env, ...extra };
}

function onWinPath(exe) {
  for (const dir of (process.env.PATH || '').split(';')) {
    const folder = dir.trim().replace(/^"|"$/g, '');
    if (path.isAbsolute(folder) && isExec(path.join(folder, exe))) return path.join(folder, exe);
  }
  return '';
}

let winShell;
export function defaultShell() {
  if (IS_WIN) return (winShell ||= onWinPath('pwsh.exe') || path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'));
  if (process.env.SHELL) return process.env.SHELL;
  return os.platform() === 'darwin' ? '/bin/zsh' : '/bin/bash';
}

// A finished CLI must not leave a shell ready to execute the next review prompt.
// A plain shell is an explicit pane action.
export function terminalArgs(script) {
  if (IS_WIN) return script ? ['-NoLogo', '-Command', script] : ['-NoLogo'];
  return script ? ['-l', '-i', '-c', script] : ['-l', '-i'];
}

/** Arguments to run one command non-interactively (push, deploy, commit). */
export function jobArgs(command) {
  if (IS_WIN) return ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command];
  return ['-l', '-i', '-c', command];
}

export const COMMIT_COMMAND = IS_WIN
  ? 'git add -A → git commit'
  : 'git add -A && git commit -m "$AW_COMMIT_MSG"';

/** Variables that mean the server was started from inside another agent session. */
export function inheritedAgentVars() {
  return Object.keys(process.env).filter((k) => /^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_AGENT_|CODEX_|ANTHROPIC_|OPENAI_API_KEY$|GEMINI_API_KEY$)/.test(k));
}

const home = os.homedir();
const globDirs = (parent, sub) => {
  try {
    return fs.readdirSync(parent).map((d) => path.join(parent, d, sub));
  } catch {
    return [];
  }
};

/** Places agent CLIs get installed that are often missing from PATH. */
function candidates(name) {
  if (IS_WIN) {
    const appData = process.env.APPDATA || path.join(home, 'AppData/Roaming');
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData/Local');
    const exts = ['.exe', '.cmd', '.bat'];
    const dirs = [
      path.join(home, '.local/bin'), path.join(appData, 'npm'), path.join(home, '.bun/bin'), path.join(home, 'scoop/shims'),
      path.join(local, 'Programs', name), path.join(local, 'Programs', name, 'bin'), path.join(home, `.${name}`, 'bin'),
      path.join(local, name, 'bin'), path.join(local, `${name}-cli`), path.join(local, 'Microsoft/WinGet/Links'),
      path.join(home, '.volta/bin'), path.join(local, 'pnpm'), path.join(process.env.ProgramData || 'C:/ProgramData', 'chocolatey/bin'),
      ...(name === 'agy' ? [path.join(local, 'agy/bin'), path.join(local, 'Programs/Antigravity/bin'), path.join(home, '.antigravity/bin')] : []),
      ...(name === 'copilot' ? [path.join(local, 'copilot-cli')] : []),
      ...(name === 'codex' ? globDirs(path.join(home, '.vscode/extensions'), 'bin/windows-x86_64') : []),
    ];
    return dirs.flatMap((d) => exts.map((e) => path.join(d, name + e)));
  }
  const generic = [
    path.join(home, '.local/bin', name),
    path.join('/opt/homebrew/bin', name),
    path.join('/usr/local/bin', name),
    path.join(home, '.npm-global/bin', name),
    path.join(home, '.bun/bin', name),
    path.join(home, '.volta/bin', name),
    path.join(home, 'Library/pnpm', name),
    path.join(home, '.cargo/bin', name),
    ...globDirs(path.join(home, '.nvm/versions/node'), `bin/${name}`).reverse(),
  ];
  const specific = {
    claude: [path.join(home, '.claude/local/claude')],
    codex: [
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
      path.join(home, 'Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'),
      '/Applications/Codex.app/Contents/Resources/codex',
      ...globDirs(path.join(home, '.vscode/extensions'), 'bin/macos-aarch64/codex'),
      ...globDirs(path.join(home, '.vscode/extensions'), 'bin/macos-x86_64/codex'),
    ],
    agy: [
      path.join(home, '.antigravity/bin/agy'),
      path.join(home, '.agy/bin/agy'),
      '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
      path.join(home, 'Applications/Antigravity.app/Contents/Resources/app/bin/agy'),
    ],
  }[name] || [];
  return [...specific, ...generic];
}

function isExec(p) {
  try {
    if (IS_WIN) return fs.statSync(p).isFile();
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Ask the user's login shell where a command lives. Returns '' when it isn't on PATH. */
export function loginWhich(name) {
  const shell = defaultShell();
  const args = IS_WIN
    ? ['-NoLogo', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-Command ${psQuote(name)} -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source`]
    : ['-l', '-i', '-c', `command -v -- ${shQuote(name)}`];
  return new Promise((resolve) => {
    execFile(shell, args, { env: cleanEnv(), timeout: 15000, windowsHide: true }, (err, stdout) => {
      const line = (stdout || '').trim().split(/\r?\n/).pop()?.trim() || '';
      resolve(!err && line ? line : '');
    });
  });
}

export const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
export const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

function explicitPath(program) {
  if (/^~[\\/]/.test(program)) return path.join(home, program.slice(2));
  return program;
}

const cache = new Map();

/**
 * Resolve an agent command line. If its program is on the login PATH it is used as is,
 * otherwise known install locations are searched and the program is replaced by its full path.
 */
export async function resolveCommand(command) {
  const { program, rest } = splitCommand(command);
  if (!program) return { command: '', found: false, program: '' };
  if (program.includes('/') || program.includes('\\')) {
    const abs = explicitPath(program);
    return { command: (IS_WIN ? psQuote(abs) : shQuote(abs)) + rest, program: abs, found: isExec(abs), via: 'path' };
  }
  if (cache.has(command)) return cache.get(command);
  let result;
  const onPath = await loginWhich(program);
  if (onPath) result = { command, program: onPath, found: true, via: 'PATH' };
  else {
    const hit = candidates(program).find(isExec);
    result = hit
      ? { command: (IS_WIN ? psQuote(hit) : shQuote(hit)) + rest, program: hit, found: true, via: 'search' }
      : { command, program, found: false, via: 'none' };
  }
  cache.set(command, result);
  return result;
}

export function clearResolveCache() {
  cache.clear();
}

/**
 * Build the shell snippet that starts an agent: run it from PATH if the login shell knows it,
 * else from a known install location, else explain what is missing. Synchronous, so the
 * terminal starts immediately.
 */
export function agentLaunchScript(command, name = command, pipeInput = false) {
  const { program, rest } = splitCommand(command);
  if (!program) return '';
  const pipe = IS_WIN && pipeInput
    ? '[Console]::InputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false); [Console]::In.ReadToEnd() | '
    : '';
  if (/[\\/]/.test(program)) {
    const file = explicitPath(program);
    return IS_WIN ? pipe + '& ' + psQuote(file) + rest : shQuote(file) + rest;
  }
  const hit = candidates(program).find(isExec);
  if (IS_WIN) {
    // Only look for programs (.exe/.cmd/.bat), not .ps1 shims: npm installs both, and the .ps1 one
    // fails on machines whose execution policy blocks scripts (the default on Windows clients).
    const msg = `"${program}" was not found on PATH or in the usual install folders. Install it, or set the full path for ${name} in Settings, then press the restart button.`;
    const find = `$aw = Get-Command ${psQuote(program)} -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1`;
    return `${find}; if ($aw) { ${pipe}& $aw.Source${rest} } ${hit ? `else { ${pipe}& ${psQuote(hit)}${rest} }` : `else { Write-Host ${psQuote(msg)} -ForegroundColor Yellow; exit 127 }`}`;
  }
  const missing = [
    `printf '\\n\\033[33m%s\\033[0m\\n' ${shQuote(`"${program}" was not found on your shell PATH or in the usual install folders.`)}`,
    `printf '%s\\n\\n' ${shQuote(`Install it, or set the full path for ${name} in Settings (for example /opt/homebrew/bin/${program}). Then press ↻.`)}`,
  ].join('; ');
  return `if command -v ${shQuote(program)} >/dev/null 2>&1; then ${command}; ${hit ? `else ${shQuote(hit)}${rest};` : `else ${missing}; exit 127;`} fi`;
}

export function candidatesFor(name) {
  return candidates(name).filter(isExec);
}

export function summarizeVars(vars) {
  return vars.length > 4 ? `${vars.slice(0, 3).join(', ')} and ${vars.length - 3} more` : vars.join(', ');
}
