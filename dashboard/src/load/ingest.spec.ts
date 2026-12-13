import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { HistogramLogReader } from "hdr-histogram-js";
import type { JsHistogram } from "hdr-histogram-js";
import { blobOf, chunkRows, libraryBase64Rows, libraryLogRows, load } from "./testing/oracle";
import { ingest, STALE_LOAD, type Decoder } from "./ingest";
import { DecodeError } from "./types";
import { decodeChunk } from "./decode";
import type { ChunkTask } from "./types";
import { base64Of, logText } from "./testing/logs";

const TEST_FILES = new URL("../../../test_files/", import.meta.url);
const sample = (name: string) => readFileSync(new URL(name, TEST_FILES), "utf8");

describe("ingest: the jHiccup flag of a file, whatever its chunks", () => {
  const JHICCUP = sample("jHiccup-2.0.7S.logV2.hlog");
  // a log with no jHiccup comment at all (the tagged sample names jHiccup in its first comment)
  const plainText = async () => logText(Array.from({ length: 300 }, (_, k) => ({ values: [k + 1, 50], startSec: k, lengthSec: 1 })));

  it("a jHiccup log in several chunks is a jHiccup load, as in one chunk", async () => {
    const one = await load([{ name: "j.hlog", blob: blobOf(JHICCUP) }]);
    const many = await load([{ name: "j.hlog", blob: blobOf(JHICCUP) }], 2000);
    expect(many.tasks.length).toBeGreaterThan(2);
    expect(one.assembled.jHiccup).toBe(true);
    expect(many.assembled.jHiccup).toBe(true);
  });

  it("a plain log in several chunks is not a jHiccup load, as in one chunk", async () => {
    const text = await plainText();
    const one = await load([{ name: "p.hlog", blob: blobOf(text) }]);
    const many = await load([{ name: "p.hlog", blob: blobOf(text) }], 2000);
    expect(many.tasks.length).toBeGreaterThan(2);
    expect(one.assembled.jHiccup).toBe(false);
    expect(many.assembled.jHiccup).toBe(false);
  });

  it("a jHiccup file and a plain file: not a jHiccup load; two jHiccup files in several chunks: one", async () => {
    const mixed = await load([{ name: "j.hlog", blob: blobOf(JHICCUP) }, { name: "p.hlog", blob: blobOf(await plainText()) }], 2000);
    expect(mixed.assembled.jHiccup).toBe(false);
    const two = await load([{ name: "a.hlog", blob: blobOf(JHICCUP) }, { name: "b.hlog", blob: blobOf(JHICCUP) }], 2000);
    expect(two.assembled.jHiccup).toBe(true);
  });
});

