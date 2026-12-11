import { spawn } from 'node:child_process';
import { cleanEnv, defaultShell, jobArgs } from './env.js';

/** Runs push / deploy / commit commands in a repo and streams output to all clients. */
export class JobRunner {
  constructor(broadcast) {
    this.broadcast = broadcast;
    this.jobs = new Map();
    this.seq = 0;
  }

  run({ title, cwd, command, args, env = {} }) {
    const fullEnv = cleanEnv(env);
    const id = `job${++this.seq}`;
    const shell = defaultShell();
    const child = args
      ? spawn(command, args, { cwd, env: fullEnv })
      : spawn(shell, jobArgs(command), { cwd, env: fullEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const job = { id, title, cwd, command: args ? [command, ...args].join(' ') : command, output: '', status: 'running', started: Date.now() };
    this.jobs.set(id, job);
    this.broadcast({ type: 'job', job: { ...job } });
    const onData = (buf) => {
      const data = buf.toString();
      job.output += data;
      this.broadcast({ type: 'job-output', id, data });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => onData(Buffer.from(`\n${e.message}\n`)));
    child.on('close', (code) => {
      job.status = code === 0 ? 'ok' : 'failed';
      job.exitCode = code;
      job.ended = Date.now();
      this.broadcast({ type: 'job', job: { ...job } });
      // Keep the last 20 jobs.
      const ids = [...this.jobs.keys()];
      for (const old of ids.slice(0, Math.max(0, ids.length - 20))) this.jobs.delete(old);
    });
    return job;
  }

  list() {
    return [...this.jobs.values()];
  }
}
