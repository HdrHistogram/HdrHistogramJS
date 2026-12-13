// hand-rolled SVG / canvas chart pieces. No chart library: the
// marks follow the dataviz rules directly (2px lines, hairline solid grid,
// dashed reference lines, one axis per chart, crosshair + tooltip, table twin).
import { type Cursor, chartSummary, cursorReadout, stepCursor, zoomBounds } from "./a11y";

const SVG = "http://www.w3.org/2000/svg";
type Attrs = Record<string, string | number | undefined>;

export const svg = (tag: string, attrs: Attrs = {}, text?: string): SVGElement => {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined) e.setAttribute(k, String(v));
  if (text !== undefined) e.textContent = text;
  return e;
};

export const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined) e.setAttribute(k, String(v));
  for (const c of children) if (c != null) e.append(c); // strings become text nodes
  return e;
};

/** Speaks a message through one of the persistent live regions in index.html ("live-verdict", "live-status"). */
export const announce = (regionId: "live-verdict" | "live-status", text: string) => {
  const region = document.getElementById(regionId);
  if (region) region.textContent = text;
};

// --- scales & ticks ---------------------------------------------------------

export type Tick = { v: number; label: string };
type Scale = (v: number) => number;

const lin = (d0: number, d1: number, r0: number, r1: number): Scale => (v) =>
  r0 + ((v - d0) / (d1 - d0 || 1)) * (r1 - r0);
const log = (d0: number, d1: number, r0: number, r1: number): Scale => {
  const k = Math.log(d1 / d0) || 1;
  return (v) => r0 + (Math.log(Math.max(v, d0) / d0) / k) * (r1 - r0);
};

const logTicks =(lo: number, hi: number, fmt: (v: number) => string): Tick[] => {
  const decades = Math.log10(hi / lo);
  const mult = decades < 1.2 ? [1, 2, 3, 5, 7] : decades < 3.5 ? [1, 2, 5] : [1];
  const out: Tick[] = [];
  for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) {
    for (const m of mult) {
      const v = m * Math.pow(10, e);
      if (v >= lo * 0.999 && v <= hi * 1.001) out.push({ v, label: fmt(v) });
    }
  }
  return out;
};

const linTicks =(lo: number, hi: number, n = 4): number[] => {
  const raw = (hi - lo) / n || 1;
  const e = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 5, 10].map((m) => m * e).find((s) => s >= raw)!;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi * 1.0001; v += step) out.push(v);
  return out;
};

export const timeTicks = (t0: number, t1: number, fmt: (t: number) => string, n = 6): Tick[] =>
  Array.from({ length: n + 1 }, (_, i) => t0 + ((t1 - t0) * i) / n).map((v) => ({ v, label: fmt(v) }));

export const NINES_TICKS: Tick[] = [
  { v: 0, label: "0%" },
  { v: 1, label: "90%" },
  { v: 2, label: "99%" },
  { v: 3, label: "99.9%" },
  { v: 4, label: "99.99%" },
  { v: 5, label: "99.999%" },
  { v: 6, label: "99.9999%" },
  { v: 7, label: "99.99999%" },
];

// --- tooltip ----------------------------------------------------------------

interface TipRow {
  color?: string;
  value: string;
  label: string;
}
let tipEl: HTMLDivElement | null = null;
const showTip =(evt: PointerEvent | MouseEvent | { clientX: number; clientY: number }, title: string, rows: TipRow[]) => {
  if (!tipEl) document.body.append((tipEl = el("div", { class: "tip viz-root" })));
  tipEl.replaceChildren(
    el("div", { class: "tip-title" }, title),
    ...rows.map((r) =>
      el(
        "div",
        { class: "tip-row" },
        r.color ? el("span", { class: "tip-key", style: `background:${r.color}` }) : null,
        el("strong", {}, r.value),
        el("span", { class: "tip-label" }, r.label)
      )
    )
  );
  tipEl.style.display = "block";
  const w = tipEl.offsetWidth;
  const x = evt.clientX + 14 + w > window.innerWidth ? evt.clientX - w - 14 : evt.clientX + 14;
  tipEl.style.left = `${x}px`;
  tipEl.style.top = `${Math.max(8, evt.clientY - tipEl.offsetHeight - 10)}px`;
};
export const hideTip = () => {
  if (tipEl) tipEl.style.display = "none";
};

