// Loads text logs through the real ingest (geometry, chunking, assemble), decoding in this process
// the way golden.spec.ts does. Test helpers only.
import { ingest, type Decoder, type Source } from "../../load/ingest";
import { decodeChunk } from "../../load/decode";
import type { ChunkResult } from "../../load/types";
import type { Assembled } from "../../store";

const inProcess: Decoder = async (tasks, total, onProgress, isCurrent) => {
  const out: ChunkResult[] = [];
  let bytes = 0;
  let histograms = 0;
  for (const task of tasks) {
    if (!isCurrent()) throw new Error("stale load");
    const r = await decodeChunk(task);
    out.push(r);
    bytes += r.bytes;
    histograms += r.count;
    onProgress({ bytes, total, histograms });
  }
  return out;
};

/** Loads named texts (each one a log or base64 file) as one dataset. */
export const loadTexts = (files: { name: string; text: string }[]): Promise<Assembled> => {
  const sources: Source[] = files.map((f) => ({ name: f.name, blob: new Blob([f.text]) }));
  return ingest(sources, () => {}, () => true, inProcess).then((r) => r.assembled);
};
