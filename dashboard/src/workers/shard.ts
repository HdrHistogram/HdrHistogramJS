// The per-series half of the query layer, as a worker runs it. A shard is one series' intervals
// with their bucket pairs, in the file order they have in the whole store, so the max/min replay
// and every sum are the same as on the main thread. The worker runs the page's own rawSeries() on
// its shard: the answer is the page's answer, not a second implementation.
import { build, type JsHistogram } from "hdr-histogram-js";
import type { Geometry } from "../load/types";
import type { Store } from "../store";

/** A store segment (its shape as store.ts keeps it). */
type Segment = { ix: Uint16Array | Uint32Array; ixM: Uint16Array | Uint32Array; cn: Uint16Array | Uint32Array };
import { rawSeries, allFromParts, type AllFrame, type Env, type SeriesView } from "../series";
import { scratchOf, toHistogram, type Column, type Ctx, type Sparse } from "../query";

/** One series of a store, as it travels to a worker (typed arrays only: transferable). */
export interface ShardMeta {
  series: number;
  n: number;
  hasTime: boolean;
  geometry: Geometry;
  denseLenOwn: number;
  denseLenMerged: number;
  /** the interval's index in the whole store: the file order the replay follows */
  gi: Uint32Array;
  start: Float64Array;
  end: Float64Array;
  total: Float64Array;
  max: Float64Array;
  min: Float64Array;
  bc: Uint8Array;
  digits: Uint8Array;
  unitMagnitude: Uint8Array;
  entOff: Uint32Array;
  entLen: Uint32Array;
  ix: Uint16Array | Uint32Array;
  ixM: Uint16Array | Uint32Array;
  cn: Uint16Array | Uint32Array;
}

/** A sparse merge as plain data. */
export interface PlainSparse {
  ix: Uint32Array;
  cn: Float64Array;
  total: number;
  max: number;
  min: number;
  layout: "own" | "merged";
}

export interface PlainColumn {
  t0: number;
  t1: number;
  count: number;
  p: number[];
  max: number;
  bins: Float64Array;
  sparse: PlainSparse;
}

/** A series' answer to a raw request: what a SeriesView holds, without the JsHistograms. */
export interface RawReply {
  sp: PlainSparse;
  bins: Float64Array;
  cols: PlainColumn[];
}

/** The intervals of a range in one shard, in file order, with their pairs. */
export interface RowsReply {
  series: number;
  gi: Uint32Array;
  start: Float64Array;
  end: Float64Array;
  total: Float64Array;
  max: Float64Array;
  min: Float64Array;
  bc: Uint8Array;
  digits: Uint8Array;
  unitMagnitude: Uint8Array;
  entLen: Uint32Array;
  ix: Uint32Array;
  ixM: Uint32Array;
  cn: Uint32Array;
}

const plainOf = (sp: Sparse): PlainSparse => ({ ix: sp.ix, cn: sp.cn, total: sp.total, max: sp.max, min: sp.min, layout: sp.layout });
const sparseOf = (p: PlainSparse): Sparse => ({ ix: p.ix, cn: p.cn, total: p.total, max: p.max, min: p.min, layout: p.layout });

/** The two layouts a store needs, as the store module builds them (same parameters). */
const layoutsOf = (g: Geometry) => {
  const own = build({
    numberOfSignificantValueDigits: g.digits as 3,
    lowestDiscernibleValue: 2 ** g.unitMagnitude,
    highestTrackableValue: 2 ** (g.unitMagnitude + 1),
    bitBucketSize: 64,
    autoResize: true,
  }) as JsHistogram;
  const merged = build({ numberOfSignificantValueDigits: g.digits as 3, lowestDiscernibleValue: 1, highestTrackableValue: 2, bitBucketSize: 64, autoResize: true }) as JsHistogram;
  return { own, merged };
};

