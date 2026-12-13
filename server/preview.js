import { marked } from 'marked';

// Untrusted markup. The viewer sanitizes this before displaying it in an isolated frame.
export function preview(file, content) {
  const markdown = /\.(md|markdown)$/i.test(file);
  if (!markdown && !/\.html?$/i.test(file)) return null;
  return { markdown, body: markdown ? marked.parse(content, { gfm: true }) : content };
}
