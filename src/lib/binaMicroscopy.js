// Bina 0.4 Microscopy in JavaScript (onnxruntime-web / onnxruntime-node).
// Vendored unchanged from https://huggingface.co/Reza2kn/Bina-0.4-Microscopy-ONNX (MIT-free
// reference code; the model weights are CC BY-NC 4.0 and self-hosted in /public/bina).
// The same pipeline as microscopy.py: two line detectors, router, reading order,
// a CTC line reader and duplicate clean-up. Works in browsers (WASM or WebGPU) and in Node.
//
//   import * as ort from "onnxruntime-web";
//   import { Microscopy } from "./microscopy.js";
//   const ocr = await Microscopy.create(ort, { base: "https://huggingface.co/Reza2kn/Bina-0.4-Microscopy-ONNX/resolve/main/" });
//   const result = await ocr.run(imageData);   // {width, height, data: RGBA bytes}, e.g. from canvas.getImageData
//   console.log(result.text);

// ------------------------------------------------------------------ resize (OpenCV-compatible)
function axisTaps(sn, dn, area, areaOk) {
  const scale = sn / dn, inv = dn / sn, out = [];
  for (let d = 0; d < dn; d++) {
    const taps = [];
    if (area && areaOk) {
      const fsx1 = d * scale, fsx2 = fsx1 + scale, cell = Math.min(scale, sn - fsx1);
      const sx2 = Math.min(Math.floor(fsx2), sn);
      const sx1 = Math.min(Math.ceil(fsx1), sx2);
      if (sx1 - fsx1 > 1e-3) taps.push([sx1 - 1, (sx1 - fsx1) / cell]);
      for (let k = sx1; k < sx2; k++) taps.push([k, 1 / cell]);
      if (fsx2 - sx2 > 1e-3 && sx2 < sn) taps.push([sx2, Math.min(fsx2 - sx2, 1, cell) / cell]);
    } else {
      let s, f;
      if (area) {
        s = Math.floor(d * scale);
        f = (d + 1) - (s + 1) * inv;
        f = f <= 0 ? 0 : f - Math.floor(f);
      } else {
        const fx = (d + 0.5) * scale - 0.5;
        s = Math.floor(fx); f = fx - s;
      }
      if (s < 0) { s = 0; f = 0; }
      if (s >= sn - 1) { s = sn - 1; f = 0; }
      taps.push([s, 1 - f]);
      if (f > 0) taps.push([s + 1, f]);
    }
    out.push(taps);
  }
  return out;
}

const roundEven = (v) => { const r = Math.round(v); return (Math.abs(v % 1) === 0.5 && r % 2 !== 0) ? r - 1 : r; };

function flatTaps(taps) {
  const start = new Int32Array(taps.length + 1);
  let n = 0;
  taps.forEach((t, i) => { start[i] = n; n += t.length; });
  start[taps.length] = n;
  const idx = new Int32Array(n), w = new Float64Array(n);
  let k = 0;
  for (const t of taps) for (const [s, v] of t) { idx[k] = s; w[k] = v; k++; }
  return { start, idx, w };
}

function resize(src, sw, sh, c, dw, dh, area) {
  const areaOk = sw >= dw && sh >= dh;
  const tx = flatTaps(axisTaps(sw, dw, area, areaOk)), ty = flatTaps(axisTaps(sh, dh, area, areaOk));
  const tmp = new Float32Array(sh * dw * c);
  for (let y = 0; y < sh; y++) {
    const row = y * sw, orow = y * dw;
    for (let x = 0; x < dw; x++) {
      const a = tx.start[x], b = tx.start[x + 1];
      if (c === 3) {
        let r = 0, g = 0, bl = 0;
        for (let k = a; k < b; k++) { const o = (row + tx.idx[k]) * 3, wt = tx.w[k]; r += wt * src[o]; g += wt * src[o + 1]; bl += wt * src[o + 2]; }
        const o = (orow + x) * 3; tmp[o] = r; tmp[o + 1] = g; tmp[o + 2] = bl;
      } else {
        let acc = 0;
        for (let k = a; k < b; k++) acc += tx.w[k] * src[row + tx.idx[k]];
        tmp[orow + x] = acc;
      }
    }
  }
  const out = new Uint8Array(dh * dw * c), rowLen = dw * c, acc = new Float64Array(rowLen);
  for (let y = 0; y < dh; y++) {
    acc.fill(0);
    for (let k = ty.start[y]; k < ty.start[y + 1]; k++) {
      const wt = ty.w[k], base = ty.idx[k] * rowLen;
      for (let i = 0; i < rowLen; i++) acc[i] += wt * tmp[base + i];
    }
    const o = y * rowLen;
    for (let i = 0; i < rowLen; i++) out[o + i] = Math.max(0, Math.min(255, roundEven(Math.fround(acc[i]))));
  }
  return out;
}

