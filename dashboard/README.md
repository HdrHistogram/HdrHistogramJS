# HDR Latency Viewer

A single page that reads HdrHistogram files and shows their latency: percentile charts over time, a
percentile spectrum per series, a side-by-side table, and an SLO verdict. Everything is decoded and
computed in the browser tab. No file leaves the machine.

It is built against the unreleased v4 sources of the library in this checkout (`../src`), not against
a published npm release. The alias `hdr-histogram-js` points at `../src/index.ts` (see
`vite.config.ts`), so the page and its tests run the same code as the library's development tree.

Design history (the research behind the layout, the review rounds, the variant decision): see
[docs/design-history.md](docs/design-history.md).

## What it is, and what it is not

- It is a viewer and an analysis tool for one or more recorded histogram files, for an engineer who
  wants to know whether a latency target was met and where the tail comes from.
- It is not a monitoring system and not a live dashboard: it has no server, no upload, no storage,
  and no network calls. Fonts and icons are system fonts and inline SVG.
- Every number depends on the recorded unit of the values, which a histogram file does not store.
  The page guesses it from the log where it can, shows the evidence, and asks you to check it.

## Inputs

Drop files anywhere on the page, use "Open files", pick one from the sample menu, or paste text.

- **Interval logs (V2 format)**: `.hlog` files with `#[Histogram log format version ...]` and the
  `StartTimestamp, Interval_Length, Interval_Max, Interval_Compressed_Histogram` columns. Each interval
  becomes one histogram; the time axis comes from the timestamps.
- **Tagged logs**: lines with a `Tag=` prefix. Each tag becomes its own series, and an untagged group
  is one more series.
- **jHiccup logs**: detected from their header. Values are called "samples" and the coordinated
  omission choice starts on "Already corrected when recorded", because jHiccup corrects while it
  records.
- **A single compressed base64 histogram**, by file or pasted anywhere on the page. It has no time
  axis, so there is no time chart and no time range.
- **Several files at once** are read as one dataset. Their series are listed together, and a series
  name carries its file name when the file is tagged (for example `tagged-Log.logV2.hlog · A`). The
  files are read on one time axis, so their time bases should agree; the page does not reconcile them.

Malformed lines are skipped and counted. The page says how many lines were skipped and names the
first three with their file and line number. Lines that look like comments or headers are not counted
as skipped.

A load fails, and the page shows the reason instead of a dashboard, when:

- no histogram can be read because every data line was skipped (the first skipped line is named);
- the input holds no histogram at all;
- a histogram payload is corrupt or truncated (reported with its file and line);
- a bucket holds more than 4 billion counts in one interval;
- a decode worker fails.

A newer file that is opened while an older one is still loading replaces it: the older load stops and
shows nothing.

## Running it

```
cd dashboard
npm install
npm run dev        # http://localhost:5173/
npm test           # the unit, characterization and golden tests (node, no browser)
npm run typecheck  # tsc --noEmit
npm run build      # production build into dist/
```

The library's WebAssembly blob is a prerequisite. `src/wasm/generated-wasm.ts` is git-ignored and is
produced by `npm run asbuild` at the repository root (after `npm ci` there). `npm run dev`, `npm test` and
`npm run build` build it when it is missing (their `predev`, `pretest` and `prebuild` hooks).

`npm run test:watch` runs the tests in watch mode. Two performance specs are skipped by default:
`PERF=1 npx vitest run src/testing/core/perf.spec.ts` (medium file) and
`PERF_BIG=1 npx vitest run src/testing/core/perf-big.spec.ts` (needs the big file, see below).

### Simulated data and the big file

The page starts on a simulated log (three tags, ten minutes, one slow dependency, a cache-miss surge
and a stall) so there is something to read. The page labels simulated data as such, and the sample
menu offers two logs from `../test_files/`.

`npm run gen:big` writes a simulated stress file to `big/big-services.hlog` (259,200 histograms, 6 tags,
12 hours at 1 s, 121 MB, git-ignored). Options, all optional:

```
npm run gen:big -- --hours 12 --interval 1 --tags 6 --per-interval 300 --out big/big-services.hlog
```

