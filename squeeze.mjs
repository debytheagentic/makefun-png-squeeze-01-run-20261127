// The screen: the forms an image can be written in, the filterings each form takes, and the deflate settings the
// winners are re-squeezed at. For each image the smallest candidate wins, counted with its PLTE and tRNS chunks;
// the winner is decoded back before it is returned, and an image that does not decode to the exact RGBA falls
// back to colour type 6 with every row unfiltered.
import { deflateSync, constants } from 'node:zlib';
import { decodePng, filterRow, ihdrOf, pngOf, signedSum } from './png.mjs';

/** Samples a pixel holds, by colour type. */
const BPP = Object.freeze({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 });

/** The setting every candidate is ranked by: one zlib run each, level 6. */
const RANK = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

/**
 * The settings the ranked winners are re-squeezed at, all at level 9: a symbol buffer of memLevel 5 or 6 splits
 * deflate's blocks more finely than memLevel 9 does, which measurably wins on these screens, and zlib's filtered
 * strategy wins on some filtered streams. The smallest of the four wins.
 */
const GRID = Object.freeze([
  Object.freeze({ level: 9, memLevel: 5, strategy: constants.Z_DEFAULT_STRATEGY }),
  Object.freeze({ level: 9, memLevel: 6, strategy: constants.Z_DEFAULT_STRATEGY }),
  Object.freeze({ level: 9, memLevel: 5, strategy: constants.Z_FILTERED }),
  Object.freeze({ level: 9, memLevel: 6, strategy: constants.Z_FILTERED }),
]);

/** How many of the ranked candidates are re-squeezed by the grid. */
const TOP_K = 3;
/** How many bytes written before a row brute force weighs its trials against. */
const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs a row's trials at. */
const BRUTE_LEVEL = 4;

/** The image's pixels as 32-bit words (a copy when its bytes do not start on a word boundary). */
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** What the image holds: whether every pixel is opaque, whether every pixel is grey, and its colours when at most 256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  // A colour as [r, g, b, a] whatever the platform's byte order: read back from the bytes, never from the word.
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS instead of an alpha channel: every pixel
 * opaque or that exact value at alpha 0, and no opaque pixel of the same value. Null when there is none.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = BPP[ct];
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/** A palette's entries as one trial writes them: the transparent ones first (by alpha), then by `order`. */
function paletteEntries(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours];
  if (order === 'first') {
    const u32 = wordsOf(rgba);
    const first = new Map();
    for (let i = 0; i < u32.length; i++) if (!first.has(u32[i])) first.set(u32[i], i);
    entries.sort((x, y) => first.get(x.word) - first.get(y.word));
  } else if (order === 'luminance') {
    entries.sort((x, y) => lum(x) - lum(y) || x.word - y.word);
  } else {
    entries.sort((x, y) => y.count - x.count || x.word - y.word);
  }
  const transparent = entries.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || x.word - y.word);
  return transparent.concat(entries.filter((c) => c.rgba[3] === 255));
}

/** The palette form: {plte, trns, indices}. */
function paletteForm(rgba, colours, order) {
  const entries = paletteEntries(rgba, colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

/** The palette orderings tried, each its own candidate: by count, by first appearance in raster order, by luminance. */
const PALETTE_ORDERS = Object.freeze(['count', 'first', 'luminance']);
/** The filterings a palette form is tried with. */
const PALETTE_FILTERS = Object.freeze([0, 'minsum', 'entropy', 'pairs']);
/** The filterings a channel form is tried with: unfiltered, the fixed filters, the heuristics, brute force. */
const CHANNEL_FILTERS = Object.freeze([0, 1, 2, 4, 'minsum', 'entropy', 'pairs', 'brute']);

/** The candidates an image is screened in: each {colourType, bpp, samples, plte, trns, choice}. */
function candidates(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const out = [];
  if (colours !== null) {
    for (const order of PALETTE_ORDERS) {
      if (grey && order !== 'count') continue; // a grey image's palette index stream is its sample stream permuted
      const p = paletteForm(rgba, colours, order);
      for (const choice of PALETTE_FILTERS) out.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, order, choice });
    }
    // A palette of an image that is not grey holds it in a third of the bytes of RGB or less, so no channel form is tried.
    if (!grey) return out;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let colourType;
  let trns = null;
  if (grey) {
    colourType = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const samples = samplesOf(rgba, colourType);
  for (const choice of CHANNEL_FILTERS) out.push({ colourType, bpp: BPP[colourType], samples, plte: null, trns, order: null, choice });
  return out;
}

/** The fewest-distinct-pairs heuristic's cost: how many distinct pairs of neighbouring bytes a filtered row holds. */
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/** The entropy heuristic's cost: the row's residual histogram priced at its own entropy, in bits. */
function entropyOf(row, counts) {
  counts.fill(0);
  for (let i = 0; i < row.length; i++) counts[row[i]]++;
  let bits = 0;
  for (let v = 0; v < 256; v++) {
    const n = counts[v];
    if (n !== 0) bits -= n * Math.log2(n / row.length);
  }
  return bits;
}

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples), each row behind its filter byte, by
 * `choice`: a filter type (0 to 4) for every row, or 'minsum', 'pairs' or 'brute', the lower type on a tie.
 */
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  const counts = new Uint32Array(256);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else if (choice === 'entropy') cost = entropyOf(trial[t].subarray(1), counts);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/** The bytes a form's PLTE and tRNS chunks take in its file (each 12 bytes of length, type and CRC around its data). */
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** The PNG of an image of `form` whose IDAT holds the zlib stream `idat`. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** The screen's winner for an image: its form, the zlib stream of its filtered data, and their byte count. */
function screen(rgba, width, height) {
  const ranked = [];
  for (const form of candidates(rgba, width, height)) {
    const data = filtered(form.samples, width, height, form.bpp, form.choice);
    const chunks = chunkBytes(form);
    ranked.push({ form, data, chunks, rank: deflateSync(data, RANK).length + chunks });
  }
  ranked.sort((a, b) => a.rank - b.rank);
  let best = null;
  for (let i = 0; i < Math.min(TOP_K, ranked.length); i++) {
    const { form, data, chunks } = ranked[i];
    for (const setting of GRID) {
      const zlib = deflateSync(data, setting);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) best = { bytes, form, idat: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length) };
    }
  }
  return best;
}

/** Whether `png` decodes back to exactly `rgba`, every pixel's four channels, a fully transparent pixel's colour too. */
function exact(png, width, height, rgba) {
  const back = decodePng(png, { width, height });
  if (!back.ok) return false;
  const got = back.rgba;
  if (got.length !== rgba.length) return false;
  for (let i = 0; i < rgba.length; i++) if (got[i] !== rgba[i]) return false;
  return true;
}

/** The smallest PNG of the image this screen finds: the winner, or colour type 6 unfiltered when it does not decode. */
export function squeezePng(rgba, width, height) {
  const { form, idat } = screen(rgba, width, height);
  const png = pngOfForm(width, height, form, idat);
  if (exact(png, width, height, rgba)) return png;
  const plain = { colourType: 6, bpp: 4, plte: null, trns: null };
  const fallback = pngOfForm(width, height, plain, deflateSync(filtered(rgba, width, height, 4, 0), RANK));
  if (exact(fallback, width, height, rgba)) return fallback;
  throw new Error('no form of this image decodes back to it');
}
