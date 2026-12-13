// query.ts, without the coordinated-omission section (correction.ts has its own spec).
// The oracle is JsHistogram.add(): the same intervals merged in the same order.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsHistogram } from "hdr-histogram-js";
import { BASE, decodedAll, loadLogs, type Spec } from "./testing/core/logs";
import { rng, int } from "./testing/core/prng";
import { randomFiles, flatten } from "./testing/core/random";
import { ALL_PCTS, addAll, factsOf, factsOfSparse, pairsOfHist } from "./testing/core/oracle";
import { PERCENTILES } from "./data";
import {
  Dense,
  STALE,
  addRun,
  checkpoint,
  column,
  columnsOf,
  merge,
  pairsOf,
  remapOwn,
  scratchOf,
  select,
  seriesPos,
  sumSparse,
  toHistogram,
  valuesAt,
  wholeOf,
  windowsOf,
  mergedMaxMin,
} from "./query";
import type { Store } from "./store";
import { buildPyramid } from "./pyramid";
import type { Assembled } from "./store";

const ctx = { live: () => true };
const at = (s: number, values: [number, number][], tag?: string, lowest?: number, digits?: number): Spec => ({
  start: BASE + s * 1000,
  end: BASE + (s + 1) * 1000,
  values,
  tag,
  lowest,
  digits,
});
const ALL = Number.POSITIVE_INFINITY;
const NONE = Number.NEGATIVE_INFINITY;

/** Merges the selection with the store's merge, and with the library's add() of the same intervals. */
const mergeAndOracle = async (a: Assembled, originals: JsHistogram[], sel: Uint32Array, pcts = ALL_PCTS) => {
  const st = a.store;
  const sp = await merge(st, sel, scratchOf(st), ctx);
  const actual = factsOfSparse(st, sp, pcts);
  const hs = Array.from(sel, (i) => originals[i]);
  const expected = hs.length === 1 ? factsOf(hs[0], pcts) : factsOf(addAll(hs, st.geometry.digits), pcts);
  return { actual, expected };
};

const allOf = (a: Assembled) => select(a.store, -1, NONE, ALL, a.hasTime, false);