// --- card (chart container with legend + table-view twin) --------------------

interface TableData {
  head: string[];
  rows: string[][];
}
interface LegendItem {
  name: string;
  color: string;
  kind?: "line" | "dash" | "ref";
}

let helpSeq = 0;
/**
 * A "?" button that explains a field. Hover, focus (keyboard) or a click shows the text; Escape
 * closes it and focus stays on the button. The text is also the button's description.
 */
export const help = (text: string, name: string) => {
  const id = `help-text-${++helpSeq}`;
  const pop = el("span", { class: "pop", id }, text);
  const btn = el(
    "button",
    { type: "button", class: "help", "aria-label": `About ${name}`, "aria-expanded": "false", "aria-describedby": id, "data-focus": `help:${name}` },
    "?"
  );
  const setOpen = (open: boolean) => {
    // open towards the left when the popover would run past the window edge
    if (open) pop.classList.toggle("flip", btn.getBoundingClientRect().left + 310 > window.innerWidth);
    pop.classList.toggle("open", open);
    btn.setAttribute("aria-expanded", String(open));
  };
  // a keyboard focus opens it; a mouse click focuses the button too, so only focus-visible counts
  btn.addEventListener("focus", () => btn.matches(":focus-visible") && setOpen(true));
  btn.addEventListener("blur", () => setOpen(false));
  btn.addEventListener("click", () => setOpen(!pop.classList.contains("open")));
  btn.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !pop.classList.contains("open")) return;
    e.stopPropagation(); // Escape closes the popover, and does not also reset a zoom
    setOpen(false);
  });
  return el("span", { class: "help-wrap" }, btn, pop);
};

export const legend = (items: LegendItem[]) =>
  el(
    "div",
    { class: "legend" },
    ...items.map((i) =>
      el(
        "span",
        { class: "legend-item" },
        el("span", { class: `legend-key ${i.kind ?? "line"}`, style: `background:${i.color}` }),
        i.name
      )
    )
  );

/** A data table: a caption for its name, a header per column, and the first column as row headers. */
const tableEl =(t: TableData, caption = "") =>
  el(
    "table",
    { class: "data" },
    caption ? el("caption", { class: "sr-only" }, caption) : null,
    el("thead", {}, el("tr", {}, ...t.head.map((h) => el("th", { scope: "col" }, h)))),
    el(
      "tbody",
      {},
      ...t.rows.map((r) => el("tr", {}, ...r.map((c, i) => (i === 0 ? el("th", { scope: "row" }, c) : el("td", {}, c)))))
    )
  );

/** Which cards have their table open: kept across re-renders, so a background update does not close it. */
const openTables = new Set<string>();

export const card = (o: {
  title: string;
  sub?: string;
  body: Node[];
  legend?: LegendItem[];
  table?: () => TableData;
  cls?: string;
}): HTMLElement => {
  const bodyWrap = el("div", { class: "card-body" }, ...o.body);
  const head = el(
    "div",
    { class: "card-head" },
    el("div", {}, el("h3", {}, o.title), o.sub ? el("p", { class: "sub" }, o.sub) : null)
  );
  const root = el("figure", { class: `card ${o.cls ?? ""}` }, head);
  if (o.legend && (o.legend.length > 1 || o.legend.some((i) => i.kind === "dash" || i.kind === "ref"))) root.append(legend(o.legend));
  root.append(bodyWrap);
  if (o.table) {
    const btn = el(
      "button",
      { class: "ghost table-toggle", type: "button", "aria-expanded": "false", "aria-label": `Table of ${o.title}`, title: "Show the data as a table", "data-focus": `table:${o.title}` },
      "Table"
    );
    let tbl: HTMLElement | null = null;
    const show = (open: boolean) => {
      if (open && !tbl) {
        tbl = el("div", { class: "table-wrap", tabindex: "0", role: "region", "aria-label": `Data table: ${o.title}` }, tableEl(o.table!(), o.title));
        root.append(tbl);
      } else if (!open && tbl) {
        tbl.remove();
        tbl = null;
      }
      if (open) openTables.add(o.title);
      else openTables.delete(o.title);
      btn.setAttribute("aria-expanded", String(!!tbl));
    };
    btn.onclick = () => show(!tbl);
    head.append(btn);
    if (openTables.has(o.title)) show(true);
  }
  return root;
};

