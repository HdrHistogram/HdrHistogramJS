// The library as the oracle: what JsHistogram.add() gives for merging the same histograms, read the
// way the page reads a merge (percentiles, totals, max and min, (value, count) pairs).
import { build } from "hdr-histogram-js";
import type { JsHistogram } from "hdr-histogram-js";
import type { Store } from "../../store";
import { pairsOf, valuesAt, type Sparse } from "../../query";

export interface Facts {
  total: number;
  max: number;
  min: number;
  pcts: number[];
  pairs: [number, number][];
}

/** The pairs of a histogram in index order, as (value, count). */
export const pairsOfHist = (h: JsHistogram): [number, number][] => {
  const out: [number, number][] = [];
  for (let i = h.nextNonZeroIndex(0); i >= 0; i = h.nextNonZeroIndex(i + 1)) out.push([h.valueFromIndex(i), h.getCountAtIndex(i)]);
  return out;
};

/** The library's merge of the histograms, added in the order given, on the merge layout (lowest value 1). */
export const addAll = (hs: JsHistogram[], digits: number): JsHistogram => {
  const acc = build({ numberOfSignificantValueDigits: digits as 3, lowestDiscernibleValue: 1, highestTrackableValue: 2, bitBucketSize: 64, autoResize: true }) as JsHistogram;
  for (const h of hs) acc.add(h);
  return acc;
};

/** The facts of a library histogram at the given percentiles. */
export const factsOf = (h: JsHistogram, pcts: number[]): Facts => ({
  total: h.totalCount,
  max: h.maxValue,
  min: h.minNonZeroValue,
  pcts: h.getValuesAtPercentiles(...pcts),
  pairs: pairsOfHist(h),
});

/** The facts of a sparse merge of the store, read the way the page reads it. */
export const factsOfSparse = (st: Store, sp: Sparse, pcts: number[]): Facts => {
  const flat = pairsOf(st, sp);
  const pairs: [number, number][] = [];
  for (let k = 0; k < flat.length; k += 2) pairs.push([flat[k], flat[k + 1]]);
  return { total: sp.total, max: sp.max, min: sp.min, pcts: valuesAt(st, sp, pcts), pairs };
};

/** The percentiles every comparison reads. */
export const ALL_PCTS = [0, 1, 50, 90, 99, 99.9, 100];