describe("ingest: the inputs the page accepts", () => {
  it("a V2 interval log with several tagged series reads like HistogramLogReader: totals, max, min, percentiles, timestamps, tag", async () => {
    const text = sample("tagged-Log.logV2.hlog");
    const { tasks, results } = await load([{ name: "tagged.hlog", blob: blobOf(text) }]);
    const g = tasks[0].geometry;
    const rows = chunkRows(results, g);
    expect(new Set(rows.map((r) => r.tag))).toEqual(new Set(["A", "NO TAG"]));
    expect(rows).toEqual(await libraryLogRows(text, g));
  });
  it("a jHiccup log (comments, legend, StartTime) reads like HistogramLogReader", async () => {
    const text = sample("jHiccup-2.0.7S.logV2.hlog");
    const { tasks, results } = await load([{ name: "jhiccup.hlog", blob: blobOf(text) }]);
    expect(chunkRows(results, tasks[0].geometry)).toEqual(await libraryLogRows(text, tasks[0].geometry));
  });
  it("a file holding one compressed base64 histogram, with surrounding whitespace, reads as one interval", async () => {
    const b64 = await base64Of({ values: [1, 5, 900, 12_000, 3_000_000] });
    const { tasks, results } = await load([{ name: "one.txt", blob: blobOf(`  \n${b64}  \n\n`) }]);
    const rows = chunkRows(results, tasks[0].geometry);
    expect(rows).toHaveLength(1);
    expect(rows).toEqual(await libraryBase64Rows([b64], tasks[0].geometry));
  });
  it("several files at once: intervals come in input order, each named after its file", async () => {
    const a = await logText([{ values: [10, 20], tag: "x", startSec: 0, lengthSec: 1 }]);
    const b = await logText([{ values: [30], tag: "y", startSec: 5, lengthSec: 1 }, { values: [40, 41], tag: "y", startSec: 6, lengthSec: 1 }]);
    const { assembled, tasks, results } = await load([{ name: "a.hlog", blob: blobOf(a) }, { name: "b.hlog", blob: blobOf(b) }]);
    const g = tasks[0].geometry;
    expect(assembled.files).toEqual(["a.hlog", "b.hlog"]);
    expect(chunkRows(results, g)).toEqual([...(await libraryLogRows(a, g)), ...(await libraryLogRows(b, g))]);
  });
  it("the same file given twice is read twice", async () => {
    const text = sample("tagged-Log.logV2.hlog");
    const { tasks, results } = await load([{ name: "t.hlog", blob: blobOf(text) }, { name: "t.hlog", blob: blobOf(text) }]);
    const rows = chunkRows(results, tasks[0].geometry);
    const once = await libraryLogRows(text, tasks[0].geometry);
    expect(rows).toEqual([...once, ...once]);
  });
  it("two files with different precision: the dataset geometry is the widest digits", async () => {
    const coarse = await logText([{ values: [1000, 2000], digits: 2, startSec: 0, lengthSec: 1 }]);
    const fine = await logText([{ values: [1234, 5678], digits: 3, startSec: 1, lengthSec: 1 }]);
    const { tasks, results } = await load([{ name: "coarse.hlog", blob: blobOf(coarse) }, { name: "fine.hlog", blob: blobOf(fine) }]);
    const g = tasks[0].geometry;
    expect(g.digits).toBe(3);
    expect(chunkRows(results, g)).toEqual([...(await libraryLogRows(coarse, g)), ...(await libraryLogRows(fine, g))]);
  });
  it("the dataset unit is the finest of the files' units, whichever file comes first", async () => {
    const coarse = await logText([{ values: [3000, 2], lowest: 1024, startSec: 0, lengthSec: 1 }]);
    const fine = await logText([{ values: [7, 300], startSec: 1, lengthSec: 1 }]);
    const { tasks, results } = await load([{ name: "coarse.hlog", blob: blobOf(coarse) }, { name: "fine.hlog", blob: blobOf(fine) }]);
    const g = tasks[0].geometry;
    expect(g.unitMagnitude).toBe(0);
    expect(chunkRows(results, g)).toEqual([...(await libraryLogRows(coarse, g)), ...(await libraryLogRows(fine, g))]);
  });
  it("a file recorded with another lowest value is re-indexed into the dataset layout", async () => {
    const first = await logText([{ values: [10, 20, 300], startSec: 0, lengthSec: 1 }]);
    const other = await logText([{ values: [4000, 9000], lowest: 1000, startSec: 1, lengthSec: 1 }]);
    const { tasks, results } = await load([{ name: "first.hlog", blob: blobOf(first) }, { name: "other.hlog", blob: blobOf(other) }]);
    const g = tasks[0].geometry;
    expect(chunkRows(results, g)).toEqual([...(await libraryLogRows(first, g)), ...(await libraryLogRows(other, g))]);
  });
  it("a file without histograms does not widen the geometry", async () => {
    const coarse = await logText([{ values: [1000, 2000], digits: 2, startSec: 0, lengthSec: 1 }]);
    const comments = "#[Histogram log format version 2.0]\n# nothing here\n";
    const { tasks } = await load([{ name: "comments.hlog", blob: blobOf(comments) }, { name: "coarse.hlog", blob: blobOf(coarse) }]);
    expect(tasks[0].geometry.digits).toBe(2);
  });
});

