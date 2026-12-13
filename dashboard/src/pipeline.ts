// The numbers of the page, from a loaded dataset and a selection (range, series, unit, SLO,
// correction). No DOM and no globals: main.ts keeps the controls' state and draws; the golden
// test in golden.spec.ts drives these same functions in node.
import { Dataset, countWithin, niceCeil } from "./data";
import { Unit, UNIT_LABEL, UNIT_NS, UNIT_SHORT, makeDurationFormatter, fmtClock, fmtCount } from "./format";
import { Decoder, Progress, Source, ingest } from "./load/ingest";
import type { Skipped } from "./load/types";
import { Column, Ctx, STALE, Sparse, merge, pairsOf, scratchOf, select as selectIntervals, toHistogram, valuesAt } from "./query";
import { correctOnTheFly, costOfView, syntheticCount } from "./correction";
import { AllFrame, Env, SeriesView, Spec, allFrame, allFromParts, rawSeries, withCorrection } from "./series";
import { Assembled, Store } from "./store";
import { allFromWorkers, viewOfReply } from "./workers/shard";
import { type QueryPool, qlog } from "./workers/pool";

/** The controls of the page that decide what is computed and how it reads. */
export interface Selection {
  /** [from, to) in the log's time, or null for the whole file */
  range: [number, number] | null;
  /** "" = all series */
  series: string;
  unit: Unit;
  /** false while the unit is only guessed or assumed */
  unitConfirmed: boolean;
  /** raw histogram values; the SLO threshold */
  threshold: number;
  /** true until the user types one: the threshold is then just the data's own p99, rounded up */
  thresholdAuto: boolean;
  /** SLO target, in percent */
  target: number;
  coMode: "unchecked" | "recorded" | "correct";
  /** expected interval between requests (raw units); used only when coMode is "correct" */
  co: number;
}

export const MAX_CORRECTION_COST = 2e7;
export const tooCostly = (cost: number): boolean => cost > MAX_CORRECTION_COST;

/**
 * The smallest 1-2-5 interval above `co` (in the selected unit, which is the unit of the raw values)
 * whose exact cost is within the limit: the refusal's suggestion. The cost falls as the interval grows
 * and is 0 above the largest value, so the walk ends.
 */
const suggestionOf = (st: Store, all: SeriesView, co: number): number => {
  for (let decade = Math.pow(10, Math.floor(Math.log10(co))); ; decade *= 10) {
    for (const m of [1, 2, 5]) {
      const c = m * decade;
      if (c > co && !tooCostly(costOfView(st, all.sp!, all.cols, c))) return c;
    }
  }
};

const rangeKey = (sel: Selection) => (sel.range ? sel.range.join("-") : "all");
/**
 * Identifies one computed selection: what the aggregate holds, and what its refusal message says. The
 * unit is in the key because the refusal's suggestion is worded in it. Threshold, target and the unit
 * confirmation are not: the view reads them from the selection (see view()).
 */
export const aggKeyOf = (sel: Selection) => `${rangeKey(sel)}|${sel.series}|${sel.coMode === "correct" ? `${sel.co}@${sel.unit}` : 0}`;

/** Time labels: clock times when the log has an absolute start, offsets otherwise. */
const timeFmtOf =(ds: Dataset) => {
  const relative = !(ds.firstStart > 3.2e10); // no absolute start time in the log
  return relative ? (ms: number) => `+${Number((ms / 1000).toFixed(1))} s` : fmtClock;
};

/** What the charts are drawn from, for one selection. */
export interface Agg {
  per: SeriesView[];
  all: SeriesView;
  /** The correction in use (0 = none), and why it was refused when asked for. */
  co: number;
  coError: string;
  /** The correction of the whole range at each sensitivity row, as sparse counts; filled in the background. */
  sens: Map<number, Sparse | null>;
  /** The rows still to compute (rows refused by the cost guard are null in sens). */
  sensPlan: number[];
}

