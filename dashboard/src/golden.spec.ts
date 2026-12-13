// The golden test: the numbers and the verdict of the dashboard, from the real pipeline (ingest ->
// store -> query -> pipeline -> view-model), in node, with no browser and no worker.
//
// The expectations are fixtures/golden-baseline.json: captured on the ORIGINAL code, before the
// refactors, and never regenerated from the current code. The comparison is golden-compare.js's:
// whitespace and "|" separators are ignored, table rows must appear in order, worst rows by
// inclusion. The fields are the ones the browser check reads: label, hero, status, KPIs, check
// titles, the sensitivity table, the side-by-side table, the worst intervals and the cost guard.
//
// Each entry is the page's own state at the moment the baseline was captured (golden-capture.js):
//  - the sample: 3 tags, 10 min, simulated, threshold 100 ms; "sampleCo5ms" corrects at 5 ms;
//  - the zoom windows are the ones the drag selected, whole intervals: 10:03:00-10:05:30 on the
//    sample and 01:24:00-01:36:00 on the medium file (the time labels are CET clock times);
//  - jHiccup and the tagged log are read as the page reads them (no SLO, so the threshold is the
//    file's own p99);
//  - the medium file is generated in memory by scripts/gen-big.ts with the options that made
//    big/medium-services.hlog (1 h at 1 s, 6 tags, 300 values per histogram: 21,600 histograms).
//
// TZ is pinned by vite.config.ts (Europe/Paris). The canary below fails first if it is not.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fmtClock, parseDuration } from "./format";
import { countWithin, type Dataset } from "./data";
import { MAX_CORRECTION_COST, Pipeline, type Selection, type View } from "./pipeline";
import { openDataset } from "./pipeline";
import { buildPyramid } from "./pyramid";
import { decodeChunk } from "./load/decode";
import { STALE_LOAD, type Decoder } from "./load/ingest";
import type { ChunkResult } from "./load/types";
import { dashboardModel, type DashboardModel } from "./viewmodel";
import { SAMPLE_NAME, buildSampleLog } from "./sample";
import { generate } from "../scripts/gen-big.ts";

/** The main column of a 1440 px window, measured in the browser (the .view column's clientWidth). Only the strip and the stacked cards depend on it: >= 1150 px. */
const W = 1392;
const alwaysLive = () => true;
const noop = () => {};

const baseline: Record<string, unknown> = JSON.parse(
  readFileSync(new URL("./fixtures/golden-baseline.json", import.meta.url), "utf8")
).golden;

// The three entries of the medium file at 5 ms (mediumCo5ms, mediumCo5msSens, mediumCoError) were RE-BASED on
// 2026-12-12 by the owner's decision: the cost guard counts the exact synthetic samples, so 5 ms is now
// corrected instead of refused. They are checked against fixtures/golden-exact-cost.json (whose numbers
// come from the library: see its note); golden-baseline.json itself is not changed.
const exact: {
  golden: Record<string, unknown> & { mediumCo5ms: Record<string, unknown>; mediumCo5msSens: string[]; mediumCoError: string; mediumCo2msError: string };
  library: {
    exactCost: Record<string, number>;
    exactCostAtSensitivity: Record<string, number>;
    All: { recorded: Facts; corrected: Facts };
    series: Record<string, { corrected: Facts; recorded: Facts }>;
    sensitivity: Record<string, Facts>;
  };
} = JSON.parse(readFileSync(new URL("./fixtures/golden-exact-cost.json", import.meta.url), "utf8"));
interface Facts {
  total: number;
  max: number;
  min: number;
  pcts: number[];
  share: number;
}
const REBASED = new Set(["mediumCo5ms", "mediumCoError"]);

/** golden-compare.js's normalisation: whitespace and the "|" separators are not compared. */
const ws = (s: unknown) => String(s).replace(/[\s|]+/g, "");

interface Loaded {
  ds: Dataset;
  pipe: Pipeline;
  threshold: number;
  simulated: boolean;
}

/**
 * The page decodes chunks in a worker pool (load/ingest.ts); here each chunk is decoded in this
 * process by the same function the worker runs (load/decode.ts), in the same order.
 */
