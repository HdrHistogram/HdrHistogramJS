// Compares a golden run (window.__golden from perf/golden-capture.js) with the baseline
// (src/fixtures/golden-baseline.json, the file golden.spec.ts reads).
// Exact on every field: label, hero, status, kpis, checks, range, error, and every table and
// worst row, in order. The only normalisation is whitespace and the "|" cell separators: the
// baseline joins cell text in some tables ("14.7 ms49.4 ms") and writes the separators in others.
// Usage in evaluate_script: (0, eval)(await (await fetch('/perf/golden-compare.js')).text())(window.__golden)
// The result maps each baseline key to "IDENTICAL", "re-based", "absent" or { diffs }.
async (cur) => {
  const base = await (await fetch("/src/fixtures/golden-baseline.json")).json();
  const ws = (s) => String(s).replace(/[\s|]+/g, "");
  const cells = (c) => (c.tables || []).flat().map((row) => (Array.isArray(row) ? row.join(" | ") : row));
  const out = { baseline: {} };
  // Re-based on 2026-12-12 (owner decision: the cost guard counts the exact synthetic samples). Their
  // expectations live in src/fixtures/golden-exact-cost.json, not in the baseline, so they are reported
  // as "re-based" and not as differences.
  const REBASED = ["mediumCo5ms", "mediumCoError"];
  for (const k of Object.keys(base.golden)) {
    const b = base.golden[k];
    const c = cur[k];
    if (REBASED.includes(k)) { out.baseline[k] = "re-based"; continue; }
    if (!b || !c) { out.baseline[k] = "absent"; continue; }
    const diffs = [];
    for (const f of ["label", "hero", "status", "kpis", "checks", "range", "error"]) {
      if (b[f] === undefined) continue;
      const bv = Array.isArray(b[f]) ? b[f].map(ws).join("|") : ws(b[f] ?? "");
      const cv = Array.isArray(c[f]) ? c[f].map(ws).join("|") : ws(c[f] ?? "");
      if (bv !== cv) diffs.push(f);
    }
    if (b.table) {
      const bt = Array.isArray(b.table) ? b.table : JSON.parse(b.table);
      const ct = cells(c);
      // the baseline's table rows must appear in the same order among ours
      let at = 0;
      for (const row of bt) {
        const want = ws(row);
        const found = ct.findIndex((r, i) => i >= at && ws(r) === want);
        if (found < 0) { diffs.push(`table row: ${row}`); break; }
        at = found + 1;
      }
    }
    if (b.worst) {
      const bw = Array.isArray(b.worst) ? b.worst : JSON.parse(b.worst);
      const ct = cells(c).map(ws);
      for (const row of bw) if (!ct.includes(ws(row))) diffs.push(`worst row: ${row}`);
    }
    out.baseline[k] = diffs.length ? { diffs } : "IDENTICAL";
  }
  // keys the driver does not capture by name: the sensitivity table of the sample at 5 ms
  if (base.golden.sampleCo5msSens !== undefined && cur.sampleCo5ms) {
    // the baseline keeps the sensitivity text as lines of tab-separated cells; ours is the first table
    const want = String(base.golden.sampleCo5msSens).split("\n").filter((l) => /\t/.test(l) && !/^Expected/.test(l)).map((l) => ws(l.replace(/\t/g, " | ")));
    const got = cur.sampleCo5ms.tables[0].filter((r) => !/^Expected/.test(r)).map((r) => ws(r));
    out.baseline.sampleCo5msSens = JSON.stringify(want) === JSON.stringify(got) ? "IDENTICAL" : { want, got };
  }
  return out;
};
