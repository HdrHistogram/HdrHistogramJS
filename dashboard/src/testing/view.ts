// Test data for the view-model: a View built from REAL hdr-histogram-js histograms, so every share,
// percentile and correction is computed by the library and never typed by hand. Values are in
// microseconds; the formatter below reads them as milliseconds. Time columns are one second each.
//
// The builder deliberately re-implements the few readings it needs (bins, the count within a
// threshold, the merge) instead of importing them from the page's modules, so the specification
// does not depend on the code it is checking.
import { build } from "hdr-histogram-js";
import type { JsHistogram } from "hdr-histogram-js";
import type { Column } from "../query";
import type { SensitivityRow, View } from "../pipeline";
import type { SeriesView } from "../series";
import type { Skipped } from "../load/types";

/** (value, count) pairs, values in microseconds. */
export type Counts = [value: number, count: number][];

/** One series: its histogram per time interval (a single entry when the log has no time axis). */
export interface SeriesInput {
  name: string;
  intervals: Counts[];
}

const INTERVAL_MS =1000;
/** Microseconds per millisecond: the builder's raw unit. */
export const MS = 1000;

/** 1000 µs reads as "1 ms"; the builder's own formatter, independent of format.ts. */
const fmtTest =(raw: number): string => `${Number((raw / MS).toPrecision(3))} ms`;

/** A recorded histogram with the given (value, count) pairs. */
export const histogramOf = (counts: Counts): JsHistogram => {
  const h = build({ numberOfSignificantValueDigits: 3 }) as unknown as JsHistogram;
  for (const [value, count] of counts) if (count > 0) h.recordValueWithCount(value, count);
  return h;
};

/** Sparse (value, count) pairs of a histogram, as the page's bins are. */
export const binsOf = (h: JsHistogram): Float64Array => {
  const out: number[] = [];
  for (let i = h.nextNonZeroIndex(0); i >= 0; i = h.nextNonZeroIndex(i + 1)) out.push(h.valueFromIndex(i), h.getCountAtIndex(i));
  return Float64Array.from(out);
};

/** The recorded values at or below the threshold, read from the bucket counts. */
const countAtOrBelow =(h: JsHistogram, threshold: number): number => {
  let n = 0;
  for (let i = h.nextNonZeroIndex(0); i >= 0; i = h.nextNonZeroIndex(i + 1)) if (h.valueFromIndex(i) <= threshold) n += h.getCountAtIndex(i);
  return n;
};

/** The library's merge of several histograms (counts add up; max and min follow). */
const mergeOf =(hs: JsHistogram[]): JsHistogram => {
  const acc = histogramOf([]);
  for (const h of hs) acc.add(h);
  return acc;
};

/** The same histogram corrected for coordinated omission at the given expected interval. */
export const correctedOf = (h: JsHistogram, co: number): JsHistogram => h.copyCorrectedForCoordinatedOmission(co) as unknown as JsHistogram;

const columnOf = (h: JsHistogram, t0: number): Column =>
  ({
    t0,
    t1: t0 + INTERVAL_MS,
    sparse: undefined as never,
    count: h.totalCount,
    p: h.getValuesAtPercentiles(50, 90, 99, 99.9),
    max: h.maxValue,
    bins: binsOf(h),
    h,
  }) as Column;

const seriesOf = (name: string, color: string, intervals: JsHistogram[]): SeriesView => {
  const h = mergeOf(intervals);
  return { name, color, h, bins: binsOf(h), cols: intervals.map((x, i) => columnOf(x, i * INTERVAL_MS)) };
};

/** A sensitivity row computed from a real histogram, as the pipeline does for the other intervals. */
export const rowAt = (co: number, h: JsHistogram, threshold: number): SensitivityRow => ({
  co,
  share: countAtOrBelow(h, threshold) / h.totalCount,
  p99: h.getValueAtPercentile(99),
});
/** A row still being computed. */
export const pendingRow = (co: number): SensitivityRow => ({ co, share: NaN, p99: NaN, state: "pending" });
/** A row the cost guard refused. */
export const refusedRow = (co: number): SensitivityRow => ({ co, share: NaN, p99: NaN, state: "refused" });

interface ViewOptions {
  series: SeriesInput[];
  threshold: number;
  target: number;
  /** the expected interval between requests, in raw units; 0 = the data as recorded */
  co?: number;
  /** the sensitivity rows (only read when a correction is on) */
  sensitivity?: SensitivityRow[];
  noun?: string;
  jHiccup?: boolean;
  hasTime?: boolean;
  sloPlaceholder?: boolean;
  unitNote?: View["unitNote"];
  coMode?: View["coMode"];
  W?: number;
  /** what the load skipped (none by default) */
  skipped?: Skipped;
}

/** The unit note of a unit the user has set and the log does not contradict. */
export const UNIT_OK: View["unitNote"] = { text: "values read as ms, as you set it.", warn: false, block: null };

/**
 * A View over the given series. Series with no recorded value are left out, as the pipeline does.
 * With co > 0 every time column is corrected on its own and merged, and each shape keeps `raw`.
 */
export const viewOf = (o: ViewOptions): View => {
  const co = o.co ?? 0;
  const n = Math.max(1, ...o.series.map((s) => s.intervals.length));
  const padded = (s: SeriesInput): JsHistogram[] => Array.from({ length: n }, (_, i) => histogramOf(s.intervals[i] ?? []));
  const colorOf = (i: number) => `var(--series-${(i % 8) + 1})`;

  const recorded = o.series.map((s, i) => ({ name: s.name, color: colorOf(i), intervals: padded(s) }));
  const present = recorded.filter((s) => mergeOf(s.intervals).totalCount > 0);
  const toSeries = (name: string, color: string, intervals: JsHistogram[]): SeriesView => {
    const rec = seriesOf(name, color, intervals);
    return co > 0 ? { ...seriesOf(name, color, intervals.map((x) => correctedOf(x, co))), raw: rec } : rec;
  };
  const per = present.map((s) => toSeries(s.name, s.color, s.intervals));
  const allIntervals = Array.from({ length: n }, (_, i) => mergeOf(present.map((s) => s.intervals[i])));
  const all = per.length === 1 ? per[0] : toSeries("All series", "var(--series-1)", allIntervals);
  const lo = Math.max(1, all.h.minNonZeroValue);

  const ds = { jHiccup: !!o.jHiccup, skipped: o.skipped ?? { total: 0, first: [] } } as unknown as View["ds"];
  return {
    ds,
    W: o.W ?? 1392,
    fmt: fmtTest,
    timeFmt: (ms: number) => `+${ms / 1000} s`,
    hasTime: o.hasTime ?? true,
    all,
    cols: all.cols,
    per,
    lo,
    hi: Math.max(all.h.maxValue, lo * 10),
    slo: { threshold: o.threshold, target: o.target },
    co,
    range: null,
    setRange: () => {},
    setSeries: () => {},
    noun: o.noun ?? (o.jHiccup ? "samples" : "requests"),
    unitNote: o.unitNote ?? UNIT_OK,
    sloPlaceholder: o.sloPlaceholder ?? false,
    coMode: o.coMode ?? (co > 0 ? "correct" : "unchecked"),
    coSensitivity: () => o.sensitivity ?? [],
  };
};

/** A single series with one histogram: the common case. */
export const oneSeries = (name: string, counts: Counts): SeriesInput => ({ name, intervals: [counts] });
