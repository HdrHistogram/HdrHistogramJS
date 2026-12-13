// The verdict: what the performance engineer reads first. Specification of the product rules.
// Values are in µs; the SLO threshold is 100 ms, the target 99%, so 1% of requests may be slower.
import { describe, expect, it } from "vitest";
import { dashboardModel } from "./viewmodel";
import { histogramOf, oneSeries, pendingRow, refusedRow, rowAt, viewOf, correctedOf, type Counts, type SeriesInput } from "./testing/view";

const THRESHOLD = 100_000; // 100 ms
const TARGET = 99;
const FAST: number = 50_000; // 50 ms, within the threshold
const SLOW: number = 200_000; // 200 ms, over it

/** 1000 requests, 995 within the threshold: budget half used. */
const HALF_BUDGET: Counts = [
  [FAST, 995],
  [SLOW, 5],
];
/** 1000 requests, 990 within: exactly at the target, the whole budget used. */
const AT_TARGET: Counts = [
  [FAST, 990],
  [SLOW, 10],
];
/** 1000 requests, 980 within: twice the budget. */
const OVERSPENT: Counts = [
  [FAST, 980],
  [SLOW, 20],
];
/** 1000 requests, 950 within: misses on its own. */
const MISSES: Counts = [
  [FAST, 950],
  [SLOW, 50],
];

const statusOf = (series: SeriesInput[], extra: Partial<Parameters<typeof viewOf>[0]> = {}) =>
  dashboardModel(viewOf({ series, threshold: THRESHOLD, target: TARGET, ...extra })).hero.status;

