// store.ts: assemble (the typed-array store of decoded parts) and storeBytes.
// The oracle is the library: each interval's totals, max and min are the histogram's own.
import { describe, expect, it } from "vitest";
import { HistogramLogReader } from "hdr-histogram-js";
import type { JsHistogram } from "hdr-histogram-js";
import { BASE, base64Text, histOf, loadBase64, loadLogs, logText, type Spec } from "./testing/core/logs";
import { decodeChunk } from "./load/decode";
import type { Geometry } from "./load/types";
import { loadTexts } from "./testing/core/load";
import { assemble, storeBytes, type Assembled, type Part, type Store } from "./store";
import { buildPyramid, pyramidBytes } from "./pyramid";

const at = (s: number, values: [number, number][], tag?: string, lowest?: number, digits?: number): Spec => ({
  start: BASE + s * 1000,
  end: BASE + (s + 1) * 1000,
  values,
  tag,
  lowest,
  digits,
});

/** Every typed array a store holds, once each by identity. */
const arraysOf = (st: Store): ArrayBufferView[] => {
  const all: ArrayBufferView[] = [st.start, st.end, st.total, st.max, st.min, st.bc, st.digits, st.unitMagnitude, st.series, st.seg, st.entOff, st.entLen, st.order];
  for (const sg of st.segs) all.push(sg.ix, sg.ixM, sg.cn);
  return [...new Set(all)];
};

