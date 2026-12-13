// Test helpers: histograms and log texts written with the library's own writer.
import { build, HistogramLogWriter, encodeIntoCompressedBase64 } from "hdr-histogram-js";
import type { JsHistogram } from "hdr-histogram-js";
import { NO_TAG } from "../types";

interface HistogramSpec {
  values: number[];
  digits?: number;
  lowest?: number;
  tag?: string;
}

/** A histogram recorded with the given values, on the given layout. */
export const histogramOf = (s: HistogramSpec): JsHistogram => {
  const h = build({
    numberOfSignificantValueDigits: (s.digits ?? 3) as 3,
    lowestDiscernibleValue: s.lowest ?? 1,
    highestTrackableValue: 3_600_000_000,
    autoResize: true,
  }) as JsHistogram;
  for (const v of s.values) h.recordValue(v);
  h.tag = s.tag ?? NO_TAG;
  return h;
};

interface IntervalSpec extends HistogramSpec {
  startSec: number;
  lengthSec: number;
}

/** A V2 interval log text: the library's writer's lines, with the given header lines before them. */
export const logText = async (intervals: IntervalSpec[], header: string[] = [], legend = true): Promise<string> => {
  let out = "";
  const writer = new HistogramLogWriter((s) => (out += s));
  for (const line of header) out += `${line}\n`;
  if (legend) writer.outputLegend();
  for (const iv of intervals) {
    const h = histogramOf(iv);
    await writer.outputIntervalHistogram(h, iv.startSec, iv.startSec + iv.lengthSec, 1000);
  }
  return out;
};

/** One compressed base64 histogram, as a pasted text holds it. */
export const base64Of = async (s: HistogramSpec): Promise<string> => encodeIntoCompressedBase64(histogramOf(s));