/** A store around the given arrays. The layouts are rebuilt here, from the geometry. */
const shellOf = (n: number, g: Geometry, lay: ReturnType<typeof layoutsOf>, denseLenOwn: number, denseLenMerged: number): Store => {
  const z = (): Float64Array => new Float64Array(n);
  return {
    n,
    start: z(),
    end: z(),
    total: z(),
    max: z(),
    min: z(),
    bc: new Uint8Array(n),
    digits: new Uint8Array(n),
    unitMagnitude: new Uint8Array(n),
    series: new Uint32Array(n),
    seg: new Uint32Array(n),
    entOff: new Uint32Array(n),
    entLen: new Uint32Array(n),
    segs: [],
    seriesNames: [],
    order: new Uint32Array(0),
    geometry: g,
    denseLenOwn,
    denseLenMerged,
    layoutOwn: lay.own,
    layoutMerged: lay.merged,
    pyramid: null,
  };
};

/** The order of a store: by start (ties in file order) with a time axis, else file order. */
const orderOf = (start: Float64Array, hasTime: boolean): Uint32Array => {
  const n = start.length;
  const order = new Uint32Array(n);
  for (let k = 0; k < n; k++) order[k] = k;
  if (hasTime) order.sort((a, b) => start[a] - start[b] || a - b);
  return order;
};

/** The widest kind of typed array among the parts (values are the same, only the width differs). */
const kindOf = (arrs: ArrayBufferView[]): "u16" | "u32" => (arrs.some((a) => a instanceof Uint32Array) ? "u32" : "u16");

/**
 * Splits a store by series. Each part keeps its intervals in file order and their pairs contiguous,
 * so a shard is a store of its own. The source store is only read.
 */
/** A segment that holds nothing: what a released segment becomes. */
const RELEASED: Segment = { ix: new Uint16Array(0), ixM: new Uint16Array(0), cn: new Uint16Array(0) };

/**
 * `release`: each source segment is dropped from the store as soon as its intervals are copied (the
 * intervals of a segment are contiguous in the store), so the peak is about one copy of the pairs,
 * not two. Only for a store nothing else reads while the shards are made.
 */
export const partitionStore = (st: Store, hasTime: boolean, release = false): ShardMeta[] => {
  const S = st.seriesNames.length;
  const count = new Uint32Array(S);
  const pairs = new Float64Array(S);
  for (let i = 0; i < st.n; i++) {
    count[st.series[i]]++;
    pairs[st.series[i]] += st.entLen[i];
  }
  const ixKind = kindOf(st.segs.map((s) => s.ix));
  const ixMKind = kindOf(st.segs.map((s) => s.ixM));
  const cnKind = kindOf(st.segs.map((s) => s.cn));
  const alloc = (kind: "u16" | "u32", n: number) => (kind === "u32" ? new Uint32Array(n) : new Uint16Array(n));
  const out: ShardMeta[] = [];
  const parts = Array.from({ length: S }, (_, s) => {
    const n = count[s];
    const p = pairs[s];
    return {
      series: s,
      n,
      hasTime,
      geometry: st.geometry,
      denseLenOwn: st.denseLenOwn,
      denseLenMerged: st.denseLenMerged,
      gi: new Uint32Array(n),
      start: new Float64Array(n),
      end: new Float64Array(n),
      total: new Float64Array(n),
      max: new Float64Array(n),
      min: new Float64Array(n),
      bc: new Uint8Array(n),
      digits: new Uint8Array(n),
      unitMagnitude: new Uint8Array(n),
      entOff: new Uint32Array(n),
      entLen: new Uint32Array(n),
      ix: alloc(ixKind, p),
      ixM: alloc(ixMKind, p),
      cn: alloc(cnKind, p),
      fill: 0,
      pairFill: 0,
    };
  });
  let curSeg = -1;
  for (let i = 0; i < st.n; i++) {
    if (release && st.seg[i] !== curSeg) {
      if (curSeg >= 0) st.segs[curSeg] = RELEASED;
      curSeg = st.seg[i];
    }
    const part = parts[st.series[i]];
    const k = part.fill++;
    const seg: Segment = st.segs[st.seg[i]];
    const len = st.entLen[i];
    const from = st.entOff[i];
    const at = part.pairFill;
    part.gi[k] = i;
    part.start[k] = st.start[i];
    part.end[k] = st.end[i];
    part.total[k] = st.total[i];
    part.max[k] = st.max[i];
    part.min[k] = st.min[i];
    part.bc[k] = st.bc[i];
    part.digits[k] = st.digits[i];
    part.unitMagnitude[k] = st.unitMagnitude[i];
    part.entOff[k] = at;
    part.entLen[k] = len;
    part.ix.set(seg.ix.subarray(from, from + len), at);
    part.ixM.set(seg.ixM.subarray(from, from + len), at);
    part.cn.set(seg.cn.subarray(from, from + len), at);
    part.pairFill += len;
  }
  if (release && curSeg >= 0) st.segs[curSeg] = RELEASED;
  for (const part of parts) {
    const { fill: _f, pairFill: _p, ...meta } = part;
    out.push(meta as ShardMeta);
  }
  return out;
};

