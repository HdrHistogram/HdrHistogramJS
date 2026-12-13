import { describe, expect, it } from "vitest";
import { build } from "hdr-histogram-js";
import type { JsHistogram } from "hdr-histogram-js";
import { PCT_NAMES, PERCENTILES, binsOf, countWithin, merge, niceCeil, spectrum } from "./data";

// Test list for src/data.ts (rebuilt test-first). Oracle: the hdr-histogram-js library for
// anything histogram-related; the prototype's version of these functions is the reference.

/** A histogram holding the given values, built by the library (the oracle side). */
const hist = (values: number[], opts: Parameters<typeof build>[0] = {}): JsHistogram => {
  const h = build(opts) as JsHistogram;
  for (const v of values) h.recordValue(v);
  return h;
};
const pairs = (bins: Float64Array) => Array.from(bins);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("constants", () => {
  it("PERCENTILES are 50, 90, 99, 99.9 and PCT_NAMES label them, one name per percentile", () => {
    expect(PERCENTILES).toEqual([50, 90, 99, 99.9]);
    expect(PCT_NAMES).toEqual(["p50", "p90", "p99", "p99.9"]);
  });
});

describe("binsOf", () => {
  it("an empty histogram gives empty bins", () => {
    expect(pairs(binsOf(hist([])))).toEqual([]);
  });
  it("gives (value, count) pairs in ascending value order", () => {
    expect(pairs(binsOf(hist([100, 5, 5])))).toEqual([5, 2, 100, 1]);
  });
  it("zero is recorded and reported at value 0", () => {
    expect(pairs(binsOf(hist([0])))).toEqual([0, 1]);
  });
  it("the counts sum to the histogram totalCount", () => {
    const h = hist(range(1, 5000));
    const bins = binsOf(h);
    let sum = 0;
    for (let i = 1; i < bins.length; i += 2) sum += bins[i];
    expect(sum).toBe(h.totalCount);
  });
  it("a value above the exact range is reported at its bucket's lowest equivalent value", () => {
    const h = hist([100_020]);
    expect(pairs(binsOf(h))).toEqual([h.lowestEquivalentValue(100_020), 1]);
  });
  it("a repeated value accumulates its count in one pair", () => {
    expect(pairs(binsOf(hist([7, 7, 7])))).toEqual([7, 3]);
  });
});

describe("merge", () => {
  it("merging nothing gives an empty histogram", () => {
    const m = merge([]);
    expect(m.totalCount).toBe(0);
    expect(m.maxValue).toBe(0);
  });
  it("totalCount is the sum of the inputs' totalCounts", () => {
    expect(merge([hist([1, 2]), hist([3])]).totalCount).toBe(3);
  });
  it("maxValue is the largest maxValue of the inputs", () => {
    expect(merge([hist([7]), hist([900, 3])]).maxValue).toBe(900);
  });
  it("percentiles come from the merged histogram, not an average of the inputs' percentiles", () => {
    const a = hist(range(1, 100));
    const b = hist(range(1000, 1099));
    const m = merge([a, b]);
    const oracle = hist([...range(1, 100), ...range(1000, 1099)]);
    expect(m.getValueAtPercentile(50)).toBe(oracle.getValueAtPercentile(50));
    expect(m.getValueAtPercentile(99)).toBe(oracle.getValueAtPercentile(99));
    const averaged = (a.getValueAtPercentile(50) + b.getValueAtPercentile(50)) / 2;
    expect(m.getValueAtPercentile(50)).not.toBe(averaged);
  });
  it("does not modify the input histograms", () => {
    const a = hist([1, 2]);
    const b = hist([3]);
    merge([a, b]);
    expect(a.totalCount).toBe(2);
    expect(b.totalCount).toBe(1);
  });
  it("accepts values beyond the range of the first input (autoResize)", () => {
    const m = merge([hist([1]), hist([1e9])]);
    expect(m.totalCount).toBe(2);
    expect(m.maxValue).toBe(1e9);
  });
  it("uses 3 significant digits by default and the digits argument otherwise", () => {
    expect(merge([]).numberOfSignificantValueDigits).toBe(3);
    expect(merge([], 2).numberOfSignificantValueDigits).toBe(2);
  });
  it("counts above 2^32 merge without overflowing (packed counts)", () => {
    const big = build({ bitBucketSize: "packed" }) as JsHistogram;
    big.recordValueWithCount(7, 2 ** 33);
    expect(merge([big]).totalCount).toBe(2 ** 33);
  });
});

