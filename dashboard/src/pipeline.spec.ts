// The specification of src/pipeline.ts: the page's numbers from a loaded dataset and a selection. The
// rules are the README's ("Units and durations", "The verdict", "Coordinated omission", "Sensitivity
// table") and the owner's decisions, named in the test names. Logs are written by the library's own
// writer, read by openDataset, and every correction is checked against the library's copy
// (testing/core/oracle.ts). golden.spec.ts covers the whole page; this file covers the rules one by one.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { decodeChunk } from "./load/decode";
import { STALE_LOAD, type Decoder } from "./load/ingest";
import type { ChunkResult } from "./load/types";
import { BASE, decodedAll, logText, type Spec } from "./testing/core/logs";
import { addAll, factsOf } from "./testing/core/oracle";
import { niceCeil } from "./data";
import { parseDuration, fmtCount } from "./format";
import { STALE } from "./query";
import { MAX_CORRECTION_COST, Pipeline, aggKeyOf, openDataset, type Agg, type Selection, type View } from "./pipeline";
import { generate } from "../scripts/gen-big.ts";

const noop = () => {};
const alwaysLive = () => true;

/** The page's decoder, in process (golden.spec.ts): each chunk through the same function the worker runs. */
const inProcess: Decoder = async (tasks, total, onProgress, isCurrent) => {
  const out: ChunkResult[] = [];
  let bytes = 0;
  let histograms = 0;
  for (const task of tasks) {
    if (!isCurrent()) throw new Error(STALE_LOAD);
    const r = await decodeChunk(task);
    out.push(r);
    bytes += r.bytes;
    histograms += r.count;
    onProgress({ bytes, total, histograms });
  }
  return out;
};

/** A log file of the specs, as the library writes it. `ratio` is the writer's Interval_Max divisor. */
const file = async (name: string, specs: Spec[], ratio = 1000) => ({ name, text: await logText(specs, ratio) });

/** Opens text files the way the page does: openDataset, then the pipeline over the dataset. */
const open = async (files: { name: string; text: string }[], simulated = false) => {
  const { ds, threshold } = await openDataset(
    files.map((f) => ({ name: f.name, blob: new Blob([f.text]) })),
    simulated,
    noop,
    alwaysLive,
    inProcess
  );
  return { ds, threshold, pipe: new Pipeline(ds, true) };
};

/** One interval at `start` (ms since the epoch), 1 s long. */
const at = (start: number, values: [number, number][], tag?: string): Spec => ({ start, end: start + 1000, values, tag });

/** The page's selection after a load, with the fields a test does not set. */
const selOf = (unit: Selection["unit"], threshold: number, over: Partial<Selection> = {}): Selection => ({
  range: null,
  series: "",
  unit,
  unitConfirmed: false,
  threshold,
  thresholdAuto: false,
  target: 99,
  coMode: "unchecked",
  co: 0,
  ...over,
});

/** The aggregate of a selection and its view (the page calls both; the view reads the aggregate). */
const viewOf = async (pipe: Pipeline, sel: Selection): Promise<{ agg: Agg; v: View }> => {
  const agg = await pipe.compute(sel, alwaysLive);
  const v = pipe.view(sel, 800, agg, { setRange: noop, setSeries: noop });
  if (!v) throw new Error("no view");
  return { agg, v };
};

// --- the rows of the sensitivity table: three intervals on a time axis, values in µs --------------
const ROWS_SPECS: Spec[] = [at(BASE, [[1000, 50]]), at(BASE + 1000, [[5000, 20]]), at(BASE + 2000, [[100, 10]])];

