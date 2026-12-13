// The dashboard: a thin DOM renderer over the view-model (viewmodel.ts). Reading order: verdict
// (top-left) -> can the measurement be trusted (unit, coordinated omission) -> the percentile
// spectra -> who (table, worst first) -> when (time charts). When a correction is on, every
// number is the corrected one and the recorded value is shown beside it.
import { PCT_NAMES, spectrum } from "./data";
import { NINES_TICKS, axisStrip, card, el, lineChart, rangeStrip, sparkline, timeTicks } from "./charts";
import type { RefLine, Tick } from "./charts";
import { burnSeries, markWord, pageWorthyRef } from "./a11y";
import { fmtCount, fmtPct, fmtShare } from "./format";
import type { View } from "./pipeline";
import type { Cell, CheckModel, CompareRow, DashboardModel, Note, Status } from "./viewmodel";
import { dashboardModel } from "./viewmodel";
import type { SeriesView } from "./series";

// ordinal one-hue ramp for the ordered percentile levels (p50 -> p99.9)
const PCT_COLORS =["var(--ord-1)", "var(--ord-2)", "var(--ord-3)", "var(--ord-4)"];
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

const section = (title: string, hint: string) => el("div", { class: "section" }, el("h2", {}, title), el("span", {}, hint));

/** The keyboard route to a zoom, said once in each time chart's subtitle. */
const ZOOM_HINT = "Drag across the chart, or focus it and use the arrow keys with Shift and Enter, to zoom into a time range";

/** Percentile spectrum on the HdrHistogram "nines" axis: x = log10(1/(1-p)). */
const spectrumCard = (v: View, series: SeriesView[], width: number, title: string, height = 280) => {
  const lines = series.map((s) => ({ s, pts: spectrum(s.h) }));
  // When a coordinated-omission correction is on, the series ARE the corrected data (solid);
  // each one's as-recorded twin is drawn dashed in the same color.
  const recorded = series.filter((s) => s.raw).map((s) => ({ s, h: s.raw!.h }));
  const coLines = recorded.map((c) => ({ s: c.s, pts: spectrum(c.h) }));
  const refs: RefLine[] = [{ v: v.slo.threshold, label: `SLO threshold ${v.fmt(v.slo.threshold)}` }];
  const maxX = Math.max(1, ...[...lines, ...coLines].flatMap((l) => l.pts.map((p) => p.x)));
  return card({
    title,
    sub:
      "Latency at every percentile; each step right is one more nine. A curve stops where its sample count runs out." +
      (recorded.length
        ? ` Solid: corrected for coordinated omission (one request expected every ${v.fmt(v.co)}). Dotted: as recorded. The gap is what the measurement missed.`
        : " As recorded: set an expected interval to see the coordinated-omission correction next to it."),
    legend: [
      // up to four curves are named at their ends; the legend then only explains the dotted twin
      ...(series.length > 4 || (recorded.length && series.length === 1)
        ? series.map((s) => ({ name: recorded.length && series.length === 1 ? `${s.name}, corrected` : s.name, color: s.color }))
        : []),
      ...(recorded.length ? [{ name: "as recorded", color: "var(--text-secondary)", kind: "dash" as const }] : []),
    ],
    body: [
      lineChart({
        label: title,
        width,
        height,
        series: [
          ...lines.map((l) => ({
            name: recorded.length ? `${l.s.name}, corrected` : l.s.name,
            color: l.s.color,
            pts: l.pts.map((p) => [p.x, p.v] as [number, number]),
          })),
          ...coLines.map((l) => ({
            name: `${l.s.name}, as recorded`,
            color: l.s.color,
            dashed: true,
            pts: l.pts.map((p) => [p.x, p.v] as [number, number]),
          })),
        ],
        xTicks: NINES_TICKS,
        xDomain: [0, maxX],
        xFmt: (x) => (x >= maxX ? "max (100%)" : `p${fmtPct(100 * (1 - Math.pow(10, -x)), Math.max(1, Math.ceil(x)))}`),
        yFmt: v.fmt,
        yLog: true,
        refs,
        xTitle: "Percentile (log scale of 1 / (1 − percentile))",
        endLabels: series.length > 1 && series.length <= 4,
      }),
    ],
    table: () => {
      const pcts = [50, 75, 90, 95, 99, 99.9, 99.99, 99.999];
      return {
        head: ["Series", recorded.length ? "Samples" : "Requests", ...pcts.map((p) => `p${p}`), "Max"],
        rows: [
          ...series.map((s) => ({ name: recorded.length ? `${s.name}, corrected` : s.name, h: s.h })),
          ...recorded.map((c) => ({ name: `${c.s.name}, as recorded`, h: c.h })),
        ].map((r) => [r.name, fmtCount(r.h.totalCount), ...r.h.getValuesAtPercentiles(...pcts).map(v.fmt), v.fmt(r.h.maxValue)]),
      };
    },
  });
};

