// emit.mjs — one dynamic-Huffman deflate block (BFINAL=1, BTYPE=10) from literal/match tokens
import { lengths, canonical } from './huffman.mjs';

const LBASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DBASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DEXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
const CLORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];

const pick = (base, v) => { for (let i = base.length - 1; i >= 0; i--) if (v >= base[i]) return i; return 0; };
const rev = (v, n) => { let r = 0; for (let i = 0; i < n; i++) { r = (r << 1) | (v & 1); v >>>= 1; } return r; };

class BitWriter {
  constructor() { this.out = []; this.buf = 0; this.n = 0; }
  write(v, k) {
    for (let i = 0; i < k; i++) {
      this.buf |= ((v >>> i) & 1) << this.n++;
      if (this.n === 8) { this.out.push(this.buf); this.buf = 0; this.n = 0; }
    }
  }
  finish() { if (this.n) this.out.push(this.buf); return Uint8Array.from(this.out); }
}

export function emitBlock(tokens) {
  const litFreq = new Array(286).fill(0);
  const distFreq = new Array(30).fill(0);
  for (const t of tokens) {
    if (typeof t === 'number') litFreq[t]++;
    else { litFreq[257 + pick(LBASE, t.len)]++; distFreq[pick(DBASE, t.dist)]++; }
  }
  litFreq[256] = Math.max(1, litFreq[256]);

  const litLens = lengths(litFreq, 15);
  const distLens = lengths(distFreq, 15);
  let hlit = 257;
  for (let i = litLens.length - 1; i >= 257; i--) if (litLens[i]) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = distLens.length - 1; i >= 1; i--) if (distLens[i]) { hdist = i + 1; break; }
  if (!distFreq.some((f) => f)) { distLens[0] = 1; distLens[1] = 1; hdist = 2; }

  const all = litLens.slice(0, hlit).concat(distLens.slice(0, hdist));
  const seq = [];
  for (let i = 0; i < all.length;) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const c = Math.min(r, 138); seq.push({ s: 18, x: c - 11, b: 7 }); r -= c; }
      while (r >= 3) { const c = Math.min(r, 10); seq.push({ s: 17, x: c - 3, b: 3 }); r -= c; }
      while (r-- > 0) seq.push({ s: 0, x: 0, b: 0 });
    } else {
      seq.push({ s: v, x: 0, b: 0 });
      let r = run - 1;
      while (r >= 3) { const c = Math.min(r, 6); seq.push({ s: 16, x: c - 3, b: 2 }); r -= c; }
      while (r-- > 0) seq.push({ s: v, x: 0, b: 0 });
    }
    i += run;
  }

  const clFreq = new Array(19).fill(0);
  for (const e of seq) clFreq[e.s]++;
  const clLens = lengths(clFreq, 7);
  const clCodes = canonical(clLens);

  const bw = new BitWriter();
  bw.write(1, 1);
  bw.write(2, 2);
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  let ncl = 19;
  while (ncl > 4 && !clLens[CLORDER[ncl - 1]]) ncl--;
  bw.write(ncl - 4, 4);
  for (let i = 0; i < ncl; i++) bw.write(clLens[CLORDER[i]], 3);

  for (const e of seq) {
    bw.write(rev(clCodes[e.s], clLens[e.s]), clLens[e.s]);
    if (e.b) bw.write(e.x, e.b);
  }

  const litCodes = canonical(litLens);
  const distCodes = canonical(distLens);
  for (const t of tokens) {
    if (typeof t === 'number') {
      bw.write(rev(litCodes[t], litLens[t]), litLens[t]);
    } else {
      const ls = 257 + pick(LBASE, t.len);
      bw.write(rev(litCodes[ls], litLens[ls]), litLens[ls]);
      if (LEXTRA[ls - 257]) bw.write(t.len - LBASE[ls - 257], LEXTRA[ls - 257]);
      const ds = pick(DBASE, t.dist);
      bw.write(rev(distCodes[ds], distLens[ds]), distLens[ds]);
      if (DEXTRA[ds]) bw.write(t.dist - DBASE[ds], DEXTRA[ds]);
    }
  }
  bw.write(rev(litCodes[256], litLens[256]), litLens[256]);
  return bw.finish();
}
