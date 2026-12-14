import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { studioPage, esc, normalizeVoice } from "./director.mjs";
import { normalizeDisplayText } from "../../scripts/studio-voice.mjs";
import { stepParams as auditStepParams } from "../../scripts/lib/narration-audit.mjs";
import { createHash } from "node:crypto";
import { dirname as pathDirname, join as pathJoin } from "node:path";
import { fileURLToPath as toPath } from "node:url";
import { readStudioConfig } from "../../scripts/lib/studio-config.mjs";
import { computeContentSha256 } from "../../scripts/lib/content-hash.mjs";

const sampleSpec = () => ({
  title: "High-Bypass Turbofan",
  about: "Why the giant front fan moves most of the thrust.",
  sceneId: "turbofan",
  themeDefault: "light",
  variants: [
    { name: "airliner", label: "Airliner 8:1", defaults: { bypassRatio: 8, throttle: 0.85 } },
    { name: "fighter", label: "Fighter 1:1", defaults: { bypassRatio: 1, throttle: 0.85 } },
  ],
  controls: [
    { id: "throttle", label: "Throttle", min: 0.2, max: 1.0, step: 0.05, unit: "%" },
    { id: "bypassRatio", label: "Bypass ratio", min: 1, max: 12, step: 0.5, unit: ":1" },
  ],
  steps: [
    {
      step: 0,
      tab: "Overview",
      title: "Two air streams, one shaft",
      narration: "Most air bypasses the hot core entirely.",
      focus: null,
      accents: null,
      reveal: null,
      camera: { preset: "hero", zoom: 1.0 },
      sim: { throttle: 0.85, bypassRatio: 8 },
      callouts: [
        { target: "fan", label: "Giant front fan" },
        { target: "core", label: "Hot gas core" },
        { target: "nozzle", label: "Should be dropped by max-2 cap" },
        { target: "shroud", label: "Also dropped" },
      ],
      tryOut: null,
    },
    {
      step: 1,
      tab: "Challenge",
      title: "Push a fighter to full power",
      narration: "Switch to Fighter (1:1) and push throttle past 90%.",
      focus: ["core", "nozzle"],
      accents: { core: "orange" },
      reveal: ["fan", "core", "nozzle"],
      camera: { preset: "rear", zoom: 1.15 },
      sim: { throttle: 0.75, bypassRatio: 8 },
      callouts: [{ target: "nozzle", label: "Core jet exhaust" }],
      tryOut: {
        prompt: "Switch to Fighter (1:1) and push throttle past 90% to see why exhaust dominates thrust.",
        successText: "At 1:1 bypass and >90% throttle, high-velocity core exhaust dominates thrust.",
        checkSrc: (sim, params, variant) => variant === "fighter" && params.throttle >= 0.9 && sim.coreShare > 0.45,
      },
    },
  ],
  telemetry: [
    { id: "bypass", label: "Bypass", formatSrc: "(sim, p) => `${p.bypassRatio}:1`" },
    { id: "fanShare", label: "Fan push", formatSrc: (sim) => `${Math.round(sim.fanShare * 100)}%` },
  ],
  voice: {
    variants: {
      airliner: [
        { audio: "UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=", duration: 3.2, text: "Most air bypasses the hot core." },
        { audio: "UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=", duration: 2.8, text: "Now test a fighter ratio." },
      ],
    },
  },
  modelSrc: `export function simModel(params, variant) {
    const bpr = Number(params.bypassRatio ?? 8);
    const fanShare = bpr / (bpr + 1.8);
    return { bypassRatio: bpr, throttle: params.throttle, fanShare, coreShare: 1 - fanShare, variant };
  }`,
  engineBundle: `globalThis.STUDIO_SCENE = { mount() { return { update() {}, setCamera() {}, setFocus() {}, setReveal() {}, getCalloutPos() { return null; }, setTheme() {}, resetCamera() {} }; } };`,
});

