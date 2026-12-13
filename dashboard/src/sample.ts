// a SIMULATED histogram log, so the dashboards have something
// richer to show than the tiny idle jHiccup logs in test_files. It is written
// with HistogramLogWriter and then read back through the same path as a real
// file. Nothing here is a measurement; the page says so wherever it is shown.
import { build, HistogramLogWriter } from "hdr-histogram-js";

const mulberry32 = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

export const SAMPLE_NAME = "simulated-services.hlog";
/** Values are recorded in microseconds. */
export const buildSampleLog = async (): Promise<string> => {
  const rnd = mulberry32(42);
  const gauss = () => {
    const u = Math.max(rnd(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
  };
  const logNormal = (medianUs: number, sigma: number) =>
    Math.max(1, Math.round(medianUs * Math.exp(sigma * gauss())));

  let out = "";
  const writer = new HistogramLogWriter((s) => (out += s));
  const startMs = Date.UTC(2026, 11, 12, 9, 0, 0);
  writer.outputComment("[SIMULATED DATA - generated in the browser by the dashboard]");
  writer.outputLogFormatVersion();
  writer.outputStartTime(startMs);
  writer.outputLegend();

  const intervalSec = 5;
  const intervals = 120; // 10 minutes
  for (let i = 0; i < intervals; i++) {
    const t = i * intervalSec;
    const load = 1 + 0.35 * Math.sin((i / intervals) * Math.PI * 2);
    const samplers: Record<string, () => number> = {
      // steady and fast
      auth: () => logNormal(4_000, 0.35),
      // bimodal: cache hit vs miss; the miss share doubles from 6:00 to 8:00
      search: () => {
        const missShare = t >= 360 && t < 480 ? 0.6 : 0.3;
        return rnd() < missShare ? logNormal(28_000, 0.4) : logNormal(1_200, 0.3);
      },
      // slow dependency from 3:30 to 5:00: 8% of requests take ~12x longer
      checkout: () => {
        const v = logNormal(35_000, 0.45);
        return t >= 210 && t < 300 && rnd() < 0.08 ? v * 12 : v;
      },
    };
    for (const [tag, sample] of Object.entries(samplers)) {
      const h = build({ numberOfSignificantValueDigits: 3 });
      const n = Math.round((tag === "auth" ? 900 : 1500) * load * (0.9 + 0.2 * rnd()));
      for (let k = 0; k < n; k++) h.recordValue(sample());
      // one stall at 7:40 on checkout
      if (tag === "checkout" && t === 460) {
        for (let k = 0; k < 40; k++) h.recordValue(logNormal(1_800_000, 0.15));
      }
      h.tag = tag;
      await writer.outputIntervalHistogram(h, t, t + intervalSec, 1000);
    }
  }
  return out;
};