describe("unit: the guess from the log's Interval_Max column", () => {
  // the log's max column is in ms by convention: the guess is the histogram's unit against that column
  const specs = (value: number): Spec[] => [at(BASE, [[value, 3]]), at(BASE + 1000, [[value, 1]]), at(BASE + 2000, [[value, 1]])];

  it("ns: a histogram in ns whose column (ms) is a millionth of its max", async () => {
    const { ds } = await open([await file("ns.hlog", specs(2_000_000), 1e6)]);
    expect(ds.unitGuess).toBe("ns");
  });

  it("µs: the library's default writer ratio (1000)", async () => {
    const { ds } = await open([await file("us.hlog", specs(2000))]);
    expect(ds.unitGuess).toBe("us");
  });

  it("ms: a histogram whose max equals the column", async () => {
    const { ds } = await open([await file("ms.hlog", specs(2), 1)]);
    expect(ds.unitGuess).toBe("ms");
  });

  it("s: a histogram in seconds (its max is a thousandth of the column, in ms)", async () => {
    const { ds } = await open([await file("s.hlog", specs(2), 0.001)]);
    expect(ds.unitGuess).toBe("s");
  });

  it("nothing: a ratio that matches no unit gives no guess (null)", async () => {
    const { ds } = await open([await file("none.hlog", specs(2_000_000), 1e4)]);
    expect(ds.unitGuess).toBeNull();
    expect(ds.unitEvidence).toBeNull();
  });

  it("the evidence names the column, its unit by convention, and the histogram's max with its separators", async () => {
    const { ds } = await open([await file("ev.hlog", specs(2_000_000), 1e6)]);
    // the histogram's max is its bucket's highest equivalent value: 2,000,000 at 3 digits is 2,000,895
    expect(ds.unitEvidence).toBe("the first interval's max is 2 in the log's max column (milliseconds by convention) and 2,000,895 in its histogram");
  });
});

describe("unit: the note on the page (its kind and its block)", () => {
  const US_LOG = [at(BASE, [[2000, 3]]), at(BASE + 1000, [[2000, 1]]), at(BASE + 2000, [[2000, 1]])];
  const UNKNOWN_LOG = [at(BASE, [[2_000_000, 3]]), at(BASE + 1000, [[2_000_000, 1]]), at(BASE + 2000, [[2_000_000, 1]])];

  it("a guess the selection keeps, not confirmed: an info note (no warning) and no block", async () => {
    const { ds, pipe } = await open([await file("g.hlog", US_LOG)]);
    const { v } = await viewOf(pipe, selOf("us", 1000));
    expect(v.unitNote.warn).toBe(false);
    expect(v.unitNote.block).toBeNull();
    expect(v.unitNote.text).toBe(`values read as µs, a guess: ${ds.unitEvidence}. Check "Recorded unit".`);
  });

  it("the unit is confirmed and matches the log: no warning, no block", async () => {
    const { pipe } = await open([await file("c.hlog", US_LOG)]);
    const { v } = await viewOf(pipe, selOf("us", 1000, { unitConfirmed: true }));
    expect(v.unitNote).toEqual({ text: "values read as µs, as you set it.", warn: false, block: null });
  });

  it("unit unknown: a warning and the block, which says nothing in the input gives the unit", async () => {
    const { pipe } = await open([await file("u.hlog", UNKNOWN_LOG, 1e4)]);
    const { v } = await viewOf(pipe, selOf("ns", 1000));
    expect(v.unitNote.warn).toBe(true);
    expect(v.unitNote.block).toBe("Unit of the values unknown: no verdict until you confirm it");
    expect(v.unitNote.text).toBe(
      "Nothing in this input says what unit the values are in. They are read as nanoseconds: if that is wrong, every duration on this page is wrong. Set \"Recorded unit\"."
    );
  });

  it("the selection contradicts the log and is not confirmed: the block names both units", async () => {
    const { pipe } = await open([await file("x.hlog", US_LOG)]);
    const { v } = await viewOf(pipe, selOf("ms", 1000));
    expect(v.unitNote.warn).toBe(true);
    expect(v.unitNote.block).toBe("The chosen unit (ms) contradicts the log (µs): no verdict until you confirm the unit");
    expect(v.unitNote.text).toContain("every duration here is off by a factor of 1,000.");
  });

  it("OWNER DECISION: the selection contradicts the log but the user confirmed it: no block (a verdict is given), and the warning stays", async () => {
    const { ds, pipe } = await open([await file("o.hlog", US_LOG)]);
    const { v } = await viewOf(pipe, selOf("ms", 1000, { unitConfirmed: true }));
    expect(v.unitNote.block).toBeNull();
    expect(v.unitNote.warn).toBe(true);
    expect(v.unitNote.text).toBe(`values read as ms, as you confirmed, although the log points to µs (${ds.unitEvidence}).`);
  });

  it("a jHiccup log: its values are samples (not requests), and jHiccup records in ns (its max column is ms)", async () => {
    const text = readFileSync(new URL("../../test_files/jHiccup-2.0.7S.logV2.hlog", import.meta.url), "utf8");
    const { ds, pipe } = await open([{ name: "jHiccup.hlog", text }]);
    expect(ds.jHiccup).toBe(true);
    expect(ds.unitGuess).toBe("ns");
    const { v } = await viewOf(pipe, selOf("ns", 1000, { coMode: "recorded" }));
    expect(v.noun).toBe("samples");
  });
});

