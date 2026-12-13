// the merges the page needs, computed from the store's typed arrays.
//
// A merge is an exact sum of bucket counts over the selected intervals, which is what
// JsHistogram.add() does. Two things make the result the library's own:
//  - a merge of one interval is that interval's histogram (its own bucket layout); a merge of
//    several is recorded on the merge layout (lowest value 1), as add() always did;
//  - the merged max and min are replayed through add()'s rules (see mergedMaxMin): add() copies
//    them exactly or as bucket lows, depending on bucket counts and on the order of the merge.
// Percentiles are read from the merged counts with the library's rounding (valuesAt), never
// averaged. Work is done in slices and yields to the event loop; a stale query throws STALE.
import { build } from "hdr-histogram-js";
import type { JsHistogram } from "hdr-histogram-js";
import type { Store } from "./store";
import type { Level, SeriesIndex } from "./pyramid";
import { PERCENTILES } from "./data";

export const STALE = "stale";
export interface Ctx {
  /** False once a newer query has started: the running one stops at its next slice. */
  live: () => boolean;
}

const SLICE_MS = 12;
let sliceStart = 0;
/** Gives the main thread back every few milliseconds, so input and paints keep up. */
export const checkpoint = async (ctx: Ctx): Promise<void> => {
  if (performance.now() - sliceStart < SLICE_MS) return;
  // a message, not setTimeout: a timeout is clamped to 4 ms after a few nested calls
  await new Promise<void>((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => resolve();
    ch.port2.postMessage(null);
  });
  sliceStart = performance.now();
  if (!ctx.live()) throw new Error(STALE);
};

/**
 * Dense counts over a bucket domain, with two reusable buffers for the sparse result of a
 * compaction. Adds are plain: a bitmap of touched buckets cost more per add than it saved.
 */
export class Dense {
  readonly cn: Float64Array;
  readonly tIx: Uint32Array;
  readonly tCn: Float64Array;
  constructor(len: number) {
    this.cn = new Float64Array(len);
    this.tIx = new Uint32Array(len);
    this.tCn = new Float64Array(len);
  }
  add(j: number, c: number) {
    this.cn[j] += c;
  }
}

/** Scratch space for one query: dense counts on each layout, zeroed between merges. */
export interface Scratch {
  own: Dense;
  merged: Dense;
}
export const scratchOf = (st: Store): Scratch => ({
  own: new Dense(st.denseLenOwn),
  merged: new Dense(st.denseLenMerged),
});

/**
 * Intervals of one series (or of all, when series < 0) that start in [from, to). In file order,
 * or in time order (ties keep file order) when byTime.
 */
export const select = (st: Store, series: number, from: number, to: number, hasTime: boolean, byTime: boolean): Uint32Array => {
  // with a time axis, st.order is sorted by start: the range is one slice of it, found by search
  const lo = hasTime ? lowerBound(st, from) : 0;
  const hi = hasTime ? lowerBound(st, to) : st.n;
  if (byTime) {
    // st.order is already in time order (ties in file order): the selection is a filter of it
    let count = 0;
    for (let k = lo; k < hi; k++) if (series < 0 || st.series[st.order[k]] === series) count++;
    const sel = new Uint32Array(count);
    let q = 0;
    for (let k = lo; k < hi; k++) {
      const i = st.order[k];
      if (series < 0 || st.series[i] === series) sel[q++] = i;
    }
    return sel;
  }
  // file order: mark the members, then read the marks in index order (no sort of the selection)
  const mark = new Uint8Array(st.n);
  let count = 0;
  for (let k = lo; k < hi; k++) {
    const i = st.order[k];
    if (series < 0 || st.series[i] === series) {
      mark[i] = 1;
      count++;
    }
  }
  const sel = new Uint32Array(count);
  let q = 0;
  for (let i = 0; i < st.n; i++) if (mark[i] === 1) sel[q++] = i;
  return sel;
};

