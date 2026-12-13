// The trust checklist, the KPI strip and the sensitivity table. Values in µs; threshold 100 ms;
// target 99%. Data is kept away from bucket boundaries (see the findings in the report).
import { describe, expect, it } from "vitest";
import { dashboardModel } from "./viewmodel";
import { histogramOf, oneSeries, pendingRow, refusedRow, rowAt, viewOf, UNIT_OK, type Counts, type SeriesInput } from "./testing/view";

const THRESHOLD = 100_000;
const FAST = 50_000;
const SLOW = 200_000;
/** 1000 requests, 995 within: half the budget. */
const HALF: Counts = [
  [FAST, 995],
  [SLOW, 5],
];
/** 1000 requests, 980 within: twice the budget. */
const OVER: Counts = [
  [FAST, 980],
  [SLOW, 20],
];
/** 1000 requests, 992 within: 80% of the budget. */
const EIGHTY: Counts = [
  [FAST, 992],
  [SLOW, 8],
];
/** 990 values at 50 ms and 10 stalls of 1 s: a 150 ms interval adds 5 synthetic samples per stall. */
const STALLS: Counts = [
  [FAST, 990],
  [1_000_000, 10],
];

const checksOf = (series: SeriesInput[], extra: Partial<Parameters<typeof viewOf>[0]> = {}) =>
  dashboardModel(viewOf({ series, threshold: THRESHOLD, target: 99, ...extra })).checks;

describe("trust checklist: Unit", () => {
  it("kind is warn when the log contradicts the unit (and the user confirmed it)", () => {
    const unitNote = { text: "values read as ms, as you confirmed, although the log points to s.", warn: true, block: null };
    const [unit] = checksOf([oneSeries("api", HALF)], { unitNote });
    expect(unit).toEqual({ kind: "warn", title: "Unit", body: ["Values read as ms, as you confirmed, although the log points to s."] });
  });

  it("kind is info when the unit is a guess", () => {
    const unitNote = { text: 'values read as ms, a guess: the log says so. Check "Recorded unit".', warn: false, block: null };
    const [unit] = checksOf([oneSeries("api", HALF)], { unitNote });
    expect(unit.kind).toBe("info");
  });

  it("kind is ok when the unit is set by the user and not contradicted", () => {
    const [unit] = checksOf([oneSeries("api", HALF)], { unitNote: UNIT_OK });
    expect(unit).toEqual({ kind: "ok", title: "Unit", body: ["Values read as ms, as you set it."] });
  });
});