/** One expected interval of the sensitivity table. `state` says why a row has no numbers. */
export interface SensitivityRow {
  co: number;
  share: number;
  p99: number;
  state?: "pending" | "refused";
}

/** The view of one selection: what the verdict and the charts read. */
export interface View {
  ds: Dataset;
  /** content width in px */
  W: number;
  fmt: (raw: number) => string;
  timeFmt: (ms: number) => string;
  hasTime: boolean;
  all: SeriesView; // everything in scope, merged
  per: SeriesView[]; // the series in scope, one by one
  cols: Column[]; // all.cols: one merged histogram per time slot
  lo: number;
  hi: number; // latency domain of the scope (for log axes)
  slo: { threshold: number; target: number };
  /** Expected interval between requests, in raw units; 0 = no coordinated-omission overlay. */
  co: number;
  range: [number, number] | null;
  setRange: (r: [number, number] | null) => void;
  setSeries: (name: string) => void;
  /** "requests", or "samples" for meter logs such as jHiccup. */
  noun: string;
  /** How the values' unit is known, and whether to warn about it. */
  unitNote: { text: string; warn: boolean; block: string | null };
  /** True while the threshold is only the file's own p99: no SLO verdict can be given. */
  sloPlaceholder: boolean;
  /** What the user declared about coordinated omission. */
  coMode: "unchecked" | "recorded" | "correct";
  /** One row per expected interval (only when a correction is on). */
  coSensitivity: () => SensitivityRow[];
}

/**
 * Pipeline for one loaded dataset. The caches are per dataset: a new file gets a new Pipeline.
 */
export class Pipeline {
  private readonly rawCache = new Map<string, SeriesView>();
  private readonly seriesCache = new Map<string, SeriesView>();
  /** the query workers, once they hold the series (see attachRemote); null on the main-thread path */
  private remote: QueryPool | null = null;
  private gen = 0;
  private inFlight = 0;

  constructor(
    readonly ds: Dataset,
    /** false: every figure is computed from the intervals (the pyramid is never used) */
    private readonly pyramidOn: boolean
  ) {}

  /**
   * Hands the per-series queries to the workers. From now on the main thread never reads the store's
   * pairs (the shards hold them, see attachWorkers), so the caller must only attach while idle().
   */
  attachRemote(pool: QueryPool): void {
    this.remote = pool;
  }

  /** True when no query is running on this pipeline. */
  idle(): boolean {
    return this.inFlight === 0;
  }

  /** The numbers of one selection. `live` turns false once a newer selection started. */
  async compute(sel: Selection, live: () => boolean): Promise<Agg> {
    this.inFlight++;
    try {
      return await this.computeNow(sel, live, ++this.gen);
    } finally {
      this.inFlight--;
    }
  }

