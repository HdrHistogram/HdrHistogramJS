// Worker entry: decodes one chunk off the main thread (the logic is in decode.ts).
/// <reference lib="webworker" />
import { decodeChunk } from "./decode";
import { DecodeError } from "./types";
import type { ChunkTask, WorkerReply } from "./types";

self.onmessage = async (e: MessageEvent<{ index: number; task: ChunkTask }>) => {
  const { index, task } = e.data;
  try {
    const result = await decodeChunk(task);
    const arrays: ArrayBufferView[] = [result.start, result.end, result.total, result.max, result.min, result.bc, result.digits, result.tag, result.entLen, result.ix, result.cn];
    if (result.ixM) arrays.push(result.ixM);
    self.postMessage({ index, reply: { ok: true, result } satisfies WorkerReply }, arrays.map((a) => a.buffer));
  } catch (err) {
    const failure = err instanceof DecodeError ? err.failure : { source: task.source, start: task.start, line: 0, reason: (err as Error)?.message ?? String(err) };
    self.postMessage({ index, reply: { ok: false, failure } satisfies WorkerReply });
  }
};
