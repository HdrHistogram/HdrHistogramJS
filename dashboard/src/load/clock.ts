// The time state of a log file, at each chunk start. HistogramLogReader keeps two values as it
// reads: StartTime and BaseTime, set by "#[StartTime:" and "#[BaseTime:" lines anywhere in the file,
// and a BaseTime deduced from the first interval when none is set. A chunk decodes on its own, so it
// must start from the state the lines before it left: this pass computes that state, reading the
// file's bytes in order (no decoding, so it is cheap next to the chunk decode).

import type { TimeState } from "./types";

const WINDOW = 64 * 1024;
const NL = 10;
const CR = 13;
const HASH = 35;
const BRACKET = 91;
const COMMA = 44;
const SECONDS_PER_YEAR = 365 * 24 * 3600.0;
const enc = (s: string) => new TextEncoder().encode(s);
const START = enc("#[StartTime:");
const BASE = enc("#[BaseTime:");
const LEGEND = enc('"StartTimestamp"');
const decoder = new TextDecoder();

const startsWith = (line: Uint8Array, pat: Uint8Array) => {
  if (line.length < pat.length) return false;
  for (let i = 0; i < pat.length; i++) if (line[i] !== pat[i]) return false;
  return true;
};

/** The time of a header line: its second space-separated field, as the reader reads it. */
const valueOf = (line: Uint8Array) => Number.parseFloat(decoder.decode(line).split(" ")[1]);

/**
 * The reader's state before each of the given byte offsets (ascending, each at a line start). Mirrors
 * HistogramLogReader.nextIntervalHistogram line by line: header lines set the state, a comma line
 * with no base set deduces one from its own timestamp, every other line changes nothing.
 */
export const clockAt = async (blob: Blob, at: number[]): Promise<TimeState[]> => {
  const out: TimeState[] = [];
  let start = Number.NaN;
  let base = Number.NaN;
  let next = 0;
  // the state before the line that starts at `lineStart` (and before any later line)
  const before = (lineStart: number) => {
    while (next < at.length && at[next] <= lineStart) {
      out.push({ start, base });
      next++;
    }
  };
  const line = (b: Uint8Array) => {
    if (b.length >= 2 && b[0] === HASH && b[1] === BRACKET) {
      if (startsWith(b, START)) start = valueOf(b);
      else if (startsWith(b, BASE)) base = valueOf(b);
      return;
    }
    if (b.length > 0 && b[0] === HASH) return;
    if (startsWith(b, LEGEND)) return;
    // the reader deduces a base only while none is set (a set base is truthy; NaN and 0 are not)
    if (base) return;
    if (b.indexOf(COMMA) < 0) return;
    const tokens = decoder.decode(b).split(",");
    if (tokens[0].startsWith("Tag=")) tokens.shift();
    const ts = Number.parseFloat(tokens[0]);
    base = ts < start - SECONDS_PER_YEAR ? start : 0;
  };

  let pending: Uint8Array[] = [];
  let pendingStart = 0;
  for (let from = 0; from < blob.size; from += WINDOW) {
    const bytes = new Uint8Array(await blob.slice(from, Math.min(blob.size, from + WINDOW)).arrayBuffer());
    let p = 0;
    for (;;) {
      let e = p;
      while (e < bytes.length && bytes[e] !== NL && bytes[e] !== CR) e++;
      if (e === bytes.length) {
        // the line goes on into the next window
        if (!pending.length) pendingStart = from + p;
        if (p < bytes.length) pending.push(bytes.subarray(p));
        break;
      }
      before(pending.length ? pendingStart : from + p);
      line(pending.length ? concat([...pending, bytes.subarray(p, e)]) : bytes.subarray(p, e));
      pending = [];
      p = e + 1;
    }
  }
  if (pending.length) {
    before(pendingStart);
    line(concat(pending));
  }
  before(Number.POSITIVE_INFINITY);
  return out;
};

const concat = (parts: Uint8Array[]) => {
  const whole = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of parts) {
    whole.set(x, o);
    o += x.length;
  }
  return whole;
};
