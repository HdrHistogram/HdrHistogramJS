// pyramid.ts: pre-merged time blocks per series (levels 16, 64, 256, 1024), checked against the library.
import { describe, expect, it, vi } from "vitest";
import type { JsHistogram } from "hdr-histogram-js";
import type { ChunkResult } from "./load/types";
import type { Part } from "./store";
import { assemble } from "./store";
import { BASE, decodedAll, loadLogs, type Spec } from "./testing/core/logs";
import { rng, int } from "./testing/core/prng";
import { flatten, randomFiles } from "./testing/core/random";
import { addAll, pairsOfHist } from "./testing/core/oracle";
import { Dense, addRun, columnsOf, scratchOf, seriesPos, select } from "./query";
import { LEVEL_SIZES, buildPyramid, pyramidBytes, type Level, type SeriesIndex } from "./pyramid";
import type { Store } from "./store";

const at = (s: number, values: [number, number][], tag?: string, lowest?: number): Spec => ({
  start: BASE + s * 1000,
  end: BASE + (s + 1) * 1000,
  values,
  tag,
  lowest,
});

/** A one-file part of 16 intervals, each with one bucket at `index` (own and merge layouts are the same, unit 0). */
const chunkPart = (index: number): Part => {
  const n = 16;
  const chunk: ChunkResult = {
    unitMagnitude: new Uint8Array(n),
    bytes: 1,
    count: n,
    start: Float64Array.from({ length: n }, (_, k) => BASE + k * 1000),
    end: Float64Array.from({ length: n }, (_, k) => BASE + (k + 1) * 1000),
    total: new Float64Array(n).fill(1),
    max: new Float64Array(n).fill(1),
    min: new Float64Array(n).fill(1),
    bc: new Uint8Array(n).fill(1),
    digits: new Uint8Array(n).fill(3),
    tag: new Uint32Array(n),
    tags: ["x"],
    entLen: new Uint32Array(n).fill(1),
    ix: index < 0x10000 ? Uint16Array.from({ length: n }, () => index) : Uint32Array.from({ length: n }, () => index),
    cn: new Uint16Array(n).fill(1),
    ixM: null,
    maxIdx: index,
    maxIdxM: index,
    dataLines: n,
    jHiccup: false,
    firstData: null,
  };
  return { name: "chunk.hlog", mode: "log", chunks: [chunk] };
};

/** Pairs of a level block, as (value, count) on the merge layout. */
const blockPairs = (st: Store, lv: Level, b: number): [number, number][] => {
  const out: [number, number][] = [];
  for (let k = lv.off[b]; k < lv.off[b + 1]; k++) out.push([st.layoutMerged.valueFromIndex(lv.ix[k]), lv.cn[k]]);
  return out;
};

/** The library's merge of a series' intervals at positions [from, to) of its time order. */
const libraryRun = (st: Store, si: SeriesIndex, originals: JsHistogram[], from: number, to: number) => {
  const hs: JsHistogram[] = [];
  for (let x = from; x < to; x++) hs.push(originals[si.order[x]]);
  return addAll(hs, st.geometry.digits);
};

/** Every (value, count) of a dense scratch, on the merge layout. */
const denseFacts = (st: Store, d: Dense): { total: number; pairs: [number, number][] } => {
  const pairs: [number, number][] = [];
  let total = 0;
  for (let j = 0; j < d.cn.length; j++) {
    if (d.cn[j] === 0) continue;
    pairs.push([st.layoutMerged.valueFromIndex(j), d.cn[j]]);
    total += d.cn[j];
  }
  return { total, pairs };
};

