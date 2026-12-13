// The accessibility rules that do not need a DOM: keyboard range selection on a chart, the verdict
// announcement (a live region that must not repeat itself or speak "Checking"), the text of a
// chart's summary and of its cursor readout, the words behind the status marks, and where focus
// goes after a re-render. The DOM wiring is checked in the browser (see the report).
import { describe, expect, it } from "vitest";
import { parseDuration } from "./format";
import { BARE_NUMBER_HINT, burnSeries, chartSummary, cursorReadout, markWord, pageWorthyRef, shouldRestoreFocus, stepCursor, verdictAnnouncement, zoomBounds } from "./a11y";

const start = { at: null, anchor: null };

describe("keyboard range selection on a chart", () => {
  it("the first arrow places the cursor at the edge in that direction", () => {
    expect(stepCursor(start, "ArrowRight", false, 5).cursor).toEqual({ at: 0, anchor: null });
    expect(stepCursor(start, "ArrowLeft", false, 5).cursor).toEqual({ at: 4, anchor: null });
  });

  it("arrows move one interval and stop at both ends", () => {
    expect(stepCursor({ at: 1, anchor: null }, "ArrowRight", false, 5).cursor.at).toBe(2);
    expect(stepCursor({ at: 1, anchor: null }, "ArrowLeft", false, 5).cursor.at).toBe(0);
    expect(stepCursor({ at: 0, anchor: null }, "ArrowLeft", false, 5).cursor.at).toBe(0);
    expect(stepCursor({ at: 4, anchor: null }, "ArrowRight", false, 5).cursor.at).toBe(4);
  });

  it("Home and End jump to the first and last interval", () => {
    expect(stepCursor({ at: 3, anchor: null }, "Home", false, 5).cursor.at).toBe(0);
    expect(stepCursor({ at: 1, anchor: null }, "End", false, 5).cursor.at).toBe(4);
  });

  it("Shift plus arrow keeps the first position as the anchor and extends from there", () => {
    const a = stepCursor({ at: 2, anchor: null }, "ArrowRight", true, 9).cursor;
    expect(a).toEqual({ at: 3, anchor: 2 });
    expect(stepCursor(a, "ArrowRight", true, 9).cursor).toEqual({ at: 4, anchor: 2 });
  });

  it("a plain arrow after a selection drops the anchor", () => {
    expect(stepCursor({ at: 4, anchor: 2 }, "ArrowLeft", false, 9).cursor).toEqual({ at: 3, anchor: null });
  });

  it("Enter zooms to the selected interval span, in either direction", () => {
    expect(stepCursor({ at: 5, anchor: 2 }, "Enter", false, 9).zoom).toEqual([2, 5]);
    expect(stepCursor({ at: 2, anchor: 5 }, "Enter", false, 9).zoom).toEqual([2, 5]);
  });

  it("Enter without a selection does nothing and is not handled", () => {
    const r = stepCursor({ at: 2, anchor: null }, "Enter", false, 9);
    expect(r.zoom).toBeNull();
    expect(r.handled).toBe(false);
  });

  it("Escape cancels a pending selection first, and passes through when there is none", () => {
    const cancel = stepCursor({ at: 5, anchor: 2 }, "Escape", false, 9);
    expect(cancel).toEqual({ cursor: { at: 5, anchor: null }, zoom: null, handled: true });
    expect(stepCursor({ at: 5, anchor: null }, "Escape", false, 9).handled).toBe(false);
  });

  it("keys it does not use are not handled, and a chart with no intervals ignores them", () => {
    expect(stepCursor({ at: 2, anchor: null }, "a", false, 9).handled).toBe(false);
    expect(stepCursor(start, "ArrowRight", false, 0).handled).toBe(false);
  });

  it("zoomBounds spans whole intervals: from the first start to the start of the next one", () => {
    expect(zoomBounds([10, 20, 30, 40], 1, 2)).toEqual([20, 40]);
    expect(zoomBounds([10, 20, 30, 40], 2, 3)).toEqual([30, 50]); // last interval: extrapolated by its width
    expect(zoomBounds([10], 0, 0)).toEqual([10, 11]);
  });
});