describe("countWithin", () => {
  it("empty bins count 0", () => {
    expect(countWithin(new Float64Array(0), 10)).toBe(0);
  });
  it("a threshold below every value counts 0", () => {
    expect(countWithin(binsOf(hist([5, 10])), 4)).toBe(0);
  });
  it("the threshold is inclusive: a value equal to it is counted", () => {
    const bins = binsOf(hist([5, 5, 10]));
    expect(countWithin(bins, 5)).toBe(2);
    expect(countWithin(bins, 10)).toBe(3);
  });
  it("sums the counts of all values up to the threshold and stops above it", () => {
    expect(countWithin(binsOf(hist([1, 2, 3, 100])), 3)).toBe(3);
  });
  it("a threshold past the last value counts everything", () => {
    expect(countWithin(binsOf(hist([1, 2, 3, 100])), 1e9)).toBe(4);
  });
  it("a negative threshold counts 0", () => {
    expect(countWithin(binsOf(hist([1, 2])), -1)).toBe(0);
  });
  it("KEPT: a NaN threshold counts 0", () => {
    expect(countWithin(binsOf(hist([1, 2])), NaN)).toBe(0);
  });
  it("KEPT: counts are bucket-granular: 100,020 counts as within 100,000 (its bucket starts at 99,968)", () => {
    expect(countWithin(binsOf(hist([100_020])), 100_000)).toBe(1);
  });
});

describe("spectrum", () => {
  it("an empty histogram gives no points", () => {
    expect(spectrum(hist([]))).toEqual([]);
  });
  it("a single recorded value gives one point at x=0, pct 100, v = maxValue", () => {
    expect(spectrum(hist([42]))).toEqual([{ x: 0, pct: 100, v: 42 }]);
  });
  it("x starts at 0 and steps by 1/12 while below log10(totalCount); the last point is log10(totalCount)", () => {
    const pts = spectrum(hist(range(1, 100)));
    expect(pts).toHaveLength(26);
    expect(pts[0].x).toBe(0);
    expect(pts[1].x).toBeCloseTo(1 / 12, 12);
    expect(pts[23].x).toBeCloseTo(23 / 12, 12);
    expect(pts[24].x).toBeCloseTo(2, 12);
    expect(pts[25]).toEqual({ x: 2, pct: 100, v: 100 });
  });
  it("x is capped at 7 for very large counts (the last point is at x=7, pct 100)", () => {
    const h = build() as JsHistogram;
    h.recordValueWithCount(1, 1e7);
    h.recordValueWithCount(2, 1);
    const pts = spectrum(h);
    expect(pts).toHaveLength(86);
    expect(pts[85]).toEqual({ x: 7, pct: 100, v: 2 });
  });
  it("pct = 100 * (1 - 10^-x), and v is the library's value at that percentile", () => {
    const h = hist(range(1, 100));
    const pts = spectrum(h);
    expect(pts[12].pct).toBeCloseTo(90, 9); // x = 1
    for (const p of pts.slice(1, -1)) {
      expect(p.pct).toBeCloseTo(100 * (1 - Math.pow(10, -p.x)), 9);
      expect(p.v).toBe(h.getValueAtPercentile(p.pct));
    }
  });
  it("v never decreases along the spectrum", () => {
    const pts = spectrum(hist(range(1, 500)));
    for (let i = 1; i < pts.length; i++) expect(pts[i].v).toBeGreaterThanOrEqual(pts[i - 1].v);
  });
});

describe("niceCeil", () => {
  it("values up to 1 (including 0 and negatives) give 1", () => {
    expect(niceCeil(0)).toBe(1);
    expect(niceCeil(-5)).toBe(1);
    expect(niceCeil(0.5)).toBe(1);
    expect(niceCeil(1)).toBe(1);
  });
  it("exact 1-2-5 steps are kept: 2, 5, 10, 20, 50, 100", () => {
    for (const v of [2, 5, 10, 20, 50, 100]) expect(niceCeil(v)).toBe(v);
  });
  it("rounds up to the next 1-2-5 step: 1.5 gives 2, 3 gives 5, 6 gives 10, 11 gives 20, 21 gives 50, 51 gives 100", () => {
    expect(niceCeil(1.5)).toBe(2);
    expect(niceCeil(3)).toBe(5);
    expect(niceCeil(6)).toBe(10);
    expect(niceCeil(11)).toBe(20);
    expect(niceCeil(21)).toBe(50);
    expect(niceCeil(51)).toBe(100);
  });
  it("999 gives 1000 and 1001 gives 2000 (decade boundaries)", () => {
    expect(niceCeil(999)).toBe(1000);
    expect(niceCeil(1001)).toBe(2000);
  });
  it("the result is never below the input", () => {
    for (let v = 1; v <= 10_000; v += 37) expect(niceCeil(v)).toBeGreaterThanOrEqual(v);
  });
  it("KEPT: NaN gives NaN", () => {
    expect(niceCeil(NaN)).toBeNaN();
  });
});