const empty = (width: number, height: number) =>
  el("div", { class: "empty", style: `width:${width}px;height:${height}px` }, "No data in this selection");

// --- line chart ---------------------------------------------------------------

interface LineSeries {
  name: string;
  color: string;
  pts: [number, number][];
  muted?: boolean;
  dashed?: boolean; // a derived twin of another series (e.g. corrected for coordinated omission)
}
export interface RefLine {
  v: number;
  label: string;
}
interface LineOpts {
  /** The chart's name for assistive technology (the card title). */
  label: string;
  width: number;
  height?: number;
  series: LineSeries[];
  xTicks: Tick[];
  xFmt: (x: number) => string;
  yFmt: (v: number) => string;
  yLog?: boolean;
  xDomain?: [number, number];
  yDomain?: [number, number];
  refs?: RefLine[];
  xTitle?: string;
  endLabels?: boolean;
  onBrush?: (x0: number, x1: number) => void;
  /** Set while the chart shows a zoomed range: adds a "Reset zoom" button and double-click to reset. */
  onResetZoom?: () => void;
}

/** Keyboard cursor and selection per chart, by name: kept while the page re-renders around the chart. */
const cursors = new Map<string, Cursor>();
let chartSeq = 0;
const KEY_HELP =
  "Use the left and right arrow keys to move along the intervals. Hold Shift while moving to select a range, press Enter to zoom to it, and press Escape to cancel a selection or, with none, to show the whole file again.";