describe("ingest: the sample files in test_files", () => {
  it.each(["tagged-Log.logV2.hlog", "jHiccup-2.0.7S.logV2.hlog", "jHiccup-no-header-2.0.7S.logV2.hlog", "jHiccup-with-basetime-2.0.7S.logV2.hlog", "bug-whitespace.hlog"])(
    "%s reads like HistogramLogReader, interval by interval",
    async (name) => {
      const text = sample(name);
      const { tasks, results } = await load([{ name, blob: blobOf(text) }]);
      const g = tasks[0].geometry;
      expect(chunkRows(results, g)).toEqual(await libraryLogRows(text, g));
    }
  );
});

describe("ingest: chunk boundaries", () => {
  it("a chunk boundary inside a line longer than the scan window moves past that line", async () => {
    const first = await logText([{ values: [1, 2, 3], startSec: 0, lengthSec: 1 }], [], false);
    const padded = first.replace(/\n$/, `${" ".repeat(200 * 1024)}\n`);
    const text = padded + (await logText([{ values: [4], startSec: 1, lengthSec: 1 }], [], false));
    const { tasks, rows, want } = await readWith(text, 1000);
    const paddedEnd = padded.length;
    // no chunk starts inside the long line: a start is 0 or the first byte of a later line
    expect(tasks.map((t) => t.start).filter((at) => at > 0 && at < paddedEnd)).toEqual([]);
    expect(tasks.map((t) => t.start)).toContain(paddedEnd);
    expect(rows).toEqual(want);
  });
  /** A log of `n` intervals of one length each: every line has the same number of bytes. */
  const uniformLog = async (n: number) =>
    logText(Array.from({ length: n }, (_, i) => ({ values: [7, 70, 700], tag: "t", startSec: 1000 + i, lengthSec: 1 })), [], false);
  const readWith = async (text: string, chunkBytes: number) => {
    const { tasks, results } = await load([{ name: "f.hlog", blob: blobOf(text) }], chunkBytes);
    const g = tasks[0].geometry;
    return { tasks, rows: chunkRows(results, g), want: await libraryLogRows(text, g) };
  };

  it("a boundary falling mid-line moves to the next line start: no interval lost or read twice", async () => {
    const text = await uniformLog(9);
    const line = text.indexOf("\n") + 1;
    for (const chunkBytes of [line + 1, line * 2 + 7, line * 3 - 5]) {
      const { tasks, rows, want } = await readWith(text, chunkBytes);
      expect(tasks.length).toBeGreaterThan(1);
      expect(rows).toEqual(want);
    }
  });
  it("a boundary falling exactly on a line start keeps that line in the next chunk", async () => {
    const text = await uniformLog(8);
    const line = text.indexOf("\n") + 1;
    expect(text.length % line).toBe(0);
    const { tasks, rows, want } = await readWith(text, line * 2);
    expect(tasks.map((t) => t.start)).toEqual([0, line * 2, line * 4, line * 6]);
    expect(rows).toEqual(want);
  });
  it("a boundary falling between CR and LF of a CRLF pair never splits the pair", async () => {
    const text = (await uniformLog(6)).replace(/\n/g, "\r\n");
    const line = text.indexOf("\n") + 1;
    // every chunk size from one byte to two lines: some boundary lands between the CR and the LF
    for (let chunkBytes = 1; chunkBytes <= line * 2; chunkBytes++) {
      const { tasks, rows, want } = await readWith(text, chunkBytes);
      for (const t of tasks) expect(text.slice(t.start, t.end).endsWith("\n")).toBe(true);
      expect(rows).toEqual(want);
    }
  });
  it("a file smaller than one chunk is one task", async () => {
    const text = await uniformLog(3);
    const { tasks, rows, want } = await readWith(text, 2 * 1024 * 1024);
    expect(tasks).toHaveLength(1);
    expect(rows).toEqual(want);
  });
  it("a log with no trailing newline keeps its last interval", async () => {
    const text = (await uniformLog(4)).replace(/\n$/, "");
    const { rows, want } = await readWith(text, 100);
    expect(rows).toHaveLength(4);
    expect(rows).toEqual(want);
  });
  it("CR-only line endings are read without losing intervals", async () => {
    const text = (await uniformLog(5)).replace(/\n/g, "\r");
    const { rows, want } = await readWith(text, 100);
    expect(rows).toHaveLength(5);
    expect(rows).toEqual(want);
  });
  it("a chunk after the first starts from the time state the lines before it left (the first from none)", async () => {
    const text = await logText(
      Array.from({ length: 6 }, (_, i) => ({ values: [5, 50], tag: "h", startSec: i, lengthSec: 1 })),
      ["#[Logged with a comment]", "#[StartTime: 1441812279.474 (seconds since epoch)]"]
    );
    const { tasks, rows, want } = await readWith(text, 200);
    expect(tasks.length).toBeGreaterThan(2);
    expect(tasks[0].clock).toEqual({ start: Number.NaN, base: Number.NaN });
    expect(tasks[1].clock.start).toBe(1441812279.474);
    expect(rows).toEqual(want);
  });
  it("a huge single line larger than the head read still finds the file's geometry and mode", async () => {
    // one valid interval, its payload padded with blanks past the 256 KiB head (the library trims them)
    const line = await logText([{ values: [1100, 2300, 9_000_000], digits: 3, lowest: 1024, startSec: 0, lengthSec: 1 }], [], false);
    const text = line.replace(/\n$/, `${" ".repeat(300 * 1024)}\n`);
    expect(text.indexOf("\n")).toBeGreaterThan(256 * 1024);
    const { tasks, results } = await load([{ name: "huge.hlog", blob: blobOf(text) }]);
    const g = tasks[0].geometry;
    const probe = (await new HistogramLogReader(text, 64).nextIntervalHistogram()) as JsHistogram;
    expect(g).toEqual({ digits: 3, unitMagnitude: probe.unitMagnitude });
    expect(chunkRows(results, g)).toEqual(await libraryLogRows(text, g));
  });
});

