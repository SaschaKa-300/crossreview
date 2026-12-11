import os from 'node:os';
import fs from 'node:fs';
import pty from 'node-pty';

const SCROLLBACK_BYTES = 400_000;

/**
 * One persistent terminal per agent. The terminal outlives browser reloads:
 * output is kept in a ring buffer and replayed when a client reattaches.
 */
export class TerminalManager {
  constructor() {
    this.terms = new Map(); // id -> { proc, buffer, clients:Set, cols, rows, cwd, command, exited }
  }

  shell() {
    return process.env.SHELL || (os.platform() === 'win32' ? 'powershell.exe' : '/bin/zsh');
  }

  ensure(id, { command, cwd, cols = 100, rows = 30 }) {
    const existing = this.terms.get(id);
    if (existing && !existing.exited) return existing;
    return this.start(id, { command, cwd, cols, rows });
  }

  start(id, { command, cwd, cols = 100, rows = 30 }) {
    this.kill(id);
    const shell = this.shell();
    const dir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    // Run the agent CLI inside an interactive login shell so PATH, nvm, aliases etc. match
    // the user's normal terminal. When the CLI exits you are left at a shell prompt.
    const args = command
      ? ['-l', '-i', '-c', `${command}; exec ${shell} -l -i`]
      : ['-l', '-i'];
    const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
    delete env.npm_config_prefix; // keeps nvm quiet when started via `npm start`
    const proc = pty.spawn(shell, args, { name: 'xterm-256color', cols, rows, cwd: dir, env });
    const term = { id, proc, buffer: '', total: 0, mark: null, clients: new Set(), cols, rows, cwd: dir, command, exited: false, lastOutput: Date.now() };
    proc.onData((data) => {
      term.buffer += data;
      term.total += data.length;
      if (term.buffer.length > SCROLLBACK_BYTES) term.buffer = term.buffer.slice(-SCROLLBACK_BYTES);
      term.lastOutput = Date.now();
      for (const c of term.clients) if (c.readyState === 1) c.send(JSON.stringify({ type: 'output', id, data }));
    });
    proc.onExit(({ exitCode }) => {
      term.exited = true;
      for (const c of term.clients) if (c.readyState === 1) c.send(JSON.stringify({ type: 'exit', id, exitCode }));
    });
    this.terms.set(id, term);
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
    ws.send(JSON.stringify({ type: 'replay', id, data: t.buffer, exited: t.exited, markOffset }));
  }

  detach(ws) {
    for (const t of this.terms.values()) t.clients.delete(ws);
  }

  write(id, data) {
    const t = this.terms.get(id);
    if (t && !t.exited) t.proc.write(data);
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
      setTimeout(() => this.write(id, '\r'), delay);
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
    try { t.proc.kill(); } catch {}
    this.terms.delete(id);
  }

  status() {
    return [...this.terms.values()].map((t) => ({ id: t.id, cwd: t.cwd, exited: t.exited, lastOutput: t.lastOutput }));
  }

  killAll() {
    for (const id of [...this.terms.keys()]) this.kill(id);
  }
}
