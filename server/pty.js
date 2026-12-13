import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import pty from 'node-pty';
import { cleanEnv, defaultShell, agentLaunchScript, terminalArgs } from './env.js';

const SCROLLBACK_BYTES = 400_000;

/**
 * One persistent terminal per agent. The terminal outlives browser reloads:
 * output is kept in a ring buffer and replayed when a client reattaches.
 */
export class TerminalManager {
  constructor(signal = () => {}) {
    this.signal = signal;
    this.terms = new Map(); // id -> { proc, buffer, clients:Set, cols, rows, cwd, command, exited, transcript }
    // Save output to disk every few seconds so threads can be reopened and searched later.
    this.flusher = setInterval(() => this.flushAll(), 5000);
    this.flusher.unref?.();
  }

  flush(t) {
    if (!t.transcript || !t.dirty) return;
    t.dirty = false;
    try {
      fs.mkdirSync(path.dirname(t.transcript), { recursive: true });
      fs.writeFileSync(t.transcript, t.buffer);
    } catch {}
  }

  flushAll() {
    for (const t of this.terms.values()) this.flush(t);
  }

  shell() {
    return defaultShell();
  }

  hasAgent(id) {
    const term = this.terms.get(id);
    return !!term?.command && !term.exited;
  }

  // Resolve the launch spec lazily. Reattaching must not allocate another Claude session id.
  ensure(id, getSpec) {
    const existing = this.terms.get(id);
    if (existing && !existing.exited) return existing;
    return this.start(id, getSpec());
  }

  start(id, { command, cwd, cols = 100, rows = 30, name, transcript, env: extraEnv = {} }) {
    this.kill(id);
    let previous = '';
    if (transcript) {
      try { previous = fs.readFileSync(transcript, 'utf8'); } catch {}
      // Leave any full-screen mode, push the old screen into scrollback, then mark the restart,
      // so the new session draws on a clean screen while the old output stays scrollable.
      if (previous) previous += `\x1b[?1049l\x1b[0m${'\r\n'.repeat(rows)}\x1b[90m──── session restarted ${new Date().toLocaleString()} ────\x1b[0m\r\n`;
    }
    const shell = this.shell();
    const dir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    // Run the agent CLI inside an interactive login shell so PATH, nvm, aliases etc. match
    // the user's normal terminal.
    const args = terminalArgs(command ? agentLaunchScript(command, name || id) : '');
    const env = cleanEnv(extraEnv);
    const proc = pty.spawn(shell, args, { name: 'xterm-256color', cols, rows, cwd: dir, env });
    const term = { id, proc, startedAt: Date.now(), buffer: previous, total: previous.length, transcript, dirty: !!previous, mark: null, clients: new Set(), cols, rows, cwd: dir, command, exited: false, lastOutput: Date.now() };
    proc.onData((data) => {
      if (this.terms.get(id) !== term) return;
      this.signal(id, 'output', data);
      term.buffer += data;
      term.total += data.length;
      if (term.buffer.length > SCROLLBACK_BYTES) term.buffer = term.buffer.slice(-SCROLLBACK_BYTES);
      term.lastOutput = Date.now();
      term.dirty = true;
      for (const c of term.clients) if (c.readyState === 1) c.send(JSON.stringify({ type: 'output', id, data }));
    });
    proc.onExit(({ exitCode }) => {
      if (this.terms.get(id) !== term) return;
      this.signal(id, 'exit', exitCode);
      term.exited = true;
      term.exitCode = exitCode;
      for (const c of term.clients) if (c.readyState === 1) c.send(JSON.stringify({ type: 'exit', id, exitCode }));
    });
    this.terms.set(id, term);
    this.signal(id, 'start');
    return term;
  }

  attach(id, ws) {
    const t = this.terms.get(id);
    if (!t) return;
    t.clients.add(ws);
    // markOffset: where in the replayed output the last prompt was pasted, so the client can
    // recreate its "output since the prompt" marker after a page reload.
    const start = t.total - t.buffer.length;
    const markOffset = t.mark != null && t.mark >= start ? t.mark - start : null;
    ws.send(JSON.stringify({ type: 'replay', id, data: t.buffer, exited: t.exited, exitCode: t.exitCode, shellOnly: !t.command, cwd: t.cwd, markOffset }));
  }

  detach(ws) {
    for (const t of this.terms.values()) t.clients.delete(ws);
  }

  write(id, data) {
    const t = this.terms.get(id);
    if (t && !t.exited) {
      this.signal(id, 'input', data);
      t.proc.write(data);
    }
  }

  /** Paste text the way a terminal does (bracketed paste) and optionally press Enter. */
  paste(id, text, submit) {
    const t = this.terms.get(id);
    if (!t || t.exited) return false;
    const clean = text.replace(/\r\n/g, '\n').replace(/\x1b\[20[01]~/g, '');
    t.mark = t.total;
    for (const c of t.clients) if (c.readyState === 1) c.send(JSON.stringify({ type: 'mark', id }));
    t.proc.write(`\x1b[200~${clean}\x1b[201~`);
    if (submit) {
      // TUIs need a moment to absorb a large paste before Enter is treated as "send".
      const delay = Math.min(1500, 250 + clean.length / 20);
      setTimeout(() => { if (this.terms.get(id) === t) this.write(id, '\r'); }, delay);
    }
    return true;
  }

  resize(id, cols, rows) {
    const t = this.terms.get(id);
    if (!t || t.exited || !cols || !rows) return;
    t.cols = cols;
    t.rows = rows;
    try { t.proc.resize(cols, rows); } catch {}
  }

  kill(id) {
    const t = this.terms.get(id);
    if (!t) return;
    this.flush(t);
    t.clients.clear();
    try { t.proc.kill(); } catch {}
    this.terms.delete(id);
    this.signal(id, 'stop');
  }

  status() {
    return [...this.terms.values()].map((t) => ({ id: t.id, cwd: t.cwd, exited: t.exited, lastOutput: t.lastOutput, pid: t.proc.pid, startedAt: t.startedAt, command: t.command }));
  }

  killAll() {
    for (const id of [...this.terms.keys()]) this.kill(id);
  }
}