describe("verdict: states, in precedence order", () => {
  it("no SLO threshold typed -> neutral 'No SLO set, so no verdict'", () => {
    const m = dashboardModel(viewOf({ series: [oneSeries("api", HALF_BUDGET)], threshold: THRESHOLD, target: TARGET, sloPlaceholder: true }));
    expect(m.hero.status).toEqual({ cls: "neutral", icon: "?", label: "No SLO set, so no verdict" });
  });

  it("unit unknown and not confirmed -> neutral, the block message is the label", () => {
    const block = "Unit of the values unknown: no verdict until you confirm it";
    const status = statusOf([oneSeries("api", HALF_BUDGET)], { unitNote: { text: "x", warn: true, block } });
    expect(status).toEqual({ cls: "neutral", icon: "?", label: block });
  });

  it("unit contradicts the log and not confirmed -> neutral with the block message", () => {
    const block = "The chosen unit (ms) contradicts the log (s): no verdict until you confirm the unit";
    const status = statusOf([oneSeries("api", HALF_BUDGET)], { unitNote: { text: "x", warn: true, block } });
    expect(status).toEqual({ cls: "neutral", icon: "?", label: block });
  });

  it("unit contradicts the log but is CONFIRMED -> a real verdict is given (decision b)", () => {
    const unitNote = { text: "values read as ms, as you confirmed, although the log points to s.", warn: true, block: null };
    const status = statusOf([oneSeries("api", HALF_BUDGET)], { unitNote });
    expect(status).toEqual({ cls: "good", icon: "✓", label: "Meets 99% within 100 ms" });
  });

  it("target allows 9 slow requests (999 requests at 99%) -> neutral 'Too few requests to judge 99%'", () => {
    const counts: Counts = [
      [FAST, 990],
      [SLOW, 9],
    ];
    expect(statusOf([oneSeries("api", counts)])).toEqual({ cls: "neutral", icon: "?", label: "Too few requests to judge 99%" });
  });

  it("target allows exactly 10 slow requests (1,000 at 99%) -> judged", () => {
    expect(statusOf([oneSeries("api", AT_TARGET)])).toEqual({ cls: "warning", icon: "!", label: "Meets 99% within 100 ms, with little headroom" });
  });

  it("share exactly at target -> meets, with the whole budget used (not over)", () => {
    const m = dashboardModel(viewOf({ series: [oneSeries("api", AT_TARGET)], threshold: THRESHOLD, target: TARGET }));
    expect(m.hero.status.cls).toBe("warning");
    expect(m.budgetUsed).toBeCloseTo(1, 12);
    expect(m.budgetUsed > 1).toBe(false);
  });

  it("budget exceeded -> critical 'Misses 99% within 100 ms'", () => {
    expect(statusOf([oneSeries("api", OVERSPENT)])).toEqual({ cls: "critical", icon: "✕", label: "Misses 99% within 100 ms" });
  });

  it("merged met, a judgeable series misses -> critical naming it with its own share (decision a)", () => {
    const fast: Counts = [[FAST, 9000]];
    const slowSeries: Counts = [
      [FAST, 980],
      [SLOW, 20],
    ];
    const status = statusOf([
      { name: "fast", intervals: [fast] },
      { name: "checkout", intervals: [slowSeries] },
    ]);
    expect(status).toEqual({
      cls: "critical",
      icon: "✕",
      label: "checkout misses 99% within 100 ms (98.0%). Merged over all series it is met",
    });
  });

  it("verdict flips across the sensitivity rows -> neutral, naming where it misses and where it meets", () => {
    const meets = rowAt(1_000, histogramOf(HALF_BUDGET), THRESHOLD);
    const misses = rowAt(10_000, histogramOf(MISSES), THRESHOLD);
    const status = statusOf([oneSeries("api", HALF_BUDGET)], { co: 1_000, sensitivity: [meets, misses] });
    expect(status).toEqual({
      cls: "neutral",
      icon: "?",
      label: "Verdict depends on the expected interval: misses 99% within 100 ms at 10 ms; meets it at 1 ms",
    });
  });

  it("pending sensitivity row -> neutral 'Checking how much the verdict depends on the expected interval…'", () => {
    const current = rowAt(1_000, correctedOf(histogramOf(HALF_BUDGET), 1_000), THRESHOLD);
    const status = statusOf([oneSeries("api", HALF_BUDGET)], { co: 1_000, sensitivity: [current, pendingRow(2_000)] });
    expect(status).toEqual({
      cls: "neutral",
      icon: "?",
      label: "Checking how much the verdict depends on the expected interval…",
    });
  });

  it("'too few' beats a pending sensitivity row", () => {
    const counts: Counts = [
      [FAST, 990],
      [SLOW, 9],
    ];
    const status = statusOf([oneSeries("api", counts)], { co: 1_000, sensitivity: [pendingRow(1_000)] });
    expect(status.label).toBe("Too few requests to judge 99%");
  });

  it("unit block beats 'too few' and a pending row", () => {
    const counts: Counts = [[FAST, 9]];
    const block = "Unit of the values unknown: no verdict until you confirm it";
    const status = statusOf([oneSeries("api", counts)], { unitNote: { text: "x", warn: true, block }, co: 1_000, sensitivity: [pendingRow(1_000)] });
    expect(status.label).toBe(block);
  });

  it("a sensitivity row exactly at the target meets it (it counts for the flip, not against it)", () => {
    const exact = rowAt(1_000, histogramOf([[FAST, 990], [SLOW, 10]]), THRESHOLD);
    const misses = rowAt(10_000, histogramOf(MISSES), THRESHOLD);
    const status = statusOf([oneSeries("api", HALF_BUDGET)], { co: 1_000_000, sensitivity: [exact, misses] });
    expect(status.label).toBe("Verdict depends on the expected interval: misses 99% within 100 ms at 10 ms; meets it at 1 ms");
  });

  it("pending beats a flip", () => {
    const meets = rowAt(1_000, histogramOf(HALF_BUDGET), THRESHOLD);
    const misses = rowAt(10_000, histogramOf(MISSES), THRESHOLD);
    const status = statusOf([oneSeries("api", HALF_BUDGET)], { co: 1_000, sensitivity: [meets, misses, pendingRow(2_000)] });
    expect(status.label).toBe("Checking how much the verdict depends on the expected interval…");
  });

  it("a flip beats an exceeded budget", () => {
    const meets = rowAt(1_000, histogramOf(HALF_BUDGET), THRESHOLD);
    const misses = rowAt(10_000, histogramOf(MISSES), THRESHOLD);
    const status = statusOf([oneSeries("api", OVERSPENT)], { co: 1_000, sensitivity: [meets, misses] });
    expect(status.label).toMatch(/^Verdict depends on the expected interval/);
  });

  it("merged over budget, and a series over budget too -> 'Misses' (the series line is not used)", () => {
    const status = statusOf([
      { name: "a", intervals: [OVERSPENT] },
      { name: "b", intervals: [OVERSPENT] },
    ]);
    expect(status).toEqual({ cls: "critical", icon: "✕", label: "Misses 99% within 100 ms" });
  });

  it("a series too small to judge does not fail the verdict (its own target allows under 10)", () => {
    const small: Counts = [
      [FAST, 95],
      [SLOW, 5],
    ];
    const status = statusOf([
      { name: "big", intervals: [[[FAST, 9000]]] },
      { name: "small", intervals: [small] },
    ]);
    expect(status).toEqual({ cls: "good", icon: "✓", label: "Meets 99% within 100 ms, merged (some series are too small to judge alone)" });
  });

  it("two judgeable series that both miss are named worst first", () => {
    const status = statusOf([
      { name: "a", intervals: [[[FAST, 980], [SLOW, 20]]] },
      { name: "b", intervals: [[[FAST, 960], [SLOW, 40]]] },
      { name: "c", intervals: [[[FAST, 9000]]] },
    ]);
    expect(status).toEqual({
      cls: "critical",
      icon: "✕",
      label: "b misses 99% within 100 ms (96.0%); a misses 99% within 100 ms (98.0%). Merged over all series it is met",
    });
  });

  it("a series exactly at the target is not named as failing", () => {
    const status = statusOf([
      { name: "exact", intervals: [[[FAST, 990], [SLOW, 10]]] },
      { name: "fast", intervals: [[[FAST, 9000]]] },
    ]);
    expect(status).toEqual({ cls: "good", icon: "✓", label: "Meets 99% within 100 ms, merged and for every series on its own" });
  });

  it("budget above 75% and met -> warning 'Meets 99% within 100 ms, with little headroom'", () => {
    const counts: Counts = [
      [FAST, 992],
      [SLOW, 8],
    ];
    expect(statusOf([oneSeries("api", counts)])).toEqual({ cls: "warning", icon: "!", label: "Meets 99% within 100 ms, with little headroom" });
  });

  it("met, every series judged on its own -> good, with the suffix 'merged and for every series on its own'", () => {
    const status = statusOf([
      { name: "a", intervals: [[[FAST, 2000]]] },
      {
        name: "b",
        intervals: [
          [
            [FAST, 1995],
            [SLOW, 5],
          ],
        ],
      },
    ]);
    expect(status).toEqual({ cls: "good", icon: "✓", label: "Meets 99% within 100 ms, merged and for every series on its own" });
  });

  it("single series met -> good with no suffix", () => {
    expect(statusOf([oneSeries("api", HALF_BUDGET)])).toEqual({ cls: "good", icon: "✓", label: "Meets 99% within 100 ms" });
  });

  it("zero recorded requests -> neutral 'Too few' verdict, no throw (NaN figure not asserted)", () => {
    expect(statusOf([oneSeries("api", [])])).toEqual({ cls: "neutral", icon: "?", label: "Too few requests to judge 99%" });
  });
});

