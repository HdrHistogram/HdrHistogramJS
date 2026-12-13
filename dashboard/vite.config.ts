import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

// The dashboard consumes the library straight from this checkout's sources (unreleased development
// code), not from npm. The same alias serves the app, the tests and the scripts.
export default defineConfig({
  resolve: {
    alias: {
      "hdr-histogram-js": fileURLToPath(new URL("../src/index.ts", import.meta.url)),
    },
  },
  server: { fs: { allow: [".."] } },
  // module workers (the decoder pool) need ES output to import the library
  worker: { format: "es" },
  test: {
    include: ["src/**/*.spec.ts"],
    // a fresh process per test file, started in Europe/Paris: the time labels are local clock times, and
    // the golden baseline was captured at UTC+1 (see golden.spec.ts)
    pool: "forks",
    env: { TZ: "Europe/Paris" },
  },
});