  private async computeNow(sel: Selection, live: () => boolean, gen: number): Promise<Agg> {
    const ds = this.ds;
    const st = ds.store;
    const r = sel.range;
    const from = r ? r[0] : Number.NEGATIVE_INFINITY;
    const to = r ? r[1] : Number.POSITIVE_INFINITY;
    const ctx: Ctx = { live };
    const env: Env = { store: st, scratch: scratchOf(st), ctx, digits: ds.digits, hasTime: ds.hasTime };
    const colorOf = (name: string) => `var(--series-${(ds.series.indexOf(name) % 8) + 1})`;
    // the recorded series does not depend on the correction: it is computed first, so the cost guard
    // can read the exact synthetic count from its columns (the page's own correction of the All view)
    // with the workers: a series is answered by its worker; the All view is summed from the per-series
    // views (allFromWorkers), and its fallback reads the intervals the workers hold for the range
    // what the All view needs from the page's own metadata, prepared once per range while the workers compute
    const frames = new Map<string, AllFrame | null>();
    const frameOf = (spec: Spec, maxCols: number): AllFrame | null => {
      const key = `${spec.from}|${spec.to}|${maxCols}`;
      let f = frames.get(key);
      if (f === undefined) {
        const t = performance.now();
        frames.set(key, (f = allFrame(spec, env, maxCols)));
        qlog({ phase: "allFrame", ms: performance.now() - t });
      }
      return f;
    };
    const remoteRaw = async (name: string, color: string, spec: Spec, maxCols: number): Promise<SeriesView> => {
      const pool = this.remote!;
      if (spec.series >= 0) {
        const reply = await pool.raw(gen, spec.series, spec.from, spec.to, maxCols);
        if ("stale" in reply || !live()) throw new Error(STALE);
        return viewOfReply(st, name, color, reply);
      }
      const tParts = performance.now();
      const asked = Promise.all(ds.series.map((n, s) => rawOf(n, colorOf(n), { series: s, from: spec.from, to: spec.to }, maxCols)));
      const frame = frameOf(spec, maxCols);
      const parts = await asked;
      qlog({ phase: "partsAwaited", ms: performance.now() - tParts });
      const tAll = performance.now();
      const all = await allFromWorkers(
        st,
        ds.hasTime,
        name,
        color,
        { from: spec.from, to: spec.to },
        maxCols,
        parts,
        async () => {
          const rows = await pool.rows(gen, spec.from, spec.to);
          if ("stale" in rows || !live()) throw new Error(STALE);
          return rows;
        },
        ctx,
        frame
      );
      qlog({ phase: "allFromWorkers", ms: performance.now() - tAll });
      return all;
    };
    const rawOf = async (name: string, color: string, spec: Spec, maxCols = 240): Promise<SeriesView> => {
      const rawKey = `${spec.series}|${spec.from}|${spec.to}|${maxCols}`;
      let raw = this.rawCache.get(rawKey);
      if (!raw) {
        // All series: summed from the per-series views of this scope when they were computed (see series.ts)
        const parts =
          this.pyramidOn && spec.series === -1 && ds.hasTime
            ? ds.series.map((_, s) => this.rawCache.get(`${s}|${spec.from}|${spec.to}|${maxCols}`))
            : null;
        const summed = this.remote || !parts || !parts.every((p): p is SeriesView => p !== undefined) ? null : await allFromParts(name, color, spec, env, parts, maxCols);
        raw = this.remote && ds.hasTime ? await remoteRaw(name, color, spec, maxCols) : (summed ?? (await rawSeries(name, color, spec, env, maxCols)));
        this.rawCache.set(rawKey, raw);
      }
      return raw;
    };
    // with the workers, the views of the shown series are fetched in parallel (the main path fetches them in turn)
    if (this.remote && ds.hasTime) {
      const shown = sel.series ? [sel.series] : ds.series.slice(0, 8);
      const asked = Promise.all(shown.map((n) => rawOf(n, colorOf(n), { series: ds.series.indexOf(n), from, to })));
      // the requests are posted: the All view's frame is prepared while the workers answer them
      if (!sel.series && ds.series.length > 1 && !this.rawCache.has(`-1|${from}|${to}|240`)) frameOf({ series: -1, from, to }, 240);
      await asked;
    }
    let co = sel.coMode === "correct" ? sel.co : 0;
    let coError = "";
    if (co > 0) {
      // the per-series raw views first: the All view is summed from them (allFromParts), as before the guard
      for (const n of sel.series ? [sel.series] : ds.series.slice(0, 8)) await rawOf(n, "", { series: ds.series.indexOf(n), from, to });
      const allRaw = await rawOf("All series", "var(--series-1)", { series: -1, from, to });
      const cost = allRaw.sp ? costOfView(st, allRaw.sp, allRaw.cols, co) : 0;
      if (tooCostly(cost)) {
        const fmt = makeDurationFormatter(sel.unit);
        coError = `An expected interval of ${fmt(co)} is too small for this data to correct in the browser (the longest stalls would need about ${fmtCount(cost)} synthetic samples). Try ${fmt(suggestionOf(st, allRaw, co))} or more. Showing the data as recorded.`;
        co = 0;
      }
    }
    const cached = async (name: string, color: string, spec: Spec, maxCols = 240) => {
      // the recorded series is cached per scope; a correction is applied on top of it
      const rawKey = `${spec.series}|${spec.from}|${spec.to}|${maxCols}`;
      const raw = await rawOf(name, color, spec, maxCols);
      if (!(co > 0)) return raw;
      const key = `${rawKey}|${co}`;
      let s = this.seriesCache.get(key);
      if (!s) this.seriesCache.set(key, (s = await withCorrection(raw, env, co)));
      return s;
    };
    const names = sel.series ? [sel.series] : ds.series.slice(0, 8);
    const per: SeriesView[] = [];
    for (const n of names) {
      const s = await cached(n, colorOf(n), { series: ds.series.indexOf(n), from, to });
      if (s.h.totalCount > 0) per.push(s);
    }
    const all =
      per.length === 1 && (sel.series || ds.series.length === 1) ? per[0] : await cached("All series", "var(--series-1)", { series: -1, from, to });
    // the sensitivity rows (other expected intervals) are filled in after the view is shown
    const sens = new Map<number, Sparse | null>();
    const sensPlan: number[] = [];
    if (co > 0) {
      // a row corrects the whole range's merge (fillRows), so its cost is the synthetic count of that merge
      const rec = all.raw ?? all;
      for (const f of [0.25, 0.5, 2, 4, 10]) {
        const c = co * f;
        if (!rec.sp || tooCostly(syntheticCount(st, rec.sp, c))) sens.set(c, null);
        else sensPlan.push(c);
      }
    }
    return { per, all, co, coError, sens, sensPlan };
  }

