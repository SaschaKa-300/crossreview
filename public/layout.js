import { icon } from './icons.js';

export function workspace({ $, h, S, setActive, restartPane, stopPane, toast, readOutput, sendFrom }) {
  const wrap = $('#panes');
  const media = matchMedia('(prefers-color-scheme: light)');
  const menu = h('div', { popover: 'auto', class: 'popup' });
  document.body.append(menu);
  let pref, key;
  const save = () => localStorage.setItem(key, JSON.stringify(pref));
  const vertical = () => pref.axis === 'rows';
  const compact = () => !vertical() && wrap.clientWidth < (S.agents.length >= 3 ? 821 : 621);
  const baseFont = () => Number(localStorage.getItem('aw.fontSize')) || (S.windows ? 14 : 12.5);

  function theme() {
    const choice = localStorage.getItem('aw.theme') || 'system';
    const light = choice === 'light' || (choice === 'system' && media.matches);
    document.documentElement.dataset.theme = light ? 'light' : 'dark';
    for (const p of Object.values(S.panes)) {
      p.dark ||= p.term.options.theme;
      p.term.options.theme = light ? {
        background: '#ffffff', foreground: '#222932', cursor: '#28384b', selectionBackground: '#c9dcf9',
        black: '#171f29', red: '#ae312a', green: '#137149', yellow: '#8f5800', blue: '#1854b9',
        magenta: '#8036a7', cyan: '#006576', white: '#606875', brightBlack: '#677281',
        brightRed: '#bf3024', brightGreen: '#117449', brightYellow: '#915701', brightBlue: '#2858ca',
        brightMagenta: '#8c3cc3', brightCyan: '#08768b', brightWhite: '#414958',
      } : p.dark;
      p.term.options.minimumContrastRatio = light ? 4.5 : 1;
    }
  }
  media.addEventListener('change', theme);
  theme();

  function popup(anchor, items) {
    menu.replaceChildren(...items.filter(Boolean).map(([label, action, checked]) => h('button', {
      class: 'ghost', onclick: () => { menu.hidePopover(); action(); },
    }, label, checked && icon('check', 14))));
    menu.showPopover();
    const rect = anchor.getBoundingClientRect?.();
    const left = rect ? rect.right - menu.offsetWidth : anchor.clientX;
    const top = rect ? rect.bottom + 3 : anchor.clientY;
    menu.style.left = Math.max(4, Math.min(innerWidth - menu.offsetWidth - 4, left)) + 'px';
    menu.style.top = Math.max(4, Math.min(innerHeight - menu.offsetHeight - 4, top)) + 'px';
    menu.querySelector('button').focus();
  }

  function zoom(id, by) {
    const p = S.panes[id];
    if (!p) return;
    const size = by ? Math.min(36, Math.max(8, p.term.options.fontSize + by)) : baseFont();
    if (by) pref.fonts[id] = size;
    else delete pref.fonts[id];
    p.term.options.fontSize = size;
    if (p.el.clientWidth) p.fit.fit();
    save();
  }

  function layout(axis) {
    if (axis) { pref.axis = axis; pref.focus = false; save(); }
    const focus = pref.focus || compact();
    wrap.classList.toggle('stacked', vertical() && !focus);
    wrap.classList.toggle('focus', focus);
    $('#btn-layout').replaceChildren(icon(focus ? 'expand' : vertical() ? 'stack' : 'columns', 16), icon('down', 13));
    for (const grip of wrap.querySelectorAll('.grip')) grip.remove();
    const open = pref.order.filter((id) => !pref.closed.includes(id));
    for (const [i, id] of pref.order.entries()) {
      const el = S.panes[id].el;
      const closed = !focus && pref.closed.includes(id);
      el.style.order = i * 2;
      el.style.flexGrow = focus ? 1 : closed ? 0 : pref.sizes[id] || 1;
      el.classList.toggle('folded', closed);
      $('.pane-head', el).title = closed ? 'Expand pane' : 'Drag to reorder · Double-click to focus';
      if (focus || closed || id === open.at(-1)) continue;
      const next = open[open.indexOf(id) + 1];
      const grip = h('div', { class: 'grip', style: { order: i * 2 + 1 }, role: 'separator', tabindex: 0,
        'aria-label': 'Resize ' + S.panes[id].agent.name, 'aria-orientation': vertical() ? 'horizontal' : 'vertical' });
      const measure = () => {
        const size = vertical() ? 'clientHeight' : 'clientWidth';
        const start = el[size], total = start + S.panes[next].el[size];
        const weight = (pref.sizes[id] || 1) + (pref.sizes[next] || 1);
        const min = Math.min(total / 2, vertical() ? 200 : 220);
        return (delta) => {
          const left = weight * Math.max(min, Math.min(total - min, start + delta)) / total;
          el.style.flexGrow = pref.sizes[id] = left;
          S.panes[next].el.style.flexGrow = pref.sizes[next] = weight - left;
        };
      };
      grip.onpointerdown = (e) => {
        e.preventDefault();
        const pos = vertical() ? 'clientY' : 'clientX';
        const adjust = measure();
        grip.setPointerCapture(e.pointerId);
        grip.onpointermove = (ev) => adjust(ev[pos] - e[pos]);
        grip.onlostpointercapture = () => { grip.onpointermove = null; save(); };
      };
      grip.onkeydown = (e) => {
        if (!e.key.startsWith('Arrow')) return;
        e.preventDefault();
        measure()(['ArrowLeft','ArrowUp'].includes(e.key) ? -24 : 24);
        save();
      };
      grip.ondblclick = () => { pref.sizes = {}; layout(); save(); };
      wrap.append(grip);
    }
  }

  function reveal(id) {
    if (pref?.closed.includes(id)) {
      pref.closed = pref.closed.filter((x) => x !== id);
      layout(); save();
    }
  }

  function focus(force) {
    if (!pref) return;
    pref.focus = force ?? !pref.focus;
    layout(); save();
    setActive(S.activeId);
  }
  function fullscreen() {
    if (document.fullscreenElement) return document.exitFullscreen();
    if (document.body.classList.contains('zen')) return document.body.classList.remove('zen');
    document.body.classList.add('zen');
    document.documentElement.requestFullscreen?.().catch(() => toast('Press Esc to exit focus mode'));
  }
  document.addEventListener('fullscreenchange', () => document.body.classList.toggle('zen', !!document.fullscreenElement));

  function bind(id) {
    const p = S.panes[id];
    const head = $('.pane-head', p.el);
    $('.switch-agent', head)?.remove();
    if (pref.order.length > 1) {
      $('.pname', head).after(h('button', { class: 'ghost switch-agent', title: 'Switch agent',
        'aria-label': 'Switch agent', onclick: (e) => popup(e.currentTarget,
          S.agents.map((a, i) => [`${a.name}   Alt+${i + 1}`, () => setActive(a.id), a.id === id])) }, icon('down', 13)));
    }
    head.ondblclick = (e) => {
      if (e.target.closest('button')) return;
      setActive(id);
      focus();
    };
    head.onclick = () => { if (p.el.classList.contains('folded')) setActive(id); };
    head.onpointerdown = (start) => {
      if (start.button || start.target.closest('button')) return;
      const over = (e) => document.elementFromPoint(e.clientX, e.clientY)?.closest('.pane');
      let dest;
      head.setPointerCapture(start.pointerId);
      head.onpointermove = (e) => {
        if (Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) < 6) return;
        dest?.classList.remove('drop');
        dest = over(e);
        if (dest !== p.el) dest?.classList.add('drop');
      };
      head.onpointerup = (e) => {
        const to = over(e)?.dataset.id;
        if (to === id || !pref.order.includes(to)) return;
        const index = pref.order.indexOf(to);
        pref.order.splice(pref.order.indexOf(id), 1);
        pref.order.splice(index, 0, id);
        layout(); save();
      };
      head.onlostpointercapture = () => {
        dest?.classList.remove('drop');
        head.onpointermove = head.onpointerup = null;
      };
    };
    $('.i-more', head).parentElement.onclick = (e) => popup(e.currentTarget, [
      [pref.focus ? 'Restore split' : 'Focus pane', () => { setActive(id); focus(); }],
      !wrap.classList.contains('focus') && pref.closed.length < pref.order.length - 1 && ['Collapse pane', () => {
        pref.closed.push(id);
        layout(); save();
        setActive(pref.order.find((a) => !pref.closed.includes(a)));
      }],
      ['Read output', () => readOutput(id)],
      !p.stopped && !p.exited && !p.shellOnly && ['Redraw terminal', () => p.redraw()],
      S.loop?.dev && !p.stopped && id !== S.loop.dev && !p.shellOnly && ['Send reply to dev…', () => sendFrom(id)],
      ['Zoom in', () => zoom(id, 1)], ['Zoom out', () => zoom(id, -1)], ['Reset zoom', () => zoom(id, 0)],
      !p.stopped && ['Restart agent', () => restartPane(id)], ['Replace with shell', () => restartPane(id, true)],
      !p.stopped && !p.exited && ['Stop agent…', () => stopPane(id)],
    ]);
    p.term.options.fontSize = pref.fonts[id] || baseFont();
  }

  function init() {
    key = 'aw.layout.' + S.repo;
    const saved = JSON.parse(localStorage.getItem(key) || '{}');
    const ids = Object.keys(S.panes);
    const order = [...new Set([...(saved.order || []), ...ids])].filter((id) => ids.includes(id));
    pref = { axis: 'columns', focus: !!localStorage.getItem('aw.focus'), sizes: {}, fonts: {}, ...saved, order,
      closed: (saved.closed || []).filter((id) => ids.includes(id)) };
    if (pref.closed.length === ids.length) pref.closed = [];
    if (pref.closed.includes(S.activeId)) S.activeId = order.find((id) => !pref.closed.includes(id));
    for (const id of order) bind(id);
    theme(); layout();
  }
  $('#btn-layout').onclick = (e) => popup(e.currentTarget, [
    ['Side by side', () => layout('columns'), !pref.focus && !vertical()],
    ['Stacked', () => layout('rows'), !pref.focus && vertical()],
    ['Focus', () => focus(true), pref.focus],
    ['Full screen', fullscreen],
    ['Reset layout', () => { pref.order = Object.keys(S.panes); pref.closed = []; pref.sizes = {}; layout('columns'); }],
  ]);
  let width;
  new ResizeObserver(() => {
    if (width !== wrap.clientWidth && pref) { width = wrap.clientWidth; layout(); }
  }).observe(wrap);
  return { init, theme, zoom, focus, layout, fullscreen, reveal, popup };
}
