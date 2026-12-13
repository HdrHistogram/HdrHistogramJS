import { describe, expect, it } from "vitest";
import { HistogramLogReader } from "hdr-histogram-js";
import { logText } from "./testing/logs";
import { blobOf, chunkRows, libraryLogRows, load } from "./testing/oracle";
import { clockAt } from "./clock";

const G = { digits: 3, unitMagnitude: 0 };
const ivs = (from: number, n: number, startSec = from) =>
  Array.from({ length: n }, (_, k) => ({ values: [from + k + 1, 40], startSec: startSec + k, lengthSec: 1 }));

/** Intervals with a time header between them: each part is a log text, the headers are lines. */
const withHeaders = async (parts: { text: string[] }) => parts.text.join("");
const part = (intervals: ReturnType<typeof ivs>, legend = false) => logText(intervals, [], legend);

/** The reader's time state after the lines before `lineIndex` (the library's own state). */
const libraryStateBefore = async (lines: string[], lineIndex: number) => {
  const r = new HistogramLogReader(lines.slice(0, lineIndex).join("\n") + "\n", 64);
  while (await r.nextIntervalHistogram()) {
    // read every interval: the state is the one after the last line
  }
  return { start: r.startTimeSec, base: r.baseTimeSec };
};

describe("a time header after the first interval, in a file read in chunks", () => {
  const SWEEP = [120, 300, 700, 1500];

  it("a StartTime and a BaseTime in the middle of a relative log read like HistogramLogReader, whatever the chunk size", async () => {
    const text = await withHeaders({
      text: [
        await part(ivs(0, 8), true),
        "#[StartTime: 1441812123.123]\n",
        await part(ivs(8, 8)),
        "#[BaseTime: 1000.5]\n",
        await part(ivs(16, 8)),
      ],
    });
    const want = await libraryLogRows(text, G);
    for (const chunkBytes of SWEEP) {
      const { tasks, results } = await load([{ name: "h.hlog", blob: blobOf(text) }], chunkBytes);
      expect(tasks.length, `chunk ${chunkBytes}`).toBeGreaterThan(1);
      expect(chunkRows(results, G), `chunk ${chunkBytes}`).toEqual(want);
    }
  });

  it("absolute timestamps with a StartTime in the middle (the base is deduced again) read like HistogramLogReader", async () => {
    const abs = (from: number, n: number) => ivs(from, n, 1441812000 + from);
    const text = await withHeaders({
      text: [await part(abs(0, 6), true), "#[StartTime: 1441812000]\n", await part(abs(6, 6)), "#[StartTime: 1441811000]\n", await part(abs(12, 6))],
    });
    const want = await libraryLogRows(text, G);
    for (const chunkBytes of SWEEP) {
      const { results } = await load([{ name: "a.hlog", blob: blobOf(text) }], chunkBytes);
      expect(chunkRows(results, G), `chunk ${chunkBytes}`).toEqual(want);
    }
  });

  it("a BaseTime of zero in the middle: the base is deduced again for each interval, as the library does", async () => {
    const text = await withHeaders({
      text: [await part(ivs(0, 6), true), "#[StartTime: 1441812000]\n", "#[BaseTime: 0]\n", await part(ivs(6, 6)), "#[BaseTime: 0]\n", await part(ivs(12, 6))],
    });
    const want = await libraryLogRows(text, G);
    for (const chunkBytes of SWEEP) {
      const { results } = await load([{ name: "z.hlog", blob: blobOf(text) }], chunkBytes);
      expect(chunkRows(results, G), `chunk ${chunkBytes}`).toEqual(want);
    }
  });
});