describe("threshold: what autoThreshold picks, and the placeholder", () => {
  it("a file with no typed SLO starts at its own p99 rounded up to 1-2-5 (1,500 becomes 2,000)", async () => {
    const { ds, threshold } = await open([await file("p.hlog", [at(BASE, [[1500, 100]]), at(BASE + 1000, [[1500, 1]]), at(BASE + 2000, [[1500, 1]])])]);
    expect(ds.autoThreshold).toBe(2000);
    expect(threshold).toBe(2000);
    expect(niceCeil(1500)).toBe(2000);
  });

  it("a file whose p99 is a round number keeps it (1,000 stays 1,000)", async () => {
    const { ds } = await open([await file("q.hlog", [at(BASE, [[1000, 100]]), at(BASE + 1000, [[1000, 1]]), at(BASE + 2000, [[1000, 1]])])]);
    expect(ds.autoThreshold).toBe(1000);
  });

  it("a simulated log starts at 100 ms in its guessed unit (µs: 100,000; ms: 100)", async () => {
    const us = await open([await file("sim-us.hlog", [at(BASE, [[2000, 3]]), at(BASE + 1000, [[2000, 1]]), at(BASE + 2000, [[2000, 1]])])], true);
    expect(us.threshold).toBe(100_000);
    const ms = await open([await file("sim-ms.hlog", [at(BASE, [[2, 3]]), at(BASE + 1000, [[2, 1]]), at(BASE + 2000, [[2, 1]])], 1)], true);
    expect(ms.threshold).toBe(100);
  });

  it("sloPlaceholder is true while the threshold is the file's own p99 (thresholdAuto), and false once typed", async () => {
    const { pipe, ds } = await open([await file("ph.hlog", ROWS_SPECS)]);
    const auto = await viewOf(pipe, selOf("us", ds.autoThreshold, { thresholdAuto: true }));
    expect(auto.v.sloPlaceholder).toBe(true);
    const typed = await viewOf(pipe, selOf("us", 2000, { thresholdAuto: false }));
    expect(typed.v.sloPlaceholder).toBe(false);
    expect(typed.v.slo.threshold).toBe(2000);
  });
});

