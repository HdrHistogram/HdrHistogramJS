// Timing of the whole pipeline on the big file (259,200 intervals, big/big-services.hlog), read from
// disk. Skipped unless PERF_BIG=1: `PERF_BIG=1 npx vitest run src/testing/core/perf-big.spec.ts`.
// Prints one PERF_BIG line of medians (ms). Pyramid off is measured before the pyramid is built.
import { describe, it } from "vitest";
import { readFileSync } from "node:fs";
import { Pipeline, openDataset, type Selection } from "../../pipeline";
import { buildPyramid, pyramidBytes } from "../../pyramid";
import { storeBytes } from "../../store";
import { Dense, column, columnsOf, compactDense, scratchOf, select, seriesPos, valuesAt } from "../../query";
import { correctorOf } from "../../correction";
import { rawSeries, withCorrection } from "../../series";

const selectOf = (st: Parameters<typeof select>[0], from: number, to: number, hasTime: boolean) => select(st, -1, from, to, hasTime, false);
import { UNIT_NS } from "../../format";
import { decodeChunk } from "../../load/decode";
import type { Decoder } from "../../load/ingest";
import type { ChunkResult } from "../../load/types";

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1];
const inProcess: Decoder = async (tasks, total, onProgress, isCurrent) => {
  const out: ChunkResult[] = [];
  let bytes = 0;
  let histograms = 0;
  for (const task of tasks) {
    if (!isCurrent()) throw new Error("stale load");
    const r = await decodeChunk(task);
    out.push(r);
    bytes += r.bytes;
    histograms += r.count;
    onProgress({ bytes, total, histograms });
  }
  return out;
};

const ranges: [string, number, number][] = [
  ["30-55", 0.3, 0.55],
  ["40-60", 0.4, 0.6],
  ["10-90", 0.1, 0.9],
  ["1pct", 0.5, 0.51],
  ["unaligned", 0.333, 0.417],
];

