import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  auditStepMeta,
  checkCalloutChromeOverlap,
  checkVariantOverrideConflict,
  computeVariantKeys,
  DEFAULT_NAV_TIMEOUT_MS,
  isBadTelemetryValue,
  parseArgs,
  parseNavTimeout,
  parseStudioConfigFromHtml,
  PAGE_SIZE_LIMIT,
  checkChromeOverlap,
  checkClickKeepsInputs,
  checkControlsInViewport,
  checkNarrationDecode,
  checkNarrationStart,
  checkPageSize,
  checkTextFloor,
  clipSteps,
  diffParams,
  expectedPhoneHint,
  reviewTilePlan,
  REVIEW_VIEWPORT,
  DEFAULT_SETTLE_FRAMES,
  addSettle,
  checkEngineContract,
  newSettleStats,
  parseEngineArg,
  parseSettleFrames,
  pollEngineASettled,
  settleNote,
  waitStageSettled,
} from "./check-studio.mjs";
import { sheetLayout, sheetHtml } from "./lib/contact-sheet.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("check-studio — Telemetry Hygiene (isBadTelemetryValue)", () => {
  it("catches blank, whitespace-only, question-mark placeholders, and NaN/undefined/Infinity", () => {
    assert.equal(isBadTelemetryValue(""), true);
    assert.equal(isBadTelemetryValue("   "), true);
    assert.equal(isBadTelemetryValue(null), true);
    assert.equal(isBadTelemetryValue(undefined), true);
    assert.equal(isBadTelemetryValue("?"), true);
    assert.equal(isBadTelemetryValue("? %"), true);
    assert.equal(isBadTelemetryValue("? ms"), true);
    assert.equal(isBadTelemetryValue("NaN"), true);
    assert.equal(isBadTelemetryValue("12.4 NaN kPa"), true);
    assert.equal(isBadTelemetryValue("undefined"), true);
    assert.equal(isBadTelemetryValue("Infinity"), true);
    assert.equal(isBadTelemetryValue("-Infinity"), true);
  });

  it("accepts clean formatted numeric and status telemetry strings", () => {
    assert.equal(isBadTelemetryValue("0"), false);
    assert.equal(isBadTelemetryValue("42.5 kPa"), false);
    assert.equal(isBadTelemetryValue("75%"), false);
    assert.equal(isBadTelemetryValue("HIT"), false);
    assert.equal(isBadTelemetryValue("3 / 4"), false);
  });

  it("fails auditStepMeta when telemetry has blank or ? % placeholder values", () => {
    const fails = auditStepMeta({
      step: 1,
      telemetry: [
        { id: "eff", label: "Efficiency", value: "? %" },
        { id: "rate", label: "Rate", value: "" },
        { id: "ok", label: "Flow", value: "12.0 L/s" },
      ],
    });
    assert.equal(fails.length, 2);
    assert.ok(fails.some((f) => /telemetry "eff"/.test(f)));
    assert.ok(fails.some((f) => /telemetry "rate"/.test(f)));
  });
});

describe("check-studio — Raw Callout Budget Enforcement (Engine A vs Engine C)", () => {
  it("fails Engine C when rawCalloutCount > 1 even if silently truncated to 1 or 2", () => {
    const fails = auditStepMeta(
      {
        step: 1,
        rawCalloutCount: 2,
        callouts: [{ target: "tile_a", label: "Tile A" }],
        visibleCallouts: [{ target: "tile_a", label: "Tile A", x: 100, y: 120, w: 90, h: 28 }],
      },
      { engine: "C", viewport: { width: 1440, height: 900 } },
    );
    assert.ok(fails.some((f) => /raw callout budget exceeded for Engine C/i.test(f)));
  });

  it("fails Engine A when rawCalloutCount > 2 even if silently truncated to 2", () => {
    const fails = auditStepMeta(
      {
        step: 2,
        rawCalloutCount: 3,
        callouts: [
          { target: "nozzle", label: "Nozzle" },
          { target: "throat", label: "Throat" },
        ],
        visibleCallouts: [
          { target: "nozzle", label: "Nozzle", x: 100, y: 120, w: 90, h: 28 },
          { target: "throat", label: "Throat", x: 300, y: 120, w: 90, h: 28 },
        ],
      },
      { engine: "A", viewport: { width: 1440, height: 900 } },
    );
    assert.ok(fails.some((f) => /raw callout budget exceeded for Engine A/i.test(f)));
  });

  it("passes valid Engine C (1 callout) and Engine A (2 callouts) budgets", () => {
    const okC = auditStepMeta(
      {
        step: 0,
        rawCalloutCount: 1,
        callouts: [{ target: "tile_a", label: "Tile A" }],
        visibleCallouts: [{ target: "tile_a", label: "Tile A", x: 120, y: 140, w: 96, h: 28 }],
        telemetry: [{ id: "hits", label: "Hits", value: "3 / 4" }],
      },
      { engine: "C", registeredIds: ["tile_a"], viewport: { width: 1440, height: 900 } },
    );
    assert.deepEqual(okC, []);

    const okA = auditStepMeta(
      {
        step: 0,
        rawCalloutCount: 2,
        callouts: [
          { target: "nozzle", label: "Nozzle" },
          { target: "throat", label: "Throat" },
        ],
        visibleCallouts: [
          { target: "nozzle", label: "Nozzle", x: 120, y: 140, w: 96, h: 28 },
          { target: "throat", label: "Throat", x: 420, y: 140, w: 96, h: 28 },
        ],
        telemetry: [{ id: "dp", label: "ΔP", value: "14.2 kPa" }],
      },
      { engine: "A", registeredIds: ["nozzle", "throat"], viewport: { width: 1440, height: 900 } },
    );
    assert.deepEqual(okA, []);
  });
});

