// Worker entry: answers the main thread's requests for the series this worker holds (host.ts).
/// <reference lib="webworker" />
import { QueryHost } from "./host";
import { transferOf } from "./pool";
import type { ShardMeta } from "./shard";

const host = new QueryHost();
// epoch milliseconds, so the main thread can place the worker's times on its own clock
const epoch = () => performance.timeOrigin + performance.now();

self.onmessage = async (e: MessageEvent<Record<string, unknown> & { id: number; op: string }>) => {
  const m = e.data;
  const recv = epoch();
  let reply: { id: number; value?: unknown; error?: string; t?: [number, number] };
  try {
    let value: unknown;
    if (m.op === "install") {
      host.install(m.metas as ShardMeta[], m.pyramid !== false);
      value = true;
    } else if (m.op === "raw") {
      value = await host.raw(m.gen as number, m.series as number, m.from as number, m.to as number, m.maxCols as number);
    } else if (m.op === "rows") {
      value = host.rows(m.gen as number, m.from as number, m.to as number);
    } else {
      throw new Error(`unknown request ${m.op}`);
    }
    reply = { id: m.id, value, t: [recv, epoch()] };
    self.postMessage(reply, transferOf(reply));
  } catch (err) {
    reply = { id: m.id, error: (err as Error)?.message ?? String(err) };
    self.postMessage(reply);
  }
};
