// Random logs for property tests: several files, intervals with random windows (overlapping, unsorted,
// with ties), tags, values (zeros, empty intervals) and, optionally, different precision or unit per file.
import type { Rng } from "./prng";
import { int, pick } from "./prng";
import { BASE, type Spec } from "./logs";

interface RandomOptions {
  files: number;
  intervals: number;
  /** each file gets its own precision (2 or 3 significant digits) */
  mixPrecision?: boolean;
  /** each file after the first gets its own lowest discernible value (1 or 1024) */
  mixUnit?: boolean;
  /** how many distinct tags a file uses */
  tags?: number;
  /** every file uses this lowest discernible value (overrides mixUnit) */
  lowest?: number;
}

interface RandomFile {
  name: string;
  specs: Spec[];
}

const TAGS = ["alpha", "beta", "gamma", "delta"];

const valuesOf = (r: Rng): [number, number][] => {
  const k = int(r, 0, 4);
  const out: [number, number][] = [];
  for (let j = 0; j < k; j++) {
    // log-uniform values from 0 to about 10^6, with zeros now and then
    const v = r() < 0.1 ? 0 : int(r, 1, 10 ** int(r, 1, 6));
    out.push([v, int(r, 1, 4)]);
  }
  return out;
};

export const randomFiles = (r: Rng, o: RandomOptions): RandomFile[] => {
  const files: RandomFile[] = [];
  for (let f = 0; f < o.files; f++) {
    const digits = o.mixPrecision ? pick(r, [2, 3]) : 3;
    const lowest = o.lowest ?? (o.mixUnit && f > 0 ? pick(r, [1, 1024]) : f === 0 && o.mixUnit ? 1024 : 1);
    const tags = TAGS.slice(0, o.tags ?? TAGS.length);
    const specs: Spec[] = [];
    for (let k = 0; k < o.intervals; k++) {
      const start = BASE + int(r, 0, 30) * 1000 + (r() < 0.5 ? 0 : int(r, 0, 999));
      specs.push({
        start,
        end: start + int(r, 1, 2000),
        tag: tags[int(r, 0, tags.length - 1)],
        values: valuesOf(r),
        digits,
        lowest,
      });
    }
    files.push({ name: `f${f}.hlog`, specs });
  }
  return files;
};

/** The intervals of all the files, in file order: the store's own order for files of one chunk each. */
export const flatten = (files: RandomFile[]): Spec[] => files.flatMap((f) => f.specs);