/** A store of one shard, on its own: series 0, the series' file order, and the shard's pairs as one segment. */
export const shardStore = (m: ShardMeta): Store => {
  const lay = layoutsOf(m.geometry);
  const st = shellOf(m.n, m.geometry, lay, m.denseLenOwn, m.denseLenMerged);
  st.start = m.start;
  st.end = m.end;
  st.total = m.total;
  st.max = m.max;
  st.min = m.min;
  st.bc = m.bc;
  st.digits = m.digits;
  st.unitMagnitude = m.unitMagnitude;
  st.entOff = m.entOff;
  st.entLen = m.entLen;
  st.segs = [{ ix: m.ix, ixM: m.ixM, cn: m.cn }];
  st.seriesNames = ["shard"];
  st.order = orderOf(m.start, m.hasTime);
  return st;
};

/** The raw view of a shard's series for one range: the page's rawSeries(), as plain data. */
export const answerRaw = async (st: Store, hasTime: boolean, from: number, to: number, maxCols: number, live: () => boolean): Promise<RawReply> => {
  const ctx: Ctx = { live };
  const env: Env = { store: st, scratch: scratchOf(st), ctx, digits: st.geometry.digits, hasTime };
  const v = await rawSeries("", "", { series: 0, from, to }, env, maxCols);
  return {
    sp: plainOf(v.sp!),
    bins: v.bins,
    cols: v.cols.map((c) => ({ t0: c.t0, t1: c.t1, count: c.count, p: c.p, max: c.max, bins: c.bins, sparse: plainOf(c.sparse) })),
  };
};

/** The intervals of a shard that start in [from, to) (all of them without a time axis), in file order. */
export const answerRows = (st: Store, hasTime: boolean, series: number, from: number, to: number): RowsReply => {
  const keep: number[] = [];
  for (let i = 0; i < st.n; i++) if (!hasTime || (st.start[i] >= from && st.start[i] < to)) keep.push(i);
  let pairs = 0;
  for (const i of keep) pairs += st.entLen[i];
  const r: RowsReply = {
    series,
    gi: new Uint32Array(keep.length),
    start: new Float64Array(keep.length),
    end: new Float64Array(keep.length),
    total: new Float64Array(keep.length),
    max: new Float64Array(keep.length),
    min: new Float64Array(keep.length),
    bc: new Uint8Array(keep.length),
    digits: new Uint8Array(keep.length),
    unitMagnitude: new Uint8Array(keep.length),
    entLen: new Uint32Array(keep.length),
    ix: new Uint32Array(pairs),
    ixM: new Uint32Array(pairs),
    cn: new Uint32Array(pairs),
  };
  const seg = st.segs[0];
  let at = 0;
  keep.forEach((i, k) => {
    r.gi[k] = i;
    r.start[k] = st.start[i];
    r.end[k] = st.end[i];
    r.total[k] = st.total[i];
    r.max[k] = st.max[i];
    r.min[k] = st.min[i];
    r.bc[k] = st.bc[i];
    r.digits[k] = st.digits[i];
    r.unitMagnitude[k] = st.unitMagnitude[i];
    r.entLen[k] = st.entLen[i];
    for (let e = 0; e < st.entLen[i]; e++) {
      r.ix[at + e] = seg.ix[st.entOff[i] + e];
      r.ixM[at + e] = seg.ixM[st.entOff[i] + e];
      r.cn[at + e] = seg.cn[st.entOff[i] + e];
    }
    at += st.entLen[i];
  });
  return r;
};

/**
 * A store of the intervals gathered from the shards, in file order (their indexes in the whole
 * store), with the whole store's geometry. A range read from it is the page's own answer for that range.
 */