describe("verdict: notes and hero text", () => {
  const heroOf = (series: SeriesInput[], extra: Partial<Parameters<typeof viewOf>[0]> = {}) =>
    dashboardModel(viewOf({ series, threshold: THRESHOLD, target: TARGET, ...extra })).hero;

  it("hero label: 'Requests within 100 ms · api · as recorded' for one series", () => {
    expect(heroOf([oneSeries("api", HALF_BUDGET)]).label).toBe("Requests within 100 ms · api · as recorded");
  });

  it("hero label: 'all 2 series merged' for several series", () => {
    const hero = heroOf([
      { name: "a", intervals: [HALF_BUDGET] },
      { name: "b", intervals: [HALF_BUDGET] },
    ]);
    expect(hero.label).toBe("Requests within 100 ms · all 2 series merged · as recorded");
  });

  it("hero label, jHiccup: the noun is 'samples'", () => {
    expect(heroOf([oneSeries("api", HALF_BUDGET)], { jHiccup: true }).label).toBe("Samples within 100 ms · api · as recorded");
  });

  it("hero label, corrected: 'corrected for coordinated omission (1 ms)'", () => {
    const hero = heroOf([oneSeries("api", HALF_BUDGET)], { co: 1_000 });
    expect(hero.label).toBe("Requests within 100 ms · api · corrected for coordinated omission (1 ms)");
  });

  it("hero label with no SLO: 'p99 · scope · how' and the figure is the p99", () => {
    const hero = heroOf([oneSeries("api", HALF_BUDGET)], { sloPlaceholder: true });
    expect(hero.label).toBe("p99 · api · as recorded");
    expect(hero.figure).toBe("50 ms");
  });

  it("hero detail with no SLO asks for a threshold, the chart line being the file's own p99", () => {
    const hero = heroOf([oneSeries("api", HALF_BUDGET)], { sloPlaceholder: true });
    expect(hero.detail).toBe(
      "Type your SLO threshold above to get a verdict. Until then the charts draw a reference line at 100 ms (this file's own p99, rounded up)."
    );
  });

  it("hero figure is the merged share, with the decimals that show how far from 100% it is", () => {
    expect(heroOf([oneSeries("api", HALF_BUDGET)]).figure).toBe("99.50%");
  });

  it("hero detail, recorded and judged: 'N of M requests were slower; the target allows K (x to spare).'", () => {
    expect(heroOf([oneSeries("api", HALF_BUDGET)]).detail).toBe("5 of 1,000 requests were slower; the target allows 10 (5 to spare).");
  });

  it("hero detail, recorded and over budget: '(x too many)'", () => {
    expect(heroOf([oneSeries("api", OVERSPENT)]).detail).toBe("20 of 1,000 requests were slower; the target allows 10 (10 too many).");
  });

  it("hero detail, corrected: the share slower once corrected, and how many were really recorded", () => {
    // 990 values at 50 ms and 10 stalls of 1 s. At a 150 ms expected interval each stall adds the
    // synthetic 850, 700, 550, 400 and 250 ms samples (100 ms is not reached): 5 each, 50 in all.
    // Within 100 ms: 990 of 1,050. (Synthetic samples at exactly the threshold are kept out of the
    // data on purpose: the library's buckets put them on the other side of it, see the findings.)
    const stalls: Counts = [
      [FAST, 990],
      [1_000_000, 10],
    ];
    const hero = heroOf([oneSeries("api", stalls)], { co: 150_000 });
    expect(hero.detail).toBe(
      "5.7% of requests slower once corrected, which is about 57 of the 1,000 requests actually recorded; the target allows 10 (47 too many)."
    );
  });

  it("hero detail, too few to judge: 'On M requests, a T% target allows only K slow ones…'", () => {
    const counts: Counts = [
      [FAST, 990],
      [SLOW, 9],
    ];
    expect(heroOf([oneSeries("api", counts)]).detail).toBe(
      "On 999 requests, a 99% target allows only 9 slow ones: too few to judge, one outlier flips it."
    );
  });

  it("hero detail, unit block: 'X is only right if the values really are in the chosen unit…'", () => {
    const block = "The chosen unit (ms) contradicts the log (s): no verdict until you confirm the unit";
    expect(heroOf([oneSeries("api", HALF_BUDGET)], { unitNote: { text: "x", warn: true, block } }).detail).toBe(
      '99.50% is only right if the values really are in the chosen unit. See "Unit" on the right.'
    );
  });

  it("unit contradicted and confirmed: the 'rests on a unit the log contradicts' note is shown", () => {
    const unitNote = { text: "values read as ms, as you confirmed, although the log points to s.", warn: true, block: null };
    expect(heroOf([oneSeries("api", HALF_BUDGET)], { unitNote }).notes).toEqual([
      { strong: "This verdict rests on a unit the log contradicts. ", text: 'See "Unit" on the right.' },
    ]);
  });

  it("merged met, a series fails, no flip -> the 'merges all series' note", () => {
    const hero = heroOf([
      { name: "fast", intervals: [[[FAST, 9000]]] },
      { name: "checkout", intervals: [[[FAST, 980], [SLOW, 20]]] },
    ]);
    expect(hero.notes).toEqual([
      {
        text: "The big figure merges all series, which hides the failing one. It only counts as a pass if the SLO is defined over all services together.",
      },
    ]);
  });

  it("merged met, a series fails and the verdict flips -> note 'At 1 ms, <series> misses it on its own (share)'", () => {
    // co = 1 s is above every value here, so the correction adds nothing: the shares are the recorded ones.
    const co = 1_000_000;
    const meets = rowAt(co, histogramOf(HALF_BUDGET), THRESHOLD);
    const misses = rowAt(co * 10, histogramOf(MISSES), THRESHOLD);
    const hero = heroOf(
      [
        { name: "fast", intervals: [[[FAST, 9000]]] },
        { name: "checkout", intervals: [[[FAST, 980], [SLOW, 20]]] },
      ],
      { co, sensitivity: [meets, misses] }
    );
    expect(hero.status.cls).toBe("neutral");
    expect(hero.notes).toEqual([{ strong: "At 1000 ms, checkout misses it on its own (98.0%).", text: "" }]);
  });

  it("no series note when every series passes", () => {
    const hero = heroOf([
      { name: "a", intervals: [[[FAST, 2000]]] },
      { name: "b", intervals: [HALF_BUDGET.map(([v, n]) => [v, n * 2]) as Counts] },
    ]);
    expect(hero.notes).toEqual([]);
  });

  it("objective string: '99% within 100 ms'", () => {
    expect(heroOf([oneSeries("api", HALF_BUDGET)]).label).toContain("within 100 ms");
    expect(dashboardModel(viewOf({ series: [oneSeries("api", HALF_BUDGET)], threshold: THRESHOLD, target: TARGET })).objective).toBe(
      "99% within 100 ms"
    );
  });

  it("headline figure stays the MERGED share when one series misses (decision a): '99.80%'", () => {
    const hero = heroOf([
      { name: "fast", intervals: [[[FAST, 9000]]] },
      { name: "checkout", intervals: [[[FAST, 980], [SLOW, 20]]] },
    ]);
    expect(hero.figure).toBe("99.80%");
    expect(hero.status.cls).toBe("critical");
  });
});

