// The pool over a fake worker: every message is cloned with its buffers moved (so a buffer the main
// thread still reads after a send throws here), and each reply is delivered asynchronously, as a
// real worker's would be. The worker side is query.worker.ts's logic (QueryHost), unchanged.
import { describe, expect, it } from "vitest";
import { rawSeries, type Env, type SeriesView } from "../series";
import { scratchOf } from "../query";
import { BASE, loadLogs, type Spec } from "../testing/core/logs";
import { pairsOfHist } from "../testing/core/oracle";
import { rng } from "../testing/core/prng";
import { randomFiles } from "../testing/core/random";
import { partitionStore, viewOfReply, allFromWorkers, type RowsReply } from "./shard";
import { QueryHost } from "./host";
import { QueryPool, transferOf, type WorkerLike } from "./pool";
import type { Store } from "../store";

/** A worker in this thread: messages are cloned with their buffers moved, and replies come back a macrotask later. */
class FakeWorker implements WorkerLike {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  private readonly host = new QueryHost();
  postMessage(message: unknown, transfer: Transferable[]): void {
    const m = structuredClone(message, { transfer }) as { id: number; op: string; [k: string]: unknown };
    setTimeout(() => void this.handle(m), 0);
  }
  terminate(): void {}
  private async handle(m: { id: number; op: string; [k: string]: unknown }) {
    let value: unknown;
    try {
      if (m.op === "install") {
        this.host.install(m.metas as never);
        value = true;
      } else if (m.op === "raw") {
        value = await this.host.raw(m.gen as number, m.series as number, m.from as number, m.to as number, m.maxCols as number);
      } else {
        value = this.host.rows(m.gen as number, m.from as number, m.to as number);
      }
    } catch (e) {
      this.onmessage?.({ data: { id: m.id, error: (e as Error).message } } as MessageEvent);
      return;
    }
    const reply = { id: m.id, value };
    const out = structuredClone(reply, { transfer: transferOf(reply) });
    this.onmessage?.({ data: out } as MessageEvent);
  }
}

const plainView = (v: SeriesView) => ({
  bins: [...v.bins],
  cols: v.cols.map((c) => ({ t0: c.t0, t1: c.t1, count: c.count, p: c.p, max: c.max, bins: [...c.bins], hPairs: pairsOfHist(c.h) })),
  h: { total: v.h.totalCount, max: v.h.maxValue, min: v.h.minNonZeroValue, pairs: pairsOfHist(v.h) },
});

const envOf = (st: Store, hasTime: boolean): Env => ({ store: st, scratch: scratchOf(st), ctx: { live: () => true }, digits: st.geometry.digits, hasTime });

const datasetOf = async (seed: number, tags: number) => {
  const files = randomFiles(rng(seed), { files: 2, intervals: 120, tags, mixPrecision: true, mixUnit: true }).map((f) => ({ name: f.name, specs: f.specs as Spec[] }));
  return (await loadLogs(files)).store;
};