describe("check-studio — Strict ID, Anchor & Camera Preset Validation", () => {
  it("fails on unknown focus, reveal, callout target, missing anchor, and unknown camera preset", () => {
    const fails = auditStepMeta(
      {
        step: 3,
        rawCalloutCount: 1,
        callouts: [{ target: "ghost_part", label: "Ghost" }],
        visibleCallouts: [],
        focus: ["nozzle", "typo_focus_id"],
        reveal: ["typo_reveal_id"],
        camera: { preset: "nonexistent_cam", zoom: 1.2 },
      },
      {
        engine: "A",
        registeredIds: ["nozzle", "throat", "bulb"],
        cameraPresets: ["hero", "overview", "closeup"],
        viewport: { width: 1440, height: 900 },
      },
    );

    assert.ok(fails.some((f) => /unknown focus ID "typo_focus_id"/.test(f)));
    assert.ok(fails.some((f) => /unknown reveal ID "typo_reveal_id"/.test(f)));
    assert.ok(fails.some((f) => /unknown callout target "ghost_part"/.test(f)));
    assert.ok(fails.some((f) => /expected 1 visible callout\(s\) but only 0/.test(f)));
    assert.ok(fails.some((f) => /unknown camera preset "nonexistent_cam"/.test(f)));
  });
});

describe("check-studio — Broken checkSrc & Trivially Pre-Solved Challenges", () => {
  it("fails when tryOut checkSrc fails to compile", () => {
    const fails = auditStepMeta({
      step: 4,
      hasTryOut: true,
      tryOutCompiledOk: false,
      challengeVerifiedOnArrival: false,
    });
    assert.ok(fails.some((f) => /tryOut checkSrc failed to compile/i.test(f)));
  });

  it("fails when tryOut challenge is already verified on initial arrival", () => {
    const fails = auditStepMeta({
      step: 4,
      hasTryOut: true,
      tryOutCompiledOk: true,
      challengeVerifiedOnArrival: true,
    });
    assert.ok(fails.some((f) => /already verified on initial arrival/i.test(f)));
  });
});

describe("check-studio — Callout vs Chrome Overlap (2px tolerance)", () => {
  const chrome = [
    { name: "#sd-subtitle", x: 420, y: 760, w: 600, h: 48 },
    { name: "#sd-challenge", x: 1060, y: 120, w: 340, h: 150 },
    { name: ".sd-dock", x: 440, y: 828, w: 560, h: 52 },
  ];

  it("detects callouts overlapping #sd-subtitle, #sd-challenge, and .sd-dock", () => {
    const badSub = checkCalloutChromeOverlap(
      [{ target: "a", label: "Low label", x: 500, y: 745, w: 120, h: 30 }],
      chrome,
      2,
    );
    assert.equal(badSub.length, 1);
    assert.equal(badSub[0].chromeName, "#sd-subtitle");

    const badChallenge = checkCalloutChromeOverlap(
      [{ target: "b", label: "Right label", x: 1020, y: 160, w: 110, h: 28 }],
      chrome,
      2,
    );
    assert.equal(badChallenge.length, 1);
    assert.equal(badChallenge[0].chromeName, "#sd-challenge");

    const badDock = checkCalloutChromeOverlap(
      [{ target: "c", label: "Dock label", x: 520, y: 816, w: 110, h: 28 }],
      chrome,
      2,
    );
    assert.equal(badDock.length, 1);
    assert.equal(badDock[0].chromeName, ".sd-dock");
  });

  it("allows callouts that clear chrome or brush within 2px tolerance", () => {
    const clear = checkCalloutChromeOverlap(
      [{ target: "a", label: "Clean", x: 500, y: 734, w: 120, h: 28 }], // overlaps by 2px at y=760..762 -> tolerated
      chrome,
      2,
    );
    assert.deepEqual(clear, []);
  });

  it("surfaces chrome overlap directly through auditStepMeta", () => {
    const fails = auditStepMeta(
      {
        step: 2,
        rawCalloutCount: 1,
        callouts: [{ target: "p1", label: "Blocked Label" }],
        visibleCallouts: [{ target: "p1", label: "Blocked Label", x: 1100, y: 140, w: 120, h: 28 }],
        chromeRects: chrome,
      },
      { engine: "A", viewport: { width: 1440, height: 900 } },
    );
    assert.ok(fails.some((f) => /overlaps #sd-challenge/.test(f)));
  });
});

describe("check-studio — Variant-Key Override Conflict (Pill Desync)", () => {
  it("catches step.sim explicitly setting a distinguishing variant key", () => {
    const variants = [
      { name: "perfume", defaults: { throatDiam: 1.6, viscosity: 1.0, pressure: 40 } },
      { name: "honey", defaults: { throatDiam: 1.6, viscosity: 8.5, pressure: 40 } },
    ];
    const vKeys = computeVariantKeys(variants);
    assert.deepEqual(vKeys, ["viscosity"]);

    const conflicts = checkVariantOverrideConflict(
      [
        { step: 0, sim: { pressure: 45 } },
        { step: 5, sim: { viscosity: 1.0, pressure: 60 } },
      ],
      vKeys,
    );
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].step, 5);
    assert.equal(conflicts[0].key, "viscosity");
  });
});

