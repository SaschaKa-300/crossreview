// Keep a small text anchor instead of retaining hidden xterm instances or
// assuming a screen row number will still be valid after a width change.
const positions = new Map();

function anchor(term) {
  const b = term.buffer.active;
  if (b.type !== 'normal' || b.viewportY >= b.baseY) return;
  for (let n = 0; n < Math.min(term.rows, 5); n++) {
    const text = b.getLine(b.viewportY + n)?.translateToString(true).trim();
    if (text) return { text: text.slice(0, 40), top: b.viewportY, n };
  }
  return { top: b.viewportY };
}

function restore(term, place) {
  if (!place || term.buffer.active.type !== 'normal') return;
  const b = term.buffer.normal;
  let row = Math.min(place.top, b.baseY);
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

export function linesOf(buffer, start = 0) {
  const lines = [];
  for (let i = start; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const text = line.translateToString(!buffer.getLine(i + 1)?.isWrapped);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.join('\n').trimEnd();
}

export function bindTerminal(p, id, body, jump, readOutput) {
  const { term, fit } = p;
  const update = () => {
    const b = term.buffer.active;
    const hidden = b.type !== 'normal' || b.viewportY === b.baseY;
    if (jump.hidden !== hidden) jump.hidden = hidden;
  };
  term.onScroll(update);
  term.buffer.onBufferChange(update);
  jump.onclick = () => { term.scrollToBottom(); term.focus(); };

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
    if (rows) term.scrollLines(rows);
  }, { capture: true, passive: false });
  body.addEventListener('keydown', (e) => {
    if (!e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || p.replaying) return;
    const key = e.key;
    if (!['PageUp', 'PageDown', 'Home', 'End'].includes(key)) return;
    if (p.shellOnly && term.buffer.active.type === 'alternate') return;
    e.preventDefault();
    e.stopPropagation();
    if (term.buffer.active.type === 'alternate') { readOutput(); return; }
    if (key === 'Home') term.scrollToTop();
    else if (key === 'End') term.scrollToBottom();
    else term.scrollPages(key === 'PageUp' ? -1 : 1);
  }, true);

  const measure = fit.fit.bind(fit);
  fit.fit = () => {
    if (p.replaying || !body.clientWidth || !body.clientHeight) return;
    const dims = fit.proposeDimensions();
    if (!dims || (dims.cols === term.cols && dims.rows === term.rows)) return;
    const place = anchor(term);
    measure();
    if (place) restore(term, place);
    update();
  };
  p.remember = () => {
    if (p.replaying) return;
    const place = anchor(term);
    positions.delete(id);
    if (place) positions.set(id, place);
    if (positions.size > 100) positions.delete(positions.keys().next().value);
  };

  // Writes are asynchronous. Replay each span at its recorded dimensions
  // before making the next resize, with live bytes queued behind the replay.
  let pending = [], generation = 0;
  p.afterReplay = (fn) => p.replaying ? pending.push(fn) : fn();
  p.replay = (msg, done) => {
    if (msg.append) {
      p.afterReplay(() => {
        term.options.disableStdin = false;
        if (msg.data) term.write(msg.data);
        done?.();
      });
      return;
    }
    const token = ++generation;
    pending = [];
    p.replaying = true;
    const cols = term.cols, rows = term.rows;
    term.reset();
    term.options.disableStdin = true;
    p.marker = null;
    const changes = [...(msg.sizes || [])];
    if (msg.markOffset != null) changes.push([msg.markOffset]);
    changes.sort((a, b) => a[0] - b[0]);
    let offset = 0;
    function next() {
      if (p.disposed || token !== generation) return;
      while (changes.length && changes[0][0] <= offset) {
        const [, width, height] = changes.shift();
        if (width == null) p.marker = term.registerMarker(0);
        else if (width > 1 && height > 0 && width <= 1000 && height <= 500) term.resize(width, height);
      }
      if (offset < msg.data.length) {
        const start = offset;
        offset = changes[0]?.[0] ?? msg.data.length;
        term.write(msg.data.slice(start, offset), next);
        return;
      }
      const target = body.clientWidth && body.clientHeight && fit.proposeDimensions();
      term.resize(target?.cols || cols, target?.rows || rows);
      p.replaying = false;
      term.options.disableStdin = msg.type === 'snapshot';
      if (term.cols !== cols || term.rows !== rows) p.resize(term);
      const place = positions.get(id);
      requestAnimationFrame(() => {
        if (p.disposed || token !== generation) return;
        restore(term, place);
        update();
      });
      done?.();
      for (const fn of pending.splice(0)) fn();
    }
    next();
  };
}
