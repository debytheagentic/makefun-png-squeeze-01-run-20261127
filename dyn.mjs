import { tokenize } from './lz77.mjs';
import { lengths, canonical } from './huffman.mjs';
import { encodeFixed } from './deflate.mjs';

const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DEXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CLORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Map a match length to its deflate length-code index 0..28.
function lSym(len) {
  if (len >= 258) return 28;
  for (let i = 0; i < 28; i++) if (len >= LBASE[i] && len < LBASE[i] + (1 << LEXTRA[i])) return i;
  return 28;
}

// Map a match distance to its deflate distance-code index 0..29.
function dSym(d) {
  for (let i = 0; i < 30; i++) if (d >= DBASE[i] && d < DBASE[i] + (1 << DEXTRA[i])) return i;
  return 29;
}

// Reverse the low n bits of c so canonical codes stream LSB-first.
function rev(c, n) {
  let r = 0;
  for (let i = 0; i < n; i++) r = (r << 1) | ((c >> i) & 1);
  return r;
}

// LSB-first bit accumulator; canonical codes are reversed on write.
class Bits {
  constructor() { this.out = []; this.cur = 0; this.n = 0; }
  put(v, n) {
    for (let i = 0; i < n; i++) {
      if ((v >> i) & 1) this.cur |= 1 << this.n;
      if (++this.n === 8) { this.out.push(this.cur); this.cur = 0; this.n = 0; }
    }
  }
  code(c, l) { this.put(rev(c, l), l); }
  done() { if (this.n) this.out.push(this.cur); return Uint8Array.from(this.out); }
}

// Run-length encode a code-length array into symbols 0..18 with extra bits.
function rle(lens) {
  const seq = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    let run = 1;
    while (i + run < lens.length && lens[i + run] === v) run++;
    i += run;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const c = r > 138 ? 138 : r; seq.push([18, c - 11, 7]); r -= c; }
      while (r >= 3) { const c = r > 10 ? 10 : r; seq.push([17, c - 3, 3]); r -= c; }
      while (r-- > 0) seq.push([0, 0, 0]);
    } else {
      seq.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const c = r > 6 ? 6 : r; seq.push([16, c - 3, 2]); r -= c; }
      while (r-- > 0) seq.push([v, 0, 0]);
    }
  }
  return seq;
}

// Emit one raw-deflate block (BFINAL=1, BTYPE=10) for bytes.
export function encodeDynamic(bytes) {
  const tokens = tokenize(bytes);
  const litFreq = new Array(286).fill(0);
  const distFreq = new Array(30).fill(0);
  for (const t of tokens) {
    if (typeof t === 'number') litFreq[t]++;
    else { litFreq[257 + lSym(t.len)]++; distFreq[dSym(t.dist)]++; }
  }
  if (litFreq[256] === 0) litFreq[256] = 1;
  const litLens = lengths(litFreq, 15);
  const distLens = lengths(distFreq, 15);
  let hlit = 286;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  if (distFreq.every((f) => f === 0)) { distLens[0] = 1; distLens[1] = 1; hdist = 2; }

  const seq = rle(litLens.slice(0, hlit).concat(distLens.slice(0, hdist)));
  const clFreq = new Array(19).fill(0);
  for (const s of seq) clFreq[s[0]]++;
  const clLens = lengths(clFreq, 7);
  const clCodes = canonical(clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[CLORDER[hclen - 1]] === 0) hclen--;

  const litCodes = canonical(litLens);
  const distCodes = canonical(distLens);
  const b = new Bits();
  b.put(1, 1);
  b.put(2, 2);
  b.put(hlit - 257, 5);
  b.put(hdist - 1, 5);
  b.put(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) b.put(clLens[CLORDER[i]], 3);
  for (const s of seq) { b.code(clCodes[s[0]], clLens[s[0]]); if (s[2]) b.put(s[1], s[2]); }
  for (const t of tokens) {
    if (typeof t === 'number') { b.code(litCodes[t], litLens[t]); }
    else {
      const li = lSym(t.len), di = dSym(t.dist);
      b.code(litCodes[257 + li], litLens[257 + li]);
      if (LEXTRA[li]) b.put(t.len - LBASE[li], LEXTRA[li]);
      b.code(distCodes[di], distLens[di]);
      if (DEXTRA[di]) b.put(t.dist - DBASE[di], DEXTRA[di]);
    }
  }
  b.code(litCodes[256], litLens[256]);
  return b.done();
}

// Pick the smaller of the dynamic and fixed encodings.
export function encode(bytes) {
  const d = encodeDynamic(bytes);
  const f = encodeFixed(bytes);
  return d.length < f.length ? d : f;
}
