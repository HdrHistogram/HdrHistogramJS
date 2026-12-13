// Coordinated-omission correction on sparse counts (src/correction.ts, the correction part of
// series.ts and the sensitivity rows of pipeline.ts). The oracle is the library's own
// copyCorrectedForCoordinatedOmission on real histograms, built, encoded and decoded as the page does.
import { describe, expect, it, vi } from "vitest";
import type { JsHistogram } from "hdr-histogram-js";
import { BASE, decodedAll, decodedOf, histOf, loadLogs, logText, type Spec } from "./testing/core/logs";
import { ALL_PCTS, ALL_PCTS as PCTS, addAll as addAllHist, factsOf as factsOfHist, factsOfSparse } from "./testing/core/oracle";
import { rng, int } from "./testing/core/prng";
import { flatten, randomFiles } from "./testing/core/random";
import { STALE, merge, remapOwn, scratchOf, select, templateOf, type Sparse } from "./query";
import type { Store } from "./store";
import { correctSparse, correctOnTheFly, correctorOf, copyBucketCount, costOfView, replayMaxMin, syntheticCount } from "./correction";
import { MAX_CORRECTION_COST, Pipeline, openDataset, tooCostly, type Selection } from "./pipeline";
import { rawSeries, withCorrection, type Env } from "./series";
import { buildPyramid } from "./pyramid";
import { decodeChunk } from "./load/decode";
import { STALE_LOAD, type Decoder } from "./load/ingest";
import type { ChunkResult } from "./load/types";
import { countWithin } from "./data";

const ctx = { live: () => true };
const ALL = Number.POSITIVE_INFINITY;
const NONE = Number.NEGATIVE_INFINITY;

/** One interval at the given values (value, count), on the given layout. */
const one = (values: [number, number][], o: Partial<Spec> = {}): Spec => ({ start: BASE, end: BASE + 1000, values, ...o });

/** The page's merge of the intervals, on the merge layout (an own-layout single interval is remapped). */
const mergedOf = async (st: Store, sel: Uint32Array): Promise<Sparse> => {
  const sp = await merge(st, sel, scratchOf(st), ctx);
  return sp.layout === "own" ? remapOwn(st, sp) : sp;
};

/**
 * Both sides of one correction: the page's sparse correction of the merge of the specs, and the
 * library's copy of the add() merge of the same histograms (on the merge layout), each read the same way.
 */
const correctedBoth = async (specs: Spec[], co: number, pcts = ALL_PCTS) => {
  const a = await loadLogs([{ name: "c.hlog", specs }]);
  const st = a.store;
  const sp = await mergedOf(st, select(st, -1, NONE, ALL, a.hasTime, false));
  const actual = factsOfSparse(st, correctSparse(correctorOf(st, co), sp, scratchOf(st).merged), pcts);
  const expected = factsOfHist(addAllHist(await decodedAll(specs), st.geometry.digits).copyCorrectedForCoordinatedOmission(co), pcts);
  return { actual, expected };
};