describe("ingest: header lines", () => {
  it("comments and blank lines only: 'No histogram found in the input'", async () => {
    const text = "#[Logged with a comment]\n\n# another one\n#[StartTime: 1441812279.474 (seconds since epoch)]\n\n";
    await expect(load([{ name: "c.hlog", blob: blobOf(text) }])).rejects.toThrow("No histogram found in the input");
  });
  it("StartTime and BaseTime present: timestamps shift by the base, as the library does", async () => {
    const text = await logText(
      Array.from({ length: 4 }, (_, i) => ({ values: [5 + i], startSec: 3 + i, lengthSec: 1 })),
      ["#[StartTime: 1441812279.474 (seconds since epoch)]", "#[BaseTime: 1441812123.123 (seconds since epoch)]"]
    );
    const { tasks, results } = await load([{ name: "b.hlog", blob: blobOf(text) }]);
    expect(chunkRows(results, tasks[0].geometry)).toEqual(await libraryLogRows(text, tasks[0].geometry));
  });
  it("StartTime and BaseTime absent: timestamps are the file's own", async () => {
    const text = await logText(Array.from({ length: 4 }, (_, i) => ({ values: [5 + i], startSec: 3 + i, lengthSec: 1 })));
    const { tasks, results } = await load([{ name: "n.hlog", blob: blobOf(text) }]);
    const rows = chunkRows(results, tasks[0].geometry);
    expect(rows[0].start).toBe(3000);
    expect(rows[3].end).toBe(7000);
    expect(rows).toEqual(await libraryLogRows(text, tasks[0].geometry));
  });
  it("a BaseTime line after the first interval of a multi-chunk file reads as the library reads it", async () => {
    const text = await logText(
      Array.from({ length: 9 }, (_, i) => ({ values: [5 + i], startSec: 3 + i, lengthSec: 1 })),
      ["#[BaseTime: 1441812123.123 (seconds since epoch)]"]
    );
    const lines = text.split("\n");
    const at = lines.findIndex((l) => l.startsWith("0") || /^\d/.test(l)) + 4;
    const repeated = [...lines.slice(0, at), "#[BaseTime: 1441812200.000 (seconds since epoch)]", ...lines.slice(at)].join("\n");
    const { tasks, results } = await load([{ name: "r.hlog", blob: blobOf(repeated) }], 300);
    expect(tasks.length).toBeGreaterThan(1);
    expect(chunkRows(results, tasks[0].geometry)).toEqual(await libraryLogRows(repeated, tasks[0].geometry));
  });

  it("a StartTime line after the first interval of a multi-chunk file reads as the library reads it", async () => {
    const text = await logText(Array.from({ length: 9 }, (_, i) => ({ values: [5 + i], startSec: 3 + i, lengthSec: 1 })));
    const repeated = text.replace(/(\n\d+\.\d+,[^\n]*\n)(?=[\s\S]*\S)/, "$1#[StartTime: 1441812279.474 (seconds since epoch)]\n");
    const { tasks, results } = await load([{ name: "s.hlog", blob: blobOf(repeated) }], 300);
    expect(tasks.length).toBeGreaterThan(1);
    expect(chunkRows(results, tasks[0].geometry)).toEqual(await libraryLogRows(repeated, tasks[0].geometry));
  });

  it("a single-chunk file reads a BaseTime line after its first interval as the library does", async () => {
    const text = await logText(Array.from({ length: 4 }, (_, i) => ({ values: [5 + i], startSec: 3 + i, lengthSec: 1 })));
    const repeated = text.replace(/(\n\d+\.\d+,[^\n]*\n)/, "$1#[BaseTime: 1441812200.000 (seconds since epoch)]\n");
    const { tasks, results } = await load([{ name: "one.hlog", blob: blobOf(repeated) }]);
    expect(tasks).toHaveLength(1);
    expect(chunkRows(results, tasks[0].geometry)).toEqual(await libraryLogRows(repeated, tasks[0].geometry));
  });
  it("an unknown or old format-version header is read as a comment", async () => {
    const text = `#[Histogram log format version 1.3]\n#[something this loader never heard of]\n${await logText([{ values: [9], startSec: 0, lengthSec: 1 }], [], false)}`;
    const { tasks, results } = await load([{ name: "v.hlog", blob: blobOf(text) }]);
    expect(chunkRows(results, tasks[0].geometry)).toEqual(await libraryLogRows(text, tasks[0].geometry));
  });

  it("intervals out of order are kept in file order", async () => {
    const text = await logText([
      { values: [1], startSec: 30, lengthSec: 1 },
      { values: [2], startSec: 10, lengthSec: 1 },
      { values: [3], startSec: 20, lengthSec: 1 },
    ]);
    const { tasks, results } = await load([{ name: "o.hlog", blob: blobOf(text) }]);
    const rows = chunkRows(results, tasks[0].geometry);
    expect(rows.map((r) => r.start)).toEqual([30000, 10000, 20000]);
    expect(rows).toEqual(await libraryLogRows(text, tasks[0].geometry));
  });
  it("tags with unusual characters (spaces, '=', unicode) read as the library reads them", async () => {
    const tags = ["the service", "a=b", "café ☕ 🚀", "  padded  "];
    const text = await logText(tags.map((tag, i) => ({ values: [i + 1], tag, startSec: i, lengthSec: 1 })));
    const { tasks, results } = await load([{ name: "u.hlog", blob: blobOf(text) }]);
    const rows = chunkRows(results, tasks[0].geometry);
    expect(rows.map((r) => r.tag)).toEqual(tags);
    expect(rows).toEqual(await libraryLogRows(text, tasks[0].geometry));
  });
  it("Tag= lines mixed with untagged lines: untagged intervals get NO_TAG", async () => {
    const text = await logText([
      { values: [1], tag: "web", startSec: 0, lengthSec: 1 },
      { values: [2], startSec: 1, lengthSec: 1 },
      { values: [3], tag: "web", startSec: 2, lengthSec: 1 },
    ]);
    const { tasks, results } = await load([{ name: "m.hlog", blob: blobOf(text) }]);
    const rows = chunkRows(results, tasks[0].geometry);
    expect(rows.map((r) => r.tag)).toEqual(["web", "NO TAG", "web"]);
    expect(rows).toEqual(await libraryLogRows(text, tasks[0].geometry));
  });
});

