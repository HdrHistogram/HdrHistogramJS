// The data of one series as the page shows it: its merged histogram, its bins and its time
// columns, as recorded, and under a coordinated-omission correction. No DOM here.
import type { JsHistogram } from "hdr-histogram-js";
import { PERCENTILES, Bins, binsOf } from "./data";
import type { Store } from "./store";
import { Column, Ctx, Item, Scratch, Sparse, checkpoint, column, columnsOf, merge, pairsOf, remapOwn, seriesPos, select, sumSparse, toHistogram, wholeOf, windowsOf, mergedMaxMin } from "./query";
import { copyBucketCount, correctSparse, correctorOf, replayMaxMin } from "./correction";

export interface SeriesView {
  name: string;
  color: string;
  h: JsHistogram;
  bins: Bins;
  cols: Column[];
  /** Set when a coordinated-omission correction is applied: the same series as recorded. */
  raw?: SeriesView;
  /** The merged counts as recorded (for corrections). */
  sp?: Sparse;
}

/** What a series is drawn from: the store, the scratch space and the stale check of the query. */
export interface Env {
  store: Store;
  scratch: Scratch;
  ctx: Ctx;
  digits: number;
  hasTime: boolean;
}

/** The intervals of one series (or of all, when series < 0) that start in [from, to). */
export interface Spec {
  series: number;
  from: number;
  to: number;
}

/** A series as recorded: its merged histogram, its bins and (with a time axis) its time columns. */
export const rawSeries = async (name: string, color: string, spec: Spec, env: Env, maxCols = 240): Promise<SeriesView> => {
  const st = env.store;
  const { series, from, to } = spec;
  const byFile = select(st, series, from, to, env.hasTime, false);
  // with a time axis the columns are merged first, and the whole is their sum (one pass less)
  const byTime = env.hasTime && byFile.length > 1 ? select(st, series, from, to, env.hasTime, true) : null;
  // with a pyramid, the columns of one series take their blocks from it (see query.ts addRun)
  const si = st.pyramid && series >= 0 ? st.pyramid.series[series] : null;
  const cols = byTime ? await columnsOf(st, byTime, maxCols, env.scratch, env.ctx, si ? { si, base: seriesPos(si, from) } : undefined) : [];
  const sp = cols.length ? wholeOf(st, cols, byFile, env.scratch.merged) : await merge(st, byFile, env.scratch, env.ctx);
  const h = toHistogram(st, sp);
  return { name, color, h, bins: pairsOf(st, sp), cols, sp };
};

/** What the All view needs besides the series' counts: its time columns, and the max and min replayed over their members. */
export interface AllFrame {
  key: number[];
  t0: Float64Array;
  t1: Float64Array;
  max: Float64Array;
  min: Float64Array;
  whole: { max: number; min: number };
}

/**
 * The frame of the All view for a range, or null when it cannot be summed from the series (no time
 * axis, more slots than columns, or a column of a single interval). It reads the intervals' metadata
 * only, so it can be prepared while the series are still being computed elsewhere.
 */
export const allFrame = (spec: Spec, env: Env, maxCols = 240): AllFrame | null => {
  const st = env.store;
  const { from, to } = spec;
  if (!env.hasTime) return null;
  const byTime = select(st, -1, from, to, env.hasTime, true);
  const w = windowsOf(st, byTime, maxCols);
  const n = w.key.length;
  if (n === 0 || n > maxCols) return null;
  for (let c = 0; c < n; c++) if (w.to[c] - w.from[c] < 2) return null;
  const f: AllFrame = { key: w.key, t0: new Float64Array(n), t1: new Float64Array(n), max: new Float64Array(n), min: new Float64Array(n), whole: { max: 0, min: 0 } };
  for (let c = 0; c < n; c++) {
    const members = byTime.subarray(w.from[c], w.to[c]);
    const mm = mergedMaxMin(st, members);
    let t1 = Number.NEGATIVE_INFINITY;
    for (const i of members) if (st.end[i] > t1) t1 = st.end[i];
    f.t0[c] = st.start[members[0]];
    f.t1[c] = t1;
    f.max[c] = mm.max;
    f.min[c] = mm.min;
  }
  f.whole = mergedMaxMin(st, select(st, -1, from, to, env.hasTime, false));
  return f;
};

/**
 * The All-series view, summed from the per-series views (raw, as recorded) of the same range. When
 * every series cuts the range into the same time columns, the All column of a window is the sum of
 * the series' columns in it: the same counts, without a second pass over the intervals. Max and min
 * are replayed over the window's members, as merge() does (the frame). Returns null when the windows
 * differ. A frame prepared ahead for the same range and maxCols can be passed in.
 */
