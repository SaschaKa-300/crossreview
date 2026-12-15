import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ~/.crossreview; installs from before the rename keep using ~/.agent-workbench.
const NEW_DIR = path.join(os.homedir(), '.crossreview');
const OLD_DIR = path.join(os.homedir(), '.agent-workbench');
export const CONFIG_DIR = process.env.AW_HOME || (!fs.existsSync(NEW_DIR) && fs.existsSync(OLD_DIR) ? OLD_DIR : NEW_DIR);
export const CONFIG_PATH = process.env.AW_CONFIG || path.join(CONFIG_DIR, 'config.json');

export const REVIEW_BOUNDARY = 'Start the final reply with "Review {{review_id}}" on its own line and finish with "End review {{review_id}}" on its own line.';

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
    '{{custom}}',
    'Reply directly in this terminal with all findings, including file, line, problem and suggested fix. If there are none, say so. Do not write a review file.',
    REVIEW_BOUNDARY,
  ].join('\n'),
  feedback: [
    'Here are the review comments from round {{round}} ({{reviewers}}).',
    'Address the points you agree with, push back on any you disagree with and say why, then summarize what you changed.',
    '{{custom}}',
    '',
    '{{reviews}}',
  ].join('\n'),
};

/**
 * Ready-made agent definitions offered in Settings → Add agent.
 * continueArgs: flags that reopen the CLI's most recent conversation; used when a thread that last
 * used this agent is reopened. Claude Code and Codex resume by exact session id instead.
 */
export const AGENT_PRESETS = [
  { id: 'claude', name: 'Claude Code', command: 'claude', pathPrefix: '@', color: '#d97757', install: 'npm i -g @anthropic-ai/claude-code' },
  { id: 'codex', name: 'Codex', command: 'codex', pathPrefix: '', color: '#10a37f', install: 'npm i -g @openai/codex' },
  { id: 'agy', name: 'Antigravity', command: 'agy', pathPrefix: '@', color: '#4f8cf7', continueArgs: '--continue', install: process.platform === 'win32' ? '' : 'curl -fsSL https://antigravity.google/cli/install.sh | bash' },
  { id: 'copilot', name: 'GitHub Copilot', command: 'copilot', pathPrefix: '@', color: '#8957e5', continueArgs: '--continue', install: 'npm i -g @github/copilot' },
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', pathPrefix: '@', color: '#1a73e8', install: 'npm i -g @google/gemini-cli' },
  { id: 'cursor', name: 'Cursor Agent', command: 'cursor-agent', pathPrefix: '@', color: '#9ca3af', install: process.platform === 'win32' ? '' : 'curl https://cursor.com/install -fsS | bash' },
  { id: 'opencode', name: 'OpenCode', command: 'opencode', pathPrefix: '@', color: '#f59e0b', continueArgs: '--continue', install: 'npm i -g opencode-ai' },
  { id: 'aider', name: 'Aider', command: 'aider', pathPrefix: '', color: '#14b8a6', install: 'pipx install aider-chat' },
];

export const activeAgents = (cfg) => (cfg.agents || []).filter((a) => a.enabled !== false);

/** First run: use the folder that most likely holds the user's repos. */
function guessWorkspaceRoot() {
  const home = os.homedir();
  const options = ['Projects', 'source/repos', 'repos', 'dev', 'code', 'src', 'git', 'Documents/GitHub', 'workspace'];
  const hit = options.find((d) => { try { return fs.statSync(path.join(home, d)).isDirectory(); } catch { return false; } });
  return `~/${hit || 'Projects'}`;
}

