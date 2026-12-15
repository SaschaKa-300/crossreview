// Fixed types only. Never let a workspace file choose its own response type
// or pass an arbitrary decoder name to the worker.
const types = new Map();
for (const [mime, extensions] of [
  ['application/pdf', 'pdf'],
  ['image/jpeg', 'jpg jpeg jpe jfif pjpeg pjp'],
  ['image/png', 'png apng'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
  ['image/avif', 'avif avifs'],
  ['image/svg+xml', 'svg svgz'],
  ['image/bmp', 'bmp dib'],
  ['image/x-icon', 'ico cur'],
]) {
  for (const ext of extensions.split(' ')) types.set(ext, { mime });
}

for (const ext of ('tif tiff heic heif jxl jp2 j2k jpc jpm jng jps mpo psd psb xcf tga dds exr hdr ' +
  'pcx pnm ppm pgm pbm pam pfm qoi xbm xpm wbmp mng icb sgi ras pict fits dcm ase aseprite ' +
  'dng arw cr2 cr3 nef nrw raf orf rw2 pef srw x3f 3fr').split(' ')) {
  const format = ext === 'tif' ? 'TIFF' : ext.toUpperCase();
  types.set(ext, { mime: 'application/octet-stream', format });
}

export function mediaType(file) {
  return types.get(/\.([a-z0-9]+)$/i.exec(file)?.[1].toLowerCase());
}

// SVG has both an image preview and editable, diffable XML source.
export function binaryMedia(file) {
  return !!mediaType(file) && !/\.svg$/i.test(file);
}
