// The worker side of the query layer: the shards a worker holds, their pyramids, and the answers.
// Pure (no messages here): query.worker.ts wires it to postMessage, and the spec drives it directly.
// Requests carry a generation: a request older than the newest one this worker has seen is stale,
// and so is one that a newer request overtakes while it runs (it stops at its next checkpoint).
import type { Store } from "../store";
import { buildPyramid } from "../pyramid";
import { STALE } from "../query";
import { answerRaw, answerRows, shardStore, type RawReply, type RowsReply, type ShardMeta } from "./shard";

export type Answer<T> = T | { stale: true };

interface Held {
  st: Store;
  sid: number;
  hasTime: boolean;
  token: object;
}

export class QueryHost {
  private readonly held = new Map<number, Held>();
  private readonly building: Promise<unknown>[] = [];
  private latest = 0;

  /** Takes shards (replacing any with the same series id). Their pyramids are built in the background. */
  install(metas: ShardMeta[], pyramid = true): void {
    for (const m of metas) {
      const st = shardStore(m);
      const token = {};
      this.held.set(m.series, { st, sid: m.series, hasTime: m.hasTime, token });
      const live = () => this.held.get(m.series)?.token === token;
      if (m.hasTime && pyramid) {
        const built = buildPyramid(st, live).catch(() => false);
        this.building.push(built);
        // one query over the middle of the shard once its pyramid is there, answered to nobody: the
        // first real zoom then runs on code the engine has already compiled
        void built.then(() => (live() && st.n > 1 ? this.warm(st) : undefined)).catch(() => undefined);
      }
    }
  }

  private async warm(st: Store): Promise<void> {
    const t0 = st.start[st.order[0]];
    const t1 = st.start[st.order[st.n - 1]];
    await answerRaw(st, true, t0 + (t1 - t0) * 0.3, t0 + (t1 - t0) * 0.55, 240, () => true);
  }

  /** Resolves when every installed shard's pyramid is built (or was superseded). */
  ready(): Promise<void> {
    return Promise.all(this.building).then(() => undefined);
  }

  async raw(gen: number, series: number, from: number, to: number, maxCols: number): Promise<Answer<RawReply>> {
    if (gen < this.latest) return { stale: true };
    this.latest = gen;
    const h = this.held.get(series);
    if (!h) throw new Error(`no shard for series ${series}`);
    try {
      const answer = await answerRaw(h.st, h.hasTime, from, to, maxCols, () => this.latest === gen);
      // a short request never reaches a checkpoint: a newer one may have arrived while it ran
      return this.latest === gen ? answer : { stale: true };
    } catch (e) {
      if ((e as Error).message === STALE) return { stale: true };
      throw e;
    }
  }

  rows(gen: number, from: number, to: number): Answer<RowsReply[]> {
    if (gen < this.latest) return { stale: true };
    this.latest = gen;
    return [...this.held.values()].map((h) => answerRows(h.st, h.hasTime, h.sid, from, to));
  }

  series(): number[] {
    return [...this.held.keys()];
  }
}
