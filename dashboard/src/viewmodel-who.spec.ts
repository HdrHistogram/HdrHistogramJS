// Side by side, the identical-series note, the burn rate and the worst intervals, and the scope
// line. Values in µs; threshold 100 ms; target 99% (1% may be slower).
import { describe, expect, it } from "vitest";
import { dashboardModel } from "./viewmodel";
import { oneSeries, viewOf, type Counts, type SeriesInput } from "./testing/view";

const THRESHOLD = 100_000;
const FAST = 50_000;
const SLOW = 200_000;
const ALL_FAST: Counts = [[FAST, 1000]];
/** 980 fast, 20 slow: 2% slower, twice the budget. */
const TWO_PCT: Counts = [
  [FAST, 980],
  [SLOW, 20],
];
/** 995 fast, 5 slow. */
const HALF: Counts = [
  [FAST, 995],
  [SLOW, 5],
];

const modelOf = (series: SeriesInput[], extra: Partial<Parameters<typeof viewOf>[0]> = {}) =>
  dashboardModel(viewOf({ series, threshold: THRESHOLD, target: 99, ...extra }));

/** Three series with one interval each: auth fine, checkout 2% slower, search half a percent. */
const three = (): SeriesInput[] => [
  { name: "auth", intervals: [ALL_FAST] },
  { name: "checkout", intervals: [TWO_PCT] },
  { name: "search", intervals: [HALF] },
];

