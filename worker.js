/* Web Worker: výpočet receptu + kódování JPEG mimo UI vlákno. */
importScripts('pipeline.js', 'vendor/jpeg-encoder.js');

self.onmessage = (ev) => {
  const { id, src, S, N, opts, encode, quality } = ev.data;
  try {
    let last = 0;
    const res = self.Pipeline.processImage(new Uint8ClampedArray(src), S, N, opts, (p) => {
      if (p - last >= 0.1 || p === 1) {
        last = p;
        self.postMessage({ id, type: 'progress', p: encode ? p * 0.8 : p });
      }
    });
    if (encode) {
      // jpeg-js kóduje bez podvzorkování barev (4:4:4)
      const out = self.jpegEncode({ data: res.rgba, width: N, height: N }, quality || 92);
      const bytes = out.data;
      self.postMessage({ id, type: 'done', jpeg: bytes.buffer, stats: res.stats }, [bytes.buffer]);
    } else {
      self.postMessage({ id, type: 'done', rgba: res.rgba.buffer, N, stats: res.stats }, [res.rgba.buffer]);
    }
  } catch (err) {
    self.postMessage({ id, type: 'error', message: String((err && err.message) || err) });
  }
};
