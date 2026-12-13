// the load path. Files are split into line-aligned byte ranges; a pool of workers
// reads and decodes them in parallel straight from the File (no whole-file string on the main
// thread), and the results are joined in input order by store.assemble.
import { HistogramLogReader, decodeFromCompressedBase64 } from "hdr-histogram-js";
import type { JsHistogram } from "hdr-histogram-js";
import { assemble } from "../store";
import type { Assembled, Part } from "../store";
import { DecodeError, SKIP_RECORDS } from "./types";
import type { ChunkResult, ChunkTask, DecodeFailure, Geometry, Skipped, TimeState, WorkerReply } from "./types";
import { problemOf } from "./decode";
import { clockAt } from "./clock";

export interface Source {
  name: string;
  blob: Blob;
}
/** What ingest returns: the decoded store, and what it skipped. */
interface IngestResult {
  assembled: Assembled;
  skipped: Skipped;
}
export interface Progress {
  bytes: number;
  total: number;
  histograms: number;
}

export const STALE_LOAD = "stale load";
const HEAD_BYTES = 256 * 1024;
const CHUNK_BYTES = 2 * 1024 * 1024;
const WINDOW = 64 * 1024;

/** How far the probe reads, looking for a readable histogram (a file that starts with garbage). */
const PROBE_BYTES = 4 * 1024 * 1024;

/** The bucket layout of one data line's histogram, or null when the line does not decode. */
const geometryOfLine = async (line: string, mode: "log" | "base64"): Promise<Geometry | null> => {
  if (mode === "log" && problemOf(line)) return null;
  try {
    const h = (
      mode === "log" ? await new HistogramLogReader(line, 64).nextIntervalHistogram() : await decodeFromCompressedBase64(line, 64)
    ) as JsHistogram | null;
    return h ? { digits: h.numberOfSignificantValueDigits, unitMagnitude: h.unitMagnitude } : null;
  } catch {
    return null;
  }
};

/**
 * The file's mode, and its geometry from its first readable histogram. Reads doubling heads: a data
 * line longer than a head is read whole, and a head with no readable histogram is read further, up
 * to PROBE_BYTES.
 */
const probeOf = async (blob: Blob): Promise<{ mode: "log" | "base64"; geometry: Geometry | null }> => {
  for (let bytes = HEAD_BYTES; ; bytes *= 2) {
    const cut = bytes < blob.size;
    const lines = (await blob.slice(0, bytes).text()).split(/\r\n|\r|\n/);
    // when the head cuts the file, its last line is incomplete
    const complete = cut ? lines.slice(0, -1) : lines;
    const data: string[] = [];
    for (const l of complete) {
      const t = l.trim();
      if (t && !t.startsWith("#") && !t.startsWith('"')) data.push(t);
    }
    // a data line with a comma is a log interval; base64 lines never contain one
    const mode = data.length === 0 || data.some((t) => t.includes(",")) ? "log" : "base64";
    for (const t of data) {
      const geometry = await geometryOfLine(t, mode);
      if (geometry) return { mode, geometry };
    }
    if (!cut || bytes * 2 > PROBE_BYTES) return { mode, geometry: null };
  }
};

/** Where a chunk boundary really falls: the first line start at or after `at`. */
const lineStart = async (blob: Blob, at: number): Promise<number> => {
  if (at <= 0) return 0;
  if (at >= blob.size) return blob.size;
  for (let from = at - 1; from < blob.size; ) {
    const bytes = new Uint8Array(await blob.slice(from, from + WINDOW).arrayBuffer());
    const k = bytes.indexOf(10);
    if (k >= 0) return from + k + 1;
    from += bytes.length;
  }
  return blob.size;
};

/**
 * Chunks of every input. The dataset's layout: the widest precision of its files (as it always
 * was), with the lowest value of the first file. A file recorded in another layout is converted
 * to it, bucket by bucket, in its worker.
 */
