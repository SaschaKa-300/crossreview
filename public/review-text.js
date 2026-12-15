// A deploy can add a history entry in the middle of a review.
export function currentReview(loop) {
  const request = loop.history?.findLast((e) => e.kind === 'review');
  return request?.round === loop.round ? request : undefined;
}

// Match only a complete pair on separate lines, never the quoted examples in
// the prompt. The per-request key keeps an older round out of a fresh handoff.
export function markedReview(text, key) {
  if (!key || !/^[a-f0-9]{8}$/.test(key)) return '';
  const lines = text.split(/\r+\n|[\r\n]/);
  const label = (line) => line.replace(/^[\s#*•●◆│┃╭╰─-]+|[\s*:│┃.]+$/g, '').toLowerCase();
  let start = -1, answer = '';
  for (let i = 0; i < lines.length; i++) {
    const s = label(lines[i]);
    if (s === 'review ' + key) start = i;
    if (s === 'end review ' + key && start >= 0) {
      const body = lines.slice(start + 1, i).join('\n').trim();
      if (body) answer = body;
      start = -1;
    }
  }
  return answer;
}

// Strip only trailing CLI controls. Repeated lines inside a finding, a code
// sample or a table are content and should stay exactly where they are.
export function withoutFooter(text) {
  const lines = text.replace(/\r+\n|\r/g, '\n').split('\n');
  const footer = /^\s*(?:[─━]{4,}\s*$|[›❯>]\s*$|[›❯]\s+(?:Ask |Try |Explain |Write |Implement |Find |Summarize )|(?:← for agents|[?] for shortcuts|⚠\s*\d+ warnings?)|(?:gpt-|codex-)\S+.*(?:% left| · | ·$)|(?:⏵⏵|▶▶|⚠ \d+h limit)|[✻✶✽✢✳]\s+.+\sfor \d+|(?:Opus|Sonnet|Haiku) [\d.]+\s*$|(?:[─━]+\s*)?Worked for \d+[hms]\b|[⠁-⣿]\s*$)/i;
  while (lines.length && (!lines.at(-1).trim() || footer.test(lines.at(-1)))) lines.pop();
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

// For custom prompts and older sessions keep the whole response after the
// last tool group. In particular, blank lines and list bullets are not turns.
// This heuristic always goes through an editable preview.
export function finalReply(text) {
  const lines = withoutFooter(text).split('\n');
  const tool = /^\s*(?:[•●◆]\s+(?:Ran |Explored\b|Called |Edited |Read \d+ files?|Searched |(?:Bash|Read|Grep|Glob|Edit|Write|Task|Agent|WebFetch|WebSearch|ToolSearch)\()|[⎿└]\s|[─━]+\s*(?:Worked for|Working for)|(?:Tool call|Tool result):)/i;
  const reply = /^\s*[•●◆]\s+/;
  let cut = -1;
  for (let i = 0; i < lines.length; i++) {
    if (tool.test(lines[i]) || /^\s*(?:[›❯]\s+|▸ Thought for \d+)/.test(lines[i]) || /End review [a-f0-9]{8}["”]/i.test(lines[i])) cut = i;
  }
  let rest = lines.slice(cut + 1);
  const first = rest.findIndex((line) => reply.test(line));
  const before = rest.slice(0, first);
  if (first >= 0 && before.every((s) => !s.trim() || /^\s{3,}/.test(s))) rest = rest.slice(first);
  else if (cut >= 0 && tool.test(lines[cut])) {
    const blank = rest.findIndex((s) => !s.trim());
    if (blank >= 0 && rest.slice(blank + 1).some((s) => s.trim()) &&
        rest.slice(0, blank).every((s) => /^\s{3,}/.test(s))) rest = rest.slice(blank + 1);
  }
  return rest.join('\n').replace(reply, '').replace(/\n{3,}/g, '\n\n').trim();
}
