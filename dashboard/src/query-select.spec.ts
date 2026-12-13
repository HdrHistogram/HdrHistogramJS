// select() of query.ts: the intervals of a series (or all) that start in a range, in file order or in
// time order. The oracle is the definition written out naively: filter, then sort. The page depends on
// the exact order (file order for the max and min replay, time order for the columns).
import { describe, expect, it } from "vitest";
import { BASE, loadLogs } from "./testing/core/logs";
import { rng, int } from "./testing/core/prng";
import { randomFiles, flatten } from "./testing/core/random";
import { select } from "./query";
import type { Store } from "./store";

const ALL = Number.POSITIVE_INFINITY;
const NONE = Number.NEGATIVE_INFINITY;

/** The definition: the intervals with the series and a start in [from, to) (all of them without a time axis). */
const naive = (st: Store, series: number, from: number, to: number, hasTime: boolean, byTime: boolean): number[] => {
  const ids: number[] = [];
  for (let i = 0; i < st.n; i++) {
    if (series >= 0 && st.series[i] !== series) continue;
    if (hasTime && !(st.start[i] >= from && st.start[i] < to)) continue;
    ids.push(i);
  }
  if (byTime) ids.sort((a, b) => st.start[a] - st.start[b] || a - b);
  return ids;
};

describe("select: the intervals of a range, in file order or time order", () => {
  it("equals the naive filter-and-sort for random series, ranges and orders (seeded)", async () => {
    let cases = 0;
    for (let trial = 0; trial < 50; trial++) {
      const r = rng(2000 + trial);
      const files = randomFiles(r, { files: int(r, 1, 3), intervals: int(r, 2, 40), mixPrecision: true, lowest: 1 });
      const a = await loadLogs(files.map((f) => ({ name: f.name, specs: f.specs })));
      const st = a.store;
      const n = flatten(files).length;
      expect(st.n).toBe(n);
      for (let q = 0; q < 8; q++) {
        const series = q === 0 ? -1 : int(r, -1, st.seriesNames.length - 1);
        const from = q < 2 ? NONE : BASE + int(r, 0, 40000);
        const to = q === 1 ? ALL : from + int(r, 0, 30000);
        for (const byTime of [false, true]) {
          const actual = Array.from(select(st, series, from, to, a.hasTime, byTime));
          expect(actual).toEqual(naive(st, series, from, to, a.hasTime, byTime));
          cases++;
        }
      }
    }
    expect(cases).toBeGreaterThan(700);
  });

  it("without a time axis, every interval of the series, in file order", async () => {
    const a = await loadLogs([{ name: "x.hlog", specs: [{ start: BASE, end: BASE + 1, values: [[5, 1]] }] }]);
    expect(Array.from(select(a.store, -1, NONE, ALL, false, false))).toEqual([0]);
  });
});