function extractConfig(html) {
  const m = html.match(/const STUDIO_CONFIG = (\{[\s\S]*?\});\n\(/);
  assert.ok(m, "STUDIO_CONFIG JSON should be embedded in the page script");
  return JSON.parse(m[1]);
}

function extractInlineScript(html) {
  const m = html.match(/<script>\n([\s\S]*?)\n<\/script>/);
  assert.ok(m, "Inline <script> block should exist");
  return m[1];
}

test("studioPage generates standalone HTML with zero external script/link dependencies and inlined fonts", () => {
  const html = studioPage(sampleSpec());
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /<canvas id="studio-canvas"><\/canvas>/);
  assert.match(html, /data:font\/woff2;base64,/);

  // Zero external script src or link href or CSS http url imports
  assert.doesNotMatch(html, /<script[^>]+src=/i);
  assert.doesNotMatch(html, /<link[^>]+href=/i);
  assert.doesNotMatch(html, /url\(\s*["']?https?:\/\//i);

  // Inline script parses cleanly with zero syntax errors
  const script = extractInlineScript(html);
  assert.doesNotThrow(() => new vm.Script(script));
});

test("studioPage embeds simModel (export stripped) and engineBundle", () => {
  const html = studioPage(sampleSpec());
  const script = extractInlineScript(html);
  assert.match(script, /function simModel\(params, variant\)/);
  assert.doesNotMatch(script, /^\s*export\s+function\s+simModel/m);
  assert.match(script, /globalThis\.STUDIO_SCENE\s*=/);
  assert.match(script, /window\.__studio\s*=/);
});

test("studioPage enforces hard max-2 callouts cap in serialized step data", () => {
  const html = studioPage(sampleSpec());
  const cfg = extractConfig(html);
  assert.equal(cfg.steps[0].callouts.length, 2);
  assert.deepEqual(cfg.steps[0].callouts, [
    { target: "fan", label: "Giant front fan" },
    { target: "core", label: "Hot gas core" },
  ]);
  assert.equal(cfg.steps[1].callouts.length, 1);
  assert.doesNotMatch(html, /Should be dropped by max-2 cap/);
});

test("studioPage handles voice tracks cleanly (both populated and null)", () => {
  const withVoice = extractConfig(studioPage(sampleSpec()));
  assert.equal(withVoice.voice.variants.airliner.length, 2);
  assert.equal(withVoice.voice.variants.airliner[0].duration, 3.2);

  const specNoVoice = { ...sampleSpec(), voice: null };
  const withoutVoice = extractConfig(studioPage(specNoVoice));
  assert.equal(withoutVoice.voice, null);
  assert.doesNotThrow(() => new vm.Script(extractInlineScript(studioPage(specNoVoice))));
});

test("studioPage serializes tryOut predicates and telemetry formatters from both strings and functions", () => {
  const cfg = extractConfig(studioPage(sampleSpec()));
  assert.equal(typeof cfg.steps[1].tryOut.checkSrc, "string");
  assert.match(cfg.steps[1].tryOut.checkSrc, /fighter/);
  assert.equal(typeof cfg.telemetry[0].formatSrc, "string");
  assert.equal(typeof cfg.telemetry[1].formatSrc, "string");
  assert.match(cfg.telemetry[1].formatSrc, /fanShare/);
});

test("studioPage escapes HTML in titles, subtitles, tabs, labels, and prevents </script> breakout", () => {
  const xssSpec = {
    ...sampleSpec(),
    title: `Jet <img src=x onerror=alert(1)> & "Turbo"`,
    about: `<b>Bold</b> & 'quoted'`,
    sceneId: `bad" onclick="x`,
    variants: [{ name: `v"1`, label: `<script>evil()</script>`, defaults: {} }],
    controls: [{ id: "c1", label: `<svg onload=1>`, min: 0, max: 1, step: 0.1, unit: "" }],
    steps: [
      {
        step: 0,
        tab: `<b>Tab</b>`,
        title: `Title </script><script>alert(1)</script>`,
        narration: `Close </script> safely`,
        callouts: [{ target: "a", label: `<script>x</script>` }],
      },
    ],
  };

  const html = studioPage(xssSpec);
  assert.equal(esc(`<a "b" 'c' &>`), "&lt;a &quot;b&quot; &#39;c&#39; &amp;&gt;");
  assert.match(html, /<title>Jet &lt;img src=x onerror=alert\(1\)&gt; &amp; &quot;Turbo&quot;<\/title>/);
  assert.match(html, /&lt;b&gt;Bold&lt;\/b&gt; &amp; &#39;quoted&#39;/);
  assert.match(html, /&lt;b&gt;Tab&lt;\/b&gt;/);
  assert.match(html, /&lt;svg onload=1&gt;/);

  // Exactly one opening and one closing script tag in the entire document
  assert.equal((html.match(/<script>/gi) || []).length, 1);
  assert.equal((html.match(/<\/script>/gi) || []).length, 1);
  assert.doesNotThrow(() => new vm.Script(extractInlineScript(html)));
});

test("embedded runtime exposes window.__studio, evaluates live tryOut, and resolves overlapping callouts", () => {
  const spec = sampleSpec();
  // Engine returning two identical projected coordinates to test deterministic 2D AABB repulsion
  spec.engineBundle = `
    globalThis.__calls = [];
    globalThis.STUDIO_SCENE = {
      mount(canvas, ctx) {
        return {
          update(dt, simOut, params, step) { globalThis.__lastUpdate = { simOut, params, step }; },
          setCamera(preset, zoom) { globalThis.__calls.push(["camera", preset, zoom]); },
          setFocus(ids, accents) { globalThis.__calls.push(["focus", ids, accents]); },
          setReveal(ids) { globalThis.__calls.push(["reveal", ids]); },
          getCalloutPos(target) {
            if (target === "fan") return { x: 640, y: 360, visible: true };
            if (target === "core") return { x: 642, y: 362, visible: true };
            if (target === "nozzle") return { x: 700, y: 360, visible: true };
            return null;
          },
          setTheme(t) { globalThis.__calls.push(["theme", t]); },
          resetCamera() { globalThis.__calls.push(["reset"]); },
        };
      },
    };
  `;

  const html = studioPage(spec);
  const script = extractInlineScript(html);

  const makeEl = (tag = "div") => {
    const attrs = new Map();
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      dataset: {},
      style: {},
      hidden: false,
      textContent: "",
      value: "",
      offsetWidth: 130,
      offsetHeight: 30,
      clientWidth: 1280,
      clientHeight: 720,
      children,
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener() {},
      append(...nodes) { children.push(...nodes); },
      appendChild(node) { children.push(node); return node; },
      replaceChildren(...nodes) { children.length = 0; children.push(...nodes); },
      remove() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
    };
    return el;
  };

  const ids = new Map(
    [
      "studio-canvas", "sd-steps", "sd-telemetry", "sd-theme-btn", "sd-sound-btn",
      "sd-callouts", "sd-callout-svg", "sd-challenge", "sd-challenge-prompt",
      "sd-challenge-status", "sd-continue-btn", "sd-subtitle", "sd-subtitle-text",
      "sd-sub-progress-fill", "sd-tune", "sd-tune-btn", "sd-challenge-btn",
      "sd-prev", "sd-play", "sd-next", "sd-reset-btn",
      "sd-narration-msg", "sd-phone-hint", "sd-variant-menu-btn", "sd-variant-menu-label",
      "sd-variant-menu", "sd-bottom",
    ].map((id) => [id, makeEl()]),
  );

  const documentMock = {
    documentElement: makeEl("html"),
    body: makeEl("body"),
    getElementById: (id) => ids.get(id) ?? null,
    createElement: (tag) => makeEl(tag),
    createElementNS: (_ns, tag) => makeEl(tag),
    createDocumentFragment: () => makeEl("fragment"),
    querySelectorAll: () => [],
  };

  const windowMock = {
    innerWidth: 1280,
    innerHeight: 720,
    devicePixelRatio: 2,
    location: { hash: "#theme=dark&step=0" },
    addEventListener() {},
    document: documentMock,
  };

  const sandbox = {
    window: windowMock,
    document: documentMock,
    performance: { now: () => 1000 },
    requestAnimationFrame: () => 1,
    URLSearchParams,
    Audio: class { play() { return Promise.resolve(); } pause() {} },
    console,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(script, sandbox);

  const api = windowMock.__studio;
  assert.ok(api, "window.__studio should be exposed");
  assert.equal(api.state().theme, "dark");
  assert.equal(api.currentStep, 0);
  assert.equal(api.variant, "airliner");

  // Callout repulsion check: 2 nearly identical anchors must NOT overlap each other
  const boxes = api.state().callouts;
  assert.equal(boxes.length, 2);
  const [a, b] = boxes;
  const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  assert.ok(overlapX <= 0 || overlapY <= 0, `Callouts must not overlap: ${JSON.stringify(boxes)}`);

  // Micro-challenge live verification check
  api.seekStep(1);
  assert.equal(api.currentStep, 1);
  assert.equal(api.state().challenge.active, true);
  assert.equal(api.state().challenge.verified, false);

  api.setVariant("fighter");
  api.setSim({ throttle: 0.95 });
  assert.equal(api.variant, "fighter");
  assert.equal(api.state().challenge.verified, true);

  // Controls toggle & theme switch
  api.toggleControls(true);
  assert.equal(api.state().controlsOpen, true);
  api.setTheme("light");
  assert.equal(api.state().theme, "light");
});

function runRuntime(spec, opts = {}) {
  const html = studioPage(spec);
  const script = extractInlineScript(html);

  const makeEl = (tag = "div") => {
    const attrs = new Map();
    const children = [];
    const listeners = {};
    return {
      tagName: tag.toUpperCase(),
      dataset: {},
      style: {},
      hidden: false,
      textContent: "",
      value: "",
      offsetWidth: 130,
      offsetHeight: 30,
      clientWidth: 1280,
      clientHeight: 720,
      children,
      listeners,
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      fire(type, ev = {}) { for (const fn of listeners[type] || []) fn(ev); },
      append(...nodes) { children.push(...nodes); },
      appendChild(node) { children.push(node); return node; },
      replaceChildren(...nodes) { children.length = 0; children.push(...nodes); },
      remove() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
    };
  };

  const ids = new Map(
    [
      "studio-canvas", "sd-steps", "sd-telemetry", "sd-theme-btn", "sd-sound-btn",
      "sd-callouts", "sd-callout-svg", "sd-challenge", "sd-challenge-prompt",
      "sd-challenge-status", "sd-continue-btn", "sd-subtitle", "sd-subtitle-text",
      "sd-sub-progress-fill", "sd-tune", "sd-tune-btn", "sd-challenge-btn",
      "sd-prev", "sd-play", "sd-next", "sd-reset-btn",
      "sd-narration-msg", "sd-phone-hint", "sd-variant-menu-btn", "sd-variant-menu-label",
      "sd-variant-menu", "sd-bottom",
    ].map((id) => [id, makeEl()]),
  );

  const documentMock = {
    documentElement: makeEl("html"),
    body: makeEl("body"),
    getElementById: (id) => ids.get(id) ?? null,
    createElement: (tag) => makeEl(tag),
    createElementNS: (_ns, tag) => makeEl(tag),
    createDocumentFragment: () => makeEl("fragment"),
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const windowListeners = {};
  const windowMock = {
    innerWidth: 1280,
    innerHeight: 720,
    devicePixelRatio: 2,
    location: { hash: opts.hash ?? "" },
    addEventListener(type, fn) { (windowListeners[type] ||= []).push(fn); },
    document: documentMock,
  };
  if (opts.matchMedia) windowMock.matchMedia = opts.matchMedia;
  opts.beforeRun?.((id) => ids.get(id));

  let nowMs = opts.initialNow ?? 1000;
  let rafCallback = null;
  const errors = [];
  const consoleMock = {
    log: () => {},
    warn: () => {},
    error: (...args) => { errors.push(args); },
  };

  const sandbox = {
    window: windowMock,
    document: documentMock,
    performance: { now: () => nowMs },
    requestAnimationFrame: (cb) => { rafCallback = cb; return 1; },
    URLSearchParams,
    Audio: opts.Audio ?? class { play() { return Promise.resolve(); } pause() {} },
    console: consoleMock,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(script, sandbox);

  return {
    api: windowMock.__studio,
    errors,
    el: (id) => ids.get(id),
    click: (id) => ids.get(id).fire("click", {}),
    fireWindow: (type, ev = {}) => { for (const fn of windowListeners[type] || []) fn(ev); },
    stepFrame(deltaMs) {
      nowMs += deltaMs;
      const cb = rafCallback;
      rafCallback = null;
      if (cb) cb(nowMs);
    },
    setNow(ms) { nowMs = ms; },
    sandbox,
  };
}

test("diagnostics() exposes rawCalloutCount, registeredIds, cameraPresets, controls, and clean compile state", () => {
  const spec = sampleSpec();
  spec.engineBundle = `
    globalThis.STUDIO_SCENE = {
      mount() {
        return {
          engineKind: "A",
          getRegisteredIds() { return ["fan", "core", "nozzle"]; },
          getCameraPresets() { return ["hero", "rear", "side"]; },
          update() {},
          setCamera() {},
          setFocus() {},
          setReveal() {},
          getCalloutPos() { return { x: 400, y: 300, visible: true }; },
          setTheme() {},
          resetCamera() {},
        };
      },
    };
  `;

  const cfg = extractConfig(studioPage(spec));
  assert.equal(cfg.steps[0].rawCalloutCount, 4);
  assert.equal(cfg.steps[0].callouts.length, 2);
  assert.equal(cfg.steps[1].rawCalloutCount, 1);

  const { api, errors } = runRuntime(spec);
  assert.equal(errors.length, 0);

  const diag = JSON.parse(JSON.stringify(api.diagnostics()));
  assert.equal(diag.engineKind, "A");
  assert.deepEqual(diag.registeredIds, ["fan", "core", "nozzle"]);
  assert.deepEqual(diag.cameraPresets, ["hero", "rear", "side"]);
  assert.deepEqual(diag.variantKeys, ["bypassRatio"]);
  assert.equal(diag.controls.length, 2);
  assert.deepEqual(diag.compileErrors, []);
  assert.equal(diag.stepsMeta.length, 2);
  assert.equal(diag.stepsMeta[0].rawCalloutCount, 4);
  assert.deepEqual(diag.stepsMeta[0].callouts, ["fan", "core"]);
  assert.equal(diag.stepsMeta[0].cameraPreset, "hero");
  assert.equal(diag.stepsMeta[1].hasTryOut, true);
  assert.equal(diag.stepsMeta[1].tryOutCompiledOk, true);
});

// rp1-home#3595: Engine A's settle signal and the mounted flag, read from the page global.
const engineAController = `{
  engineKind: "A",
  update() {}, setCamera() {}, setFocus() {}, setReveal() {},
  getCalloutPos() { return null; }, setTheme() {}, resetCamera() {},
}`;

test("diagnostics() reads Engine A's settle signal from its page global, never from the controller", () => {
  const spec = sampleSpec();
  spec.engineBundle = `
    globalThis.__settledAnswer = false;
    globalThis.__STUDIO_ENGINE_A = { mounted: true, settled() { return globalThis.__settledAnswer; } };
    globalThis.STUDIO_SCENE = { mount() { return ${engineAController}; } };
  `;
  const { api, sandbox, errors } = runRuntime(spec);
  assert.equal(errors.length, 0);
  let diag = api.diagnostics();
  assert.equal(diag.mounted, true);
  assert.equal(diag.cameraSettled, false);
  sandbox.__settledAnswer = true;
  diag = api.diagnostics();
  assert.equal(diag.cameraSettled, true);
});

test("diagnostics() reports no settle signal for an Engine A page without hooks, and none for Engine C", () => {
  const bare = sampleSpec();
  bare.engineBundle = `globalThis.STUDIO_SCENE = { mount() { return ${engineAController}; } };`;
  const a = runRuntime(bare).api.diagnostics();
  assert.equal(a.engineKind, "A");
  assert.equal(a.mounted, true);
  assert.equal(a.cameraSettled, null);

  const c = sampleSpec();
  c.engineBundle = `
    globalThis.__STUDIO_ENGINE_A = { mounted: true, settled() { return true; } };
    globalThis.STUDIO_SCENE = { mount() { return { ...${engineAController}, engineKind: "C" }; } };
  `;
  const diagC = runRuntime(c).api.diagnostics();
  assert.equal(diagC.engineKind, "C");
  assert.equal(diagC.cameraSettled, null);
});

test("diagnostics() reports mounted: false when the scene's mount throws, and a throwing settled() reads false", () => {
  const spec = sampleSpec();
  spec.engineBundle = `
    globalThis.__STUDIO_ENGINE_A = { mounted: true, settled() { throw new Error("no stage"); } };
    globalThis.STUDIO_SCENE = { mount() { throw new Error("WebGL unavailable"); } };
  `;
  const diag = runRuntime(spec).api.diagnostics();
  assert.equal(diag.mounted, false);
  assert.equal(diag.cameraSettled, false);
});

test("runtime logs console.error on broken checkSrc, throwing simModel, telemetry, and controller.update (throttled per step)", () => {
  const spec = sampleSpec();
  spec.steps[1].tryOut.checkSrc = "((broken syntax =>";
  spec.telemetry = [
    { id: "badTel", label: "Broken", formatSrc: "() => { throw new Error('tel-boom'); }" },
  ];
  spec.modelSrc = `export function simModel(params) {
    if (params.throttle > 0.9) throw new Error("sim-boom");
    return { ...params, fanShare: 0.7, coreShare: 0.3 };
  }`;
  spec.engineBundle = `
    globalThis.STUDIO_SCENE = {
      mount() {
        return {
          update() { throw new Error("update-boom"); },
          setCamera() {},
          setFocus() {},
          setReveal() {},
          getCalloutPos() { return null; },
          setTheme() {},
          resetCamera() {},
        };
      },
    };
  `;

  const { api, errors, stepFrame } = runRuntime(spec);

  const messages = () => errors.map((args) => args.map(String).join(" "));
  assert.ok(
    messages().some((m) => m.includes("[studio] failed to compile tryOut:step1")),
    `expected tryOut compile error, got: ${JSON.stringify(messages())}`,
  );
  assert.ok(
    messages().some((m) => m.includes("[studio] telemetry formatter threw (badTel)")),
    `expected telemetry error, got: ${JSON.stringify(messages())}`,
  );
  assert.ok(
    messages().some((m) => m.includes("[studio] controller.update threw")),
    `expected update error, got: ${JSON.stringify(messages())}`,
  );

  const diag = api.diagnostics();
  assert.equal(diag.compileErrors.length, 1);
  assert.equal(diag.stepsMeta[1].tryOutCompiledOk, false);

  // Repeated RAF frames on the same step should throttle controller.update errors to once per step
  const updateErrCountBefore = messages().filter((m) => m.includes("controller.update threw")).length;
  stepFrame(16);
  stepFrame(16);
  stepFrame(16);
  const updateErrCountAfter = messages().filter((m) => m.includes("controller.update threw")).length;
  assert.equal(updateErrCountAfter, updateErrCountBefore);

  // Trigger simModel throw
  api.setSim({ throttle: 0.99 });
  assert.ok(
    messages().some((m) => m.includes("[studio] simModel threw")),
    `expected simModel error, got: ${JSON.stringify(messages())}`,
  );

  // Seeking to another step clears per-step throttle so update error logs again on the new step
  api.seekStep(1);
  const updateErrCountStep1 = messages().filter((m) => m.includes("controller.update threw")).length;
  assert.equal(updateErrCountStep1, updateErrCountAfter + 1);
});

test("3-arg simModel(params, variant, t) receives live elapsed seconds on tick while 2-arg simModel does not re-run per frame", () => {
  // 3-arg cyclic simModel
  const spec3 = sampleSpec();
  spec3.telemetry = [{ id: "angle", label: "Angle", formatSrc: "(sim) => `${Math.round(sim.angle)}deg`" }];
  spec3.modelSrc = `
    globalThis.__simCalls = [];
    export function simModel(params, variant, t) {
      globalThis.__simCalls.push(t);
      return { ...params, variant, t, angle: (t * 360) % 720, fanShare: 0.5, coreShare: 0.5 };
    }
  `;
  const r3 = runRuntime(spec3, { initialNow: 5000 });
  assert.equal(r3.api.state().sim.t, 0);
  r3.stepFrame(500);
  assert.ok(Math.abs(r3.api.state().sim.t - 0.5) < 1e-6, `expected t=0.5, got ${r3.api.state().sim.t}`);
  assert.equal(r3.api.state().telemetry[0].value, "180deg");

  // Seeking resets step elapsed clock to 0
  r3.api.seekStep(1);
  assert.equal(r3.api.state().sim.t, 0);
  r3.stepFrame(250);
  assert.ok(Math.abs(r3.api.state().sim.t - 0.25) < 1e-6);

  // 2-arg simModel should NOT be invoked by RAF tick
  const spec2 = sampleSpec();
  spec2.modelSrc = `
    globalThis.__sim2Count = 0;
    export function simModel(params, variant) {
      globalThis.__sim2Count++;
      return { ...params, variant, fanShare: 0.8, coreShare: 0.2 };
    }
  `;
  const r2 = runRuntime(spec2);
  const countAfterInit = r2.sandbox.__sim2Count;
  r2.stepFrame(16);
  r2.stepFrame(16);
  assert.equal(r2.sandbox.__sim2Count, countAfterInit);
});

// ---- Narration pool, playback and variant inputs ----


const clip = (audio, text, extra = {}) => ({ duration: 2, type: "audio/mpeg", audio, text, ...extra });

test("normalizeVoice stores each distinct payload once and keeps null steps", () => {
  const voice = {
    voice: "af_heart",
    variants: {
      a: [clip("AAA", "one"), null, clip("BBB", "three")],
      b: [clip("AAA", "one"), null, clip("BBB", "three")],
      c: [clip("CCC", "uno"), null, clip("BBB", "three")],
    },
  };
  const pooled = normalizeVoice(voice);
  assert.equal(pooled.voice, "af_heart");
  assert.deepEqual(pooled.pool, [
    { type: "audio/mpeg", audio: "AAA" },
    { type: "audio/mpeg", audio: "BBB" },
    { type: "audio/mpeg", audio: "CCC" },
  ]);
  assert.deepEqual(pooled.variants.a, [{ duration: 2, text: "one", src: 0 }, null, { duration: 2, text: "three", src: 1 }]);
  assert.equal(pooled.variants.c[0].src, 2);
  assert.equal(pooled.variants.c[1], null);
});

test("normalizeVoice reads bare maps and arrays, keeps an untyped clip untyped, and is idempotent", () => {
  assert.equal(normalizeVoice(null), null);
  assert.equal(normalizeVoice(undefined), null);
  const bareMap = normalizeVoice({ x: [{ duration: 1, audio: "QQ", text: "t" }] });
  assert.deepEqual(bareMap.pool, [{ audio: "QQ" }], "an untyped clip has no type, so the player keeps its default");
  assert.deepEqual(bareMap.variants.x, [{ duration: 1, text: "t", src: 0 }]);
  const bareArray = normalizeVoice([clip("ZZ", "z")]);
  assert.deepEqual(Object.keys(bareArray.variants), ["default"]);
  const pooled = normalizeVoice({ voice: "v", variants: { a: [clip("A1", "a"), clip("A1", "a")], b: [clip("B1", "b")] } });
  assert.deepEqual(normalizeVoice(pooled), pooled, "a pooled voice passes through unchanged");
  assert.deepEqual(normalizeVoice(JSON.parse(JSON.stringify(pooled))), pooled);
});

test("studioPage pools identical clips across variants, writes phoneView as a boolean, and keeps voice last", () => {
  const spec = sampleSpec();
  spec.voice.variants.fighter = spec.voice.variants.airliner.map((c) => ({ ...c }));
  const cfg = extractConfig(studioPage(spec));
  assert.equal(cfg.voice.pool.length, 1, "four clips with one payload are stored once");
  assert.equal(cfg.voice.variants.fighter[1].src, 0);
  assert.equal(cfg.phoneView, false);
  const keys = Object.keys(cfg);
  assert.equal(keys.at(-1), "voice");
  assert.equal(keys.at(-2), "phoneView");
  assert.equal(extractConfig(studioPage({ ...spec, phoneView: true })).phoneView, true);
  assert.equal(extractConfig(studioPage({ ...spec, phoneView: "yes" })).phoneView, false);
  assert.equal(extractConfig(studioPage({ ...spec, voice: null })).voice, null);
});

// A scripted Audio element: play() resolves (or rejects with FakeAudio.rejectWith), and finish()
// fires "pause" then "ended" the way browsers do when a clip reaches its end.
function makeFakeAudio() {
  class FakeAudio {
    static instances = [];
    static plays = [];
    static rejectWith = null;
    constructor() {
      FakeAudio.instances.push(this);
      this.paused = true;
      this.ended = false;
      this.src = "";
      this.duration = NaN;
      this.currentTime = 0;
    }
    play() {
      FakeAudio.plays.push(this.src);
      if (FakeAudio.rejectWith) {
        const err = new Error("refused");
        err.name = FakeAudio.rejectWith;
        return Promise.reject(err);
      }
      this.paused = false;
      this.ended = false;
      return Promise.resolve();
    }
    pause() {
      if (this.paused) return;
      this.paused = true;
      this.onpause?.();
    }
    removeAttribute(k) {
      if (k === "src") this.src = "";
    }
    load() {}
    finish() {
      this.ended = true;
      this.paused = true;
      this.onpause?.();
      this.onended?.();
    }
    systemPause() {
      this.paused = true;
      this.onpause?.();
    }
  }
  return FakeAudio;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const playbackSpec = (overrides = {}) => ({
  ...sampleSpec(),
  steps: ["One", "Two", "Three"].map((t, i) => ({
    step: i, tab: t, title: t, narration: `${t} narration.`, sim: {}, callouts: [], tryOut: null,
  })),
  voice: {
    voice: "af_heart",
    variants: {
      airliner: [clip("QUFB", "One."), clip("QkJC", "Two."), clip("Q0ND", "Three.")],
      fighter: [clip("QUFB", "One."), clip("QkJC", "Two."), clip("Q0ND", "Three.")],
    },
  },
  ...overrides,
});

test("narration plays through one reused element, and a clip's end advances the step", async () => {
  const FakeAudio = makeFakeAudio();
  const rt = runRuntime(playbackSpec(), { Audio: FakeAudio });
  rt.click("sd-play");
  await flush();
  assert.equal(rt.api.state().narration.status, "playing");
  assert.equal(FakeAudio.instances.length, 1);
  FakeAudio.instances[0].finish();
  await flush();
  assert.equal(rt.api.currentStep, 1, "the pause that comes with the clip's end must not stop playback");
  assert.equal(rt.api.state().playing, true);
  FakeAudio.instances[0].finish();
  await flush();
  assert.equal(rt.api.currentStep, 2);
  assert.equal(FakeAudio.instances.length, 1, "three steps of narration use one element");
  assert.deepEqual(FakeAudio.plays, [
    "data:audio/mpeg;base64,QUFB",
    "data:audio/mpeg;base64,QkJC",
    "data:audio/mpeg;base64,Q0ND",
  ]);
});

test("a narration that does not start is shown and pauses playback; Play retries", async () => {
  const FakeAudio = makeFakeAudio();
  FakeAudio.rejectWith = "NotSupportedError";
  const rt = runRuntime(playbackSpec(), { Audio: FakeAudio });
  rt.click("sd-play");
  await flush();
  const st = rt.api.state();
  assert.deepEqual({ ...st.narration }, { status: "failed", error: "NotSupportedError" });
  assert.equal(st.playing, false);
  assert.equal(rt.el("sd-subtitle").dataset.state, "failed");
  assert.match(rt.el("sd-narration-msg").textContent, /Narration didn't start — tap Play \(NotSupportedError\)/);
  // No silent advance: time passes and the step stays.
  rt.stepFrame(20000);
  assert.equal(rt.api.currentStep, 0);
  FakeAudio.rejectWith = null;
  rt.click("sd-play");
  await flush();
  assert.equal(rt.api.state().narration.status, "playing");
  assert.equal(rt.el("sd-subtitle").dataset.state, "expanded");
});

test("a pause the player did not cause pauses the player", async () => {
  const FakeAudio = makeFakeAudio();
  const rt = runRuntime(playbackSpec(), { Audio: FakeAudio });
  rt.click("sd-play");
  await flush();
  FakeAudio.instances[0].systemPause();
  assert.equal(rt.api.state().playing, false);
  assert.equal(rt.api.currentStep, 0);
});

test("a step with no clip, or sound off, runs the silent timer", async () => {
  const FakeAudio = makeFakeAudio();
  const spec = playbackSpec();
  spec.voice.variants.airliner[0] = null;
  const rt = runRuntime(spec, { Audio: FakeAudio });
  rt.click("sd-play");
  await flush();
  assert.equal(rt.api.state().narration.status, "silent");
  // The only play() in the tap is the silent primer (iOS unlocks the element by a play() in a tap).
  assert.equal(FakeAudio.plays.length, 1);
  assert.match(FakeAudio.plays[0], /^data:audio\/mpeg;base64,/);
  assert.notEqual(FakeAudio.plays[0], "data:audio/mpeg;base64,QUFB");
  rt.stepFrame(16);
  rt.stepFrame(6000);
  assert.equal(rt.api.currentStep, 1, "the silent timer advances after the step's duration");
  await flush();
  assert.equal(rt.api.state().narration.status, "playing");
});

test("Play on the last step plays that step; after it ends, Play restarts at step 1 and plays", async () => {
  const FakeAudio = makeFakeAudio();
  const rt = runRuntime(playbackSpec(), { Audio: FakeAudio });
  rt.api.seekStep(2);
  rt.click("sd-play");
  await flush();
  assert.equal(rt.api.currentStep, 2, "Play on the last step stays on it");
  assert.equal(rt.api.state().narration.status, "playing");
  assert.equal(FakeAudio.plays.at(-1), "data:audio/mpeg;base64,Q0ND");
  FakeAudio.instances[0].finish();
  await flush();
  assert.equal(rt.api.state().playing, false);
  assert.equal(rt.api.state().ended, true);
  rt.click("sd-play");
  await flush();
  assert.equal(rt.api.currentStep, 0);
  assert.equal(rt.api.state().playing, true);
  assert.equal(FakeAudio.plays.at(-1), "data:audio/mpeg;base64,QUFB", "the restart actually plays");
});

test("narration() reports each step's pool index and type", () => {
  const rt = runRuntime(playbackSpec());
  const map = rt.api.narration();
  assert.deepEqual([...map.airliner.map((n) => n.poolIndex)], [0, 1, 2]);
  assert.deepEqual([...map.fighter.map((n) => n.poolIndex)], [0, 1, 2]);
  assert.equal(map.airliner[0].type, "audio/mpeg");
});

// Clicking variant v at step k must give the inputs of seeking step k under v.
function clickEqualsSeek(spec) {
  const rt = runRuntime(spec);
  const names = spec.variants.map((v) => v.name);
  const broken = [];
  for (let k = 0; k < spec.steps.length; k++) {
    for (const v of names) {
      rt.api.setVariant(names[0]);
      rt.api.seekStep(k);
      rt.api.setVariant(v);
      const clicked = rt.api.state().params;
      rt.api.seekStep(k);
      const seeked = rt.api.state().params;
      if (JSON.stringify(clicked) !== JSON.stringify(seeked)) broken.push(`${k}/${v}`);
    }
  }
  return broken;
}

test("a variant click keeps the step's own inputs (dense, sparse, and shared defaults)", () => {
  const base = sampleSpec();
  const steps = [
    { step: 0, tab: "A", title: "A", narration: "", sim: { throttle: 0.4 }, callouts: [] },
    { step: 1, tab: "B", title: "B", narration: "", sim: { throttle: 0.6, flap: 2 }, callouts: [] },
    { step: 2, tab: "C", title: "C", narration: "", sim: {}, callouts: [] },
  ];
  const dense = {
    ...base, steps,
    variants: [
      { name: "x", label: "X", defaults: { bypassRatio: 8, throttle: 0.85, flap: 0 } },
      { name: "y", label: "Y", defaults: { bypassRatio: 1, throttle: 0.85, flap: 0 } },
    ],
  };
  const sparse = {
    ...base, steps,
    variants: [
      { name: "x", label: "X", defaults: { bypassRatio: 8, throttle: 0.85 } },
      { name: "y", label: "Y", defaults: { flap: 3 } },
      { name: "z", label: "Z", defaults: { bypassRatio: 2 } },
    ],
  };
  assert.deepEqual(clickEqualsSeek(dense), []);
  assert.deepEqual(clickEqualsSeek(sparse), []);

  // The shared default (throttle) must not overwrite the step's own input on a click.
  const rt = runRuntime(dense);
  rt.api.seekStep(1);
  rt.api.setVariant("y");
  assert.equal(rt.api.state().params.throttle, 0.6);
  assert.equal(rt.api.state().params.bypassRatio, 1);
  // An input the learner touched is kept; a key that tells the variants apart follows the variant.
  rt.api.setSim({ flap: 5, bypassRatio: 4 });
  rt.api.setVariant("x");
  assert.equal(rt.api.state().params.flap, 5);
  assert.equal(rt.api.state().params.bypassRatio, 8);
});

test("setCaptions sets the narration card state", () => {
  const rt = runRuntime(playbackSpec());
  rt.api.setCaptions(false);
  assert.equal(rt.el("sd-subtitle").dataset.state, "collapsed");
  assert.equal(rt.api.state().captionsOpen, false);
  rt.api.setCaptions(true);
  assert.equal(rt.el("sd-subtitle").dataset.state, "expanded");
});

test("the silent primer plays only once, and not when the tap starts a clip", async () => {
  const FakeAudio = makeFakeAudio();
  const rt = runRuntime(playbackSpec(), { Audio: FakeAudio });
  rt.click("sd-play");
  await flush();
  assert.deepEqual([...FakeAudio.plays], ["data:audio/mpeg;base64,QUFB"], "a clip played in the tap needs no primer");
  rt.click("sd-play"); // pause
  rt.api.seekStep(1);
  rt.click("sd-play");
  await flush();
  assert.equal(FakeAudio.plays.length, 2);
  assert.equal(FakeAudio.plays[1], "data:audio/mpeg;base64,QkJC");
});

test("a swipe on the narration card changes the step and does not swallow the next tap", () => {
  const rt = runRuntime(playbackSpec());
  const card = rt.el("sd-subtitle");
  rt.api.setCaptions(false);
  card.fire("pointerdown", { pointerId: 1, clientX: 220, clientY: 10 });
  card.fire("pointerup", { pointerId: 1, clientX: 90, clientY: 14 });
  assert.equal(rt.api.currentStep, 1, "a 130 px swipe left moves to the next step");
  // Touch browsers fire no click after a drag; the next tap must still toggle the card.
  card.fire("pointerdown", { pointerId: 2, clientX: 150, clientY: 10 });
  card.fire("pointerup", { pointerId: 2, clientX: 151, clientY: 10 });
  card.fire("click", {});
  assert.equal(rt.api.state().captionsOpen, true);
  card.fire("pointerdown", { pointerId: 3, clientX: 90, clientY: 10 });
  card.fire("pointerup", { pointerId: 3, clientX: 220, clientY: 12 });
  assert.equal(rt.api.currentStep, 0, "a swipe right moves back");
});

test("turning the phone with Tune open re-lays the scene; opening Tune alone keeps the scene's layout", () => {
  const spec = sampleSpec();
  spec.phoneView = true;
  spec.engineBundle = `
    globalThis.__sceneLayouts = [];
    globalThis.STUDIO_SCENE = {
      mount(canvas, ctx) {
        globalThis.__sceneLayouts.push(["mount", ctx.layout]);
        return {
          update() {}, setCamera() {}, setFocus() {}, setReveal() {}, getCalloutPos() { return null; },
          setTheme() {}, resetCamera() {},
          setLayout(layout) { globalThis.__sceneLayouts.push(["setLayout", layout]); },
        };
      },
    };
  `;
  let upright = true;
  const rt = runRuntime(spec, {
    matchMedia: (query) => ({ matches: query.includes("orientation: portrait") ? upright : !upright }),
    beforeRun: (el) => {
      el("studio-canvas").clientWidth = 393;
      el("studio-canvas").clientHeight = 500;
    },
  });
  const calls = () => JSON.parse(JSON.stringify(rt.sandbox.__sceneLayouts));
  const canvas = rt.el("studio-canvas");
  assert.equal(rt.api.state().layout, "portrait-phone");
  assert.deepEqual(calls(), [["mount", "portrait"]]);

  // Tune shrinks the band to a wide shape, but the scene keeps its layout while the panel is open.
  rt.api.toggleControls(true);
  canvas.clientHeight = 300;
  rt.stepFrame(16);
  assert.deepEqual(calls(), [["mount", "portrait"]]);

  // The phone turns with Tune still open: the layout itself changed, so the scene follows it.
  upright = false;
  canvas.clientWidth = 852;
  canvas.clientHeight = 393;
  rt.fireWindow("resize");
  assert.equal(rt.api.state().layout, "landscape-phone");
  assert.deepEqual(calls(), [["mount", "portrait"], ["setLayout", "landscape"]]);
  assert.equal(rt.api.state().sceneLayout, "landscape");
});

// rp1-home#3595 (M-D1): an upright 3D page keeps the model's full width, so its hint invites a pinch.
function uprightHint(engineBundle) {
  const spec = sampleSpec();
  spec.engineBundle = engineBundle;
  const rt = runRuntime(spec, {
    matchMedia: (query) => ({ matches: query.includes("orientation: portrait") }),
    beforeRun: (el) => {
      el("studio-canvas").clientWidth = 393;
      el("studio-canvas").clientHeight = 583;
    },
  });
  assert.equal(rt.api.state().layout, "portrait-phone");
  return rt.el("sd-phone-hint").textContent;
}

test("an upright phone shows the 3D hint on an Engine A page, and the 2D hint otherwise", () => {
  const scene = (kind) => `globalThis.STUDIO_SCENE = { mount() { return {
    engineKind: ${JSON.stringify(kind)}, update() {}, setCamera() {}, setFocus() {}, setReveal() {},
    getCalloutPos() { return null; }, setTheme() {}, resetCamera() {} }; } };`;
  assert.equal(uprightHint(scene("A")), "Pinch to zoom; turn sideways for a larger view");
  assert.equal(uprightHint(scene("C")), "Made for a larger screen: turn your phone sideways or pinch to zoom");
  assert.equal(
    uprightHint(`globalThis.STUDIO_SCENE = { mount() { throw new Error("no WebGL"); } };`),
    "Made for a larger screen: turn your phone sideways or pinch to zoom",
  );
});

// The unvoiced caption is the narration in display form, the same text studio-voice writes into a
// clip, so reviewers of an unvoiced page read the captions a learner of the voiced page reads.
const CAPTION_CASES = [
  "Press [LM74800|L M seven four eight hundred] now.",
  "Check {N}1 and {Q} twice.",
  "  Spaces   and\nnew lines  ",
  "Plain narration with [a bracket] and a {brace pair}.",
  "Two markers: [2.5 mm|two and a half millimeters] and [U1|U one].",
  "",
];

test("an unvoiced page shows each step's narration in display form, as normalizeDisplayText does", () => {
  const spec = sampleSpec();
  spec.steps = CAPTION_CASES.map((narration, i) => ({
    ...spec.steps[0],
    step: i,
    tab: `S${i}`,
    title: `Title ${i}`,
    narration,
    tryOut: null,
  }));
  delete spec.voice;
  const rt = runRuntime(spec);
  CAPTION_CASES.forEach((narration, i) => {
    rt.api.seekStep(i);
    const shown = rt.el("sd-subtitle-text").textContent;
    assert.equal(shown, normalizeDisplayText(narration) || `Title ${i}`, `step ${i}`);
  });
});

test("the runtime's caption function is a copy of normalizeDisplayText", () => {
  const html = studioPage(sampleSpec());
  const m = extractInlineScript(html).match(/function displayText\(raw\) \{([\s\S]*?)\n  \}/);
  assert.ok(m, "the runtime defines displayText");
  const displayText = new Function("raw", m[1]);
  for (const text of [...CAPTION_CASES, null, undefined, 7, "[x|y]{z}"]) {
    assert.equal(displayText(text), normalizeDisplayText(text), JSON.stringify(text));
  }
});

// The narration audit (scripts/lib/narration-audit.mjs) checks numbers against the model with the
// inputs each step starts with; they must be the player's own, in every variant.
test("the narration audit's stepParams equals the player's step inputs in every variant", () => {
  const spec = sampleSpec();
  spec.variants = [
    { name: "airliner", label: "Airliner", defaults: { bypassRatio: 8, throttle: 0.85 } },
    { name: "fighter", label: "Fighter", defaults: { bypassRatio: 1, throttle: 0.85 } },
    { name: "cruise", label: "Cruise", defaults: { bypassRatio: 8, throttle: 0.6 } },
  ];
  spec.steps = spec.steps.map((s, i) => ({ ...s, sim: i === 0 ? { throttle: 0.85, bypassRatio: 8 } : { throttle: 0.4 } }));
  const config = extractConfig(studioPage(spec));
  const rt = runRuntime(spec);
  for (const v of config.variants) {
    for (let k = 0; k < config.steps.length; k++) {
      rt.api.setVariant(v.name);
      rt.api.seekStep(k);
      assert.deepEqual({ ...rt.api.state().params }, auditStepParams(config, k, v.name), `step ${k} under ${v.name}`);
    }
  }
});


// ---- Page themes ---------------------------------------------------------------------------------------------------

const SAMPLE_THEME = pathJoin(pathDirname(toPath(import.meta.url)), "../../test/fixtures/themes/sample/theme.json");

/** The page with the runtime function's source cut out: everything studioPage writes around it. */
function withoutRuntime(html) {
  const start = html.indexOf("\n(function directorRuntime(");
  const end = html.indexOf(")(STUDIO_CONFIG, typeof simModel");
  assert.ok(start > 0 && end > start, "the page carries the runtime");
  return html.slice(0, start) + "\n<runtime>" + html.slice(end);
}

// The SHA-256 of studioPage(sampleSpec()) without the runtime source, as the commit before themes wrote it. The
// runtime itself gains the one-scheme hold, which only a page with a theme turns on (tested below).
const UNTHEMED_PAGE_SHA256 = "7993c97e40eedb0057f3168badec465f5a6e8f2b4ab3724b3f1b25ac9a41cbaa";

test("studioPage writes the same page as before when no theme is given", () => {
  const prev = process.env.VISUALIZE_THEME_FILE;
  delete process.env.VISUALIZE_THEME_FILE;
  try {
    const html = studioPage(sampleSpec());
    const got = createHash("sha256").update(withoutRuntime(html)).digest("hex");
    assert.equal(got, UNTHEMED_PAGE_SHA256);
    assert.ok(!html.includes("STUDIO_THEME") && !html.includes("data-studio-theme"));
    assert.equal("theme" in extractConfig(html), false);
  } finally {
    if (prev !== undefined) process.env.VISUALIZE_THEME_FILE = prev;
  }
});

/** A one-scheme dark theme object from the built-in dark values (no sans face, so it needs no folder). */
async function darkTheme() {
  const { builtinTheme } = await import("./theme.mjs");
  return { ...builtinTheme("dark"), name: "test-dark", label: "Test dark" };
}

test("studioPage applies a theme file: one theme style, one engine global, its config, and no theme button", () => {
  const html = studioPage({ ...sampleSpec(), theme: SAMPLE_THEME, themeDefault: "dark" });
  assert.equal(html.match(/<style data-studio-theme="sample">/g).length, 1);
  const globals = html.match(/<script>globalThis\.STUDIO_THEME = .*;<\/script>\n/g);
  assert.equal(globals.length, 1, "one one-line STUDIO_THEME script");
  assert.ok(html.indexOf("globalThis.STUDIO_THEME") < html.indexOf("const STUDIO_CONFIG"));
  assert.ok(!globals[0].includes("STUDIO_CONFIG = "));
  assert.equal(html.match(/font-family: "Studio Sans";/g).length, 1, "exactly one Studio Sans face");
  assert.ok(!html.includes('id="sd-theme-btn"'), "a one-scheme theme renders no theme button");
  assert.match(html, /<html lang="en" data-theme="light">/, "the theme's scheme wins over themeDefault");
  const cfg = extractConfig(html);
  assert.equal(cfg.themeDefault, "light");
  assert.deepEqual(Object.keys(cfg.theme), ["name", "label", "schemes", "defaultScheme", "sha256"]);
  assert.equal(cfg.theme.name, "sample");
  const keys = Object.keys(cfg);
  assert.deepEqual(keys.slice(-3), ["theme", "phoneView", "voice"]);
  assert.deepEqual(readStudioConfig(html).theme, cfg.theme);
  // The main script is still the first multi-line script, so the page's own tools find it.
  assert.ok(extractInlineScript(html).includes("const STUDIO_CONFIG"));
});

test("studioPage reads VISUALIZE_THEME_FILE, and refuses an invalid theme naming the key", async () => {
  const prev = process.env.VISUALIZE_THEME_FILE;
  try {
    process.env.VISUALIZE_THEME_FILE = SAMPLE_THEME;
    assert.equal(extractConfig(studioPage(sampleSpec())).theme.name, "sample");
  } finally {
    if (prev === undefined) delete process.env.VISUALIZE_THEME_FILE;
    else process.env.VISUALIZE_THEME_FILE = prev;
  }
  const bad = await darkTheme();
  bad.engineC.dark.accents.orange = "#fff;}";
  assert.throws(() => studioPage({ ...sampleSpec(), theme: bad }), /engineC\.dark\.accents\.orange: not a colour/);
});

test("the content hash covers the theme", async () => {
  const a = studioPage({ ...sampleSpec(), theme: SAMPLE_THEME });
  const b = studioPage({ ...sampleSpec(), theme: await darkTheme() });
  assert.notEqual(computeContentSha256(a), computeContentSha256(b));
});

test("a one-scheme page holds its scheme against setTheme, a #theme= link and the D key", async () => {
  const spec = { ...sampleSpec(), theme: await darkTheme() };
  const r = runRuntime(spec, { hash: "#theme=light&step=0" });
  assert.equal(r.api.state().theme, "dark", "the initial #theme=light is ignored");
  assert.equal(r.sandbox.document.documentElement.dataset.theme, "dark");
  r.api.setTheme("light");
  assert.equal(r.api.state().theme, "dark");
  assert.equal(r.sandbox.document.documentElement.dataset.theme, "dark");
  r.sandbox.window.location.hash = "#theme=light";
  r.fireWindow("hashchange");
  assert.equal(r.api.state().theme, "dark");
  r.fireWindow("keydown", { key: "d", target: { tagName: "BODY" }, preventDefault() {} });
  r.fireWindow("keydown", { key: "D", target: { tagName: "BODY" }, preventDefault() {} });
  assert.equal(r.api.state().theme, "dark");
  assert.equal(r.sandbox.document.body.dataset.theme, "dark");
  assert.deepEqual(r.errors, []);
});

// The scheme toggle on a page with no theme, step by step as the runtime ran it before page themes (the same steps
// pass on the commit before them, 30a214bb): the page opens in themeDefault, a #theme= link wins at load and on
// hashchange, and setTheme, the theme button and the D key switch it, with data-theme following on <html> and <body>.
// The page hash above is pinned without the runtime source; this pins what the runtime does on an unthemed page.
test("an unthemed page's scheme toggle and data-theme behave as before page themes", () => {
  const spec = sampleSpec();
  assert.ok(studioPage(spec).includes('id="sd-theme-btn"'), "an unthemed page keeps the theme button");
  const seen = (r) => [r.api.state().theme, r.sandbox.document.documentElement.dataset.theme, r.sandbox.document.body.dataset.theme];
  const pressD = (r) => r.fireWindow("keydown", { key: "d", target: { tagName: "BODY" }, preventDefault() {} });
  const r = runRuntime(spec);
  assert.deepEqual(seen(r), ["light", "light", "light"], "it opens in themeDefault");
  r.api.setTheme("dark");
  assert.deepEqual(seen(r), ["dark", "dark", "dark"]);
  r.click("sd-theme-btn");
  assert.deepEqual(seen(r), ["light", "light", "light"]);
  pressD(r);
  assert.deepEqual(seen(r), ["dark", "dark", "dark"]);
  r.sandbox.window.location.hash = "#theme=light";
  r.fireWindow("hashchange");
  assert.deepEqual(seen(r), ["light", "light", "light"]);
  const linked = runRuntime(spec, { hash: "#theme=dark&step=0" });
  assert.deepEqual(seen(linked), ["dark", "dark", "dark"], "a #theme= link wins at load");
  assert.deepEqual([...r.errors, ...linked.errors], []);
});

test("a two-scheme theme and an unthemed page still switch schemes", async () => {
  const { builtinTheme } = await import("./theme.mjs");
  const light = builtinTheme("light");
  const two = { ...light, name: "test-two", label: "Test two", schemes: ["light", "dark"],
    player: { ...light.player, ...builtinTheme("dark").player }, engineC: { ...light.engineC, ...builtinTheme("dark").engineC },
    engineA: { ...light.engineA, ...builtinTheme("dark").engineA } };
  for (const spec of [{ ...sampleSpec(), theme: two }, sampleSpec()]) {
    const html = studioPage(spec);
    assert.ok(html.includes('id="sd-theme-btn"'), "two schemes keep the theme button");
    const r = runRuntime(spec);
    r.api.setTheme("dark");
    assert.equal(r.api.state().theme, "dark");
    r.fireWindow("keydown", { key: "d", target: { tagName: "BODY" }, preventDefault() {} });
    assert.equal(r.api.state().theme, "light");
  }
});
