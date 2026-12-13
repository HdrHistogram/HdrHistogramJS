# Design history

How the page's design was decided, moved here from the prototype's NOTES.md when the dashboard
became the entry point (see the README for what the code does now). Statements about the code
describe the prototype when they were written: since then the variants A, B and C and the
`?variant=` switch were removed, only the SLO-and-compare page (the former variant D) remains, and
the presence index that a later pass added to the coordinated-omission cost guard was removed
because nothing read it. The cost guard counts the exact synthetic samples directly.

## The question

> What should a latency dashboard look like when its only input is HdrHistogram data (one encoded
> histogram, or a log of interval histograms) and everything runs in the browser?

Three structurally different answers were first built side by side:

| Variant | Leads with | Primary affordance | Best when the reader asks |
|---|---|---|---|
| A: SLO triage | One hero number: share of requests within the threshold | Top-down read: verdict, percentiles, then time | "Are we OK, and since when not?" |
| B: Distribution explorer | Latency heatmap (time x latency) | Hover a column or drag a range; the histogram below follows | "What does the distribution look like and how does its shape move?" |
| C: Compare | A table, one row per tag or file, on a shared log axis | Read across rows; overlaid percentile spectra | "Which one is slower, and where in the distribution?" |

## Verdict on the variants

A mix of A and C, decided by the maintainer after the first round, with C's overlaid percentile
spectra as a must-have: it is the chart that makes coordinated omission visible. That mix was
variant D, the default route:

1. A's SLO verdict (share within threshold, error budget used).
2. C's percentile spectra, full width. With "Coordinated omission" set to "Correct it" and an
   expected interval, each series is drawn corrected (solid) over its recorded twin (dotted).
3. C's side-by-side table, with an "All series" row. It replaces A's tiles.
4. A's percentiles over time, burn rate and worst intervals.

Left out of D: B's heatmap, C's small-multiple histograms, C's first-half / second-half split.

## UX rework of D: what it does and the review findings

The page was reworked after reading UX guidance for dashboards and for coordinated-omission
reporting, then reviewed in two rounds by an agent playing a performance engineer on
mission-critical systems, which worked through six tasks in its own browser tab.

| Finding | Outcome |
|---|---|
| No yes/no verdict; merged figure hides a failing series | Fixed: verdict in words, failing series in the headline sentence |
| Corrected result swings with the typed interval; "no sign" wording reassures wrongly | Fixed: sensitivity table, "no visible correction... not evidence of absence", neutral verdict when it flips |
| Unit silently flips the verdict | Fixed: evidence shown, no verdict when unknown or contradicting the log |
| jHiccup: prompt to correct vs hint not to | Fixed: declared mode, set automatically for jHiccup |
| Threshold derived from the file makes the verdict circular | Fixed: no verdict, hero shows p99, budget cards hidden |
| "Observed mean" read as a latency | Fixed: reworded as the average gap between requests, all senders combined |
| Invalid input discarded silently | Fixed: inline error naming the value still in use |
| Incident has no service name | Fixed: p99-by-series chart, "worst series" column |
| Green verdict on 741 requests | Fixed: neutral "too few to judge" |
| Counts mix recorded and corrected | Fixed by labelling: estimates are marked, totals are "recorded" |
| jHiccup samples called requests | Fixed |
| Identical series in the tagged log | Checked: the file really holds the same data twice; now flagged |
| Budget bar capped | Fixed: "9.7x the budget" and a 100% tick |
| Threshold label buried by lines | Fixed: moved to the legend on the merged chart |
| Percentile lines are all blue | Declined: a single-hue ramp is the right encoding for ordered levels; lines are end-labelled and have a table view. Dark-mode ramp was lightened |
| Range strip dropped below 1150 px | Declined: the trend column matters more at that width; the threshold stays in the column header |
| Page is long and the trust panel dense | Partly: hint shortened; the rest is the cost of the findings above |
| Declare the load-generator model (open/closed loop), not an interval | Partly: the three-way choice; a full model needs the sender count, which the file does not hold |

