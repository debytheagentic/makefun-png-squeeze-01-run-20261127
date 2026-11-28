// Re-compress a PNG's IDAT with the local deflate encoder, keeping the result only if it is smaller and decodes exactly.
import { inflateSync } from 'node:zlib';
import { decodePng, pngOf } from './png.mjs';
import { tokenize } from './lz77.mjs';
import { emitBlocks } from './emitmulti.mjs';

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
function adler32(d) {
  let a = 1, b = 0;
  for (let i = 0; i < d.length; i++) { a += d[i]; if (a >= 65521) a -= 65521; b += a; if (b >= 65521) b -= 65521; }
  return ((b << 16) | a) >>> 0;
}

function zlibWrap(raw, plain) {
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(raw, 2);
  const sum = adler32(plain);
  out[out.length - 4] = (sum >>> 24) & 255;
  out[out.length - 3] = (sum >>> 16) & 255;
  out[out.length - 2] = (sum >>> 8) & 255;
  out[out.length - 1] = sum & 255;
  return out;
}

function settingsFor(n) {
  if (n <= 15000) return [[32768, 393216], [32768, 262144]];
  if (n <= 30000) return [[32768, 262144], [16384, 262144], [8192, 262144]];
  if (n <= 60000) return [[16384, 262144], [8192, 262144]];
  return [[8192, 262144]];
}

export function bestPng(png, rgba, width, height) {
  let best = png;
  const parts = chunksOf(png);
  const idats = parts.filter((c) => c[0] === 'IDAT').map((c) => c[1]);
  if (!idats.length) return png;
  const stream = inflateSync(Buffer.concat(idats.map((b) => Buffer.from(b))));
  const data = new Uint8Array(stream);
  const rebuilt = (idat) => {
    const chunks = [];
    let wrote = false;
    for (const [type, data2] of parts) {
      if (type === 'IDAT') {
        if (!wrote) { chunks.push(['IDAT', idat]); wrote = true; }
        continue;
      }
      chunks.push([type, data2]);
    }
    return pngOf(chunks);
  };
  const grid = settingsFor(png.length);
  for (const [chain, block] of grid) {
    const out = zlibWrap(emitBlocks(tokenize(data, { maxChain: chain }), block), data);
    if (out.length + 12 >= (best === png ? idats.reduce((a, b) => a + b.length, 0) + 12 * idats.length : Infinity)) continue;
    const candidate = rebuilt(out);
    if (candidate.length >= best.length) continue;
    const back = decodePng(candidate, { width, height });
    if (!back.ok) continue;
    let same = back.rgba.length === rgba.length;
    if (same) for (let i = 0; i < rgba.length; i++) if (back.rgba[i] !== rgba[i]) { same = false; break; }
    if (same) { best = candidate; if (png.length > 15000) break; }
  }
  return best;
}