const inProcess: Decoder = async (tasks, total, onProgress, isCurrent) => {
  const results: ChunkResult[] = [];
  let bytes = 0;
  let histograms = 0;
  for (const task of tasks) {
    if (!isCurrent()) throw new Error(STALE_LOAD);
    const r = await decodeChunk(task);
    results.push(r);
    bytes += r.bytes;
    histograms += r.count;
    onProgress({ bytes, total, histograms });
  }
  return results;
};

/** Loads a file the way the page does: the same ingest, then the pyramid is built after load. */
const load = async (name: string, blob: Blob, simulated: boolean): Promise<Loaded> => {
  const { ds, threshold } = await openDataset([{ name, blob }], simulated, noop, alwaysLive, inProcess);
  if (ds.hasTime) await buildPyramid(ds.store, alwaysLive);
  return { ds, pipe: new Pipeline(ds, true), threshold, simulated };
};

/** The page's state after a load (main.ts load()): unit guessed, no correction, whole file. */
const initialSelection = (l: Loaded): Selection => ({
  range: null,
  series: "",
  unit: l.ds.unitGuess ?? "ns",
  unitConfirmed: false,
  threshold: l.threshold,
  thresholdAuto: !l.simulated,
  target: 99,
  coMode: l.ds.jHiccup ? "recorded" : "unchecked",
  co: 0,
});

/** A drag from fraction f0 to f1 of the whole file (the chart maps pixels to time linearly). */
const zoomed = (l: Loaded, f0: number, f1: number): [number, number] => {
  const [s0, s1] = l.ds.span;
  const span = s1 - s0;
  return [s0 + Math.round(f0 * span), s0 + Math.round(f1 * span)];
};

interface Run {
  m: DashboardModel;
  error: string;
  /** the view, for the sensitivity table's raw numbers */
  v: View;
}

/** One state of the page: the numbers, then the sensitivity rows filled in, then the view. */
const run = async (l: Loaded, sel: Selection): Promise<Run> => {
  const agg = await l.pipe.compute(sel, alwaysLive);
  await l.pipe.fillRows(agg, alwaysLive, noop);
  const v = l.pipe.view(sel, W, agg, { setRange: noop, setSeries: noop });
  if (!v) throw new Error("no view for this selection");
  return { m: dashboardModel(v), error: agg.coError, v };
};

/** What golden-capture.js reads from the page, built from the view-model's strings. */
interface Captured {
  label: string;
  hero: string;
  status: string;
  kpis: string[];
  checks: string[];
  error: string;
  /** every table row in page order: sensitivity, side by side, worst intervals */
  rows: string[][];
  worst: string[][];
  sens: string[][];
}

const capture = (r: Run): Captured => {
  const { m } = r;
  // a sensitivity row is [expected, within, p99], or [expected, what is missing] when it has no numbers
  const sensRows = (m.sensitivity?.rows ?? []).map((s) => (s.stateText !== null ? [s.expected, s.stateText] : [s.expected, s.within ?? "", s.p99 ?? ""]));
  const compareRows = m.compare.rows.map((r2) => {
    const name = `${r2.status ? r2.status.glyph : ""}${r2.name}${r2.drill ? "›" : ""}`;
    return [
      name,
      r2.count,
      ...r2.pcts.map((c) => `${c.main}${c.recorded ?? ""}`),
      r2.max,
      `${r2.within.main}${r2.within.recorded ?? ""}`,
    ];
  });
  return {
    label: m.hero.label,
    hero: m.hero.figure,
    status: `${m.hero.status.icon}${m.hero.status.label}`,
    kpis: m.kpis.map((k) => `${k.label}${k.value}`),
    checks: m.checks.map((c) => c.title),
    error: r.error,
    rows: [...sensRows, ...compareRows],
    worst: m.worst.rows,
    sens: sensRows,
  };
};