describe("sensitivity rows", () => {
  const CO = 1000; // the typed expected interval, in µs

  it("the rows are at 0.25, 0.5, 1, 2, 4 and 10 times the typed interval, in that order", async () => {
    const { pipe } = await open([await file("rows.hlog", ROWS_SPECS)]);
    const { v } = await viewOf(pipe, selOf("us", 2000, { coMode: "correct", co: CO }));
    expect(v.coSensitivity().map((r) => r.co)).toEqual([250, 500, 1000, 2000, 4000, 10000]);
  });

  it("before fillRows, the typed row is computed and the other computed rows are pending", async () => {
    const { pipe } = await open([await file("pend.hlog", ROWS_SPECS)]);
    const { v } = await viewOf(pipe, selOf("us", 2000, { coMode: "correct", co: CO }));
    const rows = v.coSensitivity();
    expect(rows[2].state).toBeUndefined();
    expect(Number.isNaN(rows[2].share)).toBe(false);
    for (const i of [0, 1, 3, 4, 5]) expect(rows[i].state).toBe("pending");
  });

  it("after fillRows, each row equals the library's corrected copy at that interval (share within the threshold, p99)", async () => {
    const { pipe } = await open([await file("fill.hlog", ROWS_SPECS)]);
    const sel = selOf("us", 2000, { coMode: "correct", co: CO });
    const { agg, v } = await viewOf(pipe, sel);
    await pipe.fillRows(agg, alwaysLive, noop);
    const decoded = await decodedAll(ROWS_SPECS);
    const rows = v.coSensitivity();
    expect(rows.every((r) => r.state === undefined)).toBe(true);
    for (const r of rows) {
      const copy = factsOf(addAll(decoded, 3).copyCorrectedForCoordinatedOmission(r.co), [99]);
      const within = copy.pairs.filter(([value]) => value <= 2000).reduce((n, [, count]) => n + count, 0);
      expect(r.share).toBeCloseTo(within / copy.total, 12);
      expect(r.p99).toBe(copy.pcts[0]);
    }
  });

  it("a row whose cost is over the limit is refused (the others are computed): the 1 ms row of a 1-hour stall", async () => {
    // 10 stalls of 1 hour (in ms) at a 4 ms interval: the 1 ms row would add 36M samples, the others at most 18M
    const specs = [at(BASE, [[1, 1000]]), at(BASE + 1000, [[3_600_000, 10]]), at(BASE + 2000, [[1, 1]])];
    const { pipe } = await open([await file("refuse.hlog", specs)]);
    const { agg, v } = await viewOf(pipe, selOf("ms", 2000, { coMode: "correct", co: 4 }));
    expect(agg.coError).toBe("");
    expect(v.coSensitivity()[0].state).toBe("refused");
    await pipe.fillRows(agg, alwaysLive, noop);
    expect(v.coSensitivity().slice(1).every((r) => r.state === undefined)).toBe(true);
    expect(v.coSensitivity()[0].state).toBe("refused");
  });

  it("fillRows: a selection that is stale from the start delivers no row and keeps none", async () => {
    const { pipe } = await open([await file("stale.hlog", ROWS_SPECS)]);
    const { agg } = await viewOf(pipe, selOf("us", 2000, { coMode: "correct", co: CO }));
    expect(agg.sensPlan).toEqual([250, 500, 2000, 4000, 10000]);
    let delivered = 0;
    await expect(pipe.fillRows(agg, () => false, () => delivered++)).rejects.toThrow(STALE);
    expect(delivered).toBe(0);
    expect(agg.sens.size).toBe(0);
  });

  it("fillRows: a selection that goes stale while a row is computed keeps that row out (the check after the row)", async () => {
    const { pipe } = await open([await file("inflight.hlog", ROWS_SPECS)]);
    const { agg } = await viewOf(pipe, selOf("us", 2000, { coMode: "correct", co: CO }));
    // live() is true for the first check (before the first row), false from then on
    let calls = 0;
    const live = () => calls++ === 0;
    let delivered = 0;
    await expect(pipe.fillRows(agg, live, () => delivered++)).rejects.toThrow(STALE);
    expect(delivered).toBe(0);
    expect(agg.sens.has(250)).toBe(false);
  });

  it("fillRows: a selection that turns stale after a row keeps that row and delivers no further one", async () => {
    const { pipe } = await open([await file("latest.hlog", ROWS_SPECS)]);
    const { agg } = await viewOf(pipe, selOf("us", 2000, { coMode: "correct", co: CO }));
    let stale = false;
    let delivered = 0;
    await expect(
      pipe.fillRows(agg, () => !stale, () => {
        delivered++;
        stale = true;
      })
    ).rejects.toThrow(STALE);
    expect(delivered).toBe(1);
    expect(agg.sens.has(250)).toBe(true);
    expect(agg.sens.has(500)).toBe(false);
  });
});

