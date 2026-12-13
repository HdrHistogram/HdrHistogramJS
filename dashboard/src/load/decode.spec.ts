import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { decodeChunk } from "./decode";
import { HistogramLogReader, build, encodeIntoCompressedBase64 } from "hdr-histogram-js";
import type { JsHistogram } from "hdr-histogram-js";
import { chunkRows, layoutOf, libraryBase64Rows, libraryLogRows, taskOf } from "./testing/oracle";
import { base64Of, logText } from "./testing/logs";

const TEST_FILES = new URL("../../../test_files/", import.meta.url);
const sample = (name: string) => readFileSync(new URL(name, TEST_FILES), "utf8");
const G = { digits: 3, unitMagnitude: 0 };

describe("decodeChunk", () => {
  it("a log chunk's intervals equal HistogramLogReader's, interval by interval", async () => {
    const text = sample("jHiccup-2.0.7S.logV2.hlog");
    const r = await decodeChunk(taskOf(text, G));
    expect(chunkRows([r], G)).toEqual(await libraryLogRows(text, G));
  });

  it("a base64 chunk has one interval per histogram line, NaN times, and tags by line index", async () => {
    const lines = [await base64Of({ values: [1, 2] }), await base64Of({ values: [30, 40, 50] }), await base64Of({ values: [7] })];
    const text = `# a comment\n\n${lines[0]}\n  ${lines[1]}  \n${lines[2]}\n`;
    const r = await decodeChunk(taskOf(text, G, { mode: "base64" }));
    expect(r.count).toBe(3);
    expect(Array.from(r.start).every(Number.isNaN)).toBe(true);
    expect(Array.from(r.tag)).toEqual([0, 1, 2]);
    expect(chunkRows([r], G)).toEqual(await libraryBase64Rows(lines, G));
  });

  it("the jHiccup flag comes from the file's comment", async () => {
    expect((await decodeChunk(taskOf(sample("jHiccup-2.0.7S.logV2.hlog"), G))).jHiccup).toBe(true);
    expect((await decodeChunk(taskOf(await logText([{ values: [1], startSec: 0, lengthSec: 1 }]), G))).jHiccup).toBe(false);
  });

  it("firstData is the first interval with a max above zero, with its Interval_Max column", async () => {
    const text = await logText([
      { values: [], startSec: 0, lengthSec: 1 },
      { values: [5], startSec: 1, lengthSec: 1 },
    ], [], false);
    const r = await decodeChunk(taskOf(text, G));
    expect(r.firstData).not.toBeNull();
    expect(r.firstData!.col).toBe(0.005);
    expect(r.firstData!.max).toBe(r.max[1]);
  });

  it("a chunk seeded with the time state before it reads its lines as the library does from there", async () => {
    const text = await logText(
      Array.from({ length: 5 }, (_, i) => ({ values: [i + 2], tag: "p", startSec: 100 + i, lengthSec: 1 })),
      ["#[StartTime: 1441812279.474 (seconds since epoch)]", "#[BaseTime: 1441812123.123 (seconds since epoch)]"]
    );
    const lines = text.split("\n");
    const headerLines = lines.findIndex((l) => l.startsWith('"StartTimestamp"')) + 1;
    // the chunk starts at the third data line; the state before it is the reader's after the lines before
    const start = new TextEncoder().encode(lines.slice(0, headerLines + 2).join("\n") + "\n").length;
    const chunk = new TextDecoder().decode(new TextEncoder().encode(text).slice(start));
    const before = new HistogramLogReader(text.slice(0, start), 64);
    while (await before.nextIntervalHistogram()) {
      // read to the chunk's start
    }
    const clock = { start: before.startTimeSec, base: before.baseTimeSec };
    const r = await decodeChunk(taskOf(chunk, G, { clock }));
    expect(r.count).toBe(3);
    expect(chunkRows([r], G)).toEqual((await libraryLogRows(text, G)).slice(2));
  });

  it("a bucket count above 65535 keeps 32-bit counts; counts below keep 16-bit", async () => {
    const small = await decodeChunk(taskOf(await logText([{ values: [1, 2, 3], startSec: 0, lengthSec: 1 }], [], false), G));
    expect(small.cn).toBeInstanceOf(Uint16Array);
    const big = await decodeChunk(taskOf(await logText([{ values: Array.from({ length: 70_000 }, () => 42), startSec: 0, lengthSec: 1 }], [], false), G));
    expect(big.cn).toBeInstanceOf(Uint32Array);
    expect(big.cn[0]).toBe(70_000);
  });

  it("each interval keeps its own unitMagnitude, as the library records it, before re-indexing", async () => {
    const text = await logText([{ values: [3000], lowest: 1024, startSec: 0, lengthSec: 1 }, { values: [7], startSec: 1, lengthSec: 1 }], [], false);
    const r = await decodeChunk(taskOf(text, G));
    expect(Array.from(r.unitMagnitude)).toEqual([10, 0]);
  });
  it("per interval, bucketCount and digits are the library's", async () => {
    const text = await logText([{ values: [1, 2, 3], digits: 2, startSec: 0, lengthSec: 1 }, { values: [4000], digits: 3, startSec: 1, lengthSec: 1 }], [], false);
    const r = await decodeChunk(taskOf(text, { digits: 3, unitMagnitude: 0 }));
    const reader = new HistogramLogReader(text, 64);
    for (let k = 0; k < r.count; k++) {
      const h = (await reader.nextIntervalHistogram()) as JsHistogram;
      expect(r.bc[k]).toBe(h.bucketCount);
      expect(r.digits[k]).toBe(h.numberOfSignificantValueDigits);
    }
  });

  it("with a unit above 1, the merge-layout indices (ixM) are the buckets re-indexed on the lowest-value-1 layout", async () => {
    const text = await logText([{ values: [1100, 2300, 9_000_000], lowest: 1024, startSec: 0, lengthSec: 1 }, { values: [5000], lowest: 1024, startSec: 1, lengthSec: 1 }], [], false);
    const g = { digits: 3, unitMagnitude: 10 };
    const r = await decodeChunk(taskOf(text, g));
    const own = layoutOf(g);
    const merged = layoutOf({ digits: 3, unitMagnitude: 0 });
    expect(r.ixM).not.toBeNull();
    let expectMax = 0;
    for (let e = 0; e < r.ix.length; e++) {
      const want = merged.countsArrayIndex(own.valueFromIndex(r.ix[e]));
      expect(r.ixM![e]).toBe(want);
      expectMax = Math.max(expectMax, want);
    }
    expect(r.maxIdxM).toBe(expectMax);
  });

  it("with unit 1 there is no merge layout: ixM is null", async () => {
    const r = await decodeChunk(taskOf(await logText([{ values: [1, 2], startSec: 0, lengthSec: 1 }], [], false), { digits: 3, unitMagnitude: 0 }));
    expect(r.ixM).toBeNull();
  });

  it("bucket indexes above 65535 keep 32-bit indexes; small ones are 16-bit", async () => {
    const small = await decodeChunk(taskOf(await logText([{ values: [1, 2, 3], startSec: 0, lengthSec: 1 }], [], false), { digits: 3, unitMagnitude: 0 }));
    expect(small.ix).toBeInstanceOf(Uint16Array);
    // with 5 significant digits the first bucket holds values up to 262143: 100000 is index 100000
    const wide = build({ numberOfSignificantValueDigits: 5, lowestDiscernibleValue: 1, highestTrackableValue: 2 ** 40, bitBucketSize: 64 }) as JsHistogram;
    wide.recordValue(100_000);
    const big = await decodeChunk(taskOf(`${await encodeIntoCompressedBase64(wide)}\n`, { digits: 5, unitMagnitude: 0 }, { mode: "base64" }));
    expect(big.maxIdx).toBeGreaterThan(65535);
    expect(big.ix).toBeInstanceOf(Uint32Array);
    expect(big.ix[0]).toBe(big.maxIdx);
  });

  it("a bucket count of more than 4 billion is refused, not narrowed", async () => {
    // a 64-bit-bucket histogram: the 32-bit default refuses the count when it is recorded
    const h = build({ numberOfSignificantValueDigits: 3, lowestDiscernibleValue: 1, highestTrackableValue: 3_600_000_000, bitBucketSize: 64, autoResize: true }) as JsHistogram;
    h.recordValueWithCount(5, 4_294_967_300);
    const payload = await encodeIntoCompressedBase64(h);
    const line = `0.000,1.000,0.005,${payload}\n`;
    await expect(decodeChunk(taskOf(line, { digits: 3, unitMagnitude: 0 }))).rejects.toThrow("more than 4 billion counts");
  });

  it("firstData reads the Interval_Max column of a tagged first line", async () => {
    const text = await logText([{ values: [5], tag: "t", startSec: 0, lengthSec: 1 }], [], false);
    const r = await decodeChunk(taskOf(text, { digits: 3, unitMagnitude: 0 }));
    expect(text.startsWith("Tag=t,")).toBe(true);
    expect(r.firstData!.col).toBe(0.005);
  });
});

