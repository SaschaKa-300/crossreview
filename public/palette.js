import { icon } from './icons.js';

export function palette({ h, api, modal, toast, S, basename, viewFile, selectThread, selectRepo, commands }) {
  const input = h('input', { placeholder: 'Search commands, repositories and threads', autocomplete: 'off', 'aria-label': 'Search commands' });
  const list = h('div', { class: 'results' });
  const close = modal({ title: 'Commands', body: h('div', { class: 'palette' }, input, list), actions: [] });
  let mode = '', index = 0, timer, version = 0;
  const scope = (name) => {
    mode = name;
    input.placeholder = name === 'file' ? 'Find a file by name' : name === 'threads' ? 'Find a thread' : 'Switch repository';
    input.value = '';
    input.focus();
    search();
  };
  const select = (i) => {
    if (!list.children.length) return;
    list.children[index]?.classList.remove('selected');
    index = (i + list.children.length) % list.children.length;
    const el = list.children[index];
    el.classList.add('selected');
    el.scrollIntoView({ block: 'nearest' });
  };
  async function search() {
    const current = ++version;
    const query = input.value.toLowerCase().trim();
    const entries = mode ? [] : [
      ['Switch repository', 'branch'], ['Find thread', 'threads'], ['Search files', 'file'], ...commands,
    ];
    if (!mode || mode === 'branch') {
      for (const r of [{ path: '*', name: 'All repos' }, ...S.repos]) {
        entries.push([r.name, 'branch', () => selectRepo(r.path)]);
      }
    }
    function draw() {
      const filtered = mode === 'file' || mode === 'threads' ? entries :
        entries.filter(([label]) => query.split(' ').every((part) => label.toLowerCase().includes(part)));
      list.replaceChildren(...filtered.map(([label, symbol, fn, detail]) => h('button', { class: 'ghost',
        onclick: async () => {
          if (!fn) return scope(symbol);
          close();
          try { await fn(); } catch (e) { toast(e.message, 'err'); }
        } }, icon(symbol), h('span', {}, label), detail && h('small', {}, detail))));
      if (!filtered.length) list.textContent = mode === 'file' && !query ? '' : 'No matches';
      select(0);
    }
    draw();
    clearTimeout(timer);
    if (mode === 'branch' || (!query && mode !== 'threads')) return;
    timer = setTimeout(async () => {
      try {
        const files = mode === 'file';
        const found = await api('GET', (files ? '/api/find?q=' : '/api/threads?q=') + encodeURIComponent(query));
        if (version !== current || !list.isConnected) return;
        for (const item of found) {
          if (files) entries.push([basename(item), 'file', () => viewFile(item), item]);
          else entries.push([item.title || 'Untitled thread', 'threads', () => selectThread(item.id), item.repo === '*' ? 'All repos' : basename(item.repo)]);
        }
        draw();
      } catch (e) { toast(e.message, 'err'); }
    }, 160);
  }
  input.oninput = search;
  input.onkeydown = (e) => {
    if (e.isComposing) return;
    if (e.key === 'Backspace' && !input.value && mode) { mode = ''; input.placeholder = 'Search commands'; search(); }
    if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return;
    e.preventDefault();
    if (e.key === 'Enter') list.children[index]?.click();
    else select(index + (e.key === 'ArrowDown' ? 1 : -1));
  };
  search();
}
