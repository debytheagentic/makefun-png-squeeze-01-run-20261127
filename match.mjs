// Longest match at every position, by 3-byte hash chains over a 32 KiB window.
export function analyze(bytes, { maxChain = 256 } = {}) {
  const n = bytes.length;
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint32Array(n);
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let pos = 0; pos < n; pos++) {
    const maxLen = Math.min(258, n - pos);
    if (maxLen >= 3) {
      const h = ((bytes[pos] << 8) ^ (bytes[pos + 1] << 5) ^ bytes[pos + 2]) & 0xffff;
      let cand = head[h];
      const limit = pos - 32768;
      let best = 2;
      let dist = 0;
      for (let steps = 0; cand >= 0 && steps < maxChain; steps++, cand = prev[cand]) {
        if (cand < limit) break;
        if (bytes[cand + best] !== bytes[pos + best]) continue;
        let len = 0;
        while (len < maxLen && bytes[cand + len] === bytes[pos + len]) len++;
        if (len > best) {
          best = len;
          dist = pos - cand;
        }
      }
      if (best >= 3) {
        bestLen[pos] = best;
        bestDist[pos] = dist;
      }
      prev[pos] = head[h];
      head[h] = pos;
    }
  }
  return { n, bestLen, bestDist };
}