// ------------------------------------------------------------------ geometry
function hull(pts) {
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const p = pts.filter((q, i) => i === 0 || q[0] !== pts[i - 1][0] || q[1] !== pts[i - 1][1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  // Andrew's monotone chain: lower and upper chains built separately
  const lo = [], up = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}

function minAreaRect(pts) {
  const h = hull(pts);
  if (h.length === 1) return [h[0][0], h[0][1], 0, 0, [1, 0]];
  let best = null;
  for (let i = 0; i < h.length; i++) {
    const a = h[i], b = h[(i + 1) % h.length];
    const dx = b[0] - a[0], dy = b[1] - a[1], n = Math.hypot(dx, dy);
    if (n === 0) continue;
    const u = [dx / n, dy / n], v = [-u[1], u[0]];
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const q of h) {
      const pu = q[0] * u[0] + q[1] * u[1], pv = q[0] * v[0] + q[1] * v[1];
      if (pu < u0) u0 = pu; if (pu > u1) u1 = pu; if (pv < v0) v0 = pv; if (pv > v1) v1 = pv;
    }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best[0] - 1e-9) {
      const cu = (u0 + u1) / 2, cv = (v0 + v1) / 2;
      best = [area, cu * u[0] + cv * v[0], cu * u[1] + cv * v[1], u1 - u0, v1 - v0, u];
    }
  }
  return best.slice(1);
}

const median = (v) => { const s = [...v].sort((a, b) => a - b), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
const cmpTuple = (a, b) => a[0] - b[0] || a[1] - b[1];

function order(boxes, colg = 0.4, rowt = 0.55) {
  const cut = (bs) => {
    if (bs.length <= 1) return bs;
    const H = median(bs.map((b) => b[3] - b[1]));
    const ivs = bs.map((b) => [b[0], b[2]]).sort(cmpTuple);
    const merged = [[...ivs[0]]];
    for (const [a, b] of ivs.slice(1)) {
      const last = merged[merged.length - 1];
      if (a <= last[1] + colg * H) last[1] = Math.max(last[1], b); else merged.push([a, b]);
    }
    if (merged.length > 1) {
      const out = [];
      for (const [a, b] of merged.sort((x, y) => y[0] - x[0])) out.push(...cut(bs.filter((q) => q[0] >= a - 1 && q[2] <= b + 1)));
      return out;
    }
    const rows = [];
    for (const b of [...bs].sort((p, q) => (p[1] + p[3]) / 2 - (q[1] + q[3]) / 2)) {
      const c = (b[1] + b[3]) / 2, r = rows[rows.length - 1];
      if (r && c - r.c < rowt * H) { r.b.push(b); r.c = r.b.reduce((s, q) => s + (q[1] + q[3]) / 2, 0) / r.b.length; }
      else rows.push({ c, b: [b] });
    }
    return rows.flatMap((r) => r.b.sort((p, q) => q[2] - p[2]));
  };
  return boxes.length ? cut(boxes) : [];
}

// ------------------------------------------------------------------ line crops
function percentiles(vals) {
  const hist = new Array(256).fill(0);
  for (const v of vals) hist[v]++;
  const cum = []; let s = 0;
  for (let i = 0; i < 256; i++) { s += hist[i]; cum.push(s); }
  const n = vals.length;
  const ss = (t) => { let k = 0; while (k < 256 && cum[k] <= t) k++; return k; };
  return [0.02, 0.5, 0.98].map((q) => {
    const x = q * (n - 1), i = Math.floor(x), g = x - i;
    const lo = ss(i), hi = ss(Math.min(i + 1, n - 1));
    return lo + g * (hi - lo);
  });
}

function isDarkLine(g, b) {
  const x0 = Math.max(0, Math.trunc(b[0])), y0 = Math.max(0, Math.trunc(b[1]));
  const x1 = Math.min(g.w, Math.trunc(b[2]) + 1), y1 = Math.min(g.h, Math.trunc(b[3]) + 1);
  if (x1 <= x0 || y1 <= y0) return false;
  const v = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) v.push(g.px[y * g.w + x]);
  const [lo, med, hi] = percentiles(v);
  return hi - med > 2 * (med - lo) + 8;
}