A short third pass on the verdict paths confirmed the round-two fixes. Its closing answer: good for
triage, not yet for sign-off. Two points were left for the maintainer to decide:

- Should the headline lead with the worst series instead of the merged share when one series
  misses? Decided: the headline stays the merged share, and the verdict sentence names the failing
  series.
- Should a unit that contradicts the log block the verdict even after the user confirms it?
  Decided: a confirmed unit gives a verdict with a red warning, because the guess itself can be wrong.

Open questions raised then:

- Log or linear latency axis? The prototype uses log everywhere; the classic HdrHistogram plot and
  Gregg's heat maps are linear.
- Is the SLO framing (variant A) wanted at all for file-based analysis, where the threshold is not
  known up front?

## UI rework of D (product look)

Goal: D should look like a commercial product. Reworked, then reviewed twice by an agent playing a
senior product designer, which looked at every state in light and dark, at 1440 and 1024 px.

- App bar: product mark and name, file chip (name, counts, "Simulated data"), sample picker, Open
  files, theme toggle. Sticky.
- Filter toolbar: one contained row that keeps its height in every state. Explanations moved into
  "?" popovers; an invalid value shows a floating message instead of pushing the row.
- Verdict card: status banner, one supporting line, the interval sensitivity table when a
  correction is on, and a KPI strip.
- Trust panel: a checklist (unit, coordinated omission, error budget), one status mark per row and
  a scaled budget bar.
- System: type scale 11/12/13/14/16/52, 12 px card radius, one status-mark style, neutral callouts,
  status colours only on the verdict banner, marks and the budget bar. System fonts and inline SVG
  only: nothing is fetched.
- Responsive: under 1200 px the header drops the file metadata; under 1100 px the trust panel stacks
  under the verdict and the filters become a three-column grid.

Designer findings not acted on:

- Moving every card's explanatory sentence into a tooltip: kept visible, because each one says
  whether the card is "as recorded" or corrected.
- The floating invalid-input message can cover the line below the toolbar: kept, it is the price of
  the row not jumping.
- Which number the headline shows when one series fails stays an open product decision (see above).