const tasksOf = async (sources: Source[], chunkBytes: number) => {
  const plans: { s: number; mode: "log" | "base64"; starts: number[]; clocks: TimeState[] }[] = [];
  const geometries: Geometry[] = [];
  for (const [s, src] of sources.entries()) {
    const head = await probeOf(src.blob);
    if (head.geometry) geometries.push(head.geometry);
    const mode = head.mode;
    const size = src.blob.size;
    const count = Math.max(1, Math.ceil(size / chunkBytes));
    const starts: number[] = [];
    for (let k = 0; k <= count; k++) starts.push(await lineStart(src.blob, Math.floor((k * size) / count)));
    // a log in several chunks starts each chunk from the time state the lines before it left
    const clocks = mode === "log" && count > 1 ? await clockAt(src.blob, starts.slice(0, count)) : [];
    plans.push({ s, mode, starts, clocks });
  }
  const geometry: Geometry = geometries.length
    // the finest of the files: a coarser file's values are re-indexed into it, never a finer file's into a coarse one
    ? { digits: Math.max(...geometries.map((g) => g.digits)), unitMagnitude: Math.min(...geometries.map((g) => g.unitMagnitude)) }
    : { digits: 3, unitMagnitude: 0 };
  const tasks: ChunkTask[] = [];
  const source: number[] = [];
  for (const plan of plans) {
    const count = plan.starts.length - 1;
    const bounds = [...Array(count).keys()].filter((k) => plan.starts[k + 1] > plan.starts[k]);
    for (const k of bounds) {
      const src = sources[plan.s];
      const clock = plan.clocks[k] ?? { start: Number.NaN, base: Number.NaN };
      tasks.push({ source: plan.s, file: src.blob, start: plan.starts[k], end: plan.starts[k + 1], clock, mode: plan.mode, geometry });
      source.push(plan.s);
    }
  }
  return { tasks, source, geometry, modes: plans.map((p) => p.mode) };
};

const poolSize = () => Math.min(8, Math.max(2, (navigator.hardwareConcurrency || 4) - 2));

/** Decodes every chunk on a pool of workers. Calls isCurrent() on each reply: a stale load stops. */
const decodeAll = (tasks: ChunkTask[], total: number, onProgress: (p: Progress) => void, isCurrent: () => boolean) =>
  new Promise<ChunkResult[]>((resolve, reject) => {
    const results: ChunkResult[] = new Array(tasks.length);
    const workers: Worker[] = [];
    let next = 0;
    let done = 0;
    let bytes = 0;
    let histograms = 0;
    let settled = false;
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      for (const w of workers) w.terminate();
      if (err) reject(err);
      else resolve(results);
    };
    const send = (w: Worker) => {
      if (next < tasks.length) w.postMessage({ index: next, task: tasks[next++] });
    };
    for (let k = 0; k < Math.min(poolSize(), tasks.length); k++) {
      const w = new Worker(new URL("./decode.worker.ts", import.meta.url), { type: "module" });
      workers.push(w);
      w.onmessage = (e: MessageEvent<{ index: number; reply: WorkerReply }>) => {
        if (settled) return;
        if (!isCurrent()) return finish(new Error(STALE_LOAD));
        const { index, reply } = e.data;
        if (!reply.ok) return finish(new DecodeError(reply.failure));
        results[index] = reply.result;
        done++;
        bytes += reply.result.bytes;
        histograms += reply.result.count;
        onProgress({ bytes, total, histograms });
        if (done === tasks.length) return finish(null);
        send(w);
      };
      w.onerror = (e) => finish(new Error(e.message || "decode worker failed"));
    }
    for (const w of workers) send(w);
  });

/** Decodes the chunk tasks; calls onProgress as bytes complete, and stops when isCurrent() turns false. */
export type Decoder = (tasks: ChunkTask[], total: number, onProgress: (p: Progress) => void, isCurrent: () => boolean) => Promise<ChunkResult[]>;