export const storeOfRows = (rows: RowsReply[], main: Store, hasTime: boolean): Store => {
  const n = rows.reduce((s, r) => s + r.gi.length, 0);
  const flat: { r: RowsReply; k: number; gi: number }[] = [];
  for (const r of rows) for (let k = 0; k < r.gi.length; k++) flat.push({ r, k, gi: r.gi[k] });
  flat.sort((a, b) => a.gi - b.gi);
  const lay = layoutsOf(main.geometry);
  const st = shellOf(n, main.geometry, lay, main.denseLenOwn, main.denseLenMerged);
  const pairs = flat.reduce((s, f) => s + f.r.entLen[f.k], 0);
  const ix = new Uint32Array(pairs), ixM = new Uint32Array(pairs), cn = new Uint32Array(pairs);
  let at = 0;
  flat.forEach((f, q) => {
    const { r, k } = f;
    st.start[q] = r.start[k];
    st.end[q] = r.end[k];
    st.total[q] = r.total[k];
    st.max[q] = r.max[k];
    st.min[q] = r.min[k];
    st.bc[q] = r.bc[k];
    st.digits[q] = r.digits[k];
    st.unitMagnitude[q] = r.unitMagnitude[k];
    st.series[q] = r.series;
    st.entOff[q] = at;
    st.entLen[q] = r.entLen[k];
    // the rows of one interval are contiguous in its shard, at the offset of the shard's previous intervals
    const from = rowOffset(r, k);
    for (let e = 0; e < r.entLen[k]; e++) {
      ix[at + e] = r.ix[from + e];
      ixM[at + e] = r.ixM[from + e];
      cn[at + e] = r.cn[from + e];
    }
    at += r.entLen[k];
  });
  st.segs = [{ ix, ixM, cn }];
  st.seriesNames = main.seriesNames;
  st.order = orderOf(st.start, hasTime);
  return st;
};

/** Where interval k's rows start in its RowsReply's pair arrays. */
const rowOffsets = new WeakMap<RowsReply, Uint32Array>();
const rowOffset = (r: RowsReply, k: number): number => {
  let offs = rowOffsets.get(r);
  if (!offs) {
    offs = new Uint32Array(r.gi.length + 1);
    for (let j = 0; j < r.gi.length; j++) offs[j + 1] = offs[j] + r.entLen[j];
    rowOffsets.set(r, offs);
  }
  return offs[k];
};

/** A series' view on the main thread, from a worker's raw reply. Its JsHistograms are built here, from the counts. */
export const viewOfReply = (main: Store, name: string, color: string, reply: RawReply): SeriesView => {
  const sp = sparseOf(reply.sp);
  const cols: Column[] = reply.cols.map((c) => {
    const csp = sparseOf(c.sparse);
    let h: JsHistogram | null = null;
    return {
      t0: c.t0,
      t1: c.t1,
      sparse: csp,
      count: c.count,
      p: c.p,
      max: c.max,
      bins: c.bins,
      get h() {
        return (h ??= toHistogram(main, csp));
      },
    };
  });
  return { name, color, h: toHistogram(main, sp), bins: reply.bins, cols, sp };
};

/**
 * The All view from the workers: summed from the per-series views when they line up (allFromParts),
 * otherwise over the intervals the shards return for the range, as a store of their own.
 */
export const allFromWorkers = async (
  main: Store,
  hasTime: boolean,
  name: string,
  color: string,
  spec: { from: number; to: number },
  maxCols: number,
  parts: SeriesView[],
  rowsOf: () => Promise<RowsReply[]>,
  ctx: Ctx = { live: () => true },
  frame?: AllFrame | null,
): Promise<SeriesView> => {
  const env: Env = { store: main, scratch: scratchOf(main), ctx, digits: main.geometry.digits, hasTime };
  const viaParts = await allFromParts(name, color, { series: -1, ...spec }, env, parts, maxCols, frame);
  if (viaParts) return viaParts;
  const mini = storeOfRows(await rowsOf(), main, hasTime);
  const menv: Env = { store: mini, scratch: scratchOf(mini), ctx, digits: main.geometry.digits, hasTime };
  return rawSeries(name, color, { series: -1, ...spec }, menv, maxCols);
};

export { plainOf, sparseOf };
