// Interaction benchmark: loads a sample, then times each interaction until the page shows the
// new numbers. For each step it reports: time to the new numbers, the longest main-thread task
// (PerformanceObserver "longtask", which only sees tasks over 50 ms), the longest gap between
// animation frames, the JS heap and the hero figure. Run it from evaluate_script as an async
// function, or fetch it from the dev server:
//   (0, eval)(await (await fetch('/perf/bench.js')).text())(sampleLabel)
// Returns { load: {...}, steps: [...] }. Needs the dev server (the sample menu, and performance.memory).
async (sampleLabel = "Very big simulated log (259,200 histograms, 121 MB)", expectSource = "big-services.hlog") => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (s) => document.querySelector(s);
  const busy = () => /Working out the numbers|Decoding/.test($(".page")?.textContent ?? "");
  const idle = async () => {
    await sleep(16);
    const t = Date.now();
    while (busy() || $(".progress-card") || document.body.dataset.sensing) { if (Date.now() - t > 280000) throw new Error("timeout"); await sleep(5); }
    await sleep(16);
  };
  const heap = () => (performance.memory ? performance.memory.usedJSHeapSize : null);
  // long tasks and frame gaps, across one measured step
  const probe = () => {
    const rec = { longest: 0, longCount: 0 };
    const po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) { rec.longCount++; if (e.duration > rec.longest) rec.longest = e.duration; }
    });
    po.observe({ type: "longtask" });
    let last = performance.now(), gap = 0, live = true;
    const raf = () => { const t = performance.now(); if (t - last > gap) gap = t - last; last = t; if (live) requestAnimationFrame(raf); };
    requestAnimationFrame(raf);
    return { stop: () => { live = false; po.disconnect(); return { longestTaskMs: Math.round(rec.longest), longTasks: rec.longCount, maxFrameGapMs: Math.round(gap) }; } };
  };
  const measure = async (name, fn) => {
    const p = probe();
    const t0 = performance.now();
    await fn();
    await idle();
    const ms = Math.round(performance.now() - t0);
    const pr = p.stop();
    return { name, ms, ...pr, heapBytes: heap(), hero: $(".hero-figure")?.textContent ?? null };
  };
  const steps = [];
  const pushStep = async (name, fn) => { steps.push(await measure(name, fn)); };

  // --- load --------------------------------------------------------------------------------
  const load = { name: "load", firstProgressMs: null, progressSamples: [] };
  const p = probe();
  const t0 = performance.now();
  const seen = { first: null, lastPct: -1 };
  const watch = setInterval(() => {
    const bar = $('progress[aria-label="Decoding progress"]');
    if (bar) {
      if (seen.first === null) seen.first = Math.round(performance.now() - t0);
      const pct = Math.round((100 * Number(bar.value)) / Number(bar.max));
      if (pct !== seen.lastPct && load.progressSamples.length < 40) { seen.lastPct = pct; load.progressSamples.push([Math.round(performance.now() - t0), pct]); }
    }
  }, 20);
  if (sampleLabel) {
    const s = $('select[aria-label="Load a sample"]');
    s.value = [...s.options].find((o) => o.textContent === sampleLabel).value;
    s.dispatchEvent(new Event("change"));
  }
  // the file path (upload_file on the hidden input) is driven by the harness; here we only wait
  const want = expectSource;
  while (!($(".source-name")?.textContent === expectSource && $(".hero-figure") && !busy() && !$(".progress-card"))) {
    if (performance.now() - t0 > 280000) throw new Error("load timeout");
    await sleep(20);
  }
  clearInterval(watch);
  load.completeMs = Math.round(performance.now() - t0);
  load.firstProgressMs = seen.first;
  load.source = $(".source-name")?.textContent ?? null;
  load.expected = want;
  const lp = p.stop();
  load.longestTaskMs = lp.longestTaskMs;
  load.longTasks = lp.longTasks;
  load.maxFrameGapMs = lp.maxFrameGapMs;
  load.heapBytes = heap();
  await idle();

  // --- interactions ------------------------------------------------------------------------
  const zoomTo = async (f0, f1) => {
    const hit = [...document.querySelectorAll('svg rect[fill="transparent"]')].find((r) => r.style.cursor === "crosshair");
    const svg = hit.ownerSVGElement;
    const W = svg.viewBox.baseVal.width;
    const rect = svg.getBoundingClientRect();
    const hx = hit.x.baseVal.value, hw = hit.width.baseVal.value;
    const cx = (f) => rect.left + ((hx + f * hw) / W) * rect.width;
    const y = rect.top + rect.height / 2;
    const ev = (type, x) => new PointerEvent(type, { clientX: x, clientY: y, pointerId: 7, bubbles: true, button: 0 });
    hit.dispatchEvent(ev("pointerdown", cx(f0)));
    hit.dispatchEvent(ev("pointermove", cx(f1)));
    hit.dispatchEvent(ev("pointerup", cx(f1)));
  };
  const reset = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  const field = (label) => $(`[aria-label="${label}"]`);

  await pushStep("zoom 30-55%", () => zoomTo(0.3, 0.55));
  await pushStep("zoom reset (Escape)", async () => reset());
  await pushStep("zoom 40-60%", () => zoomTo(0.4, 0.6));
  await pushStep("zoom reset (Escape, 2)", async () => reset());
  await pushStep("series focus", async () => {
    const s = field("Series");
    if (s) { s.value = s.options[1].value; s.dispatchEvent(new Event("change")); }
  });
  await pushStep("series reset", async () => {
    const s = field("Series");
    if (s) { s.value = ""; s.dispatchEvent(new Event("change")); }
  });
  await pushStep("SLO threshold 250ms", async () => {
    const i = field("SLO threshold");
    if (i) { i.value = "250ms"; i.dispatchEvent(new Event("change")); }
  });
  await pushStep("SLO target 95%", async () => {
    const s = field("SLO target");
    if (s) { s.value = "95"; s.dispatchEvent(new Event("change")); }
  });
  await pushStep("theme toggle", async () => {
    const b = [...document.querySelectorAll("button")].find((x) => /theme/.test(x.getAttribute("aria-label") || ""));
    if (b) b.click();
  });
  await pushStep("theme toggle back", async () => {
    const b = [...document.querySelectorAll("button")].find((x) => /theme/.test(x.getAttribute("aria-label") || ""));
    if (b) b.click();
  });
  await pushStep("correct on, 100 ms", async () => {
    const s = $('select[aria-label^="Coordinated omission"]');
    s.value = "correct"; s.dispatchEvent(new Event("change"));
  });
  await pushStep("expected interval 100 ms", async () => {
    const i = $('input[aria-label^="Expected interval"]');
    if (i) { i.value = "100ms"; i.dispatchEvent(new Event("change")); }
  });
  await pushStep("correct off", async () => {
    const s = $('select[aria-label^="Coordinated omission"]');
    s.value = "unchecked"; s.dispatchEvent(new Event("change"));
  });
  return { load, steps };
}
