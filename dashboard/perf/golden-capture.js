// Golden capture: drives the dashboard through its real UI (sample menu, correction
// select and expected-interval field, drag-to-zoom on the first time chart) and returns
// what the page shows. Paste the body into chrome-devtools evaluate_script (async function).
// The same script runs before and after a change: identical output means identical numbers.
async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (s) => document.querySelector(s);
  const txt = (e) => (e ? e.textContent.replace(/\s+/g, " ").trim() : null);
  const hash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16); };
  const waitFor = async (pred, timeout = 300000) => {
    const t = Date.now();
    while (!pred()) { if (Date.now() - t > timeout) throw new Error("timeout"); await sleep(30); }
  };
  const loaded = (name) => () => $(".source-name") && $(".source-name").textContent === name && $(".hero-figure");
  const pickSample = async (label, name) => {
    const s = $('select[aria-label="Load a sample"]');
    s.value = [...s.options].find((o) => o.textContent === label).value;
    const t = performance.now();
    s.dispatchEvent(new Event("change"));
    await waitFor(loaded(name));
    await idle();
    return Math.round(performance.now() - t);
  };
  // the numbers of a new selection are computed in slices: wait until they are on the page
  // ... and the sensitivity rows fill in after the view (body[data-sensing] while they do)
  const idle = async () => {
    await sleep(30);
    await waitFor(() => !/Working out the numbers|Decoding/.test($(".page")?.textContent ?? "") && !document.body.dataset.sensing);
    await sleep(30);
  };
  const setCo = async (mode, interval) => {
    const s = $('select[aria-label^="Coordinated omission"]');
    s.value = mode;
    s.dispatchEvent(new Event("change"));
    await idle();
    if (interval) {
      await waitFor(() => $('input[aria-label^="Expected interval"]'));
      const i = $('input[aria-label^="Expected interval"]');
      i.value = interval;
      i.dispatchEvent(new Event("change"));
      await idle();
    }
  };
  const zoom = async (f0, f1) => {
    const hit = [...document.querySelectorAll('svg rect[fill="transparent"]')].find((r) => r.style.cursor === "crosshair");
    const svg = hit.ownerSVGElement;
    const W = svg.viewBox.baseVal.width;
    const rect = svg.getBoundingClientRect();
    const hx = hit.x.baseVal.value, hw = hit.width.baseVal.value;
    const cx = (f) => rect.left + ((hx + f * hw) / W) * rect.width;
    const y = rect.top + rect.height / 2;
    const ev = (type, x) => new PointerEvent(type, { clientX: x, clientY: y, pointerId: 7, bubbles: true, button: 0 });
    const t = performance.now();
    hit.dispatchEvent(ev("pointerdown", cx(f0)));
    hit.dispatchEvent(ev("pointermove", cx(f1)));
    hit.dispatchEvent(ev("pointerup", cx(f1)));
    await idle();
    return Math.round(performance.now() - t);
  };
  const capture = () => {
    const main = $(".view"); // the page's view (main is now the page itself, see render() in main.ts)
    const text = main ? main.innerText : "";
    return {
      source: txt($(".source-name")),
      meta: txt($(".source-meta")),
      range: txt($(".range")),
      label: txt($(".hero .label")),
      hero: txt($(".hero-figure")),
      status: txt($(".hero .status")),
      kpis: [...document.querySelectorAll(".kpi")].map(txt),
      tables: [...document.querySelectorAll("table")].map((t) => [...t.querySelectorAll("tr")].map((tr) => [...tr.children].map(txt).join(" | "))),
      checks: [...document.querySelectorAll(".check-title")].map(txt),
      error: txt($(".error")),
      viewChars: text.length,
      viewHash: hash(text),
    };
  };
  const out = {};
  out.loadSampleMs = await pickSample("Simulated services (3 tags, 10 min)", "simulated-services.hlog");
  out.sample = capture();
  // the sensitivity table has six rows once its last row is in
  const sensRows = () => { const t = [...document.querySelectorAll("table")].find((x) => /Expected interval/.test(x.querySelector("tr")?.textContent ?? "")); return t ? t.querySelectorAll("tr").length - 1 : 0; };
  out.sampleCo5ms = (await setCo("correct", "5ms"), await waitFor(() => sensRows() === 6, 60000), capture());
  await setCo("unchecked");
  out.sampleZoomMs = await zoom(0.3, 0.55); // 10:03:00 - 10:05:30, as in golden-baseline.json
  out.sampleZoom = capture();
  await pickSample("jHiccup log (test_files)", "jHiccup-2.0.7S.logV2.hlog");
  out.jHiccup = capture();
  await pickSample("Tagged log (test_files)", "tagged-Log.logV2.hlog");
  out.tagged = capture();
  out.loadMediumMs = await pickSample("Medium simulated log (21,600 histograms, 10 MB)", "medium-services.hlog");
  out.medium = capture();
  out.mediumZoomMs = await zoom(0.4, 0.6); // 01:24:00 - 01:36:00, as in golden-baseline.json
  out.mediumZoom = capture();
  await setCo("unchecked");
  // back to the whole file first: the correction guard is judged on the scope in view
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await sleep(100);
  out.mediumCo5msMs = await (async () => { const t = performance.now(); await setCo("correct", "5ms"); return Math.round(performance.now() - t); })();
  out.mediumCo5ms = capture();
  await setCo("unchecked");
  return out;
};