describe("a time header in a file with long lines or CRLF endings", () => {
  it("a comment line longer than a read window before the header: the state is still the library's", async () => {
    const long = `# ${"x".repeat(150_000)}\n`;
    const text = await withHeaders({
      text: [long, "#[StartTime: 1441812123.123]\n", await part(ivs(0, 6), true), "#[BaseTime: 500.5]\n", await part(ivs(6, 6))],
    });
    const want = await libraryLogRows(text, G);
    for (const chunkBytes of [40_000, 90_000]) {
      const { tasks, results } = await load([{ name: "long.hlog", blob: blobOf(text) }], chunkBytes);
      expect(tasks.length, `chunk ${chunkBytes}`).toBeGreaterThan(1);
      expect(chunkRows(results, G), `chunk ${chunkBytes}`).toEqual(want);
    }
  });

  it("a header line longer than a read window is read whole: its keyword and value are in its first part", async () => {
    const padded = `#[BaseTime: 500.5${" ".repeat(100_000)}]\n`;
    const text = await withHeaders({ text: [await part(ivs(0, 6), true), padded, await part(ivs(6, 6))] });
    const want = await libraryLogRows(text, G);
    for (const chunkBytes of [40_000, 90_000]) {
      const { tasks, results } = await load([{ name: "pad.hlog", blob: blobOf(text) }], chunkBytes);
      expect(tasks.length, `chunk ${chunkBytes}`).toBeGreaterThan(1);
      expect(chunkRows(results, G), `chunk ${chunkBytes}`).toEqual(want);
    }
  });

  it("CRLF line endings: a header after the first interval reads as the library reads it", async () => {
    const lf = await withHeaders({
      text: [await part(ivs(0, 6), true), "#[StartTime: 1441812000]\n", await part(ivs(6, 6)), "#[BaseTime: 1000.5]\n", await part(ivs(12, 6))],
    });
    const text = lf.replace(/\n/g, "\r\n");
    const want = await libraryLogRows(text, G);
    for (const chunkBytes of [150, 400, 900]) {
      const { results } = await load([{ name: "crlf.hlog", blob: blobOf(text) }], chunkBytes);
      expect(chunkRows(results, G), `chunk ${chunkBytes}`).toEqual(want);
    }
  });
});

describe("clockAt: the time state at each chunk start is the library reader's state there", () => {
  it("at every line start, including the header and interval lines themselves, the state is the one before that line", async () => {
    const text = await withHeaders({
      text: [await part(ivs(0, 3), true), "#[StartTime: 1441812123.123]\n", await part(ivs(3, 3)), "#[BaseTime: 2000.25]\n", await part(ivs(6, 2))],
    });
    const lines = text.split("\n");
    const offsets: number[] = [];
    let at = 0;
    for (const l of lines) {
      offsets.push(at);
      at += l.length + 1;
    }
    const states = await clockAt(blobOf(text), offsets.filter((x) => x < text.length));
    for (let k = 0; k < states.length; k++) {
      const want = await libraryStateBefore(lines, k);
      expect(states[k], `line ${k + 1}`).toEqual({ start: want.start ?? Number.NaN, base: want.base ?? Number.NaN });
    }
  });

  it("equals the reader's StartTime and BaseTime after the lines before each line start", async () => {
    const text = await withHeaders({
      text: [await part(ivs(0, 5), true), "#[StartTime: 1441812123.123]\n", await part(ivs(5, 4)), "#[BaseTime: 2000.25]\n", await part(ivs(9, 4))],
    });
    const lines = text.split("\n");
    const offsets: number[] = [];
    let at = 0;
    for (const l of lines) {
      offsets.push(at);
      at += l.length + 1;
    }
    const wanted = [0, 8, 14, 20, 30].map((k) => offsets[k]).filter((x) => x < text.length);
    const states = await clockAt(blobOf(text), wanted);
    for (let k = 0; k < wanted.length; k++) {
      const lineIndex = offsets.indexOf(wanted[k]);
      const want = await libraryStateBefore(lines, lineIndex);
      expect(states[k].start, `start at ${wanted[k]}`).toEqual(want.start ?? Number.NaN);
      expect(states[k].base, `base at ${wanted[k]}`).toEqual(want.base ?? Number.NaN);
    }
  });
});