/**
 * Counts the line breaks of a blob before a byte offset (CRLF counts once). Calls must ask for
 * ascending offsets: the count goes on from the last one.
 */
const lineCounter = (blob: Blob) => {
  let pos = 0;
  let n = 0;
  let prev = 0;
  return async (end: number): Promise<number> => {
    while (pos < end) {
      const to = Math.min(end, pos + WINDOW);
      const bytes = new Uint8Array(await blob.slice(pos, to).arrayBuffer());
      for (const b of bytes) {
        if (b === 13 || (b === 10 && prev !== 13)) n++;
        prev = b;
      }
      pos = to;
    }
    return n;
  };
};

/** "<file>, line <n>: <reason>": the line number counts the whole file, not the chunk. */
const explain = async (f: DecodeFailure, sources: Source[]): Promise<string> => {
  const src = sources[f.source];
  if (!f.line) return `${src.name}: ${f.reason}`;
  return `${src.name}, line ${(await lineCounter(src.blob)(f.start)) + f.line}: ${f.reason}`;
};

/**
 * The skipped lines of a load: the exact total, and the first records, in input order, with the
 * file's own line numbers. Results and tasks line up by index.
 */
const skippedOf = async (results: ChunkResult[], tasks: ChunkTask[], sources: Source[]): Promise<Skipped> => {
  const out: Skipped = { total: 0, first: [] };
  const counters = sources.map((src) => lineCounter(src.blob));
  for (let k = 0; k < results.length; k++) {
    const r = results[k];
    out.total += r.skippedCount ?? 0;
    if (!r.skipped?.length || out.first.length >= SKIP_RECORDS) continue;
    const skippedHere = r.skipped;
    const t = tasks[k];
    const before = await counters[t.source](t.start);
    for (const rec of skippedHere) {
      if (out.first.length < SKIP_RECORDS) out.first.push({ file: sources[t.source].name, line: before + rec.line, reason: rec.reason });
    }
  }
  return out;
};

/**
 * Reads and decodes the inputs. Throws the same messages the page has always shown. The decoder
 * defaults to the worker pool; node tests pass an in-process one (see golden.spec.ts).
 */
export const ingest = async (
  sources: Source[],
  onProgress: (p: Progress) => void,
  isCurrent: () => boolean,
  decode: Decoder = decodeAll,
  chunkBytes = CHUNK_BYTES
): Promise<IngestResult> => {
  try {
    return await readAll(sources, onProgress, isCurrent, decode, chunkBytes);
  } catch (e) {
    if (e instanceof DecodeError) throw new Error(await explain(e.failure, sources));
    throw e;
  }
};

const readAll = async (
  sources: Source[],
  onProgress: (p: Progress) => void,
  isCurrent: () => boolean,
  decode: Decoder,
  chunkBytes: number
): Promise<IngestResult> => {
  const { tasks, source, geometry, modes } = await tasksOf(sources, chunkBytes);
  if (!isCurrent()) throw new Error(STALE_LOAD);
  const total = sources.reduce((s, src) => s + src.blob.size, 0);
  // nothing to decode (every file is empty): no worker is started, and the load has no histograms
  const results = tasks.length ? await decode(tasks, total, onProgress, isCurrent) : [];
  // a load cancelled while its last chunks were decoding delivers nothing
  if (!isCurrent()) throw new Error(STALE_LOAD);
  const parts: Part[] = sources.map((src, s) => ({
    name: src.name,
    mode: modes[s],
    chunks: results.filter((_, k) => source[k] === s),
  }));
  const skipped = await skippedOf(results, tasks, sources);
  const assembled = assemble(parts, geometry);
  if (assembled.store.n === 0) {
    if (skipped.total > 0) {
      const f = skipped.first[0];
      throw new Error(`No histogram could be read: every data line was skipped. The first: ${f.file}, line ${f.line}: ${f.reason}`);
    }
    throw new Error("No histogram found in the input");
  }
  return { assembled, skipped };
};
