import { compactScreen } from './screen.js';
import { decodeTranscript, encodeTranscript, recordSize, replaySizes } from './transcript.js';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import pty from 'node-pty';
import { cleanEnv, defaultShell, agentLaunchScript, terminalArgs } from './env.js';

const validGrid = (cols, rows) => Number.isInteger(cols) && Number.isInteger(rows) &&
  cols >= 2 && rows >= 1 && cols <= 1000 && rows <= 500;

// Navigation, mode changes and an empty Backspace aren't text. They don't
// prove an existing draft was erased either. Keep that guard until a submit
// or explicit line clear, even if the user moved the cursor or pressed Esc.
const controlKeys = /^(?:[\x00-\x1f\x7f]+|\x1b(?:\[[0-?]*[ -/]*[@-~]|O.|.))$/;

// Shells can switch paste mode around each prompt. A mode sequence can
// span two PTY writes, or set several DEC modes at once.
export function trackShellPaste(term, chunk) {
  const data = (term.modePrefix || '') + chunk;
  for (const [, modes, op] of data.matchAll(/\x1b(?:\[\?([\d;]+)([hl])|c)/g)) {
    if (!modes || modes.split(';').includes('2004')) term.bracketedPaste = op === 'h';
  }
  term.modePrefix = data.slice(-80).match(/\x1b(?:\[(?:\?[\d;]*)?)?$/)?.[0] || '';
}

// Measure progress in JS string offsets, just like replay. A suspended
// browser must not build up minutes of unparsed redraws or stall other
// viewers. All frames after its last ack request go into replay instead.
const ackInterval = 128 * 1024;
function broadcast(t, message) {
  let frame;
  for (const ws of t.clients) {
    const flow = ws.delivery?.get(t.id);
    if (ws.readyState !== 1 || flow?.paused) continue;
    if (flow && message.ack != null) {
      flow.sent = message.ack;
      if (flow.sent - flow.parsed >= 4 * ackInterval) {
        flow.paused = true;
        flow.gridVersion = t.gridVersion ?? 0;
      }
    }
    ws.send(frame ??= JSON.stringify(message));
  }
}

/**
 * One persistent terminal per agent. The terminal outlives browser reloads:
 * output is kept as a screen checkpoint and a tail of PTY bytes and replayed when a client reattaches.
 */
export class TerminalManager {
  constructor(signal = () => {}, saved = () => {}) {
    this.saved = saved;
    this.signal = signal;
    this.terms = new Map(); // id -> { proc, buffer, clients:Set, cols, rows, cwd, command, exited, transcript }
    // Save output to disk every few seconds so threads can be reopened and searched later.
    this.flusher = setInterval(() => this.flushAll(), 15000);
    this.flusher.unref?.();
  }

  // Keep the periodic disk writes off the terminal input path. On close the
  // final synchronous save wins even if a checkpoint is still in flight.
  async checkpoint(t) {
    if (!t.transcript || !t.dirty || t.writing) return;
    t.writing = true;
    const total = t.total;
    const size = t.sizes.at(-1);
    const data = encodeTranscript(t);
    const file = t.transcript + '.' + t.proc.pid + '.tmp';
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, data);
      if (this.terms.get(t.id) === t) {
        fs.renameSync(file, t.transcript);
        if (total === t.total && size === t.sizes.at(-1)) t.dirty = false;
        this.saved(t.id, false);
      } else await fs.promises.unlink(file);
    } catch { /* Retry dirty transcripts at the next checkpoint. */ }
    finally { t.writing = false; }
  }

  flushAll() {
    for (const t of this.terms.values()) this.checkpoint(t);
  }

  // Coalesce small writes from TUI redraws. Flush before replay, prompt
  // markers and exits so the resulting stream stays in byte order.
  drain(t) {
    if (!t.pending) return;
    clearTimeout(t.timer);
    const data = t.pending;
    t.pending = '';
    if (!t.clients.size) return;
    const ack = t.total % ackInterval < data.length ? t.total : undefined;
    broadcast(t, { type: 'output', id: t.id, data, hasOutput: t.hasOutput, ack });
  }

  parsed(ws, { id, instance, offset }) {
    const t = this.terms.get(id);
    const flow = ws.delivery?.get(id);
    if (!flow || !t?.clients.has(ws) || instance !== t.instance ||
        !Number.isSafeInteger(offset) || offset <= flow.parsed || offset > flow.sent) return;
    flow.parsed = offset;
    if (!flow.paused || offset !== flow.sent) return;
    // Nothing arrived while the parser caught up. Stay live without
    // resetting the pane or disturbing its selection.
    if (offset === t.total && flow.gridVersion === (t.gridVersion ?? 0) && !t.exited && t.mark !== offset) {
      flow.paused = false;
      return;
    }
    this.attach(id, ws, null, { instance, offset, gridVersion: flow.gridVersion }, flow.attachId);
  }

  async transcript(id, file) {
    const t = this.terms.get(id);
    return t ? { data: t.buffer, sizes: replaySizes(t) } : decodeTranscript(await fs.promises.readFile(file, 'utf8'));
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

  start(id, { command, kind, cwd, cols = 100, rows = 30, name, transcript, env: extraEnv = {}, originalCommand, flags, resumed, snapshot }) {
    if (!validGrid(cols, rows)) throw new Error('Invalid terminal size');
    this.kill(id);
    let previous = '', sizes = [], boundary = '';
    if (transcript) {
      try {
        const saved = snapshot ?? decodeTranscript(fs.readFileSync(transcript, 'utf8'));
        previous = saved.data;
        sizes = saved.sizes;
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
      // Leave any full-screen mode, push the old screen into scrollback, then mark the restart,
      // so the new session draws on a clean screen while the old output stays scrollable.
      if (previous) {
        // A killed TUI may have left an incomplete escape, hidden cursor,
        // mouse capture or scrolling margins behind.
        boundary = '\x18\x1b[?2026l\x1b[?1049l\x1b[!p\x1b[20l\x1b[?1000;1002;1003;1004;1006;1016;2004l\x1b[?25h\x1b[r\x1b[999;1H\x1b[0m' +
          '\r\n'.repeat(rows) + '\x1b[90m──── session restarted ' + new Date().toLocaleString() + ' ────\x1b[0m\r\n';
      }
    }
    const shell = this.shell();
    const dir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    // Run the agent CLI inside an interactive login shell so PATH, nvm, aliases etc. match
    // the user's normal terminal.
    const args = terminalArgs(command ? agentLaunchScript(command, name || id) : '');
    const env = cleanEnv(extraEnv);
    const proc = pty.spawn(shell, args, { name: 'xterm-256color', cols, rows, cwd: dir, env });
    const term = {
      id, proc, sizes, originalCommand, kind, flags, resumed, startedAt: Date.now(),
      scrollback: previous, get buffer() { return this.scrollback; },
      pending: '', total: previous.length, transcript, dirty: false, mark: null,
      clients: new Set(), cols, rows, cwd: dir, command, exited: false, lastOutput: Date.now(),
    };
    term.instance = randomUUID();
    recordSize(term);
    proc.onData((data) => {
      if (this.terms.get(id) !== term) return;
      if (!command) trackShellPaste(term, data);
      // Initial ConPTY cursor queries alone don't mean the CLI is ready.
      if (!term.hasOutput && (data.includes('\x1b[?2004h') || stripVTControlCharacters(data).trim())) term.hasOutput = true;
      this.signal(id, 'output', data);
      // Keep the last screen visible while the CLI loads. Only push it into
      // scrollback when a replacement screen actually arrives.
      if (boundary) { data = boundary + data; boundary = ''; }
      term.scrollback += data;
      term.total += data.length;
      compactScreen(term);
      term.lastOutput = Date.now();
      term.dirty = true;
      if (term.clients.size) {
        if (!term.pending) {
          const visible = [...term.clients].some((c) => !c.visible || c.visible.has(id));
          term.timer = setTimeout(() => this.drain(term), visible ? 12 : 200);
        }
        term.pending += data;
        if (term.pending.length >= 32768) this.drain(term);
      }
    });
    proc.onExit(({ exitCode }) => {
      if (this.terms.get(id) !== term) return;
      this.drain(term);
      this.signal(id, 'exit', exitCode);
      term.exited = true;
      term.exitCode = exitCode;
      broadcast(term, { type: 'exit', id, exitCode });
    });
    this.terms.set(id, term);
    this.signal(id, 'start');
    return term;
  }

  attach(id, ws, snapshot, resume, attachId) {
    const t = this.terms.get(id);
    if (!t) return;
    this.drain(t);
    t.clients.add(ws);
    ws.delivery?.set(id, { parsed: t.total, sent: t.total, attachId });
    t.detachedAt = 0;
    // markOffset: where in the replayed output the last prompt was pasted, so the client can
    // recreate its "output since the prompt" marker after a page reload.
    const buffer = t.buffer;
    const start = t.total - buffer.length;
    // A cached emulator already parsed the prefix, including any incomplete
    // escape sequence. Only continue the same process with a gap-free suffix.
    // Offsets are JS string lengths, as in recordSize and the review marker.
    const missed = resume?.gridVersion == null ? undefined : (t.gridVersion ?? 0) - resume.gridVersion;
    const continued = !snapshot && !t.exited && resume?.instance === t.instance &&
      (missed == null || (Number.isSafeInteger(missed) && missed >= 0 && missed < t.sizes.length &&
        t.sizes.at(-1 - missed)[0] <= resume.offset && (!missed || t.sizes.at(-missed)[0] >= resume.offset))) &&
      Number.isSafeInteger(resume?.offset) && resume.offset >= (t.rawStart ?? start) && resume.offset <= t.total &&
      resume.offset >= t.sizes[0][0];
    const from = continued ? resume.offset : start;
    const markOffset = t.mark != null && t.mark >= from && t.mark >= (t.rawStart ?? start) ? t.mark - from : null;
    const append = !!snapshot?.data && buffer.startsWith(snapshot.data);
    ws.send(JSON.stringify({ type: 'replay', id, attachId, instance: t.instance, hasOutput: !!t.hasOutput,
      total: t.total, continued, append, orderedResize: true, cols: t.cols, rows: t.rows,
      gridVersion: t.gridVersion ?? 0, sizes: append ? [] : replaySizes(t, from, continued ? missed : undefined),
      data: buffer.slice(append ? snapshot.data.length : from - start),
      exited: t.exited, exitCode: t.exitCode, shellOnly: !t.command, cwd: t.cwd, markOffset }));
  }

  detach(ws) {
    for (const t of this.terms.values()) {
      if (!t.clients.delete(ws)) continue;
      if (!t.clients.size) t.detachedAt = Date.now();
      else this.fitClients(t.id);
    }
    ws.grids?.clear();
    ws.delivery?.clear();
  }

  // A PTY has one grid even when two windows show the same thread. Use
  // the largest grid that fits every visible pane. Hidden panes catch up
  // when they return, without competing resize requests from the browsers.
  fitClients(id, ws, cols, rows) {
    const t = this.terms.get(id);
    if (!t || t.exited) return;
    if (ws && validGrid(cols, rows)) (ws.grids ??= new Map()).set(id, { cols, rows });
    let width = Infinity, height = Infinity;
    for (const client of t.clients) {
      const size = client.grids?.get(id);
      if (!size || (client.visible && !client.visible.has(id))) continue;
      width = Math.min(width, size.cols);
      height = Math.min(height, size.rows);
    }
    if (width !== Infinity) this.resize(id, width, height);
  }

  setVisible(ws, ids) {
    const previous = ws.visible;
    ws.visible = new Set(ids);
    for (const id of ws.grids?.keys() || []) {
      if ((previous?.has(id) ?? true) !== ws.visible.has(id)) this.fitClients(id);
    }
  }

  write(id, data, binary = false, waiting = false) {
    const t = this.terms.get(id);
    if (t && !t.exited) {
      if (binary) {
        // X10 coordinates are single bytes. UTF-8 would turn a coordinate
        // above column 95 into multiple bytes and leak keystrokes to the CLI.
        if (/^\x1b\[M[\x20-\xff][\x21-\xff]{2}$/.test(data)) t.proc.write(Buffer.from(data, 'latin1'));
        return;
      }
      // xterm sends a bracketed paste as one input event. The carriage
      // returns inside it and Alt+Enter are editable line breaks.
      const multiline = data === '\x1b\r' || (data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~'));
      // Terminal replies, focus reports and mouse scrolling aren't drafts.
      if (!/^(?:\x1b\[(?:[IO]|[?>]?[\d;]*(?:[Rc]|\$y)|0n|[468];\d+;\d+t|<\d+;\d+;\d+[Mm])|\x1b\](?:10|11|12);rgb:[\da-f/]+(?:\x07|\x1b\\))+$/i.test(data)) {
        t.edit = (t.edit || 0) + 1;
        t.lastKey = Date.now();
        if (!multiline && /[\r\x03\x15]$/.test(data)) {
          t.draft = false;
          t.lastInput = t.lastKey;
        } else if (multiline || !controlKeys.test(data)) {
          if (!(waiting && /^[yn]$/i.test(data))) t.draft = true;
          t.lastInput = t.lastKey;
        }
        if (t.command && !multiline) this.signal(id, 'input', data);
      }
      t.proc.write(data);
      return !multiline && data.includes('\r');
    }
  }

  /** Paste text the way a terminal does (bracketed paste) and optionally press Enter. */
  paste(id, text, submit, onSubmitted, canSubmit) {
    const t = this.terms.get(id);
    if (!t || t.exited) return false;
    const clean = text.replace(/\r\n/g, '\n').replace(/\x1b\[20[01]~/g, '');
    // Keep multiline agent prompts intact even when ConPTY elides mode
    // changes. Never inject raw line breaks or control keys into a shell.
    const plain = t.command === '' && !t.bracketedPaste;
    if (plain && /[\x00-\x1f\x7f]/.test(clean)) throw new Error('This shell accepts one line of plain text at a time.');
    this.drain(t);
    const edit = t.edit = (t.edit || 0) + 1;
    t.mark = t.total;
    t.lastInput = Date.now();
    t.draft = true;
    broadcast(t, { type: 'mark', id });
    const paste = plain ? clean : `\x1b[200~${clean}\x1b[201~`;
    t.proc.write(paste);
    if (submit) {
      // TUIs need a moment to absorb a large paste before Enter is treated as "send".
      const delay = Math.min(1500, 250 + clean.length / 20);
      setTimeout(() => {
        let sent = false;
        try {
          if (this.terms.get(id) === t && !t.exited && t.edit === edit && (!canSubmit || canSubmit())) {
            sent = this.write(id, '\r');
          }
        } catch {
          // A PTY can close before its exit event arrives. This timer runs
          // outside the HTTP handler, so report an interrupted send here.
          t.draft = true;
        }
        onSubmitted?.(sent ? paste : null);
      }, delay);
    }
    return true;
  }

  // Ask the running TUI to render a new frame without sending keystrokes.
  // Restore from the server even if the browser leaves during the redraw.
  redraw(id) {
    const t = this.terms.get(id);
    if (!t?.command || t.exited || t.restoreSize) return;
    const { cols, rows } = t;
    this.resize(id, cols < 1000 ? cols + 1 : cols - 1, rows);
    if (t.cols === cols) return;
    t.restoreSize = setTimeout(() => {
      if (this.terms.get(id) === t) this.resize(id, cols, rows);
    }, 120);
  }

  resize(id, cols, rows) {
    const t = this.terms.get(id);
    if (!t || t.exited || !validGrid(cols, rows)) return;
    clearTimeout(t.restoreSize);
    t.restoreSize = null;
    if (t.cols === cols && t.rows === rows) return;
    // Send all bytes from the old grid before announcing the next one.
    this.drain(t);
    try { t.proc.resize(cols, rows); } catch { return; }
    t.cols = cols;
    t.rows = rows;
    recordSize(t);
    compactScreen(t);
    broadcast(t, { type: 'grid', id, instance: t.instance, gridVersion: t.gridVersion, cols, rows });
    if (t.total) t.dirty = true;
  }

  kill(id, requireSave = false) {
    const t = this.terms.get(id);
    if (!t) return;
    if (t.dirty && t.transcript) {
      try {
        fs.mkdirSync(path.dirname(t.transcript), { recursive: true });
        fs.writeFileSync(t.transcript, encodeTranscript(t));
        this.saved(id, true);
      } catch { if (requireSave) return false; }
    }
    clearTimeout(t.timer);
    clearTimeout(t.restoreSize);
    t.exited = true;
    t.clients.clear();
    try { t.proc.kill(); } catch {}
    this.terms.delete(id);
    this.signal(id, 'stop');
    return true;
  }

  status() {
    return [...this.terms.values()].map((t) => ({ id: t.id, cwd: t.cwd, exited: t.exited, lastOutput: t.lastOutput, pid: t.proc.pid, startedAt: t.startedAt, command: t.command }));
  }

  killAll() {
    for (const id of [...this.terms.keys()]) this.kill(id);
  }
}
