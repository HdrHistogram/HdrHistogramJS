// The dashboard's verdict and its text, as plain data: no DOM, no globals. dashboard.ts draws
// this model; golden.spec.ts checks it against the golden baseline. The rules and the strings are
// the ones the page has always shown (moved here verbatim; history in docs/design-history.md).
import { fmtCount, fmtShare, fmtSpan } from "./format";
import type { SensitivityRow, View } from "./pipeline";
import type { SeriesView } from "./series";

type Tone ="good" | "warning" | "critical" | "neutral";
export interface Status {
  cls: Tone;
  icon: string;
  label: string;
}
/** A note: an optional bold lead-in, then plain text. */
export interface Note {
  strong?: string;
  text: string;
}
export interface Cell {
  main: string;
  /** the as-recorded value, shown beside the corrected one */
  recorded?: string;
}

interface HeroModel {
  label: string;
  figure: string;
  status: Status;
  detail: string;
  notes: Note[];
}

interface SensitivityModel {
  caption: string;
  head: string[];
  rows: { expected: string; current: boolean; muted: boolean; within: string | null; p99: string | null; stateText: string | null }[];
}

interface MeterModel {
  /** the bar's width, in % of the scale */
  widthPct: number;
  tone: Tone;
  ariaLabel: string;
  over: boolean;
  /** where the budget ends on the scale, in % (only when over) */
  budgetAtPct: number;
  scaleTop: string;
}

export interface CheckModel {
  kind: "ok" | "info" | "warn" | "alert";
  title: string;
  body: string[];
  meter?: MeterModel;
}

export interface CompareRow {
  name: string;
  /** the row is a button that focuses the page on the series */
  drill: boolean;
  status: { cls: "good" | "critical" | "neutral"; glyph: string; title: string } | null;
  count: string;
  pcts: Cell[];
  max: string;
  within: Cell;
  color: string;
  /** numbers for the range strip and the sparkline */
  p50: number;
  p99: number;
  maxValue: number;
  series: SeriesView;
}

interface CompareModel {
  title: string;
  sub: string;
  twinsNote: Note | null;
  headers: string[];
  rows: CompareRow[];
  showStrip: boolean;
  stripW: number;
  lo: number;
  hi: number;
  threshold: number;
}

interface BurnPoint {
  t0: number;
  badShare: number;
  rate: number;
}

interface WorstModel {
  head: string[];
  rows: string[][];
}

export interface DashboardModel {
  scope: string;
  how: string;
  objective: string;
  noun: string;
  corrected: boolean;
  judged: boolean;
  allJudged: boolean;
  requests: number;
  allowedCount: number;
  budgetUsed: number;
  hero: HeroModel;
  kpis: { label: string; value: string }[];
  sensitivity: SensitivityModel | null;
  checks: CheckModel[];
  compare: CompareModel;
  burn: { points: BurnPoint[]; maxRate: number; table: { head: string[]; rows: string[][] } };
  worst: WorstModel;
  /** the empty-state card of the budget section when no SLO is set */
  sloPlaceholder: boolean;
}

/** The percentiles the side-by-side table shows, and their names. */
const PERCENTILES = [50, 90, 99, 99.9];
const PCT_NAMES = ["p50", "p90", "p99", "p99.9"];

/** Recorded values at or below the threshold, read from the sparse bucket counts [value, count, ...]. */
// The last answer per bins array: a render that keeps the threshold (a target change, a zoom reset from
// cache, a series focus) reads the same columns again, and each scan is thousands of pairs.
const withinMemo = new WeakMap<Float64Array, { threshold: number; n: number }>();
const countWithin = (bins: Float64Array, threshold: number): number => {
  const m = withinMemo.get(bins);
  if (m && m.threshold === threshold) return m.n;
  let n = 0;
  for (let i = 0; i < bins.length && bins[i] <= threshold; i += 2) n += bins[i + 1];
  withinMemo.set(bins, { threshold, n });
  return n;
};

/**
 * The SLO target as exact integers: target% is T / scale, so the share allowed to be slower is
 * (D - T) / D with D = 100 × scale. Float arithmetic loses this: 1 - 90/100 is 0.09999999999999998,
 * and floor(100 × that) gives 9 where 10 is meant. Targets are decimal numbers, so scale is ten to
 * the number of decimals the target is written with.
 */
