// The HDR Latency Viewer: a page of latency charts and an SLO verdict, from HdrHistogram files.
// Input: HdrHistogram log files (.hlog) or files holding base64 encoded histograms. Everything is
// decoded and aggregated in the browser with the hdr-histogram-js sources of this checkout (see
// vite.config.ts). This file keeps the controls' state and draws the page; the numbers come from
// pipeline.ts and the verdict from viewmodel.ts.
import "./style.css";
import { Dataset } from "./data";
import { announce, el, help, hideTip, isDark, svg } from "./charts";
import { BARE_NUMBER_HINT, shouldRestoreFocus, verdictAnnouncement } from "./a11y";
import { Unit, UNIT_LABEL, UNIT_NS, fmtClock, fmtCount, fmtSpan, makeDurationFormatter, parseDuration } from "./format";
import { SAMPLE_NAME, buildSampleLog } from "./sample";
import { Agg, Pipeline, Selection, View, aggKeyOf, openDataset } from "./pipeline";
import { Progress, Source, STALE_LOAD } from "./load/ingest";
import { STALE } from "./query";
import { storeBytes } from "./store";
import { buildPyramid, pyramidBytes } from "./pyramid";
import { partitionStore } from "./workers/shard";
import { QueryPool } from "./workers/pool";
import { render as renderDashboard } from "./dashboard";
import type { SeriesView } from "./series";
import jHiccup from "../../test_files/jHiccup-2.0.7S.logV2.hlog?raw";
import tagged from "../../test_files/tagged-Log.logV2.hlog?raw";

// dev switch: ?pyramid=off computes everything from the intervals (the pyramid is never built)
const PYRAMID_ON = new URLSearchParams(location.search).get("pyramid") !== "off";
// the per-series queries run in workers (workers/); ?workers=off keeps every query on the main thread
const WORKERS_ON = new URLSearchParams(location.search).get("workers") !== "off";
let workersAlive = 0; // worker threads this page holds (a dev counter, see attachWorkers)
let activePool: QueryPool | null = null;

const state = {
  ds: null as Dataset | null,
  unit: "ns" as Unit,
  series: "", // "" = all series
  range: null as [number, number] | null,
  threshold: 0,
  thresholdAuto: false, // true until the user types one: it is then just the data's own p99, rounded up
  target: 99,
  co: 0, // expected interval between requests (raw units); 0 = off
  coError: "",
  coMode: "unchecked" as "unchecked" | "recorded" | "correct",
  unitConfirmed: false, // false while the unit is only guessed or assumed
  rejected: {} as { threshold?: string; co?: string }, // text the user typed that did not parse
  error: "",
  busy: false,
  progress: null as Progress | null,
};
/** The verdict last spoken, and the error last shown as an alert: a re-render does not speak them again. */
let lastVerdict: string | null = null;
let shownError = "";
/** An Enter in a text field commits it: that field keeps the focus across the re-render that follows. */
let keepFocusOnce = false;
/** The control to focus once it is rendered, when the render that removed the focus could not bring it back. */
let pendingFocus: string | null = null;

/** The controls, as the numbers are computed from them. */
const selectionOf = (): Selection => ({
  range: state.range,
  series: state.series,
  unit: state.unit,
  unitConfirmed: state.unitConfirmed,
  threshold: state.threshold,
  thresholdAuto: state.thresholdAuto,
  target: state.target,
  coMode: state.coMode,
  co: state.co,
});

// --- loading -------------------------------------------------------------------

/** The dataset on the page and the pipeline that computes its numbers. */
let current: { ds: Dataset; pipe: Pipeline } | null = null;

// The latest load wins: a load that is overtaken by another one stops and shows nothing.
let loadToken = 0;
let renderQueued = false;
/** Progress arrives many times a second: repaint at most every 100 ms. */
const scheduleRender = () => {
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    render();
  }, 100);
};

/** Workers for a dataset: at most six, and one per series when there are fewer series. */
const workerCount = (series: number): number => Math.min(series, Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 4) - 2)));

