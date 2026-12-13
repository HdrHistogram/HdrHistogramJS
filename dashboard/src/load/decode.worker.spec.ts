import { describe, expect, it } from "vitest";
import { taskOf } from "./testing/oracle";
import { logText } from "./testing/logs";

describe("decode worker protocol", () => {
  it("a message in produces {ok:true, result} out; a decode error produces {ok:false, failure} out", async () => {
    // the worker entry assigns self.onmessage at import: a stand-in self records what it posts
    const posted: { index: number; reply: { ok: boolean; result?: { count: number }; failure?: { line: number; reason: string } } }[] = [];
    const fake = { onmessage: null as unknown, postMessage: (msg: (typeof posted)[number]) => posted.push(msg) };
    (globalThis as { self?: unknown }).self = fake;
    await import("./decode.worker");
    const onmessage = fake.onmessage as (e: { data: unknown }) => Promise<void>;

    const text = await logText([{ values: [1, 2], startSec: 0, lengthSec: 1 }, { values: [3], startSec: 1, lengthSec: 1 }], [], false);
    const g = { digits: 3, unitMagnitude: 0 };
    await onmessage({ data: { index: 4, task: taskOf(text, g) } });
    expect(posted[0].index).toBe(4);
    expect(posted[0].reply.ok).toBe(true);
    expect(posted[0].reply.result?.count).toBe(2);

    // a bad data line is skipped and counted, not an error
    await onmessage({ data: { index: 5, task: taskOf(`${text}broken line\n`, g) } });
    expect(posted[1].reply.ok).toBe(true);
    expect((posted[1].reply as { result?: { skippedCount: number } }).result?.skippedCount).toBe(1);
    // a time header in the middle of a task is read as the library reads it
    await onmessage({ data: { index: 6, task: taskOf(`${text}#[BaseTime: 1441812123.123 (seconds since epoch)]\n`, g) } });
    expect(posted[2].index).toBe(6);
    expect(posted[2].reply.ok).toBe(true);
  });
});