/** The first position in st.order whose start is at least t. */
const lowerBound =(st: Store, t: number): number => {
  let lo = 0;
  let hi = st.n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (st.start[st.order[mid]] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/** The counts of a merge, as sorted (index, count) pairs, with the merge's max and min. */
export interface Sparse {
  ix: Uint32Array;
  cn: Float64Array;
  total: number;
  max: number;
  min: number;
  layout: "own" | "merged";
}

/** templateOf: a histogram built once per precision, used for the layout functions of add()'s rules. */
const templates = new Map<number, JsHistogram>();
export const templateOf = (digits: number): JsHistogram => {
  let t = templates.get(digits);
  if (!t) {
    t = build({ numberOfSignificantValueDigits: digits as 3, bitBucketSize: 64, autoResize: true }) as JsHistogram;
    templates.set(digits, t);
  }
  return t;
};

/** One histogram of a merge: its bucket count, max, min and total, and the layout of its buckets. */
export interface Item {
  bc: number;
  max: number;
  min: number;
  total: number;
  lay: JsHistogram;
  unit: number;
}

/**
 * JsHistogram.add()'s max and min for merging the n items `fill` describes, in order. add() copies
 * both exactly when the other histogram has the same bucket count (and layout), and otherwise
 * records the bucket lows of the other's extremes.
 */
export const replayCore = (digits: number, n: number, fill: (q: number, it: Item) => void): { max: number; min: number } => {
  const t = templateOf(digits);
  const hrOf = (len: number) => t.highestEquivalentValue(t.valueFromIndex(len - 1));
  let bc = t.bucketCount;
  let len = t.countsArrayLength;
  let hr = hrOf(len);
  let max = 0;
  let min = Number.MAX_SAFE_INTEGER;
  const it: Item = { bc: 0, max: 0, min: 0, total: 0, lay: t, unit: 0 };
  for (let q = 0; q < n; q++) {
    fill(q, it);
    // the accumulator grows to hold the item's max: its bucket count and length depend on that value alone
    if (hr < it.max) {
      bc = t.getBucketsNeededToCoverValue(it.max);
      len = t.determineArrayLengthNeeded(it.max);
      hr = hrOf(len);
    }
    const sameLayout = bc === it.bc && it.unit === 0 && t.subBucketCount === it.lay.subBucketCount;
    if (sameLayout) {
      if (it.max > max) max = it.max;
      if (it.min < min) min = it.min;
    } else if (it.total > 0) {
      const lay = it.lay;
      const hiLow = lay.valueFromIndex(lay.countsArrayIndex(it.max));
      const loLow = lay.valueFromIndex(lay.countsArrayIndex(it.min));
      if (hiLow > max) max = hiLow;
      if (loLow < min) min = loLow;
    }
  }
  return { max, min };
};

/** A layout for an interval's own precision, on the dataset's unit (the library's bucket lows are taken on it). */
const itemLayouts = new Map<number, JsHistogram>();
const itemLayout = (digits: number, unit: number): JsHistogram => {
  const key = digits * 64 + unit;
  let t = itemLayouts.get(key);
  if (!t) {
    t = build({
      numberOfSignificantValueDigits: digits as 3,
      lowestDiscernibleValue: 2 ** unit,
      highestTrackableValue: 2 ** (unit + 1),
      bitBucketSize: 64,
      autoResize: true,
    }) as JsHistogram;
    itemLayouts.set(key, t);
  }
  return t;
};

/** The max and min of merging the given intervals of the store, in file order. */
export const mergedMaxMin = (st: Store, sel: Uint32Array): { max: number; min: number } =>
  replayCore(st.geometry.digits, sel.length, (q, it) => {
    const i = sel[q];
    it.bc = st.bc[i];
    it.max = st.max[i];
    it.min = st.min[i];
    it.total = st.total[i];
    it.lay = itemLayout(st.digits[i], st.unitMagnitude[i]);
    it.unit = st.unitMagnitude[i];
  });

/** Merges the selected intervals. `scratch` is zeroed again when this returns. */
export const merge = async (st: Store, sel: Uint32Array, scratch: Scratch, ctx: Ctx): Promise<Sparse> => {
  const own = sel.length === 1;
  const d = own ? scratch.own : scratch.merged;
  let lo = d.cn.length, hi = -1;
  for (let q = 0; q < sel.length; q++) {
    const i = sel[q];
    const seg = st.segs[st.seg[i]];
    const ix = own ? seg.ix : seg.ixM;
    const cn = seg.cn;
    const k0 = st.entOff[i], e = k0 + st.entLen[i];
    for (let k = k0; k < e; k++) d.add(ix[k], cn[k]);
    // an interval's indexes are ascending: its first and last are its span
    if (e > k0) {
      if (ix[k0] < lo) lo = ix[k0];
      if (ix[e - 1] > hi) hi = ix[e - 1];
    }
    if ((q & 255) === 255) await checkpoint(ctx);
  }
  const sp = compactDense(d, lo, hi + 1);
  if (own) {
    // a single interval keeps its own layout, max and min
    const i = sel[0];
    return { ...sp, max: st.max[i], min: st.min[i], layout: "own" };
  }
  // several intervals (or none) are recorded on the merge layout, and their max and min are replayed
  const mm = mergedMaxMin(st, sel);
  return { ...sp, max: mm.max, min: mm.min, layout: "merged" };
};

/** The library's percentile rounding: how many recorded values a percentile must reach. */
const countAtPercentile = (p: number, total: number): number => {
  const rp = Math.max(Math.min(p, 100), 0);
  const fp = (rp / 100) * total;
  const ulp = Math.pow(2, Math.floor(Math.log2(fp)) - 52);
  return Math.max(Math.ceil(fp - ulp), 1);
};

/** The layout a merge's bucket indexes are on. */
const layoutOfSparse = (st: Store, sp: Sparse): JsHistogram => (sp.layout === "own" ? st.layoutOwn : st.layoutMerged);

/**
 * The values at several percentiles, as JsHistogram.getValuesAtPercentiles reports them:
 * one scan of the sorted counts, the highest equivalent value of the bucket reaching the count.
 */
export const valuesAt = (st: Store, sp: Sparse, pcts: number[]): number[] => {
  const lay = layoutOfSparse(st, sp);
  const n = pcts.length;
  const res = new Array<number>(n).fill(0);
  const thresholds = new Array<number>(n);
  // the usual request is in ascending order: then the percentiles are met in the order they are asked
  let ascending = true;
  for (let i = 0; i < n; i++) {
    thresholds[i] = countAtPercentile(pcts[i], sp.total);
    if (Number.isNaN(thresholds[i]) || (i > 0 && thresholds[i] < thresholds[i - 1])) ascending = false;
  }
  // the requested percentiles, by the count each one must reach; a NaN percentile stays at 0
  const order = ascending
    ? null
    : thresholds
        .map((_, pos) => pos)
        .filter((pos) => !Number.isNaN(thresholds[pos]))
        .sort((a, b) => thresholds[a] - thresholds[b]);
  const count = order ? order.length : n;
  const { ix, cn } = sp;
  let next = 0;
  let acc = 0;
  let need = count > 0 ? thresholds[order ? order[0] : 0] : Infinity;
  for (let k = 0; k < ix.length && next < count; k++) {
    acc += cn[k];
    while (acc >= need) {
      const pos = order ? order[next] : next;
      const value = lay.valueFromIndex(ix[k]);
      res[pos] = pcts[pos] === 0 ? lay.lowestEquivalentValue(value) : lay.highestEquivalentValue(value);
      next++;
      if (next >= count) break;
      need = thresholds[order ? order[next] : next];
    }
  }
  return res;
};

/** (value, count) pairs of a merge: the shape binsOf() gave for a JsHistogram. */
// the value of each bucket index, per layout: built once per store, so a column's pairs are lookups
const valueTables = new WeakMap<Store, { own: Float64Array; merged: Float64Array }>();
const valueTableOf = (st: Store, sp: Sparse): Float64Array => {
  let t = valueTables.get(st);
  if (!t) {
    const of = (lay: JsHistogram, len: number) => {
      const out = new Float64Array(len);
      for (let j = 0; j < len; j++) out[j] = lay.valueFromIndex(j);
      return out;
    };
    valueTables.set(st, (t = { own: of(st.layoutOwn, st.denseLenOwn), merged: of(st.layoutMerged, st.denseLenMerged) }));
  }
  return sp.layout === "own" ? t.own : t.merged;
};

export const pairsOf = (st: Store, sp: Sparse): Float64Array => {
  const vt = valueTableOf(st, sp);
  const out = new Float64Array(sp.ix.length * 2);
  for (let k = 0; k < sp.ix.length; k++) {
    out[2 * k] = vt[sp.ix[k]];
    out[2 * k + 1] = sp.cn[k];
  }
  return out;
};

/**
 * A JsHistogram with the merge's counts, on the merge's layout. Max and min are set to the
 * merge's own values, which the library would have ended with (see mergedMaxMin).
 */
export const toHistogram = (st: Store, sp: Sparse): JsHistogram => {
  const own = sp.layout === "own";
  const h = build({
    numberOfSignificantValueDigits: st.geometry.digits as 3,
    lowestDiscernibleValue: own ? 2 ** st.geometry.unitMagnitude : 1,
    highestTrackableValue: own ? 2 ** (st.geometry.unitMagnitude + 1) : 2,
    // plain 64-bit counts: recording into a packed histogram and reading its percentiles cost about
    // four times as much, and the page builds one per series on every query
    bitBucketSize: 64,
    autoResize: true,
  }) as JsHistogram;
  const lay = layoutOfSparse(st, sp);
  for (let k = 0; k < sp.ix.length; k++) h.recordValueWithCount(lay.valueFromIndex(sp.ix[k]), sp.cn[k]);
  h.maxValue = sp.max;
  h.minNonZeroValue = sp.min;
  return h;
};

/** One time slot of a series (or of all of them): what the time charts and tables read. */
export interface Column {
  t0: number;
  t1: number;
  /** the slot's merged counts, as merged (before any correction) */
  sparse: Sparse;
  count: number;
  /** values at PERCENTILES */
  p: number[];
  max: number;
  /** (value, count) pairs */
  readonly bins: Float64Array;
  /** The slot as a JsHistogram, built when first read (only some views need it). */
  readonly h: JsHistogram;
}

export const column = (st: Store, sp: Sparse, t0: number, t1: number): Column => {
  let h: JsHistogram | null = null;
  let bins: Float64Array | null = null;
  return {
    t0,
    t1,
    sparse: sp,
    count: sp.total,
    p: valuesAt(st, sp, PERCENTILES),
    max: sp.max,
    // built when first read: a page without an SLO threshold never reads a column's pairs
    get bins() {
      return (bins ??= pairsOf(st, sp));
    },
    get h() {
      return (h ??= toHistogram(st, sp));
    },
  };
};

/**
 * The slots of a time-ordered selection, grouped as the page has always grouped them: intervals
 * whose start rounds to the same millisecond share a slot, and `group` neighbouring slots make one
 * column (neighbouring slots are merged past maxCols, never dropped). Returns each column's
 * member range in `sel`, and the rounded start of its first slot.
 */
export const windowsOf = (st: Store, sel: Uint32Array, maxCols: number): { from: number[]; to: number[]; key: number[] } => {
  // slot boundaries: a new slot where the rounded start changes
  const slots: number[] = [];
  let last = Number.NaN;
  for (let q = 0; q < sel.length; q++) {
    const k = Math.round(st.start[sel[q]]);
    if (k !== last) slots.push(q);
    last = k;
  }
  slots.push(sel.length);
  const nSlots = slots.length - 1;
  // as many windows as maxCols allows; each takes floor or ceil of nSlots / windows slots
  const windows = Math.min(nSlots, Math.max(1, maxCols));
  const out = { from: [] as number[], to: [] as number[], key: [] as number[] };
  for (let w = 0; w < windows; w++) {
    const s0 = Math.floor((w * nSlots) / windows);
    const s1 = Math.floor(((w + 1) * nSlots) / windows);
    out.from.push(slots[s0]);
    out.to.push(slots[s1]);
    out.key.push(Math.round(st.start[sel[slots[s0]]]));
  }
  return out;
};

/**
 * Adds the counts of the series' intervals at positions [a, b) of its time order to `dense` (merge
 * layout): aligned pyramid blocks, largest first, and the raw intervals between them.
 */
export const addRun = (st: Store, si: SeriesIndex, a: number, b: number, dense: Dense, span?: { lo: number; hi: number }): void => {
  let x = a;
  let lo = dense.cn.length, hi = -1;
  while (x < b) {
    // the largest block that starts at x and ends inside the run
    let lv: Level | null = null;
    for (let l = si.levels.length - 1; l >= 0; l--) {
      const cand = si.levels[l];
      if (x % cand.size === 0 && x + cand.size <= b) {
        lv = cand;
        break;
      }
    }
    if (lv) {
      const blk = x / lv.size;
      const k0 = lv.off[blk], e = lv.off[blk + 1];
      for (let k = k0; k < e; k++) dense.add(lv.ix[k], lv.cn[k]);
      if (e > k0) {
        if (lv.ix[k0] < lo) lo = lv.ix[k0];
        if (lv.ix[e - 1] > hi) hi = lv.ix[e - 1];
      }
      x += lv.size;
    } else {
      const i = si.order[x];
      const seg = st.segs[st.seg[i]];
      const k0 = st.entOff[i], e = k0 + st.entLen[i];
      for (let k = k0; k < e; k++) dense.add(seg.ixM[k], seg.cn[k]);
      if (e > k0) {
        if (seg.ixM[k0] < lo) lo = seg.ixM[k0];
        if (seg.ixM[e - 1] > hi) hi = seg.ixM[e - 1];
      }
      x++;
    }
  }
  if (span) {
    span.lo = lo;
    span.hi = hi;
  }
};

/** The first position of a series' time order whose start is at least t. */
export const seriesPos = (si: SeriesIndex, t: number): number => {
  let lo = 0;
  let hi = si.starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (si.starts[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/** One merged histogram per time slot (see windowsOf). `sel` must be in time order. */
export const columnsOf = async (
  st: Store,
  sel: Uint32Array,
  maxCols: number,
  scratch: Scratch,
  ctx: Ctx,
  /** the series' pyramid index, and the position of sel[0] in its time order */
  pyr?: { si: SeriesIndex; base: number },
): Promise<Column[]> => {
  const w = windowsOf(st, sel, maxCols);
  const cols: Column[] = [];
  for (let c = 0; c < w.from.length; c++) {
    const members = sel.subarray(w.from[c], w.to[c]);
    const sp = pyr && members.length > 1 ? mergeRun(st, pyr.si, pyr.base + w.from[c], members, scratch) : await merge(st, members, scratch, ctx);
    if (sp.total > 0) {
      let t1 = Number.NEGATIVE_INFINITY;
      for (const i of members) if (st.end[i] > t1) t1 = st.end[i];
      cols.push(column(st, sp, st.start[members[0]], t1));
    }
    await checkpoint(ctx);
  }
  return cols;
};

/**
 * The non-zero buckets of a dense scratch on the merge layout, in index order; the scratch is cleared
 * as they are read. A caller that knows the span [from, to) of what it added (the first and last index
 * of each ascending list) passes it, so the scan is that span and not the whole domain.
 */
export const compactDense = (d: Dense, from = 0, to = d.cn.length): Sparse => {
  const { cn, tIx, tCn } = d;
  let n = 0;
  let total = 0;
  for (let j = from; j < to; j++) {
    const v = cn[j];
    if (v === 0) continue;
    tIx[n] = j;
    tCn[n] = v;
    total += v;
    cn[j] = 0;
    n++;
  }
  return { ix: tIx.slice(0, n), cn: tCn.slice(0, n), total, max: 0, min: Number.MAX_SAFE_INTEGER, layout: "merged" };
};

/** Adds sparse counts on the merge layout: the sum of the parts. */
export const sumSparse = (parts: Sparse[], dense: Dense): Sparse => {
  let lo = dense.cn.length, hi = -1;
  for (const part of parts) {
    const n = part.ix.length;
    if (n === 0) continue;
    for (let q = 0; q < n; q++) dense.add(part.ix[q], part.cn[q]);
    // a merge's indexes are ascending (its percentiles are read in that order)
    if (part.ix[0] < lo) lo = part.ix[0];
    if (part.ix[n - 1] > hi) hi = part.ix[n - 1];
  }
  return compactDense(dense, lo, hi + 1);
};

/** A single-interval column is on its own layout; its buckets move to the merge layout, as add() does. */
// where each bucket of the own layout lands on the merge layout: built once per store
const remapTables = new WeakMap<Store, Uint32Array>();
const remapTableOf = (st: Store): Uint32Array => {
  let t = remapTables.get(st);
  if (!t) {
    t = new Uint32Array(st.denseLenOwn);
    for (let j = 0; j < t.length; j++) t[j] = st.layoutMerged.countsArrayIndex(st.layoutOwn.valueFromIndex(j));
    remapTables.set(st, t);
  }
  return t;
};

export const remapOwn = (st: Store, sp: Sparse): Sparse => {
  const ix = new Uint32Array(sp.ix.length);
  const to = remapTableOf(st);
  for (let q = 0; q < sp.ix.length; q++) ix[q] = to[sp.ix[q]];
  return { ix, cn: sp.cn, total: sp.total, max: sp.max, min: sp.min, layout: "merged" };
};

const runSpan = { lo: 0, hi: -1 };
/** The merge of a run of a series' time order, from the pyramid. Its max and min are replayed over the members. */
const mergeRun = (st: Store, si: SeriesIndex, from: number, members: Uint32Array, scratch: Scratch): Sparse => {
  addRun(st, si, from, from + members.length, scratch.merged, runSpan);
  const sp = compactDense(scratch.merged, runSpan.lo, runSpan.hi + 1);
  const mm = mergedMaxMin(st, members);
  return { ...sp, max: mm.max, min: mm.min };
};

/**
 * The merge of intervals that are already merged into time columns: the columns partition the
 * same intervals, so their counts sum to the whole (one pass over the entries less). `byFile` is
 * the selection in file order: the max and min are replayed over it.
 */
export const wholeOf = (st: Store, cols: Column[], byFile: Uint32Array, dense: Dense): Sparse => {
  const parts = cols.map((c) => (c.sparse.layout === "merged" ? c.sparse : remapOwn(st, c.sparse)));
  const sum = sumSparse(parts, dense);
  const mm = mergedMaxMin(st, byFile);
  return { ...sum, max: mm.max, min: mm.min };
};