function cropLine64(g, b) {
  const height = b[3] - b[1];
  const ix0 = Math.floor(b[0] - 0.3 * height), ix1 = Math.ceil(b[2] + 0.3 * height);
  const iy0 = Math.floor(b[1] - 0.2 * height), iy1 = Math.ceil(b[3] + 0.2 * height);
  const cw = ix1 - ix0, ch = iy1 - iy0, dark = isDarkLine(g, b);
  const canvas = new Uint8Array(cw * ch).fill(dark ? 0 : 255);
  const sx0 = Math.max(0, ix0), sy0 = Math.max(0, iy0), sx1 = Math.min(g.w, ix1), sy1 = Math.min(g.h, iy1);
  if (sx1 > sx0 && sy1 > sy0) for (let y = sy0; y < sy1; y++) canvas.set(g.px.subarray(y * g.w + sx0, y * g.w + sx1), (y - iy0) * cw + (sx0 - ix0));
  const width = Math.max(1, roundEven(cw * 64 / ch));
  const r = resize(canvas, cw, ch, 1, width, 64, ch > 64);
  const f = new Float32Array(r.length);
  for (let i = 0; i < r.length; i++) { const v = r[i] / 255; f[i] = dark ? v : 1 - v; }
  return { data: f, width };
}

// ------------------------------------------------------------------ right-to-left text
const MIRROR_A = "()[]{}<>«»‹›", MIRROR_B = ")(][}{><»«›‹";
function makeFlip(table) {
  const kind = (c) => (table[c] ? table[c][0] : "N"), mark = (c) => (table[c] ? table[c][1] : false);
  const mirror = (cl) => { const cs = [...cl], i = MIRROR_A.indexOf(cs[0]); if (i >= 0) cs[0] = [...MIRROR_B][i]; return cs.join(""); };
  return (text) => {
    const chars = [...text];
    if (!chars.some((c) => kind(c) === "R")) return text;
    const cls = [];
    for (const c of chars) { if (mark(c) && cls.length) cls[cls.length - 1] += c; else cls.push(c); }
    const kinds = cls.map((c) => kind([...c][0]));
    const spans = []; let start = null, last = 0;
    for (let i = 0; i <= kinds.length; i++) {
      const k = i < kinds.length ? kinds[i] : "#";
      if (k === "L") { if (start === null) start = i; last = i; }
      else if (k === "R" || k === "#") { if (start !== null) spans.push([start, last + 1]); start = null; }
    }
    spans.push([cls.length, cls.length]);
    const units = []; let i = 0;
    for (const [a, b] of spans) { for (let j = i; j < a; j++) units.push(mirror(cls[j])); if (a < b) units.push(cls.slice(a, b).join("")); i = b; }
    return units.reverse().join("");
  };
}

// ------------------------------------------------------------------ fuzzy duplicate check
function lcs(a, b) {
  let prev = new Uint16Array(b.length + 1);
  for (const x of a) {
    const cur = new Uint16Array(b.length + 1);
    for (let j = 0; j < b.length; j++) cur[j + 1] = x === b[j] ? prev[j] + 1 : Math.max(prev[j + 1], cur[j]);
    prev = cur;
  }
  return prev[b.length];
}
function partialRatio(a, b) {
  let s = [...a], l = [...b];
  if (s.length > l.length) [s, l] = [l, s];
  if (!s.length) return l.length ? 0 : 100;
  const ratio = (w) => 200 * lcs(s, w) / (s.length + w.length), n = s.length;
  let best = 0;
  for (let k = 1; k < n; k++) best = Math.max(best, ratio(l.slice(0, k)), ratio(l.slice(l.length - k)));
  for (let st = 0; st <= l.length - n && best < 100; st++) best = Math.max(best, ratio(l.slice(st, st + n)));
  return best;
}

function clean(lines) {
  if (!lines.length) return lines;
  // reference line height: median weighted by text length, so a few specks read as 1-2 characters
  // cannot drag it down (on a one-line image they would otherwise outnumber the real line)
  const hw = lines.map((l) => [l.box[3] - l.box[1], Math.max(1, [...l.text.replaceAll(" ", "")].length)]).sort((a, b) => a[0] - b[0]);
  const total = hw.reduce((t, x) => t + x[1], 0);
  let acc = 0, med = hw[hw.length - 1][0];
  for (const [h, w] of hw) { acc += w; if (acc >= total / 2) { med = h; break; } }
  lines = lines.filter((l) => l.box[3] - l.box[1] >= 0.4 * med);
  const ios = (a, b) => {
    const iw = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), ih = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
    return iw <= 0 || ih <= 0 ? 0 : iw * ih / Math.max(1e-6, Math.min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1])));
  };
  const ns = lines.map((l) => l.text.replaceAll(" ", "")), lens = lines.map((l) => [...l.text].length), drop = new Array(lines.length).fill(false);
  for (let i = 0; i < lines.length; i++) for (let j = 0; j < lines.length; j++) {
    if (i === j || drop[j] || lens[i] > lens[j] || (lens[i] === lens[j] && i > j)) continue;
    if (ios(lines[i].box, lines[j].box) > 0.5 && partialRatio(ns[i], ns[j]) >= 80) { drop[i] = true; break; }
  }
  return lines.filter((_, i) => !drop[i]);
}