describe("structure", () => {
  it("LEVEL_SIZES is [16, 64, 256, 1024]", () => {
    expect(LEVEL_SIZES).toEqual([16, 64, 256, 1024]);
  });

  it("each level has floor(n / size) blocks, with non-decreasing offsets that end at the pair count", async () => {
    const specs = Array.from({ length: 300 }, (_, k) => at(k, [[k + 1, 1 + (k % 3)], [k * 5, 1]], "x"));
    const a = await loadLogs([{ name: "s.hlog", specs }]);
    await buildPyramid(a.store, () => true);
    const si = a.store.pyramid!.series[0];
    expect(si.levels.map((l) => l.size)).toEqual(LEVEL_SIZES);
    for (const lv of si.levels) {
      const nb = Math.floor(si.order.length / lv.size);
      expect(lv.off.length).toBe(nb + 1);
      for (let b = 0; b < nb; b++) expect(lv.off[b + 1]).toBeGreaterThanOrEqual(lv.off[b]);
      expect(lv.off[nb]).toBe(lv.ix.length);
      expect(lv.cn.length).toBe(lv.ix.length);
    }
  });

  it("a series with fewer than 16 intervals has no full block", async () => {
    const specs = Array.from({ length: 15 }, (_, k) => at(k, [[k + 1, 1]], "x"));
    const a = await loadLogs([{ name: "few.hlog", specs }]);
    await buildPyramid(a.store, () => true);
    for (const lv of a.store.pyramid!.series[0].levels) expect(lv.off.length).toBe(1);
  });

  it("each block is the library's sum of its intervals, at every level (seeded data, 2,100 intervals)", async () => {
    const r = rng(11);
    const specs = Array.from({ length: 2100 }, (_, k) => at(k, [[int(r, 0, 3000), 1 + int(r, 0, 3)], [int(r, 0, 90), 1]], `t${k % 2}`));
    const a = await loadLogs([{ name: "lv.hlog", specs }]);
    const st = a.store;
    await buildPyramid(st, () => true);
    const originals = await decodedAll(specs);
    for (let s = 0; s < st.seriesNames.length; s++) {
      const si = st.pyramid!.series[s];
      for (const lv of si.levels) {
        const nb = Math.floor(si.order.length / lv.size);
        for (let b = 0; b < nb; b++) {
          const expected = pairsOfHist(libraryRun(st, si, originals, b * lv.size, (b + 1) * lv.size));
          expect(blockPairs(st, lv, b), `series ${s}, size ${lv.size}, block ${b}`).toEqual(expected);
        }
      }
    }
  });

  it("block counts narrow to 16 bits at 65535 and widen to 32 bits at 65536", async () => {
    const specsOf = (count: number) => [at(0, [[1, count]], "x"), ...Array.from({ length: 15 }, (_, k) => at(k + 1, [], "x"))];
    const low = await loadLogs([{ name: "c1.hlog", specs: specsOf(65535) }]);
    await buildPyramid(low.store, () => true);
    expect(low.store.pyramid!.series[0].levels[0].cn).toBeInstanceOf(Uint16Array);
    expect(Array.from(low.store.pyramid!.series[0].levels[0].cn)).toEqual([65535]);

    const high = await loadLogs([{ name: "c2.hlog", specs: specsOf(65536) }]);
    await buildPyramid(high.store, () => true);
    expect(high.store.pyramid!.series[0].levels[0].cn).toBeInstanceOf(Uint32Array);
    expect(Array.from(high.store.pyramid!.series[0].levels[0].cn)).toEqual([65536]);
  });

  it("a higher level can need 32-bit counts while the level below stays at 16 bits", async () => {
    // 64 intervals of 2,000 in one bucket: each 16-interval block is 32,000 (16 bits), each 64-interval block 128,000 (32 bits)
    const specs = Array.from({ length: 64 }, (_, k) => at(k, [[1, 2000]], "x"));
    const a = await loadLogs([{ name: "lvl.hlog", specs }]);
    await buildPyramid(a.store, () => true);
    const [l16, l64] = a.store.pyramid!.series[0].levels;
    expect(l16.cn).toBeInstanceOf(Uint16Array);
    expect(l64.cn).toBeInstanceOf(Uint32Array);
    expect(Array.from(l16.cn)).toEqual([32000, 32000, 32000, 32000]);
    expect(Array.from(l64.cn)).toEqual([128000]);
  });

  it("a block bucket sum above 2^32 - 1 throws", async () => {
    const max = 0xffffffff;
    const specs = [at(0, [[1, max]], "x"), at(1, [[1, max]], "x"), ...Array.from({ length: 14 }, (_, k) => at(k + 2, [], "x"))];
    const a = await loadLogs([{ name: "ov.hlog", specs }]);
    await expect(buildPyramid(a.store, () => true)).rejects.toThrow(/4 billion/);
    expect(a.store.pyramid).toBeNull();
  });

  it("a block bucket sum of exactly 2^32 - 1 is kept", async () => {
    const max = 0xffffffff;
    const specs = [at(0, [[1, max]], "x"), ...Array.from({ length: 15 }, (_, k) => at(k + 1, [], "x"))];
    const a = await loadLogs([{ name: "ok.hlog", specs }]);
    await buildPyramid(a.store, () => true);
    expect(Array.from(a.store.pyramid!.series[0].levels[0].cn)).toEqual([max]);
  });

  it("block bucket indexes narrow to 16 bits when denseLenMerged is 65536, not above", async () => {
    // a value of merge-layout index 65535 needs about 2^73 at 3 digits (not exact in JS), so the chunk is built directly
    const fit = assemble([chunkPart(65535)], { digits: 3, unitMagnitude: 0 });
    expect(fit.store.denseLenMerged).toBe(65536);
    await buildPyramid(fit.store, () => true);
    expect(fit.store.pyramid!.series[0].levels[0].ix).toBeInstanceOf(Uint16Array);
    const over = assemble([chunkPart(65536)], { digits: 3, unitMagnitude: 0 });
    expect(over.store.denseLenMerged).toBe(65537);
    await buildPyramid(over.store, () => true);
    expect(over.store.pyramid!.series[0].levels[0].ix).toBeInstanceOf(Uint32Array);
  });

  it("pyramidBytes sums the typed arrays of every series and level, nothing without a pyramid", async () => {
    expect(pyramidBytes(null)).toBe(0);
    const specs = Array.from({ length: 40 }, (_, k) => at(k, [[k + 1, 2]], `t${k % 2}`));
    const a = await loadLogs([{ name: "pb.hlog", specs }]);
    await buildPyramid(a.store, () => true);
    const p = a.store.pyramid!;
    let expected = 0;
    for (const s of p.series) {
      expected += s.order.byteLength + s.starts.byteLength;
      for (const l of s.levels) expected += l.off.byteLength + l.ix.byteLength + l.cn.byteLength;
    }
    expect(pyramidBytes(p)).toBe(expected);
  });
});