describe("assemble: parts, series, time axis", () => {
  it("reads each interval's window, totals, max and min back from the log", async () => {
    const specs = [at(0, [[5, 3], [900, 1]], "a"), at(1, [[7, 2]], "a"), at(2, [[0, 4], [12, 1]], "a")];
    const { store: st } = await loadLogs([{ name: "one.hlog", specs }]);
    expect(st.n).toBe(3);
    specs.forEach((s, i) => {
      const h = histOf(s) as JsHistogram;
      expect(st.start[i]).toBe(s.start);
      expect(st.end[i]).toBe(s.end);
      expect(st.total[i]).toBe(h.totalCount);
      expect(st.max[i]).toBe(h.maxValue);
      expect(st.min[i]).toBe(h.minNonZeroValue);
    });
  });

  it("joins the parts in input order and sums the chunk counts", async () => {
    const a = [at(0, [[3, 1]], "x"), at(1, [[4, 1]], "x")];
    const b = [at(2, [[9, 2]], "y")];
    const { store: st, files } = await loadLogs([
      { name: "a.hlog", specs: a },
      { name: "b.hlog", specs: b },
    ]);
    expect(st.n).toBe(3);
    expect(files).toEqual(["a.hlog", "b.hlog"]);
    expect(Array.from(st.start)).toEqual([a[0].start, a[1].start, b[0].start]);
  });

  it("an empty input gives no intervals and no files", () => {
    const r = assemble([], { digits: 3, unitMagnitude: 0 });
    expect(r.store.n).toBe(0);
    expect(r.files).toEqual([]);
    expect(r.hasTime).toBe(false);
  });

  it("a single log file names its series by tag, in first-appearance order", async () => {
    const specs = [at(0, [[1, 1]], "beta"), at(1, [[1, 1]], "alpha"), at(2, [[1, 1]], "beta")];
    const { store: st } = await loadLogs([{ name: "one.hlog", specs }]);
    expect(st.seriesNames).toEqual(["beta", "alpha"]);
    expect(Array.from(st.series)).toEqual([0, 1, 0]);
  });

  it("with several files, series are named 'file · tag'", async () => {
    const { store: st } = await loadLogs([
      { name: "a.hlog", specs: [at(0, [[1, 1]], "x")] },
      { name: "b.hlog", specs: [at(1, [[1, 1]], "x")] },
    ]);
    expect(st.seriesNames).toEqual(["a.hlog · x", "b.hlog · x"]);
  });

  it("an untagged interval is '(untagged)' next to a tagged one; a file with no tags is named by the file", async () => {
    const mixed = await loadLogs([{ name: "m.hlog", specs: [at(0, [[1, 1]]), at(1, [[1, 1]], "web")] }]);
    expect(mixed.store.seriesNames).toEqual(["(untagged)", "web"]);
    const plain = await loadLogs([{ name: "p.hlog", specs: [at(0, [[1, 1]]), at(1, [[1, 1]])] }]);
    expect(plain.store.seriesNames).toEqual(["p.hlog"]);
    const onlyOne = await loadLogs([{ name: "q.hlog", specs: [at(0, [[1, 1]])] }]);
    expect(onlyOne.store.seriesNames).toEqual(["q.hlog"]);
  });

  it("a base64 file with one line is named by the file; with several lines by '#k' line numbers", async () => {
    const one = await loadBase64([{ name: "one.txt", specs: [at(0, [[1, 1]])] }]);
    expect(one.store.seriesNames).toEqual(["one.txt"]);
    const three = await loadBase64([{ name: "three.txt", specs: [at(0, [[1, 1]]), at(1, [[2, 1]]), at(2, [[3, 1]])] }]);
    expect(three.store.seriesNames).toEqual(["#1", "#2", "#3"]);
    expect(Array.from(three.store.series)).toEqual([0, 1, 2]);
  });

  it("hasTime needs at least three distinct start times", async () => {
    const two = await loadLogs([{ name: "t.hlog", specs: [at(0, [[1, 1]]), at(0, [[2, 1]]), at(1, [[3, 1]])] }]);
    expect(two.hasTime).toBe(false);
    const three = await loadLogs([{ name: "t.hlog", specs: [at(0, [[1, 1]]), at(1, [[3, 1]]), at(2, [[3, 1]])] }]);
    expect(three.hasTime).toBe(true);
  });

  it("hasTime is false for base64 input, which has no start times", async () => {
    const r = await loadBase64([{ name: "b.txt", specs: [at(0, [[1, 1]]), at(1, [[2, 1]]), at(2, [[3, 1]])] }]);
    expect(r.hasTime).toBe(false);
    expect(Number.isNaN(r.store.start[0])).toBe(true);
  });

  it("order is sorted by start, ties keep file order", async () => {
    const specs = [at(5, [[1, 1]]), at(1, [[2, 1]]), at(1, [[3, 1]]), at(3, [[4, 1]])];
    const { store: st } = await loadLogs([{ name: "u.hlog", specs }]);
    expect(Array.from(st.order)).toEqual([1, 2, 3, 0]);
  });

  it("order is the identity when there is no time axis", async () => {
    const r = await loadBase64([{ name: "b.txt", specs: [at(0, [[1, 1]]), at(1, [[2, 1]])] }]);
    expect(Array.from(r.store.order)).toEqual([0, 1]);
  });
});