describe("refused sensitivity rows: the caveat note", () => {
  // the typed interval is 1 s: the correction adds nothing to HALF_BUDGET, so its shares are the recorded ones.
  // Unless `bare`, a computed 4 s row is there too, so that a refused row is not "every other row".
  const withRows = (rows: ReturnType<typeof refusedRow>[], extra: Partial<Parameters<typeof viewOf>[0]> = {}, bare = false) =>
    dashboardModel(
      viewOf({
        series: [oneSeries("api", HALF_BUDGET)],
        threshold: THRESHOLD,
        target: TARGET,
        co: 1_000_000,
        sensitivity: [
          rowAt(1_000_000, histogramOf(HALF_BUDGET), THRESHOLD),
          ...(bare ? [] : [rowAt(4_000_000, histogramOf(HALF_BUDGET), THRESHOLD)]),
          ...rows,
        ],
        ...extra,
      })
    );

  it("corrected, judged, one refused row below the typed interval -> notes[0] 'Not checked at 25 ms…that small'", () => {
    expect(withRows([refusedRow(25_000)]).hero.notes[0]).toEqual({
      strong: "Not checked at 25 ms: too costly to correct in the browser. ",
      text: "The verdict may not hold for an expected interval that small.",
    });
  });
  it("two refused rows -> 'Not checked at 25 ms and 50 ms' and 'expected intervals that small' (plural)", () => {
    expect(withRows([refusedRow(25_000), refusedRow(50_000)]).hero.notes[0]).toEqual({
      strong: "Not checked at 25 ms and 50 ms: too costly to correct in the browser. ",
      text: "The verdict may not hold for expected intervals that small.",
    });
  });
  it("refused rows not all below the typed interval -> neutral wording, no 'that small'", () => {
    expect(withRows([refusedRow(25_000), refusedRow(2_000_000)]).hero.notes[0]).toEqual({
      strong: "Not checked at 25 ms and 2000 ms: too costly to correct in the browser. ",
      text: "The verdict may not hold for the expected intervals not checked.",
    });
  });
  it("the caveat is the first note, before the unit note", () => {
    const unitNote = { text: "values read as ms, as you confirmed, although the log points to s.", warn: true, block: null };
    const notes = withRows([refusedRow(25_000)], { unitNote }).hero.notes;
    expect(notes.map((n) => n.strong)).toEqual(["Not checked at 25 ms: too costly to correct in the browser. ", "This verdict rests on a unit the log contradicts. "]);
  });

  it("a judged 'Meets' verdict keeps its cls, icon and label; the caveat carries the warning", () => {
    const m = withRows([refusedRow(25_000)]);
    expect(m.hero.status).toEqual({ cls: "good", icon: "✓", label: "Meets 99% within 100 ms" });
  });

  it("neutral for another reason (flip) with refused rows, corrected and an SLO -> caveat still shown", () => {
    const meets = rowAt(1_000_000, histogramOf(HALF_BUDGET), THRESHOLD);
    const misses = rowAt(10_000_000, histogramOf(MISSES), THRESHOLD);
    const m = dashboardModel(
      viewOf({ series: [oneSeries("api", HALF_BUDGET)], threshold: THRESHOLD, target: TARGET, co: 1_000_000, sensitivity: [meets, misses, refusedRow(25_000)] })
    );
    expect(m.hero.status.cls).toBe("neutral");
    expect(m.hero.notes[0].strong).toBe("Not checked at 25 ms: too costly to correct in the browser. ");
  });

  it("neutral pending with refused rows -> caveat shown", () => {
    const m = withRows([pendingRow(2_000_000), refusedRow(25_000)]);
    expect(m.hero.status.label).toBe("Checking how much the verdict depends on the expected interval…");
    expect(m.hero.notes[0].strong).toBe("Not checked at 25 ms: too costly to correct in the browser. ");
  });

  it("neutral unit block with refused rows -> caveat shown", () => {
    const block = "Unit of the values unknown: no verdict until you confirm it";
    const m = withRows([refusedRow(25_000)], { unitNote: { text: "x", warn: true, block } });
    expect(m.hero.status.label).toBe(block);
    expect(m.hero.notes[0].strong).toBe("Not checked at 25 ms: too costly to correct in the browser. ");
  });

  it("neutral too few with refused rows -> caveat shown", () => {
    const tiny: Counts = [[FAST, 9]];
    const m = dashboardModel(
      viewOf({
        series: [oneSeries("api", tiny)],
        threshold: THRESHOLD,
        target: TARGET,
        co: 1_000_000,
        sensitivity: [rowAt(1_000_000, histogramOf(tiny), THRESHOLD), rowAt(4_000_000, histogramOf(tiny), THRESHOLD), refusedRow(25_000)],
      })
    );
    expect(m.hero.status.label).toBe("Too few requests to judge 99%");
    expect(m.hero.notes[0].strong).toBe("Not checked at 25 ms: too costly to correct in the browser. ");
  });

  it("no SLO (placeholder) with refused rows -> no caveat", () => {
    expect(withRows([refusedRow(25_000)], { sloPlaceholder: true }).hero.notes).toEqual([]);
  });

  it("no refused row -> no caveat", () => {
    expect(withRows([pendingRow(2_000_000)]).hero.notes).toEqual([]);
  });

  it("every other row refused (typed one computed) -> 'None of the other intervals could be checked…'", () => {
    expect(withRows([refusedRow(25_000), refusedRow(50_000)], {}, true).hero.notes[0]).toEqual({
      strong: "None of the other intervals could be checked: too costly to correct in the browser. ",
      text: "The verdict rests on the interval you typed alone.",
    });
  });
});