describe("build", () => {
  it("builds one index per series, each holding that series' intervals in time order", async () => {
    const specs = [at(3, [[1, 1]], "b"), at(1, [[1, 1]], "a"), at(2, [[1, 1]], "b"), at(1, [[1, 1]], "b"), at(0, [[1, 1]], "a")];
    const a = await loadLogs([{ name: "tw.hlog", specs }]);
    await buildPyramid(a.store, () => true);
    const st = a.store;
    expect(st.pyramid!.series.length).toBe(2);
    // series 0 is "b" (first appearance), its intervals are 0, 2, 3 by start: file order breaks the tie at 1s
    expect(Array.from(st.pyramid!.series[0].order)).toEqual([3, 2, 0]);
    expect(Array.from(st.pyramid!.series[1].order)).toEqual([4, 1]);
    expect(Array.from(st.pyramid!.series[0].starts)).toEqual([BASE + 1000, BASE + 2000, BASE + 3000]);
  });

  it("a stale build returns false and attaches nothing, whenever it is noticed", async () => {
    const specs = Array.from({ length: 400 }, (_, k) => at(k, [[k + 1, 1]], "x"));
    const a = await loadLogs([{ name: "st.hlog", specs }]);
    expect(await buildPyramid(a.store, () => false)).toBe(false);
    expect(a.store.pyramid).toBeNull();
    // a newer query starts while the build yields (a slice of more than 12 ms has passed): the build stops
    const clock = vi.spyOn(performance, "now");
    let t = 1e9;
    clock.mockImplementation(() => (t += 1000));
    let calls = 0;
    try {
      expect(await buildPyramid(a.store, () => ++calls < 3)).toBe(false);
    } finally {
      clock.mockRestore();
    }
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(a.store.pyramid).toBeNull();
  });

  it("the pyramid's blocks equal the raw sums for seeded random datasets with several files", async () => {
    const r = rng(5);
    const files = randomFiles(r, { files: 2, intervals: 140, tags: 3 });
    const a = await loadLogs(files);
    const st = a.store;
    await buildPyramid(st, () => true);
    const originals = await decodedAll(flatten(files));
    for (let s = 0; s < st.seriesNames.length; s++) {
      const si = st.pyramid!.series[s];
      const lv = si.levels[0];
      const nb = Math.floor(si.order.length / lv.size);
      for (let b = 0; b < nb; b++) {
        const expected = pairsOfHist(libraryRun(st, si, originals, b * lv.size, (b + 1) * lv.size));
        expect(blockPairs(st, lv, b)).toEqual(expected);
      }
    }
  });
});

