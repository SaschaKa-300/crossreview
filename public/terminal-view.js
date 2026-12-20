// Cold panes keep just a scroll anchor. A few recently viewed live panes
// retain their exact parser and screen state without subscribing to output.
const positions = new Map();
const grids = new Map();

export function recentPanes() {
  const saved = new Map();
  const maxCells = 2_500_000;
  // xterm uses 12 bytes per cell, plus line and renderer overhead. Bound both
  // large scrollbacks and the number of renderers, independent of thread count.
  const cells = p => (p.term.buffer.normal.length + p.term.buffer.alternate.length) * p.term.cols;
  const take = id => {
    const pane = saved.get(id);
    if (pane) {
      saved.delete(id);
      clearTimeout(pane.expiry);
    }
    return pane;
  };
  const discard = id => take(id)?.dispose();
  return {
    put(p) {
      if (!p.instance || !Number.isSafeInteger(p.offset) || p.stopped || p.exited || p.replaying ||
          p.closed || cells(p) > maxCells) return p.dispose();
      p.suspended = true;
      p.attached = false;
      p.term.options.disableStdin = true;
      p.observer.disconnect();
      discard(p.id);
      saved.set(p.id, p);
      p.expiry = setTimeout(() => discard(p.id), 3 * 60_000);
      while (saved.size > 6 || [...saved.values()].reduce((n, pane) => n + cells(pane), 0) > maxCells) {
        discard(saved.keys().next().value);
      }
    },
    take(id, agent) {
      const p = take(id);
      if (p && JSON.stringify(p.agent) !== JSON.stringify(agent)) return p.dispose();
      return p;
    },
    forget(thread) {
      for (const id of saved.keys()) if (id.startsWith(thread + '|')) discard(id);
    },
  };
}

function anchor(term) {
  const b = term.buffer.active;
  if (b.type !== 'normal' || b.viewportY >= b.baseY) return;
  const place = { top: b.viewportY, base: b.baseY };
  for (let n = 0; n < Math.min(term.rows, 5); n++) {
    const text = b.getLine(b.viewportY + n)?.translateToString(true).trim();
    if (text) return { ...place, text: text.slice(0, 40), n };
  }
  return place;
}

function restore(term, place) {
  if (!place || term.buffer.active.type !== 'normal') return;
  const b = term.buffer.normal;
  // A checkpoint can retain less history than the cached emulator. Search
  // from the same distance above the bottom if the buffer got shorter.
  let row = Math.max(0, place.top + Math.min(0, b.baseY - place.base));
  if (place.text) {
    // Prefer nearby matches for repeating prompts and table headings.
    for (let d = 0; d < b.length; d++) {
      const match = [row + d, row - d].find((y) => y >= 0 && y <= b.baseY &&
        b.getLine(y + place.n)?.translateToString(true).includes(place.text));
      if (match !== undefined) { row = match; break; }
    }
  }
  term.scrollToLine(row);
}

