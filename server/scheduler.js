import { describe, expression } from './schedule-text.js';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { CronExpressionParser } from 'cron-parser';
import { agentLaunchScript } from './env.js';
import { programName, splitCommand } from './command.js';

export function previewCron(cron, now, zone) {
  if (typeof cron !== 'string' || cron.length > 200 || cron.trim().split(/\s+/).length !== 5) {
    throw new Error('Use five cron fields: minute, hour, day of month, month, day of week.');
  }
  try {
    const iterator = CronExpressionParser.parse(cron.trim(), { currentDate: new Date(now), tz: zone, hashSeed: cron.trim() });
    return Array.from({ length: 3 }, () => iterator.next().getTime());
  } catch (e) {
    throw new Error(`Invalid cron expression. ${e.message}`);
  }
}

// Run a separate, non-interactive CLI. The prompt travels over stdin, never as shell source.
function agentCommand(agent) {
  const { token, rest } = splitCommand(agent.command);
  switch (programName(token)) {
    case 'claude': return agentLaunchScript(`${token}${rest} -p`, agent.name, true);
    case 'codex': return agentLaunchScript(`${token} exec${rest} -`, agent.name, true);
    default: return null;
  }
}

function required(text, label, max) {
  if (typeof text !== 'string' || !text.trim() || text.includes('\0') || text.length > max) {
    throw new Error(`Enter a ${label} of up to ${max} characters.`);
  }
  return text.trim();
}

export class Scheduler {
  constructor({ file, jobs, repos, agents, notify = () => {}, failed = () => {}, clock = Date.now, zone = Intl.DateTimeFormat().resolvedOptions().timeZone }) {
    Object.assign(this, { file, jobs, repos, agents, notify, failed, clock, zone });
    this.data = { schedules: [], history: [] };
  }

  // Load only after successfully binding the server port. A second launcher must never dispatch jobs.
  start() {
    if (fs.existsSync(this.file)) {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(data.schedules) || !Array.isArray(data.history)) throw new Error('Invalid schedule data');
      this.data = data;
      for (const run of data.history) {
        if (run.status === 'running') {
          run.status = 'interrupted';
          this.failed(run);
        }
      }
      this.save(data);
    }
    this.tick();
  }

  save(data) {
    const temp = this.file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(temp, this.file);
    this.data = data;
    this.notify();
  }

  snapshot() {
    const agents = this.agents().filter(agentCommand).map(({ id, name }) => ({ id, name }));
    const schedules = this.data.schedules.map((s) => ({ ...s, description: describe(s.cron) }));
    return { ...this.data, schedules, agents, zone: this.zone };
  }

  get(id) {
    const item = this.data.schedules.find((s) => s.id === id);
    if (!item) throw new Error('Schedule not found.');
    return item;
  }

  saveSchedule(fields, id) {
    const old = id ? this.get(id) : null;
    const name = required(fields.name, 'schedule name', 100);
    const cron = expression(required(fields.cron, 'cron expression', 200));
    const task = required(fields.task, 'command or prompt', 16000);
    const repo = this.repos().find((r) => r.path === fields.repo && r.exists);
    if (!repo) throw new Error('Choose an available repository.');
    const agentId = fields.agentId || null;
    if (agentId && !this.agents().some((a) => a.id === agentId && agentCommand(a))) {
      throw new Error('Choose an enabled Claude Code or Codex agent.');
    }
    const [next] = previewCron(cron, this.clock(), this.zone);
    const enabled = old?.enabled ?? true;
    const nextAt = enabled ? (old?.cron === cron ? old.nextAt : next) : null;
    const item = { id: id || randomUUID(), name, cron, task, agentId, repo: repo.path, enabled, nextAt };
    const schedules = this.data.schedules.filter((s) => s.id !== id);
    this.save({ ...this.data, schedules: [item, ...schedules] });
    return item;
  }

  enable(id, enabled) {
    const item = this.get(id);
    if (typeof enabled !== 'boolean') throw new Error('Expected enabled to be true or false.');
    if (item.enabled === enabled) return;
    const nextAt = enabled ? previewCron(item.cron, this.clock(), this.zone)[0] : null;
    const schedules = this.data.schedules.map((s) => s === item ? { ...s, enabled, nextAt } : s);
    this.save({ ...this.data, schedules });
  }

  remove(id) {
    this.get(id);
    this.save({ ...this.data, schedules: this.data.schedules.filter((s) => s.id !== id) });
  }

  running(id) {
    return this.data.history.some((r) => r.scheduleId === id && r.status === 'running');
  }

  tick() {
    const now = this.clock();
    for (const item of this.data.schedules) {
      // Leave an overdue occurrence pending while this schedule's last run is still in flight.
      if (item.enabled && item.nextAt <= now && !this.running(item.id)) this.run(item.id, false);
    }
  }

  run(id, manual = true) {
    const item = this.get(id);
    if (this.running(id)) throw new Error('This schedule is already running.');
    const started = this.clock();
    const scheduled = manual ? null : item.nextAt;
    const run = {
      id: randomUUID(), scheduleId: id, name: item.name, repo: item.repo, cron: item.cron,
      agentId: item.agentId, task: item.task, started, scheduled, status: 'running',
      trigger: manual ? 'manual' : started - scheduled >= 60000 ? 'catch-up' : 'scheduled',
    };
    // Persist the claim and advance directly past now before spawning. Even after days
    // offline there is just one catch-up, anchored to the oldest outstanding due time.
    const schedules = this.data.schedules.map((s) => s !== item || manual ? s
      : { ...s, nextAt: previewCron(s.cron, started, this.zone)[0] });
    const history = [run, ...this.data.history].filter((r, i) => i < 100 || r.status === 'running');
    this.save({ schedules, history });

    const finish = ({ status, exitCode, output }) => {
      Object.assign(run, { status, exitCode, output: output.slice(-32768), truncated: output.length > 32768, ended: this.clock() });
      if (status === 'failed') this.failed(run);
      try { this.save(this.data); } catch (e) { console.error('Cannot save execution history:', e.message); }
    };
    try {
      if (!this.repos().some((r) => r.path === item.repo && r.exists)) throw new Error('Repository unavailable or removed.');
      const agent = item.agentId && this.agents().find((a) => a.id === item.agentId);
      const command = item.agentId ? agent && agentCommand(agent) : item.task;
      if (!command) throw new Error('Scheduled agent unavailable. Check your agent settings.');
      this.jobs.run({ title: item.name, cwd: item.repo, command, input: agent ? item.task : undefined,
        displayCommand: agent ? agent.name : item.task, onFinish: finish });
    } catch (e) {
      finish({ status: 'failed', exitCode: null, output: e.message });
    }
    return run.id;
  }
}