describe("assemble: geometry and guesses", () => {
  it("digits is the widest precision of the files; unitMagnitude is the finest unit of the files", async () => {
    const r = await loadLogs([
      { name: "a.hlog", specs: [at(0, [[1000, 1]], "x", 1024, 2)] },
      { name: "b.hlog", specs: [at(1, [[1000, 1]], "x", 1, 3)] },
    ]);
    expect(r.store.geometry).toEqual({ digits: 3, unitMagnitude: 0 });
  });

  it("each interval keeps its own precision (the library's max and min are bucket lows on it)", async () => {
    const r = await loadLogs([
      { name: "a.hlog", specs: [at(0, [[1000, 1]], "x", 1, 2)] },
      { name: "b.hlog", specs: [at(1, [[1000, 1]], "x", 1, 3)] },
    ]);
    expect(Array.from(r.store.digits)).toEqual([2, 3]);
  });

  it("layoutOwn is the dataset's own unit; layoutMerged has lowest value 1", async () => {
    const r = await loadLogs([{ name: "a.hlog", specs: [at(0, [[3000, 1]], "x", 1024)] }]);
    expect(r.store.layoutOwn.unitMagnitude).toBe(10);
    expect(r.store.layoutMerged.unitMagnitude).toBe(0);
    expect(r.store.layoutMerged.numberOfSignificantValueDigits).toBe(3);
  });

  it("denseLenOwn is the highest own index + 1", async () => {
    const r = await loadLogs([{ name: "a.hlog", specs: [at(0, [[1, 1], [700, 2]], "x"), at(1, [[90000, 1]], "x")] }]);
    let hi = 0;
    for (const sg of r.store.segs) for (const j of sg.ix) if (j > hi) hi = j;
    expect(r.store.denseLenOwn).toBe(hi + 1);
  });

  it("denseLenMerged equals denseLenOwn when unitMagnitude is 0", async () => {
    const r = await loadLogs([{ name: "a.hlog", specs: [at(0, [[1, 1], [700, 2]], "x"), at(1, [[90000, 1]], "x")] }]);
    expect(r.store.geometry.unitMagnitude).toBe(0);
    expect(r.store.denseLenMerged).toBe(r.store.denseLenOwn);
  });

  it("denseLenMerged is the highest merged index + 1 otherwise", async () => {
    const r = await loadLogs([{ name: "a.hlog", specs: [at(0, [[3000, 1]], "x", 1024), at(1, [[5000, 2]], "x", 1024)] }]);
    expect(r.store.geometry.unitMagnitude).toBe(10);
    let hi = 0;
    for (const sg of r.store.segs) for (const j of sg.ixM) if (j > hi) hi = j;
    expect(r.store.denseLenMerged).toBe(hi + 1);
  });

  it("unitGuess reads the log's max column: ms, us or ns by the ratio to the histogram's max", async () => {
    // a 5,000,000 ns max: a column of 5 (ms) means ns, 5,000 (us) means us, 5,000,000 (values in ms) means ms
    const values: [number, number][] = [[5_000_000, 1]];
    const ns = await loadLogs([{ name: "n.hlog", specs: [at(0, values, "x")], ratio: 1_000_000 }]);
    expect(ns.unitGuess).toBe("ns");
    const us = await loadLogs([{ name: "u.hlog", specs: [at(0, values, "x")], ratio: 1_000 }]);
    expect(us.unitGuess).toBe("us");
    const ms = await loadLogs([{ name: "m.hlog", specs: [at(0, values, "x")], ratio: 1 }]);
    expect(ms.unitGuess).toBe("ms");
    const other = await loadLogs([{ name: "o.hlog", specs: [at(0, values, "x")], ratio: 37 }]);
    expect(other.unitGuess).toBeNull();
    expect(other.unitEvidence).toBeNull();
  });

  it("unitEvidence quotes the first interval's max column and histogram max", async () => {
    // the decoded max is the bucket's highest equivalent value, 5,001,215
    const r = await loadLogs([{ name: "ev.hlog", specs: [at(0, [[5_000_000, 1]], "x")], ratio: 1_000_000 }]);
    expect(r.unitEvidence).toBe(
      "the first interval's max is 5 in the log's max column (milliseconds by convention) and 5,001,215 in its histogram"
    );
  });

  it("jHiccup is true only when every part is a jHiccup log", async () => {
    const plain = await loadLogs([{ name: "a.hlog", specs: [at(0, [[1, 1]], "x")] }]);
    expect(plain.jHiccup).toBe(false);
    const specs = [at(0, [[1, 1]], "x"), at(1, [[2, 1]], "x")];
    const j = await loadTexts([{ name: "j.hlog", text: "#[jHiccup]\n" + (await (await import("./testing/core/logs")).logText(specs)) }]);
    expect(j.jHiccup).toBe(true);
    const mixed = await loadTexts([
      { name: "j.hlog", text: "#[jHiccup]\n" + (await (await import("./testing/core/logs")).logText(specs)) },
      { name: "p.hlog", text: await (await import("./testing/core/logs")).logText(specs) },
    ]);
    expect(mixed.jHiccup).toBe(false);
  });
});

