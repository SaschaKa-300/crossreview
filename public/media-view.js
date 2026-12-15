import { icon } from './icons.js';

export function mediaView(h, file) {
  const src = '/api/file/media?path=' + encodeURIComponent(file.path);
  if (file.media.mime === 'application/pdf') {
    if (navigator.pdfViewerEnabled === false) {
      return h('div', { class: 'empty' }, 'Enable PDF viewing in your browser to preview this file.');
    }
    return h('iframe', { title: 'PDF preview', src, referrerpolicy: 'no-referrer' });
  }

  const image = h('img', { alt: file.path.split(/[\\/]/).pop(), decoding: 'async', draggable: 'false' });
  const canvas = h('div', { class: 'image-canvas' }, image);
  const viewport = h('div', { class: 'image-viewport', tabindex: 0 }, canvas);
  const loading = h('div', { class: 'empty', role: 'status' }, 'Loading image…');
  const node = h('div', { class: 'image-view' }, loading);
  const percent = h('button', { class: 'ghost small image-percent', title: 'Actual size', onclick: () => zoom(1) });
  const fit = h('button', { class: 'ghost small', title: 'Fit to window', onclick: () => zoom(null) }, 'Fit');
  const step = (direction) => h('button', {
    class: 'ghost small', 'aria-label': direction > 0 ? 'Zoom in' : 'Zoom out',
    onclick: () => zoom(scale * Math.pow(1.5, direction)),
  }, icon(direction > 0 ? 'plus' : 'minus', 15));
  const less = step(-1), more = step(1);
  let scale = 1, fitted = true, worker, url, timer, disposed = false;

  function zoom(value, x = viewport.clientWidth / 2, y = viewport.clientHeight / 2) {
    const rect = image.getBoundingClientRect();
    const box = viewport.getBoundingClientRect();
    const anchorX = (box.left + x - rect.left) / scale;
    const anchorY = (box.top + y - rect.top) / scale;
    const min = Math.min(1, Math.max(1, viewport.clientWidth - 32) / image.naturalWidth,
      Math.max(1, viewport.clientHeight - 32) / image.naturalHeight);
    fitted = value === null;
    scale = fitted ? min : Math.max(Math.min(min, 0.1), Math.min(16, value));
    image.style.width = image.naturalWidth * scale + 'px';
    image.style.height = image.naturalHeight * scale + 'px';
    image.style.cursor = fitted || scale < 1 ? 'zoom-in' : 'zoom-out';
    percent.textContent = (scale * 100).toFixed(scale < 0.1 ? 1 : 0) + '%';
    fit.setAttribute('aria-pressed', String(fitted));
    less.disabled = scale <= Math.min(min, 0.1);
    more.disabled = scale >= 16;
    viewport.scrollLeft = fitted ? 0 : anchorX * scale + 16 - x;
    viewport.scrollTop = fitted ? 0 : anchorY * scale + 16 - y;
  }
  const resize = new ResizeObserver(() => { if (fitted) zoom(null); });
  image.onclick = e => {
    const box = viewport.getBoundingClientRect();
    zoom(scale < 1 ? 1 : fitted ? 2 : null, e.clientX - box.left, e.clientY - box.top);
  };
  image.onload = () => {
    if (disposed) return;
    if (!image.naturalWidth || !image.naturalHeight) return fail();
    const dimensions = h('span', {}, image.naturalWidth + ' × ' + image.naturalHeight);
    node.replaceChildren(viewport, h('div', { class: 'image-tools' }, dimensions, less, percent, more, fit));
    zoom(null);
    resize.observe(viewport);
  };
  const stop = () => { clearTimeout(timer); worker?.terminate(); worker = null; };
  const fail = () => { stop(); loading.textContent = 'Couldn’t preview this image.'; };
  image.onerror = fail;
  node.dispose = () => {
    disposed = true;
    stop();
    resize.disconnect();
    image.removeAttribute('src');
    if (url) URL.revokeObjectURL(url);
  };

  if (!file.media.format) {
    image.src = src;
  } else if (file.size > 96 * 1024 * 1024) {
    loading.textContent = 'This image exceeds the 96 MB conversion limit.';
  } else {
    worker = new Worker('/media-worker.js', { type: 'module' });
    timer = setTimeout(fail, 30000);
    worker.onerror = fail;
    worker.onmessage = ({ data }) => {
      stop();
      if (disposed) return;
      if (!data) return fail();
      url = URL.createObjectURL(data);
      image.src = url;
    };
    worker.postMessage({ src, format: file.media.format });
  }
  return node;
}
