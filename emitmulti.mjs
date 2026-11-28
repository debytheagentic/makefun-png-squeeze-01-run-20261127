// Multi-block dynamic deflate: one bit writer, per-block huffman tables.
import { lengths, canonical } from './huffman.mjs';

const LB = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LE = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DB = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DE = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
const CLORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
const lenSymbol = (L) => { for (let i = 28; i >= 0; i--) if (L >= LB[i]) return i; return 0; };
const distSymbol = (D) => { for (let i = 29; i >= 0; i--) if (D >= DB[i]) return i; return 0; };

class Bits {
  constructor() { this.out = []; this.acc = 0; this.n = 0; }
  put(v, n) {
    for (let i = 0; i < n; i++) {
      this.acc |= ((v >> i) & 1) << this.n;
      if (++this.n === 8) { this.out.push(this.acc); this.acc = 0; this.n = 0; }
    }
  }
  code(v, n) {
    let r = 0;
    for (let i = 0; i < n; i++) r |= ((v >> i) & 1) << (n - 1 - i);
    this.put(r, n);
  }
  align() {
    if (this.n > 0) { this.out.push(this.acc); this.acc = 0; this.n = 0; }
  }
  raw(bytes) {
    this.align();
    for (let i = 0; i < bytes.length; i++) this.out.push(bytes[i]);
  }
  done() {
    if (this.n > 0) { this.out.push(this.acc); this.acc = 0; this.n = 0; }
    return Uint8Array.from(this.out);
  }
}

function freqsOf(tokens) {
  const lf = new Uint32Array(286), df = new Uint32Array(30);
  for (const t of tokens) {
    if (typeof t === 'number') lf[t]++;
    else { lf[257 + lenSymbol(t.len)]++; df[distSymbol(t.dist)]++; }
  }
  if (!lf[256]) lf[256] = 1;
  return { lf, df };
}

function rle(litLens, distLens, hlit, hdist) {
  const lens = [];
  for (let i = 0; i < hlit; i++) lens.push(litLens[i]);
  for (let i = 0; i < hdist; i++) lens.push(distLens[i]);
  const seq = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    let run = 1;
    while (i + run < lens.length && lens[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) { const n = Math.min(left, 138); seq.push({ sym: 18, extra: n - 11, bits: 7 }); left -= n; }
      while (left >= 3) { const n = Math.min(left, 10); seq.push({ sym: 17, extra: n - 3, bits: 3 }); left -= n; }
      while (left-- > 0) seq.push({ sym: 0, extra: 0, bits: 0 });
    } else {
      seq.push({ sym: v, extra: 0, bits: 0 });
      let left = run - 1;
      while (left >= 3) { const n = Math.min(left, 6); seq.push({ sym: 16, extra: n - 3, bits: 2 }); left -= n; }
      while (left-- > 0) seq.push({ sym: v, extra: 0, bits: 0 });
    }
    i += run;
  }
  return seq;
}

function header(bits, tokens, final) {
  const { lf, df } = freqsOf(tokens);
  const litLens = lengths(lf, 15);
  let distLens = lengths(df, 15);
  let hlit = 257;
  for (let i = 285; i >= 257; i--) if (litLens[i]) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) if (distLens[i]) { hdist = i + 1; break; }
  if (hdist === 1 && !distLens[0]) { distLens = Uint8Array.from(distLens); distLens[0] = 1; distLens[1] = 1; hdist = 2; }
  const seq = rle(litLens, distLens, hlit, hdist);
  const cf = new Uint32Array(19);
  for (const s of seq) cf[s.sym]++;
  const clLens = lengths(cf, 7), clCodes = canonical(clLens);
  let ncl = 19;
  while (ncl > 4 && !clLens[CLORDER[ncl - 1]]) ncl--;
  bits.put(final ? 1 : 0, 1); bits.put(2, 2);
  bits.put(hlit - 257, 5); bits.put(hdist - 1, 5); bits.put(ncl - 4, 4);
  for (let i = 0; i < ncl; i++) bits.put(clLens[CLORDER[i]], 3);
  for (const s of seq) { bits.code(clCodes[s.sym], clLens[s.sym]); if (s.bits) bits.put(s.extra, s.bits); }
  return { litLens, distLens, litCodes: canonical(litLens), distCodes: canonical(distLens) };
}

function writeBlock(bits, tokens, final) {
  const { litLens, distLens, litCodes, distCodes } = header(bits, tokens, final);
  for (const t of tokens) {
    if (typeof t === 'number') { bits.code(litCodes[t], litLens[t]); continue; }
    const ls = lenSymbol(t.len);
    bits.code(litCodes[257 + ls], litLens[257 + ls]);
    if (LE[ls]) bits.put(t.len - LB[ls], LE[ls]);
    const ds = distSymbol(t.dist);
    bits.code(distCodes[ds], distLens[ds]);
    if (DE[ds]) bits.put(t.dist - DB[ds], DE[ds]);
  }
  bits.code(litCodes[256], litLens[256]);
}

const rawLenOf = (block) => block.reduce((a, t) => a + (typeof t === 'number' ? 1 : t.len), 0);

export function emitBlocks(tokens, blockBytes = 262144, source = null) {
  const blocks = [];
  let cur = [], used = 0;
  for (const t of tokens) {
    cur.push(t);
    used += typeof t === 'number' ? 1 : t.len;
    if (used >= blockBytes) { blocks.push(cur); cur = []; used = 0; }
  }
  if (cur.length) blocks.push(cur);
  if (!blocks.length) blocks.push([]);
  const bits = new Bits();
  let offset = 0;
  for (let b = 0; b < blocks.length; b++) {
    const last = b === blocks.length - 1;
    const rawLen = rawLenOf(blocks[b]);
    let store = false;
    if (source && rawLen <= 65535) {
      const scratch = new Bits();
      writeBlock(scratch, blocks[b], last);
      const dynamicBytes = scratch.out.length + (scratch.n > 0 ? 1 : 0);
      store = rawLen + 5 < dynamicBytes;
    }
    if (store) {
      bits.put(last ? 1 : 0, 1);
      bits.put(0, 2);
      bits.align();
      bits.raw([rawLen & 255, (rawLen >> 8) & 255, ~rawLen & 255, (~rawLen >> 8) & 255]);
      for (let i = 0; i < rawLen; i++) bits.out.push(source[offset + i]);
    } else {
      writeBlock(bits, blocks[b], last);
    }
    offset += rawLen;
  }
  return bits.done();
}