export const allFromParts = async (name: string, color: string, spec: Spec, env: Env, parts: SeriesView[], maxCols = 240, ahead?: AllFrame | null): Promise<SeriesView | null> => {
  const st = env.store;
  const f = ahead !== undefined ? ahead : allFrame(spec, env, maxCols);
  if (!f) return null;
  const n = f.key.length;
  const sameWindows = parts.every((p) => p.cols.length === n && p.cols.every((c, i) => Math.round(c.t0) === f.key[i]));
  if (!sameWindows) return null;
  const dense = env.scratch.merged;
  const merged = (sp: Sparse) => (sp.layout === "merged" ? sp : remapOwn(st, sp));
  const cols: Column[] = [];
  for (let c = 0; c < n; c++) {
    const sum = sumSparse(parts.map((p) => merged(p.cols[c].sparse)), dense);
    cols.push(column(st, { ...sum, max: f.max[c], min: f.min[c] }, f.t0[c], f.t1[c]));
    await checkpoint(env.ctx);
  }
  const whole: Sparse = { ...sumSparse(cols.map((c) => c.sparse), dense), max: f.whole.max, min: f.whole.min };
  return { name, color, h: toHistogram(st, whole), bins: pairsOf(st, whole), cols, sp: whole };
};

/** The same series under a coordinated-omission correction (co > 0); as recorded otherwise. */
export const withCorrection = async (raw: SeriesView, env: Env, co: number): Promise<SeriesView> => {
  if (!(co > 0) || !raw.sp) return raw;
  return { name: raw.name, color: raw.color, ...(await correctedOf(env.store, raw.sp, raw.cols, co, env)), raw };
};

/**
 * The correction of a series, as the page has always computed it: each time column corrected on
 * its own, and the series is the library merge of the corrected columns. Columns on the merge
 * layout are corrected on sparse counts (exact, see correctSparse); a column of a single interval
 * is on its own layout and keeps the library's copy, with its buckets moved to the merge layout.
 */
const correctedOf = async (st: Store, sp: Sparse, cols: Column[], co: number, env: Env): Promise<{ h: JsHistogram; bins: Float64Array; cols: Column[] }> => {
  if (!cols.length) {
    const ch = toHistogram(st, sp).copyCorrectedForCoordinatedOmission(co) as JsHistogram;
    return { h: ch, bins: binsOf(ch), cols: [] };
  }
  const cor = correctorOf(st, co);
  const items: Item[] = [];
  const parts: Sparse[] = [];
  const outCols: Column[] = [];
  for (const c of cols) {
    await checkpoint(env.ctx);
    if (c.sparse.layout === "merged") {
      const cs = correctSparse(cor, c.sparse, env.scratch.merged);
      items.push({ bc: copyBucketCount(st, c.sparse), max: cs.max, min: cs.min, total: cs.total, lay: st.layoutMerged, unit: 0 });
      parts.push(cs);
      outCols.push(column(st, cs, c.t0, c.t1));
      continue;
    }
    const ch = toHistogram(st, c.sparse).copyCorrectedForCoordinatedOmission(co) as JsHistogram;
    items.push({ bc: ch.bucketCount, max: ch.maxValue, min: ch.minNonZeroValue, total: ch.totalCount, lay: st.layoutOwn, unit: st.geometry.unitMagnitude });
    const ix: number[] = [], cn: number[] = [];
    for (let i = ch.nextNonZeroIndex(0); i >= 0; i = ch.nextNonZeroIndex(i + 1)) {
      ix.push(st.layoutMerged.countsArrayIndex(ch.valueFromIndex(i)));
      cn.push(ch.getCountAtIndex(i));
    }
    parts.push({ ix: Uint32Array.from(ix), cn: Float64Array.from(cn), total: ch.totalCount, max: ch.maxValue, min: ch.minNonZeroValue, layout: "merged" });
    outCols.push({ t0: c.t0, t1: c.t1, sparse: c.sparse, count: ch.totalCount, p: ch.getValuesAtPercentiles(...PERCENTILES), max: ch.maxValue, bins: binsOf(ch), h: ch });
  }
  const sum = sumSparse(parts, env.scratch.merged);
  const mm = replayMaxMin(st.geometry.digits, items);
  const whole: Sparse = { ...sum, max: mm.max, min: mm.min };
  const h = toHistogram(st, whole);
  return { h, bins: pairsOf(st, whole), cols: outCols };
};