describe("the pool, over a fake worker", () => {
  it("routes every series to its worker, and answers equal the main thread's, with pyramids built", async () => {
    const st = await datasetOf(3, 5);
    const hasTime = new Set(st.start).size >= 3;
    const pool = new QueryPool([new FakeWorker(), new FakeWorker()]);
    await pool.install(partitionStore(st, hasTime));
    expect(pool.ownerOf(0)).toBe(0);
    expect(pool.ownerOf(3)).toBe(1);
    const S = st.seriesNames.length;
    const parts: SeriesView[] = [];
    for (let s = 0; s < S; s++) {
      const r = await pool.raw(1, s, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, 240);
      if ("stale" in r) throw new Error("stale");
      const view = viewOfReply(st, "n", "c", r);
      parts.push(view);
      const main = await rawSeries("n", "c", { series: s, from: Number.NEGATIVE_INFINITY, to: Number.POSITIVE_INFINITY }, envOf(st, hasTime), 240);
      expect(plainView(view)).toEqual(plainView(main));
    }
    const rows = await pool.rows(1, BASE + 2000, BASE + 9000);
    if ("stale" in rows) throw new Error("stale rows");
    const all = await allFromWorkers(st, hasTime, "All series", "", { from: BASE + 2000, to: BASE + 9000 }, 240, parts, async () => rows as RowsReply[]);
    const main = await rawSeries("All series", "", { series: -1, from: BASE + 2000, to: BASE + 9000 }, envOf(st, hasTime), 240);
    expect(plainView(all)).toEqual(plainView(main));
    pool.terminate();
  });

  it("a request overtaken by a newer generation resolves stale", async () => {
    const st = await datasetOf(4, 1);
    const pool = new QueryPool([new FakeWorker()]);
    await pool.install(partitionStore(st, true));
    // the newer generation reaches the worker first: the older request that arrives after it is stale
    const fresh = pool.raw(2, 0, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, 240);
    const old = pool.raw(1, 0, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, 240);
    expect(await old).toEqual({ stale: true });
    expect("stale" in (await fresh)).toBe(false);
    pool.terminate();
  });

  it("a worker that cannot take a message fails the pool once: install rejects and onFail runs", async () => {
    const st = await datasetOf(6, 2);
    let fails = 0;
    const broken: WorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage() {
        throw new Error("DataCloneError (simulated)");
      },
      terminate() {},
    };
    const pool = new QueryPool([broken], () => fails++);
    await expect(pool.install(partitionStore(st, true))).rejects.toThrow();
    expect(fails).toBe(1);
    await expect(pool.raw(1, 0, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, 240)).rejects.toThrow();
    expect(fails).toBe(1);
  });

  it("a worker error event rejects the requests in flight and fails the pool", async () => {
    const st = await datasetOf(8, 2);
    const silent: WorkerLike & { fire?: () => void } = {
      onmessage: null,
      onerror: null,
      postMessage() {
        // never answers: the error event below is what reaches the pool
        setTimeout(() => this.onerror?.({ message: "boom" } as ErrorEvent), 0);
      },
      terminate() {},
    };
    let reason = "";
    const pool = new QueryPool([silent], (e) => (reason = e.message));
    const pending = pool.raw(1, 0, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, 240);
    await expect(pending).rejects.toThrow(/boom/);
    expect(reason).toMatch(/boom/);
    void st;
  });

  it("an error reply fails the pool; a healthy pool never calls onFail", async () => {
    const st = await datasetOf(9, 1);
    const worker = new FakeWorker();
    let fails = 0;
    const pool = new QueryPool([worker], () => fails++);
    await pool.install(partitionStore(st, true));
    const r = await pool.raw(1, 5, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, 240).catch((e: Error) => e);
    expect(r).toBeInstanceOf(Error);
    expect(fails).toBe(1);
  });

  it("a healthy pool never calls onFail", async () => {
    const st = await datasetOf(10, 2);
    let fails = 0;
    const pool = new QueryPool([new FakeWorker(), new FakeWorker()], () => fails++);
    await pool.install(partitionStore(st, true));
    await pool.raw(1, 1, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, 240);
    expect(fails).toBe(0);
    pool.terminate();
  });

  it("releasing the source segments while sharding gives the same shards and empties the store", async () => {
    const st = await datasetOf(11, 3);
    const hasTime = new Set(st.start).size >= 3;
    const kept = partitionStore(st, hasTime);
    const segsBefore = st.segs.length;
    const released = partitionStore(st, hasTime, true);
    expect(st.segs.every((s) => s.ix.length === 0)).toBe(true);
    expect(segsBefore).toBeGreaterThan(0);
    expect(released.map((m) => [...m.cn])).toEqual(kept.map((m) => [...m.cn]));
    expect(released.map((m) => [...m.gi])).toEqual(kept.map((m) => [...m.gi]));
  });

  it("transferOf lists each buffer once", () => {
    const a = new Float64Array(4);
    const b = new Uint16Array(4);
    expect(transferOf({ x: a, y: [b, a] })).toHaveLength(2);
  });
});
