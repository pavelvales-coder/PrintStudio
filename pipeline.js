/* Úprava fotek výtisků – výpočetní jádro (běží ve Web Workeru, testovatelné v Node).
 *
 * Vstup: čtvercový výřez fotky (RGBA, sRGB 8 bit) libovolné velikosti S×S.
 * Výstup: RGBA N×N po celém receptu.
 *
 * Pořadí kroků odpovídá zadání, jen zmenšení (Lanczos) je kvůli paměti iPhonu
 * hned na začátku – poloměry doostření jsou škálované k výstupu 2048 px.
 */
(function (root) {
  'use strict';

  // ---------- pomocné ----------
  const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
  const srgbToLin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const linToSrgb = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);

  // Tónová křivka (sRGB 0–1, vstup může být > 1)
  function toneCurve(x) {
    if (x > 0.8) x = 0.8 + 0.2 * Math.tanh((x - 0.8) / 0.2);
    x = clamp01((x - 0.02) / 0.98);
    x = x - (0.10 * Math.sin(2 * Math.PI * x)) / (2 * Math.PI);
    return clamp01(x);
  }

  // ---------- Lanczos-3 převzorkování jednoho kanálu ----------
  function lanczos(x, a) {
    if (x === 0) return 1;
    if (x <= -a || x >= a) return 0;
    const px = Math.PI * x;
    return (a * Math.sin(px) * Math.sin(px / a)) / (px * px);
  }

  function makeWeights(srcLen, dstLen) {
    const a = 3;
    const scale = srcLen / dstLen;
    const fscale = Math.max(1, scale); // při zmenšování roztáhnout filtr
    const support = a * fscale;
    const starts = new Int32Array(dstLen);
    const counts = new Int32Array(dstLen);
    const maxN = Math.ceil(support * 2) + 2;
    const w = new Float32Array(dstLen * maxN);
    for (let i = 0; i < dstLen; i++) {
      const center = (i + 0.5) * scale - 0.5;
      const lo = Math.max(0, Math.floor(center - support) + 1);
      const hi = Math.min(srcLen - 1, Math.floor(center + support));
      let sum = 0;
      let n = 0;
      for (let j = lo; j <= hi && n < maxN; j++, n++) {
        const v = lanczos((j - center) / fscale, a);
        w[i * maxN + n] = v;
        sum += v;
      }
      for (let k = 0; k < n; k++) w[i * maxN + k] /= sum || 1;
      starts[i] = lo;
      counts[i] = n;
    }
    return { starts, counts, w, maxN };
  }

  /** Zmenší kanál c (0..3) z RGBA S×S na Float32 N×N (hodnoty 0–255). */
  function resizeChannel(rgba, S, N, c, wts, tmp) {
    const out = new Float32Array(N * N);
    if (S === N) {
      for (let i = 0, p = c; i < N * N; i++, p += 4) out[i] = rgba[p];
      return out;
    }
    const { starts, counts, w, maxN } = wts;
    // vodorovně: S řádků × N sloupců
    for (let y = 0; y < S; y++) {
      const row = y * S * 4;
      for (let x = 0; x < N; x++) {
        let acc = 0;
        const s = starts[x], n = counts[x], wo = x * maxN;
        for (let k = 0; k < n; k++) acc += rgba[row + (s + k) * 4 + c] * w[wo + k];
        tmp[y * N + x] = acc;
      }
    }
    // svisle
    for (let y = 0; y < N; y++) {
      const s = starts[y], n = counts[y], wo = y * maxN;
      for (let x = 0; x < N; x++) {
        let acc = 0;
        for (let k = 0; k < n; k++) acc += tmp[(s + k) * N + x] * w[wo + k];
        out[y * N + x] = acc;
      }
    }
    return out;
  }

  // ---------- rozmazání ----------
  function boxesForGauss(sigma, n) {
    const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
    let wl = Math.floor(wIdeal);
    if (wl % 2 === 0) wl--;
    const wu = wl + 2;
    const mIdeal = (12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4);
    const m = Math.round(mIdeal);
    const sizes = [];
    for (let i = 0; i < n; i++) sizes.push(i < m ? wl : wu);
    return sizes;
  }

  function boxH(src, dst, w, h, r) {
    const iarr = 1 / (r + r + 1);
    for (let y = 0; y < h; y++) {
      const o = y * w;
      const fv = src[o], lv = src[o + w - 1];
      let val = (r + 1) * fv;
      for (let j = 0; j < r; j++) val += src[o + Math.min(j, w - 1)];
      for (let x = 0; x < w; x++) {
        val += src[o + Math.min(x + r, w - 1)] - (x - r - 1 >= 0 ? src[o + x - r - 1] : fv);
        dst[o + x] = val * iarr;
      }
      void lv;
    }
  }

  function boxV(src, dst, w, h, r) {
    const iarr = 1 / (r + r + 1);
    for (let x = 0; x < w; x++) {
      const fv = src[x];
      let val = (r + 1) * fv;
      for (let j = 0; j < r; j++) val += src[Math.min(j, h - 1) * w + x];
      for (let y = 0; y < h; y++) {
        val += src[Math.min(y + r, h - 1) * w + x] - (y - r - 1 >= 0 ? src[(y - r - 1) * w + x] : fv);
        dst[y * w + x] = val * iarr;
      }
    }
  }

  /** Aproximace Gaussova rozmazání třemi box filtry (velké poloměry). */
  function boxBlur(src, w, h, sigma, tmpA, tmpB) {
    const boxes = boxesForGauss(sigma, 3);
    tmpA.set(src);
    for (const b of boxes) {
      const r = (b - 1) >> 1;
      boxH(tmpA, tmpB, w, h, r);
      boxV(tmpB, tmpA, w, h, r);
    }
    return tmpA;
  }

  /** Přesné separovatelné Gaussovo rozmazání (malé poloměry). */
  function gaussBlur(src, w, h, sigma, tmpA, tmpB) {
    const r = Math.max(1, Math.ceil(sigma * 3));
    const k = new Float32Array(2 * r + 1);
    let s = 0;
    for (let i = -r; i <= r; i++) s += k[i + r] = Math.exp((-i * i) / (2 * sigma * sigma));
    for (let i = 0; i < k.length; i++) k[i] /= s;
    for (let y = 0; y < h; y++) {
      const o = y * w;
      for (let x = 0; x < w; x++) {
        let acc = 0;
        for (let i = -r; i <= r; i++) {
          let xx = x + i;
          xx = xx < 0 ? 0 : xx >= w ? w - 1 : xx;
          acc += src[o + xx] * k[i + r];
        }
        tmpB[o + x] = acc;
      }
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let acc = 0;
        for (let i = -r; i <= r; i++) {
          let yy = y + i;
          yy = yy < 0 ? 0 : yy >= h ? h - 1 : yy;
          acc += tmpB[yy * w + x] * k[i + r];
        }
        tmpA[y * w + x] = acc;
      }
    }
    return tmpA;
  }

  /** Unsharp mask na kanálu Uint8 (in place), sémantika jako PIL. */
  function unsharp(ch, w, h, sigma, amount, threshold, ws, small) {
    const f = ws.f;
    for (let i = 0; i < ch.length; i++) f[i] = ch[i];
    const blur = small ? gaussBlur(f, w, h, sigma, ws.a, ws.b) : boxBlur(f, w, h, sigma, ws.a, ws.b);
    for (let i = 0; i < ch.length; i++) {
      const d = f[i] - blur[i];
      if (d > threshold || d < -threshold) {
        let v = Math.round(f[i] + d * amount);
        ch[i] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
    }
  }

  // ---------- měření ----------
  /** Průměr kanálů v oblasti horních rohů (řádky 3–15 %, sloupce 2–18 % a 82–98 %). */
  function cornerMean(chs, N, leftOnly) {
    const y0 = Math.floor(0.03 * N), y1 = Math.floor(0.15 * N);
    const ranges = [[Math.floor(0.02 * N), Math.floor(0.18 * N)]];
    if (!leftOnly) ranges.push([Math.floor(0.82 * N), Math.floor(0.98 * N)]);
    const sum = [0, 0, 0];
    let n = 0;
    for (let y = y0; y < y1; y++) {
      for (const [x0, x1] of ranges) {
        for (let x = x0; x < x1; x++) {
          const i = y * N + x;
          sum[0] += chs[0][i]; sum[1] += chs[1][i]; sum[2] += chs[2][i];
          n++;
        }
      }
    }
    return sum.map((s) => s / n);
  }

  /** Maska (Uint8 ms×ms přes celou fotku) → výřez N×N Float32 0–1, bilineárně + Gauss. */
  function buildMask(mask8, ms, crop, N, sigma, ws) {
    const out = ws.f;
    for (let y = 0; y < N; y++) {
      const my = (crop.y + ((y + 0.5) / N) * crop.h) * ms - 0.5;
      let y0 = Math.floor(my), fy = my - y0;
      let y1 = y0 + 1;
      if (y0 < 0) { y0 = 0; fy = 0; } if (y1 > ms - 1) y1 = ms - 1; if (y0 > ms - 1) y0 = ms - 1;
      for (let x = 0; x < N; x++) {
        const mx = (crop.x + ((x + 0.5) / N) * crop.w) * ms - 0.5;
        let x0 = Math.floor(mx), fx = mx - x0;
        let x1 = x0 + 1;
        if (x0 < 0) { x0 = 0; fx = 0; } if (x1 > ms - 1) x1 = ms - 1; if (x0 > ms - 1) x0 = ms - 1;
        const a = mask8[y0 * ms + x0], b = mask8[y0 * ms + x1];
        const c = mask8[y1 * ms + x0], d = mask8[y1 * ms + x1];
        out[y * N + x] = ((a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy) / 255;
      }
    }
    return gaussBlur(out, N, N, sigma, ws.a, ws.b);
  }

  // ---------- hlavní funkce ----------
  /**
   * @param {Uint8ClampedArray|Uint8Array} rgba  vstup S×S
   * @param {number} S  strana vstupu
   * @param {number} N  strana výstupu (2048 pro export)
   * @param {object} o  {ev, white, gray, grayLevel, mask8 (Uint8 ms×ms), maskSize, maskCrop {x,y,w,h v 0–1}}
   * @param {function} progress  volitelně (0–1)
   */
  function processImage(rgba, S, N, o, progress) {
    progress = progress || (() => {});
    const ev = +o.ev || 0;
    const scaleR = N / 2048;

    // 1–2. zmenšení (Lanczos) + převod do lineárních hodnot
    const wts = S === N ? null : makeWeights(S, N);
    const tmp = S === N ? null : new Float32Array(S * N);
    const resized = [];
    for (let c = 0; c < 3; c++) {
      resized.push(resizeChannel(rgba, S, N, c, wts, tmp));
      progress(0.1 * (c + 1));
    }

    // 3. měření pozadí v lineárních hodnotách (LUT s krokem 1/16 úrovně)
    const Q = 16, LUTN = 255 * Q + 1;
    const linLut = new Float32Array(LUTN);
    for (let i = 0; i < LUTN; i++) linLut[i] = srgbToLin(i / (LUTN - 1));
    const idx = resized.map((ch) => {
      const I = new Uint16Array(ch.length);
      for (let i = 0; i < ch.length; i++) {
        let v = Math.round(ch[i] * Q);
        I[i] = v < 0 ? 0 : v >= LUTN ? LUTN - 1 : v;
      }
      return I;
    });
    resized.length = 0;
    const bgArr = [0, 1, 2].map((c) => {
      const L = { length: N * N };
      return new Proxy(L, { get: (t, k) => (k === 'length' ? N * N : linLut[idx[c][k]]) });
    });
    const bg = cornerMean(bgArr, N, false);
    const bgMean = (bg[0] + bg[1] + bg[2]) / 3;

    // 4. vyvážení bílé  5. expozice
    const gains = bg.map((b) => bgMean / Math.max(b, 1e-6));
    const e = Math.min(srgbToLin(0.93) / Math.max(bgMean, 1e-6), 2.0) * Math.pow(2, ev);

    // 5–6. per-kanál převodní tabulka: lin·zisk·e → sRGB → tónová křivka → 8 bit
    const R = new Uint8Array(N * N), G = new Uint8Array(N * N), B = new Uint8Array(N * N);
    const outs = [R, G, B];
    const tLut = new Uint8Array(LUTN);
    for (let c = 0; c < 3; c++) {
      const k = gains[c] * e;
      for (let i = 0; i < LUTN; i++) tLut[i] = Math.round(toneCurve(linToSrgb(linLut[i] * k)) * 255);
      const I = idx[c], out = outs[c];
      for (let i = 0; i < I.length; i++) out[i] = tLut[I[i]];
      idx[c] = null;
    }
    progress(0.45);

    // 7. odžloutnutí v HSV  8. sytost 0,95
    const white = !!o.white;
    for (let i = 0; i < R.length; i++) {
      let r = R[i], g = G[i], b = B[i];
      const max = r > g ? (r > b ? r : b) : g > b ? g : b;
      const min = r < g ? (r < b ? r : b) : g < b ? g : b;
      const d = max - min;
      let rf = r, gf = g, bf = b;
      if (d > 0) {
        let h;
        if (max === r) h = 60 * (((g - b) / d) % 6);
        else if (max === g) h = 60 * ((b - r) / d + 2);
        else h = 60 * ((r - g) / d + 4);
        if (h < 0) h += 360;
        let w = 1 - Math.abs(h - 50) / 30;
        if (w > 0) {
          if (!white) {
            const S8 = (d / max) * 255;
            w *= clamp01((90 - S8) / 25);
          }
          if (w > 0) {
            const k = 1 - w; // nová sytost = S × (1 − w), H a V beze změny
            rf = max - (max - r) * k;
            gf = max - (max - g) * k;
            bf = max - (max - b) * k;
          }
        }
      }
      const m = (rf + gf + bf) / 3;
      rf = m + 0.95 * (rf - m);
      gf = m + 0.95 * (gf - m);
      bf = m + 0.95 * (bf - m);
      R[i] = Math.round(rf); G[i] = Math.round(gf); B[i] = Math.round(bf);
    }
    progress(0.55);

    // 9. zřetelnost  10. ostrost
    const ws = { f: new Float32Array(N * N), a: new Float32Array(N * N), b: new Float32Array(N * N) };
    for (let c = 0; c < 3; c++) {
      unsharp(outs[c], N, N, 40 * scaleR, 0.18, 2, ws, false);
      progress(0.55 + 0.1 * (c + 1));
    }
    for (let c = 0; c < 3; c++) {
      unsharp(outs[c], N, N, Math.max(0.3, 1.2 * scaleR), 0.6, 3, ws, true);
      progress(0.85 + 0.04 * (c + 1));
    }

    // Šedé pozadí: výstup = m·A + (1−m)·A·k, k = Jas šedé / jas levého horního rohu
    let grayInfo = null;
    if (o.gray && o.mask8 && o.maskCrop) {
      const M = buildMask(o.mask8, o.maskSize, o.maskCrop, N, o.maskSigma || Math.max(0.6, 1.5 * scaleR), ws);
      const lt = cornerMean(outs, N, true);
      const bgL = (lt[0] + lt[1] + lt[2]) / 3;
      const k = (+o.grayLevel || 170) / Math.max(bgL, 1);
      for (let c = 0; c < 3; c++) {
        const ch = outs[c];
        for (let i = 0; i < ch.length; i++) {
          const m = M[i];
          const v = ch[i] * (m + (1 - m) * k);
          ch[i] = v > 255 ? 255 : Math.round(v);
        }
      }
      grayInfo = { bg: Math.round(bgL), k };
    }

    // výstup RGBA + statistiky
    const outRGBA = new Uint8ClampedArray(N * N * 4);
    let clipped = 0, chClipped = 0;
    for (let i = 0, p = 0; i < R.length; i++, p += 4) {
      const r = R[i], g = G[i], b = B[i];
      outRGBA[p] = r; outRGBA[p + 1] = g; outRGBA[p + 2] = b; outRGBA[p + 3] = 255;
      if (r === 255 && g === 255 && b === 255) clipped++;
      else if (r === 255 || g === 255 || b === 255) chClipped++;
    }
    const bgOut = cornerMean(outs, N, false);
    progress(1);
    return {
      rgba: outRGBA,
      stats: {
        bgIn: bg.map((v) => Math.round(linToSrgb(v) * 255)),
        bgOut: bgOut.map((v) => Math.round(v)),
        gains,
        exposure: e,
        clippedPct: (100 * clipped) / R.length, // přepal (všechny kanály 255)
        channelClipPct: (100 * (clipped + chClipped)) / R.length, // aspoň jeden kanál 255
        gray: grayInfo,
      },
    };
  }

  const api = { processImage, toneCurve, srgbToLin, linToSrgb, cornerMean };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Pipeline = api;
})(typeof self !== 'undefined' ? self : this);