describe("addRun over the levels", () => {
  it("addRun equals the library for every (a, b) in a boundary sweep around the block sizes (2,100 intervals)", async () => {
    const specs = Array.from({ length: 2100 }, (_, k) => at(k, [[(k % 9) + 1, 1]], "x"));
    const a = await loadLogs([{ name: "bd.hlog", specs }]);
    const st = a.store;
    await buildPyramid(st, () => true);
    const si = st.pyramid!.series[0];
    const originals = await decodedAll(specs);
    const edges = [0, 1, 15, 16, 17, 63, 64, 65, 255, 256, 257, 1023, 1024, 1025, 2047, 2048, 2099, 2100];
    for (const lo of edges) {
      for (const hi of edges) {
        if (hi <= lo) continue;
        const d = new Dense(st.denseLenMerged);
        addRun(st, si, lo, hi, d);
        const got = denseFacts(st, d);
        const expected = pairsOfHist(libraryRun(st, si, originals, lo, hi));
        expect(got.pairs, `[${lo}, ${hi})`).toEqual(expected);
      }
    }
  });

  it("an aligned run reads a block, a shifted run does not (every level)", async () => {
    const specs = Array.from({ length: 2100 }, (_, k) => at(k, [[(k % 9) + 1, 1]], "x"));
    const a = await loadLogs([{ name: "tm.hlog", specs }]);
    const st = a.store;
    await buildPyramid(st, () => true);
    const si = st.pyramid!.series[0];
    for (const lv of si.levels) {
      const first = lv.cn[lv.off[0]];
      const counts = (from: number, to: number) => {
        const d = new Dense(st.denseLenMerged);
        addRun(st, si, from, to, d);
        return denseFacts(st, d).total;
      };
      const baseAligned = counts(0, lv.size);
      const baseShifted = counts(1, lv.size + 1);
      lv.cn[lv.off[0]] = first + 1000;
      try {
        expect(counts(0, lv.size), `level ${lv.size} aligned`).toBe(baseAligned + 1000);
        expect(counts(1, lv.size + 1), `level ${lv.size} shifted`).toBe(baseShifted);
      } finally {
        lv.cn[lv.off[0]] = first;
      }
    }
  });

  it("seriesPos is the position search used by addRun callers (checked at block edges)", async () => {
    const specs = Array.from({ length: 40 }, (_, k) => at(k, [[k + 1, 1]], "x"));
    const a = await loadLogs([{ name: "sp.hlog", specs }]);
    await buildPyramid(a.store, () => true);
    const si = a.store.pyramid!.series[0];
    for (let k = 0; k < 40; k++) expect(seriesPos(si, BASE + k * 1000)).toBe(k);
    expect(seriesPos(si, BASE + 40_000)).toBe(40);
  });
});

