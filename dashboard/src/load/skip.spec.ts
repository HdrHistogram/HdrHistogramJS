import { describe, expect, it } from "vitest";
import { base64Of, logText } from "./testing/logs";
import { blobOf, chunkRows, libraryLogRows, load } from "./testing/oracle";
import { ingest, type Decoder } from "./ingest";

const G = { digits: 3, unitMagnitude: 0 };
const NOT_HISTOGRAM = Buffer.from("not a compressed histogram at all").toString("base64");
const PAYLOAD = "corrupt or truncated histogram payload";
const interval = (i: number, digits?: number) => logText([{ values: [5 + i, 50], digits, startSec: i, lengthSec: 1 }], [], false);
const first = (skipped: { first: { line: number; reason: string }[] }) => skipped.first.map((r) => [r.line, r.reason]);

describe("skipped data lines: skipped and counted, the load goes on", () => {
  it("a corrupt payload in the middle of a log is skipped: the other intervals read like the library's", async () => {
    const good = (await interval(0)) + (await interval(2));
    const text = (await interval(0)) + `0.5,1.0,2.0,${NOT_HISTOGRAM}\n` + (await interval(2));
    const { assembled, skipped, results } = await load([{ name: "s.hlog", blob: blobOf(text) }]);
    expect(skipped.total).toBe(1);
    expect(skipped.first).toEqual([{ file: "s.hlog", line: 2, reason: PAYLOAD }]);
    expect(assembled.store.n).toBe(2);
    expect(chunkRows(results, G)).toEqual(await libraryLogRows(good, G));
  });

  it("a truncated payload is skipped, and its line number is the file's line", async () => {
    const payload = await base64Of({ values: [1, 2, 3, 40_000] });
    const text = (await interval(0)) + (await interval(1)) + `0.5,1.0,2.0,${payload.slice(0, payload.length >> 1)}\n`;
    const { skipped } = await load([{ name: "t.hlog", blob: blobOf(text) }]);
    expect(first(skipped)).toEqual([[3, PAYLOAD]]);
  });

  it("a line with the wrong field count is skipped with the reason", async () => {
    const payload = (await base64Of({ values: [1, 2, 3] })).slice(0, 60);
    const text = (await interval(0)) + `0.5,1.0,${payload}\n` + (await interval(1));
    const { skipped, assembled } = await load([{ name: "f.hlog", blob: blobOf(text) }]);
    expect(first(skipped)).toEqual([[2, "expected 4 comma-separated fields after the tag, found 3"]]);
    expect(assembled.store.n).toBe(2);
  });

  it("a non-numeric timestamp, length or max is skipped with the reason", async () => {
    const payload = (await base64Of({ values: [1, 2, 3] })).slice(0, 60);
    const text = (await interval(0)) + `soon,1.0,2.0,${payload}\n0.5,x,2.0,${payload}\n0.5,1.0,max,${payload}\n` + (await interval(1));
    const { skipped, assembled } = await load([{ name: "n.hlog", blob: blobOf(text) }]);
    expect(first(skipped)).toEqual([
      [2, "timestamp is not a number"],
      [3, "interval length is not a number"],
      [4, "interval max is not a number"],
    ]);
    expect(assembled.store.n).toBe(2);
  });

  it("a non-histogram text line is skipped", async () => {
    const text = (await interval(0)) + "hello world\n" + (await interval(1));
    const { skipped } = await load([{ name: "h.hlog", blob: blobOf(text) }]);
    expect(first(skipped)).toEqual([[2, "not a histogram line"]]);
  });

  it("binary garbage lines are skipped while the valid lines still load", async () => {
    let garbage = "";
    for (let i = 0; i < 200; i++) garbage += String.fromCharCode(((i * 97 + 13) % 255) + 1 === 10 ? 11 : ((i * 97 + 13) % 255) + 1);
    const text = (await interval(0)) + garbage + "\n" + (await interval(1));
    const { skipped, assembled } = await load([{ name: "g.bin", blob: blobOf(text) }]);
    expect(skipped.total).toBeGreaterThan(0);
    expect(assembled.store.n).toBe(2);
  });

  it("skipped records are capped at 20 per load, and the total stays exact", async () => {
    const bad = Array.from({ length: 45 }, (_, i) => `hello ${i}\n`).join("");
    const text = bad + (await interval(0));
    const { skipped } = await load([{ name: "many.hlog", blob: blobOf(text) }]);
    expect(skipped.total).toBe(45);
    expect(skipped.first).toHaveLength(20);
    expect(skipped.first[0].line).toBe(1);
    expect(skipped.first[19].line).toBe(20);
  });

  it("when every data line is skipped the load fails and gives the first reason", async () => {
    const text = "hello\nworld\n";
    await expect(load([{ name: "x.hlog", blob: blobOf(text) }])).rejects.toThrow(
      "No histogram could be read: every data line was skipped. The first: x.hlog, line 1: corrupt or truncated histogram payload"
    );
  });

  it("a file with no data lines at all still fails with 'No histogram found in the input'", async () => {
    await expect(load([{ name: "c.hlog", blob: blobOf("# only a comment\n\n") }])).rejects.toThrow("No histogram found in the input");
  });

  it("a corrupt first histogram is skipped and the geometry comes from the first readable line", async () => {
    const good = await interval(0, 2);
    const text = `0.5,1.0,2.0,${NOT_HISTOGRAM}\n` + good + (await interval(1, 2));
    const { tasks, skipped, results } = await load([{ name: "c.hlog", blob: blobOf(text) }]);
    expect(tasks[0].geometry.digits).toBe(2);
    expect(first(skipped)).toEqual([[1, PAYLOAD]]);
    expect(chunkRows(results, tasks[0].geometry)).toEqual(await libraryLogRows(good + (await interval(1, 2)), tasks[0].geometry));
  });

  it("skipped lines in a later chunk carry the file's absolute line number, also in CRLF files", async () => {
    const lines = Array.from({ length: 12 }, (_, i) => (i === 8 ? "hello\r\n" : "")).join("");
    const body = (await logText(Array.from({ length: 12 }, (_, i) => ({ values: [i + 1], startSec: i, lengthSec: 1 })), [], false)).replace(/\n/g, "\r\n");
    const text = body.split("\r\n").map((l, i) => (i === 8 ? "hello" : l)).join("\r\n");
    expect(lines.length).toBeGreaterThan(0);
    const { skipped } = await load([{ name: "crlf.hlog", blob: blobOf(text) }], 120);
    expect(first(skipped)).toEqual([[9, "not a histogram line"]]);
  });

  it("records from several files name their file, in input order", async () => {
    const a = `hello\n${await interval(0)}`;
    const b = `${await interval(1)}world\n`;
    const { skipped } = await load([{ name: "a.hlog", blob: blobOf(a) }, { name: "b.hlog", blob: blobOf(b) }]);
    expect(skipped.first.map((r) => [r.file, r.line])).toEqual([
      ["a.hlog", 1],
      ["b.hlog", 2],
    ]);
  });

  it("an internal error from the decoder still fails the load", async () => {
    const boom: Decoder = async () => {
      throw new Error("boom");
    };
    await expect(ingest([{ name: "e.hlog", blob: blobOf(await interval(0)) }], () => {}, () => true, boom)).rejects.toThrow("boom");
  });
});
