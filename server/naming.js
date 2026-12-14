import { spawn } from 'node:child_process';
import { programName, splitCommand } from './command.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanEnv, defaultShell, jobArgs, agentLaunchScript, psQuote, shQuote, IS_WIN } from './env.js';
import { kindOf } from './usage.js';

const v = (name) => (IS_WIN ? `$env:${name}` : `"$${name}"`);

/** One-shot command per CLI. The prompt is passed in the AW_PROMPT env var to avoid quoting issues. */
function headlessCommand(agent, outFile) {
  if (agent.nameCommand) return agent.nameCommand.replace('{prompt}', v('AW_PROMPT'));
  const { token: prog } = splitCommand(agent.command);
  switch (kindOf(agent.command)) {
    case 'claude': return `${prog} -p --model haiku ${v('AW_PROMPT')}`;
    case 'codex': return `${prog} exec --ephemeral --skip-git-repo-check --output-last-message ${IS_WIN ? psQuote(outFile) : shQuote(outFile)} ${v('AW_PROMPT')}`;
    case 'gemini': return `${prog} -p ${v('AW_PROMPT')}`;
    default:
      if (/^(copilot|opencode)$/.test(programName(prog))) return programName(prog) === 'opencode' ? `${prog} run ${v('AW_PROMPT')}` : `${prog} -p ${v('AW_PROMPT')}`;
      return '';
  }
}

export const looksLikeError = (text) => /not logged in|please run \/login|was not found|usage limit|rate limit|api key|unauthori[sz]ed|authenticat|sign in|log in/i.test(String(text));

export function cleanTitle(raw) {
  const lines = String(raw || '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^(error|warning|tokens used|\[|>|codex|thinking)/i.test(l));
  let t = lines.pop() || '';
  t = t.replace(/^(title|thread)\s*:\s*/i, '').replace(/^["'`*#\s]+|["'`*.\s]+$/g, '').replace(/\s+/g, ' ');
  if (!t || t.length > 80) t = t.slice(0, 60).trim();
  return t;
}

export function nameThread({ agent, cwd, context, timeoutMs = 120000 }) {
  // Even a separate agy -p process can replace the workspace's most recent
  // conversation. Keep naming entirely local, including for custom agy commands.
  if (kindOf(agent.command) === 'agy') {
    const first = context.split(/[\r\n]/).map((line) => line.trim()).find(Boolean) || '';
    const words = first.replace(/^[#>*\s-]+/, '').split(/\s+/).slice(0, 8).join(' ');
    return Promise.resolve(Array.from(words).slice(0, 64).join('').replace(/[\s.,:;!?]+$/, ''));
  }
  const outFile = path.join(os.tmpdir(), `crossreview-title-${process.pid}-${Date.now()}.txt`);
  const oneShot = headlessCommand(agent, outFile);
  if (!oneShot) return Promise.resolve('');
  // Same lookup as the pane (e.g. codex inside ChatGPT.app when it isn't on PATH).
  const command = agentLaunchScript(oneShot, agent.name);
  let prompt = [
    'Below is the start of a coding session from a terminal.',
    'Reply with ONLY a short title for the task being worked on: 3 to 6 words, sentence case, no quotes, no punctuation at the end.',
    'Do not run any tools or change any files.',
    '',
    '---',
    context.slice(IS_WIN ? -2500 : -6000),
  ].join('\n');
  // npm's .cmd shims on Windows pass arguments through cmd.exe, which breaks on line breaks and
  // on characters such as " % & | < >. Keep the prompt to one plain line there.
  if (IS_WIN) prompt = prompt.replace(/[\r\n]+/g, ' / ').replace(/["%^&|<>`]/g, ' ').replace(/\s{2,}/g, ' ');
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(defaultShell(), jobArgs(command), { cwd, env: cleanEnv({ AW_PROMPT: prompt }), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => resolve(''));
    child.on('close', (code) => {
      clearTimeout(timer);
      let text = out;
      try { text = fs.readFileSync(outFile, 'utf8') || out; fs.rmSync(outFile, { force: true }); } catch {}
      // A failed run (not signed in, limit reached, CLI missing) must not become the title.
      if (code !== 0 || looksLikeError(text)) return resolve('');
      resolve(cleanTitle(text));
    });
  });
}