describe("ingest: empty and comment-only inputs", () => {
  it("an empty file: 'No histogram found in the input', and the decoder is never called", async () => {
    let called = 0;
    const decoder: Decoder = async () => {
      called++;
      return [];
    };
    await expect(ingest([{ name: "empty.hlog", blob: blobOf("") }], () => {}, () => true, decoder)).rejects.toThrow("No histogram found in the input");
    expect(called).toBe(0);
  });

  it("a comments-only file among other files contributes nothing and does not fail", async () => {
    const coarse = await logText([{ values: [1000, 2000], startSec: 0, lengthSec: 1 }]);
    const { assembled } = await load([{ name: "comments.hlog", blob: blobOf("# nothing\n") }, { name: "coarse.hlog", blob: blobOf(coarse) }]);
    expect(assembled.store.n).toBe(1);
  });
});

describe("ingest: cancellation and progress", () => {
  it("progress is monotonic and ends at 100%", async () => {
    const text = await logText(Array.from({ length: 40 }, (_, i) => ({ values: [i + 1, 99], startSec: i, lengthSec: 1 })));
    const { progress, tasks } = await load([{ name: "p.hlog", blob: blobOf(text) }], 500);
    expect(tasks.length).toBeGreaterThan(3);
    for (let k = 1; k < progress.length; k++) {
      expect(progress[k].bytes).toBeGreaterThanOrEqual(progress[k - 1].bytes);
      expect(progress[k].histograms).toBeGreaterThanOrEqual(progress[k - 1].histograms);
    }
    const last = progress[progress.length - 1];
    expect(last.bytes).toBe(last.total);
    expect(last.total).toBe(text.length);
    expect(last.histograms).toBe(40);
  });
  /** A decoder that does not look at isCurrent itself: the load must still notice the cancellation. */
  const cancelledAfter = (chunks: number) => {
    let live = true;
    let decoded = 0;
    const decoder: Decoder = async (tasks, total, onProgress) => {
      const out = [];
      let bytes = 0;
      let histograms = 0;
      for (const t of tasks) {
        const r = await decodeChunk(t);
        out.push(r);
        bytes += r.bytes;
        histograms += r.count;
        onProgress({ bytes, total, histograms });
        if (++decoded === chunks) live = false;
      }
      return out;
    };
    return { decoder, isCurrent: () => live };
  };

  it("cancellation before a chunk rejects with STALE_LOAD and delivers nothing", async () => {
    const text = await logText(Array.from({ length: 12 }, (_, i) => ({ values: [i + 1], startSec: i, lengthSec: 1 })));
    const { decoder, isCurrent } = cancelledAfter(1);
    const load2 = ingest([{ name: "c.hlog", blob: blobOf(text) }], () => {}, isCurrent, decoder, 300);
    await expect(load2).rejects.toThrow(STALE_LOAD);
  });
  it("cancellation during the last chunk still rejects with STALE_LOAD and delivers nothing", async () => {
    const text = await logText(Array.from({ length: 12 }, (_, i) => ({ values: [i + 1], startSec: i, lengthSec: 1 })));
    const probe = await load([{ name: "c.hlog", blob: blobOf(text) }], 300);
    const { decoder, isCurrent } = cancelledAfter(probe.tasks.length);
    await expect(ingest([{ name: "c.hlog", blob: blobOf(text) }], () => {}, isCurrent, decoder, 300)).rejects.toThrow(STALE_LOAD);
  });
  it("the injected decoder receives the chunk tasks of every file, covering each file exactly", async () => {
    const a = blobOf(await logText(Array.from({ length: 10 }, (_, i) => ({ values: [i + 1], startSec: i, lengthSec: 1 }))));
    const b = blobOf(await logText(Array.from({ length: 7 }, (_, i) => ({ values: [i + 9], startSec: i, lengthSec: 1 }))));
    const { tasks } = await load([{ name: "a.hlog", blob: a }, { name: "b.hlog", blob: b }], 400);
    for (const blob of [a, b]) {
      const mine = tasks.filter((t) => t.file === blob).sort((x, y) => x.start - y.start);
      expect(mine[0].start).toBe(0);
      expect(mine[mine.length - 1].end).toBe(blob.size);
      for (let k = 1; k < mine.length; k++) expect(mine[k].start).toBe(mine[k - 1].end);
    }
  });
});