describe("a 100% target: no Infinity or NaN can be printed", () => {
  const hundred = { threshold: THRESHOLD, target: 100 };
  // every string the model holds (the series objects are skipped: they hold histograms)
  const stringsOf = (x: unknown, out: string[] = []): string[] => {
    if (typeof x === "string") out.push(x);
    else if (Array.isArray(x)) x.forEach((y) => stringsOf(y, out));
    else if (x && typeof x === "object")
      for (const [k, y] of Object.entries(x)) if (k !== "series") stringsOf(y, out);
    return out;
  };

  it("100% target, every request fast: allowed 0, 'Too few requests to judge 100%', no throw", () => {
    const m = dashboardModel(viewOf({ series: [oneSeries("api", [[FAST, 1000]])], ...hundred }));
    expect(m.allowedCount).toBe(0);
    expect(m.hero.status).toEqual({ cls: "neutral", icon: "?", label: "Too few requests to judge 100%" });
  });

  it("100% target with a slow request: no string of the model contains 'Infinity' or 'NaN' (plain and corrected)", () => {
    const plain = dashboardModel(viewOf({ series: [oneSeries("api", HALF_BUDGET)], ...hundred }));
    const corr = dashboardModel(viewOf({ series: [oneSeries("api", HALF_BUDGET)], ...hundred, co: 150_000 }));
    const two = dashboardModel(viewOf({ series: [{ name: "a", intervals: [HALF_BUDGET, OVERSPENT] }, { name: "b", intervals: [OVERSPENT, HALF_BUDGET] }], ...hundred }));
    for (const m of [plain, corr, two]) {
      const bad = stringsOf(m).filter((s) => /Infinity|NaN/.test(s));
      expect(bad).toEqual([]);
    }
  });

  it("100% target burn table: a clean interval reads '0.00×', an interval with a slow request reads '-'", () => {
    const m = dashboardModel(viewOf({ series: [{ name: "api", intervals: [[[FAST, 1000]], [[FAST, 999], [SLOW, 1]]] }], ...hundred }));
    expect(m.burn.table.rows).toEqual([
      ["+0 s", "0.0%", "0.00×"],
      ["+1 s", "0.1%", "-"],
    ]);
  });

  it("100% target hero detail: 'On N requests, a 100% target allows only 0 slow ones…'", () => {
    const m = dashboardModel(viewOf({ series: [oneSeries("api", HALF_BUDGET)], ...hundred }));
    expect(m.hero.detail).toBe("On 1,000 requests, a 100% target allows only 0 slow ones: too few to judge, one outlier flips it.");
  });
});