// ------------------------------------------------------------------ pipeline
export class Microscopy {
  /**
   * ort: the onnxruntime-web (or onnxruntime-node) module.
   * base: URL or directory holding the model files.
   * single: main detector only (faster, weaker on tables).
   * reader: reader file (reader.onnx, reader.fp16.onnx or reader.int8.onnx).
   * executionProviders: e.g. ["webgpu", "wasm"] in browsers, ["cpu"] in Node.
   * load: optional async (name) => Uint8Array, to read files yourself (e.g. from disk or a cache).
   */
  static async create(ort, { base = "", single = false, reader = "reader.onnx", executionProviders, load } = {}) {
    const get = load || (async (name) => new Uint8Array(await (await fetch(base + name)).arrayBuffer()));
    const opts = executionProviders ? { executionProviders } : {};
    const json = async (name) => JSON.parse(new TextDecoder().decode(await get(name)));
    const self = new Microscopy();
    self.ort = ort;
    self.alpha = (await json("vocab.json")).chars;
    self.flip = makeFlip(await json("vocab_bidi.json"));
    self.reader = await ort.InferenceSession.create(await get(reader), opts);
    const specs = [["det_main.onnx", 0.3, 1.6]];
    if (!single) specs.push(["det_print.onnx", 0.2, 1.9]);
    // the detectors are tiny; WASM is usually as fast as WebGPU for them and avoids per-size shader compiles
    const detOpts = executionProviders && executionProviders.includes("webgpu") ? { executionProviders: ["wasm"] } : opts;
    self.dets = [];
    for (const [file, thr, hf] of specs) self.dets.push({ file, thr, hf, sess: await ort.InferenceSession.create(await get(file), detOpts) });
    return self;
  }