  /**
   * Fills the sensitivity rows of an aggregate one at a time, calling onRow after each. Stops (by
   * throwing STALE) when `live` turns false.
   */
  async fillRows(agg: Agg, live: () => boolean, onRow: () => void): Promise<void> {
    const st = this.ds.store;
    const ctx: Ctx = { live };
    const rec = agg.all.raw ?? agg.all;
    for (const c of agg.sensPlan) {
      if (agg.sens.has(c)) continue;
      if (!rec.sp) break;
      // checked before the row starts and before it is kept: a row of a few buckets never reaches the
      // checkpoint inside correctOnTheFly, so a stale selection would otherwise deliver it
      if (!live()) throw new Error(STALE);
      const row = await correctOnTheFly(st, rec.sp, c, scratchOf(st), ctx);
      if (!live()) throw new Error(STALE);
      agg.sens.set(c, row);
      onRow();
    }
  }

  /** The view of an aggregate under a selection; null when nothing was recorded in scope. */
  view(sel: Selection, W: number, agg: Agg, handlers: { setRange: (r: [number, number] | null) => void; setSeries: (name: string) => void }): View | null {
    const ds = this.ds;
    if (agg.per.length === 0) return null;
    const { per, all, co } = agg;
    const lo = Math.max(1, all.h.minNonZeroValue);
    const timeFmt = timeFmtOf(ds);
    return {
      ds,
      W,
      fmt: makeDurationFormatter(sel.unit),
      timeFmt,
      hasTime: ds.hasTime && all.cols.length >= 2,
      all,
      cols: all.cols,
      per,
      lo,
      hi: Math.max(all.h.maxValue, lo * 10),
      slo: { threshold: sel.threshold, target: sel.target },
      co,
      range: sel.range,
      setSeries: handlers.setSeries,
      setRange: handlers.setRange,
      noun: ds.jHiccup ? "samples" : "requests",
      unitNote: unitNoteOf(ds, sel),
      sloPlaceholder: sel.thresholdAuto,
      coMode: sel.coMode,
      coSensitivity: () => {
        if (!(co > 0)) return [];
        // a row refused by the cost guard is null in agg.sens (set by compute); a row not yet filled is absent
        return [0.25, 0.5, 1, 2, 4, 10].map((f) => {
          const c = co * f;
          if (f === 1) return { co: c, share: countWithin(all.bins, sel.threshold) / all.h.totalCount, p99: all.h.getValueAtPercentile(99) };
          const sp = agg.sens.get(c);
          if (!sp) return { co: c, share: NaN, p99: NaN, state: (agg.sens.has(c) ? "refused" : "pending") as "refused" | "pending" };
          return { co: c, share: countWithin(pairsOf(ds.store, sp), sel.threshold) / sp.total, p99: valuesAt(ds.store, sp, [99])[0] };
        });
      },
    };
  }
}