interface ExactTarget {
  T: number;
  D: number;
}
const exactTarget = (target: number): ExactTarget => {
  const decimals = (String(target).split(".")[1] ?? "").length;
  const scale = 10 ** decimals;
  return { T: Math.round(target * scale), D: 100 * scale };
};
/** How many of `total` requests the target allows to be slower: floor(total × (D - T) / D), in integers. */
const allowedOf = (total: number, { T, D }: ExactTarget): number => Number((BigInt(total) * BigInt(D - T)) / BigInt(D));
/**
 * The budget spent, as the fraction n / d: slower / (total × allowed share). Kept as whole numbers so
 * "over budget" and "three quarters spent" are compared exactly; the display divides once.
 */
const spentOf = (slower: number, total: number, { T, D }: ExactTarget) => ({
  n: BigInt(slower) * BigInt(D),
  d: BigInt(total) * BigInt(D - T),
});
/**
 * n / d as a number. With no allowance at all (a 100% target, d = 0) any spending is infinitely over
 * and no spending is nothing: never NaN.
 */
const ratioOf = (x: { n: bigint; d: bigint }): number => (x.d === 0n ? (x.n > 0n ? Infinity : 0) : Number(x.n) / Number(x.d));
/** A rate for printing: "x.xx×", or "-" when the target allows no slow request to be rated against. */
const rateText = (r: number): string => (Number.isFinite(r) ? `${r.toFixed(2)}×` : "-");

/** "a", "a and b", "a, b and c" */
const listOf = (xs: string[]): string => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
const ratio = (r: number) => (r >= 10 ? `${Math.round(r)}×` : `${Number(r.toFixed(1))}×`);