describe("select", () => {
  // store order: 0 a@0, 1 b@1000, 2 a@2000, 3 b@3000, 4 a@4000, 5 a@1000 (a tie with 1, later in the file)
  const fixture = async () =>
    loadLogs([
      {
        name: "s.hlog",
        specs: [at(0, [[1, 1]], "a"), at(1, [[1, 1]], "b"), at(2, [[1, 1]], "a"), at(3, [[1, 1]], "b"), at(4, [[1, 1]], "a"), at(1, [[1, 1]], "a")],
      },
    ]);

  it("by series: only that series' intervals; -1 selects all series", async () => {
    const { store: st, hasTime } = await fixture();
    expect(Array.from(select(st, 0, NONE, ALL, hasTime, false))).toEqual([0, 2, 4, 5]);
    expect(Array.from(select(st, 1, NONE, ALL, hasTime, false))).toEqual([1, 3]);
    expect(Array.from(select(st, -1, NONE, ALL, hasTime, false))).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("by time: half-open [from, to), an interval starting at from is in and one at to is out", async () => {
    const { store: st, hasTime } = await fixture();
    const from = BASE + 1000;
    const to = BASE + 3000;
    expect(Array.from(select(st, -1, from, to, hasTime, false))).toEqual([1, 2, 5]);
    expect(Array.from(select(st, -1, from, from, hasTime, false))).toEqual([]);
  });

  it("an empty selection gives an empty array", async () => {
    const { store: st, hasTime } = await fixture();
    expect(select(st, 7, NONE, ALL, hasTime, false)).toEqual(new Uint32Array(0));
    expect(select(st, -1, BASE + 90_000, BASE + 99_000, hasTime, true)).toEqual(new Uint32Array(0));
  });

  it("file order when byTime is false, time order (ties in file order) when true", async () => {
    const { store: st, hasTime } = await fixture();
    expect(Array.from(select(st, -1, NONE, ALL, hasTime, true))).toEqual([0, 1, 5, 2, 3, 4]);
    expect(Array.from(select(st, 0, NONE, ALL, hasTime, true))).toEqual([0, 5, 2, 4]);
  });

  it("logs without timestamps ignore the range (whole file)", async () => {
    const { loadBase64 } = await import("./testing/core/logs");
    const a = await loadBase64([{ name: "b.txt", specs: [at(0, [[1, 1]]), at(1, [[2, 1]]), at(2, [[3, 1]])] }]);
    expect(a.hasTime).toBe(false);
    expect(Array.from(select(a.store, -1, 5e12, 6e12, false, false))).toEqual([0, 1, 2]);
    expect(Array.from(select(a.store, -1, 5e12, 6e12, false, true))).toEqual([0, 1, 2]);
  });

  it("selects by series within a time range, in the order asked", async () => {
    const { store: st, hasTime } = await fixture();
    expect(Array.from(select(st, 0, BASE + 1000, BASE + 5000, hasTime, true))).toEqual([5, 2, 4]);
  });
});

describe("merge (library add() oracle)", () => {
  it("a single interval is its own histogram on its own layout", async () => {
    const specs = [at(0, [[5, 3], [1500, 2], [70000, 1]], "x"), at(1, [[9, 1]], "x")];
    const a = await loadLogs([{ name: "m.hlog", specs }]);
    const originals = await decodedAll(specs);
    const { actual, expected } = await mergeAndOracle(a, originals, Uint32Array.of(0));
    expect(actual).toEqual(expected);
  });

  it("several intervals of one precision match add() of the same intervals", async () => {
    const specs = [at(0, [[5, 3], [1500, 2]], "x"), at(1, [[9, 1]], "x"), at(2, [[70000, 4], [0, 2]], "x")];
    const a = await loadLogs([{ name: "m.hlog", specs }]);
    const { actual, expected } = await mergeAndOracle(a, await decodedAll(specs), Uint32Array.of(2, 0, 1));
    expect(actual).toEqual(expected);
  });

  it("several intervals with different highest values auto-resize and match add()", async () => {
    const specs = [at(0, [[3, 1]], "x"), at(1, [[5001, 2]], "x"), at(2, [[90_000_000, 1]], "x"), at(3, [[12, 1]], "x")];
    const a = await loadLogs([{ name: "m.hlog", specs }]);
    const originals = await decodedAll(specs);
    for (const order of [[0, 1], [1, 0], [0, 2, 1, 3], [3, 2, 1, 0]]) {
      const { actual, expected } = await mergeAndOracle(a, originals, Uint32Array.from(order));
      expect(actual).toEqual(expected);
    }
  });

  it("different precision across files: counts, percentiles, min and max match add()", async () => {
    const files = [
      { name: "p2.hlog", specs: [at(0, [[5001, 2], [123, 1]], "x", 1, 2)] },
      { name: "p3.hlog", specs: [at(1, [[4001, 3]], "x", 1, 3), at(2, [[17, 1]], "x", 1, 3)] },
    ];
    const a = await loadLogs(files);
    const originals = await decodedAll(flatten(files));
    const { actual, expected } = await mergeAndOracle(a, originals, Uint32Array.of(0, 1, 2));
    expect(actual.total).toBe(expected.total);
    expect(actual.pcts).toEqual(expected.pcts);
    expect(actual.pairs).toEqual(expected.pairs);
    expect(actual.max).toBe(expected.max);
    expect(actual.max).toBe(4992);
    expect(actual.min).toBe(expected.min);
  });

  it("a later file coarser than the first matches add() in counts, percentiles, min and max", async () => {
    const files = [
      { name: "fine.hlog", specs: [at(0, [[7, 4], [300, 1]], "x", 1)] },
      { name: "coarse.hlog", specs: [at(1, [[3000, 2]], "x", 1024)] },
    ];
    const a = await loadLogs(files);
    const originals = await decodedAll(flatten(files));
    const { actual, expected } = await mergeAndOracle(a, originals, Uint32Array.of(0, 1));
    expect(actual.total).toBe(expected.total);
    expect(actual.pairs).toEqual(expected.pairs);
    expect(actual.pcts).toEqual(expected.pcts);
    expect(actual.min).toBe(expected.min);
    expect(actual.max).toBe(expected.max);
    expect(actual.max).toBe(2048);
  });

  it("a later file finer than the first keeps its values below the first file's unit (matches add())", async () => {
    const files = [
      { name: "coarse.hlog", specs: [at(0, [[3000, 2], [5, 1]], "x", 1024)] },
      { name: "fine.hlog", specs: [at(1, [[7, 4], [300, 1]], "x", 1)] },
    ];
    const a = await loadLogs(files);
    const originals = await decodedAll(flatten(files));
    const { actual, expected } = await mergeAndOracle(a, originals, Uint32Array.of(0, 1));
    expect(actual.total).toBe(expected.total);
    expect(actual.pairs).toEqual([[0, 1], [7, 4], [300, 1], [2048, 2]]);
    expect(expected.pairs).toEqual([[0, 1], [7, 4], [300, 1], [2048, 2]]);
    expect(actual.min).toBe(7);
    expect(expected.min).toBe(7);
  });

  it("zero values and all-zero intervals match add()", async () => {
    const specs = [at(0, [[0, 5]], "x"), at(1, [[0, 2], [4, 1]], "x"), at(2, [[0, 1]], "x")];
    const a = await loadLogs([{ name: "z.hlog", specs }]);
    const { actual, expected } = await mergeAndOracle(a, await decodedAll(specs), Uint32Array.of(0, 1, 2));
    expect(actual).toEqual(expected);
    const onlyZero = await mergeAndOracle(a, await decodedAll(specs), Uint32Array.of(0, 2));
    expect(onlyZero.actual).toEqual(onlyZero.expected);
  });

  it("empty intervals (no counts) do not change the merge's max and min", async () => {
    const specs = [at(0, [[40, 1]], "x"), at(1, [], "x"), at(2, [[900, 2]], "x")];
    const a = await loadLogs([{ name: "e.hlog", specs }]);
    const originals = await decodedAll(specs);
    const full = await mergeAndOracle(a, originals, Uint32Array.of(0, 1, 2));
    const without = await mergeAndOracle(a, originals, Uint32Array.of(0, 2));
    expect(full.actual).toEqual(full.expected);
    expect(full.actual.max).toBe(without.actual.max);
    expect(full.actual.min).toBe(without.actual.min);
  });

  it("an empty selection gives total 0, max 0, min MAX_SAFE_INTEGER and no pairs", async () => {
    const a = await loadLogs([{ name: "e.hlog", specs: [at(0, [[1, 1]], "x"), at(1, [[2, 1]], "x")] }]);
    const st = a.store;
    const sp = await merge(st, new Uint32Array(0), scratchOf(st), ctx);
    expect(sp.total).toBe(0);
    expect(sp.max).toBe(0);
    expect(sp.min).toBe(Number.MAX_SAFE_INTEGER);
    expect(sp.ix.length).toBe(0);
    expect(pairsOf(st, sp).length).toBe(0);
    expect(valuesAt(st, sp, ALL_PCTS)).toEqual(ALL_PCTS.map(() => 0));
  });

  it("the scratch is zeroed after a merge: a second merge with the same scratch is unchanged", async () => {
    const specs = [at(0, [[5, 3], [1500, 2]], "x"), at(1, [[9, 1]], "x"), at(2, [[70000, 4]], "x")];
    const a = await loadLogs([{ name: "m.hlog", specs }]);
    const st = a.store;
    const shared = scratchOf(st);
    const first = await merge(st, Uint32Array.of(0, 1), shared, ctx);
    const again = await merge(st, Uint32Array.of(2, 1), shared, ctx);
    const fresh = await merge(st, Uint32Array.of(2, 1), scratchOf(st), ctx);
    expect(again).toEqual(fresh);
    expect(factsOfSparse(st, first, ALL_PCTS)).toEqual(factsOfSparse(st, await merge(st, Uint32Array.of(0, 1), scratchOf(st), ctx), ALL_PCTS));
  });

  it("random selections over random datasets match add() (seeded property test)", async () => {
    for (let seed = 1; seed <= 12; seed++) {
      const r = rng(seed);
      const files = randomFiles(r, { files: 1 + (seed % 3), intervals: 30, tags: 3 });
      const a = await loadLogs(files);
      const originals = await decodedAll(flatten(files));
      for (let trial = 0; trial < 25; trial++) {
        const n = a.store.n;
        const pick = Array.from({ length: int(r, 1, Math.min(n, 9)) }, () => int(r, 0, n - 1));
        const sel = Uint32Array.from(pick);
        const { actual, expected } = await mergeAndOracle(a, originals, sel);
        expect(actual, `seed ${seed} trial ${trial}`).toEqual(expected);
      }
    }
  });

  it("uniform non-zero unit (every file lowest 1024): random selections match add() in full", async () => {
    for (let seed = 21; seed <= 26; seed++) {
      const r = rng(seed);
      const files = randomFiles(r, { files: 1 + (seed % 2), intervals: 30, tags: 3, lowest: 1024 });
      const a = await loadLogs(files);
      expect(a.store.geometry.unitMagnitude).toBe(10);
      const originals = await decodedAll(flatten(files));
      for (let trial = 0; trial < 20; trial++) {
        const n = a.store.n;
        const sel = Uint32Array.from(Array.from({ length: int(r, 1, Math.min(n, 9)) }, () => int(r, 0, n - 1)));
        const { actual, expected } = await mergeAndOracle(a, originals, sel);
        expect(actual, `seed ${seed} trial ${trial}`).toEqual(expected);
      }
    }
  });

  it("STALE is thrown when a newer query starts during a long merge", async () => {
    const specs = Array.from({ length: 400 }, (_, k) => at(k, [[k + 1, 1]], "x"));
    const a = await loadLogs([{ name: "long.hlog", specs }]);
    const st = a.store;
    const sel = allOf(a);
    const clock = vi.spyOn(performance, "now").mockReturnValue(1e9);
    try {
      await expect(merge(st, sel, scratchOf(st), { live: () => false })).rejects.toThrow(STALE);
    } finally {
      clock.mockRestore();
    }
  });

});

describe("max/min replay (mergedMaxMin)", () => {
  it("max and min are exact when items share a bucket layout", async () => {
    // all intervals have the same bucket count: add() copies the max and min exactly, here 5001 (not its bucket low)
    const specs = [at(0, [[5001, 1]], "x"), at(1, [[3, 2]], "x")];
    const a = await loadLogs([{ name: "x.hlog", specs }]);
    const sel = Uint32Array.of(0, 1);
    const mm = mergedMaxMin(a.store, sel);
    // the decoded max of 5001 is its bucket's highest equivalent value, 5003; add() copies it as it is
    expect(mm.max).toBe(a.store.max[0]);
    expect(mm.max).toBe(5003);
    expect(mm.min).toBe(3);
    const { actual, expected } = await mergeAndOracle(a, await decodedAll(specs), sel);
    expect(actual.max).toBe(expected.max);
    expect(actual.min).toBe(expected.min);
  });

  it("max and min are bucket lows when the items' layouts differ (matches add())", async () => {
    const files = [
      { name: "fine.hlog", specs: [at(0, [[7, 4]], "x", 1)] },
      { name: "coarse.hlog", specs: [at(1, [[3000, 2]], "x", 1024)] },
    ];
    const a = await loadLogs(files);
    const originals = await decodedAll(flatten(files));
    const { actual, expected } = await mergeAndOracle(a, originals, Uint32Array.of(0, 1));
    expect(actual.min).toBe(expected.min);
    expect(actual.max).toBe(expected.max);
    expect(expected.max).toBe(2048);
  });

  it("an item with no counts does not change max or min on a different layout", async () => {
    const files = [
      { name: "a.hlog", specs: [at(0, [[3000, 2]], "x", 1024)] },
      { name: "b.hlog", specs: [at(1, [], "x", 1)] },
    ];
    const a = await loadLogs(files);
    const originals = await decodedAll(flatten(files));
    for (const order of [[0, 1], [1, 0]]) {
      const { actual, expected } = await mergeAndOracle(a, originals, Uint32Array.from(order));
      expect(actual.max).toBe(expected.max);
      expect(actual.min).toBe(expected.min);
    }
  });

  it("an empty item on another layout does not lower the min (a 2-digit layout whose bucket low of MAX_SAFE_INTEGER is below it)", async () => {
    // the empty item's min is MAX_SAFE_INTEGER: its bucket low on a 2-digit layout (8.97e15) is below the real min (9e15)
    const files = [
      { name: "big.hlog", specs: [at(0, [[9_000_000_000_000_000, 1]], "x", 1024, 2)] },
      { name: "empty.hlog", specs: [at(1, [], "x", 1024, 2)] },
    ];
    const a = await loadLogs(files);
    const originals = await decodedAll(flatten(files));
    const { actual, expected } = await mergeAndOracle(a, originals, Uint32Array.of(0, 1));
    expect(actual.min).toBe(expected.min);
    expect(actual.max).toBe(expected.max);
  });

  it("the replay follows resizes: a later larger item sets the bucket count", async () => {
    const specs = [at(0, [[3, 1]], "x"), at(1, [[70_000, 1]], "x"), at(2, [[2, 1]], "x")];
    const a = await loadLogs([{ name: "r.hlog", specs }]);
    const originals = await decodedAll(specs);
    const sel = Uint32Array.of(0, 1, 2);
    const { actual, expected } = await mergeAndOracle(a, originals, sel);
    expect(actual).toEqual(expected);
  });
});

describe("percentiles (valuesAt)", () => {
  it("values at 0, 50, 99.9 and 100 match getValuesAtPercentiles", async () => {
    const specs = [at(0, [[10, 50], [200, 30], [5000, 15], [90_000, 5]], "x")];
    const a = await loadLogs([{ name: "pc.hlog", specs }]);
    const sel = Uint32Array.of(0);
    const { actual, expected } = await mergeAndOracle(a, await decodedAll(specs), sel, [0, 50, 99.9, 100]);
    expect(actual.pcts).toEqual(expected.pcts);
  });

  it("percentile 0 gives the lowest equivalent value, the others the highest", async () => {
    const specs = [at(0, [[5001, 1]], "x"), at(1, [[7, 1]], "x")];
    const a = await loadLogs([{ name: "pc.hlog", specs }]);
    const sp = await merge(a.store, Uint32Array.of(0, 1), scratchOf(a.store), ctx);
    const [p0, p100] = valuesAt(a.store, sp, [0, 100]);
    expect(p0).toBe(7);
    expect(p100).toBe(a.store.layoutMerged.highestEquivalentValue(5001));
  });

  it("NaN percentile gives 0", async () => {
    const a = await loadLogs([{ name: "pc.hlog", specs: [at(0, [[5, 1]], "x")] }]);
    const sp = await merge(a.store, Uint32Array.of(0), scratchOf(a.store), ctx);
    expect(valuesAt(a.store, sp, [Number.NaN, 50])[0]).toBe(0);
  });

  it("counts at a percentile use the library's rounding (a sweep of percentiles and totals)", async () => {
    // one value per count (1 .. total), so every count boundary shows in the value read at a percentile
    for (const total of [...Array.from({ length: 60 }, (_, k) => k + 1), 100, 1000]) {
      const specs = [at(0, Array.from({ length: total }, (_, k): [number, number] => [k + 1, 1]), "x")];
      const a = await loadLogs([{ name: "rd.hlog", specs }]);
      const pcts = [...Array.from({ length: 201 }, (_, k) => k / 2), ...Array.from({ length: 101 }, (_, k) => k)];
      const sp = await merge(a.store, Uint32Array.of(0), scratchOf(a.store), ctx);
      expect(valuesAt(a.store, sp, pcts), `total ${total}`).toEqual(factsOf((await decodedAll(specs))[0], pcts).pcts);
    }
  });

  it("7% of 100 values is 7 values (7 * 100 / 100 is just above 7 in floating point)", async () => {
    const specs = [at(0, Array.from({ length: 100 }, (_, k): [number, number] => [k + 1, 1]), "x")];
    const a = await loadLogs([{ name: "p7.hlog", specs }]);
    const sp = await merge(a.store, Uint32Array.of(0), scratchOf(a.store), ctx);
    expect(valuesAt(a.store, sp, [7])).toEqual([7]);
  });

  it("an empty merge gives 0 at every percentile", async () => {
    const a = await loadLogs([{ name: "pc.hlog", specs: [at(0, [[5, 1]], "x"), at(1, [], "x")] }]);
    const sp = await merge(a.store, Uint32Array.of(1), scratchOf(a.store), ctx);
    expect(valuesAt(a.store, sp, ALL_PCTS)).toEqual(ALL_PCTS.map(() => 0));
  });
});

describe("pairsOf, toHistogram, column", () => {
  it("pairsOf gives (value, count) pairs in index order, as the library's values", async () => {
    const specs = [at(0, [[5, 2], [3000, 1], [0, 4]], "x")];
    const a = await loadLogs([{ name: "pr.hlog", specs }]);
    const sp = await merge(a.store, Uint32Array.of(0), scratchOf(a.store), ctx);
    const flat = pairsOf(a.store, sp);
    const pairs: [number, number][] = [];
    for (let k = 0; k < flat.length; k += 2) pairs.push([flat[k], flat[k + 1]]);
    expect(pairs).toEqual(pairsOfHist((await decodedAll(specs))[0]));
  });

  it("toHistogram records the merge's counts and carries its max and min", async () => {
    const specs = [at(0, [[5001, 2]], "x"), at(1, [[3, 1]], "x")];
    const a = await loadLogs([{ name: "th.hlog", specs }]);
    const sp = await merge(a.store, Uint32Array.of(0, 1), scratchOf(a.store), ctx);
    const h = toHistogram(a.store, sp);
    const expected = addAll(await decodedAll(specs), a.store.geometry.digits);
    expect(h.totalCount).toBe(expected.totalCount);
    expect(h.maxValue).toBe(sp.max);
    expect(h.minNonZeroValue).toBe(sp.min);
    expect(h.getValuesAtPercentiles(...ALL_PCTS)).toEqual(expected.getValuesAtPercentiles(...ALL_PCTS));
  });

  it("toHistogram on the own layout (non-zero unit) reads like the library's single interval", async () => {
    const specs = [at(0, [[3000, 2], [5, 1], [70_000, 3]], "x", 1024)];
    const a = await loadLogs([{ name: "tho.hlog", specs }]);
    const st = a.store;
    const sp = await merge(st, Uint32Array.of(0), scratchOf(st), ctx);
    expect(sp.layout).toBe("own");
    const h = toHistogram(st, sp);
    const expected = (await decodedAll(specs))[0];
    expect(h.totalCount).toBe(expected.totalCount);
    expect(h.getValuesAtPercentiles(...ALL_PCTS)).toEqual(expected.getValuesAtPercentiles(...ALL_PCTS));
    expect(pairsOfHist(h)).toEqual(pairsOfHist(expected));
    expect(h.maxValue).toBe(expected.maxValue);
    expect(h.minNonZeroValue).toBe(expected.minNonZeroValue);
  });

  it("column: count, p (50, 90, 99, 99.9), max and bins match the merge", async () => {
    const specs = [at(0, [[12, 9], [400, 3], [9000, 1]], "x"), at(1, [[13, 4]], "x")];
    const a = await loadLogs([{ name: "co.hlog", specs }]);
    const sp = await merge(a.store, Uint32Array.of(0, 1), scratchOf(a.store), ctx);
    const col = column(a.store, sp, 0, 1);
    const expected = addAll(await decodedAll(specs), a.store.geometry.digits);
    expect(col.count).toBe(expected.totalCount);
    expect(col.p).toEqual(expected.getValuesAtPercentiles(...PERCENTILES));
    expect(col.max).toBe(expected.maxValue);
    expect(col.bins.length).toBe(pairsOfHist(expected).length * 2);
  });

  it("column.h is built on first read and equals toHistogram", async () => {
    const specs = [at(0, [[12, 9], [400, 3]], "x")];
    const a = await loadLogs([{ name: "co.hlog", specs }]);
    const sp = await merge(a.store, Uint32Array.of(0), scratchOf(a.store), ctx);
    const col = column(a.store, sp, 0, 1);
    const h1 = col.h;
    expect(col.h).toBe(h1);
    expect(h1.totalCount).toBe(toHistogram(a.store, sp).totalCount);
    expect(pairsOfHist(h1)).toEqual(pairsOfHist((await decodedAll(specs))[0]));
  });
});

describe("windowsOf", () => {
  // six intervals, one per second
  const sixStore = async () => (await loadLogs([{ name: "w.hlog", specs: Array.from({ length: 6 }, (_, k) => at(k, [[1, 1]], "x")) }])).store;

  it("fewer intervals than columns: one window per slot", async () => {
    const st = await sixStore();
    const sel = Uint32Array.of(0, 1, 2);
    const w = windowsOf(st, sel, 8);
    expect(w.from).toEqual([0, 1, 2]);
    expect(w.to).toEqual([1, 2, 3]);
    expect(w.key).toEqual([0, 1000, 2000].map((t) => t + Math.round(st.start[0]) - 0));
  });

  it("exactly maxCols slots: one slot per window", async () => {
    const st = await sixStore();
    const sel = Uint32Array.of(0, 1, 2, 3, 4, 5);
    const w = windowsOf(st, sel, 6);
    expect(w.from).toEqual([0, 1, 2, 3, 4, 5]);
    expect(w.to).toEqual([1, 2, 3, 4, 5, 6]);
    expect(w.key).toEqual(Array.from({ length: 6 }, (_, k) => Math.round(st.start[k])));
  });

  it("far more slots than maxCols: at most maxCols windows, covering every member once", async () => {
    const specs = Array.from({ length: 1000 }, (_, k) => at(k, [[1, 1]], "x"));
    const st = (await loadLogs([{ name: "w.hlog", specs }])).store;
    const sel = Uint32Array.from({ length: 1000 }, (_, k) => k);
    const w = windowsOf(st, sel, 240);
    expect(w.from.length).toBeLessThanOrEqual(240);
    expect(w.from[0]).toBe(0);
    expect(w.to[w.to.length - 1]).toBe(1000);
    for (let c = 0; c + 1 < w.from.length; c++) expect(w.to[c]).toBe(w.from[c + 1]);
  });

  it("one slot past maxCols gives maxCols windows, not half of them (241 slots, maxCols 240)", async () => {
    const specs = Array.from({ length: 241 }, (_, k) => at(k, [[1, 1]], "x"));
    const st = (await loadLogs([{ name: "w.hlog", specs }])).store;
    const w = windowsOf(st, Uint32Array.from({ length: 241 }, (_, k) => k), 240);
    expect(w.from.length).toBe(240);
    // one window holds two slots, the others one each: nothing is dropped
    expect(w.from[0]).toBe(0);
    expect(w.to[w.to.length - 1]).toBe(241);
  });

  it("slots are split into the windows as evenly as maxCols allows: 10 slots, 4 windows", async () => {
    const specs = Array.from({ length: 10 }, (_, k) => at(k, [[1, 1]], "x"));
    const st = (await loadLogs([{ name: "w.hlog", specs }])).store;
    const w = windowsOf(st, Uint32Array.from({ length: 10 }, (_, k) => k), 4);
    expect(w.from).toEqual([0, 2, 5, 7]);
    expect(w.to).toEqual([2, 5, 7, 10]);
  });

  it("intervals whose starts round to the same millisecond share a slot", async () => {
    const specs = [at(0, [[1, 1]], "x"), at(0, [[1, 1]], "x"), at(1, [[1, 1]], "x")];
    const st = (await loadLogs([{ name: "w.hlog", specs }])).store;
    const w = windowsOf(st, Uint32Array.of(0, 1, 2), 8);
    expect(w.from).toEqual([0, 2]);
    expect(w.to).toEqual([2, 3]);
  });

  it("an empty selection gives no windows", async () => {
    const st = await sixStore();
    expect(windowsOf(st, new Uint32Array(0), 8)).toEqual({ from: [], to: [], key: [] });
  });
});

describe("addRun, seriesPos, columnsOf with the pyramid", () => {
  it("addRun equals the library's counts for every (a, b) in an exhaustive sweep of 80 intervals", async () => {
    const specs = Array.from({ length: 80 }, (_, k) => at(k, [[(k * 37) % 500, 1 + (k % 3)], [k, 2]], "x"));
    const a = await loadLogs([{ name: "sw.hlog", specs }]);
    const st = a.store;
    await buildPyramid(st, () => true);
    const si = st.pyramid!.series[0];
    const originals = await decodedAll(specs);
    for (let lo = 0; lo < 80; lo++) {
      for (let hi = lo + 1; hi <= 80; hi++) {
        const dense = new Dense(st.denseLenMerged);
        addRun(st, si, lo, hi, dense);
        const sp = sparseOfDense(st, dense);
        const expected = factsOf(addAll(originals.slice(lo, hi), st.geometry.digits), []);
        expect(sp.total, `[${lo}, ${hi})`).toBe(expected.total);
        expect(sp.pairs, `[${lo}, ${hi})`).toEqual(expected.pairs);
      }
    }
  });

  it("seriesPos finds the first position with start >= t", async () => {
    const specs = [at(0, [[1, 1]], "x"), at(2, [[1, 1]], "x"), at(2, [[1, 1]], "x"), at(5, [[1, 1]], "x")];
    const a = await loadLogs([{ name: "sp.hlog", specs }]);
    await buildPyramid(a.store, () => true);
    const si = a.store.pyramid!.series[0];
    expect(seriesPos(si, BASE - 1)).toBe(0);
    expect(seriesPos(si, BASE + 2000)).toBe(1);
    expect(seriesPos(si, BASE + 2001)).toBe(3);
    expect(seriesPos(si, BASE + 99_000)).toBe(4);
  });

  it("columnsOf gives the library's column for each window, time columns in time order", async () => {
    const specs = Array.from({ length: 50 }, (_, k) => at((k * 7) % 50, [[k + 1, 1 + (k % 4)], [k * 3, 1]], "x"));
    const a = await loadLogs([{ name: "cl.hlog", specs }]);
    const st = a.store;
    const sel = select(st, -1, NONE, ALL, a.hasTime, true);
    const cols = await columnsOf(st, sel, 8, scratchOf(st), ctx);
    const w = windowsOf(st, sel, 8);
    const originals = await decodedAll(specs);
    let c = 0;
    for (let k = 0; k < w.from.length; k++) {
      const members = Array.from(sel.subarray(w.from[k], w.to[k]));
      const expected = addAll(members.map((i) => originals[i]), st.geometry.digits);
      if (expected.totalCount === 0) continue;
      const col = cols[c++];
      expect(col.count, `window ${k}`).toBe(expected.totalCount);
      expect(col.max, `window ${k}`).toBe(expected.maxValue);
      expect(col.p).toEqual(expected.getValuesAtPercentiles(...PERCENTILES));
      expect(col.bins.length).toBe(pairsOfHist(expected).length * 2);
    }
    expect(c).toBe(cols.length);
  });

  it("columns carry the window's first start, the latest end of its members, and the library's bins", async () => {
    const specs = Array.from({ length: 24 }, (_, k) => at(k, [[k + 1, 1 + (k % 3)], [k * 40, 2]], "x"));
    const a = await loadLogs([{ name: "ct.hlog", specs }]);
    const st = a.store;
    const sel = select(st, -1, NONE, ALL, a.hasTime, true);
    const cols = await columnsOf(st, sel, 6, scratchOf(st), ctx);
    const w = windowsOf(st, sel, 6);
    const originals = await decodedAll(specs);
    let c = 0;
    for (let k = 0; k < w.from.length; k++) {
      const members = Array.from(sel.subarray(w.from[k], w.to[k]));
      const expected = addAll(members.map((i) => originals[i]), st.geometry.digits);
      if (expected.totalCount === 0) continue;
      const col = cols[c++];
      expect(col.t0).toBe(st.start[members[0]]);
      expect(col.t1).toBe(Math.max(...members.map((i) => st.end[i])));
      expect(Array.from(col.bins)).toEqual(pairsOfHist(expected).flat());
    }
  });

  it("columns with the pyramid equal columns without it, for random ranges", async () => {
    const r = rng(42);
    const specs = Array.from({ length: 300 }, (_, k) => at(k, [[int(r, 1, 900), 1 + (k % 5)], [int(r, 1, 6000), 2]], `t${k % 2}`));
    const a = await loadLogs([{ name: "pyr.hlog", specs }]);
    const st = a.store;
    await buildPyramid(st, () => true);
    const series = 0;
    const si = st.pyramid!.series[series];
    for (let trial = 0; trial < 30; trial++) {
      const x = int(r, 0, 299);
      const y = int(r, x + 1, 300);
      const from = BASE + x * 1000 + int(r, 0, 500);
      const to = BASE + y * 1000 + int(r, 0, 500);
      const sel = select(st, series, from, to, a.hasTime, true);
      if (sel.length === 0) continue;
      const maxCols = [4, 9, 240][trial % 3];
      const raw = await columnsOf(st, sel, maxCols, scratchOf(st), ctx);
      const withPyr = await columnsOf(st, sel, maxCols, scratchOf(st), ctx, { si, base: seriesPos(si, from) });
      expect(withPyr.length, `trial ${trial}`).toBe(raw.length);
      raw.forEach((rc, k) => {
        const pc = withPyr[k];
        expect(pc.count).toBe(rc.count);
        expect(pc.max).toBe(rc.max);
        expect(pc.p).toEqual(rc.p);
        expect(pc.bins).toEqual(rc.bins);
      });
    }
  });

  it("a column of one interval keeps its own layout", async () => {
    const files = [{ name: "one.hlog", specs: [at(0, [[3000, 1]], "x", 1024), at(1, [[4000, 1]], "x", 1024), at(2, [[9, 1]], "x", 1024)] }];
    const a = await loadLogs(files);
    const st = a.store;
    const sel = select(st, 0, BASE, BASE + 1000, a.hasTime, true);
    expect(sel.length).toBe(1);
    const cols = await columnsOf(st, sel, 8, scratchOf(st), ctx);
    expect(cols.length).toBe(1);
    expect(cols[0].sparse.layout).toBe("own");
  });

  it("columnsOf skips columns with no counts", async () => {
    const specs = [at(0, [[5, 1]], "x"), at(1, [], "x"), at(2, [[6, 1]], "x")];
    const a = await loadLogs([{ name: "sk.hlog", specs }]);
    const st = a.store;
    const sel = select(st, -1, NONE, ALL, a.hasTime, true);
    const cols = await columnsOf(st, sel, 8, scratchOf(st), ctx);
    expect(cols.map((c) => c.count)).toEqual([1, 1]);
  });
});

describe("sumSparse, remapOwn, wholeOf", () => {
  it("sumSparse adds sparse parts and leaves the scratch zeroed", async () => {
    const specs = [at(0, [[5, 2], [3000, 1]], "x", 1024), at(1, [[5, 1]], "x", 1024)];
    const a = await loadLogs([{ name: "su.hlog", specs }]);
    const st = a.store;
    const dense = scratchOf(st).merged;
    const p = remapOwn(st, await merge(st, Uint32Array.of(0), scratchOf(st), ctx));
    const q = remapOwn(st, await merge(st, Uint32Array.of(1), scratchOf(st), ctx));
    const sum = sumSparse([p, q], dense);
    const expected = addAll(await decodedAll(specs), st.geometry.digits);
    expect(sum.total).toBe(expected.totalCount);
    expect(sparseOfDense(st, dense).pairs).toEqual([]);
    expect(sum.ix.length).toBe(sum.cn.length);
  });

  it("remapOwn moves buckets to the merge layout with the same values and counts", async () => {
    const specs = [at(0, [[3000, 2], [5, 1]], "x", 1024)];
    const a = await loadLogs([{ name: "ro.hlog", specs }]);
    const st = a.store;
    const own = await merge(st, Uint32Array.of(0), scratchOf(st), ctx);
    const merged = remapOwn(st, own);
    expect(merged.layout).toBe("merged");
    expect(factsOfSparse(st, merged, []).pairs).toEqual(pairsOfHist((await decodedAll(specs))[0]));
    expect(merged.total).toBe(own.total);
  });

  it("wholeOf with single-interval (own-layout) columns equals merge of the selection", async () => {
    // a non-zero unit, each interval alone in its slot: every column is on its own layout
    const specs = Array.from({ length: 6 }, (_, k) => at(k * 3, [[3000 + k, 2], [k + 1, 1]], "x", 1024));
    const a = await loadLogs([{ name: "wo.hlog", specs }]);
    const st = a.store;
    const byFile = select(st, -1, NONE, ALL, a.hasTime, false);
    const byTime = select(st, -1, NONE, ALL, a.hasTime, true);
    const cols = await columnsOf(st, byTime, 240, scratchOf(st), ctx);
    expect(cols.every((c) => c.sparse.layout === "own")).toBe(true);
    const whole = wholeOf(st, cols, byFile, scratchOf(st).merged);
    const direct = await merge(st, byFile, scratchOf(st), ctx);
    expect(factsOfSparse(st, whole, ALL_PCTS).pairs).toEqual(factsOfSparse(st, direct, ALL_PCTS).pairs);
    expect(whole.total).toBe(direct.total);
    expect(whole.max).toBe(direct.max);
    expect(whole.min).toBe(direct.min);
  });

  it("wholeOf equals merge of the whole selection (counts, max, min)", async () => {
    const r = rng(7);
    const specs = Array.from({ length: 120 }, (_, k) => at(int(r, 0, 60), [[int(r, 0, 4000), 1 + (k % 3)]], `t${k % 2}`));
    const a = await loadLogs([{ name: "wh.hlog", specs }]);
    const st = a.store;
    const byFile = select(st, -1, NONE, ALL, a.hasTime, false);
    const byTime = select(st, -1, NONE, ALL, a.hasTime, true);
    const cols = await columnsOf(st, byTime, 8, scratchOf(st), ctx);
    const whole = wholeOf(st, cols, byFile, scratchOf(st).merged);
    const direct = await merge(st, byFile, scratchOf(st), ctx);
    expect(factsOfSparse(st, whole, ALL_PCTS)).toEqual(factsOfSparse(st, direct, ALL_PCTS));
  });
});

describe("checkpoint", () => {
  afterEach(() => vi.restoreAllMocks());

  it("does not yield, and does not check the context, within 12 ms", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1e9);
    await checkpoint({ live: () => true }); // a slice starts here
    clock.mockReturnValue(1e9 + 5);
    await expect(checkpoint({ live: () => false })).resolves.toBeUndefined();
  });

  it("after a yield, throws STALE when the context is no longer live", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(2e9);
    await expect(checkpoint({ live: () => false })).rejects.toThrow(STALE);
    clock.mockReturnValue(2e9 + 50);
    await expect(checkpoint({ live: () => true })).resolves.toBeUndefined();
  });
});

/** The non-zero buckets of a dense scratch, as (value, count) on the merge layout, for a comparison with the library. */
const sparseOfDense = (st: Store, dense: Dense) => {
  const pairs: [number, number][] = [];
  let total = 0;
  for (let j = 0; j < dense.cn.length; j++) {
    if (dense.cn[j] === 0) continue;
    pairs.push([st.layoutMerged.valueFromIndex(j), dense.cn[j]]);
    total += dense.cn[j];
  }
  return { total, pairs };
};