describe("the cost guard on the typed interval", () => {
  it("an exact cost at the limit (2e7) is allowed; one more sample is refused with the figure", async () => {
    // one value of 4004 (its highest equivalent value 4005) at a 4 ms interval: 1,000 synthetic samples each
    const at2e7 = await open([await file("edge.hlog", [at(BASE, [[4004, 20000]])])]);
    const lib = addAll(await decodedAll([at(BASE, [[4004, 20000]])]), 3).copyCorrectedForCoordinatedOmission(4);
    expect(lib.totalCount - 20000).toBe(MAX_CORRECTION_COST);
    const ok = await viewOf(at2e7.pipe, selOf("us", 1000, { coMode: "correct", co: 4 }));
    expect(ok.agg.coError).toBe("");
    expect(ok.v.co).toBe(4);

    const over = await open([await file("edge2.hlog", [at(BASE, [[4004, 20001]])])]);
    const refused = await viewOf(over.pipe, selOf("us", 1000, { coMode: "correct", co: 4 }));
    expect(refused.agg.coError).toContain(`about ${fmtCount(20_001_000)} synthetic samples`);
    expect(refused.agg.coError).toContain("Showing the data as recorded.");
    expect(refused.v.co).toBe(0);
  });

  it("the suggestion for the generated 21,600-interval log at 2 ms is 5 ms (19.0M samples), not 10 ms", async () => {
    let text = "";
    await generate({ hours: 1, intervalSec: 1, tags: 6, perInterval: 300 }, (c) => {
      text += c;
    });
    const { ds, pipe } = await open([{ name: "medium.hlog", text }], true);
    const unit = ds.unitGuess ?? "us";
    const { agg } = await viewOf(pipe, selOf(unit, 100_000, { coMode: "correct", co: parseDuration("2ms", unit)! }));
    expect(agg.coError).toContain("Try 5 ms or more.");
    expect(agg.co).toBe(0);
  }, 120_000);

  it("a synthetic log refused at 1 ms (36M samples) suggests 2 ms, the smallest 1-2-5 interval within the limit", async () => {
    const specs = [at(BASE, [[1, 1000]]), at(BASE + 1000, [[3_600_000, 10]]), at(BASE + 2000, [[1, 1]])];
    const { pipe } = await open([await file("syn.hlog", specs)]);
    const { agg, v } = await viewOf(pipe, selOf("ms", 2000, { coMode: "correct", co: 1 }));
    expect(agg.coError).toContain("An expected interval of 1 ms is too small");
    expect(agg.coError).toContain("Try 2 ms or more.");
    expect(agg.co).toBe(0);
    expect(v.co).toBe(0);
    // the view stays as recorded: the total is the recorded one, the correction is not in it
    expect(v.all.h.totalCount).toBe(1000 + 10 + 1);
  });
});

