import fs from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { isInside } from './git.js';
import { preview } from './preview.js';
import { mediaType } from '../public/media-formats.js';

const limit = 2 * 1024 * 1024;
const saving = new Set();
const revision = (data) => createHash('sha256').update(data).digest('hex');

// Resolve parent junctions/symlinks before writing. Never replace a symlink
// with an ordinary file or write through one to a different workspace.
export async function checkedPath(input, roots) {
  if (typeof input !== 'string' || !path.isAbsolute(input)) throw new Error('Expected an absolute workspace path');
  const target = path.resolve(input);
  for (const root of roots) {
    if (!isInside(root, target)) continue;
    const base = await fs.realpath(root).catch(() => null);
    if (!base) continue;
    const actual = await fs.realpath(target);
    if (isInside(base, actual)) return actual;
  }
  throw new Error('Path outside workspace');
}

function info(file, bytes, size, render, editable) {
  const binary = bytes.includes(0);
  const truncated = size > limit;
  const content = binary ? '' : bytes.toString('utf8').replace(/^\uFEFF/, '');
  const result = { path: file, size, binary, truncated, content };
  if (render && /\.svg$/i.test(file) && size) result.media = mediaType(file);
  if (!binary && !truncated && isUtf8(bytes)) {
    if (editable) result.revision = revision(bytes);
    if (render) {
      try { result.preview = preview(file, content); } catch { /* Show the source. */ }
    }
  }
  return result;
}

export async function readFileView(file, roots, render) {
  const actual = await checkedPath(file, roots);
  const stat = await fs.stat(actual);
  if (!stat.isFile()) throw new Error('Expected a regular file');
  // Keep the text editor for SVG source. Other media never go through
  // UTF-8 conversion, the text size limit, base64 or the JSON response.
  const media = render && mediaType(file);
  if (media && (!/\.svg$/i.test(file) || stat.size > limit)) {
    return { path: file, size: stat.size, binary: true, truncated: false, media };
  }
  const fd = await fs.open(actual, 'r');
  try {
    const data = Buffer.alloc(Math.min(limit, stat.size));
    const { bytesRead } = await fd.read(data, 0, data.length, 0);
    const editable = bytesRead === stat.size && !(await fs.lstat(file)).isSymbolicLink();
    return info(file, data.subarray(0, bytesRead), stat.size, render, editable);
  } finally { await fd.close(); }
}

export async function mediaFile(file, roots) {
  const actual = await checkedPath(file, roots);
  const type = mediaType(file);
  if (!type || !(await fs.stat(actual)).isFile()) throw new Error('Expected a PDF or image file.');
  return { actual, ...type };
}

async function createEntry({ directory, name }, roots, kind) {
  if (typeof name !== 'string' || !name.trim() || /[/\\\x00-\x1f]/.test(name) || name === '.' || name === '..' ||
      (process.platform === 'win32' && (/[<>:"|?*]|[. ]$/.test(name) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)))) {
    throw new Error('Enter a ' + kind + ' name without a folder path.');
  }
  const parent = await checkedPath(directory, roots);
  try {
    const target = path.join(parent, name);
    if (kind === 'folder') await fs.mkdir(target);
    else await fs.writeFile(target, '', { flag: 'wx' });
  } catch (e) {
    if (e.code === 'EEXIST') throw new Error('That name is already in use.');
    throw e;
  }
  return path.join(directory, name);
}

export async function createFile(input, roots) {
  const file = await createEntry(input, roots, 'file');
  return info(file, Buffer.alloc(0), 0, true, true);
}

export async function createFolder(input, roots) {
  const folder = await createEntry(input, roots, 'folder');
  return { path: folder, name: input.name, dir: true };
}

export async function saveFile({ path: file, content, revision: expected }, roots) {
  if (typeof content !== 'string' || content.includes('\0') || !expected) throw new Error('Expected a text file and its revision.');
  const actual = await checkedPath(file, roots);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > limit) throw new Error('Only regular text files up to 2 MB can be edited.');
  if (saving.has(actual)) throw new Error('Another save is in progress.');
  saving.add(actual);
  const temp = path.join(path.dirname(actual), '.crossreview-' + randomUUID() + '.tmp');
  let created = false;
  try {
    await fs.access(actual, fs.constants.W_OK);
    const prior = await fs.readFile(actual);
    const conflict = 'File changed on disk. Your edits are still here. Copy them before reopening the file.';
    if (revision(prior) !== expected) throw new Error(conflict);
    if (prior.includes(0) || !isUtf8(prior)) throw new Error('Only UTF-8 text files can be edited.');
    const old = prior.toString('utf8');
    const bom = old.startsWith('\uFEFF') ? '\uFEFF' : '';
    const eol = old.match(/\r\n|\n|\r/)?.[0] || (process.platform === 'win32' ? '\r\n' : '\n');
    const data = Buffer.from(bom + content.replace(/\r\n?|\n/g, eol));
    if (data.length > limit) throw new Error('File is larger than 2 MB.');
    const handle = await fs.open(temp, 'wx', stat.mode & 0o777);
    created = true;
    try { await handle.writeFile(data); } finally { await handle.close(); }
    const latest = await fs.lstat(actual);
    if (latest.ino !== stat.ino || latest.size !== stat.size || latest.mtimeMs !== stat.mtimeMs) throw new Error(conflict);
    await fs.rename(temp, actual);
    created = false;
    return info(file, data, data.length, true, true);
  } finally {
    saving.delete(actual);
    if (created) await fs.unlink(temp).catch(() => {});
  }
}
