import { icon } from './icons.js';

export function schedulePanel({ h, api, modal, toast, state }) {
  let panel, data, page, request = 0;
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
    if (!panel?.isConnected || !panel.closest('dialog')?.open || page === 'form') return;
    const seq = ++request;
    try {
      const current = await api('GET', '/api/schedules');
      if (request !== seq || !panel.isConnected || page === 'form') return;
      data = current;
      render();
    } catch (e) { toast(e.message, 'err'); }
  }

  function show() {
    page = 'list';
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
      note(history ? `Last 100 runs · ${data.zone} · Select a run for details and output.`
        : `${data.zone} · If a trigger is missed, Crossreview runs once at the first opportunity, then follows the cron expression again.`),
      ...rows);
    if (!rows.length) panel.append(h('div', { class: 'schedule-empty' }, icon('clock', 30),
      h('strong', {}, history ? 'No executions yet' : 'Schedule a recurring task'),
      note(history ? 'Automatic and manual runs will appear here.' : 'Run a command or an agent prompt in a repository, even with the browser closed.')));
  }

  function scheduleRow(s) {
    const last = data.history.find((run) => run.scheduleId === s.id);
    const busy = last?.status === 'running';
    const next = !s.enabled ? 'Paused' : s.nextAt <= Date.now() ? 'Due now' : 'Next ' + time(s.nextAt);
    const row = h('div', { class: 'schedule-row' },
      h('div', { class: 'schedule-line' }, h('strong', {}, s.name), h('code', {}, s.cron),
        h('div', { class: 'spacer' }), h('span', { class: s.enabled ? 'st-A' : 'schedule-note' }, next)),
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
        button('Edit', () => edit(s)), h('div', { class: 'spacer' }),
        button('Delete', () => {
          row.replaceChildren(h('strong', {}, `Delete “${s.name}”?`),
            note('Execution history and any running job will be kept.'),
            h('div', { class: 'schedule-line' }, button('Cancel', render),
              button('Delete schedule', async () => { await api('DELETE', url(s)); await refresh(); }, { class: 'primary danger-btn small' })));
        }, { class: 'ghost small danger' })));
    return row;
  }

  function historyRow(run, open) {
    const duration = run.ended ? `${((run.ended - run.started) / 1000).toFixed(1)} s` : null;
    const details = [
      run.scheduled && 'Scheduled ' + time(run.scheduled),
      'Started ' + time(run.started, true), run.ended && 'Ended ' + time(run.ended, true),
      duration, run.exitCode != null && 'Exit ' + run.exitCode,
    ].filter(Boolean);
    return h('details', { class: 'schedule-run', open, 'data-id': run.id },
      h('summary', {}, h('span', { class: 'jst ' + run.status }, run.status), '  ', run.name,
        h('span', { class: 'run-time' }, `${run.trigger} · ${time(run.started, true)}`)),
      note(details.join(' · ')), note(`${run.repo} · ${run.agentId || 'Command'} · ${run.cron}`),
      h('pre', {}, run.task), run.truncated && note('Showing the end of the output.'),
      h('pre', {}, run.output || (run.status === 'running' ? 'Live output is available in Jobs.' : 'No output recorded.')));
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
    const cron = h('input', { class: 'cron-input', required: true, value: item.cron || '', placeholder: '0 7 * * *', spellcheck: false });
    const preview = note('');
    let timer;
    function updatePreview() {
      clearTimeout(timer);
      const value = cron.value.trim();
      preview.classList.remove('st-D');
      preview.textContent = value ? 'Checking…' : 'Example · 0 7 * * * runs daily at 07:00';
      if (!value) return;
      timer = setTimeout(async () => {
        try {
          const { times } = await api('POST', '/api/schedules/preview', { cron: value });
          if (value === cron.value.trim()) preview.textContent = 'Next three · ' + times.map((t) => time(t)).join('  ·  ');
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
      field('Run', agent), taskField, field(`Cron expression · ${data.zone}`, cron),
      note('Minute   ·   Hour   ·   Day of month   ·   Month   ·   Day of week'), preview,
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
