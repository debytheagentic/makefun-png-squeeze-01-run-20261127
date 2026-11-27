const MIN_MATCH = 3;
const MAX_MATCH = 258;
const WINDOW = 32768;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;

function hash3(a, b, c) {
  return ((a << 10) ^ (b << 5) ^ c) & (HASH_SIZE - 1);
}

// LZ77 token producer for DEFLATE. Fixed hash chains, deterministic output.
export function tokenize(bytes, { maxChain = 256 } = {}) {
  const data = bytes;
  const n = data.length;
  const out = [];

  const head = new Int32Array(HASH_SIZE).fill(-1);
  // prev[i] only ever read for positions already inserted (always written on
  // insert), so the zero-init is never consulted for unset slots.
  const prev = new Int32Array(n);

  let next = 0;
  const insert = (i) => {
    if (i + MIN_MATCH > n) return;
    const h = hash3(data[i], data[i + 1], data[i + 2]);
    prev[i] = head[h];
    head[h] = i;
  };
  const insertUpTo = (p) => {
    for (; next < p; next++) insert(next);
  };

  const findMatch = (cur) => {
    if (cur + MIN_MATCH > n) return { len: 0, dist: 0 };
    const maxLen = Math.min(MAX_MATCH, n - cur);
    const limit = cur - WINDOW;
    let cand = head[hash3(data[cur], data[cur + 1], data[cur + 2])];
    let bestLen = 0;
    let bestDist = 0;
    let steps = maxChain;
    while (cand >= 0 && cand >= limit && steps-- > 0) {
      if (bestLen < maxLen && data[cand + bestLen] === data[cur + bestLen]) {
        let len = 0;
        while (len < maxLen && data[cand + len] === data[cur + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = cur - cand;
          if (len >= maxLen) break;
        }
      }
      cand = prev[cand];
    }
    if (bestLen < MIN_MATCH) return { len: 0, dist: 0 };
    return { len: bestLen, dist: bestDist };
  };

  let pos = 0;
  while (pos < n) {
    insertUpTo(pos);
    const m1 = findMatch(pos);
    if (m1.len < MIN_MATCH) {
      out.push(data[pos]);
      pos++;
      continue;
    }
    // Lazy: take the later match only when strictly longer. Ties keep m1.
    insertUpTo(pos + 1);
    const m2 = findMatch(pos + 1);
    if (m2.len > m1.len) {
      out.push(data[pos]);
      out.push({ len: m2.len, dist: m2.dist });
      pos += 1 + m2.len;
      continue;
    }
    out.push({ len: m1.len, dist: m1.dist });
    pos += m1.len;
  }

  return out;
}

export function untokenize(tokens) {
  let size = 0;
  for (const t of tokens) size += typeof t === "number" ? 1 : t.len;
  const out = new Uint8Array(size);
  let p = 0;
  for (const t of tokens) {
    if (typeof t === "number") {
      out[p++] = t;
    } else {
      // Byte-wise copy so overlapping runs (dist < len) repeat correctly.
      let src = p - t.dist;
      for (let i = 0; i < t.len; i++) out[p++] = out[src++];
    }
  }
  return out;
}