describe("the verdict announcement", () => {
  it("announces a new verdict once", () => {
    const first = verdictAnnouncement(null, { label: "Misses 99%" });
    expect(first).toEqual({ text: "Misses 99%", last: "Misses 99%" });
    expect(verdictAnnouncement(first.last, { label: "Misses 99%" })).toEqual({ text: null, last: "Misses 99%" });
  });

  it("does not speak the transient Checking label, and keeps the last spoken verdict", () => {
    const r = verdictAnnouncement("Meets 99%", { label: "Checking how much the verdict depends on the expected interval…" });
    expect(r).toEqual({ text: null, last: "Meets 99%" });
  });

  it("announces the verdict that follows a check", () => {
    expect(verdictAnnouncement("Meets 99%", { label: "Misses 99%" }).text).toBe("Misses 99%");
  });

  it("says nothing while there is no verdict", () => {
    expect(verdictAnnouncement("Meets 99%", null)).toEqual({ text: null, last: "Meets 99%" });
  });
});

describe("chart summaries and readouts", () => {
  it("names every line with its highest value and where it occurs", () => {
    const s = chartSummary(
      [
        { name: "auth", pts: [[0, 5], [1, 9], [2, 7]] },
        { name: "search", pts: [[0, 1], [2, 3]] },
      ],
      (x) => `t${x}`,
      (y) => `${y} ms`
    );
    expect(s).toBe("2 lines. auth: highest 9 ms at t1. search: highest 3 ms at t2.");
  });

  it("drops non-finite points and says so when there is nothing to draw", () => {
    expect(chartSummary([{ name: "a", pts: [[0, NaN]] }], String, String)).toBe("No data to chart.");
    expect(chartSummary([{ name: "a", pts: [[0, NaN], [1, 4]] }], String, (y) => `${y}`)).toBe("One line. a: highest 4 at 1.");
  });

  it("reads out the cursor position and each line's value there", () => {
    expect(cursorReadout("10:03:20", [{ name: "auth", value: "9 ms" }, { name: "search", value: "12 ms" }])).toBe(
      "10:03:20: auth 9 ms; search 12 ms"
    );
  });
});

describe("status marks have a text alternative", () => {
  it("maps each mark kind to a word", () => {
    expect(markWord("good")).toBe("Pass");
    expect(markWord("ok")).toBe("Pass");
    expect(markWord("warning")).toBe("Caution");
    expect(markWord("warn")).toBe("Caution");
    expect(markWord("critical")).toBe("Fail");
    expect(markWord("alert")).toBe("Fail");
    expect(markWord("neutral")).toBe("Not judged");
    expect(markWord("info")).toBe("Note");
  });
});

describe("focus after a re-render", () => {
  it("a text field that loses focus on Tab is not pulled back by its own change event", () => {
    expect(shouldRestoreFocus("text", false)).toBe(false);
    expect(shouldRestoreFocus("text", true)).toBe(true);
    expect(shouldRestoreFocus("other", false)).toBe(true);
  });
});

describe("the burn-rate chart only gets finite numbers", () => {
  it("keeps the finite points and drops Infinity and NaN ones", () => {
    const r = burnSeries(
      [
        { t0: 1, rate: 0.5 },
        { t0: 2, rate: Infinity },
        { t0: 3, rate: NaN },
        { t0: 4, rate: 2 },
      ],
      99
    );
    expect(r.points).toEqual([
      [1, 0.5],
      [4, 2],
    ]);
    expect(r.reason).toBeNull();
  });

  it("with no finite point, says why there is nothing to draw (a 100% target allows no slow request)", () => {
    const r = burnSeries([{ t0: 1, rate: Infinity }], 100);
    expect(r.points).toEqual([]);
    expect(r.reason).toContain("100%");
    expect(r.reason).not.toMatch(/Infinity|NaN/);
  });

  it("with no intervals at all, gives a reason too", () => {
    expect(burnSeries([], 99).reason).toBe("No interval has a finite burn rate to draw.");
  });

  it("the 14.4x page-worthy reference is drawn only for a finite maximum at or above 14.4", () => {
    expect(pageWorthyRef(20)).toBe(true);
    expect(pageWorthyRef(14.4)).toBe(true);
    expect(pageWorthyRef(Infinity)).toBe(false);
    expect(pageWorthyRef(NaN)).toBe(false);
    expect(pageWorthyRef(3)).toBe(false);
  });
});

describe("the bare-number hint in the duration fields", () => {
  it("says a number without a unit is read as milliseconds, which is what the parser does", () => {
    expect(BARE_NUMBER_HINT).toContain("milliseconds");
    expect(parseDuration("100", "us")).toBe(100_000); // 100 ms, in a log recorded in microseconds
  });
});