describe("exact cost: the synthetic samples the correction adds", () => {
  it("a value at or below the expected interval adds no synthetic sample", async () => {
    const a = await loadLogs([{ name: "c.hlog", specs: [one([[100, 5], [40, 2]])] }]);
    const sp = await mergedOf(a.store, select(a.store, -1, NONE, ALL, a.hasTime, false));
    expect(syntheticCount(a.store, sp, 100)).toBe(0);
  });

  it("no expected interval (0): there is no correction, so no synthetic sample and no cost", async () => {
    const a = await loadLogs([{ name: "c.hlog", specs: [one([[1000, 9]])] }]);
    const sp = await mergedOf(a.store, select(a.store, -1, NONE, ALL, a.hasTime, false));
    expect(syntheticCount(a.store, sp, 0)).toBe(0);
  });

  it("one bucket: its count times the synthetic values it makes (9 records at 1000, interval 100: 9 x 9 = 81)", async () => {
    // 1000 makes 900, 800 ... 100: nine synthetic values, each carrying the bucket's count of 9
    const a = await loadLogs([{ name: "c.hlog", specs: [one([[1000, 9]])] }]);
    const sp = await mergedOf(a.store, select(a.store, -1, NONE, ALL, a.hasTime, false));
    expect(syntheticCount(a.store, sp, 100)).toBe(81);
  });

  it("the cost of a merged selection is the library copy's total minus the recorded total (seeded)", async () => {
    for (let trial = 0; trial < 40; trial++) {
      const r = rng(7000 + trial);
      const files = randomFiles(r, { files: int(r, 1, 3), intervals: int(r, 2, 20), mixPrecision: true, lowest: pickOne(r, [1, 1024]) });
      const a = await loadLogs(files.map((f) => ({ name: f.name, specs: f.specs })));
      const st = a.store;
      const sp = await mergedOf(st, select(st, -1, NONE, ALL, a.hasTime, false));
      const co = pickOne(r, [50, 333, 2000, 100000]);
      const base = addAllHist(await decodedAll(flatten(files)), st.geometry.digits);
      expect(syntheticCount(st, sp, co)).toBe(base.copyCorrectedForCoordinatedOmission(co).totalCount - base.totalCount);
    }
  }, 120_000);

  it("a single interval on its own layout: the cost is the library copy's synthetic count", async () => {
    const spec = one([[5120, 2], [3072, 1]], { lowest: 1024 });
    const a = await loadLogs([{ name: "c.hlog", specs: [spec] }]);
    const st = a.store;
    const own = await merge(st, select(st, -1, NONE, ALL, a.hasTime, false), scratchOf(st), ctx);
    expect(own.layout).toBe("own");
    const h = await decodedOf(spec);
    expect(syntheticCount(st, own, 2048)).toBe(h.copyCorrectedForCoordinatedOmission(2048).totalCount - h.totalCount);
  });

  it("the page's correction with time columns: the cost of the view is its corrected total minus the recorded total", async () => {
    for (let trial = 0; trial < 12; trial++) {
      const r = rng(9000 + trial);
      const files = randomFiles(r, { files: 1, intervals: int(r, 4, 40), mixPrecision: true, lowest: 1 });
      const a = await loadLogs(files.map((f) => ({ name: f.name, specs: f.specs })));
      const env = envOf(a.store, a.hasTime);
      const raw = await rawSeries("All", "x", { series: -1, from: NONE, to: ALL }, env);
      const co = pickOne(r, [50, 333, 2000]);
      const corrected = await withCorrection(raw, env, co);
      expect(costOfView(a.store, raw.sp!, raw.cols, co)).toBe(corrected.h.totalCount - raw.h.totalCount);
    }
  }, 120_000);

  it("a sensitivity row: the cost is the synthetic count correctOnTheFly adds, for any expected interval", async () => {
    const ds = await datasetOf(MANY);
    const st = ds.store;
    const sp = await mergedOf(st, select(st, -1, NONE, ALL, ds.hasTime, false));
    for (const co of [37, 250, 1000, 1234]) {
      const row = await correctOnTheFly(st, sp, co, scratchOf(st), ctx);
      expect(syntheticCount(st, sp, co)).toBe(row.total - sp.total);
    }
  });

});

describe("the cost guard", () => {
  it("refuses a cost above the limit and accepts a cost at the limit", () => {
    expect(tooCostly(MAX_CORRECTION_COST)).toBe(false);
    expect(tooCostly(MAX_CORRECTION_COST + 1)).toBe(true);
    expect(tooCostly(0)).toBe(false);
  });
});

