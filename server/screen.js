// A terminal is stateful. A rolling byte tail alone loses both the cells that
// haven't changed recently and the modes required to interpret the next bytes.
import xterm from '@xterm/xterm';
import serialize from '@xterm/addon-serialize';
import unicode from '@xterm/addon-unicode11';
import os from 'node:os';
import { limitColumns, preserveHistory } from '../public/terminal-view.js';

export function useUnicode(term) {
  term.loadAddon(new unicode.Unicode11Addon());
  term.unicode.activeVersion = '11';
}

const KEEP = 320_000;
const LIMIT = 560_000;

// ESC 7 saves the text attributes as well as a position. A later ESC 8 can
// restore those attributes long after the original bytes have been trimmed.
function rendition(a) {
  const codes = [0];
  if (a.isBold()) codes.push(1);
  if (a.isDim()) codes.push(2);
  if (a.isItalic()) codes.push(3);
  if (a.isUnderline()) codes.push(4);
  if (a.isBlink()) codes.push(5);
  if (a.isInverse()) codes.push(7);
  if (a.isInvisible()) codes.push(8);
  if (a.isStrikethrough()) codes.push(9);
  if (a.isOverline()) codes.push(53);
  for (const [mode, color, rgb] of [[38, a.getFgColor(), a.isFgRGB()], [48, a.getBgColor(), a.isBgRGB()]]) {
    if (rgb) codes.push(mode, 2, color >> 16, (color >> 8) & 255, color & 255);
    else if (color >= 0) codes.push(mode, 5, color);
  }
  return '\x1b[' + codes.join(';') + 'm';
}

const move = (x, y) => '\x1b[' + (y + 1) + ';' + (x + 1) + 'H';

// Margins, tab stops and DECSC belong to each buffer separately. Rebuild
// them before setting the live cursor, since each can move it.
function bufferState(b, term) {
  let state = '';
  if (b.scrollTop || b.scrollBottom !== term.rows - 1) {
    state += '\x1b[' + (b.scrollTop + 1) + ';' + (b.scrollBottom + 1) + 'r';
  }
  for (let x = 0; x < term.cols; x++) {
    if (!!b.tabs[x] === (x % 8 === 0)) continue;
    state += '\x1b[3g';
    for (let col = 0; col < term.cols; col++) {
      if (b.tabs[col]) state += '\x1b[' + (col + 1) + 'G\x1bH';
    }
    break;
  }
  const graphics = b.savedCharset?.q === '─';
  if (b.savedX || b.savedY > b.ybase || !b.savedCurAttrData.isAttributeDefault() || graphics) {
    state += move(b.savedX, Math.max(0, b.savedY - b.ybase)) + rendition(b.savedCurAttrData);
    state += graphics ? '\x1b(0\x1b7\x1b(B' : '\x1b7';
    state += rendition(term._core._inputHandler._curAttrData);
  }
  return state;
}

function cursorState(term) {
  const core = term._core;
  const b = core.buffer;
  const origin = term.modes.originMode;
  const wrapPending = b.x === term.cols;
  let state = bufferState(b, term);
  if (origin) state = '\x1b[?6l' + state + '\x1b[?6h';
  const row = b.y - (origin ? b.scrollTop : 0);
  // Addressing column cols + 1 clamps to the last cell, losing the pending
  // line wrap. Reprint just that glyph (including a wide glyph's first cell).
  if (wrapPending) {
    const line = term.buffer.active.getLine(b.ybase + b.y);
    let x = term.cols - 1;
    if (line.getCell(x).getWidth() === 0) x--;
    const cell = line.getCell(x);
    state += move(x, row) + rendition(cell) + (cell.getChars() || ' ');
    return state + rendition(core._inputHandler._curAttrData);
  }
  return state + move(b.x, row);
}

function clippedGlyph(term) {
  const b = term._core.buffer;
  const last = term.cols - 1;
  for (let i = b.ybase; i < b.lines.length; i++) {
    const line = b.lines.get(i);
    if (line.getWidth(last - 1) === 2 && line.getWidth(last) !== 0) return true;
  }
  return false;
}

function prepareCells(term, scrollback) {
  // With wrapping disabled, overwriting the right half of a wide
  // character can leave a second printable glyph in its placeholder.
  // xterm skips that cell on screen, but the serializer would print it
  // on a new line and shift every subsequent row.
  const core = term._core;
  const last = term.cols - 1;
  for (const buffer of [core.buffers.normal, core.buffers.alt]) {
    const { lines } = buffer;
    for (let i = Math.max(0, lines.length - term.rows - scrollback); i < lines.length; i++) {
      const line = lines.get(i);
      // A cursor move can't trigger an automatic wrap. Print an actual
      // space when an erased first column would otherwise shift the row.
      if (line.isWrapped && !line.hasContent(0) && line.getTrimmedLength()) {
        line.setCell(0, buffer.getWhitespaceCell(line.loadCell(0, term.buffer.normal.getNullCell())));
      }
      if (line.getWidth(last - 1) !== 2 || line.getWidth(last) === 0) continue;
      const blank = buffer.getNullCell();
      const glyph = line.getString(last - 1);
      const width = core.unicodeService.getStringCellWidth(glyph);
      // A clipped emoji may leave its variation selector attached to
      // a blank or narrow character. Keep only the occupied columns.
      if (width < 2) {
        if (!width) line.setCell(last - 1, blank);
        else line.setCellFromCodepoint(last - 1, glyph.codePointAt(0), 1, line.loadCell(last - 1, term.buffer.normal.getNullCell()));
        line.setCell(last, blank);
      } else line.setCellFromCodepoint(last, 0, 0, blank);
    }
  }
}

