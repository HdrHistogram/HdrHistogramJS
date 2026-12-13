// the decoded log, kept as typed arrays: no JsHistogram per interval.
// Per interval: its time, its totals, its bucket count and its series, plus a slice of
// (bucket index, count) pairs. Everything a view needs is computed from these by query.ts.
import { build } from "hdr-histogram-js";
import type { JsHistogram } from "hdr-histogram-js";
import type { ChunkResult, Geometry } from "./load/types";
import { NO_TAG } from "./load/types";
import type { Unit } from "./format";
import type { Pyramid } from "./pyramid";
import { pyramidBytes } from "./pyramid";

interface Segment {
  /** Bucket indexes on the dataset's own layout, and the same buckets on the merge layout. */
  ix: Uint16Array | Uint32Array;
  ixM: Uint16Array | Uint32Array;
  cn: Uint16Array | Uint32Array;
}

export interface Store {
  n: number;
  start: Float64Array; // ms, NaN without a time axis
  end: Float64Array;
  total: Float64Array; // recorded values per interval
  max: Float64Array; // per interval maxValue
  min: Float64Array; // per interval minNonZeroValue
  bc: Uint8Array; // per interval bucketCount
  digits: Uint8Array; // per interval numberOfSignificantValueDigits (its own precision: its max and min are bucket lows on it)
  unitMagnitude: Uint8Array; // per interval log2 of its own lowest discernible value (its max and min are bucket lows on it)
  series: Uint32Array;
  seg: Uint32Array; // which segment holds the interval's pairs
  entOff: Uint32Array; // where they start in it
  entLen: Uint32Array;
  segs: Segment[];
  seriesNames: string[];
  /** Interval indexes sorted by start (ties keep file order). */
  order: Uint32Array;
  geometry: Geometry;
  /** Sizes of the dense counts arrays: the dataset's own layout, and the merge layout. */
  denseLenOwn: number;
  denseLenMerged: number;
  /** The dataset's own layout (where one interval's counts live) and the merge layout. */
  layoutOwn: JsHistogram;
  layoutMerged: JsHistogram;
  /** Pre-merged time blocks per series (see pyramid.ts); null until then. */
  pyramid: Pyramid | null;
}

export interface Part {
  name: string;
  mode: "log" | "base64";
  chunks: ChunkResult[];
}

export interface Assembled {
  store: Store;
  files: string[];
  hasTime: boolean;
  unitGuess: Unit | null;
  unitEvidence: string | null;
  jHiccup: boolean;
  digits: number;
}

/**
 * Joins the chunks of every input, in input order, into one store. Series are named and
 * ordered as the page always named them: by first appearance, "file · tag" when several files.
 */
export const assemble = (parts: Part[], geometry: Geometry): Assembled => {
  const chunks = parts.flatMap((p) => p.chunks);
  const n = chunks.reduce((s, c) => s + c.count, 0);
  const store = emptyStore(n, geometry);
  const seriesIdOf = new Map<string, number>();
  const idOf = (name: string) => {
    let id = seriesIdOf.get(name);
    if (id === undefined) {
      id = store.seriesNames.length;
      store.seriesNames.push(name);
      seriesIdOf.set(name, id);
    }
    return id;
  };
  const multi = parts.length > 1;
  let i = 0;
  let maxIdx = 0;
  let maxIdxM = 0;
  const files: string[] = [];
  let unitGuess: Unit | null = null;
  let unitEvidence: string | null = null;
  for (const part of parts) {
    files.push(part.name);
    const dataLines = part.chunks.reduce((s, c) => s + c.dataLines, 0);
    const tagged = part.mode === "log" ? part.chunks.some((c) => c.tags.some((t) => t !== NO_TAG)) : dataLines > 1;
    const nameOf = (tag: string) => {
      const t = tag === NO_TAG ? (tagged ? "(untagged)" : "") : tag;
      return multi ? (t ? `${part.name} · ${t}` : part.name) : t || part.name;
    };
    let lineBase = 0;
    for (const c of part.chunks) {
      const segIndex = store.segs.length;
      store.segs.push({ ix: c.ix, ixM: c.ixM ?? c.ix, cn: c.cn });
      if (c.maxIdx > maxIdx) maxIdx = c.maxIdx;
      if (c.ixM && c.maxIdxM > maxIdxM) maxIdxM = c.maxIdxM;
      const idOfTag = part.mode === "log" ? c.tags.map((t) => idOf(nameOf(t))) : null;
      let off = 0;
      for (let k = 0; k < c.count; k++, i++) {
        store.start[i] = c.start[k];
        store.end[i] = c.end[k];
        store.total[i] = c.total[k];
        store.max[i] = c.max[k];
        store.min[i] = c.min[k];
        store.bc[i] = c.bc[k];
        store.digits[i] = c.digits[k];
        store.unitMagnitude[i] = c.unitMagnitude[k];
        store.seg[i] = segIndex;
        store.entOff[i] = off;
        store.entLen[i] = c.entLen[k];
        off += c.entLen[k];
        store.series[i] = idOfTag ? idOfTag[c.tag[k]] : idOf(nameOf(dataLines > 1 ? `#${lineBase + c.tag[k] + 1}` : NO_TAG));
      }
      lineBase += c.dataLines;
    }
    const first = part.mode === "log" ? part.chunks.find((c) => c.firstData)?.firstData : null;
    if (!unitGuess && first) {
      const g = guessUnit(first.col, first.max);
      if (g) {
        unitGuess = g.unit;
        unitEvidence = g.evidence;
      }
    }
  }
  store.denseLenOwn = maxIdx + 1;
  store.denseLenMerged = geometry.unitMagnitude === 0 ? store.denseLenOwn : maxIdxM + 1;
  const hasTime = hasTimeAxis(store.start);
  store.order = new Uint32Array(n);
  for (let k = 0; k < n; k++) store.order[k] = k;
  if (hasTime) {
    const s = store.start;
    store.order.sort((a, b) => s[a] - s[b] || a - b);
  }
  // a file is a jHiccup log when its comment is in any of its chunks (each chunk reads its own lines)
  const jHiccup = parts.length > 0 && parts.every((p) => p.chunks.length === 0 || p.chunks.some((c) => c.jHiccup));
  return { store, files, hasTime, unitGuess, unitEvidence, jHiccup, digits: geometry.digits };
};

