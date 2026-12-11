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

export function cleanEnv(extra = {}) {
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
  env.TERM_PROGRAM = 'AgentWorkbench';
  return { ...env, ...extra };
}

export function defaultShell() {
  if (process.env.SHELL) return process.env.SHELL;
  return os.platform() === 'darwin' ? '/bin/zsh' : '/bin/bash';
}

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
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Ask the user's login shell where a command lives. Returns '' when it isn't on PATH. */
export function loginWhich(name) {
  const shell = defaultShell();
  return new Promise((resolve) => {
    execFile(shell, ['-l', '-i', '-c', `command -v -- ${shQuote(name)}`], { env: cleanEnv(), timeout: 15000 }, (err, stdout) => {
      const line = (stdout || '').trim().split('\n').pop() || '';
      resolve(!err && line ? line : '');
    });
  });
}

export const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

const cache = new Map();

/**
 * Resolve an agent command line. If its program is on the login PATH it is used as is,
 * otherwise known install locations are searched and the program is replaced by its full path.
 */
export async function resolveCommand(command) {
  const m = String(command || '').trim().match(/^(\S+)(.*)$/s);
  if (!m) return { command: '', found: false, program: '' };
  const [, program, rest] = m;
  if (program.includes('/')) {
    const abs = program.startsWith('~/') ? path.join(home, program.slice(2)) : program;
    return { command: shQuote(abs) + rest, program: abs, found: isExec(abs), via: 'path' };
  }
  if (cache.has(command)) return cache.get(command);
  let result;
  const onPath = await loginWhich(program);
  if (onPath) result = { command, program: onPath, found: true, via: 'PATH' };
  else {
    const hit = candidates(program).find(isExec);
    result = hit
      ? { command: shQuote(hit) + rest, program: hit, found: true, via: 'search' }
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
export function agentLaunchScript(command, name = command) {
  const m = String(command || '').trim().match(/^(\S+)(.*)$/s);
  if (!m) return '';
  const [, program, rest] = m;
  if (program.includes('/')) return command;
  const hit = candidates(program).find(isExec);
  const missing = [
    `printf '\\n\\033[33m%s\\033[0m\\n' ${shQuote(`"${program}" was not found on your shell PATH or in the usual install folders.`)}`,
    `printf '%s\\n\\n' ${shQuote(`Install it, or set the full path for ${name} in Settings (for example /opt/homebrew/bin/${program}). Then press ↻.`)}`,
  ].join('; ');
  return `if command -v ${shQuote(program)} >/dev/null 2>&1; then ${command}; ${hit ? `else ${shQuote(hit)}${rest};` : `else ${missing};`} fi`;
}

export function candidatesFor(name) {
  return candidates(name).filter(isExec);
}

export function summarizeVars(vars) {
  return vars.length > 4 ? `${vars.slice(0, 3).join(', ')} and ${vars.length - 3} more` : vars.join(', ');
}