/** Every block of every level of every series equals the library's add() of its intervals. */
const expectBlocksLikeLibrary = async (st: Store, originals: JsHistogram[]) => {
  for (let s = 0; s < st.seriesNames.length; s++) {
    const si = st.pyramid!.series[s];
    for (const lv of si.levels) {
      const nb = Math.floor(si.order.length / lv.size);
      for (let b = 0; b < nb; b++) {
        const expected = pairsOfHist(libraryRun(st, si, originals, b * lv.size, (b + 1) * lv.size));
        expect(blockPairs(st, lv, b), `series ${s}, size ${lv.size}, block ${b}`).toEqual(expected);
      }
    }
  }
};

describe("a non-zero unit (every interval lowest 1024): own indexes differ from merge indexes", () => {
  const unitSpecs = (n: number, seed: number): Spec[] => {
    const r = rng(seed);
    return Array.from({ length: n }, (_, k) => at(k, [[int(r, 1024, 2_000_000), 1 + int(r, 0, 3)], [int(r, 0, 5000), 1]], "x", 1024));
  };

  it("each block equals the library's sum, at every level (2,100 intervals)", async () => {
    const specs = unitSpecs(2100, 31);
    const a = await loadLogs([{ name: "unit.hlog", specs }]);
    expect(a.store.geometry.unitMagnitude).toBe(10);
    await buildPyramid(a.store, () => true);
    await expectBlocksLikeLibrary(a.store, await decodedAll(specs));
  });

  it("addRun equals the library over the boundary sweep", async () => {
    const specs = unitSpecs(2100, 32);
    const a = await loadLogs([{ name: "unit.hlog", specs }]);
    const st = a.store;
    await buildPyramid(st, () => true);
    const si = st.pyramid!.series[0];
    const originals = await decodedAll(specs);
    const edges = [0, 1, 15, 16, 17, 63, 64, 65, 255, 256, 257, 1023, 1024, 1025, 2047, 2048, 2099, 2100];
    for (const lo of edges) {
      for (const hi of edges) {
        if (hi <= lo) continue;
        const d = new Dense(st.denseLenMerged);
        addRun(st, si, lo, hi, d);
        expect(denseFacts(st, d).pairs, `[${lo}, ${hi})`).toEqual(pairsOfHist(libraryRun(st, si, originals, lo, hi)));
      }
    }
  });

  it("columnsOf with the pyramid equals columnsOf without it: layout, max, min, counts and bins", async () => {
    const specs = unitSpecs(1500, 33);
    const a = await loadLogs([{ name: "unit.hlog", specs }]);
    const st = a.store;
    await buildPyramid(st, () => true);
    const si = st.pyramid!.series[0];
    const r = rng(34);
    for (const maxCols of [4000, 240, 12]) {
      for (let trial = 0; trial < 6; trial++) {
        const x = int(r, 0, 1400);
        const y = int(r, x + 1, 1500);
        const sel = select(st, 0, BASE + x * 1000, BASE + y * 1000, a.hasTime, true);
        const raw = await columnsOf(st, sel, maxCols, scratchOf(st), { live: () => true });
        const withPyr = await columnsOf(st, sel, maxCols, scratchOf(st), { live: () => true }, { si, base: seriesPos(si, BASE + x * 1000) });
        const tag = `maxCols ${maxCols}, trial ${trial}`;
        expect(withPyr.length, tag).toBe(raw.length);
        raw.forEach((rc, k) => {
          const pc = withPyr[k];
          expect(pc.sparse.layout, tag).toBe(rc.sparse.layout);
          expect(pc.count, tag).toBe(rc.count);
          expect(pc.sparse.max, tag).toBe(rc.sparse.max);
          expect(pc.sparse.min, tag).toBe(rc.sparse.min);
          expect(pc.bins, tag).toEqual(rc.bins);
        });
      }
    }
  });
});