describe("correctSparse against the library copy (one histogram)", () => {
  it("no value above the interval: unchanged", async () => {
    const { actual, expected } = await correctedBoth([one([[5, 3], [10, 2], [100, 1]])], 100);
    expect(actual).toEqual(expected);
    expect(actual.pairs).toEqual([[5, 3], [10, 2], [100, 1]].map(([, c]) => [expect.any(Number), c]));
  });

  it("a value exactly at the interval: no synthetic value", async () => {
    const { actual, expected } = await correctedBoth([one([[100, 4]])], 100);
    expect(actual).toEqual(expected);
    expect(actual.total).toBe(4);
  });

  it("a value just above the interval (co + 1): no synthetic value", async () => {
    const { actual, expected } = await correctedBoth([one([[101, 1]])], 100);
    expect(actual).toEqual(expected);
    expect(actual.total).toBe(1);
  });

  it("a value at 2 x interval: one synthetic value at the interval", async () => {
    const { actual, expected } = await correctedBoth([one([[200, 1]])], 100);
    expect(actual).toEqual(expected);
    expect(actual.total).toBe(2);
  });

  it("a value at 2 x interval + 1: one synthetic value at interval + 1", async () => {
    const { actual, expected } = await correctedBoth([one([[201, 1]])], 100);
    expect(actual).toEqual(expected);
    expect(actual.total).toBe(2);
  });

  it("a large multiple (10 x interval): synthetic values at 9 ... 1 x interval", async () => {
    const { actual, expected } = await correctedBoth([one([[1000, 1]])], 100);
    expect(actual).toEqual(expected);
    expect(actual.total).toBe(10);
  });

  it("value 0: no synthetic values, min unchanged", async () => {
    const { actual, expected } = await correctedBoth([one([[0, 2], [150, 1]])], 100);
    expect(actual).toEqual(expected);
  });

  it("several buckets: counts and total match the library", async () => {
    const { actual, expected } = await correctedBoth([one([[3, 2], [250, 5], [4000, 1], [90000, 2]])], 100);
    expect(actual).toEqual(expected);
  });

  it("counts above 1: each synthetic value carries the bucket's count", async () => {
    const { actual, expected } = await correctedBoth([one([[700, 9]])], 100);
    expect(actual).toEqual(expected);
    expect(actual.total).toBe(9 * 7);
  });

  it("counts above 2^32 stay exact (a merge of intervals, each bucket below the 2^32 a log may hold)", async () => {
    // each interval holds 2^31 + 1 at 700; merged, the bucket holds 2^32 + 2 and each synthetic value as much
    const specs = [one([[700, 2 ** 31 + 1]], { start: BASE }), one([[700, 2 ** 31 + 1]], { start: BASE + 1000 })];
    const { actual, expected } = await correctedBoth(specs, 100);
    expect(actual).toEqual(expected);
    expect(actual.total).toBe(2 * (2 ** 31 + 1) * 7);
  });

  it("interval smaller than the lowest discernible value", async () => {
    // lowest discernible value 1024: the interval 100 is below every bucket's own resolution
    const { actual, expected } = await correctedBoth([one([[5000, 2], [3000, 1]], { lowest: 1024 })], 100);
    expect(actual).toEqual(expected);
  });

  it("interval equal to the max: nothing added", async () => {
    const { actual, expected } = await correctedBoth([one([[500, 3]])], 500);
    expect(actual).toEqual(expected);
    expect(actual.total).toBe(3);
  });

  it("interval larger than the max: nothing added", async () => {
    const { actual, expected } = await correctedBoth([one([[500, 3]])], 1000);
    expect(actual).toEqual(expected);
    expect(actual.total).toBe(3);
  });

  it("synthetic values land in another bucket half and sub-bucket", async () => {
    // 3 significant digits: the synthetic values 1000 - k*333 fall in other sub-buckets and halves
    const { actual, expected } = await correctedBoth([one([[1000, 1], [7777, 1]])], 333);
    expect(actual).toEqual(expected);
  });

  it("corrected total count, max and min-non-zero rules, including a new smallest synthetic min", async () => {
    // the recorded 350 adds synthetic 250 and 150: the smallest synthetic value is the new min
    const { actual, expected } = await correctedBoth([one([[350, 1]])], 100);
    expect(actual).toEqual(expected);
    expect(actual.min).toBe(150);
    expect(actual.max).toBe(expected.max);
  });

  it("percentiles after correction equal the library's", async () => {
    const { actual, expected } = await correctedBoth([one([[12, 40], [130, 9], [900, 3], [5000, 1]])], 100);
    expect(actual.pcts).toEqual(expected.pcts);
  });
});

// --- the page's per-column correction (series.ts), the sensitivity rows (pipeline.ts) ------------

const envOf = (st: Store, hasTime: boolean): Env => ({ store: st, scratch: scratchOf(st), ctx, digits: st.geometry.digits, hasTime });
/** The page's view of the whole file as recorded and corrected, with the library's facts of each. */
const viewOf = async (specs: Spec[], co: number, maxCols = 240) => {
  const a = await loadLogs([{ name: "c.hlog", specs }]);
  const env = envOf(a.store, a.hasTime);
  const raw = await rawSeries("All", "x", { series: -1, from: NONE, to: ALL }, env, maxCols);
  const corrected = await withCorrection(raw, env, co);
  return { a, raw, corrected };
};
/** The library's per-column correction, then the library's merge of the corrected columns. */
const perColumnOracle = (groups: JsHistogram[][], co: number): JsHistogram =>
  addAllHist(groups.map((g) => (g.length === 1 ? g[0].copyCorrectedForCoordinatedOmission(co) : addAllHist(g, 3).copyCorrectedForCoordinatedOmission(co))), 3);