describe("trust checklist: coordinated omission", () => {
  it("recorded mode: ok 'corrected when recorded', 'As you declared…'", () => {
    const co = checksOf([oneSeries("api", HALF)], { coMode: "recorded" })[1];
    expect(co).toEqual({
      kind: "ok",
      title: "Coordinated omission: corrected when recorded",
      body: ["As you declared. No further correction is applied here."],
    });
  });

  it("jHiccup recorded mode: the body says jHiccup records with an expected interval", () => {
    const co = checksOf([oneSeries("api", HALF)], { coMode: "recorded", jHiccup: true })[1];
    expect(co.body).toEqual(["jHiccup records with an expected interval, so no further correction is applied here."]);
  });

  it("mode 'correct' without an interval typed yet: warn 'not checked', asks for the interval", () => {
    const co = checksOf([oneSeries("api", HALF)], { coMode: "correct", co: 0 })[1];
    expect(co).toEqual({
      kind: "warn",
      title: "Coordinated omission: not checked",
      body: ["Type the expected interval between requests to apply the correction."],
    });
  });

  it("mode 'unchecked': warn 'not checked', the tail is understated", () => {
    const co = checksOf([oneSeries("api", HALF)], { coMode: "unchecked" })[1];
    expect(co).toEqual({
      kind: "warn",
      title: "Coordinated omission: not checked",
      body: [
        'If the load generator waited for each response before sending the next, the tail above is understated. Say how the data was recorded under "Coordinated omission".',
      ],
    });
  });

  it("corrected, p99 ratio 17: alert 'p99 is 17× higher once corrected', with recorded and corrected figures", () => {
    const co = checksOf([oneSeries("api", STALLS)], { co: 150_000 })[1];
    expect(co.kind).toBe("alert");
    expect(co.title).toBe("Coordinated omission: p99 is 17× higher once corrected");
    // 851 ms: the library's 3-digit bucket value for the 850 ms synthetic sample, not 850 exactly.
    expect(co.body[0]).toBe("p99 50 ms as recorded, 851 ms corrected. Within 100 ms: 99.0% as recorded, 94.2% corrected.");
  });

  it("corrected, p99 ratio 1.2: warn", () => {
    // 990 values at 10 ms and 10 at 22 ms, at a 10 ms interval: each 22 ms value adds a 12 ms sample,
    // so p99 goes from 10 ms to 12 ms.
    const data: Counts = [
      [10_000, 990],
      [22_000, 10],
    ];
    const co = checksOf([oneSeries("api", data)], { co: 10_000 })[1];
    expect(co.kind).toBe("warn");
    expect(co.title).toBe("Coordinated omission: p99 is 1.2× higher once corrected");
  });

  it("corrected, no visible correction: info 'no visible correction at 100 ms' and 'not evidence of absence'", () => {
    const flat: Counts = [[FAST, 1000]];
    const co = checksOf([oneSeries("api", flat)], { co: 100_000 })[1];
    expect(co.kind).toBe("info");
    expect(co.title).toBe("Coordinated omission: no visible correction at 100 ms");
    expect(co.body[0]).toBe(
      "p99 50 ms → 50 ms. That is not evidence of absence: an interval of 100 ms only fills in stalls longer than 100 ms."
    );
  });

  it("the verdict-card pointer is the last body line when corrected", () => {
    const flat: Counts = [[FAST, 1000]];
    const co = checksOf([oneSeries("api", flat)], { co: 100_000 })[1];
    expect(co.body[co.body.length - 1]).toBe("How much this depends on the interval is shown in the verdict card.");
  });
});

describe("trust checklist: error budget", () => {
  it("is not shown when the verdict is not judged (no SLO)", () => {
    const titles = checksOf([oneSeries("api", HALF)], {}).map((c) => c.title);
    expect(titles).toContain("Error budget: 50% used");
    const placeholder = checksOf([oneSeries("api", HALF)], { sloPlaceholder: true }).map((c) => c.title);
    expect(placeholder.some((t) => t.startsWith("Error budget"))).toBe(false);
  });

  it("under 75%: ok, 'Error budget: 50% used'", () => {
    const budget = checksOf([oneSeries("api", HALF)]).find((c) => c.title.startsWith("Error budget"))!;
    expect(budget.title).toBe("Error budget: 50% used");
    expect(budget.kind).toBe("ok");
    expect(budget.body).toEqual([]);
  });

  it("above 75%: warn, the meter tone is warning", () => {
    const budget = checksOf([oneSeries("api", EIGHTY)]).find((c) => c.title.startsWith("Error budget"))!;
    expect(budget.title).toBe("Error budget: 80% used");
    expect(budget.kind).toBe("warn");
    expect(budget.meter!.tone).toBe("warning");
  });

  it("overspent: alert, 'Error budget: 2× the budget spent', meter over with a 100% tick", () => {
    const budget = checksOf([oneSeries("api", OVER)]).find((c) => c.title.startsWith("Error budget"))!;
    expect(budget.title).toBe("Error budget: 2× the budget spent");
    expect(budget.kind).toBe("alert");
    expect(budget.meter).toMatchObject({ tone: "critical", over: true, scaleTop: "2×" });
    expect(budget.meter!.budgetAtPct).toBeCloseTo(50, 6);
    expect(budget.meter!.widthPct).toBeCloseTo(100, 6);
  });

  it("under budget, the meter is 0-100% with the tick at 100%", () => {
    const meter = checksOf([oneSeries("api", HALF)]).find((c) => c.title.startsWith("Error budget"))!.meter!;
    expect(meter.widthPct).toBeCloseTo(50, 6);
    expect(meter.budgetAtPct).toBe(100);
    expect(meter.scaleTop).toBe("100%");
    expect(meter.over).toBe(false);
    expect(meter.ariaLabel).toBe("50% of the error budget used");
  });

  it("overspent meter scales to ceil(budget) (at least 2) and the tick is where the budget ends", () => {
    // 5.7 times the budget (the stall data at a 150 ms interval): scale 0-6×
    const budget = checksOf([oneSeries("api", STALLS)], { co: 150_000 }).find((c) => c.title.startsWith("Error budget"))!;
    expect(budget.meter!.scaleTop).toBe("6×");
    expect(budget.meter!.budgetAtPct).toBeCloseTo(100 / 6, 6);
    expect(budget.meter!.widthPct).toBeCloseTo((5.714285714 / 6) * 100, 4);
  });

  it("body says 'Estimate from the corrected distribution.' only when corrected", () => {
    const budget = checksOf([oneSeries("api", STALLS)], { co: 150_000 }).find((c) => c.title.startsWith("Error budget"))!;
    expect(budget.body).toEqual(["Estimate from the corrected distribution."]);
  });
});

