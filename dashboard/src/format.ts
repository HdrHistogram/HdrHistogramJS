// formatting helpers. Histogram values are unitless integers; the
// user tells us (or we guess) what one unit is worth.

export type Unit = "ns" | "us" | "ms" | "s";
export const UNIT_NS: Record<Unit, number> = { ns: 1, us: 1e3, ms: 1e6, s: 1e9 };
export const UNIT_SHORT: Record<Unit, string> = { ns: "ns", us: "µs", ms: "ms", s: "s" };
export const UNIT_LABEL: Record<Unit, string> = {
  ns: "nanoseconds",
  us: "microseconds",
  ms: "milliseconds",
  s: "seconds",
};

const sig = (v: number, digits = 3) => String(Number(v.toPrecision(digits)));

/** Formats a raw histogram value as a duration with an auto-picked unit. */
export const makeDurationFormatter = (unit: Unit) => (raw: number): string => {
  const ns = raw * UNIT_NS[unit];
  if (!isFinite(ns)) return "-";
  if (ns === 0) return "0";
  // the unit is picked after rounding to the displayed digits: 999.9 ns shows as 1 us, not 1000 ns.
  // Sign-agnostic, so negative durations get the same unit as positive ones.
  for (const u of ["ns", "us", "ms"] as const) {
    const v = sig(ns / UNIT_NS[u]);
    if (Math.abs(Number(v)) < 1e3) return `${v} ${UNIT_SHORT[u]}`;
  }
  return `${sig(ns / 1e9)} s`;
};
/** Parses "100ms", "2.5 s", "750us" into a raw histogram value. */
export const parseDuration = (text: string, unit: Unit): number | null => {
  // the Greek mu (U+03BC, U+039C) is read as the micro sign (U+00B5)
  const normalised = text.replace(/[\u03bc\u039c]/g, "\u00b5");
  const m = /^\s*([\d.]+)\s*(ns|us|\u00b5s|ms|s)?\s*$/i.exec(normalised);
  if (!m) return null;
  const n = Number(m[1]);
  if (!isFinite(n) || n <= 0) return null;
  const u = (m[2] ?? "ms").toLowerCase().replace("\u00b5", "u") as Unit;
  return (n * UNIT_NS[u]) / UNIT_NS[unit];
};
/** Counts: plain integers below 10,000, then K, M, B, T. The unit is picked after rounding, so 999,999 is 1M, not 1000K. */
export const fmtCount = (n: number): string => {
  if (!isFinite(n)) return "-";
  const a = Math.abs(n);
  const sign = n < 0 && Math.round(a) !== 0 ? "-" : "";
  if (Math.round(a) < 10_000) return `${sign}${Math.round(a).toLocaleString("en-US")}`;
  for (const [scale, suffix] of [[1e3, "K"], [1e6, "M"], [1e9, "B"]] as const) {
    const v = sig(a / scale);
    if (Number(v) < 1e3) return `${sign}${v}${suffix}`;
  }
  return `${sign}${sig(a / 1e12)}T`;
};
/** 99 -> "99%", 99.9 -> "99.9%", 99.99 -> "99.99%" */
export const fmtPct = (p: number, maxDecimals = 4): string =>
  isFinite(p) ? `${Number(p.toFixed(maxDecimals))}%` : "-";
/** Share with enough decimals to show how far from 100% it is. */
export const fmtShare = (fraction: number): string => {
  if (!isFinite(fraction)) return "-";
  const p = fraction * 100;
  if (p >= 100) return "100%";
  const miss = 100 - p;
  const decimals = miss >= 1 ? 1 : miss >= 0.1 ? 2 : miss >= 0.01 ? 3 : 4;
  // floor so 99.996% never rounds up to a comforting "100%". The floor is taken on the decimal
  // value: float noise (0.29 * 100 is 28.999...) is snapped to the integer it stands for.
  const f = Math.pow(10, decimals);
  const x = p * f;
  const r = Math.round(x);
  const floored = Math.abs(x - r) < 1e-9 ? r : Math.floor(x);
  return `${(floored / f).toFixed(decimals)}%`;
};
export const fmtClock = (ms: number): string =>
  isFinite(ms) ? new Date(ms).toLocaleTimeString("en-GB", { hour12: false }) : "-";

export const fmtSpan = (ms: number): string => {
  if (!isFinite(ms)) return "-";
  const s = ms / 1000;
  if (s < 90) return `${sig(s)} s`;
  if (s < 5400) return `${sig(s / 60)} min`;
  return `${sig(s / 3600)} h`;
};