describe("per-column correction and merge (withCorrection)", () => {
  // slot 0 holds two intervals (a merged column), slot 1 one interval (a column of its own layout)
  const slots: Spec[] = [
    one([[300, 2], [2500, 1]], { start: BASE }),
    one([[900, 3]], { start: BASE }),
    one([[40, 1], [1200, 4]], { start: BASE + 1000, end: BASE + 2000 }),
    one([[7, 2], [3300, 1]], { start: BASE + 2000, end: BASE + 3000 }),
  ];

  it("a single interval column keeps its own layout and equals the library copy", async () => {
    const specs = [one([[1200, 4], [40, 1]], { start: BASE })];
    const { corrected } = await viewOf(specs, 100);
    expect(factsOfHist(corrected.h, PCTS)).toEqual(factsOfHist((await decodedOf(specs[0])).copyCorrectedForCoordinatedOmission(100), PCTS));
  });

  it("columns of one interval (own layout) and merged columns: the whole equals the library's merge of corrected columns", async () => {
    const { corrected } = await viewOf(slots, 100);
    const groups = [await decodedAll2([slots[0], slots[1]]), await decodedAll2([slots[2]]), await decodedAll2([slots[3]])];
    expect(factsOfHist(corrected.h, PCTS)).toEqual(factsOfHist(perColumnOracle(groups, 100), PCTS));
  });

  it("the same with every interval on a non-zero unit (own layouts that differ from the merge layout)", async () => {
    const s = slots.map((sp) => ({ ...sp, lowest: 1024, values: sp.values.map(([v, c]) => [v * 1024, c] as [number, number]) }));
    const { corrected } = await viewOf(s, 100 * 1024);
    const groups = [await decodedAll2([s[0], s[1]]), await decodedAll2([s[2]]), await decodedAll2([s[3]])];
    expect(factsOfHist(corrected.h, PCTS)).toEqual(factsOfHist(perColumnOracle(groups, 100 * 1024), PCTS));
  });

  it("own-layout columns of a non-zero unit: the replayed max is the library's bucket low, not the exact value", async () => {
    // 2049 units at 1024 is not a bucket low on the own layout (its buckets are 2 units wide above 2048 units)
    // three distinct starts: a time axis, so each interval is a column of its own
    const s = [one([[2049 * 1024, 1]], { start: BASE, lowest: 1024 }), one([[7 * 1024, 1]], { start: BASE + 1000, lowest: 1024 }), one([[5 * 1024, 1]], { start: BASE + 2000, lowest: 1024 })];
    const { corrected } = await viewOf(s, 100 * 1024);
    const groups = [await decodedAll2([s[0]]), await decodedAll2([s[1]]), await decodedAll2([s[2]])];
    const expected = factsOfHist(perColumnOracle(groups, 100 * 1024), PCTS);
    expect(expected.max).not.toBe(2049 * 1024);
    expect(factsOfHist(corrected.h, PCTS)).toEqual(expected);
  });

  it("intervals on their own layout and on the merge layout give the same corrected counts", async () => {
    // the same values at 1024 units and at 1 unit: the corrected (value, count) pairs agree
    const unit = [[5120, 2], [3072, 1]] as [number, number][];
    const own = await viewOf([one(unit, { lowest: 1024 })], 2048);
    const merge1 = await viewOf([one(unit.map(([v, c]) => [v / 1024, c] as [number, number]), { lowest: 1 })], 2);
    expect(Array.from(own.corrected.bins)).toEqual(Array.from(merge1.corrected.bins).map((x, i) => (i % 2 === 0 ? x * 1024 : x)));
  });

  it("merging corrections differs from correcting the merge when the columns' layouts differ", async () => {
    const s = [one([[5000, 1]], { start: BASE, lowest: 1024 }), one([[3, 1]], { start: BASE + 1000 })];
    const { a, corrected } = await viewOf(s, 2000);
    const wholeCorrected = factsOfSparse2(a.store, s, 2000);
    expect(factsOfHist(corrected.h, PCTS)).not.toEqual(wholeCorrected);
  });
});

