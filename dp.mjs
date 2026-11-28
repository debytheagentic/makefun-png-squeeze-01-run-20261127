// Optimal-parse token chooser: shortest path over positions with a Huffman cost model.
import { analyze } from './match.mjs';
import { tokenize } from './lz77.mjs';
import { lengths } from './huffman.mjs';
import { emitBlock } from './emit.mjs';

const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
const LENS = [3,4,5,6,8,10,12,16,24,32,48,64,96,128,192,258];

const lenSymbol = (L) => { for (let i = 28; i >= 0; i--) if (L >= LEN_BASE[i]) return i; return 0; };
const distSymbol = (D) => { for (let i = 29; i >= 0; i--) if (D >= DIST_BASE[i]) return i; return 0; };

function model(tokens) {
  const lf = new Uint32Array(286);
  const df = new Uint32Array(30);
  for (const t of tokens) {
    if (typeof t === 'number') lf[t]++;
    else { lf[257 + lenSymbol(t.len)]++; df[distSymbol(t.dist)]++; }
  }
  if (lf[256] === 0) lf[256] = 1;
  const ll = lengths(lf, 15);
  const dl = lengths(df, 15);
  const lc = new Float64Array(286);
  const dc = new Float64Array(30);
  for (let i = 0; i < 286; i++) lc[i] = ll[i] || 8;
  for (let i = 0; i < 30; i++) dc[i] = dl[i] || 8;
  return { lc, dc };
}

function parse(bytes, m, bestLen, bestDist, maxOps) {
  const n = bytes.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const from = new Int32Array(n + 1).fill(-1);
  const lenAt = new Int32Array(n + 1);
  const distAt = new Int32Array(n + 1);
  cost[0] = 0;
  let ops = 0;
  for (let pos = 0; pos < n; pos++) {
    const c = cost[pos];
    if (c === Infinity) continue;
    const cl = c + m.lc[bytes[pos]];
    if (cl < cost[pos + 1]) { cost[pos + 1] = cl; from[pos + 1] = pos; lenAt[pos + 1] = 1; }
    const maxL = bestLen[pos];
    if (maxL >= 3) {
      const d = bestDist[pos];
      const ds = distSymbol(d);
      const dCost = m.dc[ds] + DIST_EXTRA[ds];
      for (let i = 0; i < LENS.length; i++) {
        const L = LENS[i];
        if (L > maxL) break;
        const ls = lenSymbol(L);
        const nc = c + m.lc[257 + ls] + LEN_EXTRA[ls] + dCost;
        ops++;
        if (nc < cost[pos + L]) { cost[pos + L] = nc; from[pos + L] = pos; lenAt[pos + L] = L; distAt[pos + L] = d; }
      }
      if (ops > maxOps) return null;
    }
  }
  const out = [];
  for (let pos = n; pos > 0; ) {
    const L = lenAt[pos];
    if (L === 0) return null;
    if (L === 1) out.push(bytes[pos - 1]);
    else out.push({ len: L, dist: distAt[pos] });
    pos = from[pos];
  }
  out.reverse();
  return out;
}

export function optimalTokens(bytes, { maxChain = 64, iterations = 4, maxOps = 200000000 } = {}) {
  const greedy = tokenize(bytes);
  const n = bytes.length;
  if (n === 0 || n > 4000000) return greedy;
  const { bestLen, bestDist } = analyze(bytes, { maxChain });
  let cur = greedy;
  let best = greedy;
  let bestSize = emitBlock(greedy).length;
  for (let it = 0; it < Math.max(1, iterations); it++) {
    const m = model(cur);
    const t = parse(bytes, m, bestLen, bestDist, maxOps);
    if (!t) break;
    const size = emitBlock(t).length;
    if (size < bestSize) { best = t; bestSize = size; }
    cur = t;
    if (t === greedy) break;
  }
  return best;
}

export function encodeOptimal(bytes) {
  return emitBlock(optimalTokens(bytes));
}
