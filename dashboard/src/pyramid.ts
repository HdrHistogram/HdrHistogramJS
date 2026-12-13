// a pyramid of pre-merged time blocks, one per series, on the merge layout.
//
// Level L holds, for each full block of L consecutive intervals of a series (in time order), the
// block's bucket counts as sparse (index, count) pairs. A time column of a zoom is then the sum of a
// few blocks plus the raw intervals at its ragged edges (query.ts addRun). Counts are integers, so
// the sum is the same as adding the intervals one by one. Sizes are a factor of 4 from 16: the
// measured block sizes (sparse nnz per block) make 16 the smallest that pays for mid-size columns.
// Built after load, in slices that yield to the event loop; until then queries use raw intervals.
import type { Store } from "./store";
import { STALE, checkpoint, type Ctx } from "./query";

export const LEVEL_SIZES = [16, 64, 256, 1024];

export interface Level {
  size: number;
  /** block b holds pairs [off[b], off[b + 1]) of ix and cn */
  off: Uint32Array;
  ix: Uint16Array | Uint32Array;
  cn: Uint16Array | Uint32Array;
}

export interface SeriesIndex {
  /** the series' interval indexes in time order (ties keep file order), as st.order does */
  order: Uint32Array;
  /** start of each interval of `order`, for the position search */
  starts: Float64Array;
  /** ascending by size */
  levels: Level[];
}

export interface Pyramid {
  series: SeriesIndex[];
}

/** Bytes held by the pyramid's typed arrays (each buffer once). */
export const pyramidBytes = (p: Pyramid | null): number => {
  if (!p) return 0;
  let bytes = 0;
  for (const s of p.series) {
    bytes += s.order.byteLength + s.starts.byteLength;
    for (const l of s.levels) bytes += l.off.byteLength + l.ix.byteLength + l.cn.byteLength;
  }
  return bytes;
};

/** Scratch shared by every level and series of one build: allocated once, so the build leaves little garbage. */
interface Work {
  dense: Float64Array;
  touched: Uint32Array;
  /** the pairs of the level being built; grown (rarely) when a level needs more */
  ix: Uint32Array;
  cn: Uint32Array;
}

/** Builds one level; a block of `size` is the sum of `size / prev.size` blocks of `prev` (or of raw intervals). */
const buildLevel = async (st: Store, si: SeriesIndex, prev: Level | null, size: number, w: Work, ctx: Ctx): Promise<Level> => {
  const nb = Math.floor(si.order.length / size);
  const off = new Uint32Array(nb + 1);
  const { dense, touched } = w;
  let ix = w.ix;
  let cn = w.cn;
  let n = 0;
  let maxCn = 0;
  const per = prev ? size / prev.size : 0;
  for (let b = 0; b < nb; b++) {
    let nt = 0;
    // the block's counts, on the merge layout; a bucket is listed in touched once, when it is first added
    if (prev) {
      for (let p = b * per, e = (b + 1) * per; p < e; p++) {
        for (let k = prev.off[p], ke = prev.off[p + 1]; k < ke; k++) {
          const j = prev.ix[k];
          if (dense[j] === 0) touched[nt++] = j;
          dense[j] += prev.cn[k];
        }
      }
    } else {
      for (let q = b * size, e = (b + 1) * size; q < e; q++) {
        const i = si.order[q];
        const seg = st.segs[st.seg[i]];
        for (let k = st.entOff[i], ke = k + st.entLen[i]; k < ke; k++) {
          const j = seg.ixM[k];
          if (dense[j] === 0) touched[nt++] = j;
          dense[j] += seg.cn[k];
        }
      }
    }
    if (n + nt > ix.length) {
      const cap = Math.max(ix.length * 2, n + nt);
      const nix = new Uint32Array(cap);
      nix.set(ix.subarray(0, n));
      ix = nix;
      const ncn = new Uint32Array(cap);
      ncn.set(cn.subarray(0, n));
      cn = ncn;
      w.ix = ix;
      w.cn = cn;
    }
    const sorted = touched.slice(0, nt).sort();
    for (let t = 0; t < nt; t++) {
      const j = sorted[t];
      // a 32-bit count per pair: a block of up to 1024 intervals of 16-bit counts cannot overflow it
      if (dense[j] > 0xffffffff) throw new Error("a pyramid block holds more than 4 billion counts in one bucket");
      ix[n] = j;
      cn[n] = dense[j];
      if (dense[j] > maxCn) maxCn = dense[j];
      dense[j] = 0;
      n++;
    }
    off[b + 1] = n;
    await checkpoint(ctx);
  }
  // exact-size copies; indexes and counts narrow to 16 bits when they fit
  const outIx = st.denseLenMerged <= 0x10000 ? new Uint16Array(ix.subarray(0, n)) : ix.slice(0, n);
  const outCn = maxCn < 0x10000 ? new Uint16Array(cn.subarray(0, n)) : cn.slice(0, n);
  return { size, off, ix: outIx, cn: outCn };
};

/**
 * Builds the pyramid of every series of the store, and attaches it to the store when complete.
 * Returns false (and attaches nothing) when `live` turns false first.
 */
export const buildPyramid = async (st: Store, live: () => boolean): Promise<boolean> => {
  const ctx: Ctx = { live };
  const S = st.seriesNames.length;
  // the store's interval order, split by series: each series' intervals in time order
  const counts = new Uint32Array(S);
  for (let i = 0; i < st.n; i++) counts[st.series[i]]++;
  const orders = Array.from(counts, (c) => new Uint32Array(c));
  const fill = new Uint32Array(S);
  for (let k = 0; k < st.n; k++) {
    const i = st.order[k];
    const s = st.series[i];
    orders[s][fill[s]++] = i;
  }
  const work: Work = {
    dense: new Float64Array(st.denseLenMerged),
    // one entry per distinct bucket of a block: at most the whole bucket domain
    touched: new Uint32Array(st.denseLenMerged),
    ix: new Uint32Array(1 << 22),
    cn: new Uint32Array(1 << 22),
  };
  const series: SeriesIndex[] = [];
  try {
    for (let s = 0; s < S; s++) {
      const order = orders[s];
      const starts = new Float64Array(order.length);
      for (let q = 0; q < order.length; q++) starts[q] = st.start[order[q]];
      const si: SeriesIndex = { order, starts, levels: [] };
      series.push(si);
      let prev: Level | null = null;
      for (const size of LEVEL_SIZES) {
        prev = await buildLevel(st, si, prev, size, work, ctx);
        si.levels.push(prev);
      }
    }
  } catch (e) {
    if ((e as Error).message === STALE) return false;
    throw e;
  }
  if (!live()) return false;
  st.pyramid = { series };
  return true;
};
