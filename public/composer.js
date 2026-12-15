import { icon } from './icons.js';

// Keep unfinished messages in this tab only. A replacement shell never
// inherits text intended for an agent, even when it occupies the same pane.
const drafts = new Map();

export function forgetDrafts(thread) {
  for (const id of drafts.keys()) if (id.startsWith(thread + '|')) drafts.delete(id);
}

export function composer({ h, id, name, activate, submit, toast }) {
  const box = h('textarea', { rows: 1, autocomplete: 'off', title: 'Enter to send · Shift+Enter for a new line' });
  const button = h('button', { type: 'button', title: 'Send (Enter)', onclick: send }, icon('send', 16));
  const el = h('div', { class: 'composer' }, box, button);
  let key, draft;

  function mode(shell) {
    const next = shell ? id + '|shell' : id;
    if (key === next) return;
    if (draft) delete draft.refresh;
    key = next;
    draft = drafts.get(key) || { text: '' };
    box.value = draft.text;
    box.placeholder = shell ? 'Shell command' : 'Message ' + name;
    box.setAttribute('aria-label', box.placeholder);
    button.setAttribute('aria-label', shell ? 'Run shell command' : 'Send to ' + name);
    draft.refresh = refresh;
    refresh();
  }

  function refresh() {
    if (box.value !== draft.text) box.value = draft.text;
    box.readOnly = !!draft.sending;
    button.disabled = box.readOnly || !box.value.trim();
    if (!CSS.supports('field-sizing', 'content')) {
      box.style.height = 'auto';
      box.style.height = Math.min(152, box.scrollHeight) + 'px';
    }
  }

  function update() {
    draft.text = box.value;
    if (draft.text) drafts.set(key, draft);
    else drafts.delete(key);
    refresh();
  }

  async function send() {
    if (button.disabled) return;
    const current = draft, target = key;
    current.sending = true;
    refresh();
    box.focus({ preventScroll: true });
    try {
      await submit(current.text);
      current.text = '';
      drafts.delete(target);
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      current.sending = false;
      current.refresh?.();
    }
  }

  box.onfocus = activate;
  box.oninput = update;
  box.onkeydown = e => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (!e.repeat) send();
  };
  mode(false);
  return {
    el, box, mode,
    insert(text) {
      if (box.readOnly) return toast('Wait for the message to send.', 'err');
      box.setRangeText(text, box.selectionStart, box.selectionEnd, 'end');
      update();
      box.focus();
    },
    dispose() { delete draft.refresh; },
  };
}
