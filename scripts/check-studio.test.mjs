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
} from "./check-studio.mjs";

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

  it("parses --shots, --fast, and --all-steps flags cleanly", () => {
    const args = parseArgs(["dist/demo.html", "--shots", "/tmp/shots", "--fast", "--all-steps"]);
    assert.deepEqual(args, {
      file: "dist/demo.html",
      shotsDir: "/tmp/shots",
      fast: true,
      allSteps: true,
      navTimeoutMs: 20000,
    });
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
