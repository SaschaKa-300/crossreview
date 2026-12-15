// One short-lived worker per non-native image. Closing or switching files
// terminates both the decode and its WebAssembly heap.
import { ImageMagick, initializeImageMagick, MagickReadSettings, ResourceLimits } from '/vendor/magick/index.js';

self.onmessage = async ({ data: { src, format } }) => {
  try {
    await initializeImageMagick(new URL('/vendor/magick/x86/magick.wasm', self.location.href));
    ResourceLimits.memory = 320n * 1024n * 1024n;
    ResourceLimits.disk = 0n;
    ResourceLimits.width = ResourceLimits.height = 32768n;
    const response = await fetch(src);
    if (!response.ok) throw new Error('Cannot read image');
    const bytes = new Uint8Array(await response.arrayBuffer());
    ImageMagick.read(bytes, new MagickReadSettings({ format, frameCount: 1 }), image => {
      image.autoOrient();
      image.strip();
      image.write('PNG', png => self.postMessage(new Blob([png], { type: 'image/png' })));
    });
  } catch {
    self.postMessage(null);
  }
};
