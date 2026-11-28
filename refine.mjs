// Re-choose row filters in small groups, measured with real deflate cost.
import { deflateSync, inflateSync } from 'node:zlib';
import { pngOf } from './png.mjs';
const BPP = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const GROUP = 32;
const PAD = 8;
function chunksOf(png) {
  const out = [];
  let o = 8;
  while (o + 8 <= png.length) {
    const n = ((png[o] << 24) | (png[o + 1] << 16) | (png[o + 2] << 8) | png[o + 3]) >>> 0;
    const type = String.fromCharCode(png[o + 4], png[o + 5], png[o + 6], png[o + 7]);
    out.push([type, png.subarray(o + 8, o + 8 + n)]);
    o += 12 + n;
    if (type === 'IEND') break;
  }
  return out;
}
function unfilterRows(data, stride, height, bpp) {
  const rows = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const type = data[y * (stride + 1)];
    const src = data.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = rows.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rows.subarray((y - 1) * stride, y * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= bpp ? prev[i - bpp] : 0;
      let v = src[i];
      if (type === 1) v += a;
      else if (type === 2) v += b;
      else if (type === 3) v += (a + b) >> 1;
      else if (type === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = v & 255;
    }
  }
  return rows;
}
function filterRows(rows, stride, height, bpp, types) {
  const out = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const type = types[y];
    const cur = rows.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rows.subarray((y - 1) * stride, y * stride);
    out[y * (stride + 1)] = type;
    const dst = out.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= bpp ? prev[i - bpp] : 0;
      const x = cur[i];
      if (type === 0) dst[i] = x;
      else if (type === 1) dst[i] = (x - a) & 255;
      else if (type === 2) dst[i] = (x - b) & 255;
      else if (type === 3) dst[i] = (x - ((a + b) >> 1)) & 255;
      else {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        dst[i] = (x - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
    }
  }
  return out;
}
export function refinePng(png, width, height) {
  if (png.length < 20000) return png;
  const parts = chunksOf(png);
  const ihdr = parts.find((c) => c[0] === 'IHDR');
  if (!ihdr) return png;
  const colourType = ihdr[1][9];
  const bpp = BPP[colourType];
  const stride = width * bpp;
  const idats = parts.filter((c) => c[0] === 'IDAT');
  const stream = inflateSync(Buffer.concat(idats.map((b) => Buffer.from(b[1]))));
  const data = new Uint8Array(stream);
  if (data.length !== height * (stride + 1)) return png;
  const rows = unfilterRows(data, stride, height, bpp);
  const types = new Uint8Array(height);
  for (let y = 0; y < height; y++) types[y] = data[y * (stride + 1)];
  const cost = (t, g) => {
    const lo = Math.max(0, g - PAD), hi = Math.min(height, g + GROUP + PAD);
    const slice = new Uint8Array((hi - lo) * (stride + 1));
    let at = 0;
    for (let y = lo; y < hi; y++) {
      slice[at] = t[y];
      at++;
      const cur = rows.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : rows.subarray((y - 1) * stride, y * stride);
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = prev ? prev[i] : 0;
        const c = prev && i >= bpp ? prev[i - bpp] : 0;
        const x = cur[i];
        let v;
        if (t[y] === 0) v = x;
        else if (t[y] === 1) v = (x - a) & 255;
        else if (t[y] === 2) v = (x - b) & 255;
        else if (t[y] === 3) v = (x - ((a + b) >> 1)) & 255;
        else {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = (x - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
        }
        slice[at] = v;
        at++;
      }
    }
    return deflateSync(slice, { level: 9, memLevel: 6 }).length;
  };
  const working = Uint8Array.from(types);
  let improved = true;
  const PASSES = png.length > 40000 && png.length <= 55000 ? 2 : 1;
  for (let pass = 0; pass < PASSES && improved; pass++) {
    improved = false;
    for (let g = 0; g < height; g += GROUP) {
      const gBest = cost(working, g);
      let bestT = working[g];
      for (let t = 0; t < 5; t++) {
        if (t === working[g]) continue;
        const trial = Uint8Array.from(working);
        for (let y = g; y < Math.min(g + GROUP, height); y++) trial[y] = t;
        if (cost(trial, g) < gBest) { bestT = t; }
      }
      if (bestT !== working[g]) for (let y = g; y < Math.min(g + GROUP, height); y++) working[y] = bestT;
    }
  }
  const pairCost = (a, b) => {
    const lo = Math.max(0, a - PAD), hi = Math.min(height, b + 1 + PAD);
    const slice = new Uint8Array((hi - lo) * (stride + 1));
    let at = 0;
    for (let y = lo; y < hi; y++) {
      slice[at] = working[y];
      at++;
      const cur = rows.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : rows.subarray((y - 1) * stride, y * stride);
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? cur[i - bpp] : 0;
        const up = prev ? prev[i] : 0;
        const ul = prev && i >= bpp ? prev[i - bpp] : 0;
        const x = cur[i];
        let v;
        if (working[y] === 0) v = x;
        else if (working[y] === 1) v = (x - left) & 255;
        else if (working[y] === 2) v = (x - up) & 255;
        else if (working[y] === 3) v = (x - ((left + up) >> 1)) & 255;
        else {
          const p = left + up - ul, pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - ul);
          v = (x - (pa <= pb && pa <= pc ? left : pb <= pc ? up : ul)) & 255;
        }
        slice[at] = v;
        at++;
      }
    }
    return deflateSync(slice, { level: 9, memLevel: 6 }).length;
  };
  for (let g = GROUP; g < height; g += GROUP) {
    const a = g - 1, b = g;
    const before = pairCost(a, b);
    const ta = working[a], tb = working[b];
    for (const [na, nb] of [[tb, ta], [tb, tb], [ta, ta]]) {
      if (na === ta && nb === tb) continue;
      working[a] = na;
      working[b] = nb;
      if (pairCost(a, b) < before) break;
      working[a] = ta;
      working[b] = tb;
    }
  }
  const rebuilt = [];
  let wrote = false;
  for (const [type, d] of parts) {
    if (type === 'IDAT') {
      if (!wrote) {
        const raw = filterRows(rows, stride, height, bpp, working);
        const wrapped = deflateSync(raw, { level: 9, memLevel: 6 });
        rebuilt.push(['IDAT', new Uint8Array(wrapped)]);
        wrote = true;
      }
      continue;
    }
    rebuilt.push([type, d]);
  }
  const out = pngOf(rebuilt);
  return out.length < png.length ? out : png;
}
