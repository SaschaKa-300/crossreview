import { spawn } from 'node:child_process';
import { IS_WIN, cleanEnv, defaultShell, jobArgs } from './env.js';

/** Runs push / deploy / commit commands in a repo and streams output to all clients. */
export class JobRunner {
  constructor(broadcast) {
    this.broadcast = broadcast;
    this.jobs = new Map();
    this.seq = 0;
  }

  run({ title, cwd, command, commitMessage, input, displayCommand = command, onFinish }) {
    const fullEnv = cleanEnv(commitMessage && !IS_WIN ? { AW_COMMIT_MSG: commitMessage } : {});
    const id = `job${++this.seq}`;
    // Windows PowerShell loses embedded quotes in native arguments. Hand Git the message directly.
    const steps = IS_WIN && commitMessage
      ? [['git', ['add', '-A']], ['git', ['commit', '-m', commitMessage]]]
      : [[defaultShell(), jobArgs(command)]];
    const job = { id, title, cwd, command: displayCommand, output: '', status: 'running', started: Date.now() };
    this.jobs.set(id, job);
    this.broadcast({ type: 'job', job: { ...job } });
    const onData = (data) => {
      job.output = (job.output + data).slice(-200000);
      this.broadcast({ type: 'job-output', id, data });
    };
    const next = (code) => {
      if (code === 0 && steps.length) {
        const [file, args] = steps.shift();
        const child = spawn(file, args, { cwd, env: fullEnv, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true });
        child.stdout.setEncoding('utf8').on('data', onData);
        child.stderr.setEncoding('utf8').on('data', onData);
        child.on('error', (e) => onData(`\n${e.message}\n`));
        child.on('close', next);
        if (child.stdin) {
          child.stdin.on('error', (e) => onData(`\n${e.message}\n`));
          child.stdin.end(input + '\n');
        }
        return;
      }
      job.status = code === 0 ? 'ok' : 'failed';
      job.exitCode = code;
      job.ended = Date.now();
      this.broadcast({ type: 'job', job: { ...job } });
      onFinish?.(job);
      // A long-running job can outlive many short scheduled commands.
      // Keep every live process visible after a reload.
      const finished = this.list().filter(j => j.status !== 'running');
      for (const old of finished.slice(0, -20)) this.jobs.delete(old.id);
    };
    next(0);
    return job;
  }

  list() {
    return [...this.jobs.values()];
  }
}