/** Terminates the workers of the dataset that is being replaced. */
const retirePool = () => {
  if (!activePool) return;
  workersAlive -= activePool.size;
  activePool.terminate();
  activePool = null;
};

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Moves a dataset's queries to workers. It waits until no query runs, then shards the store by series
 * (each source segment is released as its intervals are copied, so the pairs are held once) and
 * posts the shards to the pool; the main thread keeps the metadata only. Until then, and if no
 * worker can be started, the main-thread path serves the dataset. A worker failure after the shards
 * moved reloads the dataset on the main thread (its pairs are gone from the page by then).
 */
const attachWorkers = async (ds: Dataset, pipe: Pipeline, sources: Source[], simulated: boolean, live: () => boolean, pyramidOn: boolean) => {
  let workers: Worker[];
  try {
    workers = Array.from({ length: workerCount(ds.series.length) }, () => new Worker(new URL("./workers/query.worker.ts", import.meta.url), { type: "module" }));
  } catch (e) {
    console.warn("query workers could not start: this dataset is served on the main thread", e);
    return;
  }
  const pool = new QueryPool(workers, (reason) => {
    if (!live()) return;
    console.warn("query workers failed: this dataset is reloaded on the main thread", reason);
    void load(sources, simulated, true);
  });
  workersAlive += workers.length;
  activePool = pool;
  if (import.meta.env.DEV) Object.assign(window, { __workers: { alive: () => workersAlive } });
  while (!pipe.idle()) {
    if (!live()) return retireIfCurrent(pool);
    await pause(5);
  }
  if (!live()) return retireIfCurrent(pool);
  const shards = partitionStore(ds.store, ds.hasTime, true);
  pool.install(shards, pyramidOn).catch(() => {}); // a failure reaches the pool's onFail
  pipe.attachRemote(pool);
};

const retireIfCurrent = (pool: QueryPool) => {
  if (activePool === pool) retirePool();
};

const load = async (sources: Source[], simulated = false, mainOnly = false) => {
  const token = ++loadToken;
  state.busy = true;
  lastVerdict = null; // the verdict of the new file is spoken, even if it reads the same as the last one
  state.error = "";
  state.progress = { bytes: 0, total: 1, histograms: 0 };
  render();
  try {
    const { ds, threshold } = await openDataset(
      sources,
      simulated,
      (p) => {
        state.progress = p;
        scheduleRender();
      },
      () => token === loadToken
    );
    if (token !== loadToken) return;
    state.ds = ds;
    // the dataset being replaced is no longer shown: its workers go (its attach, if still waiting, stops)
    retirePool();
    const pipe = new Pipeline(ds, PYRAMID_ON);
    current = { ds, pipe };
    // dev only: the benchmark in perf/ reads the store size from here
    if (import.meta.env.DEV)
      Object.assign(window, {
        __dash: { storeBytes: () => storeBytes(ds.store), pyramidBytes: () => pyramidBytes(ds.store.pyramid), pyramidReady: () => ds.store.pyramid !== null, store: () => ds.store },
      });
    // the pyramid is built after load, off the critical path; queries use it once it is there
    const liveStore = () => state.ds?.store === ds.store;
    // with the workers the pyramids are built there (one copy of the data), not on the main thread
    if (WORKERS_ON && !mainOnly && ds.hasTime) void attachWorkers(ds, pipe, sources, simulated, liveStore, PYRAMID_ON);
    else if (PYRAMID_ON && ds.hasTime) void buildPyramid(ds.store, liveStore);
    state.unit = ds.unitGuess ?? "ns";
    state.unitConfirmed = false;
    state.rejected = {};
    // jHiccup corrects for coordinated omission when it records: never suggest doing it again
    state.coMode = ds.jHiccup ? "recorded" : "unchecked";
    state.series = "";
    state.range = null;
    state.target = 99;
    state.co = 0;
    state.coError = "";
    state.thresholdAuto = !simulated;
    state.threshold = threshold;
    aggs.clear();
    failures.clear();
  } catch (e) {
    if (token !== loadToken || (e as Error).message === STALE_LOAD || (e as Error).message === STALE) return;
    state.error = `Could not read the input. ${(e as Error).message ?? e}`;
  }
  state.busy = false;
  state.progress = null;
  render();
};

