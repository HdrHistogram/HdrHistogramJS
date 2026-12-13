// Builds intervals as real library histograms, writes them as logs (or base64 lines) and loads them
// through the real ingest. The histograms kept here are the oracle's inputs.
import { build, decodeFromCompressedBase64, encodeIntoCompressedBase64, HistogramLogWriter } from "hdr-histogram-js";
import type { JsHistogram } from "hdr-histogram-js";
import { NO_TAG } from "../../load/types";
import { loadTexts } from "./load";
import type { Assembled } from "../../store";

export const BASE = Date.UTC(2026, 0, 1, 0, 0, 0);

/** One interval: its window (ms since the epoch), tag, recorded values with counts, layout. */
export interface Spec {
  start: number;
  end: number;
  tag?: string;
  values: [number, number][];
  digits?: number;
  /** lowest discernible value (a power of two gives a non-zero unitMagnitude) */
  lowest?: number;
}

/** The library histogram of a spec, with its window and tag set. */
export const histOf = (s: Spec): JsHistogram => {
  const lowest = s.lowest ?? 1;
  const h = build({
    numberOfSignificantValueDigits: (s.digits ?? 3) as 3,
    lowestDiscernibleValue: lowest,
    highestTrackableValue: 2 * lowest,
    bitBucketSize: 64,
    autoResize: true,
  }) as JsHistogram;
  for (const [v, c] of s.values) h.recordValueWithCount(v, c);
  h.startTimeStampMsec = s.start;
  h.endTimeStampMsec = s.end;
  h.tag = s.tag ?? NO_TAG;
  return h;
};

/** A histogram log text of the specs, in the order given. */
/** `ratio` is the writer's Interval_Max divisor (the log's max column is maxValue / ratio). */
export const logText = async (specs: Spec[], ratio = 1000): Promise<string> => {
  let out = "";
  const w = new HistogramLogWriter((s) => (out += s));
  w.outputLogFormatVersion();
  w.outputStartTime(BASE);
  w.outputLegend();
  for (const s of specs) await w.outputIntervalHistogram(histOf(s), (s.start - BASE) / 1000, (s.end - BASE) / 1000, ratio);
  return out;
};

/** A base64 text: one compressed histogram per line, no times. */
export const base64Text = async (specs: Spec[]): Promise<string> => {
  let out = "";
  for (const s of specs) out += `${await encodeIntoCompressedBase64(histOf(s))}\n`;
  return out;
};

/** Loads named logs (each a list of specs) as one dataset, the way the page does. */
export const loadLogs = async (files: { name: string; specs: Spec[]; ratio?: number; header?: string }[]): Promise<Assembled> =>
  loadTexts(await Promise.all(files.map(async (f) => ({ name: f.name, text: (f.header ?? "") + (await logText(f.specs, f.ratio)) }))));

/** Loads base64 files (one histogram per line). */
export const loadBase64 = async (files: { name: string; specs: Spec[] }[]): Promise<Assembled> =>
  loadTexts(await Promise.all(files.map(async (f) => ({ name: f.name, text: await base64Text(f.specs) }))));

/** The histogram as the page reads it: encoded and decoded (the library's own decoder, 64-bit buckets, as load/decode.ts). */
export const decodedOf = async (s: Spec): Promise<JsHistogram> => {
  const h = (await decodeFromCompressedBase64(await encodeIntoCompressedBase64(histOf(s)), 64)) as JsHistogram;
  h.startTimeStampMsec = s.start;
  h.endTimeStampMsec = s.end;
  return h;
};

/** decodedOf for each spec, in order. */
export const decodedAll = (specs: Spec[]): Promise<JsHistogram[]> => Promise.all(specs.map(decodedOf));
