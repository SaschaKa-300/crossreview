// The gutter is separate from the native text selection and clipboard.
// Draw only the visible numbers, even for files with thousands of lines.
export function sourceView(h, text, editable) {
  const numbers = h('div', { class: 'line-numbers', 'aria-hidden': 'true' });
  const area = h('textarea', {
    class: 'file-source', 'aria-label': editable ? 'File editor' : 'File source',
    wrap: 'off', value: text, readOnly: !editable, autocapitalize: 'off', autocomplete: 'off',
  });
  area.spellcheck = false;
  const node = h('div', { class: 'source-view' }, numbers, area);
  let lines, first;
  function paint() {
    const height = parseFloat(getComputedStyle(area).lineHeight);
    const start = Math.floor(area.scrollTop / height);
    numbers.style.transform = `translateY(${start * height - area.scrollTop}px)`;
    if (start === first) return;
    first = start;
    const end = Math.min(lines, start + Math.ceil(area.clientHeight / height) + 1);
    let visible = '';
    for (let n = start + 1; n <= end; n++) visible += n + '\n';
    numbers.textContent = visible;
  }
  function count() {
    lines = 1;
    const value = area.value;
    for (let i = value.indexOf('\n'); i >= 0; i = value.indexOf('\n', i + 1)) lines++;
    numbers.style.width = Math.max(4, String(lines).length + 2) + 'ch';
    first = undefined;
    if (node.isConnected) paint();
  }
  count();
  area.addEventListener('input', count);
  area.addEventListener('scroll', paint);
  const observer = new ResizeObserver(() => { first = undefined; paint(); });
  observer.observe(area);
  node.dispose = () => observer.disconnect();
  return node;
}
