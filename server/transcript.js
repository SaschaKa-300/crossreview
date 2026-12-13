// Cursor addresses and erase commands only make sense at the grid size that
// produced them. Keep grid changes with the transcript in one atomic file.
const prefix = '\x1eCrossreview-v1 ';

export function decodeTranscript(raw) {
  if (raw.startsWith(prefix)) {
    const end = raw.indexOf('\n');
    if (end > 0) {
      const data = raw.slice(end + 1);
      const sizes = JSON.parse(raw.slice(prefix.length, end));
      return { data, sizes };
    }
  }
  return { data: raw, sizes: [] }; // Earlier releases saved just the PTY stream.
}

export function recordSize(t) {
  const last = t.sizes.at(-1);
  if (last && last[1] === t.cols && last[2] === t.rows) return;
  if (last?.[0] === t.total) t.sizes.pop();
  t.sizes.push([t.total, t.cols, t.rows]);
  if (t.sizes.length > 64) t.sizes.shift();
}

export function replaySizes(t) {
  const first = t.total - t.buffer.length;
  const start = t.sizes.findLastIndex(([offset]) => offset <= first);
  return t.sizes.slice(Math.max(start, 0)).map(([offset, cols, rows], i) => [i ? offset - first : 0, cols, rows]);
}

export function encodeTranscript(t) {
  return prefix + JSON.stringify(replaySizes(t)) + '\n' + t.buffer;
}