const sourcesOf = (files: FileList | File[]): Source[] => [...files].map((f) => ({ name: f.name, blob: f }));
const loadFiles = (files: FileList | File[]) => load(sourcesOf(files));
const loadText = (name: string, text: string) => load([{ name, blob: new Blob([text]) }]);
const loadSample = async () => load([{ name: SAMPLE_NAME, blob: new Blob([await buildSampleLog()]) }], true);

const SAMPLES: Record<string, () => Promise<void>> = {
  "Simulated services (3 tags, 10 min)": loadSample,
  "jHiccup log (test_files)": () => loadText("jHiccup-2.0.7S.logV2.hlog", jHiccup),
  "Tagged log (test_files)": () => loadText("tagged-Log.logV2.hlog", tagged),
};

// Dev only: the generated stress files (npm run gen:big). They are not bundled; Vite serves them from big/.
if (import.meta.env.DEV) {
  const fromUrl = (file: string) => async () => {
    const res = await fetch(`/big/${file}`);
    if (!res.ok || (res.headers.get("content-type") ?? "").includes("html")) {
      state.error = `big/${file} is missing: run "npm run gen:big" first.`;
      return render();
    }
    await load([{ name: file, blob: await res.blob() }], true);
  };
  SAMPLES["Medium simulated log (21,600 histograms, 10 MB)"] = fromUrl("medium-services.hlog");
  SAMPLES["Very big simulated log (259,200 histograms, 121 MB)"] = fromUrl("big-services.hlog");
}

// --- view ----------------------------------------------------------------------

const aggs = new Map<string, Agg>();
const failures = new Map<string, string>();
const pending = new Set<string>();

/** Starts the computation for the current selection, unless it is cached or already running. */
const requestAgg = () => {
  const cur = current;
  if (!cur || state.busy) return;
  const sel = selectionOf();
  const key = aggKeyOf(sel);
  if (aggs.has(key) || pending.has(key) || failures.has(key)) return;
  pending.add(key);
  const live = () => state.ds === cur.ds && aggKeyOf(selectionOf()) === key;
  cur.pipe
    .compute(sel, live)
    .then((agg) => {
      aggs.set(key, agg);
      fillSensitivity(key, cur.ds, cur.pipe, agg);
    })
    .catch((e: Error) => {
      if (e.message !== STALE) failures.set(key, e.message);
    })
    .finally(() => {
      pending.delete(key);
      render();
    });
};

/** Fills the sensitivity rows one at a time, re-rendering after each; stops when the selection changes. */
const sensRunning = new Set<string>();
// a render rebuilds the whole view (tens of ms with a correction): rows arriving close together share one
let sensRenderAt = 0;
let sensRenderTimer: number | undefined;
const renderSoon = (live: () => boolean) => {
  if (sensRenderTimer !== undefined) return;
  sensRenderTimer = window.setTimeout(() => {
    sensRenderTimer = undefined;
    sensRenderAt = performance.now();
    if (live()) render();
  }, Math.max(0, sensRenderAt + 300 - performance.now()));
};
const fillSensitivity = async (key: string, ds: Dataset, pipe: Pipeline, agg: Agg) => {
  if (sensRunning.has(key)) return;
  sensRunning.add(key);
  document.body.dataset.sensing = "1";
  const live = () => state.ds === ds && aggKeyOf(selectionOf()) === key;
  try {
    await pipe.fillRows(agg, live, () => renderSoon(live));
  } catch (e) {
    if ((e as Error).message !== STALE) throw e;
  } finally {
    // the last rows are shown before the fill reports itself done
    if (sensRenderTimer !== undefined) {
      clearTimeout(sensRenderTimer);
      sensRenderTimer = undefined;
    }
    // no sensitivity rows to fill (no correction on): nothing changed since the render that showed the view
    if (live() && agg.sensPlan.length > 0) {
      sensRenderAt = performance.now();
      render();
    }
    sensRunning.delete(key);
    if (sensRunning.size === 0) delete document.body.dataset.sensing;
  }
};

// --- shell ---------------------------------------------------------------------