const GLYPH: Record<CheckModel["kind"], string> = { ok: "✓", warn: "!", alert: "✕", info: "i" };

const checkNode = (c: CheckModel) =>
  el(
    "div",
    { class: `check ${c.kind}` },
    // the glyph is a picture of the kind: its text alternative is the kind, in words
    el("span", { class: "check-icon", role: "img", "aria-label": markWord(c.kind) }, GLYPH[c.kind]),
    el(
      "div",
      { class: "check-body" },
      el("p", { class: "check-title" }, c.title),
      el(
        "div",
        { class: "sub" },
        ...c.body.map((line) => el("div", {}, line)),
        c.meter
          ? el(
              "div",
              { class: `meter ${c.meter.tone}`, role: "img", "aria-label": c.meter.ariaLabel },
              el("span", { style: `width:${c.meter.widthPct}%` }),
              c.meter.over ? el("i", { style: `left:${c.meter.budgetAtPct}%` }) : null
            )
          : null,
        c.meter
          ? el(
              "div",
              { class: "meter-scale", "aria-hidden": "true" },
              el("span", {}, "0"),
              c.meter.over ? el("span", { style: `left:${c.meter.budgetAtPct}%` }, "budget") : null,
              el("span", { style: "left:100%" }, c.meter.scaleTop)
            )
          : null
      )
    )
  );

const noteNode = (n: Note) => el("p", { class: "note" }, n.strong !== undefined ? el("strong", {}, n.strong) : null, n.text || null);

const statusNode = (s: Status) =>
  el(
    "span",
    { class: `status ${s.cls}` },
    el("span", { class: "status-icon", role: "img", "aria-label": markWord(s.cls) }, s.icon),
    s.label
  );

const cellNode = (c: Cell) => el("td", { class: "num" }, c.main, c.recorded !== undefined ? el("span", { class: "rec" }, c.recorded) : null);

/** One row of the side-by-side table: the series is the row header. */
const compareRowNode = (r: CompareRow, v: View, showStrip: boolean, stripW: number, lo: number, hi: number, threshold: number) => {
  const label = r.drill
    ? el("button", { type: "button", class: "link", title: `Focus the page on ${r.name}`, "data-focus": `series:${r.name}` }, r.name, el("span", { class: "chev", "aria-hidden": "true" }, "›"))
    : el("span", { class: "series-name" }, r.name);
  if (r.drill) (label as HTMLElement).onclick = () => v.setSeries(r.name);
  return el(
    "tr",
    {},
    el(
      "th",
      { scope: "row", class: "row-head" },
      r.status ? el("span", { class: `row-status ${r.status.cls}`, role: "img", "aria-label": r.status.title, title: r.status.title }, r.status.glyph) : null,
      showStrip || v.hasTime ? null : el("span", { class: "swatch", style: `background:${r.color}`, "aria-hidden": "true" }),
      label
    ),
    el("td", { class: "num" }, r.count),
    ...r.pcts.map(cellNode),
    el("td", { class: "num" }, r.max),
    cellNode(r.within),
    showStrip
      ? el("td", {}, rangeStrip({ width: stripW, lo, hi, p50: r.p50, p99: r.p99, max: r.maxValue, color: r.color, threshold }) as unknown as Node)
      : null,
    v.hasTime ? el("td", {}, sparkline(r.series.cols.map((c) => [c.t0, c.p[2]]), r.color, 140, 26) as unknown as Node) : null
  );
};