/** The golden-compare.js rules, applied to one entry. Returns the differing fields. */
const diffs = (b: Record<string, unknown>, c: Captured): string[] => {
  const out: string[] = [];
  for (const f of ["label", "hero", "status"] as const) {
    if (b[f] === undefined) continue;
    if (ws(b[f]) !== ws(c[f])) out.push(f);
  }
  if (b.kpis !== undefined && (b.kpis as string[]).map(ws).join("|") !== c.kpis.map(ws).join("|")) out.push("kpis");
  if (b.checks !== undefined && (b.checks as string[]).map(ws).join("|") !== c.checks.map(ws).join("|")) out.push("checks");
  if (b.table !== undefined) {
    // the baseline's table rows must appear, in order, among ours (cells of every table, page order)
    const got = c.rows.map((r) => ws(r.join(" | ")));
    let at = 0;
    for (const row of b.table as string[]) {
      const want = ws(row);
      const found = got.findIndex((r, i) => i >= at && r === want);
      if (found < 0) {
        out.push(`table row: ${row}`);
        break;
      }
      at = found + 1;
    }
  }
  if (b.worst !== undefined) {
    const got = c.worst.map((r) => ws(r.join(" | ")));
    for (const row of b.worst as string[]) if (!got.includes(ws(row))) out.push(`worst row: ${row}`);
  }
  return out;
};

describe("canary", () => {
  it("the page's clock is Europe/Paris (the baseline was captured at UTC+1)", () => {
    expect(fmtClock(Date.UTC(2026, 11, 12, 9, 0, 0))).toBe("10:00:00");
  });
});

