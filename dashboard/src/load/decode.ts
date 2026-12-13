// Decodes one line-aligned byte range of an input into typed arrays (see types.ts). It runs in a
// decode worker in the browser and in-process in node (golden.spec.ts). Histograms are read with the
// library at 64-bit buckets: about 40% faster than "packed" (measured on the medium file), and the
// counts are the same.
import { HistogramLogReader, build, decodeFromCompressedBase64 } from "hdr-histogram-js";
import type { JsHistogram } from "hdr-histogram-js";
import { SKIP_RECORDS } from "./types";
import type { SkippedLine } from "./types";
import type { ChunkResult, ChunkTask, Geometry } from "./types";

const BUCKETS = 64;
const NEWLINE = /\r\n|\r|\n/;
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const FIELD_NAMES = ["timestamp", "interval length", "interval max"];
const PAYLOAD_REASON ="corrupt or truncated histogram payload";

/** Why a log line is not a valid line; null for a valid line, and for the lines that are not data (blank, comment, legend). */
export const problemOf = (line: string): string | null => {
  const t = line.trim();
  if (!t || t.startsWith("#") || t.startsWith('"')) return null;
  if (!line.includes(",")) return "not a histogram line";
  const tokens = line.split(",");
  if (tokens[0].startsWith("Tag=")) tokens.shift();
  if (tokens.length !== 4) return `expected 4 comma-separated fields after the tag, found ${tokens.length}`;
  for (let f = 0; f < 3; f++) if (!NUMBER.test(tokens[f].trim())) return `${FIELD_NAMES[f]} is not a number`;
  return null;
};

const layoutOf = (g: Geometry) =>
  build({
    numberOfSignificantValueDigits: g.digits as 3,
    lowestDiscernibleValue: 2 ** g.unitMagnitude,
    // the library needs room for two lowest values; autoResize takes care of the rest
    highestTrackableValue: 2 ** (g.unitMagnitude + 1),
    bitBucketSize: BUCKETS,
    autoResize: true,
  }) as JsHistogram;

