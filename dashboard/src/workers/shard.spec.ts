// The query workers: a worker's answer must equal the main thread's own answer, on every column, for
// any series, range, maxCols and dataset shape. The transport is simulated with structuredClone and
// a transfer list, so a use-after-transfer shows up here and not only in the browser.
import { describe, expect, it } from "vitest";
import type { Store } from "../store";
import { rawSeries, allFrame, allFromParts, type Env, type SeriesView } from "../series";
import { scratchOf } from "../query";
import { BASE, loadLogs, type Spec } from "../testing/core/logs";
import { rng } from "../testing/core/prng";
import { randomFiles } from "../testing/core/random";
import { pairsOfHist } from "../testing/core/oracle";
import { allFromWorkers, answerRows, partitionStore, shardStore, storeOfRows, viewOfReply, type RowsReply, type ShardMeta } from "./shard";
import { QueryHost } from "./host";
import { transferOf } from "./pool";

/** A message as the wire carries it: cloned, with its buffers moved (the sources are detached). */
const wire = <T>(value: T): T => structuredClone(value, { transfer: transferOf(value) });

const envOf = (st: Store, hasTime: boolean): Env => ({ store: st, scratch: scratchOf(st), ctx: { live: () => true }, digits: st.geometry.digits, hasTime });

const plainSp = (sp: SeriesView["sp"]) => (sp ? { ix: [...sp.ix], cn: [...sp.cn], total: sp.total, max: sp.max, min: sp.min, layout: sp.layout } : undefined);

/** Every number the page reads from a series view, as plain data. */
const plainView = (v: SeriesView) => ({
  bins: [...v.bins],
  sp: plainSp(v.sp),
  cols: v.cols.map((c) => ({ t0: c.t0, t1: c.t1, count: c.count, p: c.p, max: c.max, bins: [...c.bins], sparse: plainSp(c.sparse), hPairs: pairsOfHist(c.h) })),
  h: { total: v.h.totalCount, max: v.h.maxValue, min: v.h.minNonZeroValue, pairs: pairsOfHist(v.h) },
});

interface Cluster {
  st: Store;
  hasTime: boolean;
  hosts: QueryHost[];
  metas: ShardMeta[];
}

/** Hosts for a store: series s goes to host s % workers, as the pool routes it. */
const clusterOf = (st: Store, hasTime: boolean, workers: number): Cluster => {
  const metas = partitionStore(st, hasTime);
  const hosts = Array.from({ length: workers }, () => new QueryHost());
  for (let w = 0; w < workers; w++) hosts[w].install(wire(metas.filter((m) => m.series % workers === w)));
  return { st, hasTime, hosts, metas };
};

const rawFrom = async (c: Cluster, s: number, from: number, to: number, maxCols: number, gen = 1): Promise<SeriesView> => {
  const reply = await c.hosts[s % c.hosts.length].raw(gen, s, from, to, maxCols);
  if ("stale" in reply) throw new Error("unexpected stale reply");
  return viewOfReply(c.st, "n", "c", wire(reply));
};

const rowsFrom = async (c: Cluster, from: number, to: number): Promise<RowsReply[]> => {
  const all: RowsReply[] = [];
  for (const h of c.hosts) {
    const r = h.rows(1, from, to);
    if ("stale" in r) throw new Error("unexpected stale rows");
    all.push(...r.map((x) => wire(x)));
  }
  return all;
};

const datasetOf = async (seed: number, o: { files: number; intervals: number; tags: number; mixPrecision?: boolean; mixUnit?: boolean }) => {
  const r = rng(seed);
  const files = randomFiles(r, o).map((f) => ({ name: f.name, specs: f.specs as Spec[] }));
  return (await loadLogs(files)).store;
};

const hasTimeOf = (st: Store) => new Set(st.start).size >= 3;

/** A random range over the store's time axis, or the whole file (also when there is no time axis). */
const rangeOf = (r: () => number, st: Store, hasTime: boolean): [number, number] => {
  if (!hasTime || r() < 0.15) return [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < st.n; i++) {
    lo = Math.min(lo, st.start[i]);
    hi = Math.max(hi, st.start[i]);
  }
  const from = lo + Math.floor(r() * (hi - lo));
  const to = from + Math.floor(r() * (hi - from + 1000));
  return [from, to];
};

const WHOLE: [number, number] = [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];