describe("golden baseline (node, no browser, no worker)", () => {
  const runs: Record<string, Run> = {};
  let sampleLoaded: Loaded;
  let jHiccupLoaded: Loaded;
  let taggedLoaded: Loaded;
  let mediumLoaded: Loaded;

  it("loads the five inputs, and runs every state of the baseline", { timeout: 180_000 }, async () => {
    // built-in simulated sample
    sampleLoaded = await load(SAMPLE_NAME, new Blob([await buildSampleLog()]), true);
    const sSel = initialSelection(sampleLoaded);
    runs.sample = await run(sampleLoaded, sSel);
    const co5 = { ...sSel, coMode: "correct" as const, co: parseDuration("5ms", sSel.unit)! };
    runs.sampleCo5ms = await run(sampleLoaded, co5);
    runs.sampleZoom = await run(sampleLoaded, { ...sSel, range: zoomed(sampleLoaded, 0.3, 0.55) });

    // test_files
    jHiccupLoaded = await load("jHiccup-2.0.7S.logV2.hlog", new Blob([readFileSync(new URL("../../test_files/jHiccup-2.0.7S.logV2.hlog", import.meta.url), "utf8")]), false);
    runs.jHiccup = await run(jHiccupLoaded, initialSelection(jHiccupLoaded));
    taggedLoaded = await load("tagged-Log.logV2.hlog", new Blob([readFileSync(new URL("../../test_files/tagged-Log.logV2.hlog", import.meta.url), "utf8")]), false);
    runs.tagged = await run(taggedLoaded, initialSelection(taggedLoaded));

    // the medium file, generated with the options of big/medium-services.hlog
    const parts: string[] = [];
    await generate({ hours: 1, intervalSec: 1, tags: 6, perInterval: 300 }, (chunk) => {
      parts.push(chunk);
    });
    mediumLoaded = await load("medium-services.hlog", new Blob([parts.join("")]), true);
    const mSel = initialSelection(mediumLoaded);
    runs.medium = await run(mediumLoaded, mSel);
    runs.mediumZoom = await run(mediumLoaded, { ...mSel, range: zoomed(mediumLoaded, 0.4, 0.6) });
    runs.mediumCo5ms = await run(mediumLoaded, { ...mSel, coMode: "correct", co: parseDuration("5ms", mSel.unit)! });
    // refused under the exact cost (57.4M synthetic samples): shown as recorded, with the message
    runs.mediumCo2ms = await run(mediumLoaded, { ...mSel, coMode: "correct", co: parseDuration("2ms", mSel.unit)! });
  });

  const entries: [string, () => Captured][] = [
    ["sample", () => capture(runs.sample)],
    ["sampleCo5ms", () => capture(runs.sampleCo5ms)],
    ["sampleZoom", () => capture(runs.sampleZoom)],
    ["jHiccup", () => capture(runs.jHiccup)],
    ["tagged", () => capture(runs.tagged)],
    ["medium", () => capture(runs.medium)],
    ["mediumZoom", () => capture(runs.mediumZoom)],
    ["mediumCo5ms", () => capture(runs.mediumCo5ms)],
  ];
  for (const [key, cap] of entries) {
    if (REBASED.has(key)) continue;
    it(`${key} matches the baseline`, () => {
      expect(diffs(baseline[key] as Record<string, unknown>, cap())).toEqual([]);
    });
  }

  it("mediumCo5ms matches its exact-cost re-base (5 ms is corrected: 19.0M synthetic samples are under the limit)", () => {
    expect(diffs(exact.golden.mediumCo5ms, capture(runs.mediumCo5ms))).toEqual([]);
  });

  it("mediumCoError: no message at 5 ms under the exact cost", () => {
    expect(ws(runs.mediumCo5ms.error)).toBe(ws(exact.golden.mediumCoError));
  });

  it("mediumCo2ms: refused under the exact cost, the message carries the library's figure", () => {
    expect(exact.library.exactCost["2000"]).toBeGreaterThan(MAX_CORRECTION_COST);
    expect(runs.mediumCo2ms.error).toBe(exact.golden.mediumCo2msError);
    expect(runs.mediumCo2ms.v.co).toBe(0);
  });

  it("mediumCo5msSens: the sensitivity table (rows 1.25 and 2.5 ms refused, the rest computed)", () => {
    const got = capture(runs.mediumCo5ms).sens.map((r) => ws(r.join(" | ")));
    expect(got).toEqual(exact.golden.mediumCo5msSens.map(ws));
  });

  describe("the re-based numbers of medium at 5 ms, checked against the library (golden-exact-cost.json)", () => {
    const L = exact.library;
    const PCTS_LIB = [0, 1, 50, 90, 99, 99.9, 100];
    const threshold = 100000; // 100 ms in the log's unit (us)
    const factsOfView = (h: { totalCount: number; maxValue: number; minNonZeroValue: number; getValuesAtPercentiles: (...p: number[]) => number[] }, bins: Float64Array) => ({
      total: h.totalCount,
      max: h.maxValue,
      min: h.minNonZeroValue,
      pcts: h.getValuesAtPercentiles(...PCTS_LIB),
      share: countWithin(bins, threshold) / h.totalCount,
    });

    it("the corrected All view: totals, max, min, percentiles and the share within 100 ms", () => {
      const all = runs.mediumCo5ms.v.all;
      expect(factsOfView(all.h, all.bins)).toEqual(L.All.corrected);
    });

    it("the cost of the correction is the library's: corrected total minus recorded total", () => {
      expect(L.All.corrected.total - L.All.recorded.total).toBe(L.exactCost["5000"]);
      expect(runs.mediumCo5ms.v.all.h.totalCount - runs.medium.v.all.h.totalCount).toBe(L.exactCost["5000"]);
    });

    it("every series: corrected totals, max, min, percentiles and share within 100 ms", () => {
      const per = runs.mediumCo5ms.v.per;
      expect(per.map((s) => s.name).sort()).toEqual(Object.keys(L.series).sort());
      for (const s of per) expect(factsOfView(s.h, s.bins)).toEqual(L.series[s.name].corrected);
    });

    it("the sensitivity rows: computed rows match the library's whole-merge copy; refused rows are over the limit", () => {
      const rows = runs.mediumCo5ms.v.coSensitivity();
      for (const row of rows) {
        const key = String(Math.round(row.co));
        if (row.state === "refused") {
          expect(L.exactCostAtSensitivity[key] ?? L.exactCost[key]).toBeGreaterThan(MAX_CORRECTION_COST);
          continue;
        }
        expect(row.state).toBeUndefined();
        expect(row.share).toBe(L.sensitivity[key].share);
        expect(row.p99).toBe(L.sensitivity[key].pcts[4]);
      }
    });
  });

  it("sampleCo5msSens: the sensitivity table", () => {
    const want = String(baseline.sampleCo5msSens)
      .split("\n")
      .filter((l) => /\t/.test(l) && !/^Expected/.test(l))
      .map((l) => ws(l.replace(/\t/g, " | ")));
    const got = capture(runs.sampleCo5ms).sens.map((r) => ws(r.join(" | ")));
    expect(got).toEqual(want);
  });
});
