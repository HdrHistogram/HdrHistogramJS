// Coordinated-omission correction on sparse counts: the library's copyCorrectedForCoordinatedOmission
// rule (every recorded bucket of value v, count c, is also recorded at v - k*co for each k while the
// result stays at or above co), written over the store's merged-layout counts. The page corrects each
// time column's merge and sums the corrected columns (see series.ts); sensitivity rows use the
// on-the-fly form below.
import type { Store } from "./store";
import { checkpoint, compactDense, replayCore, templateOf } from "./query";
import type { Ctx, Dense, Item, Scratch, Sparse } from "./query";

/**
 * The synthetic values the library adds for one recorded value v at expected interval co: v - k*co
 * for k = 1, 2, ... while the value stays at or above co. For whole numbers below 2^53 the division is
 * exact, so the count is floor(v / co) - 1 (none when v < 2 co).
 */
const targetsAbove = (v: number, co: number): number => (v >= 2 * co ? Math.floor(v / co) - 1 : 0);

/** The highest value each bucket of a layout stands for: one table per store and layout, built on first use (the layouts never change). */
const highestCache = new WeakMap<Store, { own?: Float64Array; merged?: Float64Array }>();
const highestOf = (st: Store, own: boolean): Float64Array => {
  let c = highestCache.get(st);
  if (!c) highestCache.set(st, (c = {}));
  const key = own ? "own" : "merged";
  let t = c[key];
  if (!t) {
    const L = own ? st.layoutOwn : st.layoutMerged;
    const n = own ? st.denseLenOwn : st.denseLenMerged;
    t = new Float64Array(n);
    for (let i = 0; i < n; i++) t[i] = L.highestEquivalentValue(L.valueFromIndex(i));
    c[key] = t;
  }
  return t;
};

/**
 * An expected interval whose binary expansion is short (co * 2^20 a whole number: 2, 1.25, 0.5, 5.75)
 * is exact in floating point, so v - k*co never rounds and the closed form is the library's count.
 * Any other (0.1, 1/3) is not: the library's loop then gives a different count at some boundaries.
 */
const exactInBinary = (co: number): boolean => Number.isInteger(co * 2 ** 20);

/**
 * Above this many synthetic samples the loop of an inexact interval is not run: the closed form stands
 * in, and the guard refuses the correction anyway. Below it the loop runs (at most this many steps).
 */
const LOOP_BOUND = 2e7;

/** One sparse histogram with the highest equivalent value of its layout's buckets. */
interface Part {
  H: Float64Array;
  sp: Sparse;
}

/**
 * The synthetic samples the library's copy adds over the parts (a view's columns, or one merge). The
 * closed form when the interval is exact in binary; for an inexact one the library's loop, except
 * above LOOP_BOUND, where the closed form is returned (the page refuses such a correction).
 */
const countOver = (parts: Part[], co: number): number => {
  let closed = 0;
  for (const { H, sp } of parts) for (let q = 0; q < sp.ix.length; q++) closed += sp.cn[q] * targetsAbove(H[sp.ix[q]], co);
  if (exactInBinary(co) || closed > LOOP_BOUND) return closed;
  let n = 0;
  for (const { H, sp } of parts) {
    for (let q = 0; q < sp.ix.length; q++) {
      const c = sp.cn[q];
      for (let m = H[sp.ix[q]] - co; m >= co; m -= co) n += c;
    }
  }
  return n;
};

/**
 * The exact number of synthetic samples a correction at `co` adds to a sparse histogram: each
 * occupied bucket's count times the synthetic values its (highest equivalent) value makes. This is
 * what the library's copy adds to its totalCount, and what correctSparse and correctOnTheFly record.
 */
export const syntheticCount = (st: Store, sp: Sparse, co: number): number =>
  co > 0 ? countOver([{ H: highestOf(st, sp.layout === "own"), sp }], co) : 0;

/**
 * The synthetic samples the page's correction of a series adds: per time column when it has columns
 * (each column is corrected on its own, see series.ts), otherwise the whole merge.
 */
