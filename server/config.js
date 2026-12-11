import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CONFIG_DIR = process.env.AW_HOME || path.join(os.homedir(), '.agent-workbench');
export const CONFIG_PATH = process.env.AW_CONFIG || path.join(CONFIG_DIR, 'config.json');

export const DEFAULT_PROMPTS = {
  review: [
    'Please review the changes {{dev}} just made (review round {{round}}).',
    '',
    'Changed files:',
    '{{changed_files}}',
    '',
    '{{diff}}',
    '',
    'Look for bugs, edge cases, security problems, missing tests and anything that does not match the intent of the change. Do not modify any code.',
    'Write your review as a concise, numbered list of concrete findings (file:line, problem, suggested fix) to {{review_file}} and then reply "review done".',
    '{{custom}}',
  ].join('\n'),
  feedback: [
    'Here are the review comments from round {{round}} ({{reviewers}}).',
    'Address the points you agree with, push back on any you disagree with and say why, then summarize what you changed.',
    '{{custom}}',
    '',
    '{{reviews}}',
  ].join('\n'),
};

export const DEFAULT_CONFIG = {
  port: 4777,
  // Default working directory for the agent terminals. Usually the folder that holds your repos.
  workspaceRoot: '~/Projects',
  // Repos shown in the sidebar. Leave empty to auto-discover git repos directly under workspaceRoot.
  repos: [
    // { "name": "api", "path": "~/Projects/api", "push": "git push", "deploy": "npm run deploy" }
  ],
  agents: [
    { id: 'claude', name: 'Claude Code', command: 'claude', pathPrefix: '@', color: '#d97757' },
    { id: 'codex', name: 'Codex', command: 'codex', pathPrefix: '', color: '#10a37f' },
    { id: 'agy', name: 'Antigravity', command: 'agy', pathPrefix: '@', color: '#4f8cf7' },
  ],
  prompts: DEFAULT_PROMPTS,
  // Diffs up to this many lines are pasted into the review prompt; larger ones are referenced by file path.
  inlineDiffMaxLines: 300,
  // Press Enter after pasting a prompt into an agent.
  autoSubmit: true,
  defaultPush: 'git push',
  defaultDeploy: '',
  ignore: ['.git', 'node_modules', '.next', 'dist', 'build', '.venv', 'venv', '__pycache__', '.workbench', '.DS_Store', 'coverage', '.turbo', '.cache', 'target'],
};

export function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function merge(defaults, user) {
  const out = { ...defaults, ...user };
  out.prompts = { ...defaults.prompts, ...(user.prompts || {}) };
  return out;
}

export function loadConfig() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2));
    return structuredClone(DEFAULT_CONFIG);
  }
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  return merge(DEFAULT_CONFIG, raw);
}

export function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const tmp = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  fs.renameSync(tmp, CONFIG_PATH);
}

/** Resolve the repo list: configured repos, or git repos found directly under workspaceRoot. */
export function resolveRepos(cfg) {
  const list = [];
  const seen = new Set();
  const add = (r) => {
    const abs = path.resolve(expandHome(r.path));
    if (seen.has(abs)) return;
    seen.add(abs);
    list.push({
      name: r.name || path.basename(abs),
      path: abs,
      push: r.push ?? cfg.defaultPush,
      deploy: r.deploy ?? cfg.defaultDeploy,
      exists: fs.existsSync(abs),
    });
  };
  for (const r of cfg.repos || []) add(r);
  if (!cfg.repos || cfg.repos.length === 0) {
    const root = path.resolve(expandHome(cfg.workspaceRoot || '~'));
    if (fs.existsSync(path.join(root, '.git'))) add({ path: root });
    try {
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (ent.isDirectory() && !ent.name.startsWith('.') && fs.existsSync(path.join(root, ent.name, '.git'))) {
          add({ path: path.join(root, ent.name) });
        }
      }
    } catch {}
  }
  return list;
}
