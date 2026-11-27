// A raw deflate stream (RFC 1951, no zlib header, no Adler-32): one fixed-Huffman block (BTYPE 01, BFINAL 1) holding
// LZ77 output. Matching is 3-byte hash chains over a 32 KiB window, minimum match 3, maximum 258, at most 128 chain
// steps a position. The literal/length and distance code tables are those of section 3.2.6, never dynamic.

/** Bits of the 3-byte hash: 15 keeps the chain-head table at 32K entries. */
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
/** The 32 KiB sliding window, as both a distance limit and the match search bound. */
const WINDOW = 32768;
/** Match bounds and the fixed chain length of this run. */
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const MAX_CHAIN = 128;

/** The fixed Huffman code (value, bit length) for a literal/length symbol, 0..287: RFC 1951 section 3.2.6. */
function fixedLit(sym) {
  if (sym < 144) return [0x30 + sym, 8];
  if (sym < 256) return [0x190 + sym - 144, 9];
  if (sym < 280) return [sym - 256, 7];
  return [0xc0 + sym - 280, 8];
}

/** `v` read with its `k` bits written most-significant first, i.e. bit-reversed into the LSB-first stream. */
function reverseBits(v, k) {
  let r = 0;
  for (let i = 0; i < k; i++) {
    r = (r << 1) | (v & 1);
    v >>>= 1;
  }
  return r;
}

/** The already-reversed fixed codes, so the hot loop writes a table entry and never reverses per symbol. */
const LIT_REV = new Uint16Array(288);
const LIT_BITS = new Uint8Array(288);
for (let s = 0; s < 288; s++) {
  const [code, bits] = fixedLit(s);
  LIT_REV[s] = reverseBits(code, bits);
  LIT_BITS[s] = bits;
}
const DIST_REV = new Uint8Array(30);
for (let s = 0; s < 30; s++) DIST_REV[s] = reverseBits(s, 5);

/** Length codes 257..285 (RFC 1951 section 3.2.5): base length and extra-bit count. */
const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
/** Distance codes 0..29: base distance and extra-bit count. */
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

/** Length -> its code's offset past 257 and extra-bit count, indexed by the length itself. */
const LEN_SYM = new Uint8Array(MAX_MATCH + 1);
const LEN_XBITS = new Uint8Array(MAX_MATCH + 1);
for (let i = 0; i < LENGTH_BASE.length; i++) {
  const base = LENGTH_BASE[i];
  const end = i + 1 < LENGTH_BASE.length ? LENGTH_BASE[i + 1] : MAX_MATCH + 1;
  for (let l = base; l < end; l++) {
    LEN_SYM[l] = i;
    LEN_XBITS[l] = LENGTH_EXTRA[i];
  }
}

/** Distance -> its code and extra-bit count, indexed by the distance itself. */
const DIST_SYM = new Uint8Array(WINDOW + 1);
const DIST_XBITS = new Uint8Array(WINDOW + 1);
for (let i = 0; i < DIST_BASE.length; i++) {
  const base = DIST_BASE[i];
  const end = i + 1 < DIST_BASE.length ? DIST_BASE[i + 1] : WINDOW + 1;
  for (let d = base; d < end; d++) {
    DIST_SYM[d] = i;
    DIST_XBITS[d] = DIST_EXTRA[i];
  }
}

/**
 * The raw deflate stream that inflates back to `bytes`: a single fixed-Huffman block, BFINAL 1, an LZ77 pass whose
 * matches carry no more than `MAX_CHAIN` hash-chain steps each. Deterministic; no clock and no randomness.
 */
export function encodeFixed(bytes) {
  const n = bytes.length;
  const out = [];
  let acc = 0;
  let nbits = 0;

  /** Append `k` low bits of `v` to the stream, least-significant first. */
  const bits = (v, k) => {
    acc |= (v & ((1 << k) - 1)) << nbits;
    nbits += k;
    while (nbits >= 8) {
      out.push(acc & 0xff);
      acc >>>= 8;
      nbits -= 8;
    }
  };
  /** Write a literal/length symbol's already-reversed fixed code. */
  const lit = (sym) => bits(LIT_REV[sym], LIT_BITS[sym]);
  const length = (len) => {
    const s = LEN_SYM[len];
    lit(257 + s);
    bits(len - LENGTH_BASE[s], LEN_XBITS[len]);
  };
  const distance = (dist) => {
    const s = DIST_SYM[dist];
    bits(DIST_REV[s], 5);
    bits(dist - DIST_BASE[s], DIST_XBITS[dist]);
  };

  bits(1, 1); // BFINAL
  bits(1, 2); // BTYPE = 01, fixed Huffman

  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  /** The 3-byte hash at `p`, p + 2 < n. */
  const hashAt = (p) => (Math.imul((bytes[p] << 16) | (bytes[p + 1] << 8) | bytes[p + 2], 0x9e3779b1) >>> (32 - HASH_BITS));
  /** Push position `p` onto its hash chain, when three bytes remain there. */
  const insert = (p) => {
    if (p + 2 >= n) return;
    const h = hashAt(p);
    prev[p] = head[h];
    head[h] = p;
  };

  let pos = 0;
  while (pos < n) {
    let bestLen = 0;
    let bestDist = 0;
    if (pos + 2 < n) {
      const limit = Math.max(0, pos - WINDOW);
      const maxLen = Math.min(MAX_MATCH, n - pos);
      let cand = head[hashAt(pos)];
      let chain = MAX_CHAIN;
      while (cand >= limit && chain-- > 0) {
        if (bestLen < maxLen && bytes[cand + bestLen] === bytes[pos + bestLen]) {
          let l = 0;
          while (l < maxLen && bytes[cand + l] === bytes[pos + l]) l++;
          if (l > bestLen) {
            bestLen = l;
            bestDist = pos - cand;
            if (l === maxLen) break;
          }
        }
        cand = prev[cand];
      }
    }
    if (bestLen >= MIN_MATCH) {
      length(bestLen);
      distance(bestDist);
      for (let i = 0; i < bestLen; i++) insert(pos + i);
      pos += bestLen;
    } else {
      lit(bytes[pos]);
      insert(pos);
      pos += 1;
    }
  }

  lit(256); // end of block
  if (nbits > 0) out.push(acc & 0xff); // pad the last byte with zero bits
  return Uint8Array.from(out);
}