/** A log's unit guess: the Interval_Max column is in milliseconds by convention. */
const guessUnit = (col: number, maxValue: number): { unit: Unit; evidence: string } | null => {
  if (!(col > 0) || !(maxValue > 0)) return null;
  const ratio = Math.log10(maxValue / col);
  const evidence = `the first interval's max is ${col} in the log's max column (milliseconds by convention) and ${maxValue.toLocaleString("en-US")} in its histogram`;
  if (Math.abs(ratio - 6) < 0.3) return { unit: "ns", evidence };
  if (Math.abs(ratio - 3) < 0.3) return { unit: "us", evidence };
  if (Math.abs(ratio) < 0.3) return { unit: "ms", evidence };
  if (Math.abs(ratio + 3) < 0.3) return { unit: "s", evidence };
  return null;
};

/** A time axis: every start is a number, and there are at least three distinct starts. */
const hasTimeAxis = (start: Float64Array): boolean => {
  if (start.length === 0) return false;
  // only the first three distinct starts are needed: the set stops growing there
  const seen = new Set<number>();
  for (const t of start) {
    if (!Number.isFinite(t)) return false;
    if (seen.size < 3) seen.add(t);
  }
  return seen.size >= 3;
};

const emptyStore = (n: number, geometry: Geometry): Store => ({
  n,
  start: new Float64Array(n),
  end: new Float64Array(n),
  total: new Float64Array(n),
  max: new Float64Array(n),
  min: new Float64Array(n),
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
  geometry,
  denseLenOwn: 1,
  denseLenMerged: 1,
  layoutOwn: layoutOf(geometry.unitMagnitude, geometry.digits),
  layoutMerged: layoutOf(0, geometry.digits),
  pyramid: null,
});

/** A library histogram on a dataset layout: lowest value 2^unitMagnitude, auto-resizing. */
const layoutOf = (unitMagnitude: number, digits: number) =>
  build({
    numberOfSignificantValueDigits: digits as 3,
    lowestDiscernibleValue: 2 ** unitMagnitude,
    highestTrackableValue: 2 ** (unitMagnitude + 1),
    bitBucketSize: 64,
    autoResize: true,
  }) as JsHistogram;

/** Bytes held by the store's typed arrays (each buffer counted once), pyramid included. Worker memory is not included. */
export const storeBytes = (st: Store): number => {
  // a buffer shared by two arrays (ix and ixM on one layout) is one allocation
  const seen = new Set<ArrayBufferLike>();
  let bytes = 0;
  const count = (view: ArrayBufferView) => {
    if (seen.has(view.buffer)) return;
    seen.add(view.buffer);
    bytes += view.byteLength;
  };
  for (const view of [st.start, st.end, st.total, st.max, st.min, st.bc, st.digits, st.unitMagnitude, st.series, st.seg, st.entOff, st.entLen, st.order]) count(view);
  for (const sg of st.segs) {
    count(sg.ix);
    count(sg.ixM);
    count(sg.cn);
  }
  return bytes + pyramidBytes(st.pyramid);
};
