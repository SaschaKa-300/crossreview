import { icon } from './icons.js';

export function schedulePanel({ h, api, modal, toast, state }) {
  let panel, data, page, selected, request = 0;
  const upcoming = document.querySelector('#btn-schedules');
  const durationText = (ms) => ms < 60000 ? (ms / 1000).toFixed(1) + 's' : Math.round(ms / 60000) + 'm';
  const countdown = (at) => {
    const m = Math.ceil((at - Date.now()) / 60000);
    if (m <= 0) return 'Due now';
    return 'in ' + (m < 60 ? m + 'm' : m < 1440 ? Math.floor(m / 60) + 'h ' + (m % 60) + 'm' : Math.floor(m / 1440) + 'd');
  };
  setInterval(() => {
    if (!panel?.isConnected) return;
    for (const el of panel.querySelectorAll('[data-due]')) el.textContent = countdown(Number(el.dataset.due));
  }, 10000);
  const time = (ms, seconds = false) => new Date(ms).toLocaleString(undefined, {
    timeZone: data.zone, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    ...(seconds && { second: '2-digit' }),
  });
  const button = (label, action, attrs = {}) => h('button', { class: 'small', ...attrs, onclick: async (e) => {
    const target = e.currentTarget;
    target.disabled = true;
    try { await action(); } catch (error) { toast(error.message, 'err'); }
    finally { target.disabled = false; }
  } }, label);
  const note = (text) => h('div', { class: 'schedule-note' }, text);
  const nameOf = (path) => state.repos.find((r) => r.path === path)?.name || path;
  const url = (s) => '/api/schedules/' + s.id;

  async function refresh() {
    api('GET', '/api/schedules/next').then(({ nextAt, name }) => {
      const next = new Date(nextAt);
      const label = nextAt ? 'Next ' + next.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Schedules';
      upcoming.replaceChildren(icon('clock', 14), label);
      upcoming.title = nextAt ? name + ' · ' + next.toLocaleString() : 'Schedules and execution history';
    }).catch(() => {});
    if (!panel?.isConnected || !panel.closest('dialog')?.open || page === 'form') return;
    const seq = ++request;
    try {
      const current = await api('GET', '/api/schedules');
      if (request !== seq || !panel.isConnected || page === 'form') return;
      data = current;
      if (page === 'new') return edit();
      render();
      if (selected) {
        const row = [...panel.querySelectorAll('details')].find((r) => r.dataset.id === selected);
        if (row) { row.open = true; row.scrollIntoView({ block: 'center' }); }
        else toast('Run no longer in history.');
        selected = null;
      }
    } catch (e) { toast(e.message, 'err'); }
  }

  function show({ run, create } = {}) {
    selected = run;
    page = create ? 'new' : run ? 'history' : 'list';
    panel = h('div', { class: 'schedule-panel' }, note('Loading schedules…'));
    modal({ title: 'Schedules', body: panel, actions: [] });
    refresh();
  }

  function render() {
    const open = new Set([...panel.querySelectorAll('details[open]')].map((el) => el.dataset.id));
    const history = page === 'history';
    const rows = history ? data.history.map((run) => historyRow(run, open.has(run.id))) : data.schedules.map(scheduleRow);
    const tabs = h('div', { class: 'schedule-tabs' },
      ...[['list', 'Schedules'], ['history', 'Execution history']].map(([key, text]) =>
        button(text, () => { page = key; render(); }, { class: 'ghost', 'aria-pressed': String(page === key) })),
      h('div', { class: 'spacer' }),
      button([icon('plus'), 'New schedule'], () => edit(), { class: 'primary' }));
    panel.replaceChildren(tabs,
      note(history ? `Last 100 runs · ${data.zone}` : data.zone),
      ...rows);
    if (!rows.length) panel.append(h('div', { class: 'schedule-empty' }, icon('clock', 30),
      h('strong', {}, history ? 'No executions yet' : 'Schedule a recurring task'),
      note(history ? 'Automatic and manual runs will appear here.' : 'Run a command or an agent prompt in a repository, even with the browser closed.')));
  }

  function scheduleRow(s) {
    const runs = data.history.filter((run) => run.scheduleId === s.id);
    const last = runs[0];
    const done = runs.filter((r) => r.status !== 'running');
    const samples = done.filter((r) => r.ended).slice(0, 12).reverse();
    const max = Math.max(1, ...samples.map((r) => r.ended - r.started));
    const trend = h('span', { class: 'trend', title: 'Run duration · oldest to newest' },
      samples.map((r) => h('i', { title: time(r.started) + ' · ' + durationText(r.ended - r.started),
        class: r.status, style: { height: Math.max(3, 18 * (r.ended - r.started) / max) + 'px' } })));
    const busy = last?.status === 'running';
    const next = !s.enabled ? 'Paused' : 'Next ' + time(s.nextAt);
    const row = h('div', { class: 'schedule-row' },
      h('div', { class: 'schedule-line' }, h('strong', {}, s.name), h('code', {}, s.cron),
        h('div', { class: 'spacer' }), h('span', { class: 'schedule-note' }, next),
        s.enabled && h('span', { 'data-due': s.nextAt }, countdown(s.nextAt))),
      h('div', { class: 'schedule-line' }, s.description, h('div', { class: 'spacer' }),
        done.length > 0 && h('span', { class: 'schedule-note' }, Math.round(done.filter((r) => r.status === 'ok').length * 100 / done.length) + '% success · ' + done.length + (done.length === 1 ? ' run' : ' runs')), trend),
      note([nameOf(s.repo), s.agentId ? data.agents.find((a) => a.id === s.agentId)?.name || 'Agent unavailable' : 'Command',
        last && `Last run ${time(last.started)} · ${last.status}`].filter(Boolean).join(' · ')),
      h('div', { class: 'schedule-line' },
        button(busy ? 'Running…' : 'Run now', async () => {
          await api('POST', url(s) + '/run', {});
          page = 'history';
          await refresh();
        }, { disabled: busy }),
        button(s.enabled ? 'Pause' : 'Resume', async () => {
          await api('PATCH', url(s), { enabled: !s.enabled });
          await refresh();
        }),
        button('Edit', () => edit(s)), button('Duplicate', () => edit({ ...s, id: null, name: s.name + ' copy' })), h('div', { class: 'spacer' }),
        button('Delete', () => {
          row.replaceChildren(h('strong', {}, `Delete “${s.name}”?`),
            note('Execution history and any running job will be kept.'),
            h('div', { class: 'schedule-line' }, button('Cancel', render),
              button('Delete schedule', async () => { await api('DELETE', url(s)); await refresh(); }, { class: 'primary danger-btn small' })));
        }, { class: 'ghost small danger' })));
    return row;
  }

  function historyRow(run, open) {
    const s = data.schedules.find((s) => s.id === run.scheduleId);
    const retry = s && s.task === run.task && s.repo === run.repo && s.agentId === run.agentId &&
      !data.history.some((r) => r.scheduleId === s.id && r.status === 'running') &&
      ['failed', 'interrupted'].includes(run.status);
    const duration = run.ended ? `${((run.ended - run.started) / 1000).toFixed(1)} s` : null;
    const details = [
      run.scheduled && 'Scheduled ' + time(run.scheduled),
      'Started ' + time(run.started, true), run.ended && 'Ended ' + time(run.ended, true),
      duration, run.exitCode != null && 'Exit ' + run.exitCode,
    ].filter(Boolean);
    return h('details', { class: 'schedule-run', open, 'data-id': run.id },
      h('summary', {}, h('span', { class: 'jst ' + run.status }, run.status), '  ', run.name,
        h('span', { class: 'run-time' }, `${run.trigger === 'catch-up' ? 'Missed · caught up' : run.trigger} · ${time(run.started, true)}`)),
      retry && button('Retry', async () => { await api('POST', url(s) + '/run', {}); await refresh(); }),
      note(details.join(' · ')), note(`${run.repo} · ${run.agentId || 'Command'} · ${run.cron}`),
      h('pre', {}, run.task), run.truncated && note('Showing the end of the output.'),
      h('pre', {}, run.output || (run.status === 'running' ? 'Open the terminal icon in the status bar for live output.' : 'No output recorded.')));
  }

  function edit(item = {}) {
    page = 'form';
    const field = (label, control) => h('label', { class: 'field' }, h('span', {}, label), control);
    const name = h('input', { value: item.name || '', placeholder: 'Weekly checks', required: true, maxLength: 100 });
    const repo = h('select', { required: true }, h('option', { value: '' }, 'Choose a repository…'),
      state.repos.filter((r) => r.exists).map((r) => h('option', { value: r.path }, r.name + ' · ' + r.path)));
    repo.value = item.repo || (state.repo === '*' ? '' : state.repo);
    const agent = h('select', {}, h('option', { value: '' }, state.windows ? 'PowerShell command' : 'Shell command'),
      data.agents.map((a) => h('option', { value: a.id }, a.name + ' prompt')));
    if (item.agentId && !data.agents.some((a) => a.id === item.agentId)) {
      agent.append(h('option', { value: item.agentId }, 'Unavailable agent · ' + item.agentId));
    }
    agent.value = item.agentId || '';
    const task = h('textarea', { rows: 4, required: true, maxLength: 16000, value: item.task || '', spellcheck: false });
    const taskField = field('', task);
    agent.onchange = () => {
      taskField.firstChild.textContent = agent.value ? 'Prompt for a new non-interactive session' : 'Command';
      task.placeholder = agent.value ? 'Review the latest changes and report any risks.' : 'git status --short';
    };
    agent.onchange();
    const cron = h('input', { class: 'cron-input', required: true, value: item.cron || '', placeholder: 'Every weekday at 7 AM  or  0 7 * * 1-5', spellcheck: false });
    const preview = note('');
    let timer;
    function updatePreview() {
      clearTimeout(timer);
      const value = cron.value.trim();
      preview.classList.remove('st-D');
      preview.textContent = value ? 'Checking…' : '';
      if (!value) return;
      timer = setTimeout(async () => {
        try {
          const { times, cron: parsed, description } = await api('POST', '/api/schedules/preview', { cron: value });
          if (value === cron.value.trim()) preview.textContent = [parsed !== value && parsed, description, times.map((t) => time(t)).join(' · ')].filter(Boolean).join('  ·  ');
        } catch (e) {
          if (value === cron.value.trim()) { preview.textContent = e.message; preview.classList.add('st-D'); }
        }
      }, 250);
    }
    cron.oninput = updatePreview;
    updatePreview();
    const back = () => { page = 'list'; render(); refresh(); };
    const save = h('button', { class: 'primary', type: 'submit' }, item.id ? 'Save changes' : 'Create schedule');
    const form = h('form', { class: 'schedule-form' },
      h('div', { class: 'schedule-pair' }, field('Name', name), field('Repository', repo)),
      field('Run', agent), taskField, field(`Schedule or cron · ${data.zone}`, cron), preview,
      note('Runs unattended while the server is running. Missed times combine into one run on wake or restart. Commands and output are saved locally.'),
      h('div', { class: 'schedule-line' }, h('div', { class: 'spacer' }), button('Cancel', back, { type: 'button' }), save));
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (save.disabled) return;
      save.disabled = true;
      try {
        await api(item.id ? 'PUT' : 'POST', item.id ? url(item) : '/api/schedules',
          { name: name.value, repo: repo.value, agentId: agent.value || null, task: task.value, cron: cron.value });
        back();
      } catch (error) { toast(error.message, 'err'); }
      finally { save.disabled = false; }
    };
    panel.replaceChildren(form);
    name.focus();
  }
  return { show, refresh };
}