describe("worker raw answers equal the main thread", () => {
  for (let seed = 1; seed <= 10; seed++) {
    it(`seed ${seed}: per-series views, mixed precision and units, random ranges and maxCols`, async () => {
      const st = await datasetOf(seed, { files: 1 + (seed % 2), intervals: 80 + seed * 15, tags: 1 + (seed % 5), mixPrecision: seed % 3 === 0, mixUnit: seed % 4 === 0 });
      const hasTime = hasTimeOf(st);
      const S = st.seriesNames.length;
      const c = clusterOf(st, hasTime, Math.max(1, Math.min(S, 2)));
      const r = rng(seed * 7);
      for (let k = 0; k < 6; k++) {
        const s = Math.floor(r() * S);
        const [from, to] = rangeOf(r, st, hasTime);
        const maxCols = 1 + Math.floor(r() * 300);
        const main = await rawSeries("n", "c", { series: s, from, to }, envOf(st, hasTime), maxCols);
        expect(plainView(await rawFrom(c, s, from, to, maxCols))).toEqual(plainView(main));
      }
    });
  }

  it("more series than workers, after the pyramids are built", async () => {
    const st = await datasetOf(42, { files: 1, intervals: 200, tags: 5 });
    const c = clusterOf(st, true, 2);
    await Promise.all(c.hosts.map((h) => h.ready()));
    for (let s = 0; s < st.seriesNames.length; s++) {
      const main = await rawSeries("n", "c", { series: s, from: WHOLE[0], to: WHOLE[1] }, envOf(st, true), 240);
      expect(plainView(await rawFrom(c, s, WHOLE[0], WHOLE[1], 240))).toEqual(plainView(main));
    }
  });

  it("one series only, with a range inside a single column", async () => {
    const st = await datasetOf(7, { files: 1, intervals: 40, tags: 1 });
    const c = clusterOf(st, true, 1);
    const from = BASE + 3000;
    const to = BASE + 4000;
    const main = await rawSeries("n", "c", { series: 0, from, to }, envOf(st, true), 10);
    expect(plainView(await rawFrom(c, 0, from, to, 10))).toEqual(plainView(main));
  });

  it("logs without a time axis: the whole file is one merge", async () => {
    const specs: Spec[] = [0, 1, 2].map((k) => ({ start: BASE, end: BASE + 1000, values: [[10 + k, 2]], tag: `t${k % 2}` }));
    const st = (await loadLogs([{ name: "flat.hlog", specs }])).store;
    expect(hasTimeOf(st)).toBe(false);
    const c = clusterOf(st, false, 2);
    for (let s = 0; s < st.seriesNames.length; s++) {
      const main = await rawSeries("n", "c", { series: s, from: WHOLE[0], to: WHOLE[1] }, envOf(st, false), 240);
      expect(plainView(await rawFrom(c, s, WHOLE[0], WHOLE[1], 240))).toEqual(plainView(main));
    }
  });
});

describe("the All view from workers equals the main thread's", () => {
  for (let seed = 1; seed <= 8; seed++) {
    it(`seed ${seed}: parts when they line up, sparse rows otherwise (gaps, more than 8 series)`, async () => {
      const tags = seed % 2 === 0 ? 9 : 3;
      const st = await datasetOf(100 + seed, { files: 2, intervals: 60 + seed * 10, tags, mixPrecision: true, mixUnit: seed % 3 === 0 });
      const hasTime = hasTimeOf(st);
      const S = st.seriesNames.length;
      const c = clusterOf(st, hasTime, Math.min(3, S));
      const r = rng(seed * 11);
      for (let k = 0; k < 4; k++) {
        const [from, to] = rangeOf(r, st, hasTime);
        const maxCols = 1 + Math.floor(r() * 240);
        const main = await rawSeries("All series", "", { series: -1, from, to }, envOf(st, hasTime), maxCols);
        const parts: SeriesView[] = [];
        for (let s = 0; s < S; s++) parts.push(await rawFrom(c, s, from, to, maxCols));
        const viaParts = await allFromParts("All series", "", { series: -1, from, to }, envOf(st, hasTime), parts, maxCols);
        if (viaParts) expect(plainView(viaParts)).toEqual(plainView(main));
        const viaWorkers = await allFromWorkers(st, hasTime, "All series", "", { from, to }, maxCols, parts, () => rowsFrom(c, from, to));
        expect(plainView(viaWorkers)).toEqual(plainView(main));
        // the frame (windows, max, min, times) prepared while the workers compute gives the same view
        const frame = allFrame({ series: -1, from, to }, envOf(st, hasTime), maxCols);
        const framed = await allFromWorkers(st, hasTime, "All series", "", { from, to }, maxCols, parts, () => rowsFrom(c, from, to), undefined, frame);
        expect(plainView(framed)).toEqual(plainView(main));
      }
    });
  }

  it("answerRows keeps the file order and the series ids", async () => {
    const st = await datasetOf(9, { files: 1, intervals: 50, tags: 3 });
    const rows = answerRows(shardStore(partitionStore(st, true)[0]), true, 0, WHOLE[0], WHOLE[1]);
    expect([...rows.gi]).toEqual([...rows.gi].sort((a, b) => a - b));
    const mini = storeOfRows([rows], st, true);
    expect(mini.n).toBe(rows.gi.length);
  });
});

describe("stale requests", () => {
  it("a request superseded by a newer generation answers stale, and the newer one is exact", async () => {
    const st = await datasetOf(5, { files: 1, intervals: 120, tags: 2 });
    const c = clusterOf(st, true, 1);
    const old = c.hosts[0].raw(1, 0, WHOLE[0], WHOLE[1], 240);
    const fresh = c.hosts[0].raw(2, 0, WHOLE[0], WHOLE[1], 240);
    expect(await old).toEqual({ stale: true });
    const reply = await fresh;
    expect("stale" in reply).toBe(false);
    if (!("stale" in reply)) {
      const main = await rawSeries("n", "c", { series: 0, from: WHOLE[0], to: WHOLE[1] }, envOf(st, true), 240);
      expect(plainView(viewOfReply(st, "n", "c", wire(reply)))).toEqual(plainView(main));
    }
  });
});
