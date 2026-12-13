// the shared pieces of the numbers the charts draw. Decoding lives in load/ and
// store.ts, the merges in query.ts; this file keeps the dataset shape and the readings that
// work on one merged histogram.
//
// Rule kept everywhere: percentiles over a time range or a group of series are read from a
// MERGED histogram, never averaged from per-interval ones.
import { build } from "hdr-histogram-js";
import type { JsHistogram } from "hdr-histogram-js";
import type { Unit } from "./format";
import type { Skipped } from "./load/types";
import type { Store } from "./store";

export const PERCENTILES = [50, 90, 99, 99.9];
export const PCT_NAMES = ["p50", "p90", "p99", "p99.9"];

/** Sparse counts: [value0, count0, value1, count1, ...], values ascending. */
export type Bins = Float64Array;

export interface Dataset {
  files: string[];
  store: Store;
  series: string[];
  hasTime: boolean;
  simulated: boolean;
  unitGuess: Unit | null;
  /** Why the unit was guessed, in words; null when nothing in the file says. */
  unitEvidence: string | null;
  /** jHiccup logs hold hiccup-meter samples (not requests), already corrected at recording. */
  jHiccup: boolean;
  digits: number;
  /** Earliest start and latest end over all intervals (NaN without a time axis). */
  span: [number, number];
  /** Earliest start, as the time labels are chosen from it. */
  firstStart: number;
  /** The SLO threshold a file starts with: its own p99 rounded up (not an objective). */
  autoThreshold: number;
  /** Data lines that were skipped while reading: the exact count, and the first records. */
  skipped: Skipped;
}

export const binsOf = (h: JsHistogram): Bins => {
  const out: number[] = [];
  for (let i = h.nextNonZeroIndex(0); i >= 0; i = h.nextNonZeroIndex(i + 1)) {
    out.push(h.valueFromIndex(i), h.getCountAtIndex(i));
  }
  return Float64Array.from(out);
};

export const merge = (hs: JsHistogram[], digits = 3): JsHistogram => {
  const acc = build({
    bitBucketSize: "packed",
    autoResize: true,
    numberOfSignificantValueDigits: digits as 3,
  }) as JsHistogram;
  for (const h of hs) acc.add(h);
  return acc;
};

/** Number of recorded values <= threshold, straight from the bucket counts. */
export const countWithin = (bins: Bins, threshold: number): number => {
  let n = 0;
  for (let i = 0; i < bins.length && bins[i] <= threshold; i += 2) n += bins[i + 1];
  return n;
};

interface SpectrumPoint {
  x: number; // log10(1 / (1 - p)) : the "number of nines"
  pct: number;
  v: number;
}

/** The full percentile spectrum, as deep in the tail as the sample count allows. */
export const spectrum = (h: JsHistogram): SpectrumPoint[] => {
  if (h.totalCount === 0) return [];
  const maxX = Math.min(7, Math.log10(h.totalCount));
  const xs: number[] = [];
  for (let x = 0; x < maxX; x += 1 / 12) xs.push(x);
  const pcts = xs.map((x) => 100 * (1 - Math.pow(10, -x)));
  const vs = h.getValuesAtPercentiles(...pcts);
  const pts = xs.map((x, i) => ({ x, pct: pcts[i], v: vs[i] }));
  pts.push({ x: maxX, pct: 100, v: h.maxValue });
  return pts;
};

/** A round number at or above v (1, 2, 5 x 10^n). */
export const niceCeil = (v: number): number => {
  const e = Math.pow(10, Math.floor(Math.log10(Math.max(v, 1))));
  for (const m of [1, 2, 5, 10]) if (m * e >= v) return m * e;
  return 10 * e;
};