describe("side by side", () => {
  it("title 'Side by side, worst first' with several series, 'Percentiles' with one", () => {
    expect(modelOf(three()).compare.title).toBe("Side by side, worst first");
    expect(modelOf([oneSeries("api", ALL_FAST)]).compare.title).toBe("Percentiles");
  });

  it("rows: the merged row first, then the series, worst (lowest share) first", () => {
    const rows = modelOf(three()).compare.rows;
    expect(rows.map((r) => r.name)).toEqual(["All series, merged", "checkout", "search", "auth"]);
  });

  it("with one series there is no merged row", () => {
    expect(modelOf([oneSeries("api", ALL_FAST)]).compare.rows.map((r) => r.name)).toEqual(["api"]);
  });

  it("drill only on the series rows, and only with several series", () => {
    const rows = modelOf(three()).compare.rows;
    expect(rows.map((r) => r.drill)).toEqual([false, true, true, true]);
    expect(modelOf([oneSeries("api", ALL_FAST)]).compare.rows[0].drill).toBe(false);
  });

  it("status per row: ✓ (good) when it meets the objective, ✕ (critical) when it does not", () => {
    const statuses = modelOf(three()).compare.rows.map((r) => r.status);
    expect(statuses).toEqual([
      { cls: "good", glyph: "✓", title: "Meets 99% within 100 ms" },
      { cls: "critical", glyph: "✕", title: "Misses 99% within 100 ms" },
      { cls: "good", glyph: "✓", title: "Meets 99% within 100 ms" },
      { cls: "good", glyph: "✓", title: "Meets 99% within 100 ms" },
    ]);
  });

  it("status is '?' (neutral) for a series too small to judge alone", () => {
    const small: Counts = [
      [FAST, 95],
      [SLOW, 5],
    ];
    const rows = modelOf([
      { name: "big", intervals: [[[FAST, 9000]]] },
      { name: "small", intervals: [small] },
    ]).compare.rows;
    expect(rows.find((r) => r.name === "small")!.status).toEqual({
      cls: "neutral",
      glyph: "?",
      title: "Too few requests to judge 99%",
    });
  });

  it("status is null when the verdict is not judged", () => {
    const rows = modelOf([oneSeries("api", [[FAST, 9]])]).compare.rows;
    expect(rows[0].status).toBeNull();
  });

  it("sub: names the ✓/✕ rule against the objective, and no '?' note when every row is judged", () => {
    expect(modelOf(three()).compare.sub).toBe(
      "As recorded. Each row on its own against 99% within 100 ms: ✓ pass, ✕ fail. The dashed mark on the strip is 100 ms. Select a series name to focus the whole page on it."
    );
  });

  it("sub: names '? not judged' in words when some row is too small", () => {
    const small: Counts = [
      [FAST, 95],
      [SLOW, 5],
    ];
    const sub = modelOf([
      { name: "big", intervals: [[[FAST, 9000]]] },
      { name: "small", intervals: [small] },
    ]).compare.sub;
    expect(sub).toContain("Each row on its own against 99% within 100 ms: ✓ pass, ✕ fail, ? not judged (too few to judge). ");
  });

  it("sub: a corrected view says the smaller figure under each value is as recorded", () => {
    const sub = modelOf([oneSeries("api", ALL_FAST)], { co: 1_000_000 }).compare.sub;
    expect(sub.startsWith("Corrected for coordinated omission (1000 ms); the smaller figure under each value is as recorded. ")).toBe(true);
  });

  it("the strip is shown from 1150 px, and its width is the window less 820 px, kept in 180..420", () => {
    expect(modelOf([oneSeries("api", ALL_FAST)], { W: 1150 })).toMatchObject({ compare: { showStrip: true, stripW: 330 } });
    expect(modelOf([oneSeries("api", ALL_FAST)], { W: 1149 }).compare.showStrip).toBe(false);
    expect(modelOf([oneSeries("api", ALL_FAST)], { W: 1200 }).compare.stripW).toBe(380);
    expect(modelOf([oneSeries("api", ALL_FAST)], { W: 5000 }).compare.stripW).toBe(420);
    expect(modelOf([oneSeries("api", ALL_FAST)], { W: 1150 }).compare.stripW).toBe(330);
  });

  it("the strip scale: lo is the view's lower bound, hi is 1.25× the view's domain top", () => {
    const v = viewOf({ series: [oneSeries("api", TWO_PCT)], threshold: THRESHOLD, target: 99 });
    const c = dashboardModel(v).compare;
    expect(c.lo).toBe(v.lo);
    expect(c.hi).toBe(v.hi * 1.25);
    expect(c.threshold).toBe(THRESHOLD);
  });

  it("headers: Series, Requests, p50, p90, p99, p99.9, Max, 'Within 100 ms'", () => {
    expect(modelOf(three()).compare.headers).toEqual(["Series", "Requests", "p50", "p90", "p99", "p99.9", "Max", "Within 100 ms"]);
  });

  it("row cells: count, percentiles, max and the share within, as recorded (no correction)", () => {
    const merged = modelOf(three()).compare.rows[0];
    expect(merged.count).toBe("3,000");
    // 2,975 of 3,000 within: 99.1666…%, floored (never rounded up to a comforting figure)
    expect(merged.within).toEqual({ main: "99.16%", recorded: undefined });
    expect(merged.pcts.map((c) => c.main)).toEqual(["50 ms", "50 ms", "50 ms", "200 ms"]);
    expect(merged.max).toBe("200 ms");
  });

  it("corrected cells carry the recorded value under the corrected one", () => {
    // 990 values at 50 ms and 10 stalls of 1 s, corrected at a 150 ms interval (see the trust tests).
    const stalls: Counts = [
      [FAST, 990],
      [1_000_000, 10],
    ];
    const row = modelOf([oneSeries("api", stalls)], { co: 150_000 }).compare.rows[0];
    expect(row.pcts[2]).toEqual({ main: "851 ms", recorded: "50 ms" });
    expect(row.within).toEqual({ main: "94.2%", recorded: "99.0%" });
  });
});

describe("identical series (twins)", () => {
  it("two series with identical bins and totals -> a twins note naming both", () => {
    const note = modelOf([
      { name: "a", intervals: [ALL_FAST] },
      { name: "b", intervals: [ALL_FAST] },
    ]).compare.twinsNote;
    expect(note).toEqual({
      strong: "a and b hold exactly the same histograms. ",
      text: "The file probably logs the same data twice, so the merged figures count it twice.",
    });
  });

  it("the same total but different values -> no twins note", () => {
    const other: Counts = [[SLOW, 1000]];
    expect(
      modelOf([
        { name: "a", intervals: [ALL_FAST] },
        { name: "b", intervals: [other] },
      ]).compare.twinsNote
    ).toBeNull();
  });

  it("the same bins in every time interval but one -> no twins note", () => {
    expect(
      modelOf([
        { name: "a", intervals: [ALL_FAST, ALL_FAST] },
        { name: "b", intervals: [ALL_FAST, TWO_PCT] },
      ]).compare.twinsNote
    ).toBeNull();
  });
});

