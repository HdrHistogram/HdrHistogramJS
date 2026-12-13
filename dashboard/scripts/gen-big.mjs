// Runs gen-big.ts through Vite, so it uses the same development sources of the library as the dashboard.
// Usage: npm run gen:big -- [--hours 12] [--interval 1] [--tags 6] [--per-interval 300] [--out big/big-services.hlog]
import { createServer } from "vite";
import { createWriteStream, mkdirSync } from "node:fs";
import { once } from "node:events";
import { dirname, resolve } from "node:path";

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const out = resolve(arg("out", "big/big-services.hlog"));
mkdirSync(dirname(out), { recursive: true });
const stream = createWriteStream(out);
const server = await createServer({ server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom", logLevel: "error" });
try {
  const { generate } = await server.ssrLoadModule("/scripts/gen-big.ts");
  const t0 = Date.now();
  const { count, bytes } = await generate(
    {
      hours: Number(arg("hours", 12)),
      intervalSec: Number(arg("interval", 1)),
      tags: Number(arg("tags", 6)),
      perInterval: Number(arg("per-interval", 300)),
      progress: (f, histograms, b) => process.stdout.write(`\r${(100 * f).toFixed(1)}%  ${histograms} histograms  ${(b / 1e6).toFixed(0)} MB  ${((Date.now() - t0) / 1000).toFixed(0)} s`),
    },
    (chunk) => (stream.write(chunk) ? undefined : once(stream, "drain"))
  );
  stream.end();
  await once(stream, "finish");
  console.log(`\nwrote ${out}: ${count} histograms, ${(bytes / 1e6).toFixed(1)} MB in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
} finally {
  await server.close();
}
