import { icon } from './icons.js';

const labels = { idle: 'Idle', working: 'Working', reviewing: 'Reviewing', ready: 'Ready', finished: 'Ready',
  reviewed: 'Review ready', error: 'Error', waiting: 'Waiting for input', failed: 'Schedule failed', interrupted: 'Schedule interrupted' };

export function attention({ $, h, S, api, modal, toast, selectThread, setActive, agentName, schedules, basename, closeViewer }) {
  let states = {}, events = [], list;
  const notifications = new Map();
  const title = (e) => [e.agent && agentName(e.agent), labels[e.kind]].filter(Boolean).join(' · ');
  const context = (e) => [e.repo === '*' ? 'All repos' : basename(e.repo), e.title || 'Untitled thread',
    e.kind === 'reviewed' && 'Round ' + e.round].filter(Boolean).join(' · ');
  const relative = (at) => {
    const m = Math.floor((Date.now() - at) / 60000);
    return m < 1 ? 'now' : m < 60 ? m + 'm' : m < 1440 ? Math.floor(m / 60) + 'h' : Math.floor(m / 1440) + 'd';
  };
  const read = (id) => api('POST', '/api/inbox/' + id + '/read', {});
  async function jump(event) {
    try {
      $('#modal').close();
      if (event.run) schedules.show({ run: event.run });
      else {
        if (!$('#viewer').classList.contains('hidden') && !closeViewer()) return;
        await selectThread(event.thread);
        setActive(event.agent);
      }
      if (event.id) await read(event.id);
    } catch (e) { toast(e.message, 'err'); }
  }

  // Keep one persistent card, even when several agents ask at once.
  function popup(pending) {
    const root = $('#attention');
    const [e] = pending;
    if (!e) { root.replaceChildren(); return; }
    const detail = context(e);
    const count = pending.length;
    const key = e.id + ':' + count;
    if (root.firstElementChild?.dataset.key === key) return;
    root.replaceChildren(h('div', { class: 'attention-card', 'data-kind': e.kind, 'data-key': key },
      h('div', { class: 'attention-head' }, icon('bell', 18), 'Needs attention', h('span', { class: 'spacer' }),
        count > 1 && h('button', { class: 'ghost small', onclick: show }, 'View all (' + count + ')'),
        h('button', { class: 'ghost', title: 'Dismiss', 'aria-label': 'Dismiss notification',
          onclick: () => read(e.id).catch(err => toast(err.message, 'err')) }, icon('close'))),
      h('button', { class: 'attention-open', title: detail, onclick: () => jump(e) },
        h('span', {}, h('strong', {}, title(e)), h('span', {}, detail)), icon('right', 20))));
  }

  function render() {
    const pending = events.filter((e) => !e.read);
    const count = pending.length;
    popup(pending);
    for (const [id, notification] of notifications) {
      if (!pending.some((e) => e.id === id)) { notification.close(); notifications.delete(id); }
    }
    const summary = $('#agent-summary');
    summary.classList.toggle('hidden', !count);
    summary.textContent = count ? count + (count === 1 ? ' needs attention' : ' need attention') : '';
    $('#inbox-count').textContent = count || '';
    $('#btn-inbox').title = count ? `Inbox · ${count} unread` : 'Inbox';
    if (!list?.isConnected) return;
    list.replaceChildren();
    if (!count) list.append(h('div', { class: 'empty' }, 'You’re all caught up'));
    if (count) list.append(h('button', { class: 'ghost small', onclick: () => read('all') }, 'Dismiss all'));
    for (const e of pending) {
      list.append(h('button', { class: 'ghost inbox-row unread', onclick: () => jump(e) },
        h('span', { class: 'state', 'data-state': e.kind }, title(e)),
        h('span', { class: 'event-context' }, context(e)),
        h('time', { title: new Date(e.at).toLocaleString() }, relative(e.at))));
    }
  }

  function show() {
    list = h('div', { class: 'inbox' });
    modal({ title: 'Inbox', body: list, actions: [] });
    render();
  }

  function activeState(thread, id) {
    const state = states[thread + '|' + id];
    return state === 'working' || state === 'reviewing' ? state : null;
  }
  const busy = (thread) => S.agents.some(({ id }) => activeState(thread, id));
  function updateTab(thread) {
    const tab = S.threadTabs.get(thread);
    if (!tab) return;
    const active = [];
    for (const { id, name } of S.agents) {
      const state = activeState(thread, id);
      if (state) active.push(name + ' ' + state);
    }
    const dot = $('.cdot', tab.el);
    dot.classList.toggle('live', active.length > 0);
    if (active.length) {
      const detail = active.join(' · ');
      dot.setAttribute('role', 'img');
      dot.setAttribute('aria-label', detail);
      tab.el.title = detail + '\n' + tab.hint;
    } else {
      dot.removeAttribute('role');
      dot.removeAttribute('aria-label');
      tab.el.title = tab.hint;
    }
  }

  function status() {
    for (const [id, pane] of Object.entries(S.panes)) {
      const value = states[S.thread + '|' + id] || 'idle';
      const node = $('.state', pane.el);
      node.dataset.state = value;
      node.textContent = pane.asleep ? 'Sleeping' : pane.stopped ? 'Stopped' : pane.exited ? 'Exited' : labels[value];
      node.title = value === 'ready' ? 'No recent terminal output' : labels[value];
    }
  }

  async function agents() {
    const threads = await api('GET', '/api/threads');
    const rows = Object.entries(states).map(([id, value]) => {
      const [thread, agent] = id.split('|');
      const t = threads.find((t) => t.id === thread);
      return h('button', { class: 'ghost inbox-row', onclick: () => jump({ thread, agent }) },
        h('span', { class: 'state', 'data-state': value }, labels[value]),
        h('span', { class: 'event-context' }, agentName(agent) + ' · ' + (t?.title || 'Untitled thread')));
    });
    modal({ title: 'Agents', body: rows.length ? rows : 'No agents running', actions: [] });
  }

  function receive(msg) {
    if (msg.type === 'activity') {
      if (msg.state) states[msg.id] = msg.state;
      else delete states[msg.id];
      const thread = msg.id.split('|')[0];
      updateTab(thread);
      if (thread === S.thread) status();
      return;
    }
    events = msg.events;
    render();
    const e = msg.event;
    if (!e || localStorage.getItem('aw.notify') !== '1' || document.hasFocus()) return;
    if (window.Notification?.permission === 'granted') {
      const n = new Notification('Crossreview', { body: title(e), tag: e.id });
      notifications.set(e.id, n);
      n.onclose = () => notifications.delete(e.id);
      n.onclick = () => { window.focus(); jump(e); n.close(); };
    }
  }
  async function load() {
    ({ states, events } = await api('GET', '/api/inbox'));
    for (const thread of S.threadTabs.keys()) updateTab(thread);
    render(); status();
  }
  $('#btn-inbox').onclick = show;
  $('#agent-summary').onclick = show;
  return { receive, load, status, show, busy, updateTab, agents, reviewed: (id) => states[id] === 'reviewed' };
}
