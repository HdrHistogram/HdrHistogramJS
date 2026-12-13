// messages between the page and the decode workers.

export const NO_TAG = "NO TAG";

/** The bucket layout a file's histograms were recorded with. */
export interface Geometry {
  digits: number;
  /** log2 of the lowest discernible value (the library's unitMagnitude). */
  unitMagnitude: number;
}

/** How many skipped lines a load keeps records of (the total is always exact). */
export const SKIP_RECORDS = 20;

/** A data line that was skipped: its line (1-based, in its chunk; the load turns it into the file's line) and why. */
export interface SkippedLine {
  line: number;
  reason: string;
}

/** A skipped line of the whole load: the file it is in, the file's line, why. */
interface SkippedRecord {
  file: string;
  line: number;
  reason: string;
}

/** What a load skipped: the exact count, and the first records (at most SKIP_RECORDS). */
export interface Skipped {
  total: number;
  first: SkippedRecord[];
}

/**
 * The library reader's time state (StartTime and BaseTime, in seconds) before a chunk's first
 * line: what the lines before the chunk left it at. NaN where the reader has none (undefined).
 */
export interface TimeState {
  start: number;
  base: number;
}

/** One line-aligned byte range of one input file. */
export interface ChunkTask {
  /** Index of the input this chunk belongs to (for error messages). */
  source: number;
  file: Blob;
  /** The range holds whole lines: it starts at a line start and ends at one. */
  start: number;
  end: number;
  /** The time state the chunk's lines start from (a file's first chunk starts from none). */
  clock: TimeState;
  mode: "log" | "base64";
  /** The dataset's own layout: histograms in another layout are re-indexed by value into it. */
  geometry: Geometry;
}

/**
 * What one chunk decodes to. Each interval keeps its bucket counts as (index, count) pairs on
 * the counts array of the dataset's own layout, flattened: entLen[i] pairs per interval, in
 * interval order. ixM holds the same buckets on the merge layout (lowest value 1), where they
 * land when intervals are merged; null when that is the same layout.
 */
export interface ChunkResult {
  bytes: number;
  count: number;
  start: Float64Array; // ms; NaN for base64 histograms, which carry no time
  end: Float64Array;
  total: Float64Array; // totalCount
  max: Float64Array; // the library's maxValue
  min: Float64Array; // the library's minNonZeroValue
  bc: Uint8Array; // the histogram's bucketCount: decides how a merge copies its max and min
  digits: Uint8Array;
  /** per interval log2 of its own lowest discernible value (its unit, before any re-indexing) */
  unitMagnitude: Uint8Array;
  /** Log: index into `tags`. Base64: line index among this chunk's data lines. */
  tag: Uint32Array;
  tags: string[];
  entLen: Uint32Array;
  ix: Uint16Array | Uint32Array;
  cn: Uint16Array | Uint32Array;
  ixM: Uint16Array | Uint32Array | null;
  maxIdx: number;
  maxIdxM: number;
  dataLines: number;
  jHiccup: boolean;
  /** Data lines this chunk skipped: all of them are counted in skippedCount, the first SKIP_RECORDS are kept. */
  skippedCount?: number;
  skipped?: SkippedLine[];
  /** The first interval of this chunk with a max above zero: what the unit guess needs. */
  firstData: { max: number; col: number } | null;
}

/** Where a chunk's decoding failed: the input, the chunk's first byte, the line in the chunk (1-based; 0 when none), why. */
export interface DecodeFailure {
  source: number;
  start: number;
  line: number;
  reason: string;
}

/** A chunk that does not decode. The load reports it as "<file>, line <n>: <reason>". */
export class DecodeError extends Error {
  constructor(readonly failure: DecodeFailure) {
    super(failure.reason);
    this.name = "DecodeError";
  }
}

export type WorkerReply = { ok: true; result: ChunkResult } | { ok: false; failure: DecodeFailure };