describe("ingest: the worker pool, with a fake Worker that runs the real decode.worker protocol", () => {
  const RealWorker = globalThis.Worker;
  const workers: FakeWorker[] = [];

  /** Runs each chunk in-process and replies later, in reverse order of arrival: a real pool replies in any order. */
  class FakeWorker {
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onerror: ((e: { message: string }) => void) | null = null;
    terminated = false;
    posted = 0;
    constructor() {
      workers.push(this);
    }
    postMessage(msg: { index: number; task: ChunkTask }) {
      this.posted++;
      const delay = 5 * (100 - msg.index);
      setTimeout(async () => {
        if (this.terminated) return;
        try {
          const result = await decodeChunk(msg.task);
          this.onmessage?.({ data: { index: msg.index, reply: { ok: true, result } } });
        } catch (err) {
          const failure = err instanceof DecodeError ? err.failure : { source: msg.task.source, start: msg.task.start, line: 0, reason: (err as Error).message };
          this.onmessage?.({ data: { index: msg.index, reply: { ok: false, failure } } });
        }
      }, delay);
    }
    terminate() {
      this.terminated = true;
    }
  }

  afterEach(() => {
    globalThis.Worker = RealWorker;
    workers.length = 0;
  });

  it("the pool returns every chunk's intervals in task order, whatever order the workers reply in", async () => {
    globalThis.Worker = FakeWorker as unknown as typeof Worker;
    const text = await logText(Array.from({ length: 30 }, (_, i) => ({ values: [i + 1, 40], startSec: i, lengthSec: 1 })), [], false);
    const { assembled } = await ingest([{ name: "pool.hlog", blob: blobOf(text) }], () => {}, () => true, undefined, 300);
    const want = await libraryLogRows(text, { digits: 3, unitMagnitude: 0 });
    expect(assembled.store.n).toBe(30);
    expect(Array.from(assembled.store.total)).toEqual(want.map((r) => r.total));
    expect(Array.from(assembled.store.start)).toEqual(want.map((r) => r.start));
    expect(workers.length).toBeGreaterThan(1);
    expect(workers.every((w) => w.terminated)).toBe(true);
  });

  it("a skipped line reported by a worker reaches the load's skip records with its file line", async () => {
    globalThis.Worker = FakeWorker as unknown as typeof Worker;
    const good = await logText(Array.from({ length: 20 }, (_, i) => ({ values: [i + 1], startSec: i, lengthSec: 1 })), [], false);
    const { skipped } = await ingest([{ name: "w.hlog", blob: blobOf(`${good}not a histogram\n`) }], () => {}, () => true, undefined, 300);
    expect(skipped.first).toEqual([{ file: "w.hlog", line: 21, reason: "not a histogram line" }]);
    expect(workers.every((w) => w.terminated)).toBe(true);
  });

  it("cancelling the load terminates the workers and rejects STALE_LOAD", async () => {
    globalThis.Worker = FakeWorker as unknown as typeof Worker;
    const text = await logText(Array.from({ length: 30 }, (_, i) => ({ values: [i + 1], startSec: i, lengthSec: 1 })), [], false);
    const { tasks } = await load([{ name: "c.hlog", blob: blobOf(text) }], 100);
    let live = true;
    await expect(ingest([{ name: "c.hlog", blob: blobOf(text) }], () => (live = false), () => live, undefined, 100)).rejects.toThrow(STALE_LOAD);
    expect(workers.length).toBeGreaterThan(0);
    expect(workers.every((w) => w.terminated)).toBe(true);
    // the pool stops handing out chunks once the load is cancelled
    expect(workers.reduce((n, w) => n + w.posted, 0)).toBeLessThan(tasks.length);
  });
});