export const decodeChunk = async (task: ChunkTask): Promise<ChunkResult> => {
  const text = await task.file.slice(task.start, task.end).text();
  const own = layoutOf(task.geometry);
  // the merge layout (lowest value 1): where the buckets of a merge of intervals land
  const merged = task.geometry.unitMagnitude === 0 ? null : layoutOf({ digits: task.geometry.digits, unitMagnitude: 0 });

  const start: number[] = [], end: number[] = [], total: number[] = [], max: number[] = [], min: number[] = [];
  const bc: number[] = [], digits: number[] = [], units: number[] = [], tag: number[] = [], entLen: number[] = [];
  const tags: string[] = [];
  const tagIndex = new Map<string, number>();
  let ix = new Uint32Array(1 << 16), ixM = new Uint32Array(merged ? 1 << 16 : 0);
  let cn = new Float64Array(1 << 16);
  let n = 0;
  let maxIdx = 0;
  let maxIdxM = 0;
  let firstData: ChunkResult["firstData"] = null;

  const grow = () => {
    const cap = n * 2;
    const grownIx = new Uint32Array(cap);
    grownIx.set(ix);
    ix = grownIx;
    const grownCn = new Float64Array(cap);
    grownCn.set(cn);
    cn = grownCn;
    if (merged) {
      const grownM = new Uint32Array(cap);
      grownM.set(ixM);
      ixM = grownM;
    }
  };

  const addInterval = (h: JsHistogram, t: number, startMs: number, endMs: number, line: string | undefined) => {
    const before = n;
    const converted = h.numberOfSignificantValueDigits !== task.geometry.digits || h.unitMagnitude !== task.geometry.unitMagnitude;
    for (let i = h.nextNonZeroIndex(0); i >= 0; i = h.nextNonZeroIndex(i + 1)) {
      const j = converted ? own.countsArrayIndex(h.valueFromIndex(i)) : i;
      if (n === ix.length) grow();
      ix[n] = j;
      cn[n] = h.getCountAtIndex(i);
      if (j > maxIdx) maxIdx = j;
      if (merged) {
        const m = merged.countsArrayIndex(own.valueFromIndex(j));
        ixM[n] = m;
        if (m > maxIdxM) maxIdxM = m;
      }
      n++;
    }
    start.push(startMs);
    end.push(endMs);
    total.push(h.totalCount);
    max.push(h.maxValue);
    min.push(h.minNonZeroValue);
    bc.push(h.bucketCount);
    digits.push(h.numberOfSignificantValueDigits);
    units.push(h.unitMagnitude);
    tag.push(t);
    entLen.push(n - before);
    if (!firstData && h.maxValue > 0 && line !== undefined) {
      // same rule as the unit guess always had: the log's Interval_Max column, after the tag
      const tokens = line.split(",");
      if (tokens[0].startsWith("Tag=")) tokens.shift();
      firstData = { max: h.maxValue, col: Number.parseFloat(tokens[2]) };
    }
  };

  let jHiccup = false;
  let dataLines = 0;
  let skippedCount = 0;
  const skipped: SkippedLine[] = [];
  /** A skipped data line (i: its index in the chunk's lines): counted always, recorded while there is room. */
  const skip = (i: number, reason: string) => {
    skippedCount++;
    if (skipped.length < SKIP_RECORDS) skipped.push({ line: i + 1, reason });
  };
  if (task.mode === "log") {
    const reader = new HistogramLogReader(text, BUCKETS);
    // the time state the lines before this chunk left: the reader goes on from it, as it would in the whole file
    reader.startTimeSec = task.clock.start;
    reader.baseTimeSec = task.clock.base;
    // every line the reader consumes is checked: a bad line is skipped
    let checked = 0;
    const consume = (upTo: number) => {
      for (; checked < upTo; checked++) {
        const problem = problemOf(reader.lines[checked]);
        if (problem) skip(checked, problem);
      }
    };
    for (;;) {
      let h: JsHistogram | null;
      try {
        h = (await reader.nextIntervalHistogram()) as JsHistogram | null;
      } catch {
        // the reader has just consumed the line that failed to decode
        const at = reader.currentLineIndex - 1;
        consume(at);
        skip(at, problemOf(reader.lines[at]) ?? PAYLOAD_REASON);
        checked = at + 1;
        continue;
      }
      if (!h) {
        consume(reader.currentLineIndex);
        break;
      }
      // the reader has just consumed the line it returned
      const at = reader.currentLineIndex - 1;
      consume(at);
      checked = at + 1;
      const line = reader.lines[at];
      const problem = problemOf(line);
      if (problem) {
        skip(at, problem);
        continue;
      }
      let t = tagIndex.get(h.tag);
      if (t === undefined) {
        t = tags.length;
        tags.push(h.tag);
        tagIndex.set(h.tag, t);
      }
      addInterval(h, t, h.startTimeStampMsec, h.endTimeStampMsec, line);
    }
    jHiccup = /^#.*jHiccup/im.test(text);
  } else {
    const lines = text.split(NEWLINE);
    let index = 0;
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (!t || t.startsWith("#") || t.startsWith('"')) continue;
      const tag = index++;
      let h: JsHistogram;
      try {
        h = (await decodeFromCompressedBase64(t, BUCKETS)) as JsHistogram;
      } catch {
        skip(i, PAYLOAD_REASON);
        continue;
      }
      addInterval(h, tag, Number.NaN, Number.NaN, undefined);
      dataLines++;
    }
  }

  // narrow the entry arrays when they fit: 4 bytes per entry instead of 12
  let maxCount = 0;
  for (let k = 0; k < n; k++) if (cn[k] > maxCount) maxCount = cn[k];
  if (maxCount > 0xffffffff) throw new Error("a bucket holds more than 4 billion counts in one interval");
  const narrow = (a: Uint32Array, top: number) => (top < 65536 ? Uint16Array.from(a.subarray(0, n)) : a.slice(0, n));
  return {
    bytes: task.end - task.start,
    count: start.length,
    start: Float64Array.from(start),
    end: Float64Array.from(end),
    total: Float64Array.from(total),
    max: Float64Array.from(max),
    min: Float64Array.from(min),
    bc: Uint8Array.from(bc),
    digits: Uint8Array.from(digits),
    unitMagnitude: Uint8Array.from(units),
    tag: Uint32Array.from(tag),
    tags,
    entLen: Uint32Array.from(entLen),
    ix: narrow(ix, maxIdx),
    cn: maxCount < 65536 ? Uint16Array.from(cn.subarray(0, n)) : Uint32Array.from(cn.subarray(0, n)),
    ixM: merged ? narrow(ixM, maxIdxM) : null,
    maxIdx,
    maxIdxM,
    dataLines,
    skippedCount,
    skipped,
    jHiccup,
    firstData,
  };
};