`--per-interval` is the average number of recorded values per histogram. In development only, the
sample menu then also offers the big file and a medium one (21,600 histograms, 10 MB) from `big/`. The
generator is in `scripts/gen-big.ts`; `scripts/gen-big.mjs` runs it through Vite so it uses the same
library sources.

## How to read the page

The page has four parts, top to bottom: the verdict, the trust checklist ("Before you trust these
numbers"), the distribution (percentile spectra and the side-by-side table), and the changes over time.

### The verdict

The verdict is one sentence and a status. It is given only when the rules below allow it. Otherwise it
is neutral and says why.

- **No SLO threshold typed**: no verdict. The hero shows the p99, and the charts draw a reference line
  at the file's own p99, rounded up.
- **Unit**: no verdict while the recorded unit is unknown or guessed and not confirmed, or while the
  chosen unit contradicts the log and is not confirmed. Confirming a unit that contradicts the log
  gives a verdict with a warning, because the guess itself can be wrong.
- **Too few to judge**: no verdict when the target allows fewer than 10 slow requests. A target of
  99% over 999 requests allows 9 and is neutral; over 1,000 it allows 10 and is judged.
- **The figure** is the merged share of requests within the threshold, with the decimals that show how
  far it is from 100%.
- **Met or missed**: the target meets when the share is at or above it. The budget used is the slow
  share divided by the share the target allows; over 100% the verdict misses. A share exactly at the
  target meets, with the whole budget used and not over.
- **A series that misses on its own** is named in the verdict even when the merged figure passes, if
  that series has enough requests to be judged. A series too small to judge does not fail the verdict.
  Two judged series that both miss are named worst first.
- **Headroom**: a verdict that meets with more than three quarters of the budget spent is a warning
  ("little headroom").
- **Expected-interval sensitivity**: when a correction is on, the verdict must not flip across the
  sensitivity rows (see below). If it flips, the verdict is neutral and names where it misses and where
  it meets. While the rows are still being computed, the verdict is neutral and says so.
- **Refused rows** (see below) do not block the verdict. They add a caveat that names the intervals
  that could not be checked.

The headline figure is the merged share even when one series misses. The verdict sentence and the
"side by side" table name the series that misses. This was a decision of the maintainer, not an
oversight.

### Thresholds are bucket-granular

Counts follow the histogram's buckets, not the exact values. A recorded value of 100,020 (100.02 ms,
if the unit is microseconds) falls in a bucket that starts at 99,968, so it counts as within a
100,000 threshold (100 ms). The test `data.spec.ts` ("counts are bucket-granular") pins this. The
width of the buckets is set by the file's significant digits.

### Units and durations