describe("KPI strip", () => {
  const tenIntervals = (counts: Counts): Counts[] => [...Array.from({ length: 9 }, (): Counts => []), counts];

  it("labels: 'Requests · <span>', Throughput, p50, p99, p99.9, Max (recorded values)", () => {
    const kpis = dashboardModel(viewOf({ series: [{ name: "api", intervals: tenIntervals(HALF) }], threshold: THRESHOLD, target: 99 })).kpis;
    expect(kpis).toEqual([
      { label: "Requests · 10 s", value: "1,000" },
      { label: "Throughput", value: "100/s" },
      { label: "p50", value: "50 ms" },
      { label: "p99", value: "50 ms" },
      { label: "p99.9", value: "200 ms" },
      { label: "Max", value: "200 ms" },
    ]);
  });

  it("corrected labels: 'p50 · corrected', 'p99 · corrected', 'p99.9 · corrected'", () => {
    const labels = dashboardModel(viewOf({ series: [oneSeries("api", STALLS)], threshold: THRESHOLD, target: 99, co: 150_000 })).kpis.map(
      (k) => k.label
    );
    expect(labels).toEqual(["Requests · 1 s", "Throughput", "p50 · corrected", "p99 · corrected", "p99.9 · corrected", "Max"]);
  });

  it("no Throughput and no span when the log has no time axis", () => {
    const kpis = dashboardModel(viewOf({ series: [oneSeries("api", HALF)], threshold: THRESHOLD, target: 99, hasTime: false })).kpis;
    expect(kpis.map((k) => k.label)).toEqual(["Requests", "p50", "p99", "p99.9", "Max"]);
  });

  it("the requests count is the RECORDED total, never the corrected one", () => {
    const kpis = dashboardModel(viewOf({ series: [oneSeries("api", STALLS)], threshold: THRESHOLD, target: 99, co: 150_000 })).kpis;
    expect(kpis[0].value).toBe("1,000");
  });

  it("noun 'samples' is capitalised for jHiccup", () => {
    const kpis = dashboardModel(viewOf({ series: [oneSeries("api", HALF)], threshold: THRESHOLD, target: 99, jHiccup: true, hasTime: false })).kpis;
    expect(kpis[0]).toEqual({ label: "Samples", value: "1,000" });
  });
});