/** Decoded histograms of the specs, in order (the page's own layout per interval). */
const decodedAll2 = (specs: Spec[]) => Promise.all(specs.map(decodedOf));
/** The library's correction of the whole merge of the specs, read as the page reads a merge. */
const factsOfSparse2 = (_st: Store, specs: Spec[], co: number) => {
  const hs = specs.map((s) => histOf(s));
  return factsOfHist(addAllHist(hs, 3).copyCorrectedForCoordinatedOmission(co), PCTS);
};

// --- sensitivity rows (pipeline.ts) ----------------------------------------------------------------

const alwaysLive = () => true;
/**
 * A clock that moves on at every read, so every checkpoint sees a slice used up (a frozen clock would
 * never yield). It never goes back: the checkpoint compares with the time of its last yield, module-wide.
 */
let clockNow = 1e9;
const hurriedClock = () => vi.spyOn(performance, "now").mockImplementation(() => (clockNow += 50));
const inProcess: Decoder = async (tasks, total, onProgress, isCurrent) => {
  const results: ChunkResult[] = [];
  let bytes = 0;
  let histograms = 0;
  for (const task of tasks) {
    if (!isCurrent()) throw new Error(STALE_LOAD);
    const r = await decodeChunk(task);
    results.push(r);
    bytes += r.bytes;
    histograms += r.count;
    onProgress({ bytes, total, histograms });
  }
  return results;
};
/** A dataset of the specs, loaded as the page loads a log (pyramid included). */
const datasetOf = async (specs: Spec[]) => {
  const text = await logText(specs);
  const { ds } = await openDataset([{ name: "c.hlog", blob: new Blob([text]) }], false, () => {}, alwaysLive, inProcess);
  if (ds.hasTime) await buildPyramid(ds.store, alwaysLive);
  return ds;
};
const selOf = (co: number, threshold: number): Selection => ({
  range: null,
  series: "",
  unit: "ns",
  unitConfirmed: true,
  threshold,
  thresholdAuto: false,
  target: 99,
  coMode: "correct",
  co,
});
const noSlo = { setRange: () => {}, setSeries: () => {} };

// 30 intervals (one per second, ns values); the expected interval of the sensitivity tests is CO
const specs = Array.from({ length: 30 }, (_, k) => one([[k * 37 + 5, 2], [1000 + k * 111, 1], [4000, 1]], { start: BASE + k * 1000, end: BASE + k * 1000 + 999 }));
const CO = 1000;
// 400 intervals, each with its own bucket: long enough for the sliced work to yield
const MANY = Array.from({ length: 400 }, (_, k) => one([[k * 7 + 1, 1]], { start: BASE + k * 1000, end: BASE + k * 1000 + 999 }));
const FACTORS = [0.25, 0.5, 1, 2, 4, 10];

