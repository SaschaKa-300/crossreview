import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { kindOf } from './usage.js';
import { splitCommand } from './command.js';

// A new thread can warm up one CLI without making it the developer.
export function chooseDeveloper(thread, id, agents) {
  const prior = thread.dev || thread.preferredDev;
  const reviewers = thread.reviewers.map((r) => r === id ? prior : r);
  thread.dev = id;
  thread.reviewers = [...new Set(reviewers.filter((r) => r && r !== id && agents.includes(r)))];
  if (!thread.reviewers.length && !thread.rolesEdited) {
    const next = agents.find((a) => a !== id);
    if (next) thread.reviewers.push(next);
  }
}

// Track just the first prompt, never a copy of the whole keyboard stream.
// Terminal responses, approvals and line breaks inside a paste aren't sends.
export function submittedPrompt(term, data, waiting) {
  if (waiting || !term.command || term.exited) {
    term.firstDraft = '';
    return;
  }
  let draft = term.firstDraft || '';
  if (data === '\x1b\r') {
    term.firstDraft = (draft + '\n').slice(0, 6000);
    return;
  }
  for (const part of data.split(/(\x1b\[20[01]~)/)) {
    if (part === '\x1b[200~') { term.inPaste = true; continue; }
    if (part === '\x1b[201~') { term.inPaste = false; continue; }
    if (term.inPaste) { draft = (draft + part).slice(0, 6000); continue; }
    const clean = part.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|O.)/g, '');
    for (const c of clean) {
      if (c === '\r' || c === '\n') {
        const text = draft.trim();
        term.firstDraft = draft = '';
        if (text && !/^\/[\w-]+(?:\s|$)/.test(text)) return text;
      } else if (c === '\x03' || c === '\x15' || c === '\x1b') draft = '';
      else if (c === '\x7f' || c === '\b') draft = draft.slice(0, -1);
      else if (c >= ' ' && draft.length < 6000) draft += c;
    }
  }
  term.firstDraft = draft;
}

export const efforts = {
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  agy: ['low', 'medium', 'high', 'xhigh', 'max'],
};

// Custom commands may already set effort or invoke a different subcommand.
const defaultEffort = (agent) => splitCommand(agent.command).rest.trim() ? '' : 'medium';

export function modelOptions(agents) {
  let models = [];
  if (agents.some((a) => kindOf(a.command) === 'codex')) {
    try {
      const file = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'models_cache.json');
      models = JSON.parse(fs.readFileSync(file, 'utf8')).models.map((m) =>
        ({ id: m.slug, efforts: m.supported_reasoning_levels?.map((s) => s.effort) }));
    } catch { /* Model IDs can always be entered manually. */ }
  }
  return agents.flatMap((agent) => {
    const kind = kindOf(agent.command);
    if (!efforts[kind]) return [];
    return [{ id: agent.id, efforts: efforts[kind], defaultEffort: defaultEffort(agent),
      canApprove: kind === 'codex' && !splitCommand(agent.command).rest.trim(),
      models: kind === 'codex' ? models : kind === 'claude' ? ['sonnet', 'opus', 'haiku'].map((id) => ({ id })) : [] }];
  });
}

export function roleFlags(agent, role) {
  const profile = agent.profiles?.[role] || {};
  const kind = kindOf(agent.command);
  if (!efforts[kind]) return '';
  let flags = '';
  if (profile.model) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$/.test(profile.model)) throw new Error('Enter a model ID for ' + agent.name);
    if (/(?:^|\s)(?:-m|--model)(?:\s|=)/.test(agent.command)) throw new Error('Remove the model flag from the ' + agent.name + ' command to use model defaults.');
    flags += ' --model ' + profile.model;
  }
  const effort = profile.effort ?? defaultEffort(agent);
  if (effort) {
    if (!efforts[kind].includes(effort)) throw new Error('Invalid thinking level for ' + agent.name);
    if (/--effort(?:\s|=)|model_reasoning_effort\s*=/.test(agent.command)) throw new Error('Remove the thinking level from the ' + agent.name + ' command to use role defaults.');
    flags += (kind === 'codex' ? ' -c model_reasoning_effort=' : ' --effort ') + effort;
  }
  return flags;
}