  async lines(det, rgb, ow, oh, longSide = 1024, wf = 0.6) {
    const sc = Math.min(1, longSide / Math.max(ow, oh));
    const h = Math.max(32, roundEven(oh * sc / 32) * 32), w = Math.max(32, roundEven(ow * sc / 32) * 32);
    const small = resize(rgb, ow, oh, 3, w, h, true);
    const x = new Float32Array(3 * h * w);
    for (let i = 0; i < h * w; i++) for (let c = 0; c < 3; c++) x[c * h * w + i] = small[i * 3 + c] / 127.5 - 1;
    const out = await det.sess.run({ x: new this.ort.Tensor("float32", x, [1, 3, h, w]) });
    const prob = out.prob, [, , ph, pw] = prob.dims, p = prob.data;
    const lab = new Int32Array(ph * pw), fx = ow / pw, fy = oh / ph, boxes = [], thr = det.thr;
    const stack = new Int32Array(ph * pw), rowMin = new Int32Array(ph), rowMax = new Int32Array(ph);
    let next = 0;
    for (let y0 = 0; y0 < ph; y0++) for (let x0 = 0; x0 < pw; x0++) {
      const k0 = y0 * pw + x0;
      if (lab[k0] || !(p[k0] > thr)) continue;
      next++; lab[k0] = next;
      let sp = 0, count = 0, ylo = y0, yhi = y0;
      stack[sp++] = k0; rowMin[y0] = x0; rowMax[y0] = x0;
      while (sp) {
        const k = stack[--sp], x = k % pw, y = (k - x) / pw;
        count++;
        if (y < ylo) { for (let r = y; r < ylo; r++) { rowMin[r] = pw; rowMax[r] = -1; } ylo = y; }
        if (y > yhi) { for (let r = yhi + 1; r <= y; r++) { rowMin[r] = pw; rowMax[r] = -1; } yhi = y; }
        if (x < rowMin[y]) rowMin[y] = x;
        if (x > rowMax[y]) rowMax[y] = x;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= ph) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= pw) continue;
            const kk = ny * pw + nx;
            if (!lab[kk] && p[kk] > thr) { lab[kk] = next; stack[sp++] = kk; }
          }
        }
      }
      // the convex hull of a component equals the hull of its leftmost and rightmost pixel in every row
      const pts = [];
      for (let r = ylo; r <= yhi; r++) if (rowMax[r] >= 0) { pts.push([rowMin[r], r]); if (rowMax[r] !== rowMin[r]) pts.push([rowMax[r], r]); }
      if (count < 4) continue;
      const [cx, cy, l1, l2, u] = minAreaRect(pts);
      const dev = Math.atan2(Math.abs(u[1]), Math.abs(u[0])) * 180 / Math.PI;
      const [kh, kw] = dev >= 45 ? [l1, l2] : [l2, l1];
      const lh = kh * det.hf, W = kw + wf * lh;
      const b = [Math.max(0, (cx - W / 2) * fx), Math.max(0, (cy - lh / 2) * fy), Math.min(ow, (cx + W / 2) * fx), Math.min(oh, (cy + lh / 2) * fy)];
      if (b[2] - b[0] >= 2 && b[3] - b[1] >= 2) boxes.push(b);
    }
    return boxes;
  }

  async read(g, boxes, batch = 32) {
    const crops = boxes.map((b) => cropLine64(g, b)), res = new Array(crops.length);
    const idx = crops.map((_, i) => i).sort((a, b) => crops[a].width - crops[b].width);
    for (let k = 0; k < idx.length; k += batch) {
      const ids = idx.slice(k, k + batch), n = ids.length;
      const P = Math.ceil(Math.max(...ids.map((i) => crops[i].width)) / 8) * 8;
      const x = new Float32Array(n * 64 * P);
      ids.forEach((i, j) => { const { data, width } = crops[i]; for (let y = 0; y < 64; y++) x.set(data.subarray(y * width, (y + 1) * width), j * 64 * P + y * P); });
      const ws = BigInt64Array.from(ids.map((i) => BigInt(crops[i].width)));
      const out = await this.reader.run({ x: new this.ort.Tensor("float32", x, [n, 1, 64, P]), widths: new this.ort.Tensor("int64", ws, [n]) });
      const lp = out.logprobs, [, T, C] = lp.dims, d = lp.data;
      ids.forEach((i, j) => {
        const len = Math.min(T, (crops[i].width + 3) >> 2);
        let text = "", sum = 0, cnt = 0, prev = -1;
        for (let t = 0; t < len; t++) {
          let bi = 0, bv = -Infinity;
          const o = (j * T + t) * C;
          for (let c = 0; c < C; c++) { const v = d[o + c]; if (v > bv) { bv = v; bi = c; } }
          if (bi !== 0 && bi !== prev) { text += this.alpha[bi - 1]; sum += Math.exp(bv); cnt++; }
          prev = bi;
        }
        res[i] = [this.flip(text), cnt ? sum / cnt : 0];
      });
    }
    return res;
  }

  /** image: {width, height, data} with RGBA (canvas ImageData) or RGB bytes.
   *  options.single: use only the main detector for this page (about 2x faster; fine unless the page has tables). */
  async run(image, { single = false } = {}) {
    const { width: ow, height: oh, data } = image, ch = data.length / (ow * oh);
    const rgb = new Uint8Array(ow * oh * 3), px = new Uint8Array(ow * oh);
    for (let i = 0; i < ow * oh; i++) {
      const r = data[i * ch], g = data[i * ch + 1], b = data[i * ch + 2];
      rgb[i * 3] = r; rgb[i * 3 + 1] = g; rgb[i * 3 + 2] = b;
      px[i] = (r * 19595 + g * 38470 + b * 7471 + 0x8000) >>> 16;   // PIL "L"
    }
    const gray = { w: ow, h: oh, px };
    const outs = [];
    for (const det of single ? this.dets.slice(0, 1) : this.dets) {
      const boxes = order(await this.lines(det, rgb, ow, oh));
      const reads = boxes.length ? await this.read(gray, boxes) : [];
      const lines = [];
      boxes.forEach((b, i) => {
        const [t, c] = reads[i];
        if (t.trim() && c >= 0.5) lines.push({ box: b.map((v) => Math.round(v * 10) / 10), text: t, confidence: Math.round(c * 1e4) / 1e4 });
      });
      outs.push({ lines: clean(lines), detector: det.file });
    }
    const score = (r) => r.lines.reduce((s, l) => s + (l.confidence >= 0.8 ? [...l.text].length * l.confidence : 0), 0);
    let best = outs[0];
    for (const r of outs.slice(1)) if (score(r) > score(best)) best = r;
    return { text: best.lines.map((l) => l.text).join("\n"), lines: best.lines, detector: best.detector };
  }
}