describe("check-studio — HTML Config Fallback & CLI Flags", () => {
  it("parses embedded STUDIO_CONFIG JSON safely even with semicolons in narration strings", () => {
    const html = `<script>
const STUDIO_CONFIG = {"title":"Demo; Test","steps":[{"step":0,"narration":"A; B; {C}"}]};
(function(){})();
</script>`;
    const parsed = parseStudioConfigFromHtml(html);
    assert.equal(parsed.title, "Demo; Test");
    assert.equal(parsed.steps[0].narration, "A; B; {C}");
  });

  it("parses --shots, --fast, --all-steps and --review-shots flags cleanly", () => {
    const args = parseArgs(["dist/demo.html", "--shots", "/tmp/shots", "--fast", "--all-steps", "--review-shots"]);
    assert.deepEqual(args, {
      file: "dist/demo.html",
      shotsDir: "/tmp/shots",
      fast: true,
      allSteps: true,
      navTimeoutMs: 20000,
      reviewShots: true,
      modelPath: null,
      engine: null,
      settleFrames: DEFAULT_SETTLE_FRAMES,
    });
    assert.equal(parseArgs(["dist/demo.html"]).reviewShots, false);
  });

  it("parses --model and refuses it without a path", () => {
    assert.equal(parseArgs(["dist/demo.html", "--model", "lesson/model.mjs", "--fast"]).modelPath, "lesson/model.mjs");
    assert.equal(parseArgs(["--model", "m.mjs", "dist/demo.html"]).file, "dist/demo.html");
    assert.throws(() => parseArgs(["dist/demo.html", "--model"]), /--model needs a path/);
    assert.throws(() => parseArgs(["dist/demo.html", "--model", "--fast"]), /--model needs a path/);
  });

  it("refuses --review-shots without --shots", () => {
    assert.throws(() => parseArgs(["dist/demo.html", "--review-shots"]), /--review-shots needs --shots/);
  });
});

describe("check-studio — --nav-timeout", () => {
  it("defaults to 20000 ms", () => {
    assert.equal(DEFAULT_NAV_TIMEOUT_MS, 20000);
    assert.equal(parseArgs(["dist/demo.html"]).navTimeoutMs, 20000);
  });

  it("reads the value before or after the page, and in the --flag=value form", () => {
    assert.equal(parseArgs(["--nav-timeout", "45000", "dist/demo.html"]).navTimeoutMs, 45000);
    assert.equal(parseArgs(["dist/demo.html", "--nav-timeout", "45000"]).navTimeoutMs, 45000);
    assert.equal(parseArgs(["dist/demo.html", "--nav-timeout=45000"]).navTimeoutMs, 45000);
    assert.equal(parseArgs(["--nav-timeout", "45000", "dist/demo.html"]).file, "dist/demo.html");
  });

  it("keeps the last value when the flag is repeated", () => {
    assert.equal(parseArgs(["dist/demo.html", "--nav-timeout", "1000", "--nav-timeout=2000"]).navTimeoutMs, 2000);
    assert.equal(parseArgs(["dist/demo.html", "--nav-timeout=2000", "--nav-timeout", "3000"]).navTimeoutMs, 3000);
  });

  it("accepts the largest value a Node timer can hold", () => {
    assert.equal(parseNavTimeout("2147483647"), 2147483647);
    assert.equal(parseNavTimeout("1"), 1);
  });

  it("refuses a missing value or another flag in its place", () => {
    assert.throws(() => parseArgs(["dist/demo.html", "--nav-timeout"]), /--nav-timeout needs a value/);
    assert.throws(() => parseArgs(["dist/demo.html", "--nav-timeout", "--fast"]), /--nav-timeout needs a value/);
  });

  for (const bad of ["", "abc", "0", "-5", "1.5", "1e3", "0x10", "45.0", " 45", "2147483648"]) {
    it(`refuses ${JSON.stringify(bad)}, naming the flag`, () => {
      assert.throws(() => parseNavTimeout(bad), /--nav-timeout needs a whole number of milliseconds/);
      assert.throws(() => parseArgs(["dist/demo.html", "--nav-timeout", bad]), /--nav-timeout/);
      assert.throws(() => parseArgs(["dist/demo.html", `--nav-timeout=${bad}`]), /--nav-timeout/);
    });
  }
});