describe("SLO arithmetic from bucket counts", () => {
  it("budget used = (1 - share) / allowed: half the budget, and twice the budget when overspent", () => {
    expect(dashboardModel(viewOf({ series: [oneSeries("api", HALF_BUDGET)], threshold: THRESHOLD, target: TARGET })).budgetUsed).toBeCloseTo(0.5, 9);
    expect(dashboardModel(viewOf({ series: [oneSeries("api", OVERSPENT)], threshold: THRESHOLD, target: TARGET })).budgetUsed).toBeCloseTo(2, 9);
  });

  it("a corrected budget is spent on the corrected share (5 ms interval example: 5.7×)", () => {
    // 990 at 50 ms and 10 stalls of 1 s, at a 150 ms interval: corrected share 990/1050 (see the hero tests)
    const stalls: Counts = [
      [FAST, 990],
      [1_000_000, 10],
    ];
    const m = dashboardModel(viewOf({ series: [oneSeries("api", stalls)], threshold: THRESHOLD, target: TARGET, co: 150_000 }));
    expect(m.budgetUsed).toBeCloseTo(60 / 10.5, 9);
    expect(m.requests).toBe(1000);
  });

  it("a series with 9 allowed slow requests (999 requests) is not judged alone, even when it misses", () => {
    const status = statusOf([
      { name: "big", intervals: [[[FAST, 9000]]] },
      { name: "small", intervals: [[[FAST, 979], [SLOW, 20]]] },
    ]);
    expect(status).toEqual({ cls: "good", icon: "✓", label: "Meets 99% within 100 ms, merged (some series are too small to judge alone)" });
  });

  it("90% over 100 requests allows exactly 10 slow ones (exact arithmetic, not 9 from float loss)", () => {
    const counts: Counts = [
      [FAST, 91],
      [SLOW, 9],
    ];
    const m = dashboardModel(viewOf({ series: [oneSeries("api", counts)], threshold: THRESHOLD, target: 90 }));
    expect(m.allowedCount).toBe(10);
  });

  // The allowed count must be exact for every target the page can take: at each one, the request
  // counts that allow exactly 9, 10 and 11 slow requests (requests × (100 - target) / 100 = k).
  it.each([
    [90, 90, 100, 110],
    [95, 180, 200, 220],
    [99, 900, 1_000, 1_100],
    [99.9, 9_000, 10_000, 11_000],
    [99.99, 90_000, 100_000, 110_000],
    [99.999, 900_000, 1_000_000, 1_100_000],
  ])("target %s: requests %s, %s and %s allow exactly 9, 10 and 11 slow ones", (target, r9, r10, r11) => {
    const allowedAt = (requests: number) => {
      const counts: Counts = [
        [FAST, requests - 1],
        [SLOW, 1],
      ];
      return dashboardModel(viewOf({ series: [oneSeries("api", counts)], threshold: THRESHOLD, target })).allowedCount;
    };
    expect(allowedAt(r9)).toBe(9);
    expect(allowedAt(r10)).toBe(10);
    expect(allowedAt(r11)).toBe(11);
  });

  it("a target with four decimals is read exactly: 90.0002% over 1,000,000 requests allows exactly 99,998", () => {
    // 90.0002 × 10^4 is 900002.0000000001 in floats: rounding it up would read the target as 90.0003
    const counts: Counts = [
      [FAST, 999_999],
      [SLOW, 1],
    ];
    const m = dashboardModel(viewOf({ series: [oneSeries("api", counts)], threshold: THRESHOLD, target: 90.0002 }));
    expect(m.allowedCount).toBe(99_998);
  });

  it("the verdict at exactly 10 allowed for 99.9% (10,000 requests) is judged, the budget is exactly used, not over", () => {
    const counts: Counts = [
      [FAST, 9_990],
      [SLOW, 10],
    ];
    const m = dashboardModel(viewOf({ series: [oneSeries("api", counts)], threshold: THRESHOLD, target: 99.9 }));
    expect(m.budgetUsed).toBe(1);
    expect(m.hero.status).toEqual({ cls: "warning", icon: "!", label: "Meets 99.9% within 100 ms, with little headroom" });
  });

  it("a series that allows exactly 10 slow ones at 90% (100 requests) is judged alone and fails at 11 slow", () => {
    const status = statusOf(
      [
        { name: "big", intervals: [[[FAST, 9000]]] },
        {
          name: "edge",
          intervals: [
            [
              [FAST, 89],
              [SLOW, 11],
            ],
          ],
        },
      ],
      { target: 90 }
    );
    expect(status.label).toBe("edge misses 90% within 100 ms (89.0%). Merged over all series it is met");
  });

  it("the target allows 264K: the exact count 264,000 at 99.9% over 264,000,000 requests", () => {
    const counts: Counts = [
      [FAST, 263_999_000],
      [SLOW, 1_000],
    ];
    const m = dashboardModel(viewOf({ series: [oneSeries("api", counts)], threshold: THRESHOLD, target: 99.9 }));
    expect(m.allowedCount).toBe(264_000);
    expect(m.hero.detail).toContain("the target allows 264K");
  });

  it("a series with exactly 10 allowed slow requests (1,000 requests) is judged alone and fails", () => {
    const status = statusOf([
      { name: "big", intervals: [[[FAST, 9000]]] },
      { name: "edge", intervals: [[[FAST, 980], [SLOW, 20]]] },
    ]);
    expect(status.cls).toBe("critical");
  });
});
