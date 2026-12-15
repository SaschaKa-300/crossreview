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
  let uploading = 0;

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
    button.disabled = box.readOnly || uploading > 0 || !box.value.trim();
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
    if (uploading) return toast('Wait for the attachment to finish.');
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

  function insert(text, focus = true) {
    if (box.readOnly) return toast('Wait for the message to send.', 'err');
    const { selectionStart: start, selectionEnd: end } = box;
    if (start && /\S/.test(box.value[start - 1])) text = ' ' + text;
    box.setRangeText(text, start, end, 'end');
    update();
    if (focus) box.focus();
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
    el, box, mode, insert,
    async attach(save) {
      if (box.readOnly) return toast('Wait for the message to send.', 'err');
      // Focus on drop, never steal focus back after a slow upload.
      box.focus();
      uploading++;
      refresh();
      try {
        const paths = await save();
        if (paths.length) insert(paths.join(' ') + ' ', false);
      } finally {
        uploading--;
        refresh();
      }
    },
    dispose() { delete draft.refresh; },
  };
}
