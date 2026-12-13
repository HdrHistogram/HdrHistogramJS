// The main-thread side of the query workers: installs the shards, routes each series to its worker
// (series % workers), and resolves each request with that worker's reply. Plain postMessage, no
// SharedArrayBuffer, so the page needs no cross-origin isolation.
//
// A failure (a worker's error event, or an error reply) rejects every request in flight and calls
// onFail once: the caller then serves the dataset from the main thread instead.
import type { RawReply, RowsReply, ShardMeta } from "./shard";
import type { Answer } from "./host";

/** The part of a Worker the pool uses (a test passes a fake one). */
export interface WorkerLike {
  postMessage(message: unknown, transfer: Transferable[]): void;
  onmessage: ((e: MessageEvent) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
  terminate(): void;
}

/** Every ArrayBuffer under a message, once each: what postMessage may transfer instead of copy. */
export const transferOf = (value: unknown): Transferable[] => {
  const found = new Set<ArrayBuffer>();
  const walk = (v: unknown, depth: number) => {
    if (depth > 6 || v === null || typeof v !== "object") return;
    if (ArrayBuffer.isView(v)) {
      found.add(v.buffer as ArrayBuffer);
      return;
    }
    if (v instanceof ArrayBuffer) {
      found.add(v);
      return;
    }
    for (const x of Array.isArray(v) ? v : Object.values(v)) walk(x, depth + 1);
  };
  walk(value, 0);
  return [...found];
};

interface Waiting {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  /** dev only (?perf=1): what the request was and when it left, to time its round trip */
  trace?: { op: string; w: number; sent: number; bytes: number };
}

/** The epoch milliseconds now (the workers stamp their times on the same clock). */
const epoch = () => performance.timeOrigin + performance.now();

/** dev only: when window.__qphases is an array (?perf=1), records a query phase in it; a no-op otherwise. */
export const qlog = (rec: Record<string, unknown>): void => {
  const w = globalThis as { __qphases?: Record<string, unknown>[] };
  w.__qphases?.push(rec);
};

export class QueryPool {
  private seq = 0;
  private failed = false;
  private readonly waiting = new Map<number, Waiting>();

  constructor(
    private readonly workers: WorkerLike[],
    /** called once, on the first failure of any worker */
    private readonly onFail: (reason: Error) => void = () => {}
  ) {
    workers.forEach((w, index) => {
      w.onmessage = (e: MessageEvent) => this.onReply(e.data);
      w.onerror = (e: ErrorEvent) => this.fail(new Error(`query worker ${index} failed: ${e.message || "error"}`));
    });
  }

  get size(): number {
    return this.workers.length;
  }

  /** The worker that holds a series. */
  ownerOf(series: number): number {
    return series % this.workers.length;
  }

  /** Installs every shard on its worker. The requests sent after this are handled after the install (a worker answers in order). */
  install(metas: ShardMeta[], pyramid = true): Promise<void> {
    const by = this.workers.map(() => [] as ShardMeta[]);
    for (const m of metas) by[this.ownerOf(m.series)].push(m);
    return Promise.all(by.map((ms, w) => this.call(w, { op: "install", metas: ms, pyramid }))).then(() => undefined);
  }

  /** The raw view of one series; resolves to {stale: true} when a newer request overtook it. */
  raw(gen: number, series: number, from: number, to: number, maxCols: number): Promise<Answer<RawReply>> {
    return this.call(this.ownerOf(series), { op: "raw", gen, series, from, to, maxCols }) as Promise<Answer<RawReply>>;
  }

  /** The intervals of a range from every worker, in file order by the caller; stale when overtaken. */
  async rows(gen: number, from: number, to: number): Promise<Answer<RowsReply[]>> {
    const replies = (await Promise.all(this.workers.map((_, w) => this.call(w, { op: "rows", gen, from, to })))) as Answer<RowsReply[]>[];
    if (replies.some((r) => !Array.isArray(r))) return { stale: true };
    return (replies as RowsReply[][]).flat();
  }

  terminate(): void {
    for (const w of this.workers) w.terminate();
    this.waiting.clear();
  }

  private call(w: number, msg: Record<string, unknown>): Promise<unknown> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      if (this.failed) {
        reject(new Error("query workers have failed"));
        return;
      }
      const trace = (globalThis as { __qphases?: unknown }).__qphases ? { op: String(msg.op), w, sent: epoch(), bytes: 0 } : undefined;
      this.waiting.set(id, { resolve, reject, trace });
      const out = { ...msg, id };
      try {
        const transfer = transferOf(out);
        if (trace) for (const b of transfer) if (b instanceof ArrayBuffer) trace.bytes += b.byteLength;
        this.workers[w].postMessage(out, transfer);
      } catch (e) {
        this.waiting.delete(id);
        this.fail(e as Error);
        reject(e as Error);
      }
    });
  }

  private onReply(data: { id: number; value?: unknown; error?: string; t?: [number, number] }): void {
    const p = this.waiting.get(data.id);
    if (!p) return;
    this.waiting.delete(data.id);
    if (p.trace && data.t) {
      // sent → worker receipt (queue and copy in) → worker done → back on the main thread
      const back = epoch();
      qlog({ phase: "worker", op: p.trace.op, w: p.trace.w, bytes: p.trace.bytes, toWorker: data.t[0] - p.trace.sent, compute: data.t[1] - data.t[0], back: back - data.t[1], total: back - p.trace.sent });
    }
    if (data.error !== undefined) {
      p.reject(new Error(data.error));
      this.fail(new Error(data.error));
    } else p.resolve(data.value);
  }

  /** Rejects everything in flight and tells the owner, once. */
  private fail(reason: Error): void {
    if (this.failed) return;
    this.failed = true;
    for (const p of this.waiting.values()) p.reject(reason);
    this.waiting.clear();
    this.onFail(reason);
  }
}