A third, narrow designer pass confirmed the fixes and left two balance points (verdict and trust
cards of unequal height when a correction is on; Reset's position at 1024 px). Both were changed and
checked by screenshot only. The drop-zone empty state was not viewed: the page loads the sample on
start.

## Resetting the time window

Coming back from a zoom was only possible from the filter toolbar, which is scrolled out of view when
you are on the time charts. There are now five ways, all doing the same thing: Esc anywhere on the
page (not while typing in a field); double-click a time chart; a Reset zoom button on each zoomed
time chart; a "Zoomed: from - to · Reset zoom" chip in the sticky app bar; and the toolbar's
time-range field, which is outlined while zoomed and has a "Whole file" button.

## Research sources, and where they landed

| Finding | Source | Decision in the prototype |
|---|---|---|
| Averages hide the tail; show the distribution | Gregg; Datadog; ClickHouse | No mean anywhere. B and C draw the distribution itself |
| Percentiles cannot be averaged across hosts or windows; keep mergeable histograms | ClickHouse | Every range, tag group and time slot is an `add()`-merged histogram |
| A heatmap of per-interval histograms shows modes and shifts that percentile lines blur | Gregg; Datadog; Elastic | Variant B's master view; the simulated cache-miss surge is only visible there |
| Linear color washes out everything but the main mode; use a non-linear scale, one hue, no red for mid-range | Datadog | One blue ramp, log color scale, with a scale legend |
| Bound the number of buckets and resample to display resolution | Gregg; Datadog | Heatmap rows and histogram bars are re-binned to log-spaced display buckets; time slots are merged past 240 columns |
| Plot the whole percentile spectrum on a log axis of 1/(1 - percentile), ticks at 90%, 99%, 99.9% | HdrHistogram `plotFiles.html` | The "Percentile spectrum" card; the curve stops where the sample count runs out |
| A few percentile lines, not many; max is noisy so do not lead with it | Datadog; ClickHouse | p50, p90, p99, p99.9 as an ordered one-hue ramp; max is a thin gray line and the last tile |
| Latency SLOs are good events over total events; alert on burn rate, not a raw threshold | Google SRE workbook ch. 5; Grafana | The share within the threshold comes straight from bucket counts; budget used and burn rate per interval with the 1x line |
| Latency spans orders of magnitude and buckets should grow on a log scale (search-result summary of a DZone post; not read in full) | DZone | Display buckets are log-spaced. The log latency axis on every chart is a design choice, not a finding: Gregg's heat map and the HdrHistogram plotter both use a linear latency axis |
| One question per dashboard; filters scope everything; no dual axes; give numbers context | Grafana; Stephen Few (via Esri docs); dataviz skill | One filter row above the view; every card reads the same slice; each chart has one y axis |
| HdrHistogram tools show interval max and percentile charts side by side, with a unit choice | HdrHistogramVisualizer; `plotFiles.html` | Unit selector, guessed from the log's `Interval_Max` column when possible |

Colors are the dataviz reference palette; categorical, and the ordinal ramp used for percentile
levels, were checked with `validate_palette.js` in light and dark.

## Sources

- Brendan Gregg, Latency Heat Maps: https://www.brendangregg.com/HeatMaps/latency.html
- Datadog, How we built the Datadog heatmap: https://www.datadoghq.com/blog/engineering/how-we-built-the-datadog-heatmap-to-visualize-distributions-over-time-at-arbitrary-scale/
- Grafana, dashboard best practices: https://grafana.com/docs/grafana/latest/visualizations/dashboards/build-dashboards/best-practices/
- Google SRE Workbook, Alerting on SLOs: https://sre.google/workbook/alerting-on-slos/
- HdrHistogram `plotFiles.html`: https://sources.debian.org/src/hdrhistogram/2.1.11-1/GoogleChartsExample/plotFiles.html
- ClickHouse, Percentiles vs averages: https://clickhouse.com/resources/engineering/percentiles-vs-averages
- Elastic, latency distribution and heatmap with ES|QL: https://www.elastic.co/search-labs/blog/esql-histogram-latency-distribution-heatmap
- HdrHistogramVisualizer: https://github.com/ennerf/HdrHistogramVisualizer
- State Farm, Watching your tail with latency histograms: https://engineering.statefarm.com/blog/observing-latency-tail
- DZone, 2KB histogram with sub 0.2 percentile error: https://dzone.com/articles/2kb-histogram-with-sub-point-two-percentile-error
- Gil Tene on coordinated omission (mechanical-sympathy): https://groups.google.com/g/mechanical-sympathy/c/icNZJejUHfE
- Grafana, multi-window multi-burn-rate alerts: https://grafana.com/blog/how-to-implement-multi-window-multi-burn-rate-alerts-with-grafana-cloud/
- Esri, Author effective dashboards (cites Stephen Few): https://enterprise.arcgis.com/en/portal/10.6/use/author-effective-dashboards.htm
- NN/g, Dashboards and preattentive processing: https://www.nngroup.com/articles/dashboards-preattentive/
- NN/g, Ten usability heuristics: https://www.nngroup.com/articles/ten-usability-heuristics/
- UX Magazine, Four cognitive design guidelines for dashboards: https://uxmag.com/articles/four-cognitive-design-guidelines-for-effective-information-dashboards
- Chronosphere, Observability dashboard experience: https://chronosphere.io/learn/observability-dashboard-experience/
- Logz.io, Top 10 mistakes building observability dashboards: https://logz.io/blog/top-10-mistakes-building-observability-dashboards/
- Setproduct, Dashboard design principles: https://www.setproduct.com/blog/effective-dashboard-design-principles
- 10 UX heuristics in dashboard design: https://nastengraph.substack.com/p/10-ux-heuristics-in-dashboard-design
- ScyllaDB, On coordinated omission: https://www.scylladb.com/2021/04/22/on-coordinated-omission/
- wrk2 README: https://raw.githubusercontent.com/giltene/wrk2/master/README.md
- Microsoft VirtualClient, wrk2: https://microsoft.github.io/VirtualClient/docs/workloads/wrk/