/** The dashboard's model of one view. */
export const dashboardModel = (v: View): DashboardModel => {
  const { threshold, target } = v.slo;
  const corrected = !!v.all.raw;
  const rec = (s: SeriesView) => s.raw ?? s; // the series as recorded
  // memoised per series: the sorts below call it per comparison, and each call scans the series' bins
  const shares = new Map<SeriesView, number>();
  const shareOf = (s: SeriesView) => {
    let sh = shares.get(s);
    if (sh === undefined) shares.set(s, (sh = countWithin(s.bins, threshold) / s.h.totalCount));
    return sh;
  };
  const exact = exactTarget(target);
  const goal = exact.T / exact.D; // a share at or above the goal meets the target (exact: see exactTarget)
  const meets = (sh: number) => sh >= goal;
  const N = v.noun;
  const requests = rec(v.all).h.totalCount;
  const share = shareOf(v.all);
  const allowedCount = allowedOf(requests, exact);
  const spentAll = spentOf(v.all.h.totalCount - countWithin(v.all.bins, threshold), v.all.h.totalCount, exact);
  const budgetUsed = ratioOf(spentAll);
  const overBudget = spentAll.n > spentAll.d;
  const aboveThreeQuarters = 4n * spentAll.n > 3n * spentAll.d;
  const objective = `${target}% within ${v.fmt(threshold)}`;

  // --- verdict -----------------------------------------------------------------------------
  const judged = !v.sloPlaceholder && allowedCount >= 10 && !v.unitNote.block;
  const canJudge = (s: SeriesView) => allowedOf(rec(s).h.totalCount, exact) >= 10;
  const failing =
    judged && v.per.length > 1 ? v.per.filter((s) => canJudge(s) && !meets(shareOf(s))).sort((a, b) => shareOf(a) - shareOf(b)) : [];
  const allJudged = v.per.every(canJudge);
  const sensRows = corrected ? v.coSensitivity() : [];
  const sens = sensRows.filter((s) => !isNaN(s.share));
  const sensPending = judged && sensRows.some((s) => s.state === "pending");
  const meetsAt = (s: { share: number }) => meets(s.share);
  const flips = judged && sens.some(meetsAt) && !sens.every(meetsAt);
  const status: Status = v.sloPlaceholder
    ? { cls: "neutral", icon: "?", label: "No SLO set, so no verdict" }
    : v.unitNote.block
      ? { cls: "neutral", icon: "?", label: v.unitNote.block }
      : allowedCount < 10
        ? { cls: "neutral", icon: "?", label: `Too few ${N} to judge ${target}%` }
        : sensPending
          ? { cls: "neutral", icon: "?", label: "Checking how much the verdict depends on the expected interval…" }
          : flips
            ? {
                cls: "neutral",
                icon: "?",
                label: `Verdict depends on the expected interval: misses ${objective} at ${sens.filter((s) => !meetsAt(s)).map((s) => v.fmt(s.co)).join(", ")}; meets it at ${sens.filter(meetsAt).map((s) => v.fmt(s.co)).join(", ")}`,
              }
            : overBudget
              ? { cls: "critical", icon: "✕", label: `Misses ${objective}` }
              : failing.length
                ? {
                    cls: "critical",
                    icon: "✕",
                    label: `${failing.map((s) => `${s.name} misses ${objective} (${fmtShare(shareOf(s))})`).join("; ")}. Merged over all series it is met`,
                  }
                : aboveThreeQuarters
                  ? { cls: "warning", icon: "!", label: `Meets ${objective}, with little headroom` }
                  : {
                      cls: "good",
                      icon: "✓",
                      label: `Meets ${objective}${v.per.length > 1 ? (allJudged ? ", merged and for every series on its own" : ", merged (some series are too small to judge alone)") : ""}`,
                    };

  // --- the hero: the figure, its status, and what it rests on ------------------------------
  const scope = v.all.name === "All series" ? `all ${v.per.length} series merged` : v.all.name;
  const how = corrected ? `Corrected for coordinated omission (${v.fmt(v.co)})` : "As recorded";
  const slow = Math.round((1 - share) * requests);
  const margin = allowedCount - slow;
  const detail: string[] = [];
  if (v.sloPlaceholder) {
    detail.push(`Type your SLO threshold above to get a verdict. Until then the charts draw a reference line at ${v.fmt(threshold)} (this file's own p99, rounded up).`);
  } else if (v.unitNote.block) {
    detail.push(`${fmtShare(share)} is only right if the values really are in the chosen unit. See "Unit" on the right.`);
  } else if (!judged) {
    detail.push(`On ${fmtCount(requests)} ${N}, a ${target}% target allows only ${fmtCount(allowedCount)} slow ones: too few to judge, one outlier flips it.`);
  } else {
    detail.push(
      (corrected
        ? `${fmtShare(1 - share)} of ${N} slower once corrected, which is about ${fmtCount(slow)} of the ${fmtCount(requests)} ${N} actually recorded; the target allows ${fmtCount(allowedCount)} `
        : `${fmtCount(slow)} of ${fmtCount(requests)} ${N} were slower; the target allows ${fmtCount(allowedCount)} `) +
        (margin >= 0 ? `(${fmtCount(margin)} to spare).` : `(${fmtCount(-margin)} too many).`)
    );
  }
  const notes: Note[] = [];
  // a merged verdict must not hide a series that fails on its own
  if (judged && v.unitNote.warn) notes.push({ strong: "This verdict rests on a unit the log contradicts. ", text: 'See "Unit" on the right.' });
  if (failing.length && flips) {
    notes.push({ strong: `At ${v.fmt(v.co)}, ${failing.map((s) => `${s.name} misses it on its own (${fmtShare(shareOf(s))})`).join("; ")}.`, text: "" });
  } else if (failing.length && !overBudget) {
    notes.push({ text: "The big figure merges all series, which hides the failing one. It only counts as a pass if the SLO is defined over all services together." });
  }
  // refused rows: the verdict is still given from the computed rows, but the page says what was not checked
  const refused = corrected && !v.sloPlaceholder ? sensRows.filter((r) => r.state === "refused") : [];
  if (refused.length) {
    const caveat: Note =
      refused.length === sensRows.length - 1
        ? // every row but the typed one refused: the verdict rests on the typed interval alone
          {
            strong: "None of the other intervals could be checked: too costly to correct in the browser. ",
            text: "The verdict rests on the interval you typed alone.",
          }
        : {
            strong: `Not checked at ${listOf(refused.map((r) => v.fmt(r.co)))}: too costly to correct in the browser. `,
            text: refused.every((r) => r.co < v.co)
              ? `The verdict may not hold for ${refused.length === 1 ? "an expected interval" : "expected intervals"} that small.`
              : `The verdict may not hold for ${refused.length === 1 ? "the expected interval" : "the expected intervals"} not checked.`,
          };
    notes.unshift(caveat);
  }
  const [p99All] = v.all.h.getValuesAtPercentiles(99);
  const hero: HeroModel = {
    // with no SLO there is no share to headline: show the p99 itself
    label: `${v.sloPlaceholder ? "p99" : `${cap(N)} within ${v.fmt(threshold)}`} · ${scope} · ${how.toLowerCase()}`,
    figure: v.sloPlaceholder ? v.fmt(p99All) : fmtShare(share),
    status,
    detail: detail.join(" "),
    notes,
  };

  // the sensitivity table: only when a correction is on and rows exist
  const sensitivity: SensitivityModel | null =
    corrected && sens.length
      ? {
          caption: "How much the answer depends on the expected interval you typed",
          head: ["Expected interval", `Within ${v.fmt(threshold)}`, "p99"],
          rows: sensRows.map((r: SensitivityRow) => ({
            expected: v.fmt(r.co) + (r.co === v.co ? " (yours)" : ""),
            current: r.co === v.co,
            muted: !!r.state,
            within: r.state ? null : judged ? `${fmtShare(r.share)} ${meetsAt(r) ? "✓" : "✕"}` : fmtShare(r.share),
            p99: r.state ? null : v.fmt(r.p99),
            stateText: r.state ? (r.state === "pending" ? "computing…" : "not computed: too many synthetic samples for the browser") : null,
          })),
        }
      : null;

  // --- the KPI strip: the recorded numbers, with corrected labels when a correction is on ---
  const spanMs = v.hasTime ? v.cols[v.cols.length - 1].t1 - v.cols[0].t0 : 0;
  const [p50All, p999All] = v.all.h.getValuesAtPercentiles(50, 99.9);
  const kpis = [
    { label: spanMs ? `${cap(N)} · ${fmtSpan(spanMs)}` : cap(N), value: fmtCount(requests) },
    ...(spanMs ? [{ label: "Throughput", value: `${fmtCount(requests / (spanMs / 1000))}/s` }] : []),
    { label: corrected ? "p50 · corrected" : "p50", value: v.fmt(p50All) },
    { label: corrected ? "p99 · corrected" : "p99", value: v.fmt(p99All) },
    { label: corrected ? "p99.9 · corrected" : "p99.9", value: v.fmt(p999All) },
    { label: "Max", value: v.fmt(v.all.h.maxValue) },
  ];

  // --- can the measurement be trusted? A checklist, one row per question ----------------
  const checks: CheckModel[] = [];
  // skipped input lines come first: the numbers below leave them out, so this is read before any verdict
  const skipped = v.ds.skipped;
  if (skipped && skipped.total > 0) {
    const shown = skipped.first.slice(0, 3);
    const more = skipped.total - shown.length;
    checks.push({
      kind: "warn",
      title: `Input: ${skipped.total} ${skipped.total === 1 ? "line" : "lines"} skipped`,
      body: [...shown.map((r) => `${r.file}, line ${r.line}: ${r.reason}`), ...(more > 0 ? [`+${more} more`] : [])],
    });
  }
  checks.push({
    kind: v.unitNote.warn ? "warn" : v.unitNote.text.includes("guess") ? "info" : "ok",
    title: "Unit",
    body: [cap(v.unitNote.text)],
  });
  if (v.coMode === "recorded") {
    checks.push({
      kind: "ok",
      title: "Coordinated omission: corrected when recorded",
      body: [v.ds.jHiccup ? "jHiccup records with an expected interval, so no further correction is applied here." : "As you declared. No further correction is applied here."],
    });
  } else if (!corrected) {
    checks.push({
      kind: "warn",
      title: "Coordinated omission: not checked",
      body: [
        v.coMode === "correct"
          ? "Type the expected interval between requests to apply the correction."
          : 'If the load generator waited for each response before sending the next, the tail above is understated. Say how the data was recorded under "Coordinated omission".',
      ],
    });
  } else {
    const [recP99] = rec(v.all).h.getValuesAtPercentiles(99);
    const r = p99All / Math.max(recP99, 1);
    checks.push({
      kind: r >= 1.5 ? "alert" : r >= 1.1 ? "warn" : "info",
      title: r >= 1.1 ? `Coordinated omission: p99 is ${ratio(r)} higher once corrected` : `Coordinated omission: no visible correction at ${v.fmt(v.co)}`,
      body: [
        r >= 1.1
          ? `p99 ${v.fmt(recP99)} as recorded, ${v.fmt(p99All)} corrected. Within ${v.fmt(threshold)}: ${fmtShare(shareOf(rec(v.all)))} as recorded, ${fmtShare(share)} corrected.`
          : `p99 ${v.fmt(recP99)} → ${v.fmt(p99All)}. That is not evidence of absence: an interval of ${v.fmt(v.co)} only fills in stalls longer than ${v.fmt(v.co)}.`,
        "How much this depends on the interval is shown in the verdict card.",
      ],
    });
  }
  // error budget, only when there is an objective to spend it against
  if (judged) {
    const over = overBudget;
    // on budget the bar is 0-100%; overspent, the scale grows and a tick marks where the budget ended
    const scaleMax = over ? Math.max(2, Math.ceil(budgetUsed)) : 1;
    const tone: Tone = over ? "critical" : aboveThreeQuarters ? "warning" : "good";
    checks.push({
      kind: over ? "alert" : aboveThreeQuarters ? "warn" : "ok",
      title: `Error budget: ${over ? `${ratio(budgetUsed)} the budget spent` : `${Math.round(budgetUsed * 100)}% used`}`,
      body: corrected ? ["Estimate from the corrected distribution."] : [],
      meter: {
        widthPct: Math.min(100, (budgetUsed / scaleMax) * 100),
        tone,
        ariaLabel: `${Math.round(budgetUsed * 100)}% of the error budget used`,
        over,
        budgetAtPct: 100 / scaleMax,
        scaleTop: over ? `${scaleMax}×` : "100%",
      },
    });
  }

  // --- who: side by side, worst first ----------------------------------------------------
  const lo = v.lo;
  const hi = v.hi * 1.25;
  const showStrip = v.W >= 1150; // on a narrow window the trend column matters more than the strip
  const stripW = Math.max(180, Math.min(420, v.W - 820));
  const sorted = [...v.per].sort((a, b) => shareOf(a) - shareOf(b));
  const rowsOf: SeriesView[] = v.per.length > 1 ? [{ ...v.all, name: "All series, merged", color: "var(--muted)" }, ...sorted] : sorted;
  // two series with exactly the same counts are almost certainly the same data logged twice
  const same = (x: SeriesView, y: SeriesView) =>
    rec(x).bins.length === rec(y).bins.length && rec(x).h.totalCount === rec(y).h.totalCount && rec(x).bins.every((c, i) => c === rec(y).bins[i]);
  const twins: string[] = [];
  v.per.forEach((x, i) => v.per.slice(i + 1).forEach((y) => same(x, y) && twins.push(`${x.name} and ${y.name}`)));
  const rows: CompareRow[] = rowsOf.map((s) => {
    const ps = s.h.getValuesAtPercentiles(...PERCENTILES);
    const rps = rec(s).h.getValuesAtPercentiles(...PERCENTILES);
    const ok = meets(shareOf(s));
    const drill = v.per.length > 1 && s.name !== "All series, merged";
    return {
      name: s.name,
      drill,
      status: judged
        ? canJudge(s)
          ? { cls: ok ? "good" : "critical", glyph: ok ? "✓" : "✕", title: ok ? `Meets ${objective}` : `Misses ${objective}` }
          : { cls: "neutral", glyph: "?", title: `Too few ${N} to judge ${target}%` }
        : null,
      count: fmtCount(rec(s).h.totalCount),
      pcts: ps.map((p, i) => ({ main: v.fmt(p), recorded: corrected ? v.fmt(rps[i]) : undefined })),
      max: v.fmt(s.h.maxValue),
      within: { main: fmtShare(shareOf(s)), recorded: corrected ? fmtShare(shareOf(rec(s))) : undefined },
      color: s.color,
      p50: ps[0],
      p99: ps[2],
      maxValue: s.h.maxValue,
      series: s,
    };
  });
  const compare: CompareModel = {
    title: v.per.length > 1 ? "Side by side, worst first" : "Percentiles",
    sub:
      (corrected ? `${how}; the smaller figure under each value is as recorded. ` : "As recorded. ") +
      (judged ? `Each row on its own against ${objective}: ✓ pass, ✕ fail${allJudged ? "" : ", ? not judged (too few to judge)"}. ` : "") +
      (showStrip ? `The dashed mark on the strip is ${v.fmt(threshold)}. ` : "") +
      (v.per.length > 1 ? "Select a series name to focus the whole page on it." : ""),
    twinsNote: twins.length ? { strong: `${twins.join("; ")} hold exactly the same histograms. `, text: "The file probably logs the same data twice, so the merged figures count it twice." } : null,
    headers: ["Series", cap(N), ...PCT_NAMES, "Max", `Within ${v.fmt(threshold)}`],
    rows,
    showStrip,
    stripW,
    lo,
    hi,
    threshold,
  };

  // --- the budget: burn rate and worst intervals (only with an SLO) ----------------------
  const slowShare = (c: { bins: Float64Array; count: number }) => 1 - countWithin(c.bins, threshold) / c.count;
  // each series' columns by start time: the first column with a given start wins, as find() did
  const colsAt = v.per.map((s) => {
    const byT0 = new Map<number, (typeof s.cols)[number]>();
    for (const x of s.cols) if (!byT0.has(x.t0)) byT0.set(x.t0, x);
    return byT0;
  });
  const burnAll = v.cols.map((c) => {
    const within = countWithin(c.bins, threshold); // one scan of the column's bins: the share and the rate both use it
    const badShare = 1 - within / c.count; // = slowShare(c)
    // the series that contributed the largest share of slow requests in that interval
    let culprit = "";
    let worstShare = 0;
    if (v.per.length > 1) {
      for (let k = 0; k < v.per.length; k++) {
        const s = v.per[k];
        const m = colsAt[k].get(c.t0);
        const sh = m ? slowShare(m) : 0;
        if (sh > worstShare) [worstShare, culprit] = [sh, s.name];
      }
    }
    return { c, badShare, rate: ratioOf(spentOf(c.count - within, c.count, exact)), culprit, worstShare };
  });
  const maxRate = Math.max(...burnAll.map((b) => b.rate));
  const worstAll = [...burnAll].filter((b) => b.badShare > 0).sort((a, b) => b.rate - a.rate).slice(0, 6);
  const withCulprit = v.per.length > 1;
  const burn = {
    points: burnAll.map((b) => ({ t0: b.c.t0, badShare: b.badShare, rate: b.rate })),
    maxRate,
    // built on first read: the table is only shown when its Table toggle is opened
    get table() {
      return {
        head: ["Interval start", "Share slower", "Burn rate"],
        rows: burnAll.map((b) => [v.timeFmt(b.c.t0), fmtShare(b.badShare), rateText(b.rate)]),
      };
    },
  };
  const worst: WorstModel = {
    head: ["Start", "Share slower", ...(withCulprit ? ["Worst series (its own share)"] : []), "p99", "Max"],
    rows: worstAll.map((b) => [
      v.timeFmt(b.c.t0),
      `${(b.badShare * 100).toFixed(1)}%`,
      ...(withCulprit ? [b.culprit ? `${b.culprit} (${(b.worstShare * 100).toFixed(1)}%)` : "-"] : []),
      v.fmt(b.c.p[2]),
      v.fmt(b.c.max),
    ]),
  };

  return {
    scope,
    how,
    objective,
    noun: N,
    corrected,
    judged,
    allJudged,
    requests,
    allowedCount,
    budgetUsed,
    hero,
    kpis,
    sensitivity,
    checks,
    compare,
    burn,
    worst,
    sloPlaceholder: v.sloPlaceholder,
  };
};