describe("burn rate and worst intervals", () => {
  // three one-second intervals: clean, 2% slower, 1% slower
  const timeline = (): SeriesInput[] => [
    {
      name: "api",
      intervals: [ALL_FAST, TWO_PCT, [[FAST, 990], [SLOW, 10]]],
    },
  ];

  it("burn points: t0, bad share and rate (bad share / allowed) for every interval", () => {
    const { points } = modelOf(timeline()).burn;
    expect(points.map((p) => p.t0)).toEqual([0, 1000, 2000]);
    expect(points[0].badShare).toBe(0);
    expect(points[1].badShare).toBeCloseTo(0.02, 12);
    expect(points[2].badShare).toBeCloseTo(0.01, 12);
    expect(points[1].rate).toBeCloseTo(2, 9);
    expect(points[2].rate).toBeCloseTo(1, 9);
  });

  it("maxRate is the highest burn rate across intervals", () => {
    expect(modelOf(timeline()).burn.maxRate).toBeCloseTo(2, 9);
  });

  it("burn table: interval start, share slower, burn rate 'x.xx×'", () => {
    expect(modelOf(timeline()).burn.table).toEqual({
      head: ["Interval start", "Share slower", "Burn rate"],
      rows: [
        ["+0 s", "0.0%", "0.00×"],
        ["+1 s", "2.0%", "2.00×"],
        ["+2 s", "1.0%", "1.00×"],
      ],
    });
  });

  it("worst rows: only intervals with a slow request, highest rate first", () => {
    const { worst } = modelOf(timeline());
    expect(worst.rows.map((r) => r[0])).toEqual(["+1 s", "+2 s"]);
  });

  it("worst rows with one series: no culprit column", () => {
    expect(modelOf(timeline()).worst).toEqual({
      head: ["Start", "Share slower", "p99", "Max"],
      rows: [
        ["+1 s", "2.0%", "200 ms", "200 ms"],
        ["+2 s", "1.0%", "50 ms", "200 ms"],
      ],
    });
  });

  it("worst rows with several series: the culprit column names the series with its own share", () => {
    const series: SeriesInput[] = [
      { name: "a", intervals: [ALL_FAST, [[FAST, 990], [SLOW, 10]], ALL_FAST] },
      { name: "b", intervals: [ALL_FAST, TWO_PCT, ALL_FAST] },
    ];
    const { worst } = modelOf(series);
    expect(worst.head).toEqual(["Start", "Share slower", "Worst series (its own share)", "p99", "Max"]);
    // interval 1 merged: 30 of 2,000 slower (1.5%); b is the worst series there, at 2.0%
    expect(worst.rows).toEqual([["+1 s", "1.5%", "b (2.0%)", "200 ms", "200 ms"]]);
  });

  it("the worst share has one decimal, and the burn table keeps two decimals in the rate", () => {
    const { worst, burn } = modelOf(timeline());
    expect(worst.rows[0][1]).toBe("2.0%");
    expect(burn.table.rows[1][2]).toBe("2.00×");
  });
});

describe("scope and how", () => {
  it("scope: 'all N series merged' for the merged view, the series name otherwise", () => {
    expect(modelOf(three()).scope).toBe("all 3 series merged");
    expect(modelOf([oneSeries("api", ALL_FAST)]).scope).toBe("api");
  });

  it("how: 'Corrected for coordinated omission (…)' when corrected, 'As recorded' otherwise", () => {
    expect(modelOf([oneSeries("api", ALL_FAST)]).how).toBe("As recorded");
    expect(modelOf([oneSeries("api", ALL_FAST)], { co: 1_000_000 }).how).toBe("Corrected for coordinated omission (1000 ms)");
  });

  it("no SLO: sloPlaceholder passes through, and no budget or burn rate is judged", () => {
    const m = modelOf([oneSeries("api", ALL_FAST)], { sloPlaceholder: true });
    expect(m.sloPlaceholder).toBe(true);
    expect(m.checks.some((c) => c.title.startsWith("Error budget"))).toBe(false);
  });
});
