import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Scheduler, previewCron } from '../server/scheduler.js';
import { JobRunner } from '../server/jobs.js';

test('job history never evicts a running job to make room for completed jobs', async () => {
  const jobs = new JobRunner(() => {});
  jobs.jobs.set('long', { id: 'long', status: 'running' });
  for (let i = 0; i < 20; i++) jobs.jobs.set(String(i), { id: String(i), status: 'ok' });
  await new Promise(resolve => jobs.run({ title: 'short', command: 'exit 0', cwd: os.tmpdir(), onFinish: resolve }));
  assert.equal(jobs.list().length, 21);
  assert.equal(jobs.list()[0].id, 'long');
  assert.equal(jobs.jobs.has('0'), false);
  assert.equal(jobs.list().at(-1).status, 'ok');
});

function setup() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-cron-'));
  let now = Date.parse('2026-03-02T08:59:53Z');
  const calls = [];
  const repos = [{ path: repo, exists: true }];
  const options = {
    file: path.join(repo, 'schedules.json'), clock: () => now, zone: 'UTC', repos: () => repos,
    agents: () => [], jobs: { run: (spec) => calls.push(spec) },
  };
  const make = () => { const s = new Scheduler(options); s.start(); return s; };
  const scheduler = make();
  const task = { repo, name: 'Check', cron: '0,30 9-17 * * MON-FRI', task: 'git status' };
  const item = scheduler.saveSchedule(task);
  const finish = (i) => calls[i].onFinish({ status: 'ok', output: 'finished', exitCode: 0 });
  return { scheduler, task, item, calls, make, repos, options, finish, at: (iso) => { now = Date.parse(iso); } };
}

test('cron validation and previews use local calendar time across DST', () => {
  const times = previewCron('15 8 * * *', Date.parse('2026-03-28T05:30Z'), 'Europe/Berlin');
  assert.deepEqual(times, ['2026-03-28T07:15Z', '2026-03-29T06:15Z', '2026-03-30T06:15Z'].map(Date.parse));
  for (const cron of ['', 'daily', '61 * * * *', '0 7 31 2 *', '0 7 * * * *']) {
    assert.throws(() => previewCron(cron, Date.now(), 'UTC'), /cron/);
  }
});

test('one catch-up after many missed times, no drift or duplicate on restart', () => {
  const { scheduler, item, calls, at, make, finish } = setup();
  scheduler.tick();
  assert.equal(calls.length, 0);
  at('2026-03-05T13:42:15Z');
  scheduler.tick();
  scheduler.tick();
  assert.equal(calls.length, 1);
  assert.equal(scheduler.get(item.id).nextAt, Date.parse('2026-03-05T14:00Z'));
  finish(0);
  const restored = make();
  const [run] = restored.snapshot().history;
  assert.equal(run.trigger, 'catch-up');
  assert.equal(run.scheduled, Date.parse('2026-03-02T09:00Z'));
  assert.equal(run.started, Date.parse('2026-03-05T13:42:15Z'));
  assert.equal(run.output, 'finished');
  assert.equal(calls.length, 1);
  at('2026-03-05T14:00:00Z');
  restored.tick();
  assert.equal(calls.length, 2);
  assert.equal(restored.snapshot().history[0].trigger, 'scheduled');
  assert.equal(make().snapshot().history[0].status, 'interrupted');
  assert.equal(calls.length, 2);
});

test('server starts overdue work immediately and waits for a busy job before catching up', () => {
  const { item, calls, at, make, finish } = setup();
  at('2026-03-03T09:03:00Z');
  const scheduler = make();
  assert.equal(calls.length, 1);
  at('2026-03-03T11:25:00Z');
  scheduler.tick();
  assert.throws(() => scheduler.run(item.id), /already running/);
  assert.equal(calls.length, 1);
  finish(0);
  scheduler.tick();
  assert.equal(calls.length, 2);
  assert.equal(scheduler.get(item.id).nextAt, Date.parse('2026-03-03T11:30Z'));
});

test('manual runs, pause, edit, removed repos and deleted schedules preserve history', () => {
  const { scheduler, item, calls, task, repos, at, finish, make } = setup();
  scheduler.run(item.id);
  finish(0);
  assert.equal(scheduler.get(item.id).nextAt, item.nextAt);
  scheduler.enable(item.id, false);
  at('2026-03-03T14:29Z');
  const restored = make();
  assert.equal(calls.length, 1);
  restored.saveSchedule({ ...task, cron: '*/15 * * * *' }, item.id);
  restored.enable(item.id, true);
  assert.equal(restored.get(item.id).nextAt, Date.parse('2026-03-03T14:30Z'));
  at('2026-03-03T14:30Z');
  repos.length = 0;
  restored.tick();
  restored.remove(item.id);
  const snapshot = make().snapshot();
  assert.equal(snapshot.schedules.length, 0);
  assert.equal(snapshot.history[0].status, 'failed');
  assert.equal(snapshot.history[1].trigger, 'manual');
  assert.equal(calls.length, 1);
});

test('agent prompts are passed separately and never used as shell commands', () => {
  const { options, make, calls, task } = setup();
  options.agents = () => [{ id: 'my-agent', name: 'Local agent', command: '"C:\\My tools\\codex.cmd" --model example' }];
  const scheduler = make();
  const prompt = 'Review the latest changes.\nPrint "$result" & notes.';
  const item = scheduler.saveSchedule({ ...task, agentId: 'my-agent', task: prompt });
  scheduler.run(item.id);
  assert.equal(calls[0].input, prompt);
  assert.match(calls[0].command, /exec --model example -/);
  assert.doesNotMatch(calls[0].command, /Review the latest/);
});

test('plain schedules convert to five fields and reject ambiguous times', () => {
  const { task, scheduler } = setup();
  const schedule = (cron) => scheduler.saveSchedule({ ...task, cron }).cron;
  assert.equal(schedule('Every weekday at 7 AM'), '0 7 * * 1-5');
  assert.equal(schedule('Every day at 12:45 am'), '45 0 * * *');
  assert.equal(schedule('Fridays at 4:30 PM'), '30 16 * * 5');
  assert.equal(schedule('Every 15 minutes'), '*/15 * * * *');
  assert.equal(schedule('Every 4 hours'), '0 */4 * * *');
  for (const invalid of ['Every day at 13 PM', 'Every 0 hours', 'Every weekday', 'Daily at 24:60']) {
    assert.throws(() => schedule(invalid));
  }
});
