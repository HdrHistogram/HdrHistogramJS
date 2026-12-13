// Timing of the query core on the medium dataset (21,600 intervals, generated as golden.spec.ts does).
// Skipped unless PERF=1: `PERF=1 npx vitest run src/testing/core/perf.spec.ts`. Prints medians in ms.
import { describe, it } from "vitest";
import { generate } from "../../../scripts/gen-big.ts";
import { loadTexts } from "./load";
import { buildPyramid } from "../../pyramid";
import { select, merge, columnsOf, scratchOf, seriesPos } from "../../query";
import { decodeChunk } from "../../load/decode";
import { STALE_LOAD, type Decoder } from "../../load/ingest";
import { openDataset, Pipeline, type Selection } from "../../pipeline";
import { parseDuration } from "../../format";

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1];

const inProcess: Decoder = async (tasks, total, onProgress, isCurrent) => {
  const out = [];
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

describe.skipIf(!process.env.PERF)("query timings (medium)", () => {
  it("compute with a correction at 100 ms (whole file, all series)", async () => {
    let text = "";
    await generate({ hours: 1, intervalSec: 1, tags: 6, perInterval: 300 }, (c) => {
      text += c;
    });
    const { ds, threshold } = await openDataset([{ name: "medium", blob: new Blob([text]) }], true, () => {}, () => true, inProcess);
    await buildPyramid(ds.store, () => true);
    const unit = ds.unitGuess ?? "ns";
    const sel: Selection = {
      range: null,
      series: "",
      unit,
      unitConfirmed: true,
      threshold,
      thresholdAuto: false,
      target: 99,
      coMode: "correct",
      co: parseDuration("100ms", unit)!,
    };
    // 5 ms is the heaviest accepted case of this log (19.0M synthetic samples)
    for (const [label, co] of [["100ms", parseDuration("100ms", unit)!], ["5ms", parseDuration("5ms", unit)!]] as const) {
      const xs: number[] = [];
      for (let r = 0; r < 7; r++) {
        const pipe = new Pipeline(ds, true); // a fresh pipeline: the whole compute is timed, each sample
        const t = performance.now();
        const agg = await pipe.compute({ ...sel, co }, () => true);
        xs.push(performance.now() - t);
        if (agg.coError) throw new Error(`refused: ${agg.coError}`);
      }
      console.log(`PERF computeCorrection${label} samples=${JSON.stringify(xs.map((x) => Math.round(x)))} median=${median(xs).toFixed(1)}`);
    }
  }, 600_000);

  it("merge and columnsOf", async () => {
    let text = "";
    await generate({ hours: 1, intervalSec: 1, tags: 6, perInterval: 300 }, (c) => {
      text += c;
    });
    const { store: st } = await loadTexts([{ name: "medium", text }]);
    await buildPyramid(st, () => true);
    const ctx = { live: () => true };
    const scratch = scratchOf(st);
    const s0 = st.start[st.order[0]];
    const s1 = st.end[st.order[st.n - 1]];
    const from = s0 + 0.5 * (s1 - s0);
    const to = s0 + 0.75 * (s1 - s0);
    const series = 0;
    const si = st.pyramid!.series[series];
    const byFile = select(st, -1, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, true, false);
    const byTime = select(st, series, from, to, true, true);
    const base = seriesPos(si, from);
    const time = async (f: () => Promise<unknown>, reps = 15) => {
      for (let w = 0; w < 3; w++) await f();
      const xs: number[] = [];
      for (let r = 0; r < reps; r++) {
        const t = performance.now();
        await f();
        xs.push(performance.now() - t);
      }
      return median(xs);
    };
    const res = {
      n: st.n,
      load: await time(() => loadTexts([{ name: "medium", text }]), 5),
      mergeWhole: await time(() => merge(st, byFile, scratch, ctx)),
      columns25NoPyramid: await time(() => columnsOf(st, byTime, 240, scratch, ctx)),
      columns25Pyramid: await time(() => columnsOf(st, byTime, 240, scratch, ctx, { si, base })),
      // a few columns: each one is a long run, so the blocks are used
      columns25NoPyramid12: await time(() => columnsOf(st, byTime, 12, scratch, ctx)),
      columns25Pyramid12: await time(() => columnsOf(st, byTime, 12, scratch, ctx, { si, base })),
      buildPyramid: await time(() => buildPyramid(st, () => true), 5),
    };
    console.log("PERF " + JSON.stringify(res));
  }, 600_000);
});