describe("phone, narration and variant-click checks", () => {
  it("fails a page over the 8 MiB limit, naming both numbers", () => {
    assert.equal(PAGE_SIZE_LIMIT, 8388608);
    assert.deepEqual(checkPageSize(8388608), []);
    const [msg] = checkPageSize(8388609);
    assert.match(msg, /8388609 bytes, over the 8388608-byte limit/);
  });

  it("fails a step whose clip did not start, and ignores steps without a clip", () => {
    const failures = checkNarrationStart(
      [
        { step: 0, hasClip: true, started: true },
        { step: 1, hasClip: false, started: false },
        { step: 2, hasClip: true, started: false, status: "failed", error: "NotSupportedError" },
        { step: 3, hasClip: true, started: false, status: "no play() call" },
      ],
      "Chrome/147",
    );
    assert.deepEqual(failures, [
      "narration step 2: clip did not start (failed NotSupportedError) in Chrome/147",
      "narration step 3: clip did not start (no play() call) in Chrome/147",
    ]);
  });

  it("fails a narration payload that does not load", () => {
    assert.deepEqual(checkNarrationDecode([{ variant: "b", step: 1, type: "audio/mpeg", ok: true }]), []);
    assert.deepEqual(checkNarrationDecode([{ variant: "b", step: 1, type: "audio/mp4", ok: false, code: 4 }], "UA"), [
      "narration b step 1: corrupt audio/mp4 (error 4) in UA",
    ]);
  });

  it("finds the steps with a clip in pooled and inline voices", () => {
    const pooled = { pool: [{ type: "audio/mpeg", audio: "AA" }], variants: { a: [{ src: 0 }, null, { src: 7 }] } };
    assert.deepEqual(clipSteps(pooled, "a", 3), [true, false, false]);
    const inline = { variants: { a: [{ audio: "AA" }, { audio: "" }] } };
    assert.deepEqual(clipSteps(inline, "a", 3), [true, false, false]);
    assert.deepEqual(clipSteps(null, "a", 2), [false, false]);
  });

  it("fails controls outside the viewport or smaller than 32 x 32", () => {
    const failures = checkControlsInViewport(
      [
        { name: "play", x: 10, y: 800, w: 44, h: 36 },
        { name: "Reset", x: 631, y: 792, w: 34, h: 34 },
        { name: "theme", x: 300, y: 8, w: 66, h: 30 },
      ],
      { width: 393, height: 852 },
    );
    assert.deepEqual(failures, [
      "Reset is outside the viewport (631,792 34x34 in 393x852)",
      "theme is 66x30, under 32x32",
    ]);
  });

  it("fails parts of the player that overlap", () => {
    const failures = checkChromeOverlap([
      { name: "title", x: 10, y: 10, w: 300, h: 30 },
      { name: "telemetry", x: 240, y: 12, w: 140, h: 28 },
      { name: "dock", x: 8, y: 790, w: 377, h: 50 },
    ]);
    assert.deepEqual(failures, ["title overlaps telemetry by 70x28px"]);
  });

  it("holds diagram labels to the 8 px floor and requires at least one", () => {
    assert.deepEqual(checkTextFloor([{ text: "#1", px: 8 }, { text: "slot", px: 11.2 }]), []);
    assert.deepEqual(checkTextFloor([{ text: "archive  drop", px: 6.02 }]), ['"archive drop" at 6.0px (min 8)']);
    assert.deepEqual(checkTextFloor([]), ["no diagram label is rendered"]);
  });

  it("picks the phone hint from the phone view and the orientation", () => {
    assert.equal(expectedPhoneHint(true, "landscape"), "Turn your phone upright for a larger diagram");
    assert.equal(expectedPhoneHint(false, "portrait"), "Made for a larger screen: turn your phone sideways or pinch to zoom");
    assert.equal(expectedPhoneHint(true, "portrait"), "Pinch to zoom, drag to move");
    assert.equal(expectedPhoneHint(false, "landscape"), "Pinch to zoom, drag to move");
    // rp1-home#3595 (M-D1): an upright 3D page fits the model's width, so its hint says so.
    assert.equal(expectedPhoneHint(false, "portrait", "A"), "Pinch to zoom; turn sideways for a larger view");
    assert.equal(expectedPhoneHint(false, "portrait", "C"), "Made for a larger screen: turn your phone sideways or pinch to zoom");
    assert.equal(expectedPhoneHint(false, "landscape", "A"), "Pinch to zoom, drag to move");
  });

  it("fails a variant click that changes the step's own inputs", () => {
    assert.deepEqual(diffParams({ a: 1, b: [1] }, { b: [1], a: 1 }), []);
    assert.deepEqual(diffParams({ a: 1, level: 5 }, { a: 1, level: 8, extra: 0 }), ["extra", "level"]);
    const failures = checkClickKeepsInputs([
      { step: 0, variant: "x", clicked: { level: 5 }, seeked: { level: 5 } },
      { step: 1, variant: "y", clicked: { level: 5, mode: 2 }, seeked: { level: 8, mode: 2 } },
      { step: 2, variant: "y", unclickable: "covered by studio-canvas" },
    ]);
    assert.deepEqual(failures, [
      "step 1 variant y: a click changed the step's inputs (level)",
      "step 2 variant y: the variant button is not clickable (covered by studio-canvas)",
    ]);
  });

  it("reads the last STUDIO_CONFIG in a page", () => {
    const html = `<script>const STUDIO_CONFIG = {"a":1};</script><script>const STUDIO_CONFIG = {"phoneView":true,"voice":{"t":"}{"}};\n(</script>`;
    assert.deepEqual(parseStudioConfigFromHtml(html), { phoneView: true, voice: { t: "}{" } });
  });
});

