// A terminal is stateful. A rolling byte tail alone loses both the cells that
// haven't changed recently and the modes required to interpret the next bytes.
import xterm from '@xterm/xterm';
import serialize from '@xterm/addon-serialize';
import unicode from '@xterm/addon-unicode11';
import os from 'node:os';
import { preserveHistory } from '../public/terminal-view.js';

export function useUnicode(term) {
  term.loadAddon(new unicode.Unicode11Addon());
  term.unicode.activeVersion = '11';
}

const KEEP = 320_000;
const LIMIT = 560_000;

// Leave the next escape (including a partial CSI) in the unparsed suffix.
function boundary(data, at) {
  const esc = data.lastIndexOf('\x1b', at);
  const line = data.lastIndexOf('\n', at - 1) + 1;
  if (line > 0 && line > esc && line > at - 8192) return line;
  if (esc > 0 && esc > at - 8192 && data[esc + 1] !== '\\') return esc;
  return /[\uDC00-\uDFFF]/.test(data[at]) ? at - 1 : at;
}

// Only long sessions pay for a checkpoint. Yield between chunks, keep the old
// recording valid for concurrent attaches and release the emulator afterwards.
async function checkpoint(t) {
  const data = t.scrollback;
  const start = t.total - data.length;
  const minimum = (t.sizes[32]?.[0] ?? start) - start;
  const cut = Math.max(minimum, boundary(data, Math.max(0, data.length - KEEP)));
  if (cut <= 0 || start + cut <= (t.rawStart ?? 0)) return;
  const [, cols, rows] = t.sizes[0];
  const term = new xterm.Terminal({
    allowProposedApi: true, disableStdin: true, cols, rows, scrollback: 1000, reflowCursorLine: true,
    scrollOnEraseInDisplay: t.kind === 'agy',
    ...(process.platform === 'win32' && { windowsPty: { backend: 'conpty', buildNumber: Number(os.release().split('.')[2]) } }),
  });
  const addon = new serialize.SerializeAddon();
  try {
    useUnicode(term);
    term.loadAddon(addon);
    if (t.command) preserveHistory(term, () => false);
    let pos = 0;
    async function advance(end) {
      while (pos < end) {
        const next = Math.min(end, pos + 32768);
        await new Promise(resolve => term.write(data.slice(pos, next), resolve));
        pos = next;
      }
    }
    const sizes = t.sizes.slice(1);
    // A long OSC or DCS may cross the preferred cut. Keep parsing at
    // recorded sizes until the parser is between commands.
    let end = cut;
    for (;;) {
      while (sizes.length && sizes[0][0] < start + end) {
        const [at, width, height] = sizes.shift();
        await advance(at - start);
        term.resize(width, height);
      }
      await advance(end);
      if (!term._core._inputHandler._parser.currentState && !/[\uDC00-\uDFFF]/.test(data[end])) break;
      if (end === data.length) return;
      end = Math.min(end + 8192, data.length);
      if (/[\uDC00-\uDFFF]/.test(data[end])) end++;
    }
    let prefix = addon.serialize({ scrollback: Math.floor(80000 / term.cols) });
    if (prefix.length > KEEP) prefix = addon.serialize({ scrollback: 0 });
    // The serializer restores mouse tracking, but not the SGR encoding
    // used for wheel events, cursor visibility or the scroll region.
    const core = term._core;
    if (core.coreMouseService.activeEncoding === 'SGR') prefix += '\x1b[?1006h';
    if (core.coreMouseService.activeEncoding === 'SGR_PIXELS') prefix += '\x1b[?1016h';
    if (core.coreService.isCursorHidden) prefix += '\x1b[?25l';
    const b = core.buffer;
    if (b.scrollTop || b.scrollBottom !== term.rows - 1) {
      prefix += '\x1b7\x1b[' + (b.scrollTop + 1) + ';' + (b.scrollBottom + 1) + 'r\x1b8';
    }
    // Keep absolute live offsets stable. Only the literal tail can be
    // resumed incrementally by clients with an older parser.
    t.rawStart = start + pos;
    t.scrollback = prefix + t.scrollback.slice(pos);
    t.sizes = [[t.rawStart - prefix.length, term.cols, term.rows], ...t.sizes.filter(([at]) => at >= t.rawStart)];
    t.dirty = true;
  } finally { term.dispose(); }
}

export function compactScreen(t) {
  if (t.total - (t.rawStart || 0) > 1024 * 1024 && !t.paused && t.proc?.pause) {
    t.proc.pause();
    t.paused = true;
  }
  if (t.compacting) return t.compacting;
  if (t.total - (t.rawStart || 0) <= LIMIT && t.sizes.length <= 64) return;
  t.compacting = compact(t);
  return t.compacting;
}

async function compact(t) {
  try {
    do {
      const before = t.rawStart || 0;
      await checkpoint(t);
      if (!(t.rawStart > before)) break;
    } while (t.total - t.rawStart > LIMIT || t.sizes.length > 64);
  } catch (error) {
    console.error('Cannot save terminal screen:', error.message);
  } finally {
    // Even malformed output (e.g. an unterminated control string) must
    // not allow the recording to grow without bound.
    if (t.scrollback.length > 1024 * 1024 || t.sizes.length > 128) {
      t.scrollback = t.scrollback.slice(-KEEP);
      t.rawStart = t.total - t.scrollback.length;
      const active = t.sizes.findLastIndex(([at]) => at <= t.rawStart);
      t.sizes = t.sizes.slice(Math.max(active, t.sizes.length - 64, 0));
    }
    t.compacting = null;
    if (t.paused) {
      t.paused = false;
      if (!t.exited) t.proc.resume();
    }
  }
}
