/* Úprava fotek výtisků – UI vlákno */
(() => {
  'use strict';

  const PREVIEW_N = 1024;
  const EXPORT_N = 2048;
  const JPEG_Q = 92;
  const OVERSAMPLE = 1.5; // výřez se nejdřív vykreslí max. 1,5× cílové velikosti, pak Lanczos
  const PREFS_KEY = 'printstudio:prefs:v1';

  const $ = (id) => document.getElementById(id);
  const el = {
    btnZip: $('btnZip'), fileInput: $('fileInput'), drop: $('drop'), thumbs: $('thumbs'),
    editor: $('editor'), viewer: $('viewer'), cvBefore: $('cvBefore'), cvAfter: $('cvAfter'),
    guides: $('guides'), divider: $('divider'), busy: $('busy'), status: $('status'),
    fDate: $('fDate'), fModel: $('fModel'), fMaterial: $('fMaterial'), fAngle: $('fAngle'),
    fWhite: $('fWhite'), fGray: $('fGray'), fGrayLevel: $('fGrayLevel'), fEv: $('fEv'),
    fSize: $('fSize'), fOffX: $('fOffX'), fOffY: $('fOffY'), fGuides: $('fGuides'),
    oGray: $('oGray'), oEv: $('oEv'), oSize: $('oSize'), oOffX: $('oOffX'), oOffY: $('oOffY'),
    fname: $('fname'), btnSave: $('btnSave'), btnApplyAll: $('btnApplyAll'), btnRemove: $('btnRemove'),
    grayNote: $('grayNote'),
  };

  // Šedé pozadí: maska ISNet v samostatném workeru
  const GRAY_AVAILABLE = true;
  const MASK_N = 1024;

  // ---------- předvolby ----------
  const defaultPrefs = { material: '', white: false, gray: false, grayLevel: 170, guides: true };
  let prefs = { ...defaultPrefs };
  try { prefs = { ...defaultPrefs, ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') }; } catch (_) {}
  const savePrefs = () => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (_) {} };

  // ---------- stav ----------
  const photos = []; // {id, file, thumbUrl, w, h, s:{...}, ready}
  let selIdx = -1;
  let nextId = 1;

  const newSettings = (date) => ({
    date, model: '', material: prefs.material, angle: 'celni',
    white: prefs.white, gray: GRAY_AVAILABLE && prefs.gray, grayLevel: prefs.grayLevel,
    ev: 0, size: 100, offX: 0, offY: 0,
  });

  // ---------- pomocné ----------
  const pad = (n) => String(n).padStart(2, '0');
  const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const today = () => fmtDate(new Date());
  const czNum = (v, d) => (+v).toFixed(d).replace('.', ',').replace(/^-0,(0+)$/, '0,$1');

  function slug(s) {
    return String(s || '')
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }
  function fileName(s) {
    const date = s.date || today();
    return `${date}_${slug(s.model) || 'model'}_${slug(s.material) || 'material'}_${slug(s.angle) || 'celni'}.jpg`;
  }

  let statusBase = 'Nahraj fotky a začni.';
  function setStatus(text) { statusBase = text; el.status.textContent = text; }
  function setTransient(text) { el.status.textContent = text ? `${statusBase}\n${text}` : statusBase; }

  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => resolve({ img, url });
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Fotku se nepodařilo načíst (formát?)')); };
      img.src = url;
    });
  }
  function releaseImage(h) {
    if (!h) return;
    h.img.src = '';
    URL.revokeObjectURL(h.url);
  }

  function cropRect(w, h, s) {
    const short = Math.min(w, h);
    const side = (short * s.size) / 100;
    const cx = w / 2 + (s.offX * (w - side)) / 2;
    const cy = h / 2 + (s.offY * (h - side)) / 2;
    return { sx: cx - side / 2, sy: cy - side / 2, side };
  }

  function makeCanvas(n) {
    const c = document.createElement('canvas');
    c.width = c.height = n;
    return c;
  }
  function freeCanvas(c) { c.width = c.height = 0; }

  /** Vykreslí výřez do M×M a vrátí RGBA buffer pro worker. */
  function sourcePixels(img, s, N) {
    const r = cropRect(img.naturalWidth, img.naturalHeight, s);
    const M = Math.max(16, Math.round(Math.min(r.side, N * OVERSAMPLE)));
    const c = makeCanvas(M);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, r.sx, r.sy, r.side, r.side, 0, 0, M, M);
    const data = ctx.getImageData(0, 0, M, M).data;
    freeCanvas(c);
    return { buf: data.buffer, M };
  }

  // ---------- worker ----------
  const worker = new Worker('worker.js');
  let jobSeq = 0;
  const jobs = new Map();
  worker.onmessage = (ev) => {
    const m = ev.data;
    const j = jobs.get(m.id);
    if (!j) return;
    if (m.type === 'progress') { j.onProgress && j.onProgress(m.p); return; }
    jobs.delete(m.id);
    if (m.type === 'error') j.reject(new Error(m.message));
    else j.resolve(m);
  };
  worker.onerror = (e) => setStatus('Chyba výpočetního vlákna: ' + (e.message || e));
  function runJob(payload, onProgress) {
    const id = ++jobSeq;
    return new Promise((resolve, reject) => {
      jobs.set(id, { resolve, reject, onProgress });
      worker.postMessage({ id, ...payload }, [payload.src]);
    });
  }
  function workerOpts(p, s, img) {
    const o = { ev: s.ev, white: s.white, gray: false, grayLevel: s.grayLevel };
    if (s.gray && p.mask) {
      const W = img.naturalWidth, H = img.naturalHeight;
      const r = cropRect(W, H, s);
      Object.assign(o, {
        gray: true, mask8: p.mask, maskSize: MASK_N,
        maskCrop: { x: r.sx / W, y: r.sy / H, w: r.side / W, h: r.side / H },
        // σ 1,5 px v rozlišení fotky → přepočet na výstup
        maskSigma: Math.max(0.6, (1.5 * EXPORT_N) / r.side),
      });
    }
    return o;
  }

  // ---------- maska popředí (ISNet) ----------
  let maskWorker = null;
  let maskSeq = 0;
  const maskJobs = new Map();
  let maskIdleTimer = 0;
  let modelReady = false;
  const MB = (b) => (b / 1e6).toFixed(0);

  function getMaskWorker() {
    clearTimeout(maskIdleTimer);
    if (maskWorker) return maskWorker;
    maskWorker = new Worker('mask-worker.js');
    maskWorker.onmessage = (ev) => {
      const m = ev.data;
      if (m.type === 'download') { setTransient(`Stahuji model pro šedé pozadí: ${MB(m.loaded)} / ${MB(m.total)} MB`); return; }
      if (m.type === 'download-done') { setTransient(m.cached ? 'Načítám model z paměti telefonu…' : 'Model stažen, připravuji…'); return; }
      const j = maskJobs.get(m.id);
      if (!j) return;
      if (m.type === 'progress') { setTransient('Počítám masku modelu…'); return; }
      maskJobs.delete(m.id);
      if (m.type === 'error') j.reject(new Error(m.message)); else { modelReady = true; j.resolve(m); }
      scheduleMaskIdle();
    };
    maskWorker.onerror = (e) => {
      for (const j of maskJobs.values()) j.reject(new Error('Výpočet masky selhal (málo paměti?)'));
      maskJobs.clear();
      try { maskWorker.terminate(); } catch (_) {}
      maskWorker = null; modelReady = false;
      e.preventDefault && e.preventDefault();
    };
    return maskWorker;
  }
  // po minutě nečinnosti worker ukončit → uvolní se ~0,5 GB paměti
  function scheduleMaskIdle() {
    clearTimeout(maskIdleTimer);
    maskIdleTimer = setTimeout(() => {
      if (maskWorker && !maskJobs.size) { maskWorker.terminate(); maskWorker = null; modelReady = false; }
    }, 60000);
  }
  function maskJob(payload, transfer) {
    const w = getMaskWorker();
    const id = ++maskSeq;
    return new Promise((resolve, reject) => {
      maskJobs.set(id, { resolve, reject });
      w.postMessage({ id, ...payload }, transfer || []);
    });
  }

  /** Vrátí masku fotky (Uint8 1024×1024 přes celý snímek), spočítá ji jen jednou. */
  function getMask(p) {
    if (p.mask) return Promise.resolve(p.mask);
    if (p.maskPromise) return p.maskPromise;
    p.maskPromise = (async () => {
      let h, own = false;
      if (selImage && selImage.photoId === p.id) h = selImage;
      else { h = await loadImage(p.file); own = true; }
      let buf;
      try {
        const c = makeCanvas(MASK_N);
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(h.img, 0, 0, MASK_N, MASK_N); // jako rembg: celá fotka roztažená na 1024×1024
        buf = ctx.getImageData(0, 0, MASK_N, MASK_N).data.buffer;
        freeCanvas(c);
      } finally { if (own) releaseImage(h); }
      const t0 = performance.now();
      const res = await maskJob({ type: 'mask', rgba: buf }, [buf]);
      p.mask = new Uint8Array(res.mask);
      setTransient(`Maska hotová (${((performance.now() - t0) / 1000).toFixed(1)} s).`);
      return p.mask;
    })();
    p.maskPromise.catch(() => {}).finally(() => { p.maskPromise = null; });
    return p.maskPromise;
  }

  // ---------- nahrávání ----------
  el.fileInput.addEventListener('change', () => { addFiles(el.fileInput.files); el.fileInput.value = ''; });
  ['dragenter', 'dragover'].forEach((t) => el.drop.addEventListener(t, (e) => { e.preventDefault(); el.drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => el.drop.addEventListener(t, (e) => { e.preventDefault(); el.drop.classList.remove('over'); }));
  el.drop.addEventListener('drop', (e) => addFiles(e.dataTransfer.files));

  let thumbQueue = Promise.resolve();
  function addFiles(list) {
    const files = Array.from(list || []).filter((f) => /^image\//.test(f.type) || /\.(heic|heif|jpe?g|png)$/i.test(f.name));
    if (!files.length) return;
    for (const file of files) {
      const p = { id: nextId++, file, thumbUrl: '', w: 0, h: 0, s: newSettings(today()), ready: false, error: null };
      photos.push(p);
      renderThumbs();
      // miniatury a EXIF postupně, ať se nedekóduje víc velkých fotek naráz
      thumbQueue = thumbQueue.then(() => prepPhoto(p));
    }
    if (selIdx < 0) select(photos.length - files.length);
    updateZipBtn();
  }

  async function prepPhoto(p) {
    try {
      if (window.exifr) {
        try {
          const ex = await exifr.parse(p.file, { pick: ['DateTimeOriginal', 'CreateDate'] });
          const d = ex && (ex.DateTimeOriginal || ex.CreateDate);
          if (d instanceof Date && !isNaN(d)) p.s.date = fmtDate(d);
        } catch (_) { /* bez EXIF → dnešek */ }
      }
      const h = await loadImage(p.file);
      p.w = h.img.naturalWidth; p.h = h.img.naturalHeight;
      const c = makeCanvas(160);
      const r = cropRect(p.w, p.h, { size: 100, offX: 0, offY: 0 });
      const ctx = c.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(h.img, r.sx, r.sy, r.side, r.side, 0, 0, 160, 160);
      const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.8));
      freeCanvas(c);
      releaseImage(h);
      p.thumbUrl = URL.createObjectURL(blob);
      p.ready = true;
    } catch (err) {
      p.error = err.message;
    }
    renderThumbs();
    if (photos[selIdx] === p) { fillForm(); schedulePreview(0); }
  }

  function renderThumbs() {
    el.thumbs.textContent = '';
    photos.forEach((p, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'thumb';
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', String(i === selIdx));
      b.title = p.file.name;
      if (p.thumbUrl) {
        const im = document.createElement('img');
        im.src = p.thumbUrl; im.alt = p.file.name;
        b.appendChild(im);
      } else {
        const sp = document.createElement('span');
        sp.className = 'spin';
        sp.textContent = p.error ? '⚠︎' : '…';
        b.appendChild(sp);
      }
      b.addEventListener('click', () => select(i));
      el.thumbs.appendChild(b);
    });
  }

  function updateZipBtn() {
    el.btnZip.disabled = !photos.length || zipRunning;
    el.editor.hidden = !photos.length;
  }

  // ---------- výběr a formulář ----------
  let selImage = null; // {photoId, img, url}

  function select(i) {
    if (i < 0 || i >= photos.length) { selIdx = -1; renderThumbs(); updateZipBtn(); return; }
    selIdx = i;
    renderThumbs();
    fillForm();
    schedulePreview(0);
    updateZipBtn();
  }
  const cur = () => photos[selIdx];

  function fillForm() {
    const p = cur();
    if (!p) return;
    const s = p.s;
    el.fDate.value = s.date; el.fModel.value = s.model; el.fMaterial.value = s.material; el.fAngle.value = s.angle;
    el.fWhite.checked = s.white; el.fGray.checked = s.gray; el.fGrayLevel.value = s.grayLevel;
    el.fEv.value = s.ev; el.fSize.value = s.size; el.fOffX.value = s.offX; el.fOffY.value = s.offY;
    el.fGuides.checked = prefs.guides;
    updateOutputs();
  }

  function updateOutputs() {
    const p = cur();
    el.oGray.textContent = el.fGrayLevel.value;
    const ev = +el.fEv.value;
    el.oEv.textContent = `${ev > 0 ? '+' : ''}${czNum(ev, 1)} EV`;
    el.oSize.textContent = `${el.fSize.value} %`;
    el.oOffX.textContent = czNum(el.fOffX.value, 2);
    el.oOffY.textContent = czNum(el.fOffY.value, 2);
    el.guides.style.display = prefs.guides ? '' : 'none';
    el.fGrayLevel.disabled = !GRAY_AVAILABLE || !el.fGray.checked;
    el.fGray.disabled = !GRAY_AVAILABLE;
    if (p) el.fname.textContent = fileName(p.s);
  }

  const fieldMap = {
    fDate: ['date', 'v', false], fModel: ['model', 'v', false], fMaterial: ['material', 'v', false],
    fAngle: ['angle', 'v', false], fWhite: ['white', 'c', true], fGray: ['gray', 'c', true],
    fGrayLevel: ['grayLevel', 'n', true], fEv: ['ev', 'n', true], fSize: ['size', 'n', true],
    fOffX: ['offX', 'n', true], fOffY: ['offY', 'n', true],
  };
  for (const [id, [key, kind, affectsImage]] of Object.entries(fieldMap)) {
    const input = el[id];
    const handler = () => {
      const p = cur();
      if (!p) return;
      p.s[key] = kind === 'c' ? input.checked : kind === 'n' ? +input.value : input.value;
      if (key === 'date' && !p.s.date) p.s.date = today();
      if (['material', 'white', 'gray', 'grayLevel'].includes(key)) { prefs[key] = p.s[key]; savePrefs(); }
      p.exportCache = null;
      updateOutputs();
      if (affectsImage) schedulePreview(300);
    };
    input.addEventListener('input', handler);
    input.addEventListener('change', handler);
  }
  el.fGuides.addEventListener('change', () => { prefs.guides = el.fGuides.checked; savePrefs(); updateOutputs(); });

  // ---------- náhled ----------
  let previewTimer = 0;
  let previewGen = 0;
  let lastStats = null;

  function schedulePreview(delay) {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(renderPreview, delay);
  }

  async function ensureSelImage(p) {
    if (selImage && selImage.photoId === p.id) return selImage;
    releaseImage(selImage);
    selImage = null;
    const h = await loadImage(p.file);
    selImage = { photoId: p.id, ...h };
    return selImage;
  }

  async function renderPreview() {
    const p = cur();
    if (!p || !p.ready) return;
    const gen = ++previewGen;
    const s = { ...p.s };
    el.busy.hidden = false;
    el.busy.textContent = 'Počítám…';
    try {
      const h = await ensureSelImage(p);
      if (gen !== previewGen) return;
      // "před": jen ořez
      const r = cropRect(h.img.naturalWidth, h.img.naturalHeight, s);
      el.cvBefore.width = el.cvBefore.height = PREVIEW_N;
      const bctx = el.cvBefore.getContext('2d');
      bctx.imageSmoothingQuality = 'high';
      bctx.drawImage(h.img, r.sx, r.sy, r.side, r.side, 0, 0, PREVIEW_N, PREVIEW_N);
      if (!lastStats || lastStats.photoId !== p.id) {
        // dokud není "po", ukaž v pravé části původní výřez
        el.cvAfter.width = el.cvAfter.height = PREVIEW_N;
        el.cvAfter.getContext('2d').drawImage(el.cvBefore, 0, 0);
      }
      const needMask = s.gray && !p.mask;
      const { buf, M } = sourcePixels(h.img, s, PREVIEW_N);
      const res = await runJob({ src: buf, S: M, N: PREVIEW_N, opts: workerOpts(p, s, h.img), encode: false },
        (pr) => { if (gen === previewGen) el.busy.textContent = `Počítám… ${Math.round(pr * 100)} %`; });
      if (gen !== previewGen) return;
      const img = new ImageData(new Uint8ClampedArray(res.rgba), res.N, res.N);
      el.cvAfter.width = el.cvAfter.height = res.N;
      el.cvAfter.getContext('2d').putImageData(img, 0, 0);
      lastStats = { photoId: p.id, ...res.stats };
      showStats(p, res.stats, needMask ? 'náhled bez šedého pozadí' : 'náhled');
      el.busy.hidden = true;
      if (needMask) {
        el.busy.hidden = false;
        el.busy.textContent = 'Maska…';
        try {
          await getMask(p);
        } catch (err) {
          if (gen === previewGen) { el.busy.hidden = true; setTransient('Maska se nepovedla: ' + err.message); }
          return;
        }
        if (gen === previewGen) schedulePreview(0);
      }
    } catch (err) {
      if (gen === previewGen) { el.busy.hidden = true; setStatus('Chyba: ' + err.message); }
    }
  }

  function showStats(p, st, what) {
    const fmt3 = (a) => a.join('/');
    const gains = st.gains.map((g) => czNum(g, 2)).join('/');
    const warn = st.clippedPct >= 0.1 ? ' ⚠︎' : '';
    const lines = [
      `${p.file.name} · ${p.w}×${p.h} · ${what}`,
      `Pozadí: ${fmt3(st.bgIn)} → ${fmt3(st.bgOut)} · zisky R/G/B ${gains} · expozice ×${czNum(st.exposure, 2)}`,
      `Přepal (bílá 255): ${czNum(st.clippedPct, 2)} %${warn} · aspoň 1 kanál 255: ${czNum(st.channelClipPct, 2)} %`,
    ];
    if (st.gray) lines.push(`Šedé pozadí: roh ${st.gray.bg} → ${p.s.grayLevel} (k = ${czNum(st.gray.k, 3)})`);
    setStatus(lines.join('\n'));
  }

  // ---------- porovnání před/po ----------
  function setSplit(pct) {
    pct = Math.max(0, Math.min(100, pct));
    el.viewer.style.setProperty('--split', pct + '%');
    el.divider.setAttribute('aria-valuenow', String(Math.round(pct)));
  }
  let dragging = false;
  const splitFromEvent = (e) => {
    const rc = el.viewer.getBoundingClientRect();
    setSplit(((e.clientX - rc.left) / rc.width) * 100);
  };
  el.viewer.addEventListener('pointerdown', (e) => {
    dragging = true;
    el.viewer.setPointerCapture(e.pointerId);
    splitFromEvent(e);
  });
  el.viewer.addEventListener('pointermove', (e) => { if (dragging) splitFromEvent(e); });
  ['pointerup', 'pointercancel'].forEach((t) => el.viewer.addEventListener(t, () => { dragging = false; }));
  el.divider.addEventListener('keydown', (e) => {
    const v = +el.divider.getAttribute('aria-valuenow');
    if (e.key === 'ArrowLeft') setSplit(v - 5);
    if (e.key === 'ArrowRight') setSplit(v + 5);
  });

  // ---------- export ----------
  async function exportPhoto(p, onProgress) {
    const key = JSON.stringify(p.s);
    if (p.exportCache && p.exportCache.key === key) return p.exportCache.blob;
    if (p.s.gray) await getMask(p);
    let h, own = false;
    if (selImage && selImage.photoId === p.id) h = selImage;
    else { h = await loadImage(p.file); own = true; }
    try {
      const { buf, M } = sourcePixels(h.img, p.s, EXPORT_N);
      const opts = workerOpts(p, p.s, h.img);
      if (own) { releaseImage(h); h = null; }
      const res = await runJob({ src: buf, S: M, N: EXPORT_N, opts, encode: true, quality: JPEG_Q }, onProgress);
      const blob = new Blob([res.jpeg], { type: 'image/jpeg' });
      p.exportCache = { key, blob, stats: res.stats };
      return blob;
    } finally {
      if (own && h) releaseImage(h);
    }
  }

  function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name; a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  const isTouch = matchMedia('(pointer: coarse)').matches;

  async function shareOrDownload(blob, name) {
    const file = new File([blob], name, { type: blob.type });
    if (isTouch && navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        return 'shared';
      } catch (err) {
        if (err && err.name === 'AbortError') return 'aborted';
        if (err && err.name === 'NotAllowedError') return 'needs-tap';
      }
    }
    download(blob, name);
    return 'downloaded';
  }

  el.btnSave.addEventListener('click', async () => {
    const p = cur();
    if (!p || !p.ready) return;
    el.btnSave.disabled = true;
    try {
      const fresh = !(p.exportCache && p.exportCache.key === JSON.stringify(p.s));
      const blob = await exportPhoto(p, (pr) => setTransient(`Ukládám ${Math.round(pr * 100)} %`));
      showStats(p, p.exportCache.stats, 'export 2048 px');
      const r = await shareOrDownload(blob, fileName(p.s));
      if (r === 'needs-tap' && fresh) setTransient('Hotovo – klepni ještě jednou na „Uložit JPEG“ (iOS vyžaduje nové klepnutí).');
      else if (r === 'downloaded') setTransient(`Uloženo: ${fileName(p.s)}`);
      else setTransient('');
    } catch (err) {
      setTransient('Chyba při ukládání: ' + err.message);
    } finally {
      el.btnSave.disabled = false;
    }
  });

  let zipRunning = false;
  el.btnZip.addEventListener('click', async () => {
    if (!photos.length || zipRunning) return;
    zipRunning = true;
    updateZipBtn();
    try {
      const zip = new JSZip();
      const used = new Set();
      const list = photos.filter((p) => p.ready);
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        const blob = await exportPhoto(p, (pr) =>
          setTransient(`ZIP: fotka ${i + 1}/${list.length} · ${Math.round(pr * 100)} %`));
        let name = fileName(p.s);
        if (used.has(name)) {
          const base = name.replace(/\.jpg$/, '');
          let k = 1;
          while (used.has(`${base}-${String.fromCharCode(97 + k)}.jpg`)) k++;
          name = `${base}-${String.fromCharCode(97 + k)}.jpg`;
        }
        used.add(name);
        zip.file(name, blob, { compression: 'STORE' });
        // uvolnit cache ostatních fotek, ať nedrží paměť
        if (p !== cur()) p.exportCache = null;
      }
      setTransient('Balím ZIP…');
      const zblob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
      const zdate = (list[0] && list[0].s.date) || today();
      download(zblob, `${zdate}_fotky-vytisku.zip`);
      setTransient(`ZIP uložen (${list.length} ${list.length === 1 ? 'fotka' : list.length < 5 ? 'fotky' : 'fotek'}).`);
    } catch (err) {
      setTransient('Chyba při tvorbě ZIPu: ' + err.message);
    } finally {
      zipRunning = false;
      updateZipBtn();
    }
  });

  el.btnApplyAll.addEventListener('click', () => {
    const p = cur();
    if (!p) return;
    const { date, angle, ...rest } = p.s; // datum a úhel zůstávají každé fotce
    void date; void angle;
    for (const q of photos) if (q !== p) { Object.assign(q.s, rest); q.exportCache = null; }
    setTransient(`Nastavení zkopírováno na ${photos.length - 1} další fotky (kromě data a úhlu).`);
  });

  el.btnRemove.addEventListener('click', () => {
    const p = cur();
    if (!p) return;
    if (p.thumbUrl) URL.revokeObjectURL(p.thumbUrl);
    p.mask = null;
    if (selImage && selImage.photoId === p.id) { releaseImage(selImage); selImage = null; }
    photos.splice(selIdx, 1);
    lastStats = null;
    if (!photos.length) {
      selIdx = -1;
      renderThumbs();
      updateZipBtn();
      setStatus('Nahraj fotky a začni.');
      return;
    }
    select(Math.min(selIdx, photos.length - 1));
  });

  // ---------- PWA ----------
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  setSplit(50);
  updateOutputs();
})();
