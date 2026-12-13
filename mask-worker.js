/* Web Worker: maska popředí modelem ISNet (rembg isnet-general-use) přes onnxruntime-web (WASM).
 * Model i WASM se stáhnou jednou a uloží do Cache API. */
importScripts('vendor/ort/ort.wasm.min.js');

const MODEL_URL = 'models/isnet-general-use-wq8.onnx';
const WASM_URL = 'vendor/ort/ort-wasm-simd-threaded.wasm';
const CACHE = 'printstudio-models-v1';
const SIZE = 1024;

let sessionPromise = null;

async function fetchCached(url, label, onBytes) {
  let cache = null;
  try { cache = await caches.open(CACHE); } catch (_) { /* bez Cache API */ }
  if (cache) {
    const hit = await cache.match(url);
    if (hit) return { buf: await hit.arrayBuffer(), cached: true };
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${label}: HTTP ${res.status}`);
  const total = +res.headers.get('content-length') || 0;
  let buf;
  if (res.body && res.body.getReader) {
    const reader = res.body.getReader();
    const parts = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      onBytes(got, total);
    }
    const all = new Uint8Array(got);
    let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
    buf = all.buffer;
  } else {
    buf = await res.arrayBuffer();
  }
  if (cache) {
    try { await cache.put(url, new Response(buf.slice(0), { headers: { 'content-type': 'application/octet-stream' } })); }
    catch (_) { /* plné úložiště – příště se stáhne znovu */ }
  }
  return { buf, cached: false };
}

function getSession() {
  if (sessionPromise) return sessionPromise;
  sessionPromise = (async () => {
    // velikosti pro průběh (přibližně, server nemusí poslat content-length)
    const sizes = { wasm: 14.8e6, model: 46.7e6 };
    const got = { wasm: 0, model: 0 };
    const report = () => {
      const tot = sizes.wasm + sizes.model;
      self.postMessage({ type: 'download', loaded: got.wasm + got.model, total: tot });
    };
    const [wasm, model] = await Promise.all([
      fetchCached(WASM_URL, 'WASM', (g, t) => { got.wasm = g; if (t) sizes.wasm = t; report(); }),
      fetchCached(MODEL_URL, 'Model', (g, t) => { got.model = g; if (t) sizes.model = t; report(); }),
    ]);
    self.postMessage({ type: 'download-done', cached: wasm.cached && model.cached });
    ort.env.wasm.wasmBinary = wasm.buf;
    ort.env.wasm.wasmPaths = new URL('vendor/ort/', self.location.href).href;
    ort.env.wasm.numThreads = 1; // GitHub Pages neumí cross-origin isolation → bez vláken
    ort.env.wasm.proxy = false;
    const session = await ort.InferenceSession.create(new Uint8Array(model.buf), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
      enableCpuMemArena: false,
      enableMemPattern: false,
    });
    return session;
  })();
  sessionPromise.catch(() => { sessionPromise = null; });
  return sessionPromise;
}

self.onmessage = async (ev) => {
  const { id, type } = ev.data;
  try {
    if (type === 'load') {
      await getSession();
      self.postMessage({ id, type: 'done' });
      return;
    }
    if (type === 'mask') {
      const rgba = new Uint8ClampedArray(ev.data.rgba); // SIZE×SIZE
      const session = await getSession();
      self.postMessage({ id, type: 'progress', stage: 'infer' });
      const n = SIZE * SIZE;
      // předzpracování jako rembg: im / max(im), pak (x − 0,5) / 1,0
      let mx = 1;
      for (let i = 0; i < rgba.length; i += 4) {
        const a = rgba[i], b = rgba[i + 1], c = rgba[i + 2];
        if (a > mx) mx = a; if (b > mx) mx = b; if (c > mx) mx = c;
      }
      const input = new Float32Array(3 * n);
      for (let i = 0, p = 0; i < n; i++, p += 4) {
        input[i] = rgba[p] / mx - 0.5;
        input[n + i] = rgba[p + 1] / mx - 0.5;
        input[2 * n + i] = rgba[p + 2] / mx - 0.5;
      }
      const feeds = { [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, SIZE, SIZE]) };
      const out = await session.run(feeds, [session.outputNames[0]]);
      const t = out[session.outputNames[0]];
      const d = t.data;
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < n; i++) { const v = d[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
      const range = hi - lo || 1;
      const mask = new Uint8Array(n);
      for (let i = 0; i < n; i++) mask[i] = Math.round(((d[i] - lo) / range) * 255);
      if (t.dispose) t.dispose();
      self.postMessage({ id, type: 'done', mask: mask.buffer, size: SIZE }, [mask.buffer]);
    }
  } catch (err) {
    self.postMessage({ id, type: 'error', message: String((err && err.message) || err) });
  }
};