describe("sensitivity table", () => {
  // the row's histogram: the rows are given here, so only their shares and p99 matter
  const corrected = (_co: number) => histogramOf(HALF);
  const view = (extra: Partial<Parameters<typeof viewOf>[0]>) =>
    dashboardModel(viewOf({ series: [oneSeries("api", HALF)], threshold: THRESHOLD, target: 99, ...extra })).sensitivity;

  it("null when no correction is on", () => {
    expect(view({ co: 0, sensitivity: [rowAt(1_000, corrected(1_000), THRESHOLD)] })).toBeNull();
  });

  it("null when every row is refused (nothing to show)", () => {
    expect(view({ co: 100_000, sensitivity: [refusedRow(25_000), refusedRow(50_000)] })).toBeNull();
  });

  it("caption and head: 'How much the answer depends…', 'Expected interval', 'Within 100 ms', 'p99'", () => {
    const s = view({ co: 100_000, sensitivity: [rowAt(100_000, corrected(100_000), THRESHOLD)] })!;
    expect(s.caption).toBe("How much the answer depends on the expected interval you typed");
    expect(s.head).toEqual(["Expected interval", "Within 100 ms", "p99"]);
  });

  it("the row at the typed interval is marked current and labelled '(yours)'", () => {
    const s = view({ co: 100_000, sensitivity: [rowAt(50_000, corrected(50_000), THRESHOLD), rowAt(100_000, corrected(100_000), THRESHOLD)] })!;
    expect(s.rows.map((r) => [r.expected, r.current])).toEqual([
      ["50 ms", false],
      ["100 ms (yours)", true],
    ]);
  });

  it("pending row: 'computing…', muted, no within or p99 values", () => {
    const s = view({ co: 100_000, sensitivity: [rowAt(100_000, corrected(100_000), THRESHOLD), pendingRow(200_000)] })!;
    expect(s.rows[1]).toMatchObject({ expected: "200 ms", muted: true, within: null, p99: null, stateText: "computing…" });
  });

  it("refused row: 'not computed: too many synthetic samples for the browser', muted", () => {
    const s = view({ co: 100_000, sensitivity: [rowAt(100_000, corrected(100_000), THRESHOLD), refusedRow(200_000)] })!;
    expect(s.rows[1]).toMatchObject({
      muted: true,
      within: null,
      p99: null,
      stateText: "not computed: too many synthetic samples for the browser",
    });
  });

  it("judged: each row's within cell carries ✓ or ✕ against the target", () => {
    const meets = rowAt(50_000, histogramOf(HALF), THRESHOLD);
    const misses = rowAt(100_000, histogramOf(OVER), THRESHOLD);
    const s = view({ co: 100_000, sensitivity: [meets, misses] })!;
    expect(s.rows.map((r) => r.within)).toEqual(["99.50% ✓", "98.0% ✕"]);
  });

  it("not judged: the within cell has no mark", () => {
    const flat: Counts = [[FAST, 5]];
    const s = dashboardModel(
      viewOf({ series: [oneSeries("api", flat)], threshold: THRESHOLD, target: 99, co: 100_000, sensitivity: [rowAt(100_000, histogramOf(flat), THRESHOLD)] })
    ).sensitivity!;
    expect(s.rows[0].within).toBe("100%");
  });

  it("p99 column is the row's own p99", () => {
    const s = view({ co: 100_000, sensitivity: [rowAt(100_000, histogramOf(HALF), THRESHOLD)] })!;
    expect(s.rows[0].p99).toBe("50 ms");
  });

  it("the verdict is still given when every row is refused", () => {
    const m = dashboardModel(viewOf({ series: [oneSeries("api", HALF)], threshold: THRESHOLD, target: 99, co: 1_000_000, sensitivity: [refusedRow(25_000)] }));
    expect(m.hero.status.cls).toBe("good");
  });
});

describe("trust checklist: input skipped", () => {
  const record = (file: string, line: number, reason: string) => ({ file, line, reason });
  const skippedOf = (total: number, first: ReturnType<typeof record>[]) => ({ total, first });

  it("no skipped lines: no Input entry", () => {
    const checks = checksOf([oneSeries("api", HALF)]);
    expect(checks.some((c) => c.title.startsWith("Input"))).toBe(false);
  });

  it("skipped lines: the first entry is a warn 'Input: N lines skipped' naming the first three, then +N more", () => {
    const first = [
      record("a.hlog", 4, "corrupt or truncated histogram payload"),
      record("a.hlog", 9, "not a histogram line"),
      record("b.hlog", 2, "timestamp is not a number"),
      record("b.hlog", 7, "not a histogram line"),
    ];
    const [input] = checksOf([oneSeries("api", HALF)], { skipped: skippedOf(25, first) });
    expect(input).toEqual({
      kind: "warn",
      title: "Input: 25 lines skipped",
      body: [
        "a.hlog, line 4: corrupt or truncated histogram payload",
        "a.hlog, line 9: not a histogram line",
        "b.hlog, line 2: timestamp is not a number",
        "+22 more",
      ],
    });
  });

  it("one skipped line reads '1 line skipped', and no '+N more' when every record is shown", () => {
    const [input] = checksOf([oneSeries("api", HALF)], { skipped: skippedOf(1, [record("a.hlog", 4, "not a histogram line")]) });
    expect(input).toEqual({ kind: "warn", title: "Input: 1 line skipped", body: ["a.hlog, line 4: not a histogram line"] });
  });
});