describe("selection to compute: the series, the time range and the cache key", () => {
  const TAGGED: Spec[] = [
    at(BASE, [[1000, 4]], "alpha"),
    at(BASE + 1000, [[1000, 4]], "alpha"),
    at(BASE + 2000, [[5000, 1]], "beta"),
  ];

  it("series focus: only that series is in the view, and it is the whole view", async () => {
    const { ds, pipe } = await open([await file("tags.hlog", TAGGED)]);
    expect(ds.series).toEqual(["alpha", "beta"]);
    const { agg, v } = await viewOf(pipe, selOf("us", 2000, { series: "beta" }));
    expect(agg.per.map((s) => s.name)).toEqual(["beta"]);
    expect(v.all.h.totalCount).toBe(1);
  });

  it("the time range is half-open: [from, to) keeps the interval starting at from and drops the one starting at to", async () => {
    const { pipe } = await open([await file("range.hlog", TAGGED)]);
    const second = await viewOf(pipe, selOf("us", 2000, { range: [BASE + 1000, BASE + 2000] }));
    expect(second.v.all.h.totalCount).toBe(4);
    const first = await viewOf(pipe, selOf("us", 2000, { range: [BASE, BASE + 1000] }));
    expect(first.v.all.h.totalCount).toBe(4);
    const last = await viewOf(pipe, selOf("us", 2000, { range: [BASE + 2000, BASE + 3000] }));
    expect(last.v.all.h.totalCount).toBe(1);
  });

  it("a log with no time axis has no time charts, and a time range does not restrict it", async () => {
    const same = [at(BASE, [[1000, 4]]), at(BASE, [[1000, 4]])];
    const { pipe } = await open([await file("flat.hlog", same)]);
    const { v } = await viewOf(pipe, selOf("us", 2000, { range: [BASE, BASE + 1] }));
    expect(v.hasTime).toBe(false);
    expect(v.all.h.totalCount).toBe(8);
  });

  it("aggKeyOf: the range, the series and (with a correction) the interval and the unit each change the key", () => {
    const base = selOf("us", 2000, { coMode: "correct", co: 1000 });
    const keys = [
      aggKeyOf(base),
      aggKeyOf({ ...base, range: [1, 2] }),
      aggKeyOf({ ...base, range: [1, 3] }),
      aggKeyOf({ ...base, series: "alpha" }),
      aggKeyOf({ ...base, co: 2000 }),
      aggKeyOf({ ...base, unit: "ms", co: 1000 }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("aggKeyOf: the threshold, the target, the unit confirmation and the uncorrected expected interval do not change it", () => {
    const base = selOf("us", 2000, { coMode: "correct", co: 1000 });
    expect(aggKeyOf({ ...base, threshold: 5000 })).toBe(aggKeyOf(base));
    expect(aggKeyOf({ ...base, target: 90 })).toBe(aggKeyOf(base));
    expect(aggKeyOf({ ...base, unitConfirmed: true })).toBe(aggKeyOf(base));
    const off = selOf("us", 2000, { coMode: "unchecked", co: 5 });
    expect(aggKeyOf(off)).toBe(aggKeyOf(selOf("us", 2000, { coMode: "recorded", co: 0 })));
  });
});

describe("the typed expected interval (reachability of a fractional interval)", () => {
  it("a fraction of the log's unit is typed and parsed in raw units: 0.5us on a µs log is 0.5, and 100ns on a µs log is 0.1", () => {
    expect(parseDuration("0.5us", "us")).toBe(0.5);
    expect(parseDuration("100ns", "us")).toBe(0.1);
    expect(parseDuration("250us", "ms")).toBe(0.25);
  });
});

describe("openDataset", () => {
  it("the skipped lines are carried through: the exact count and the first records, with their file and line", async () => {
    const text = (await file("s.hlog", [at(BASE, [[1000, 2]]), at(BASE + 1000, [[1000, 2]]), at(BASE + 2000, [[1000, 2]])])).text + "not a histogram\nalso bad\n";
    const lines = text.split("\n");
    const { ds } = await open([{ name: "s.hlog", text }]);
    expect(ds.skipped.total).toBe(2);
    expect(ds.skipped.first).toEqual([
      { file: "s.hlog", line: lines.indexOf("not a histogram") + 1, reason: expect.any(String) },
      { file: "s.hlog", line: lines.indexOf("also bad") + 1, reason: expect.any(String) },
    ]);
  });

  it("several files are one dataset: each file's series carries its name when it is tagged", async () => {
    const a = await file("a.hlog", [at(BASE, [[1000, 2]], "alpha"), at(BASE + 1000, [[1000, 2]], "alpha"), at(BASE + 2000, [[1000, 2]], "alpha")]);
    const b = await file("b.hlog", [at(BASE, [[2000, 2]], "alpha"), at(BASE + 1000, [[2000, 2]], "alpha"), at(BASE + 2000, [[2000, 2]], "alpha")]);
    const { ds } = await open([a, b]);
    expect(ds.files).toEqual(["a.hlog", "b.hlog"]);
    expect(ds.series).toEqual(["a.hlog · alpha", "b.hlog · alpha"]);
  });

  it("the simulated flag is passed through, and false for a file", async () => {
    const specs = [at(BASE, [[1000, 2]]), at(BASE + 1000, [[1000, 2]]), at(BASE + 2000, [[1000, 2]])];
    expect((await open([await file("sim.hlog", specs)], true)).ds.simulated).toBe(true);
    expect((await open([await file("real.hlog", specs)])).ds.simulated).toBe(false);
  });
});