describe("sensitivity rows", () => {

  it("the rows at 0.25, 0.5, 1, 2, 4 and 10 x interval: computed rows match the library's correction at each", async () => {
    const ds = await datasetOf(specs);
    const pipe = new Pipeline(ds, true);
    const agg = await pipe.compute(selOf(CO, 2500), alwaysLive);
    await pipe.fillRows(agg, alwaysLive, () => {});
    const rows = pipe.view(selOf(CO, 2500), 1000, agg, noSlo)!.coSensitivity();
    expect(rows.map((r) => r.co)).toEqual(FACTORS.map((f) => CO * f));
    const hs = await decodedAll(specs);
    for (const row of rows) {
      const lib = factsOfHist(addAllHist(hs, 3).copyCorrectedForCoordinatedOmission(row.co), PCTS);
      expect(row.p99).toBe(lib.pcts[PCTS.indexOf(99)]);
      expect(row.share).toBeCloseTo(countWithin(Float64Array.from(lib.pairs.flat()), 2500) / lib.total, 12);
    }
  });

  it("before the rows are filled, the computed rows are pending; a row over the cost guard is refused", async () => {
    // 473,684 records at 2000 ns, interval 100: each makes floor(2000 / 100) - 1 = 19 synthetic values, so the
    // page's cost is 8,999,996. The rows: 0.25 (interval 25, 79 each: 3.79e7) is over the 2e7 limit, 0.5
    // (interval 50, 39 each: 1.85e7) is under it.
    const big = [one([[2000, 473_684]])];
    const ds = await datasetOf(big);
    const pipe = new Pipeline(ds, true);
    const sel = selOf(100, 1500);
    const agg = await pipe.compute(sel, alwaysLive);
    const before = pipe.view(sel, 1000, agg, noSlo)!.coSensitivity();
    expect(before.map((r) => r.state ?? "computed")).toEqual(["refused", "pending", "computed", "pending", "pending", "pending"]);
    await pipe.fillRows(agg, alwaysLive, () => {});
    const after = pipe.view(sel, 1000, agg, noSlo)!.coSensitivity();
    expect(after.map((r) => r.state ?? "computed")).toEqual(["refused", "computed", "computed", "computed", "computed", "computed"]);
  }, 60_000);

  it("a correction whose exact cost is over the limit is refused, with the exact figure in the message", async () => {
    // 473,684 records at 2000 ns, interval 25: 79 synthetic values each, 37,421,036 in all (over 2e7)
    const pipe = new Pipeline(await datasetOf([one([[2000, 473_684]])]), true);
    const agg = await pipe.compute(selOf(25, 1500), alwaysLive);
    expect(agg.co).toBe(0);
    expect(agg.coError).toBe(
      "An expected interval of 25 ns is too small for this data to correct in the browser (the longest stalls would need about 37.4M synthetic samples). Try 50 ns or more. Showing the data as recorded."
    );
  });

  it("correctOnTheFly equals correctSparse with the cached table, for any expected interval", async () => {
    const ds = await datasetOf(specs);
    const st = ds.store;
    const sel = select(st, -1, NONE, ALL, ds.hasTime, false);
    const sp = await mergedOf(st, sel);
    for (const co of [37, 250, 1000, 1234.5]) {
      const a = await correctOnTheFly(st, sp, co, scratchOf(st), ctx);
      const b = correctSparse(correctorOf(st, co), sp, scratchOf(st).merged);
      expect(Array.from(a.ix)).toEqual(Array.from(b.ix));
      expect(Array.from(a.cn)).toEqual(Array.from(b.cn));
      expect([a.total, a.max, a.min]).toEqual([b.total, b.max, b.min]);
    }
  });
});