describe("decodeChunk: skipped lines", () => {
  it("a chunk keeps 20 skipped records and counts every skipped line", async () => {
    const text = Array.from({ length: 30 }, (_, i) => `hello ${i}\n`).join("");
    const r = await decodeChunk(taskOf(text, G));
    expect(r.skippedCount).toBe(30);
    expect(r.skipped).toHaveLength(20);
    expect(r.skipped?.[19].line).toBe(20);
  });

  it("a bad data line adds no interval and is counted and recorded with its chunk-relative line", async () => {
    const good = (await logText([{ values: [1], startSec: 0, lengthSec: 1 }], [], false)) + "0.5,1.0,2.0\n" + (await logText([{ values: [2], startSec: 2, lengthSec: 1 }], [], false));
    const r = await decodeChunk(taskOf(good, G));
    expect(r.count).toBe(2);
    expect(r.skippedCount).toBe(1);
    expect(r.skipped ?? []).toEqual([{ line: 2, reason: "expected 4 comma-separated fields after the tag, found 3" }]);
    expect(chunkRows([r], G)).toEqual(await libraryLogRows((await logText([{ values: [1], startSec: 0, lengthSec: 1 }], [], false)) + (await logText([{ values: [2], startSec: 2, lengthSec: 1 }], [], false)), G));
  });
});
