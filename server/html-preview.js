import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { checkedPath } from './files.js';
import { isInside } from './git.js';

const webFile = /\.(?:html?|css|m?js|wasm|json|geojson|csv|tsv|txt|xml|png|jpe?g|gif|webp|svg|ico|avif|bmp|woff2?|ttf|otf|mp[34]|webm|wav|ogg)$/i;
const idleLimit = 60 * 60 * 1000;

// Each run gets a fresh loopback origin. It has its own / for links,
// module imports and fetch(), and never routes into the workbench API.
export function htmlPreviews(port) {
  const sessions = new Map();
  const host = id => 'preview-' + id + '.localhost:' + port;
  const policy = remote => [
    "sandbox allow-forms allow-scripts allow-same-origin",
    "default-src 'none'", "base-uri 'self'", "form-action 'self'",
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob: data:" + remote,
    "style-src 'self' 'unsafe-inline'" + remote, "connect-src 'self' blob: data:" + remote,
    "img-src 'self' blob: data:" + remote, "font-src 'self' data:" + remote,
    "media-src 'self' blob: data:" + remote, "worker-src 'self' blob:",
    'frame-ancestors http://127.0.0.1:' + port + ' http://localhost:' + port,
  ].join('; ');

  async function open(file, roots, online) {
    const actual = await checkedPath(file, roots);
    const name = path.basename(actual);
    if (!/\.html?$/i.test(name) || name.startsWith('.') || !/\.html?$/i.test(file) ||
        !(await fs.lstat(file)).isFile()) throw new Error('Choose a regular HTML file.');
    const id = randomUUID();
    const now = Date.now();
    for (const [key, session] of sessions) if (now - session.last > idleLimit) sessions.delete(key);
    if (sessions.size >= 32) throw new Error('Close an HTML preview before opening another.');
    sessions.set(host(id), { root: path.dirname(actual), last: now, policy: policy(online === true ? ' https:' : '') });
    return { id, url: 'http://' + host(id) + '/' + encodeURIComponent(name) };
  }

  async function serve(req, res, next) {
    const session = sessions.get(req.headers.host);
    if (!session) return next();
    const deny = () => res.status(404).type('text').send('Preview file unavailable.');
    if (Date.now() - session.last > idleLimit) {
      sessions.delete(req.headers.host);
      return deny();
    }
    if (!['GET', 'HEAD'].includes(req.method) || req.headers['service-worker'] ||
        (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)) return deny();
    try {
      const url = decodeURIComponent(req.path);
      if (!url.startsWith('/') || /[\\:\0]/.test(url)) return deny();
      const parts = url.slice(1).split('/');
      if (parts.some(part => part.startsWith('.'))) return deny();
      if (!parts.at(-1)) parts.push('index.html');
      const target = path.join(session.root, ...parts);
      if (!webFile.test(target) || !isInside(session.root, target)) return deny();
      const actual = await fs.realpath(target);
      // Refuse links and junctions, including aliases to hidden files.
      if (path.relative(target, actual) || !(await fs.stat(actual)).isFile()) return deny();
      session.last = Date.now();
      res.set({
        'Content-Security-Policy': session.policy,
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      });
      res.sendFile(actual, { cacheControl: false, dotfiles: 'allow' }, error => {
        if (error && !res.headersSent) deny();
      });
    } catch { return deny(); }
  }

  return { open, serve, close: id => sessions.delete(host(id)) };
}