- The recorded unit selector shows the guess and the evidence for it ("the first interval's max is
  2.769 in the log's max column (milliseconds by convention) ...").
- Durations you type take a unit: `250us` (or `µs`), `100ms`, `2s`, `40ns`. A bare number is
  milliseconds.
- A value that does not parse is kept out of the page and the field keeps the value still in use,
  with a message that names it.

### Coordinated omission

A load generator that waits for each response before sending the next one stops measuring during a
stall, so the requests it would have sent during the stall are missing from the file. The page asks
you to say how the data was recorded: "Not checked", "Already corrected when recorded" (jHiccup is set
to this automatically), or "Correct it, expected interval".

When you choose "Correct it", the page adds the synthetic samples the library's
`copyCorrectedForCoordinatedOmission` rule adds: each recorded value v is also recorded at v - k x
interval for every k while the result stays at or above the interval. The correction is applied per
time column and the columns are summed, so it follows the same rule as the library's `add()`. The
counts shown as "recorded" stay the recorded ones and are labelled as such.

The corrected and recorded values are shown together, so the gap is visible. "p99 is 9.1x higher once
corrected" is an example of the trust line.

**Cost guard.** A small expected interval against a file with long stalls can need a very large number
of synthetic samples. The page computes the exact number before correcting and refuses the correction
above **20,000,000 synthetic samples**. The refused interval is shown with the number it would need and
the smallest 1-2-5 interval whose exact cost is within the limit (the medium file at 2 ms: "Try 5 ms or
more"). The count is exact, the count the correction adds, for an interval that is exact in binary, such
as 2, 5.75 or 0.25 ms. For one that is not, such as 0.1 or 1/3 ms, the library's loop can add a sample or
drop one at a boundary: the page takes the count from the same loop when it is within the limit, and a
refused figure is the closed form, which can differ from the exact count by up to one sample per recorded
sample.

**Sensitivity table.** The answer depends on the interval you type, so the page also shows it at
0.25x, 0.5x, 2x, 4x and 10x of the typed value, next to the typed one (marked "yours"). Each row shows
the share within the threshold and the p99. A row above the cost guard is "not computed: too many
synthetic samples for the browser" and muted; the verdict is still given from the other rows, with the
caveat described above.

## Keyboard and pointer

- **Zoom to a time range**: drag across a time chart. Or focus the chart and use the left and right
  arrow keys to move along the intervals, hold Shift to select a range, and press Enter to zoom to it.
  Home and End jump to the first and last interval.
- **Back to the whole file**: press Esc (when no field has the focus), double-click a time chart, use
  a "Reset zoom" button on a zoomed chart or in the sticky app bar, or use "Whole file" in the time-range
  field.
- **Cancel a selection**: Esc cancels a pending selection first; with none, Esc zooms out.
- **Popovers**: the "?" buttons open an explanation on hover, focus or click. Esc closes an open one
  without also resetting the zoom.
- **Table view**: each chart has a "Table" toggle with its data, which is the non-hover path to the
  numbers.
- **Series focus**: click a series name in the side-by-side table to focus the page on that series.

## Architecture

The data path runs in five steps, and each step only depends on the ones before it:

1. **Decode** (`src/load/ingest.ts`, `decode.ts`, `decode.worker.ts`, `clock.ts`). The file is cut into
   2 MiB chunks aligned to line ends, and a pool of module workers (2 to 8, depending on the cores)
   decodes them with the library's `HistogramLogReader` and `decodeFromCompressedBase64`. Each worker
   returns typed arrays. Time bases carry across chunks.
2. **Store** (`src/store.ts`). The page never keeps a JsHistogram per interval. Each interval is a
   range of (bucket index, count) pairs in typed arrays, with its time, total, max and min. Decoded
   chunks are transferred to the main thread, so the workers hold no buffers after the load.
3. **Query** (`src/query.ts`, `series.ts`, `pipeline.ts`). A selection (time range, series, unit,
   threshold, target, correction) is merged by summing bucket counts in a dense array, and percentiles
   are read with the library's own rounding. A merge of one interval keeps that interval's layout, and
   a merge of several is recorded on the default layout, as `add()` always did. Results are cached per
   (series, range); threshold and theme changes do not recompute. The 4-level pyramid
   (`src/pyramid.ts`: pre-merged blocks of 16, 64, 256 and 1024 intervals per series) is built after
   the load and queries use it once it is ready: in a query worker per series by default, and on the
   main thread, in slices, with `?workers=off`.
3b. **Query workers** (`src/workers/`). By default, once a dataset has a time axis, the store is split
   by series (`shard.ts`: each part keeps its intervals in file order, so the max and min replay is the
   same as on the main thread) and the parts are transferred to a pool of up to six module workers
   (`query.worker.ts`, series `s` goes to worker `s mod n`). Each worker runs the page's own `rawSeries()`
   on its shard and builds that series' pyramid (`host.ts`), and replies with plain sparse counts, bins
   and columns (`pool.ts`). The main thread rebuilds the series views, keeps the per-interval metadata,
   and computes the All view (`allFromWorkers`; when the parts do not line up it fetches the range's
   intervals from the workers). Correction, the cost guard and the sensitivity rows stay on the main
   thread. A request older than the newest one a worker has seen is answered stale. The shards are made
   while no query runs, and each source segment is released as it is copied, so the pairs are held once.
   A worker error, or a failed install, reloads the dataset on the main thread, once and with one
   console warning. `?workers=off` keeps every query on the main-thread path; the golden and the
   correctness specs run on that path.
4. **Correction** (`src/correction.ts`). The coordinated-omission rule written over the sparse counts,
   with the cost guard and the sensitivity computation.
5. **View-model and renderer** (`src/viewmodel.ts`, `dashboard.ts`, `charts.ts`, `a11y.ts`,
   `format.ts`). The view-model is plain data: the verdict, the KPIs, the tables and every sentence on
   the page, with no DOM and no globals. The renderer draws it as HTML and inline SVG. The keyboard
   rules for the charts and the announcements are pure functions in `a11y.ts`.

`src/main.ts` holds the controls' state and the render loop; `src/data.ts` builds the dataset summary
(the unit guess, the auto threshold); `src/sample.ts` writes the simulated log.

On the main thread (`?workers=off`, and until the workers hold a dataset) the merges, the correction and
the pyramid build run here. Those are sliced and dropped when superseded (a new selection or a new
file), so a stale computation stops.

## Testing

`npm test` runs 579 tests in 20 files (3 more, in the two performance files, are skipped by default; 31 of
the 579 are the query-worker specs in `src/workers/`). Each
file runs in its own process with `TZ=Europe/Paris`, because the time labels are local clock times and the
golden baseline was captured at UTC+1.

- **The library is the oracle.** The test helpers in `src/testing/core/` build the expected numbers
  with the library's own `add()` and `copyCorrectedForCoordinatedOmission` on `JsHistogram`s, and the
  page's paths are checked against them over seeded random files (`prng.ts`, `random.ts`).
- **The golden test** (`src/golden.spec.ts`) runs the real pipeline in node, with no browser and no
  worker, and checks every number and sentence of the page against `src/fixtures/golden-baseline.json`.
  That file was captured on the original prototype code, before the refactors, and is not regenerated
  from the current code. `src/fixtures/golden-exact-cost.json` re-bases two of its entries
  (`mediumCo5ms` and `mediumCoError`): the cost guard now counts the exact synthetic samples, which moved
  the medium file at 5 ms under the limit (19.0M samples, previously refused at an estimate of about
  23.5M). The file also holds the refusal of the 2 ms case, whose suggestion is now 5 ms (the smallest
  1-2-5 interval within the limit), not 10 ms. The baseline is unchanged; the re-based entries are
  superseded by the new file.
- **Pipeline spec** (`src/pipeline.spec.ts`) states the rules of `src/pipeline.ts` one by one: the unit
  guess and the unit note (its kind and its block), the threshold and the placeholder, the sensitivity
  rows and their states, the cost guard and its suggestion, the selection and its cache key, and
  `openDataset`. Each case is checked against the library or against the rule as the README states it.
- **Verdict and view-model tests** (`viewmodel.spec.ts`, `viewmodel-trust.spec.ts`,
  `viewmodel-who.spec.ts`) state the verdict rules as test names. They are the specification of the
  rules above.
- **Browser golden check.** `perf/golden-capture.js` drives the page through its real controls (the
  sample menu, the correction select and interval field, a drag-to-zoom) and returns what the page
  shows; `perf/golden-compare.js` compares that with the baseline fixture above. Paste the scripts with
  `(0, eval)(await (await fetch('/perf/golden-capture.js')).text())()` in a browser tab on the dev
  server.
- **Modules without unit tests.** `main.ts` (the controls, the state and the render loop), `dashboard.ts`
  and `charts.ts` (the DOM and the inline SVG) have no spec file. `sample.ts` (the simulated log) and
  `scripts/gen-big.ts` have none either: the golden test builds both, so they are run but not checked on
  their own. `series.ts` has no spec file, but `correction.spec.ts` and `pipeline.spec.ts` drive its merge
  and correction paths, so it is covered indirectly. The DOM wiring of the controls, the keyboard, the
  popovers and the zoom was verified in the browser only; no test runs it.
- **Characterization, then rebuilding in groups.** Several modules were first covered by
  characterization tests of their current behaviour, then rebuilt in groups rather than strictly one
  test at a time. `pyramid.ts` was re-typed rather than independently rewritten.
- **Performance specs** (`src/testing/core/perf.spec.ts`, `perf-big.spec.ts`) print their timings. The
  medium one times a whole compute with a correction at 100 ms and at 5 ms (each sample printed); the big
  one also checks that the pyramid on and off give equal numbers for three ranges.

## Performance

Measured in Chrome on the dev server, 1440 x 900, 12 logical cores. The machine is shared, so a step
varies by up to 1.5x between runs.

| Step | Figure |
|---|---|
| Medium file (10 MB, 21,600 histograms): load | about 0.55 s, progress shown, no long task |
| Big file (121 MB, 259,200 histograms, 6 series): load through "Open files" | 3.9 s (measured 2026-12-12), progress shown, no dropped frame |
| Big file: load from the sample menu | 3.8 s, progress shown from 0.1 s (same file, same KPIs) |
| Big file: zoom to a new range, query workers (default) | 49 to 72 ms to updated numbers, 63 to 97 ms to the painted frame (seven fresh ranges, dev server, 2026-12-13) |
| Big file: zoom to a new range, `?workers=off` | 0.17 to 0.21 s (medians 183 ms for 30-55%) |
| Big file: zoom during the build (right after load) | 145 ms with workers; 349 ms with `?workers=off` (the pyramid is still being built) |
| Big file: correction at 100 ms | 65 to 85 ms to corrected numbers (it was about 0.2 s while the correction used a lookup table; the table is gone) |
| Big file, production build (`vite preview`) | load 3.3 s; zoom 46 to 70 ms to updated numbers (median 57), 59 to 95 ms painted (median 79), 21 ranges, no task over 50 ms (2026-12-13) |
| Big file: SLO target, zoom reset from cache, series focus | 15 to 28 ms of render (2026-12-13); SLO threshold 28 to 33 ms |
| Big file: memory, `?workers=off` | 302 MB store and 188 MB pyramid on the main thread (JS heap about 600 MB at load end, 760 MB after the pyramid) |
| Big file: memory, query workers (default) | 16 MB of metadata on the main thread (JS heap about 520 MB at load end, 520 MB after the attach); the pairs (about 286 MB) and the pyramids move to the workers. Worker heap is not measured |

A/B on the big file, Chrome, 2026-12-12 (workers off and on, interleaved in one session, fresh ranges each
round; ms, medians). Final build, three rounds of the interaction block: zoom 30-55% 183 to 112 (-39%),
keyboard zoom 85 to 85, zoom reset 72 to 72, series focus 50 to 51, series reset 78 to 79, SLO threshold
65 to 64, SLO target 71 to 73, theme 75 to 75, correction on at 100 ms 79 to 83 (+5%), expected interval
100 ms 68 to 64, correction off 71 to 71. The five-range comparison was run on the build before the
shard release and the fallback were added (four rounds): 30-55% 188 to 142 (-25%), 40-60% 177 to 125
(-30%), 10-90% 231 to 150 (-35%), 1% 119 to 87 (-27%), unaligned 182 to 125 (-32%). Load: 3.7 s with and
without the workers. Longest main-thread task during load and attach: 79 ms with the workers, 61 ms
without. The keyboard zoom is in whole-file columns of three minutes; the 38 s range was reached by two
pointer zooms and then read from the page.

The pyramid is built after the load: about 1 s on the big file, ready about 1.4 s after the load
finishes. In node (`PERF_BIG=1`, medians, one run on 2026-12-12) the big file gave 163 ms for the
30-55% range and 189 ms for 10-90% with the pyramid, against 231 and 396 ms without it. Those numbers
are not browser figures.

The worker heap was not measured: the page is not cross-origin isolated, so the browser does not report
it. `performance.memory` after the load is about 0.6 GB, and it grows during the interactions and falls
between them.

Where the time goes: on the big file, a zoom spends about 16 ms per series on the columns (adds,
compaction of each column's bucket domain, pairs and percentiles), then rendering.

Render cost, 2026-12-12 (dev server, big file, `?perf=1` records each render's phases in
`window.__phases`; one run per row, Chrome, 1440 px). Before, then after this change:

| Phase | Before | After |
|---|---|---|
| One render, view-model (zoom to 30-55%) | about 22 ms | about 15 ms |
| One render, DOM build (zoom) | about 5 ms | about 5 ms |
| Renders per zoom | 3 (about 80 ms of render) | 2 (about 22 ms of render) |
| Theme toggle, render phases | about 30 ms (full rebuild) | none: a CSS switch, about 14 ms wall |
| Zoom reset from cache, render | about 55 ms | about 43 ms |
| SLO threshold change, render | about 35 to 50 ms | about 32 ms |
| Longest main-thread task per zoom, reset, theme, threshold | 60 to 69 ms (zoom) | none over 50 ms in one bench run |

What changed: a zoom no longer renders a third time (the sensitivity fill rendered even with no
correction on); the theme button switches the page's colours by CSS variable and no longer rebuilds the
page; the burn-rate table is built when its Table toggle opens; the per-interval share is scanned once,
and the per-series share is memoised. The remaining render cost is the view-model's per-series
percentile reads and the burn-rate pass over the bins, which is about 16 ms on the whole file.

What the zoom path relies on (2026-12-13): each series is answered by its worker from a time-block
pyramid; a column's compaction scans only the span of bucket indexes it touched (the first and last
index of each ascending list, pinned by a test in `store.spec.ts`), not the whole domain; the frame of
the All view (columns, max, min) is prepared on the page while the workers compute; histograms handed to
the view use plain 64-bit counts (reading percentiles from a packed one cost about five times more); each
worker answers one discarded query after its pyramid is built, so the first real zoom runs on compiled
code. Not sending the columns' pairs from the workers was tried and reverted: the page then built them
itself, which cost more than it saved.

## Known limitations

- Zoom to a new range on the big file: measured 2026-12-13 on the production build, 21 fresh ranges with
  the query workers, 46 to 70 ms from pointer-up to updated numbers (median 57) and 59 to 95 ms to the
  painted frame (median 79), the first zoom after load included (95 ms); no task over 50 ms. Of a zoom,
  about 20 to 40 ms is the wait for the series workers, about 19 ms is the All view summed on the main
  thread (about 1.9 million bucket counts over 240 columns, from six series; it still waits for the
  last reply), and about 20 ms is the view-model and the render.
- An SLO threshold change renders in 28 to 33 ms on the whole big file (every column's pairs are scanned
  once for the new threshold); a target change, a zoom reset from cache and a series focus render in 15
  to 28 ms (the count within the threshold is kept per column).
- With `?workers=off`, the pyramid is built on the main thread, in slices. The workers each hold a copy of
  their series' pairs and pyramid, so the page does not hold the store twice; the fallback path does not
  do that, and a shared-memory layout would need cross-origin isolation, which the page does not have.
- A worker failure after the dataset moved to the workers reloads it on the main thread: the pairs are
  not kept on the main thread, so the reload decodes the file again (about 3.7 s on the big file).
- The memory held by the decode workers is not measured.
- Verified in Chrome only. Firefox and Safari have not been tested.
- No real screen-reader test has been run. The forced-colors and reduced-motion styles are not
  verified.
- Some light-theme series colours have a contrast below 3:1 against the background. The labels, the
  legend and the table carry the same information.
- A time range cannot be set on a log without timestamps: the time charts and the time-range field do
  not appear.
- Simulated sample data is labelled as simulated wherever it is shown.
- Several files with different time bases share one time axis and do not line up.
- The charts show the first 8 series; the merged figures cover all of them.
- The unit guess assumes the log's `Interval_Max` column is in milliseconds (the jHiccup convention).
  A log written with another ratio is guessed wrong or not at all; choose the right unit and confirm it.
- The sample generator and the big-file generator are simulations. Their numbers are not measurements of
  any system.

## Scripts and files

| Path | What it is |
|---|---|
| `src/` | The application, its tests (`*.spec.ts`), fixtures and test helpers (`testing/`, `load/testing/`) |
| `perf/golden-capture.js`, `perf/golden-compare.js` | The browser golden check (see Testing) |
| `perf/bench.js` | The interaction benchmark: loads a sample, times each step, reports frame gaps and long tasks |
| `scripts/gen-big.ts`, `scripts/gen-big.mjs` | The simulated-log generator and its command-line runner |
| `docs/design-history.md` | How the design was decided |