export function linesOf(buffer, start = 0, end = buffer.length) {
  const lines = [];
  for (let i = start; i < end; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const text = line.translateToString(!buffer.getLine(i + 1)?.isWrapped);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.join('\n').trimEnd();
}

// xterm 6 leaves the old columns allocated on screens without reflow.
// Both its DOM renderer and its serializer read to the physical end of
// those rows. Clip only non-reflowing buffers, never normal reflowed text.
export function limitColumns(term) {
  let width = term.cols;
  term.onResize(({ cols }) => {
    const shrinking = cols < width;
    width = cols;
    if (!shrinking) return;
    const buffers = term._core?.buffers;
    if (!buffers) return;
    for (const b of [buffers.normal, buffers.alt]) {
      if (b._isReflowEnabled) continue;
      const blank = b.getNullCell();
      for (let i = 0; i < b.lines.length; i++) {
        const line = b.lines.get(i);
        if (line.length <= cols) continue;
        if (line.getWidth(cols - 1) === 2) line.setCell(cols - 1, blank);
        line.resize(cols, blank);
      }
    }
  });
}

// A recording that leaves the alternate screen would otherwise end on
// whatever was underneath it (often just the CLI's welcome screen).
export function preserveHistory(term, inline, enabled = () => true) {
  for (const final of ['h', 'l']) {
    term.parser.registerCsiHandler({ prefix: '?', final }, params =>
      enabled() && inline() && params.some(v => [47, 1047, 1049].includes(v)));
  }
  term.parser.registerCsiHandler({ final: 'J' }, ([mode]) => mode === 3 && enabled());
}

export function bindTerminal(p, id, body, jump, readOutput) {
  const { term, fit } = p;
  if (term.onResize) limitColumns(term);
  const agy = p.agent?.kind === 'agy';
  let historyOnly = false;
  // Keep normal scrollback on redraw. Live full-screen TUIs and replacement
  // shells must still be able to switch buffers.
  if (p.agent) preserveHistory(term, () => historyOnly, () => !p.shellOnly);
  // xterm 6 queues scrollbar updates behind a paint. After a hidden resize
  // the scrollbar may still be clamped to the old height (even zero).
  function syncScroll() {
    const viewport = term._core?._viewport;
    if (!viewport?._sync) return;
    viewport._latestYDisp = undefined;
    viewport._sync();
  }
  function scroll(rows) {
    const b = term.buffer.active;
    const target = Math.max(0, Math.min(b.baseY, b.viewportY + rows));
    if (target === b.viewportY) return;
    term.scrollToLine(target);
    if (b.viewportY !== target) {
      syncScroll();
      term.scrollToLine(target);
    }
    update();
  }
  const update = () => {
    if (p.replaying) return;
    const b = term.buffer.active;
    const hidden = b.type !== 'normal' || b.viewportY === b.baseY;
    if (jump.hidden !== hidden) jump.hidden = hidden;
  };
  term.onScroll(update);
  term.buffer.onBufferChange(update);
  jump.onclick = () => { scroll(Infinity); term.focus(); };

  // With mouse reporting enabled xterm normally forwards wheel input to the
  // CLI, which can move the prompt history instead of the visible viewport.
  let remainder = 0;
  body.addEventListener('wheel', (e) => {
    if (!e.deltaY || e.ctrlKey || e.metaKey || p.replaying) return;
    const b = term.buffer.active;
    if (b.type === 'alternate') {
      if (!e.shiftKey && (p.shellOnly || term.modes.mouseTrackingMode !== 'none')) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.deltaY < 0) readOutput();
      return;
    }
    if (p.shellOnly && !e.shiftKey) return;
    if (!b.baseY) {
      if (!e.shiftKey || e.deltaY >= 0) return;
      e.preventDefault();
      e.stopPropagation();
      readOutput();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const rowHeight = body.clientHeight / term.rows || 16;
    const amount = e.deltaY * (e.deltaMode === 1 ? 1 : e.deltaMode === 2 ? term.rows - 1 : 1 / rowHeight);
    if (remainder * amount < 0) remainder = 0;
    remainder += amount;
    const rows = Math.trunc(remainder);
    remainder -= rows;
    if (rows) scroll(rows);
  }, { capture: true, passive: false });
  body.addEventListener('keydown', (e) => {
    if (!e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || p.replaying) return;
    const key = e.key;
    if (!['PageUp', 'PageDown', 'Home', 'End'].includes(key)) return;
    if (p.shellOnly && term.buffer.active.type === 'alternate') return;
    e.preventDefault();
    e.stopPropagation();
    if (term.buffer.active.type === 'alternate') { readOutput(); return; }
    if (key === 'Home') scroll(-Infinity);
    else if (key === 'End') scroll(Infinity);
    else if (!term.buffer.normal.baseY && key === 'PageUp' && !p.shellOnly) readOutput();
    else scroll((term.rows - 1) * (key === 'PageUp' ? -1 : 1));
  }, true);

  const hasLayout = () => !document.hidden && body.clientWidth && body.clientHeight;
  // The fit add-on divides by an already-rounded canvas size. At fractional
  // Windows zoom the same pane can then alternate between two row counts.
  const propose = fit.proposeDimensions.bind(fit);
  fit.proposeDimensions = () => {
    const renderer = term._core?._renderService;
    const dims = renderer?.dimensions;
    if (!dims || !hasLayout()) return propose();
    // A cached pane can move to another display without a CSS resize.
    // Never divide old device measurements by the new display scale.
    if (Math.abs(dims.device.canvas.height / devicePixelRatio - dims.css.canvas.height) > 0.51) {
      renderer.handleDevicePixelRatioChange?.();
    }
    const cell = renderer.dimensions.device.cell;
    if (!cell.width || !cell.height) return propose();
    const { width, height } = body.getBoundingClientRect();
    const gutter = term.options.overviewRuler?.width || 14;
    return {
      cols: Math.max(2, Math.min(1000, Math.floor((Math.floor(width) - gutter) * devicePixelRatio / cell.width))),
      rows: Math.max(1, Math.min(500, Math.floor(Math.floor(height) * devicePixelRatio / cell.height))),
    };
  };
  // A grid from an identical pane lets us replay before opening xterm's DOM
  // renderer. Keep only dimensions, never another thread's terminal or text.
  let measured = false;
  p.prepare = (deferred) => {
    if (!hasLayout() || p.el.classList.contains('folded')) return;
    // Apply missed output at its original size before fitting the new layout.
    if (p.suspended) return fit.proposeDimensions();
    const { width, height } = body.getBoundingClientRect();
    const key = [width, height, term.options.fontFamily, term.options.fontSize, devicePixelRatio].join('/');
    const grid = grids.get(key);
    if (!term.element && grid) {
      term.resize(grid.cols, grid.rows);
      measured = true;
      return grid;
    }
    if (!term.element && deferred) return;
    p.mount();
    fit.fit();
    measured = true;
    const size = { cols: term.cols, rows: term.rows };
    if (grids.size >= 24) grids.delete(grids.keys().next().value);
    grids.set(key, size);
    return size;
  };
  const measure = fit.fit.bind(fit);
  fit.fit = () => {
    if (p.suspended || p.replaying || !hasLayout()) return;
    const dims = fit.proposeDimensions();
    if (!dims) return;
    if (p.orderedResize && p.attached && !p.stopped && !p.exited) {
      if (p.requested?.cols !== dims.cols || p.requested?.rows !== dims.rows) {
        p.requested = dims;
        p.resize(dims);
      }
      return;
    }
    if (dims.cols === term.cols && dims.rows === term.rows) return;
    const place = anchor(term);
    measure();
    syncScroll();
    if (place) restore(term, place);
    update();
  };

  // Resize in stream order. The server flushes the old grid's output before
  // this frame, and the empty write waits for xterm to parse those bytes.
  p.grid = ({ cols, rows }) => p.afterReplay(() => {
    term.write('', () => {
      if (p.disposed || (term.cols === cols && term.rows === rows)) return;
      const place = anchor(term);
      term.resize(cols, rows);
      syncScroll();
      if (place) restore(term, place);
      update();
      p.repaint();
    });
  });

  // A window can return with stale rows even when the grid hasn't changed.
  // Wait for layout and all previously queued writes, then redraw just the
  // viewport. Never force a PTY resize or replay scrollback to fix the display.
  let frame;
  const canPaint = () => !p.disposed && !p.suspended && !p.replaying && hasLayout();
  p.repaint = () => {
    if (frame !== undefined || p.disposed || p.replaying || document.hidden) return;
    frame = requestAnimationFrame(() => {
      if (!canPaint()) { frame = undefined; return; }
      term.write('', () => {
        frame = undefined;
        if (!canPaint()) return;
        fit.fit();
        syncScroll();
        update();
        term.refresh(0, term.rows - 1);
      });
    });
  };

  // Coalesce a stream of small chunks into one repair after a large burst.
  // Limit the wait for agents that keep streaming progress indefinitely.
  let burstTimer, volume = 0, lastWrite = 0;
  p.write = (data, parsed) => p.afterReplay(() => {
    term.write(data, parsed);
    if (document.hidden) return;
    const now = performance.now();
    if (now - lastWrite > 250 && !burstTimer) volume = 0;
    lastWrite = now;
    volume += data.length;
    if (burstTimer || volume < 1024) return;
    function settle() {
      const time = performance.now();
      if (time - lastWrite < 150 && time - now < 1000) {
        burstTimer = setTimeout(settle, 150);
        return;
      }
      burstTimer = undefined;
      volume = 0;
      p.repaint();
    }
    burstTimer = setTimeout(settle, 150);
  });

  p.dispose = () => {
    p.disposed = true;
    p.composer?.dispose();
    cancelAnimationFrame(frame);
    clearTimeout(burstTimer);
    if (!p.replaying) {
      const place = anchor(term);
      positions.delete(id);
      if (place) positions.set(id, place);
      if (positions.size > 100) positions.delete(positions.keys().next().value);
    }
    p.observer.disconnect();
    term.dispose();
  };

  // Writes are asynchronous. Replay each span at its recorded dimensions
  // before making the next resize, with live bytes queued behind the replay.
  let pending = [], generation = 0;
  p.afterReplay = (fn) => p.replaying ? pending.push(fn) : fn();
  p.replay = (msg, done) => {
    // A cached pane may need a full replay after a long gap. Capture the
    // line the user was reading before resetting that same emulator.
    const place = !msg.continued && (generation ? anchor(term) : positions.get(id));
    p.suspended = false;
    p.orderedResize = !!msg.orderedResize;
    if (agy) term.options.scrollOnEraseInDisplay = !p.shellOnly;
    if (msg.append) {
      p.afterReplay(() => {
        historyOnly = false;
        term.options.disableStdin = false;
        if (msg.orderedResize) p.grid(msg);
        if (msg.data) term.write(msg.data);
        p.repaint();
        done?.();
      });
      return;
    }
    if (!measured && !msg.sizes?.length && msg.data) p.prepare(false);
    const token = ++generation;
    historyOnly = msg.type === 'snapshot' || !!msg.exited;
    pending = [];
    p.replaying = true;
    const cols = term.cols, rows = term.rows;
    // OSC palette changes require xterm's theme service during parsing.
    if (!term.element && /(?:\x1b\]|\x9d)(?:4|10|11|12|104|110|111|112)(?:;|\x07|\x1b|\x9c)/.test(msg.data)) p.mount();
    term.options.disableStdin = true;
    if (!msg.continued) p.marker = null;
    const changes = [...(msg.sizes || [])];
    if (msg.markOffset != null) changes.push([msg.markOffset]);
    changes.sort((a, b) => a[0] - b[0]);
    let offset = 0;
    function next() {
      if (p.disposed || token !== generation) return;
      while (changes.length && changes[0][0] <= offset) {
        const [, width, height] = changes.shift();
        if (width == null) { p.marker?.dispose(); p.marker = term.registerMarker(0); }
        else if (width > 1 && height > 0 && width <= 1000 && height <= 500) term.resize(width, height);
      }
      if (offset < msg.data.length) {
        const start = offset;
        offset = changes[0]?.[0] ?? msg.data.length;
        term.write(msg.data.slice(start, offset), next);
        return;
      }
      p.mount();
      const target = !p.orderedResize && hasLayout() && fit.proposeDimensions();
      if (target) term.resize(target.cols, target.rows);
      p.replaying = false;
      term.options.disableStdin = historyOnly || !!p.exited;
      if (target && (term.cols !== cols || term.rows !== rows)) p.resize(term);
      requestAnimationFrame(() => {
        if (p.disposed || token !== generation) return;
        syncScroll();
        restore(term, place);
        update();
      });
      done?.();
      for (const fn of pending.splice(0)) fn();
      p.repaint();
    }
    // A replacement recording starts with a fresh parser. xterm.reset()
    // clears the screen but leaves a partial CSI, OSC or DCS in progress.
    // Cancel it before resetting. A gap-free continuation needs that state.
    if (token === 1) next();
    else term.write(msg.continued ? '' : '\x18\x1b[?25h\x1b[20l', () => {
      if (p.disposed || token !== generation) return;
      if (!msg.continued) term.reset();
      next();
    });
  };
}