describe.skipIf(!process.env.PERF_BIG)("query timings (big)", () => {
  it("compute per range, pyramid off and on", async () => {
    const bytes = readFileSync(new URL("../../../big/big-services.hlog", import.meta.url));
    const blob = new Blob([bytes]);
    let t = performance.now();
    const { ds, threshold } = await openDataset([{ name: "big-services.hlog", blob }], true, () => {}, () => true, inProcess);
    const load = performance.now() - t;
    const unit = ds.unitGuess ?? "ns";
    const sel = (range: [number, number] | null, co = 0): Selection => ({
      range,
      series: "",
      unit,
      unitConfirmed: true,
      threshold,
      thresholdAuto: false,
      target: 99,
      coMode: co > 0 ? "correct" : "unchecked",
      co,
    });
    const span = ds.span;
    const at = (a: number, b: number): [number, number] => [span[0] + a * (span[1] - span[0]), span[0] + b * (span[1] - span[0])];
    const time = async (pyr: boolean, s: Selection, reps = 5) => {
      const xs: number[] = [];
      for (let r = 0; r < reps; r++) {
        const pipe = new Pipeline(ds, pyr);
        const t0 = performance.now();
        await pipe.compute(s, () => true);
        xs.push(performance.now() - t0);
      }
      return Math.round(median(xs));
    };
    const coSel = () => sel(null, (100 * UNIT_NS.ms) / UNIT_NS[unit]);
    const res: Record<string, number | string> = { load: Math.round(load), unit, storeMB: Math.round(storeBytes(ds.store) / 1e6) };
    for (const [name, a, b] of ranges) res[`off:${name}`] = await time(false, sel(at(a, b)));
    res["off:co100ms"] = await time(false, coSel(), 3);
    t = performance.now();
    await buildPyramid(ds.store, () => true);
    res.pyramidBuildMs = Math.round(performance.now() - t);
    res.pyramidMB = Math.round(pyramidBytes(ds.store.pyramid) / 1e6);
    for (const [name, a, b] of ranges) res[`on:${name}`] = await time(true, sel(at(a, b)));
    res["on:co100ms"] = await time(true, coSel(), 3);
    console.log("PERF_BIG " + JSON.stringify(res));
    // stages: the columns of one series, the correction of one series, and the compaction alone
    const st = ds.store;
    const all = selectOf(st, ...at(0.3, 0.55), ds.hasTime);
    const ms = async (f: () => unknown, reps = 5) => {
      const xs: number[] = [];
      for (let r = 0; r < reps; r++) {
        const t0 = performance.now();
        await f();
        xs.push(performance.now() - t0);
      }
      return Math.round(median(xs) * 10) / 10;
    };
    const stages: Record<string, number | string> = { entries: 0, intervals30_55: all.length, denseMerged: st.denseLenMerged };
    let entries = 0;
    for (let i = 0; i < st.n; i++) entries += st.entLen[i];
    stages.entries = entries;
    const scratch = scratchOf(st);
    const si = st.pyramid!.series[0];
    const byTime = select(st, 0, ...at(0.3, 0.55), ds.hasTime, true);
    const base = seriesPos(si, at(0.3, 0.55)[0]);
    stages.columnsOnePyr = await ms(() => columnsOf(st, byTime, 240, scratch, { live: () => true }, { si, base }));
    const cols = await columnsOf(st, byTime, 240, scratch, { live: () => true }, { si, base });
    stages.columnBuildPctBins = await ms(() => cols.map((c) => column(st, c.sparse, c.t0, c.t1)));
    const dense = new Dense(st.denseLenMerged);
    stages.compactOnly240 = await ms(() => {
      for (let c = 0; c < 240; c++) {
        for (let q = 0; q < 500; q++) dense.add((q * 27 + c) % st.denseLenMerged, 1);
        compactDense(dense);
      }
    });
    stages.fillOnly240 = await ms(() => {
      for (let c = 0; c < 240; c++) for (let q = 0; q < 500; q++) dense.add((q * 27 + c) % st.denseLenMerged, 1);
      for (let c = 0; c < 240; c++) for (let q = 0; q < 500; q++) dense.cn[(q * 27 + c) % st.denseLenMerged] = 0;
    });
    // the correction of one series at 100 ms (its corrector table is built on the first call)
    const co = (100 * UNIT_NS.ms) / UNIT_NS[unit];
    const env = { store: st, scratch, ctx: { live: () => true }, digits: ds.digits, hasTime: ds.hasTime };
    const raw = await rawSeries("s0", "", { series: 0, from: at(0.3, 0.55)[0], to: at(0.3, 0.55)[1] }, env);
    const t0 = performance.now();
    await withCorrection(raw, env, co);
    stages.correctSeries0FirstMs = Math.round((performance.now() - t0) * 10) / 10;
    stages.correctSeries0Ms = await ms(() => withCorrection(raw, env, co), 3);
    stages.correctorBuildMs = await ms(() => correctorOf(st, co * 1.5), 1);
    stages.rawSeries0Ms = await ms(() => rawSeries("s0", "", { series: 0, from: at(0.3, 0.55)[0], to: at(0.3, 0.55)[1] }, env), 3);
    console.log("PERF_STAGES " + JSON.stringify(stages));
    // the numbers the page reads, pyramid on and off, for three ranges: equal, column by column
    const digest = (agg: Awaited<ReturnType<Pipeline["compute"]>>) => {
      const s = agg.all;
      return {
        total: s.h.totalCount,
        max: s.h.maxValue,
        min: s.h.minNonZeroValue,
        p: Array.from(valuesAt(st, s.sp!, [50, 90, 99, 99.9])),
        bins: Array.from(s.bins),
        cols: s.cols.map((c) => [c.t0, c.t1, c.count, c.max, Array.from(c.p), Array.from(c.bins)]),
        perSeries: agg.per.map((p) => [p.name, p.h.totalCount, Array.from(p.bins).length]),
      };
    };
    const equal: Record<string, boolean> = {};
    for (const [name, a, b] of ranges.slice(0, 3)) {
      const s = sel(at(a, b));
      // rawSeries reads st.pyramid itself: the off side runs with the pyramid detached, as the page never builds it
      const saved = st.pyramid;
      st.pyramid = null;
      const off = digest(await new Pipeline(ds, false).compute(s, () => true));
      st.pyramid = saved;
      const on = digest(await new Pipeline(ds, true).compute(s, () => true));
      equal[name] = JSON.stringify(off) === JSON.stringify(on);
    }
    console.log("PERF_EQUAL " + JSON.stringify(equal));
  }, 900_000);
});