// Prefer a break between commands. In particular xterm can handle a
// clipped emoji differently if the next printable character starts a
// new write. Never split the UTF-16 pair itself.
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
  if (cut <= 0 || (start + cut <= (t.rawStart ?? 0) && t.sizes.length <= 64)) return;
  const [, cols, rows] = t.sizes[0];
  const term = new xterm.Terminal({
    allowProposedApi: true, disableStdin: true, cols, rows, scrollback: 1000, reflowCursorLine: true,
    scrollOnEraseInDisplay: t.kind === 'agy',
    ...(process.platform === 'win32' && { windowsPty: { backend: 'conpty', buildNumber: Number(os.release().split('.')[2]) } }),
  });
  const addon = new serialize.SerializeAddon();
  try {
    useUnicode(term);
    limitColumns(term);
    term.loadAddon(addon);
    if (t.command) preserveHistory(term, () => false);
    let pos = 0;
    async function advance(end) {
      while (pos < end) {
        const next = end - pos > 32768 ? boundary(data, pos + 32768) : end;
        await new Promise(resolve => term.write(data.slice(pos, next), resolve));
        pos = next;
      }
    }
    const sizes = t.sizes.slice();
    let grid = 1;
    // A long OSC or DCS may cross the preferred cut. Keep parsing at
    // recorded sizes until the parser is between commands.
    let end = cut;
    for (;;) {
      while (grid < sizes.length && sizes[grid][0] <= start + end) {
        const [at, width, height] = sizes[grid++];
        await advance(at - start);
        term.resize(width, height);
      }
      await advance(end);
      if (!term._core._inputHandler._parser.currentState && !/[\uDC00-\uDFFF]/.test(data[end])) {
        // With wrapping disabled, a clipped emoji can leave a combining
        // mark on an unrelated glyph. Give the next redraw one chunk to
        // finish before normalizing such a transient screen.
        if (end !== cut || end === data.length || !clippedGlyph(term)) break;
      }
      if (end === data.length) return;
      end = Math.min(end + 8192, data.length);
      if (/[\uDC00-\uDFFF]/.test(data[end])) end++;
    }
    const scrollback = Math.floor(80000 / term.cols);
    const core = term._core;
    prepareCells(term, scrollback);
    let prefix = addon.serialize({ scrollback });
    if (prefix.length > KEEP) prefix = addon.serialize({ scrollback: 0 });
    // The serializer forces wraps with temporary dashes. On a fully
    // erased line CSI 0 C actually moves one cell, leaving a dash behind.
    prefix = prefix.replaceAll('\x1b[A\x1b[0C\x1b[' + term.cols + 'X\x1b[0D\x1b[B',
      '\x1b[A\r\x1b[' + term.cols + 'X\x1b[B');
    if (term.buffer.active.type === 'alternate') {
      // Save the underlying shell's state explicitly. 1049h would
      // overwrite its saved attributes with those of the running TUI.
      const normal = core.buffers.normal;
      prefix = prefix.replace('\x1b[?1049h\x1b[H', () =>
        bufferState(normal, term) + move(normal.x, normal.y) + '\x1b[0m\x1b[?1047h\x1b[H');
    }
    // The serializer restores mouse tracking, but not the SGR encoding
    // used for wheel events or cursor visibility.
    if (core.coreMouseService.activeEncoding === 'SGR') prefix += '\x1b[?1006h';
    if (core.coreMouseService.activeEncoding === 'SGR_PIXELS') prefix += '\x1b[?1016h';
    if (core.coreService.isCursorHidden) prefix += '\x1b[?25l';
    prefix += cursorState(term);
    if (term.options.convertEol) prefix += '\x1b[20h';
    // Restore DEC line drawing only after printing the Unicode cells.
    const charset = core._charsetService;
    for (let i = 0; i < 4; i++) {
      if (charset._charsets[i]?.q === '─') prefix += '\x1b' + '()*+'[i] + '0';
    }
    prefix += ['', '\x0e', '\x1bn', '\x1bo'][charset.glevel] || '';
    // Keep absolute live offsets stable. Only the literal tail can be
    // resumed incrementally by clients with an older parser.
    t.rawStart = start + pos;
    t.scrollback = prefix + t.scrollback.slice(pos);
    t.sizes = [[t.rawStart - prefix.length, term.cols, term.rows], ...t.sizes.slice(grid)];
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
      const grids = t.sizes.length;
      await checkpoint(t);
      if (!(t.rawStart > before) && t.sizes.length >= grids) break;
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