const app = document.getElementById("app")!;
const fileInput = el("input", { type: "file", name: "files", multiple: "", hidden: "", accept: ".hlog,.log,.txt,.hdr,.hgrm,text/plain" });
fileInput.onchange = () => fileInput.files?.length && loadFiles(fileInput.files);

const select = (options: [string, string][], value: string, onChange: (v: string) => void, label: string, hint = "") => {
  const s = el("select", { name: label.toLowerCase().replace(/[^a-z]+/g, "-"), "aria-label": label }, ...options.map(([v, l]) => el("option", { value: v }, l)));
  s.value = value;
  s.onchange = () => onChange(s.value);
  return el("div", { class: "field" }, el("span", { class: "field-label" }, label, hint ? help(hint, label) : null), s);
};

/** Inline icons: nothing is fetched, the page stays self-contained. */
const icon = (d: string, size = 16) => {
  const s = svg("svg", { class: "icon", width: size, height: size, viewBox: "0 0 24 24", "aria-hidden": "true" });
  s.append(svg("path", { d, fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round" }));
  return s as unknown as Node;
};
const ICONS = {
  upload: "M12 16V4m0 0l-4 4m4-4l4 4M4 16v3a1 1 0 001 1h14a1 1 0 001-1v-3",
  sun: "M12 4V2m0 20v-2m8-8h2M2 12h2m13.7-5.7l1.4-1.4M4.9 19.1l1.4-1.4m0-11.4L4.9 4.9m14.2 14.2l-1.4-1.4M16 12a4 4 0 11-8 0 4 4 0 018 0z",
  moon: "M20 14.5A8 8 0 019.5 4 8 8 0 1020 14.5z",
  file: "M14 3H7a1 1 0 00-1 1v16a1 1 0 001 1h10a1 1 0 001-1V7l-4-4zm0 0v4h4",
  reset: "M4 12a8 8 0 108-8H7m0 0l3-3M7 4l3 3",
  check: "M5 12.5l4.5 4.5L19 7.5",
  close: "M6 6l12 12M18 6L6 18",
  zoomOut: "M21 21l-4.300-4.300M11 18a7 7 0 110-14 7 7 0 010 14zM8 11h6",
};

const resetRange = () => {
  state.range = null;
  render();
};

const brand = () => {
  // a percentile curve: flat body, steep tail
  const mark = svg("svg", { class: "brand-mark", width: 28, height: 28, viewBox: "0 0 28 28", "aria-hidden": "true" });
  mark.append(
    svg("rect", { width: 28, height: 28, rx: 7, fill: "currentColor" }),
    svg("path", { d: "M6 20c5 0 8-1 10.500-4S20 8 22 7", fill: "none", stroke: "var(--surface-1)", "stroke-width": 2.4, "stroke-linecap": "round" }),
    svg("circle", { cx: 22, cy: 7, r: 2.2, fill: "var(--surface-1)" })
  );
  return el("div", { class: "brand" }, mark as unknown as Node, el("h1", {}, "HDR Latency Viewer"));
};

/** The theme button says what the next click does, and shows that icon. */
const syncThemeButton = (btn: HTMLElement) => {
  const dark = isDark();
  btn.setAttribute("aria-label", dark ? "Switch to light theme" : "Switch to dark theme");
  btn.title = dark ? "Light theme" : "Dark theme";
  btn.replaceChildren(icon(dark ? ICONS.sun : ICONS.moon, 18));
};

const header = () => {
  const ds = state.ds;
  const sample = el(
    "select",
    { name: "sample", "aria-label": "Load a sample" },
    el("option", { value: "" }, "Load a sample…"),
    ...Object.keys(SAMPLES).map((k) => el("option", { value: k }, k))
  );
  sample.onchange = () => sample.value && SAMPLES[sample.value]();
  const open = el("button", { type: "button", class: "primary" }, icon(ICONS.upload), "Open files");
  open.onclick = () => fileInput.click();
  const theme = el("button", { type: "button", class: "icon-btn", "data-focus": "theme" });
  syncThemeButton(theme);
  // the theme is a CSS switch (every colour is a variable): the page is not rebuilt, only this button changes
  theme.onclick = () => {
    document.documentElement.dataset.theme = isDark() ? "light" : "dark";
    syncThemeButton(theme);
  };
  return el(
    "header",
    { class: "topbar" },
    el(
      "div",
      { class: "topbar-inner" },
      brand(),
      ds
        ? el(
            "div",
            { class: "source", title: ds.files.join(", ") },
            icon(ICONS.file, 15),
            el("span", { class: "source-name" }, ds.files.length > 1 ? `${ds.files.length} files` : ds.files[0]),
            el(
              "span",
              { class: "source-meta" },
              `${fmtCount(ds.store.n)} histogram${ds.store.n > 1 ? "s" : ""} · ${ds.series.length} series` +
                (ds.series.length > 8 ? " (charts show the first 8)" : "") +
                (ds.hasTime ? "" : " · no time axis")
            ),
            ds.simulated ? el("span", { class: "badge" }, "Simulated data") : null
          )
        : null,
      el("div", { class: "actions" }, sample, open, theme, fileInput)
    )
  );
};

/** First screen: says what to do and that the data stays local. */
const emptyState = () => {
  const open = el("button", { type: "button", class: "primary" }, icon(ICONS.upload), "Open files");
  open.onclick = () => fileInput.click();
  const sample = el("button", { type: "button" }, "Try the simulated sample");
  sample.onclick = () => SAMPLES[Object.keys(SAMPLES)[0]]();
  return el(
    "section",
    { class: "dropzone" },
    icon(ICONS.upload, 28),
    el("h2", {}, state.busy ? "Decoding…" : "Drop a histogram log here"),
    el("p", { class: "sub" }, "An .hlog file, a file of base64 encoded HdrHistograms, or paste one encoded histogram. Everything is decoded in this browser tab; nothing is uploaded."),
    state.busy ? null : el("div", { class: "actions" }, open, sample)
  );
};

/** A text field that keeps the last valid value and says so when the input is rejected. */
const durationField = (
  label: string,
  key: "threshold" | "co",
  value: string,
  onValid: (raw: number) => void,
  attrs: Record<string, string> = {},
  hint = ""
) => {
  const errId = `${key}-error`;
  const input = el("input", { type: "text", name: key, value: state.rejected[key] ?? value, size: "10", "aria-label": label, ...attrs });
  // the message depends on what the field held before the rejected text
  const errorText = `Not a duration (try 250us, 100ms, 2s). ${value ? `Still using ${value}.` : key === "co" ? "No interval set, so nothing is corrected." : "No threshold set."}`;
  input.onkeydown = (e) => {
    if (e.key !== "Enter") return;
    keepFocusOnce = true;
    setTimeout(() => (keepFocusOnce = false)); // an Enter that changed nothing must not leave the flag set
  };
  input.onchange = () => {
    const committed = keepFocusOnce; // read now: the Enter that caused this change has set it, a Tab has not
    const parsed = parseDuration(input.value, state.unit);
    if (parsed) {
      delete state.rejected[key];
      onValid(parsed);
    } else {
      state.rejected[key] = input.value;
      announce("live-status", errorText);
    }
    // a Tab moves the focus after this event: the page is rebuilt once it has moved, or the focus is lost
    setTimeout(() => {
      keepFocusOnce = committed;
      render();
    });
  };
  const bad = state.rejected[key] !== undefined;
  if (bad) {
    input.setAttribute("aria-invalid", "true");
    input.setAttribute("aria-describedby", errId);
  }
  return el(
    "div",
    { class: "field" },
    el("span", { class: "field-label" }, label, hint ? help(hint, label) : null),
    input,
    bad ? el("span", { class: "field-error", id: errId }, errorText) : null
  );
};

const filters = (ds: Dataset, v: View | null) => {
  const fmt = makeDurationFormatter(state.unit);
  const row = el("div", { class: "filters" });
  if (ds.hasTime) {
    const full = ds.span;
    const tf = v?.timeFmt ?? fmtClock;
    const [a, b] = state.range ?? full;
    const reset = el("button", { type: "button", class: "ghost", title: "Show the whole file again (Esc)" }, icon(ICONS.close, 12), "Whole file");
    reset.onclick = resetRange;
    row.append(
      el(
        "div",
        { class: "field" },
        el(
          "span",
          { class: "field-label" },
          state.range ? `Time range · ${fmtSpan(b - a)} of ${fmtSpan(full[1] - full[0])}` : "Time range",
          help(
            "Drag across any time chart, or focus a chart and use the arrow keys with Shift and Enter, to zoom into a range. Every number on the page then covers that range only. To come back to the whole file: press Esc, double-click a chart, use the Reset zoom button on a chart or in the top bar, or use Whole file here.",
            "Time range"
          )
        ),
        el("div", { class: state.range ? "range zoomed" : "range", title: "Drag across a time chart to zoom into a range" }, `${tf(a)} – ${tf(b)}`, state.range ? reset : null)
      )
    );
  }
  if (ds.series.length > 1) {
    row.append(
      select(
        [["", `All ${ds.series.length} series, merged`], ...ds.series.map((s) => [s, s] as [string, string])],
        state.series,
        (s) => {
          state.series = s;
          render();
        },
        "Series"
      )
    );
  }
  const target = select(
    ["90", "95", "99", "99.9", "99.99"].map((t) => [t, `${t}% within threshold`] as [string, string]),
    String(state.target),
    (t) => {
      state.target = Number(t);
      render();
    },
    "SLO target"
  );
  if (state.thresholdAuto) target.querySelector("select")!.disabled = true; // nothing to aim at yet
  row.append(
    select(
      (Object.keys(UNIT_LABEL) as Unit[]).map((u) => [u, UNIT_LABEL[u]] as [string, string]),
      state.unit,
      (u) => {
        // keep the threshold's real duration when the unit changes
        state.threshold = (state.threshold * UNIT_NS[state.unit]) / UNIT_NS[u as Unit];
        state.co = (state.co * UNIT_NS[state.unit]) / UNIT_NS[u as Unit];
        state.unit = u as Unit;
        // picking a unit confirms it, unless it contradicts the log: that needs an explicit yes
        state.unitConfirmed = !ds.unitGuess || u === ds.unitGuess;
        if (state.thresholdAuto) state.threshold = ds.autoThreshold;
        render();
      },
      state.unitConfirmed ? "Recorded unit" : ds.unitGuess ? "Recorded unit (guessed)" : "Recorded unit (unknown)",
      "The unit the values were recorded in. A histogram file does not store it: check it, because every duration on the page depends on it."
    ),
    durationField(
      "SLO threshold",
      "threshold",
      state.thresholdAuto ? "" : fmt(state.threshold),
      (raw) => {
        state.threshold = raw;
        state.thresholdAuto = false;
      },
      { placeholder: "none, e.g. 100ms" },
      `A slower request is one over this. ${BARE_NUMBER_HINT} Units: ns, us or µs, ms, s.`
    ),
    target,
    select(
      [
        ["unchecked", "Not checked"],
        ["recorded", "Already corrected when recorded"],
        ["correct", "Correct it, expected interval →"],
      ],
      state.coMode,
      (m) => {
        state.coMode = m as typeof state.coMode;
        render();
      },
      "Coordinated omission",
      "A load generator that waits for each response before sending the next one stops measuring during a stall, so the slow requests it would have sent are missing from the file. Say how this data was recorded."
    )
  );
  if (!state.unitConfirmed && (!ds.unitGuess || state.unit !== ds.unitGuess)) {
    const ok = el("button", { type: "button", class: "ghost reset confirm" }, icon(ICONS.check, 14), `Confirm ${UNIT_LABEL[state.unit]}`);
    ok.onclick = () => {
      state.unitConfirmed = true;
      render();
    };
    row.append(ok);
  }
  if (state.coMode === "correct") {
    // what the expected interval could plausibly be: the average gap between requests
    let observed = "";
    if (v && v.hasTime) {
      const rec = (x: SeriesView) => x.raw ?? x;
      const spanMs = rec(v.all).cols[rec(v.all).cols.length - 1].t1 - rec(v.all).cols[0].t0;
      const gap = (x: SeriesView) => fmt((spanMs * UNIT_NS.ms) / UNIT_NS[state.unit] / rec(x).h.totalCount);
      observed =
        ` Average gap between ${v.noun} here, all senders combined: ${gap(v.all)}` +
        (v.per.length > 1 ? ` (${v.per.map((x) => `${x.name} ${gap(x)}`).join(", ")})` : "") +
        ". With N senders the per-sender interval is N times longer.";
    }
    row.append(
      durationField(
        "Expected interval",
        "co",
        state.co > 0 ? fmt(state.co) : "",
        (raw) => (state.co = raw),
        { placeholder: "e.g. 10ms" },
        `The gap between two sends the load generator was meant to keep, per sender (not a latency). ${BARE_NUMBER_HINT}` + observed
      )
    );
  }
  const dirty = !!(state.range || state.series || state.coMode === "correct");
  const reset = el("button", { type: "button", class: "ghost reset" }, icon(ICONS.reset, 14), "Reset");
  reset.title = "Clear the time range, the series and the correction";
  reset.disabled = !dirty;
  reset.onclick = () => {
    state.range = null;
    state.series = "";
    state.co = 0;
    delete state.rejected.co;
    if (state.coMode === "correct") state.coMode = "unchecked";
    render();
  };
  row.append(el("div", { class: "toolbar-end" }, reset));
  const wrap = el("div", { class: "toolbar", role: "group", "aria-label": "Filters" }, row);
  if (state.coError) wrap.append(el("p", { class: "error" }, state.coError));
  return wrap;
};

/** Shown while a file is read: the bytes decoded so far, straight from the workers. */
const progressCard = () => {
  const p = state.progress;
  const pct = p && p.total ? Math.round((100 * p.bytes) / p.total) : 0;
  return el(
    "section",
    { class: "dropzone" },
    icon(ICONS.upload, 28),
    el("h2", {}, `Decoding… ${pct}%`),
    el("progress", { value: String(p?.bytes ?? 0), max: String(p?.total ?? 1), "aria-label": "Decoding progress" }),
    el("p", { class: "sub" }, `${fmtCount(p?.histograms ?? 0)} histograms so far. The page stays responsive while it works.`)
  );
};

/** The view of the current selection, or null while its numbers are being computed. */
const viewNow = (main: HTMLElement): { v: View | null; agg: Agg | null } => {
  const cur = current;
  if (!cur) return { v: null, agg: null };
  const sel = selectionOf();
  const agg = aggs.get(aggKeyOf(sel)) ?? null;
  if (!agg) return { v: null, agg: null };
  const v = cur.pipe.view(sel, main.clientWidth, agg, {
    setRange: (range) => {
      state.range = range;
      render();
    },
    setSeries: (name) => {
      state.series = name;
      render();
    },
  });
  return { v, agg };
};

/** The key of a control across re-renders: its data-focus, else its name. Re-rendering rebuilds every control. */
const focusKeyOf = (e: Element) => e.getAttribute("data-focus") ?? e.getAttribute("aria-label") ?? e.textContent?.trim().slice(0, 80) ?? "";

// dev only: ?perf=1 records the phases of each render in window.__phases (js-total, style-layout, render-total)
const PERF_LOG = import.meta.env.DEV && new URLSearchParams(location.search).has("perf");
// the query phases of the workers (qlog in workers/pool.ts) go to window.__qphases in the same mode
if (PERF_LOG) (window as unknown as { __qphases?: unknown[] }).__qphases = [];
const phaseLog = (name: string, t: number) => {
  if (!PERF_LOG) return;
  const w = window as unknown as { __phases?: { name: string; ms: number; at: number }[] };
  (w.__phases ??= []).push({ name, ms: performance.now() - t, at: performance.now() });
};

function render() {
  const tRender = performance.now();
  hideTip();
  const scroll = window.scrollY;
  // the control that has the focus now is given it back after the rebuild, unless it was left by Tab
  const active = document.activeElement;
  const focused = active instanceof HTMLElement && app.contains(active) ? active : null;
  const focusKey = focused ? focusKeyOf(focused) : null;
  const textField = focused instanceof HTMLInputElement && focused.type === "text";
  const committed = keepFocusOnce;
  keepFocusOnce = false;
  // main is the page's landmark: the skip link and the empty and loading states land on it too
  const page = el("main", { id: "main", class: "page", tabindex: "-1", "data-focus": "page" });
  app.replaceChildren(header(), page);
  if (state.error) {
    // an alert is spoken when it first appears, not again on every re-render
    const fresh = state.error !== shownError;
    shownError = state.error;
    page.append(el("p", { class: "error", role: fresh ? "alert" : undefined }, state.error));
  } else shownError = "";
  let verdict: { label: string } | null = null;
  const ds = state.ds;
  if (state.busy) {
    page.append(progressCard());
  } else if (!ds) {
    page.append(emptyState());
  } else {
    const main = el("div", { class: "view" });
    page.append(main);
    const sel = selectionOf();
    const key = aggKeyOf(sel);
    const { v, agg } = viewNow(main);
    state.coError = agg ? agg.coError : "";
    if (!agg) {
      // the numbers for this selection are being computed; they land in render() when ready
      main.append(el("p", { class: "empty card" }, failures.get(key) ?? "Working out the numbers for this selection…"));
      requestAgg();
    }
    page.insertBefore(filters(ds, v), main);
    if (state.range) {
      // the app bar is sticky: the way out of a zoom stays in reach wherever the page is scrolled
      const tf = v?.timeFmt ?? fmtClock;
      const chip = el(
        "button",
        { type: "button", class: "zoom-chip", title: "Show the whole file again (Esc)", "data-focus": "zoom-chip" },
        icon(ICONS.zoomOut, 14),
        el("span", {}, `Zoomed: ${tf(state.range[0])} – ${tf(state.range[1])}`),
        el("span", { class: "zoom-chip-action" }, "Reset zoom")
      );
      chip.onclick = resetRange;
      app.querySelector(".topbar-inner")!.insertBefore(chip, app.querySelector(".topbar .actions"));
    }
    if (agg) {
      main.replaceChildren();
      const tDash = performance.now();
      if (v) verdict = renderDashboard(main, v);
      else main.append(el("p", { class: "empty card" }, "No request recorded in this selection."));
      phaseLog("dashboard-build", tDash);
    }
  }
  phaseLog("js-total", tRender);
  if (PERF_LOG) {
    // forced style and layout of the new DOM, measured apart from the JS above
    const tLayout = performance.now();
    void app.offsetHeight;
    phaseLog("style-layout", tLayout);
    phaseLog("render-total", tRender);
  }
  // the verdict is spoken when it changes (never while it reads "Checking")
  const said = verdictAnnouncement(lastVerdict, verdict);
  lastVerdict = said.last;
  if (said.text) announce("live-verdict", said.text);
  // a control that is not there yet (a zoomed chart is still being computed) gets the focus when it appears
  const onPage = focused?.id === "main"; // the fallback, not a control the user chose
  if (focused !== null && !onPage) pendingFocus = null; // the user has moved on
  const wanted = focusKey !== null && !onPage && shouldRestoreFocus(textField ? "text" : "other", committed) ? focusKey : pendingFocus;
  if (wanted !== null) {
    const byKey = new Map<string, HTMLElement>();
    for (const e of app.querySelectorAll<HTMLElement>("[data-focus], button, select, input, main, [tabindex='0']")) {
      const k = focusKeyOf(e);
      if (!byKey.has(k)) byKey.set(k, e);
    }
    if (byKey.has(wanted)) {
      byKey.get(wanted)!.focus({ preventScroll: true });
      pendingFocus = null;
    } else {
      pendingFocus = wanted;
      byKey.get("page")?.focus({ preventScroll: true });
    }
  }
  window.scrollTo(0, scroll);
}

window.addEventListener("keydown", (e) => {
  if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]")) return;
  if (e.key === "Escape" && state.range) resetRange();
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  if (e.dataTransfer?.files.length) loadFiles(e.dataTransfer.files);
});
window.addEventListener("paste", (e) => {
  if (e.target instanceof Element && e.target.closest("input, textarea")) return;
  const text = e.clipboardData?.getData("text") ?? "";
  if (text.trim()) loadText("pasted histogram", text);
});
let resizeTimer = 0;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(render, 150);
});
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", render);

// A populated page is easier to judge than an empty one: start on the simulated log.
loadSample();