/** Draws the page for a view, and returns the verdict it shows (for the live region). */
export const render = (root: HTMLElement, v: View): Status => {
  const tModel = performance.now();
  const m: DashboardModel = dashboardModel(v);
  if (import.meta.env.DEV && new URLSearchParams(location.search).has("perf")) {
    const w = window as unknown as { __phases?: { name: string; ms: number; at: number }[] };
    (w.__phases ??= []).push({ name: "view-model", ms: performance.now() - tModel, at: performance.now() });
  }
  const { threshold, target } = v.slo;
  const N = v.noun;
  const allowed = 1 - target / 100;
  const corrected = m.corrected;
  const how = m.how;
  const scope = m.scope;

  // --- verdict: one explicit answer, or an explicit "cannot say" ---------------------
  const hero = el(
    "section",
    { class: "card hero", "aria-labelledby": "verdict-heading" },
    el("h2", { class: "sr-only", id: "verdict-heading" }, "Verdict"),
    el("p", { class: "label" }, m.hero.label),
    el("div", { class: "hero-figure" }, m.hero.figure),
    el("p", { class: "sub" }, statusNode(m.hero.status))
  );
  hero.append(el("p", { class: "sub hero-detail" }, m.hero.detail));
  for (const n of m.hero.notes) hero.append(noteNode(n));
  // the expected-interval sensitivity table, when a correction is on
  if (m.sensitivity) {
    const s = m.sensitivity;
    hero.append(
      el(
        "table",
        { class: "sens" },
        el("caption", {}, s.caption),
        el("thead", {}, el("tr", {}, ...s.head.map((h) => el("th", { scope: "col" }, h)))),
        el(
          "tbody",
          {},
          ...s.rows.map((r) =>
            el(
              "tr",
              { class: r.current ? "current" : r.muted ? "muted" : "" },
              el("th", { scope: "row", class: "row-head" }, r.expected),
              ...(r.stateText !== null ? [el("td", { colspan: "2" }, r.stateText)] : [el("td", {}, r.within), el("td", {}, r.p99)])
            )
          )
        )
      )
    );
  }
  // the selection at a glance, anchored to the bottom of the verdict card
  hero.append(el("div", { class: "kpis" }, ...m.kpis.map((k) => el("div", { class: "kpi" }, el("span", { class: "kpi-label" }, k.label), el("span", { class: "kpi-value" }, k.value)))));

  // --- can the measurement be trusted? A checklist, one row per question ----------------
  const trust = el(
    "section",
    { class: "card trust", "aria-labelledby": "trust-heading" },
    el("h2", { class: "trust-title", id: "trust-heading" }, "Before you trust these numbers")
  );
  for (const c of m.checks) trust.append(checkNode(c));
  root.append(el("div", { class: "row hero-row" }, hero, trust));

  // --- the centrepiece ------------------------------------------------------------------
  root.append(section("Distribution", "how slow the tail gets, percentile by percentile"));
  root.append(spectrumCard(v, v.per, v.W - 42, v.per.length > 1 ? "Percentile spectra, overlaid" : "Percentile spectrum", 340));

  // --- who: side by side, worst first ----------------------------------------------------
  const cmp = m.compare;
  const table = el(
    "table",
    { class: "data compare" },
    el("caption", { class: "sr-only" }, cmp.title),
    el(
      "thead",
      {},
      el(
        "tr",
        {},
        ...cmp.headers.map((h, i) => el("th", { scope: "col", class: i === 0 ? "" : "num" }, h)),
        cmp.showStrip
          ? el("th", { scope: "col" }, el("div", { class: "strip-key" }, "● p50  ━ to p99  ─○ max"), axisStrip(cmp.stripW, cmp.lo, cmp.hi, v.fmt) as unknown as Node)
          : null,
        v.hasTime ? el("th", { scope: "col" }, "p99 over time") : null
      )
    ),
    el(
      "tbody",
      {},
      ...cmp.rows.map((r) => compareRowNode(r, v, cmp.showStrip, cmp.stripW, cmp.lo, cmp.hi, threshold))
    )
  );
  root.append(section(v.per.length > 1 ? "By series" : "Percentiles", v.per.length > 1 ? "who is slow" : "the numbers behind the curve"));
  root.append(
    card({
      title: cmp.title,
      sub: cmp.sub,
      body: [
        cmp.twinsNote ? el("p", { class: "note warn" }, el("strong", {}, cmp.twinsNote.strong), cmp.twinsNote.text) : null,
        el("div", { class: "table-wrap flush", tabindex: "0", role: "region", "aria-label": cmp.title }, table),
      ].filter(Boolean) as HTMLElement[],
    })
  );

  if (!v.hasTime) return m.hero.status;

  // --- when, and who at that moment ---------------------------------------------------------
  root.append(section("Over time", "when it happened"));
  const t0 = v.cols[0].t0;
  const t1 = v.cols[v.cols.length - 1].t1;
  const brush = (a: number, b: number) => v.setRange([a, b]);
  const unzoom = v.range ? () => v.setRange(null) : undefined;
  const sloRef = [{ v: threshold, label: `${v.sloPlaceholder ? "Reference" : "SLO threshold"} ${v.fmt(threshold)}` }];
  if (v.per.length > 1) {
    const title = "p99 over time, by series";
    root.append(
      card({
        title,
        sub: `${how}. One line per series, so a spike has a name. Log scale. ${ZOOM_HINT}${v.range ? "; double-click or press Esc to see the whole file again" : ""}.`,
        legend: v.per.length <= 4 ? undefined : v.per.map((s) => ({ name: s.name, color: s.color })), // named at the line ends
        body: [
          lineChart({
            label: title,
            width: v.W - 42,
            height: 240,
            series: v.per.map((s) => ({ name: s.name, color: s.color, pts: s.cols.map((c) => [c.t0, c.p[2]] as [number, number]) })),
            xTicks: timeTicks(t0, t1, v.timeFmt),
            xDomain: [t0, t1],
            xFmt: v.timeFmt,
            yFmt: v.fmt,
            yLog: true,
            refs: sloRef,
            endLabels: v.per.length <= 4,
            onBrush: brush,
            onResetZoom: unzoom,
          }),
        ],
        table: () => ({
          head: ["Interval start", ...v.per.map((s) => `${s.name} p99`)],
          rows: v.cols.map((c) => [v.timeFmt(c.t0), ...v.per.map((s) => { const x = s.cols.find((y) => y.t0 === c.t0); return x ? v.fmt(x.p[2]) : "-"; })]),
        }),
      })
    );
  }
  const titlePct = `Latency percentiles over time, ${scope}`;
  root.append(
    card({
      title: titlePct,
      sub: `${how}. Each point is read from that interval's own histogram, on a log scale. ${ZOOM_HINT}${v.range ? "; double-click or press Esc to see the whole file again" : ""}.`,
      legend: [
        ...PCT_NAMES.map((n, i) => ({ name: n, color: PCT_COLORS[i] })),
        { name: "max", color: "var(--muted)" },
        { name: sloRef[0].label, color: "var(--muted)", kind: "ref" as const },
      ],
      body: [
        lineChart({
          label: titlePct,
          width: v.W - 42,
          height: 260,
          series: [
            { name: "max", color: "var(--muted)", muted: true, pts: v.cols.map((c) => [c.t0, c.max] as [number, number]) },
            ...PCT_NAMES.map((n, i) => ({ name: n, color: PCT_COLORS[i], pts: v.cols.map((c) => [c.t0, c.p[i]] as [number, number]) })),
          ],
          xTicks: timeTicks(t0, t1, v.timeFmt),
          xDomain: [t0, t1],
          xFmt: v.timeFmt,
          yFmt: v.fmt,
          yLog: true,
          refs: [{ v: threshold, label: "" }], // named in the legend: over five lines a label gets buried
          endLabels: true,
          onBrush: brush,
          onResetZoom: unzoom,
        }),
      ],
      table: () => ({
        head: ["Interval start", corrected ? "Samples (with synthetic)" : cap(N), ...PCT_NAMES, "Max"],
        rows: v.cols.map((c) => [v.timeFmt(c.t0), fmtCount(c.count), ...c.p.map(v.fmt), v.fmt(c.max)]),
      }),
    })
  );

  if (v.sloPlaceholder) {
    // burn rate and "worst intervals" are budget talk: meaningless before an SLO exists
    root.append(
      el("section", { class: "card" }, el("h3", {}, "Error-budget burn rate and worst intervals"), el("p", { class: "sub" }, "Shown once an SLO threshold is typed above."))
    );
    return m.hero.status;
  }
  const withCulprit = v.per.length > 1;
  const narrow = v.W < 1150; // the two cards stack instead of squeezing the table
  const ticks: Tick[] = timeTicks(t0, t1, v.timeFmt, 4);
  const burnTitle = "Error-budget burn rate";
  // a non-finite rate (a 100% target allows no slow request) is never drawn: the card says why instead
  const burnBody = () => {
    const pts = burnSeries(m.burn.points, target);
    if (pts.reason) return [el("p", { class: "sub" }, pts.reason)];
    return [
      lineChart({
        label: burnTitle,
        width: narrow ? v.W - 42 : (v.W - 16) * 0.6 - 42,
        height: 220,
        series: [{ name: "burn rate", color: "var(--series-1)", pts: pts.points }],
        xTicks: ticks,
        xDomain: [t0, t1],
        xFmt: v.timeFmt,
        yFmt: (r) => `${Number(r.toFixed(r < 10 ? 1 : 0))}×`,
        refs: [{ v: 1, label: "1× = on budget" }, ...(pageWorthyRef(m.burn.maxRate) ? [{ v: 14.4, label: "14.4× = page-worthy (SRE workbook)" }] : [])],
        onBrush: brush,
        onResetZoom: unzoom,
      }),
    ];
  };
  root.append(
    el(
      "div",
      { class: narrow ? "row" : "row two" },
      card({
        title: burnTitle,
        sub: `${how}, ${scope}. Share of ${N} slower than ${v.fmt(threshold)} in each interval, divided by the ${fmtShare(allowed).replace(/\.0%$/, "%")} a ${target}% target allows. Above 1× the budget shrinks faster than planned.`,
        body: burnBody(),
        table: () => m.burn.table,
      }),
      card({
        title: "Worst intervals",
        sub: `${how}. Ranked by the share of slow ${N}, all series merged${withCulprit ? ". \"Worst series\" is the one with the highest slow share of its own in that interval" : ""}.`,
        body: [
          m.worst.rows.length === 0
            ? el("p", { class: "sub" }, `Nothing was slower than ${v.fmt(threshold)}.`)
            : el(
                "div",
                { class: "table-wrap flush", tabindex: "0", role: "region", "aria-label": "Worst intervals" },
                el(
                  "table",
                  { class: "data" },
                  el("caption", { class: "sr-only" }, "Worst intervals"),
                  el("thead", {}, el("tr", {}, ...m.worst.head.map((h) => el("th", { scope: "col" }, h)))),
                  el(
                    "tbody",
                    {},
                    ...m.worst.rows.map((row) => el("tr", {}, ...row.map((c, i) => (i === 0 ? el("th", { scope: "row" }, c) : el("td", {}, c)))))
                  )
                )
              ),
        ],
      })
    )
  );
  return m.hero.status;
};