export const lineChart = (o: LineOpts): HTMLElement => {
  const W = Math.max(240, o.width);
  const H = o.height ?? 240;
  const all = o.series.flatMap((s) => s.pts).filter((p) => isFinite(p[1]) && (!o.yLog || p[1] > 0));
  if (all.length === 0) return empty(W, H);
  const m = { l: 62, r: o.endLabels ? 70 : 34, t: 12, b: o.xTitle ? 44 : 26 };
  const xs = [...new Set(all.map((p) => p[0]))].sort((a, b) => a - b);
  const [x0, x1] = o.xDomain ?? [xs[0], xs[xs.length - 1]];
  const ys = all.map((p) => p[1]).concat((o.refs ?? []).map((r) => r.v));
  let [y0, y1] = o.yDomain ?? [Math.min(...ys), Math.max(...ys)];
  if (!o.yDomain) [y0, y1] = o.yLog ? [y0 / 1.25, y1 * 1.25] : [0, y1 * 1.08 || 1];
  const X = lin(x0, x1, m.l, W - m.r);
  const Y = o.yLog ? log(y0, y1, H - m.b, m.t) : lin(y0, y1, H - m.b, m.t);
  const root = svg("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: "chart", "aria-hidden": "true" });

  const yTicks: Tick[] = o.yLog
    ? logTicks(y0, y1, o.yFmt)
    : linTicks(y0, y1).map((v) => ({ v, label: o.yFmt(v) }));
  for (const t of yTicks) {
    root.append(svg("line", { class: "grid", x1: m.l, x2: W - m.r, y1: Y(t.v), y2: Y(t.v) }));
    root.append(svg("text", { class: "tick", x: m.l - 8, y: Y(t.v) + 4, "text-anchor": "end" }, t.label));
  }
  root.append(svg("line", { class: "axis", x1: m.l, x2: W - m.r, y1: H - m.b, y2: H - m.b }));
  let lastRight = -Infinity;
  for (const t of o.xTicks) {
    if (t.v < x0 - 1e-9 || t.v > x1 + 1e-9) continue;
    const x = X(t.v);
    const half = t.label.length * 3.2;
    if (x - half < lastRight + 8) continue; // drop labels that would collide
    lastRight = x + half;
    root.append(svg("text", { class: "tick", x, y: H - m.b + 16, "text-anchor": "middle" }, t.label));
  }
  if (o.xTitle) {
    root.append(svg("text", { class: "tick", x: (m.l + W - m.r) / 2, y: H - 6, "text-anchor": "middle" }, o.xTitle));
  }
  for (const r of o.refs ?? []) {
    if (r.v < y0 || r.v > y1) continue;
    root.append(svg("line", { class: "ref", x1: m.l, x2: W - m.r, y1: Y(r.v), y2: Y(r.v) }));
  }
  for (const s of o.series) {
    const d = s.pts
      .filter((p) => isFinite(p[1]) && (!o.yLog || p[1] > 0))
      .map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`)
      .join("");
    root.append(svg("path", { class: s.muted ? "line muted" : s.dashed ? "line dashed" : "line", d, stroke: s.color }));
  }
  // reference labels go on top of the lines, with a halo, so a busy chart cannot bury them
  for (const r of o.refs ?? []) {
    if (r.v < y0 || r.v > y1) continue;
    root.append(svg("text", { class: "ref-label halo", x: m.l + 6, y: Y(r.v) - 5 }, r.label));
  }
  if (o.endLabels) {
    const ends = o.series
      .filter((s) => s.pts.length && !s.dashed)
      .map((s) => ({ s: { ...s, name: s.name.replace(/, corrected$/, "") }, x: X(s.pts[s.pts.length - 1][0]), y: Y(s.pts[s.pts.length - 1][1]) }))
      .sort((a, b) => a.y - b.y);
    // only when the ends sit apart: converging labels are left to the legend
    if (ends.every((e, i) => i === 0 || e.y - ends[i - 1].y >= 13)) {
      for (const e of ends) {
        // a line that stops early keeps its dot at its own end, with a hairline leader to the label
        if (e.x < W - m.r - 6) root.append(svg("line", { class: "grid", x1: e.x + 6, x2: W - m.r + 4, y1: e.y, y2: e.y }));
        root.append(svg("circle", { cx: e.x, cy: e.y, r: 4, fill: e.s.color, class: "dot" }));
        root.append(svg("text", { class: "end-label", x: W - m.r + 9, y: e.y + 4 }, e.s.name));
      }
    }
  }

  // hover layer: the crosshair finds the X, one tooltip lists every series
  const hair = svg("line", { class: "hair", y1: m.t, y2: H - m.b, visibility: "hidden" });
  const band = svg("rect", { class: "brush", y: m.t, height: H - m.b - m.t, visibility: "hidden" });
  const hit = svg("rect", { x: m.l, y: m.t, width: W - m.r - m.l, height: H - m.b - m.t, fill: "transparent" });
  if (o.onBrush) hit.style.cursor = "crosshair";
  root.append(band, hair, hit);
  const px = (e: PointerEvent) => {
    const r = (root as unknown as SVGSVGElement).getBoundingClientRect();
    return Math.min(W - m.r, Math.max(m.l, ((e.clientX - r.left) / r.width) * W));
  };
  const inv = (p: number) => x0 + ((p - m.l) / (W - m.r - m.l)) * (x1 - x0);
  /** What the tooltip says at one x: the title and one row per series. */
  const tipData = (at: number) => ({
    title: o.xFmt(at),
    rows: o.series
      .filter((s) => s.pts.length)
      .map((s) => {
        const pt = s.pts.reduce((a, b) => (Math.abs(b[0] - at) < Math.abs(a[0] - at) ? b : a));
        return { color: s.color, value: o.yFmt(pt[1]), label: s.name };
      }),
  });
  let dragFrom: number | null = null;
  hit.addEventListener("pointerdown", (e) => {
    if (!o.onBrush) return;
    dragFrom = px(e as PointerEvent);
    // a synthetic pointer (a test, an automation) has no capture to take: the drag still works without it
    try {
      (hit as Element).setPointerCapture((e as PointerEvent).pointerId);
    } catch {
      /* no active pointer with this id */
    }
  });
  hit.addEventListener("pointermove", (ev) => {
    const e = ev as PointerEvent;
    const p = px(e);
    if (dragFrom !== null) {
      band.setAttribute("visibility", "visible");
      band.setAttribute("x", String(Math.min(p, dragFrom)));
      band.setAttribute("width", String(Math.abs(p - dragFrom)));
    }
    const xv = inv(p);
    const nearest = xs.reduce((a, b) => (Math.abs(b - xv) < Math.abs(a - xv) ? b : a));
    hair.setAttribute("x1", String(X(nearest)));
    hair.setAttribute("x2", String(X(nearest)));
    hair.setAttribute("visibility", "visible");
    const tip = tipData(nearest);
    showTip(e, tip.title, tip.rows);
  });
  const end = (ev: Event) => {
    const e = ev as PointerEvent;
    if (dragFrom !== null && o.onBrush) {
      const p = px(e);
      if (Math.abs(p - dragFrom) > 6) o.onBrush(inv(Math.min(p, dragFrom)), inv(Math.max(p, dragFrom)));
    }
    dragFrom = null;
    band.setAttribute("visibility", "hidden");
  };
  hit.addEventListener("pointerup", end);
  hit.addEventListener("pointerleave", () => {
    hair.setAttribute("visibility", "hidden");
    hideTip();
  });

  const wrap = el("div", { class: "chart-wrap" }, root as unknown as Node);
  const summary = chartSummary(
    o.series.map((s) => ({ name: s.name, pts: s.pts })),
    o.xFmt,
    o.yFmt
  );
  if (!o.onBrush) {
    // a picture for a screen reader: its name and the summary in one piece
    wrap.setAttribute("role", "img");
    wrap.setAttribute("aria-label", `${o.label}. ${summary}`);
  } else {
    const brush = o.onBrush;
    const id = `chart-${++chartSeq}`;
    const focusKey = `chart:${o.label}`;
    wrap.setAttribute("role", "group");
    wrap.setAttribute("aria-roledescription", "zoomable chart");
    wrap.setAttribute("aria-label", o.label);
    wrap.setAttribute("aria-describedby", `${id}-summary ${id}-keys`);
    wrap.setAttribute("tabindex", "0");
    wrap.setAttribute("data-focus", focusKey);
    wrap.append(el("p", { class: "sr-only", id: `${id}-summary` }, summary), el("p", { class: "sr-only", id: `${id}-keys` }, KEY_HELP));

    // the keyboard cursor: the crosshair and tooltip of the pointer, moved with the arrow keys
    const hideCursor = () => {
      hair.setAttribute("visibility", "hidden");
      band.setAttribute("visibility", "hidden");
      hideTip();
    };
    const paint = () => {
      const c = cursors.get(o.label);
      if (!c || c.at === null || c.at >= xs.length) return hideCursor();
      const x = X(xs[c.at]);
      hair.setAttribute("x1", String(x));
      hair.setAttribute("x2", String(x));
      hair.setAttribute("visibility", "visible");
      if (c.anchor !== null && c.anchor < xs.length) {
        const a = X(xs[c.anchor]);
        band.setAttribute("x", String(Math.min(a, x)));
        band.setAttribute("width", String(Math.abs(x - a)));
        band.setAttribute("visibility", "visible");
      } else band.setAttribute("visibility", "hidden");
      const r = (root as unknown as SVGSVGElement).getBoundingClientRect();
      const tip = tipData(xs[c.at]);
      showTip({ clientX: r.left + (x / W) * r.width, clientY: r.top + ((m.t + H - m.b) / 2 / H) * r.height }, tip.title, tip.rows);
      announce("live-status", cursorReadout(tip.title, tip.rows.map((row) => ({ name: row.label, value: row.value }))));
    };
    wrap.addEventListener("focus", paint);
    wrap.addEventListener("blur", hideCursor);
    wrap.addEventListener("keydown", (e) => {
      const c = cursors.get(o.label) ?? { at: null, anchor: null };
      const r = stepCursor(c, e.key, e.shiftKey, xs.length);
      if (!r.handled) return;
      e.preventDefault();
      if (e.key === "Escape") e.stopPropagation(); // a cancelled selection is not also a zoom reset
      if (r.zoom) {
        cursors.delete(o.label);
        const [a, b] = zoomBounds(xs, r.zoom[0], r.zoom[1]);
        brush(a, b);
        return;
      }
      cursors.set(o.label, r.cursor);
      paint();
    });
    // a re-render rebuilds the chart: show the cursor again if the chart still has the focus
    requestAnimationFrame(() => {
      if (document.activeElement === wrap) paint();
    });
  }
  if (o.onResetZoom) {
    // the way back sits on the chart itself: the toolbar is usually scrolled out of view here
    const reset = o.onResetZoom;
    hit.addEventListener("dblclick", () => reset());
    const btn = el("button", { type: "button", class: "zoom-reset", title: "Show the whole file again (double-click the chart, or press Esc)" }, "Reset zoom");
    btn.style.right = `${m.r + 6}px`;
    btn.onclick = () => reset();
    wrap.append(btn);
  }
  return wrap;
};

export const isDark = () =>
  document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === "dark"
    : matchMedia("(prefers-color-scheme: dark)").matches;

// --- small figures ------------------------------------------------------------

export const sparkline = (pts: [number, number][], color: string, w = 120, h = 28, useLog = true) => {
  const root = svg("svg", { width: w, height: h, viewBox: `0 0 ${w} ${h}`, class: "spark", "aria-hidden": "true" });
  const ok = pts.filter((p) => isFinite(p[1]) && p[1] > 0);
  if (ok.length < 2) return root;
  const X = lin(ok[0][0], ok[ok.length - 1][0], 2, w - 2);
  const ys = ok.map((p) => p[1]);
  const Y = (useLog ? log : lin)(Math.min(...ys), Math.max(...ys) * 1.0001, h - 3, 3);
  root.append(
    svg("path", {
      class: "line thin",
      stroke: color,
      d: ok.map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(""),
    })
  );
  return root;
};

/** One row of a shared-axis percentile strip: p50 dot, bar to p99, thin line to max. */
export const rangeStrip = (o: {
  width: number;
  lo: number;
  hi: number;
  p50: number;
  p99: number;
  max: number;
  color: string;
  threshold?: number;
}) => {
  const h = 22;
  const X = log(o.lo, o.hi, 6, o.width - 6);
  const root = svg("svg", { width: o.width, height: h, viewBox: `0 0 ${o.width} ${h}`, class: "strip", "aria-hidden": "true" });
  root.append(svg("line", { class: "grid", x1: 0, x2: o.width, y1: h / 2, y2: h / 2 }));
  if (o.threshold && o.threshold > o.lo && o.threshold < o.hi) {
    root.append(svg("line", { class: "ref", x1: X(o.threshold), x2: X(o.threshold), y1: 0, y2: h }));
  }
  root.append(svg("line", { class: "line muted", stroke: "var(--muted)", x1: X(o.p99), x2: X(o.max), y1: h / 2, y2: h / 2 }));
  root.append(svg("line", { x1: X(o.p50), x2: X(o.p99), y1: h / 2, y2: h / 2, stroke: o.color, "stroke-width": 4, "stroke-linecap": "round" }));
  root.append(svg("circle", { class: "dot", cx: X(o.p50), cy: h / 2, r: 5, fill: o.color }));
  root.append(svg("circle", { cx: X(o.max), cy: h / 2, r: 3, fill: "var(--surface-1)", stroke: "var(--muted)", "stroke-width": 1.5 }));
  return root;
};

export const axisStrip = (width: number, lo: number, hi: number, fmt: (v: number) => string) => {
  const X = log(lo, hi, 6, width - 6);
  const root = svg("svg", { width, height: 16, viewBox: `0 0 ${width} 16`, class: "strip", "aria-hidden": "true" });
  let lastRight = -Infinity;
  for (const t of logTicks(lo, hi, fmt)) {
    const x = X(t.v);
    const half = t.label.length * 3.2;
    if (x - half < Math.max(0, lastRight + 6) || x + half > width) continue;
    lastRight = x + half;
    root.append(svg("text", { class: "tick", x, y: 12, "text-anchor": "middle" }, t.label));
  }
  return root;
};