describe("storeBytes", () => {
  it("counts each typed-array buffer once, including the shared ix and ixM", async () => {
    const r = await loadLogs([{ name: "a.hlog", specs: [at(0, [[1, 1], [700, 2]], "x"), at(1, [[9, 1]], "x"), at(2, [[4, 4]], "x")] }]);
    const st = r.store;
    // unitMagnitude 0: the merge layout is the own layout, so ixM is the same array as ix
    expect(st.segs[0].ixM).toBe(st.segs[0].ix);
    const expected = arraysOf(st).reduce((s, a) => s + a.byteLength, 0);
    expect(storeBytes(st)).toBe(expected);
  });

  it("adds the pyramid's bytes once it is built, nothing before", async () => {
    const specs = Array.from({ length: 40 }, (_, k) => at(k, [[k + 1, 2]], "x"));
    const { store: st } = await loadLogs([{ name: "p.hlog", specs }]);
    const before = storeBytes(st);
    expect(st.pyramid).toBeNull();
    await buildPyramid(st, () => true);
    expect(storeBytes(st)).toBe(before + pyramidBytes(st.pyramid));
    expect(pyramidBytes(st.pyramid)).toBeGreaterThan(0);
  });

  it("an empty store holds no bytes", () => {
    const r = assemble([], { digits: 3, unitMagnitude: 0 });
    expect(storeBytes(r.store)).toBe(0);
  });

  it("a base64 part's time arrays are NaN and still counted", async () => {
    const a = await loadBase64([{ name: "b.txt", specs: [at(0, [[1, 1]]), at(1, [[2, 1]])] }]);
    expect(Number.isNaN(a.store.start[1])).toBe(true);
    expect(storeBytes(a.store)).toBe(arraysOf(a.store).reduce((s, x) => s + x.byteLength, 0));
  });
});

/**
 * A text as one part: decoded in one chunk, or in two chunks cut after `cutAfterData` data lines
 * (the second chunk is read with the header, as ingest does). The same decoder as ingest's.
 */
const partOfText = async (name: string, text: string, mode: "log" | "base64", geometry: Geometry, cutAfterData?: number): Promise<Part> => {
  const lines = text.split("\n");
  const first = lines.findIndex((l) => {
    const t = l.trim();
    return t && !t.startsWith("#") && !t.startsWith('"');
  });
  const base = { source: 0, file: new Blob([text]), mode, geometry };
  const none = { start: Number.NaN, base: Number.NaN };
  if (cutAfterData === undefined) {
    return { name, mode, chunks: [await decodeChunk({ ...base, start: 0, end: text.length, clock: none })] };
  }
  const cut = lines.slice(0, first + cutAfterData).join("\n").length + 1;
  // the second chunk starts where the library's reader is after the lines before the cut
  const r = new HistogramLogReader(text.slice(0, cut), 64);
  while (await r.nextIntervalHistogram()) {
    // read to the cut
  }
  const clock = { start: r.startTimeSec ?? Number.NaN, base: r.baseTimeSec ?? Number.NaN };
  const a = await decodeChunk({ ...base, start: 0, end: cut, clock: none });
  const b = await decodeChunk({ ...base, start: cut, end: text.length, clock });
  return { name, mode, chunks: [a, b] };
};

/** The pairs of every interval, on the own layout, read through the store's segments. */
const pairsPerInterval = (st: Store): number[][][] =>
  Array.from({ length: st.n }, (_, i) => {
    const seg = st.segs[st.seg[i]];
    const out: number[][] = [];
    for (let k = st.entOff[i]; k < st.entOff[i] + st.entLen[i]; k++) out.push([seg.ix[k], seg.cn[k]]);
    return out;
  });

/** Two assembled stores hold the same dataset: every array, every name, every interval's pairs. */
const expectSameDataset = (one: Assembled, two: Assembled) => {
  const a = one.store;
  const b = two.store;
  expect(b.n).toBe(a.n);
  for (const field of ["start", "end", "total", "max", "min", "bc", "series", "order"] as const) {
    expect(Array.from(b[field]), field).toEqual(Array.from(a[field]));
  }
  expect(b.seriesNames).toEqual(a.seriesNames);
  expect(pairsPerInterval(b)).toEqual(pairsPerInterval(a));
  expect([b.denseLenOwn, b.denseLenMerged]).toEqual([a.denseLenOwn, a.denseLenMerged]);
  expect(two.files).toEqual(one.files);
  expect(two.hasTime).toBe(one.hasTime);
  expect(two.unitGuess).toBe(one.unitGuess);
  expect(two.jHiccup).toBe(one.jHiccup);
};

