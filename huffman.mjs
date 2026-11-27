// Huffman code construction with a bounded maximum code length.
//
// `lengths(freqs, maxBits)` returns per-symbol code lengths whose Kraft sum is
// exactly 1 whenever two or more symbols are used: zlib's inflateSync rejects
// an incomplete literal/length or distance table outright, so "close to 1" is
// a hard failure. All of the bookkeeping below is integer arithmetic in units
// of 2^-maxBits; no floating point enters the limiter.
//
// `canonical(lens)` turns those lengths into RFC 1951 canonical codes.

const DEFAULT_MAX_BITS = 15;

// Depth of every used symbol in the Huffman tree built over `syms`.
// Symbol counts never exceed 286, so a linear-scan min-pick is fine here.
function treeDepths(freqs, syms) {
  const nodes = syms.map((s) => ({ freq: freqs[s], sym: s, left: null, right: null }));

  while (nodes.length > 1) {
    let a = 0;
    let b = 1;
    if (nodes[b].freq < nodes[a].freq) {
      const t = a;
      a = b;
      b = t;
    }
    for (let i = 2; i < nodes.length; i++) {
      const f = nodes[i].freq;
      if (f < nodes[a].freq) {
        b = a;
        a = i;
      } else if (f < nodes[b].freq) {
        b = i;
      }
    }
    const left = nodes[a];
    const right = nodes[b];
    const hi = a > b ? a : b;
    const lo = a > b ? b : a;
    nodes.splice(hi, 1);
    nodes.splice(lo, 1);
    nodes.push({ freq: left.freq + right.freq, sym: -1, left, right });
  }

  const depths = new Map();
  const walk = (node, d) => {
    if (node.sym >= 0) {
      depths.set(node.sym, d);
      return;
    }
    walk(node.left, d + 1);
    walk(node.right, d + 1);
  };
  walk(nodes[0], 0);
  return depths;
}

// Balanced complete code: `shortCount` leaves at depth `d`, the rest one deeper.
// Kraft sum is exactly 1 and the maximum length is ceil(log2(u)) <= 9.
function balancedLengths(lens, order, u) {
  const d = Math.floor(Math.log2(u));
  const shortCount = (1 << (d + 1)) - u;
  for (let i = 0; i < u; i++) {
    lens[order[i]] = i < shortCount ? d : d + 1;
  }
}

// Code lengths for `freqs`, none longer than `maxBits`.
export function lengths(freqs, maxBits = DEFAULT_MAX_BITS) {
  const limit = Math.max(2, maxBits | 0);
  const lens = new Array(freqs.length).fill(0);

  const syms = [];
  for (let i = 0; i < freqs.length; i++) {
    if (freqs[i] > 0) syms.push(i);
  }
  if (syms.length === 0) return lens;
  if (syms.length === 1) {
    lens[syms[0]] = 1;
    return lens;
  }

  const depths = treeDepths(freqs, syms);
  let maxDepth = 0;
  for (const d of depths.values()) {
    if (d > maxDepth) maxDepth = d;
  }

  // Symbols per depth, then cap every too-deep level onto `limit`.
  const bl_count = new Array(maxDepth + 1).fill(0);
  for (const d of depths.values()) bl_count[d]++;
  for (let d = maxDepth; d > limit; d--) {
    bl_count[limit] += bl_count[d];
    bl_count[d] = 0;
  }

  // Work in units of 2^-limit. Moving one symbol from depth d to d+1 removes
  // exactly 1 << (limit - d - 1) units; only take a step that fits.
  const target = 1 << limit;
  let K = 0;
  for (let d = 1; d <= limit; d++) {
    if (bl_count[d]) K += bl_count[d] << (limit - d);
  }
  while (K - target > 0) {
    let e = -1;
    for (let d = limit - 1; d >= 1; d--) {
      if (bl_count[d] > 0 && (1 << (limit - d - 1)) <= K - target) {
        e = d;
        break;
      }
    }
    if (e < 1) break;
    bl_count[e]--;
    bl_count[e + 1]++;
    K -= 1 << (limit - e - 1);
  }

  // Shorter codes go to more frequent symbols; ties by symbol index.
  const order = syms.slice().sort((x, y) => freqs[y] - freqs[x] || x - y);

  if (K !== target) {
    balancedLengths(lens, order, syms.length);
    return lens;
  }

  let k = 0;
  for (let d = 1; d <= limit; d++) {
    for (let i = 0; i < bl_count[d]; i++) lens[order[k++]] = d;
  }
  return lens;
}

// RFC 1951 canonical code assignment: same-length codes are consecutive and
// follow symbol order; longer codes follow shorter ones.
export function canonical(lens) {
  let maxBits = 0;
  for (const l of lens) {
    if (l > maxBits) maxBits = l;
  }

  const bl_count = new Array(maxBits + 1).fill(0);
  for (const l of lens) {
    if (l > 0) bl_count[l]++;
  }

  const next_code = new Array(maxBits + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + bl_count[bits - 1]) << 1;
    next_code[bits] = code;
  }

  const codes = new Array(lens.length).fill(0);
  for (let i = 0; i < lens.length; i++) {
    const l = lens[i];
    if (l > 0) codes[i] = next_code[l]++;
  }
  return codes;
}
