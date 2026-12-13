// Test helpers: the library's reading of a text, and the loader's reading of the same text, both as
// one row per interval on the same bucket layout, so the two can be compared interval by interval.
import { HistogramLogReader, build, decodeFromCompressedBase64 } from "hdr-histogram-js";
import type { JsHistogram } from "hdr-histogram-js";
import type { ChunkResult, Geometry } from "../types";
import { NO_TAG } from "../types";
import { ingest, type Decoder, type Progress, type Source } from "../ingest";
import { decodeChunk } from "../decode";
import type { Assembled } from "../../store";
import type { ChunkTask, Skipped } from "../types";

export const PERCENTILES = [0, 10, 50, 90, 99, 99.9, 100];

/** The layout a dataset's histograms are read on (the loader's own layout, built the same way). */
export const layoutOf = (g: Geometry): JsHistogram =>
  build({
    numberOfSignificantValueDigits: g.digits as 3,
    lowestDiscernibleValue: 2 ** g.unitMagnitude,
    highestTrackableValue: 2 ** (g.unitMagnitude + 1),
    bitBucketSize: 64,
    autoResize: true,
  }) as JsHistogram;

/** One interval, as the dataset sees it: buckets are (index on the layout, count), sorted by index. */
interface Row {
  tag: string;
  start: number;
  end: number;
  total: number;
  max: number;
  min: number;
  buckets: [number, number][];
  percentiles: number[];
}

/** Sums the counts of buckets that land on the same index, and sorts by index. */
const normalise = (pairs: [number, number][]): [number, number][] => {
  const sums = new Map<number, number>();
  for (const [i, c] of pairs) sums.set(i, (sums.get(i) ?? 0) + c);
  return [...sums.entries()].sort((a, b) => a[0] - b[0]);
};

/** The percentiles of a row, read from its buckets on the layout (the same numbers the library gives). */
const percentilesOfBuckets = (buckets: [number, number][], g: Geometry): number[] => {
  const h = layoutOf(g);
  for (const [i, c] of buckets) h.recordValueWithCount(h.valueFromIndex(i), c);
  return h.getValuesAtPercentiles(...PERCENTILES);
};

/** The library's rows for a V2 log text (NO_TAG where untagged), on the layout g. */
export const libraryLogRows = async (text: string, g: Geometry): Promise<Row[]> => {
  const own = layoutOf(g);
  const reader = new HistogramLogReader(text, 64);
  const rows: Row[] = [];
  for (;;) {
    const h = (await reader.nextIntervalHistogram()) as JsHistogram | null;
    if (!h) break;
    const pairs: [number, number][] = [];
    for (let i = h.nextNonZeroIndex(0); i >= 0; i = h.nextNonZeroIndex(i + 1)) {
      pairs.push([own.countsArrayIndex(h.valueFromIndex(i)), h.getCountAtIndex(i)]);
    }
    const buckets = normalise(pairs);
    rows.push({
      tag: h.tag ?? NO_TAG,
      start: h.startTimeStampMsec,
      end: h.endTimeStampMsec,
      total: h.totalCount,
      max: h.maxValue,
      min: h.minNonZeroValue,
      buckets,
      // the library's own percentiles when the layouts are the same; the buckets re-read otherwise
      percentiles: h.numberOfSignificantValueDigits === g.digits && h.unitMagnitude === g.unitMagnitude ? h.getValuesAtPercentiles(...PERCENTILES) : percentilesOfBuckets(buckets, g),
    });
  }
  return rows;
};

/** The rows of decoded chunks, in order, read from their flattened (index, count) arrays. */
export const chunkRows = (results: ChunkResult[], g: Geometry): Row[] => {
  const rows: Row[] = [];
  for (const c of results) {
    let off = 0;
    for (let k = 0; k < c.count; k++) {
      const len = c.entLen[k];
      const pairs: [number, number][] = [];
      for (let e = off; e < off + len; e++) pairs.push([c.ix[e], c.cn[e]]);
      off += len;
      const buckets = normalise(pairs);
      rows.push({
        tag: c.tags[c.tag[k]] ?? NO_TAG,
        start: c.start[k],
        end: c.end[k],
        total: c.total[k],
        max: c.max[k],
        min: c.min[k],
        buckets,
        percentiles: percentilesOfBuckets(buckets, g),
      });
    }
  }
  return rows;
};

const inProcessDecoder =(captured: { tasks: ChunkTask[]; results: ChunkResult[] } = { tasks: [], results: [] }): Decoder =>
  async (tasks, total, onProgress, isCurrent) => {
    captured.tasks.push(...tasks);
    const results: ChunkResult[] = [];
    let bytes = 0;
    let histograms = 0;
    for (const task of tasks) {
      if (!isCurrent()) throw new Error("stale load");
      const r = await decodeChunk(task);
      results.push(r);
      bytes += r.bytes;
      histograms += r.count;
      onProgress({ bytes, total, histograms } satisfies Progress);
    }
    captured.results.push(...results);
    return results;
  };

export interface Loaded {
  assembled: Assembled;
  skipped: Skipped;
  tasks: ChunkTask[];
  results: ChunkResult[];
  progress: Progress[];
}

/** Runs the real ingest with the in-process decoder, and keeps what it decoded. */
export const load = async (sources: Source[], chunkBytes?: number): Promise<Loaded> => {
  const captured = { tasks: [] as ChunkTask[], results: [] as ChunkResult[] };
  const progress: Progress[] = [];
  const { assembled, skipped } = await ingest(sources, (p) => progress.push(p), () => true, inProcessDecoder(captured), chunkBytes);
  return { assembled, skipped, tasks: captured.tasks, results: captured.results, progress };
};

export const blobOf = (text: string) => new Blob([text]);

/** The library's rows for compressed base64 lines (one histogram each; no time, no tag). */
export const libraryBase64Rows = async (lines: string[], g: Geometry): Promise<Row[]> => {
  const rows: Row[] = [];
  for (const line of lines) {
    const h = (await decodeFromCompressedBase64(line.trim(), 64)) as JsHistogram;
    const own = layoutOf(g);
    const pairs: [number, number][] = [];
    for (let i = h.nextNonZeroIndex(0); i >= 0; i = h.nextNonZeroIndex(i + 1)) pairs.push([own.countsArrayIndex(h.valueFromIndex(i)), h.getCountAtIndex(i)]);
    const buckets = normalise(pairs);
    const sameLayout = h.numberOfSignificantValueDigits === g.digits && h.unitMagnitude === g.unitMagnitude;
    rows.push({ tag: NO_TAG, start: Number.NaN, end: Number.NaN, total: h.totalCount, max: h.maxValue, min: h.minNonZeroValue, buckets, percentiles: sameLayout ? h.getValuesAtPercentiles(...PERCENTILES) : percentilesOfBuckets(buckets, g) });
  }
  return rows;
};

/** A chunk task over the whole text (or the given byte range), as ingest plans it. */
export const taskOf = (text: string, g: Geometry, over: Partial<ChunkTask> = {}): ChunkTask => ({
  source: 0,
  file: new Blob([text]),
  start: 0,
  end: new TextEncoder().encode(text).length,
  clock: { start: Number.NaN, base: Number.NaN },
  mode: "log",
  geometry: g,
  ...over,
});