/** What the page says about the unit of the values, and whether the verdict may rest on it. */
const unitNoteOf = (ds: Dataset, sel: Selection): View["unitNote"] =>
  ds.unitGuess && sel.unit !== ds.unitGuess
    ? sel.unitConfirmed
      ? {
          text: `values read as ${UNIT_SHORT[sel.unit]}, as you confirmed, although the log points to ${UNIT_SHORT[ds.unitGuess]} (${ds.unitEvidence}).`,
          warn: true,
          block: null,
        }
      : {
          text: `values read as ${UNIT_SHORT[sel.unit]}, but the log points to ${UNIT_SHORT[ds.unitGuess]}: ${ds.unitEvidence}. If the log is right, every duration here is off by a factor of ${(Math.max(UNIT_NS[sel.unit], UNIT_NS[ds.unitGuess]) / Math.min(UNIT_NS[sel.unit], UNIT_NS[ds.unitGuess])).toLocaleString("en-US")}.`,
          warn: true,
          block: `The chosen unit (${UNIT_SHORT[sel.unit]}) contradicts the log (${UNIT_SHORT[ds.unitGuess]}): no verdict until you confirm the unit`,
        }
    : sel.unitConfirmed
      ? { text: `values read as ${UNIT_SHORT[sel.unit]}, as you set it.`, warn: false, block: null }
      : ds.unitGuess
        ? { text: `values read as ${UNIT_SHORT[sel.unit]}, a guess: ${ds.unitEvidence}. Check "Recorded unit".`, warn: false, block: null }
        : {
            text: `Nothing in this input says what unit the values are in. They are read as ${UNIT_LABEL[sel.unit]}: if that is wrong, every duration on this page is wrong. Set "Recorded unit".`,
            warn: true,
            block: "Unit of the values unknown: no verdict until you confirm it",
          };

/** With no SLO given, the reference line sits at the file's own p99, rounded up. Not an objective. */
const autoThreshold = async (st: Store, live: () => boolean): Promise<number> => {
  const sp = await merge(st, selectIntervals(st, -1, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, false, false), scratchOf(st), { live });
  return niceCeil(toHistogram(st, sp).getValueAtPercentile(99));
};

const toDataset = (a: Assembled, simulated: boolean, autoThresholdValue: number, skipped: Skipped): Dataset => {
  const st = a.store;
  let first = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < st.n; i++) {
    first = Math.min(first, st.start[i]);
    end = Math.max(end, st.end[i]);
  }
  return {
    files: a.files,
    store: st,
    series: st.seriesNames,
    hasTime: a.hasTime,
    simulated,
    unitGuess: a.unitGuess,
    unitEvidence: a.unitEvidence,
    jHiccup: a.jHiccup,
    digits: a.digits,
    span: [first, end],
    firstStart: first,
    autoThreshold: autoThresholdValue,
    skipped,
  };
};

/**
 * Reads the inputs into a dataset, and says where the SLO threshold starts: 100 ms for the
 * simulated logs, the file's own p99 (rounded up) otherwise.
 */
export const openDataset = async (
  sources: Source[],
  simulated: boolean,
  onProgress: (p: Progress) => void,
  live: () => boolean,
  decode?: Decoder
): Promise<{ ds: Dataset; threshold: number }> => {
  const { assembled: a, skipped } = await ingest(sources, onProgress, live, decode);
  const ds = toDataset(a, simulated, await autoThreshold(a.store, live), skipped);
  const threshold = simulated ? (100 * UNIT_NS.ms) / UNIT_NS[ds.unitGuess ?? "ns"] : ds.autoThreshold;
  return { ds, threshold };
};