describe("check-studio — review shots and contact sheets", () => {
  const tiles = (n, theme = "light") =>
    Array.from({ length: n }, (_, i) => ({ file: `t${i}.png`, theme }));

  it("puts 1, 4, 5 and 16 tiles on 2x2 sheets", () => {
    const one = sheetLayout(tiles(1));
    assert.deepEqual(one.map((s) => [s.tiles.length, s.cols, s.rows]), [[1, 1, 1]]);
    const four = sheetLayout(tiles(4));
    assert.deepEqual(four.map((s) => [s.tiles.length, s.cols, s.rows]), [[4, 2, 2]]);
    assert.deepEqual(four[0].tiles.map((t) => t.cell), [0, 1, 2, 3]);
    const five = sheetLayout(tiles(5));
    assert.deepEqual(five.map((s) => [s.tiles.length, s.cols, s.rows]), [[4, 2, 2], [1, 1, 1]]);
    const sixteen = sheetLayout(tiles(16));
    assert.equal(sixteen.length, 4);
    assert.ok(sixteen.every((s) => s.cols * REVIEW_VIEWPORT.width <= 2560 && s.rows * REVIEW_VIEWPORT.height <= 1600));
  });

  it("starts a new sheet at the light-to-dark boundary", () => {
    const sheets = sheetLayout([...tiles(3, "light"), ...tiles(2, "dark")]);
    assert.deepEqual(sheets.map((s) => s.tiles.map((t) => t.theme)), [["light", "light", "light"], ["dark", "dark"]]);
    assert.deepEqual(sheets.map((s) => [s.cols, s.rows]), [[2, 2], [2, 1]]);
  });

  it("puts phone tiles six to a 3x2 sheet", () => {
    const sheets = sheetLayout(tiles(12), { perSheet: 6, cols: 3 });
    assert.deepEqual(sheets.map((s) => [s.tiles.length, s.cols, s.rows]), [[6, 3, 2], [6, 3, 2]]);
  });

  it("plans every step of every variant in light, the first and last step in dark", () => {
    const plan = reviewTilePlan({ stepCount: 6, variantNames: ["busy", "quiet"], phoneView: false });
    const light = plan.desktop.filter((t) => t.theme === "light");
    const dark = plan.desktop.filter((t) => t.theme === "dark");
    assert.equal(light.length, 12);
    assert.deepEqual(dark.map((t) => [t.variant, t.step]), [["busy", 0], ["busy", 5], ["quiet", 0], ["quiet", 5]]);
    assert.deepEqual(light.slice(0, 7).map((t) => [t.variant, t.step]), [
      ["busy", 0], ["busy", 1], ["busy", 2], ["busy", 3], ["busy", 4], ["busy", 5], ["quiet", 0],
    ]);
    assert.equal(plan.phone.length, 0);
    assert.equal(light[7].file, "review/step1-v1-light.png");
    const sheets = sheetLayout(plan.desktop);
    assert.deepEqual(sheets.map((s) => `${s.tiles[0].theme}:${s.tiles.length}`), ["light:4", "light:4", "light:4", "dark:4"]);
  });

  it("counts a page without variants as one variant named default, and one step once in dark", () => {
    const plan = reviewTilePlan({ stepCount: 1, variantNames: [], phoneView: true });
    assert.deepEqual(plan.desktop.map((t) => [t.file, t.variant, t.theme]), [
      ["review/step0-v0-light.png", "default", "light"],
      ["review/step0-v0-dark.png", "default", "dark"],
    ]);
    assert.deepEqual(plan.phone.map((t) => [t.file, t.viewport]), [["review/phone-step0-v0.png", "393x852"]]);
  });

  it("escapes captions in the sheet page", () => {
    const dir = mkdtempSync(join(tmpdir(), "viz-sheet-"));
    try {
      const png = join(dir, "a.png");
      writeFileSync(png, Buffer.from("89504e470d0a1a0a", "hex"));
      const html = sheetHtml({ cols: 1, rows: 1, tiles: [{ path: png, caption: 'step 0 · <img src=x onerror=1> · "q"' }] }, { tileWidth: 1280, tileHeight: 800 });
      assert.match(html, /step 0 · &lt;img src=x onerror=1&gt; · &quot;q&quot;/);
      assert.match(html, /grid-template-columns:repeat\(1,1280px\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


// ---- Page themes: shots named by the scheme they show ------------------------------------------------------------

import { frameShots, pageSchemes, readStudioTheme } from "./lib/studio-config.mjs";
import { themeToggleChecks } from "./check-studio.mjs";

const darkCfg = (steps = 4) => ({
  steps: Array.from({ length: steps }, (_, k) => ({ step: k })),
  theme: { name: "t", label: "T", schemes: ["dark"], defaultScheme: "dark", sha256: "a".repeat(64) },
});

it("a page's schemes: its theme's, or light then dark without one", () => {
  assert.deepEqual(pageSchemes({}), { schemes: ["light", "dark"], defaultScheme: "light" });
  assert.deepEqual(pageSchemes(darkCfg()), { schemes: ["dark"], defaultScheme: "dark" });
  assert.deepEqual(pageSchemes({ theme: { schemes: ["light", "dark"], defaultScheme: "dark" } }), { schemes: ["light", "dark"], defaultScheme: "dark" });
  assert.deepEqual(pageSchemes({ theme: { schemes: ["blue"] } }), { schemes: ["light", "dark"], defaultScheme: "light" });
});

it("the gate's frames are named by the scheme they show", () => {
  const names = (cfg, o) => frameShots(cfg, o).map((s) => `${s.name}:${s.theme}`);
  assert.deepEqual(names(darkCfg()), ["step0-dark.png:dark", "mid-focus.png:dark", "final-step.png:dark"]);
  assert.deepEqual(names({ steps: darkCfg().steps }),
    ["step0-light.png:light", "step0-dark.png:dark", "mid-focus.png:light", "final-step.png:light"]);
  assert.deepEqual(names(darkCfg(2), { allSteps: true }).slice(3), ["step0-dark.png:dark", "step1-dark.png:dark"]);
  assert.ok(!names(darkCfg(), { allSteps: true }).some((n) => n.includes("light")));
  assert.deepEqual(names({ steps: darkCfg(2).steps }, { allSteps: true }).slice(4), ["step0-light.png:light", "step1-light.png:light"]);
  assert.equal(frameShots(darkCfg(), { prefix: "phone-393x852-" })[0].name, "phone-393x852-step0-dark.png");
});

it("a one-scheme page's review tiles are all in its scheme, phone tiles included", () => {
  const plan = reviewTilePlan({ stepCount: 3, variantNames: ["a"], phoneView: true, schemes: ["dark"], defaultScheme: "dark" });
  assert.deepEqual(plan.desktop.map((t) => t.file), ["review/step0-v0-dark.png", "review/step1-v0-dark.png", "review/step2-v0-dark.png"]);
  assert.ok([...plan.desktop, ...plan.phone].every((t) => t.theme === "dark"));
  assert.deepEqual(plan.phone.map((t) => t.file), ["review/phone-step0-v0.png", "review/phone-step1-v0.png", "review/phone-step2-v0.png"]);
  const stock = reviewTilePlan({ stepCount: 3, variantNames: ["a"], phoneView: true });
  assert.deepEqual(stock.desktop.map((t) => `${t.file}:${t.theme}`), ["review/step0-v0-light.png:light", "review/step1-v0-light.png:light",
    "review/step2-v0-light.png:light", "review/step0-v0-dark.png:dark", "review/step2-v0-dark.png:dark"]);
  assert.ok(stock.phone.every((t) => t.theme === "light"));
});

it("readStudioTheme reads a themed page's global, and null without one", () => {
  const g = { schemes: ["dark"], engineC: { light: { bg: "#000000" }, dark: { bg: "#000000" } } };
  const html = `<body>\n<script>globalThis.STUDIO_THEME = ${JSON.stringify(g)};</script>\n<script>\nconst STUDIO_CONFIG = {};\n</script>`;
  assert.deepEqual(readStudioTheme(html), g);
  assert.equal(readStudioTheme("<script>\nconst STUDIO_CONFIG = {};\n</script>"), null);
  assert.equal(readStudioTheme("<script>globalThis.STUDIO_THEME = {bad;</script>\n"), null);
});

it("the toggle check asks a one-scheme page for the other scheme and expects its own", () => {
  assert.deepEqual(themeToggleChecks({}), [["dark", "dark"], ["light", "light"]]);
  assert.deepEqual(themeToggleChecks(darkCfg()), [["dark", "dark"], ["light", "dark"]]);
});


// ---- rp1-home#3595 Task 2: the engine from the CLI, and the 3D settle wait in frames ------------------

describe("check-studio — --engine and --settle-frames", () => {
  it("reads both flags in either form, and defaults the budget to 40 frames", () => {
    assert.equal(DEFAULT_SETTLE_FRAMES, 40);
    const a = parseArgs(["dist/x.html", "--engine", "A", "--settle-frames", "55"]);
    assert.equal(a.engine, "A");
    assert.equal(a.settleFrames, 55);
    const c = parseArgs(["--engine=c", "--settle-frames=7", "dist/x.html"]);
    assert.equal(c.engine, "C");
    assert.equal(c.settleFrames, 7);
    assert.equal(parseArgs(["dist/x.html"]).engine, null);
  });

  it("refuses an unknown engine and a budget that is not a whole number of frames", () => {
    for (const bad of ["B", "3d", "", "AA"]) assert.throws(() => parseEngineArg(bad), /--engine needs A or C/);
    assert.throws(() => parseArgs(["dist/x.html", "--engine"]), /--engine needs A or C/);
    for (const bad of ["0", "-1", "1.5", "1e3", "", " 40", "100001"]) {
      assert.throws(() => parseSettleFrames(bad), /--settle-frames needs a whole number of frames/);
    }
    assert.throws(() => parseArgs(["dist/x.html", "--settle-frames", "--fast"]), /--settle-frames needs a number/);
  });
});

describe("check-studio — the engine contract (rp1-home#3595)", () => {
  const goodA = { mounted: true, engineKind: "A", cameraSettled: false };
  it("passes a page that mounted and agrees, and checks nothing without --engine", () => {
    assert.deepEqual(checkEngineContract(goodA, "A"), []);
    assert.deepEqual(checkEngineContract({ mounted: true, engineKind: "C", cameraSettled: null }, "C"), []);
    assert.deepEqual(checkEngineContract(null, null), []);
  });
  it("fails a page that did not mount, under either engine", () => {
    const [line] = checkEngineContract({ mounted: false, engineKind: "C", cameraSettled: null }, "C");
    assert.match(line, /did not mount its scene/);
    assert.equal(checkEngineContract(null, "A").length, 1);
  });
  it("fails a page whose engine disagrees with the CLI's", () => {
    const fails = checkEngineContract({ mounted: true, engineKind: "C", cameraSettled: null }, "A");
    assert.equal(fails.length, 1);
    assert.match(fails[0], /--engine A, but the page reports engineKind "C"/);
  });
  it("fails an Engine A page without the settle signal, in one line", () => {
    const fails = checkEngineContract({ mounted: true, engineKind: "A", cameraSettled: null }, "A");
    assert.deepEqual(fails.length, 1);
    assert.match(fails[0], /no Engine A settle signal/);
  });
  it("never quotes more than a short slice of a page's own text", () => {
    const [line] = checkEngineContract({ mounted: true, engineKind: "A".repeat(500), cameraSettled: true }, "C");
    assert.ok(line.length < 120, line);
  });
});

/**
 * A page whose Engine A settles after `settleAt` animation frames. evaluate() runs the real
 * browser-side poll in Node with a window and requestAnimationFrame of its own.
 */
function fakeEngineAPage(settleAt, { framesPerChunk = Infinity } = {}) {
  let frame = 0;
  let chunkFrames = 0;
  return {
    async evaluate(fn, arg) {
      const saved = { window: globalThis.window, raf: globalThis.requestAnimationFrame };
      chunkFrames = 0;
      globalThis.window = { __studio: { diagnostics: () => ({ cameraSettled: frame >= settleAt }) } };
      globalThis.requestAnimationFrame = (cb) => {
        if (chunkFrames >= framesPerChunk) return 0; // this chunk stops drawing
        chunkFrames += 1;
        setImmediate(() => {
          frame += 1;
          cb();
        });
        return 1;
      };
      try {
        // As page.evaluate does: the function is rebuilt from its source in global scope, so a reference to this
        // module's scope fails here as it fails in the browser (rp1-home#3595 Task 5's third run).
        const inPage = (0, eval)(`(${fn.toString()})`);
        return await (Number.isFinite(framesPerChunk) ? Promise.race([inPage(arg), stalled(arg)]) : inPage(arg));
      } finally {
        globalThis.window = saved.window;
        globalThis.requestAnimationFrame = saved.raf;
      }
    },
    get frame() {
      return frame;
    },
  };
}
// A chunk on a page that stops drawing ends by its wall limit; the fake ends it at once.
const stalled = ({ wallMs }) => new Promise((r) => setTimeout(() => r({ settled: false, frames: 0, elapsedMs: wallMs }), 200));

describe("check-studio — the 3D settle wait counts frames (rp1-home#3595)", () => {
  it("passes when the camera settles within the budget, and reports the frames it waited", async () => {
    const page = fakeEngineAPage(12);
    const wait = await waitStageSettled(page, "A", 40);
    assert.equal(wait.settled, true);
    assert.equal(wait.frames, 12);
  });

  it("fails, after exactly the budget, when the camera needs more frames", async () => {
    const page = fakeEngineAPage(12);
    const wait = await waitStageSettled(page, "A", 8);
    assert.equal(wait.settled, false);
    assert.equal(wait.frames, 8);
  });

  it("keeps counting frames across wall-time chunks, so a slow page is never failed by the clock", async () => {
    // Each evaluate() ends after its wall limit; a 1 ms limit forces many chunks.
    const page = fakeEngineAPage(20);
    const wait = await waitStageSettled(page, "A", 40, 1);
    assert.equal(wait.settled, true);
    assert.equal(wait.frames, 20);
  });

  it("ends the wait when the page draws no frame in a whole chunk", async () => {
    const page = fakeEngineAPage(50, { framesPerChunk: 0 });
    const wait = await waitStageSettled(page, "A", 40, 5);
    assert.equal(wait.settled, false);
    assert.equal(wait.frames, 0);
  });

  it("polls the real browser-side function: settled on the first look needs no frame", async () => {
    const saved = { window: globalThis.window };
    globalThis.window = { __studio: { diagnostics: () => ({ cameraSettled: true }) } };
    try {
      const r = await (0, eval)(`(${pollEngineASettled.toString()})`)({ max: 40, wallMs: 1000 });
      assert.deepEqual([r.settled, r.frames], [true, 0]);
    } finally {
      globalThis.window = saved.window;
    }
  });

  it("the browser-side poll ends on the wall clock when no frame ever comes", async () => {
    // rp1-home#3595 Task 5: a starved renderer drew no frame, and the poll ran into Puppeteer's protocol timeout.
    const saved = { window: globalThis.window, raf: globalThis.requestAnimationFrame };
    globalThis.window = { __studio: { diagnostics: () => ({ cameraSettled: false }) } };
    globalThis.requestAnimationFrame = () => 0;   // the frame never comes
    try {
      const t0 = performance.now();
      const r = await (0, eval)(`(${pollEngineASettled.toString()})`)({ max: 40, wallMs: 10, stallMs: 50 });
      assert.deepEqual([r.settled, r.frames], [false, 0]);
      assert.ok(performance.now() - t0 < 1000);
    } finally {
      globalThis.window = saved.window;
      globalThis.requestAnimationFrame = saved.raf;
    }
  });

  it("records each viewport's waits, frames, frame rate and timeouts", () => {
    const stats = newSettleStats();
    addSettle(stats, { settled: true, frames: 12, ms: 6000 });
    addSettle(stats, { settled: false, frames: 40, ms: 20000 });
    assert.deepEqual(stats, { waits: 2, frames: 52, ms: 26000, timeouts: 1 });
    assert.equal(settleNote("393x852", stats), "settle 393x852: 2 waits, 52 frames in 26.0 s (2.00 fps), 1 timeouts");
  });
});


// ---- rp1-home#3595 Task 4: 3D callouts at phone sizes, and 3D phone tiles ---------------------------

describe("check-studio — Engine A phone checks and tiles (rp1-home#3595)", () => {
  it("plans 3D phone tiles without a phone view: every step of the first variant, each other's last step", () => {
    const plan = reviewTilePlan({ stepCount: 3, variantNames: ["a", "b"], phoneView: false, schemes: ["dark"], defaultScheme: "dark", engine: "A" });
    assert.deepEqual(
      plan.phone.map((t) => `${t.viewport}|${t.theme}|${t.variant}|${t.step}`),
      ["393x852|dark|a|0", "393x852|dark|a|1", "393x852|dark|a|2", "393x852|dark|b|2"],
    );
  });

  it("plans no phone tiles for a 2D page without a phone view, and keeps the phone-view plan as it was", () => {
    assert.deepEqual(reviewTilePlan({ stepCount: 3, variantNames: ["a"], phoneView: false, engine: "C" }).phone, []);
    assert.deepEqual(reviewTilePlan({ stepCount: 3, variantNames: ["a"], phoneView: false }).phone, []);
    const pv = reviewTilePlan({ stepCount: 2, variantNames: ["a", "b"], phoneView: true });
    assert.equal(pv.phone.length, 4);
  });

  it("matches the review side's expected tiles for a 3D lesson", async () => {
    const { expectedReviewTiles } = await import("./studio-review.mjs");
    const cfg = {
      steps: [{}, {}, {}],
      variants: [{ name: "a" }, { name: "b" }],
      theme: null,
    };
    const plan = reviewTilePlan({ stepCount: 3, variantNames: ["a", "b"], phoneView: false, engine: "A" });
    const planned = [...plan.desktop, ...plan.phone].map((t) => `${t.viewport}|${t.theme}|${t.variant}|${t.step}`).sort();
    assert.deepEqual(planned, [...expectedReviewTiles(cfg, "A")].sort());
  });

  it("fails a 3D callout outside the upright phone viewport", () => {
    const fails = auditStepMeta(
      {
        step: 3,
        rawCalloutCount: 2,
        callouts: [{ target: "fan", label: "Fan" }, { target: "core", label: "Core" }],
        visibleCallouts: [
          { target: "fan", label: "Fan", x: 40, y: 200, w: 80, h: 24 },
          { target: "core", label: "Core", x: 360, y: 300, w: 80, h: 24 },
        ],
        telemetry: [],
      },
      { engine: "A", viewport: { width: 393, height: 852 } },
    );
    assert.ok(fails.some((f) => /callout "Core" out of viewport/.test(f)), fails.join("\n"));
  });

  it("publishes the token the CLI reads as text", async () => {
    const mod = await import("./check-studio.mjs");
    assert.equal(mod.ENGINE_A_PHONE_CHECKS, true);
  });
});

// rp1-home#3595 Task 5: the gate's frame budget was once a parameter named settleFrames inside auditViewport and
// captureReviewShots, which also call the settleFrames(page, n) helper, so every real 3D gate run threw "settleFrames
// is not a function". No function that calls the helper may bind the name.
describe("the settleFrames helper is never shadowed", () => {
  it("no function that calls settleFrames(page, n) binds settleFrames", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("./check-studio.mjs", import.meta.url), "utf8");
    const starts = [...src.matchAll(/^(?:export )?(?:async )?function (\w+)/gm)].map((m) => ({ name: m[1], at: m.index }));
    const binds = /(?:\b(?:let|const|var)\s+settleFrames\b|[{,]\s*settleFrames\s*(?:=|,|\}))/;
    const offenders = starts.flatMap((f, i) => {
      const body = src.slice(f.at, i + 1 < starts.length ? starts[i + 1].at : src.length);
      return /\bsettleFrames\(page\b/.test(body) && binds.test(body) ? [f.name] : [];
    });
    assert.deepEqual(offenders, []);
  });
});