describe("cancellation", () => {
  it("fillRows stops with STALE when the context turns stale, keeping the rows already filled", async () => {
    // 400 distinct buckets: each row runs several slices, so a stale query is seen mid-row
    const ds = await datasetOf(MANY);
    const pipe = new Pipeline(ds, true);
    const sel = selOf(CO, 2500);
    const agg = await pipe.compute(sel, alwaysLive);
    const clock = hurriedClock();
    try {
      let filled = 0;
      await expect(pipe.fillRows(agg, () => filled === 0, () => filled++)).rejects.toThrow(STALE);
      expect(filled).toBe(1);
      expect(agg.sens.size).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("correctOnTheFly throws STALE after a yield when no longer live", async () => {
    const ds = await datasetOf(MANY);
    const st = ds.store;
    const sp = await mergedOf(st, select(st, -1, NONE, ALL, ds.hasTime, false));
    const clock = hurriedClock();
    try {
      await expect(correctOnTheFly(st, sp, 37, scratchOf(st), { live: () => false })).rejects.toThrow(STALE);
    } finally {
      clock.mockRestore();
    }
  });
});

// --- the corrector table, the replay and the property test -------------------------------------

describe("corrector", () => {
  // there is no table of targets any more (see correction.ts): the synthetic values of a bucket are
  // generated when its counts are corrected, and the library's copy is the check of what they are

  it("copyBucketCount equals the bucket count of the library's copy, when the merge grew to hold a large value", async () => {
    for (const values of [[[5, 1]], [[5, 1], [3000, 1]], [[2 ** 20 + 7, 2], [9, 1]]] as [number, number][][]) {
      const sp = [one(values, { start: BASE }), one([[12, 1]], { start: BASE + 1000 })];
      const a = await loadLogs([{ name: "c.hlog", specs: sp }]);
      const st = a.store;
      const merged = await mergedOf(st, select(st, -1, NONE, ALL, a.hasTime, false));
      const lib = addAllHist(await decodedAll(sp), 3).copyCorrectedForCoordinatedOmission(10);
      expect(copyBucketCount(st, merged)).toBe(lib.bucketCount);
    }
  });
});

describe("replayMaxMin", () => {
  it("replays the library's max and min over corrected columns of mixed layouts", async () => {
    // columns: a merge of two intervals (merge layout), and a single interval on its own layout (lowest 1024)
    const cols = [
      [one([[700, 2]], { start: BASE }), one([[5, 1]], { start: BASE })],
      [one([[5120, 1]], { start: BASE + 1000, lowest: 1024 })],
    ];
    const copies = await Promise.all(
      cols.map(async (g) => (g.length === 1 ? (await decodedOf(g[0])).copyCorrectedForCoordinatedOmission(2000) : addAllHist(await decodedAll(g), 3).copyCorrectedForCoordinatedOmission(2000)))
    );
    const items = copies.map((h, q) => ({
      bc: h.bucketCount,
      max: h.maxValue,
      min: h.minNonZeroValue,
      total: h.totalCount,
      lay: q === 0 ? templateOf(3) : h,
      unit: q === 0 ? 0 : 10,
    }));
    const expected = factsOfHist(addAllHist(copies, 3), PCTS);
    expect(replayMaxMin(3, items)).toEqual({ max: expected.max, min: expected.min });
  });
});

describe("property: random histograms and intervals", () => {
  // A single interval keeps its own layout and the page corrects it with the library's copy (see series.ts);
  // several intervals are merged on the merge layout and corrected on sparse counts. Each case is checked.
  it("several intervals: the sparse correction equals the library's corrected copy of the merge, bucket by bucket (seeded)", async () => {
    let merges = 0;
    for (let trial = 0; trial < 60; trial++) {
      const r = rng(1000 + trial);
      const lowest = pickOne(r, [1, 1024]);
      const files = randomFiles(r, { files: int(r, 1, 3), intervals: int(r, 2, 25), mixPrecision: true, lowest });
      const all = flatten(files);
      const a = await loadLogs(files.map((f) => ({ name: f.name, specs: f.specs })));
      const st = a.store;
      const from = BASE + int(r, 0, 30000);
      const to = from + int(r, 0, 31000);
      const co = pickOne(r, [7, 50, 333, 2000, 100000]);
      const sel = select(st, -1, from, to, a.hasTime, false);
      if (sel.length < 2) continue;
      merges++;
      // without a time axis (fewer than three distinct starts) the range is the whole file, as select() has it
      const inRange = a.hasTime ? all.filter((s) => s.start >= from && s.start < to) : all;
      expect(sel.length).toBe(inRange.length);
      const actual = factsOfSparse(st, correctSparse(correctorOf(st, co), await mergedOf(st, sel), scratchOf(st).merged), PCTS);
      const expected = factsOfHist(addAllHist(await decodedAll(inRange), st.geometry.digits).copyCorrectedForCoordinatedOmission(co), PCTS);
      expect(actual).toEqual(expected);
    }
    expect(merges).toBeGreaterThan(30);
  }, 120_000);

  it("one interval: the page's correction is the library's copy on its own layout (seeded)", async () => {
    for (let trial = 0; trial < 40; trial++) {
      const r = rng(5000 + trial);
      // one interval in the file: a single interval has no time axis, so the page takes its whole selection
      const [spec] = flatten(randomFiles(r, { files: 1, intervals: 1, mixPrecision: true, lowest: pickOne(r, [1, 1024]) }));
      const a = await loadLogs([{ name: "one.hlog", specs: [spec] }]);
      const env = envOf(a.store, a.hasTime);
      const raw = await rawSeries("one", "x", { series: -1, from: NONE, to: ALL }, env);
      const co = pickOne(r, [7, 50, 333, 2000]);
      const corrected = await withCorrection(raw, env, co);
      const expected = factsOfHist((await decodedOf(spec)).copyCorrectedForCoordinatedOmission(co), PCTS);
      expect(factsOfHist(corrected.h, PCTS)).toEqual(expected);
    }
  }, 120_000);
});

const pickOne = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];

describe("2(a) the corrector's memory follows the occupied buckets, not the bucket domain", () => {
  it("1,000 values at 1 and one stall of 60,000 at co 1 (60k synthetic samples): the correction allocates typed arrays in proportion to them", async () => {
    const specs = [one([[1, 1000]], { start: BASE, end: BASE + 1000 }), one([[60_000, 1]], { start: BASE + 1000, end: BASE + 2000 })];
    const a = await loadLogs([{ name: "stall.hlog", specs }]);
    const st = a.store;
    const sp = await mergedOf(st, select(st, -1, NONE, ALL, a.hasTime, false));
    const dense = scratchOf(st).merged;
    const before = process.memoryUsage().arrayBuffers;
    const corrected = correctSparse(correctorOf(st, 1), sp, dense);
    const grown = process.memoryUsage().arrayBuffers - before;
    // the table over the whole domain is ~88M entries (about 1 GB); the synthetic samples need under 1 MB
    expect(grown).toBeLessThan(64 * 2 ** 20);
    const expected = factsOfHist(addAllHist(await decodedAll(specs), st.geometry.digits).copyCorrectedForCoordinatedOmission(1), ALL_PCTS);
    expect(factsOfSparse(st, corrected, ALL_PCTS)).toEqual(expected);
  });
});

describe("2(b) fractional expected intervals", () => {
  // every merged bucket of a fractional interval: the library's copy and the sparse correction must agree
  const smallSpecs = (r: () => number, n: number): Spec[] =>
    Array.from({ length: n }, (_, i) => ({
      start: BASE + int(r, 0, 20) * 1000 + i,
      end: BASE + 30_000 + i,
      tag: "t",
      values: Array.from({ length: int(r, 1, 4) }, () => [int(r, 1, 1500), int(r, 1, 3)] as [number, number]),
      digits: 3,
      lowest: 1,
    }));

  it("co = k/4 (dyadic): counts, total, percentiles and the exact cost equal the library's copy (seeded)", async () => {
    for (let trial = 0; trial < 30; trial++) {
      const r = rng(11_000 + trial);
      const specs = smallSpecs(r, int(r, 2, 8));
      const co = int(r, 1, 40) / 4;
      const a = await loadLogs([{ name: "k4.hlog", specs }]);
      const st = a.store;
      const sp = await mergedOf(st, select(st, -1, NONE, ALL, a.hasTime, false));
      const corrected = factsOfSparse(st, correctSparse(correctorOf(st, co), sp, scratchOf(st).merged), ALL_PCTS);
      const lib = addAllHist(await decodedAll(specs), st.geometry.digits).copyCorrectedForCoordinatedOmission(co);
      const expected = factsOfHist(lib, ALL_PCTS);
      expect({ total: corrected.total, pcts: corrected.pcts, pairs: corrected.pairs, min: corrected.min }).toEqual({
        total: expected.total,
        pcts: expected.pcts,
        pairs: expected.pairs,
        min: lib.minNonZeroValue,
      });
      expect(syntheticCount(st, sp, co)).toBe(lib.totalCount - sp.total);
    }
  });

  it("a value of 23 at co 5.75: the library's minimum is 5 (the floor of its last synthetic sample, 5.75), the page's is 5.75", async () => {
    const specs = [one([[23, 1]])];
    const a = await loadLogs([{ name: "min.hlog", specs }]);
    const st = a.store;
    const sp = await mergedOf(st, select(st, -1, NONE, ALL, a.hasTime, false));
    const lib = addAllHist(await decodedAll(specs), st.geometry.digits).copyCorrectedForCoordinatedOmission(5.75);
    expect(lib.minNonZeroValue).toBe(5);
    expect(correctSparse(correctorOf(st, 5.75), sp, scratchOf(st).merged).min).toBe(5);
  });

  it("non-dyadic intervals (0.1, 1/3, 0.7): the exact cost equals the samples the library's copy adds (seeded)", async () => {
    for (const co of [0.1, 1 / 3, 0.7]) {
      for (let trial = 0; trial < 10; trial++) {
        const r = rng(12_000 + trial);
        const specs = smallSpecs(r, int(r, 2, 6));
        const a = await loadLogs([{ name: "nd.hlog", specs }]);
        const st = a.store;
        const sp = await mergedOf(st, select(st, -1, NONE, ALL, a.hasTime, false));
        const lib = addAllHist(await decodedAll(specs), st.geometry.digits).copyCorrectedForCoordinatedOmission(co);
        expect(syntheticCount(st, sp, co)).toBe(lib.totalCount - sp.total);
      }
    }
  });

  it("a value of 2 at co 0.1: the library adds 18 samples (the float loop), and the page's cost says so", async () => {
    const specs = [one([[2, 1]])];
    const a = await loadLogs([{ name: "two.hlog", specs }]);
    const st = a.store;
    const sp = await mergedOf(st, select(st, -1, NONE, ALL, a.hasTime, false));
    const lib = addAllHist(await decodedAll(specs), st.geometry.digits).copyCorrectedForCoordinatedOmission(0.1);
    expect(lib.totalCount - 1).toBe(18);
    expect(syntheticCount(st, sp, 0.1)).toBe(18);
  });
});