describe("assemble: a part of two chunks", () => {
  const geometry: Geometry = { digits: 3, unitMagnitude: 0 };

  it("a log in two chunks, tags first seen in a different order in each half, loads as one chunk does", async () => {
    const specs = [
      at(0, [[5, 1]], "beta"),
      at(1, [[900, 2]], "alpha"),
      at(2, [[3, 1], [40, 1]], "beta"),
      at(3, [[7, 4]], "gamma"),
      at(4, [[9000, 1]], "alpha"),
      at(5, [[2, 1]], "gamma"),
    ];
    const text = await logText(specs);
    const one = assemble([await partOfText("a.hlog", text, "log", geometry)], geometry);
    const two = assemble([await partOfText("a.hlog", text, "log", geometry, 3)], geometry);
    expect(one.store.seriesNames).toEqual(["beta", "alpha", "gamma"]);
    expectSameDataset(one, two);
  });

  it("a log in two chunks with a non-zero unit loads as one chunk does", async () => {
    const specs = Array.from({ length: 6 }, (_, k) => at(k, [[1000 + k * 77, 2], [k, 1]], k % 2 ? "x" : "y", 1024));
    const text = await logText(specs);
    const geo: Geometry = { digits: 3, unitMagnitude: 10 };
    const one = assemble([await partOfText("u.hlog", text, "log", geo)], geo);
    const two = assemble([await partOfText("u.hlog", text, "log", geo, 2)], geo);
    expectSameDataset(one, two);
  });

  it("a base64 file in two chunks numbers its lines across the chunks", async () => {
    const specs = Array.from({ length: 6 }, (_, k) => at(k, [[k + 1, 1]]));
    const text = await base64Text(specs);
    const one = assemble([await partOfText("b.txt", text, "base64", geometry)], geometry);
    const two = assemble([await partOfText("b.txt", text, "base64", geometry, 3)], geometry);
    expect(one.store.seriesNames).toEqual(["#1", "#2", "#3", "#4", "#5", "#6"]);
    expectSameDataset(one, two);
  });

  it("a jHiccup log split into two chunks keeps its flag: the comment is in the file, whichever chunk holds it", async () => {
    const specs = Array.from({ length: 6 }, (_, k) => at(k, [[k + 1, 1]], "x"));
    const text = "#[jHiccup]\n" + (await logText(specs));
    const one = assemble([await partOfText("j.hlog", text, "log", geometry)], geometry);
    const two = assemble([await partOfText("j.hlog", text, "log", geometry, 3)], geometry);
    expect(one.jHiccup).toBe(true);
    expect(two.jHiccup).toBe(true);
  });
});

describe("assemble: bucket order", () => {
  // the queries read the first and last index of a list as its span (query.ts compactDense)
  it("keeps each interval's bucket indexes in ascending order, on its own layout and on the merge layout", async () => {
    const { rng } = await import("./testing/core/prng");
    const { randomFiles } = await import("./testing/core/random");
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const files = randomFiles(rng(seed), { files: 3, intervals: 12, mixPrecision: seed % 2 === 0, mixUnit: seed % 3 === 0 });
      let pairs = 0;
      const { store: st } = await loadLogs(files);
      for (let i = 0; i < st.n; i++) {
        const seg = st.segs[st.seg[i]];
        for (let k = st.entOff[i] + 1, e = st.entOff[i] + st.entLen[i]; k < e; k++) {
          expect(seg.ix[k]).toBeGreaterThan(seg.ix[k - 1]);
          expect(seg.ixM[k]).toBeGreaterThanOrEqual(seg.ixM[k - 1]);
          pairs++;
        }
      }
      expect(pairs).toBeGreaterThan(0);
    }
  });
});