export const DEFAULT_CONFIG = {
  port: 4777,
  // Default working directory for the agent terminals. Usually the folder that holds your repos.
  workspaceRoot: guessWorkspaceRoot(),
  // Extra repos and per-repo settings. Git repos directly under workspaceRoot are added automatically.
  repos: [
    // { "name": "api", "path": "~/Projects/api", "push": "git push", "deploy": "npm run deploy" }
  ],
  // Any CLI works. `enabled: false` hides an agent without forgetting its settings.
  agents: [
    { id: 'claude', name: 'Claude Code', command: 'claude', pathPrefix: '@', color: '#d97757', enabled: true },
    { id: 'codex', name: 'Codex', command: 'codex', pathPrefix: '', color: '#10a37f', enabled: true },
    { id: 'agy', name: 'Antigravity', command: 'agy', pathPrefix: '@', color: '#4f8cf7', continueArgs: '--continue', enabled: true },
  ],
  prompts: DEFAULT_PROMPTS,
  // Diffs up to this many lines are pasted into the review prompt; larger ones are referenced by file path.
  inlineDiffMaxLines: 300,
  // Press Enter after pasting a prompt into an agent.
  autoSubmit: true,
  startOnDemand: true,
  maxIdleAgents: 2,
  hibernateMinutes: 5,
  defaultPush: 'git push',
  defaultDeploy: '',
  ignore: ['.git', 'node_modules', '.next', 'dist', 'build', '.venv', 'venv', '__pycache__', '.workbench', '.DS_Store', 'coverage', '.turbo', '.cache', 'target'],
};

export function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

// A custom instruction still needs the actual reviewer text. Keep Settings,
// preview, manual delivery and opt-in automatic handoff on the same template.
export function feedbackTemplate(value) {
  const template = (typeof value === 'string' ? value : DEFAULT_PROMPTS.feedback)
    .replace(/\{\{\s*reviews\s*\}\}/gi, '{{reviews}}');
  if (template.includes('{{reviews}}')) return template;
  return [template.trimEnd(), '{{reviews}}'].filter(Boolean).join('\n\n');
}

export function mergeConfig(defaults, user) {
  const out = { ...defaults, ...user };
  out.prompts = { ...defaults.prompts, ...(user.prompts || {}) };
  out.prompts.feedback = feedbackTemplate(out.prompts.feedback);
  return out;
}

export function loadConfig() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2));
    return structuredClone(DEFAULT_CONFIG);
  }
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const config = mergeConfig(DEFAULT_CONFIG, raw);
  // Migrate only the exact old default. Preserve customized file-based workflows.
  const legacy = DEFAULT_PROMPTS.review.split('{{custom}}')[0] + 'Write your review as a concise, numbered list of concrete findings (file:line, problem, suggested fix) to {{review_file}} and then reply "review done".\n{{custom}}';
  if (config.prompts.review === legacy) config.prompts.review = DEFAULT_PROMPTS.review;
  return config;
}

export function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const tmp = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  fs.renameSync(tmp, CONFIG_PATH);
}

const PALETTE = ['#e5484d', '#f76b15', '#ffc53d', '#46a758', '#12a594', '#0090ff', '#3e63dd', '#8e4ec6', '#d6409f', '#a18072'];
export function autoColor(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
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
      color: r.color || autoColor(r.name || path.basename(abs)),
      logo: r.logo || '',
      exists: fs.existsSync(abs),
    });
  };
  const hidden = new Set((cfg.repos || []).filter((r) => r.hidden).map((r) => path.resolve(expandHome(r.path))));
  for (const r of cfg.repos || []) if (!r.hidden) add(r);
  // Git repos directly inside the workspace root are always picked up, so new clones just appear.
  if (cfg.autoDiscover !== false) {
    const root = path.resolve(expandHome(cfg.workspaceRoot || '~'));
    const consider = (p) => { if (!hidden.has(p)) add({ path: p }); };
    if (fs.existsSync(path.join(root, '.git'))) consider(root);
    try {
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (ent.isDirectory() && !ent.name.startsWith('.') && fs.existsSync(path.join(root, ent.name, '.git'))) {
          consider(path.join(root, ent.name));
        }
      }
    } catch {}
  }
  return list;
}