export const costOfView = (st: Store, sp: Sparse, cols: { sparse: Sparse }[], co: number): number => {
  if (!(co > 0)) return 0;
  const parts = cols.length ? cols.map((c) => ({ H: highestOf(st, c.sparse.layout === "own"), sp: c.sparse })) : [{ H: highestOf(st, sp.layout === "own"), sp }];
  return countOver(parts, co);
};

// --- coordinated-omission correction, on the merge layout ----------------------------------
// The library's copyCorrectedForCoordinatedOmission, written out on sparse counts: every recorded
// bucket (value v, count c) is also recorded at v - k*co for each k while the result stays at or
// above co. The synthetic values of a bucket are generated when its counts are corrected, so the work
// and the memory follow the occupied buckets and their synthetic samples. (A table of the targets of
// every bucket of the domain, as before, grew with the largest value of the file, not with the counts.)

export interface Corrector {
  co: number;
  /** value of each bucket of the merge layout (highest equivalent value, as the library iterates it) */
  value: Float64Array;
  layout: Store["layoutMerged"];
}

export const correctorOf = (st: Store, co: number): Corrector => ({ co, value: highestOf(st, false), layout: st.layoutMerged });

/**
 * The corrected counts of a merged-layout sparse histogram, with the max and min the library's copy
 * would hold. `dense` is scratch of store.denseLenMerged, left zeroed.
 *
 * The min follows the library's minNonZeroValue: a synthetic value lowers it to its floor (the
 * library's unit on the merge layout is 1), so a fractional synthetic value 5.75 gives 5.
 */
export const correctSparse = (cor: Corrector, sp: Sparse, dense: Dense): Sparse => {
  const { co, value, layout: L } = cor;
  let max = 0;
  let min = Number.MAX_SAFE_INTEGER;
  for (let q = 0; q < sp.ix.length; q++) {
    const j = sp.ix[q];
    const c = sp.cn[q];
    dense.add(j, c);
    const v = value[j];
    if (v > max) max = v;
    if (v !== 0 && v < min) min = v;
    for (let m = v - co; m >= co; m -= co) {
      dense.add(L.countsArrayIndex(m), c);
      if (m < min) min = Math.floor(m);
    }
  }
  return { ...compactDense(dense), max, min };
};

/**
 * The bucket count that the library's copy of a merged-layout histogram has: the copy takes the
 * source's highest trackable value, which a source built from these buckets grows to hold its top bucket.
 */
export const copyBucketCount = (st: Store, sp: Sparse): number => {
  // the same as recording the top bucket's value into a fresh histogram, from the cached template
  const t = templateOf(st.geometry.digits);
  const top = sp.ix.length ? st.layoutMerged.valueFromIndex(sp.ix[sp.ix.length - 1]) : 0;
  const hr = t.highestEquivalentValue(t.valueFromIndex(t.countsArrayLength - 1));
  return top > hr ? t.getBucketsNeededToCoverValue(top) : t.bucketCount;
};

export const replayMaxMin = (digits: number, items: Item[]) => replayCore(digits, items.length, (q, it) => Object.assign(it, items[q]));

/**
 * The correction at one expected interval, for the sensitivity rows, which use several expected
 * intervals. Yields every few buckets, so a stale selection stops early.
 */
export const correctOnTheFly = async (st: Store, sp: Sparse, co: number, scratch: Scratch, ctx: Ctx): Promise<Sparse> => {
  const { value, layout: L } = correctorOf(st, co);
  const dense = scratch.merged;
  let total = 0;
  let max = 0;
  let min = Number.MAX_SAFE_INTEGER;
  for (let q = 0; q < sp.ix.length; q++) {
    const j = sp.ix[q];
    const c = sp.cn[q];
    dense.add(j, c);
    total += c;
    const v = value[j];
    if (v > max) max = v;
    if (v !== 0 && v < min) min = v;
    for (let m = v - co; m >= co; m -= co) {
      dense.add(L.countsArrayIndex(m), c);
      total += c;
      if (m < min) min = Math.floor(m);
    }
    if ((q & 31) === 31) await checkpoint(ctx);
  }
  return { ...compactDense(dense), total, max, min };
};
