import { icon } from './icons.js';

const key = 'aw.repoPins';
const limit = 4;

export function pinnedPaths(saved, repos) {
  if (!Array.isArray(saved)) return [];
  const available = new Set(repos.map((r) => r.path));
  return [...new Set(saved)].filter((path) => available.has(path)).slice(0, limit);
}

export function repoPins({ $, h, S, logoEl, selectRepo }) {
  const bar = $('#repo-pins');
  let paths = [];

  function save(next) {
    localStorage.setItem(key, JSON.stringify(next));
    render();
  }

  function toggle(repo) {
    const button = h('button', { class: 'ghost small pin-toggle', onclick: (event) => {
      event.stopPropagation();
      if (paths.includes(repo.path)) save(paths.filter((p) => p !== repo.path));
      else if (paths.length < limit) save([...paths, repo.path]);
    } }, icon('pin', 15));
    button.dataset.path = repo.path;
    button.setAttribute('aria-label', 'Pin ' + repo.name + ' to top bar');
    updateToggle(button);
    return button;
  }

  function updateToggle(button) {
    const on = paths.includes(button.dataset.path);
    const full = !on && paths.length >= limit;
    button.setAttribute('aria-pressed', String(on));
    button.setAttribute('aria-disabled', String(full));
    button.title = on ? 'Unpin from top bar' : full ? 'Unpin a repo first (4 of 4)' : 'Pin to top bar';
  }

  function move(from, to) {
    if (to < 0 || to >= paths.length || from === to) return;
    const next = paths.slice();
    next.splice(to, 0, ...next.splice(from, 1));
    save(next);
    bar.children[to]?.focus({ preventScroll: true });
  }

  function shortcut(path, index) {
    const repo = S.repos.find((r) => r.path === path);
    let dragged = false;
    const button = h('button', {
      class: 'ghost', title: repo.name, 'aria-label': repo.name,
      'aria-current': S.repo === path ? 'page' : null,
      'aria-keyshortcuts': 'Shift+ArrowLeft Shift+ArrowRight',
      onclick: (e) => {
        if (dragged && e.detail) return;
        if (path !== S.repo) selectRepo(path);
      },
      onkeydown: (e) => {
        if (!e.shiftKey || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
        e.preventDefault();
        move(index, index + (e.key === 'ArrowLeft' ? -1 : 1));
      },
    }, logoEl(repo));
    button.onpointerdown = (start) => {
      if (start.button || !start.isPrimary) return;
      dragged = false;
      const bounds = bar.getBoundingClientRect();
      const width = button.getBoundingClientRect().width;
      let target = index;
      button.setPointerCapture(start.pointerId);
      button.onpointermove = (e) => {
        const dx = e.clientX - start.clientX;
        if (!dragged && Math.hypot(dx, e.clientY - start.clientY) < 5) return;
        dragged = true;
        button.classList.add('moving');
        target = Math.max(0, Math.min(paths.length - 1, Math.floor((e.clientX - bounds.left) / width)));
        // Keep the original tab order until the pointer is released.
        const offset = Math.max(-index * width, Math.min(dx, (paths.length - 1 - index) * width));
        [...bar.children].forEach((el, i) => {
          const shift = i > index && i <= target ? -1 : i < index && i >= target ? 1 : 0;
          el.style.transform = `translateX(${i === index ? offset : shift * width}px)`;
        });
      };
      button.onpointerup = (e) => {
        if (dragged && e.clientY >= bounds.top - 10 && e.clientY <= bounds.bottom + 10) move(index, target);
      };
      button.onlostpointercapture = () => {
        button.classList.remove('moving');
        for (const el of bar.children) el.style.transform = '';
        button.onpointermove = button.onpointerup = null;
      };
    };
    return button;
  }

  function render() {
    let saved;
    try { saved = JSON.parse(localStorage.getItem(key)); } catch {}
    paths = pinnedPaths(saved, S.repos);
    bar.replaceChildren(...paths.map(shortcut));
    for (const button of document.querySelectorAll('#repo-menu .pin-toggle')) updateToggle(button);
  }

  window.addEventListener('storage', (event) => { if (event.key === key) render(); });
  return { render, toggle };
}
