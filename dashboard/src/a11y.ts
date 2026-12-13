// Accessibility rules that need no DOM, so they are unit-tested in node (a11y.spec.ts): keyboard
// range selection on a chart, the verdict announcement, chart summaries and cursor readouts, the
// words behind the status marks, and where focus goes after a re-render.

/** A keyboard cursor over a chart's intervals: `at` is where the cursor is, `anchor` where a selection started. */
export interface Cursor {
  at: number | null;
  anchor: number | null;
}

interface KeyResult {
  cursor: Cursor;
  /** Interval indices [lo, hi] to zoom into, when Enter confirmed a selection. */
  zoom: [number, number] | null;
  /** False for keys this rule does not use, so they keep their default meaning (Esc resets the zoom). */
  handled: boolean;
}

/** One keypress on a focused chart. Shift extends a selection from the anchor; Enter zooms to it; Escape cancels it first. */
export const stepCursor = (c: Cursor, key: string, shift: boolean, n: number): KeyResult => {
  const keep = (cursor: Cursor = c, zoom: [number, number] | null = null, handled = true): KeyResult => ({ cursor, zoom, handled });
  if (n < 1) return keep(c, null, false);
  const last = n - 1;
  const clamp = (i: number) => Math.min(last, Math.max(0, i));
  const moveTo = (to: number) => {
    const at = clamp(to);
    const anchor = shift ? (c.anchor ?? c.at ?? at) : null;
    return keep({ at, anchor });
  };
  switch (key) {
    case "ArrowLeft":
    case "ArrowRight": {
      // the first arrow places the cursor at the edge it points away from; later arrows step
      if (c.at === null) return keep({ at: key === "ArrowLeft" ? last : 0, anchor: null });
      return moveTo(c.at + (key === "ArrowRight" ? 1 : -1));
    }
    case "Home":
      return moveTo(0);
    case "End":
      return moveTo(last);
    case "Enter":
      if (c.anchor === null || c.at === null) return keep(c, null, false);
      return keep({ at: null, anchor: null }, [Math.min(c.anchor, c.at), Math.max(c.anchor, c.at)]);
    case "Escape":
      if (c.anchor === null) return keep(c, null, false);
      return keep({ at: c.at, anchor: null });
    default:
      return keep(c, null, false);
  }
};

/** The x span [from, to) of intervals lo..hi (inclusive): the last interval is as wide as the one before it. */
export const zoomBounds = (xs: number[], lo: number, hi: number): [number, number] => {
  const from = xs[lo];
  if (hi + 1 < xs.length) return [from, xs[hi + 1]];
  const width = xs.length > 1 ? xs[xs.length - 1] - xs[xs.length - 2] : 1;
  return [from, xs[hi] + width];
};

/**
 * What the polite verdict region should say now. Only a new verdict is spoken; the transient
 * "Checking…" label and a missing verdict are not, so a busy check does not repeat itself.
 */
export const verdictAnnouncement = (last: string | null, status: { label: string } | null): { text: string | null; last: string | null } => {
  if (!status || /^Checking/.test(status.label) || status.label === last) return { text: null, last };
  return { text: status.label, last: status.label };
};

/** The text of a chart's summary: each line with its highest value and where it occurs. */
export const chartSummary = (
  lines: { name: string; pts: [number, number][] }[],
  xFmt: (x: number) => string,
  yFmt: (y: number) => string
): string => {
  const real = lines
    .map((l) => ({ name: l.name, pts: l.pts.filter((p) => Number.isFinite(p[1])) }))
    .filter((l) => l.pts.length > 0);
  if (real.length === 0) return "No data to chart.";
  const parts = real.map((l) => {
    let best = l.pts[0];
    for (const p of l.pts) if (p[1] > best[1]) best = p;
    return `${l.name}: highest ${yFmt(best[1])} at ${xFmt(best[0])}`;
  });
  return `${real.length === 1 ? "One line" : `${real.length} lines`}. ${parts.join(". ")}.`;
};

/** What the cursor reads out at one interval: its position, then each line's value there. */
export const cursorReadout = (at: string, values: { name: string; value: string }[]): string =>
  `${at}: ${values.map((v) => `${v.name} ${v.value}`).join("; ")}`;

const MARK_WORDS: Record<string, string> = {
  good: "Pass",
  ok: "Pass",
  warning: "Caution",
  warn: "Caution",
  critical: "Fail",
  alert: "Fail",
  neutral: "Not judged",
  info: "Note",
};
/** The text alternative of a status mark (the glyph is hidden; colour is never the only cue). */
export const markWord = (kind: string): string => MARK_WORDS[kind] ?? "Note";

/**
 * Whether a re-render may move focus back to the control that had it. A text field commits its
 * value when it loses focus (Tab), and focus is already moving on: only an Enter keeps it there.
 */
export const shouldRestoreFocus = (kind: "text" | "other", committedByKey: boolean): boolean => kind !== "text" || committedByKey;

/** The hint under the duration fields: a bare number is milliseconds (the parser in format.ts does the same). */
export const BARE_NUMBER_HINT = "A number without a unit is read as milliseconds.";

/**
 * The burn-rate points a chart can draw. A rate is Infinity or NaN when the target allows no slow
 * request (100%): those points are dropped, and with none left the reason is given in a line.
 */
export const burnSeries = (
  points: { t0: number; rate: number }[],
  targetPct: number
): { points: [number, number][]; reason: string | null } => {
  const finite = points.filter((p) => Number.isFinite(p.t0) && Number.isFinite(p.rate)).map((p) => [p.t0, p.rate] as [number, number]);
  if (finite.length > 0) return { points: finite, reason: null };
  return {
    points: [],
    reason:
      targetPct >= 100
        ? "A 100% target allows no slow requests, so the burn rate has no value to draw."
        : "No interval has a finite burn rate to draw.",
  };
};

/** The 14.4× "page-worthy" reference line is drawn only for a finite maximum at or above it. */
export const pageWorthyRef = (maxRate: number): boolean => Number.isFinite(maxRate) && maxRate >= 14.4;
