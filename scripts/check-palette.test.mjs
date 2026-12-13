// check-palette's pure parts. No browser: the browser cases run as `pnpm check:palette` (--self-check).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ALPHA_TOLERANCE, allowedSet, builtinAllowed, exitFor, fitProblems, judge, parseColour } from "./check-palette.mjs";
import { builtinTheme } from "../src/studio/theme.mjs";

const SAMPLE = join(dirname(fileURLToPath(import.meta.url)), "../test/fixtures/themes/sample/theme.json");

describe("check-palette: colours", () => {
  it("parses hex, rgb and rgba, and nothing else", () => {
    assert.deepEqual(parseColour("#ff00ff"), { r: 255, g: 0, b: 255, a: 1 });
    assert.deepEqual(parseColour("rgb(1, 2, 3)"), { r: 1, g: 2, b: 3, a: 1 });
    assert.deepEqual(parseColour("rgba(1, 2, 3, 0.5)"), { r: 1, g: 2, b: 3, a: 0.5 });
    for (const v of ["none", "transparent", "url(#g)", "", null, "red"]) assert.equal(parseColour(v), null);
  });

  it("reads the allowed set from the theme file, for its scheme, without the flood-only shadow colour", () => {
    const allowed = allowedSet(SAMPLE, "light");
    const keys = allowed.map((a) => a.key);
    assert.ok(keys.includes("player.light.accent"));
    assert.ok(keys.includes("engineC.light.accents.orange"));
    assert.ok(keys.includes("engineC.light.bg"), "the canvas comes from engineC.bg");
    assert.ok(!keys.some((k) => k.endsWith("shadowColor")));
    assert.ok(!keys.some((k) => k.endsWith("shadowOpacity")));
    assert.throws(() => allowedSet(SAMPLE, "dark"), /no dark scheme/);
  });

  it("names a colour outside the set", () => {
    const allowed = allowedSet(SAMPLE, "light");
    const out = judge([
      { value: "rgb(255, 0, 255)", tag: "circle", cls: "", prop: "fill" },
      { value: "rgb(46, 139, 87)", tag: "rect", cls: "ec-node", prop: "stroke" },
    ], allowed);
    assert.equal(out.length, 1);
    assert.equal(out[0].rgb, "255,0,255");
  });

  it("flags black on a light theme with no black in it", () => {
    const out = judge([{ value: "rgb(0, 0, 0)", tag: "text", cls: "", prop: "fill" }], allowedSet(SAMPLE, "light"));
    assert.equal(out[0].rgb, "0,0,0");
  });

  it("compares alpha within the tolerance, so black at the wrong alpha is outside a dark theme", () => {
    const dark = allowedSet(builtinTheme("dark"), "dark"); // wellInsetLine rgba(0, 0, 0, 0.45); shadowColor #000000
    const at = (a) => judge([{ value: `rgba(0, 0, 0, ${a})`, tag: "path", cls: "", prop: "stroke" }], dark).length;
    assert.equal(at(0.45), 0);
    assert.equal(at(0.45 + ALPHA_TOLERANCE), 0);
    assert.equal(at(0.5), 1);
    assert.equal(judge([{ value: "rgb(0, 0, 0)", tag: "rect", cls: "", prop: "fill" }], dark).length, 1, "the flood-only shadow colour does not whitelist black");
  });

  it("skips a line's fill (lines only stroke) and a transparent colour", () => {
    const allowed = allowedSet(SAMPLE, "light");
    assert.deepEqual(judge([{ value: "rgb(0, 0, 0)", tag: "line", cls: "", prop: "fill" }], allowed), []);
    assert.equal(judge([{ value: "rgb(0, 0, 0)", tag: "line", cls: "", prop: "stroke" }], allowed).length, 1);
    assert.deepEqual(judge([{ value: "rgba(0, 0, 0, 0)", tag: "div", cls: "", prop: "background-color" }], allowed), []);
  });

  it("reports a colour it cannot read as outside, never skips it", () => {
    const out = judge([{ value: "oklch(0.7 0.2 30)", tag: "rect", cls: "", prop: "fill" },
      { value: "url(#grad)", tag: "rect", cls: "", prop: "fill" }, { value: "none", tag: "path", cls: "", prop: "fill" }],
    allowedSet(SAMPLE, "light"));
    assert.deepEqual(out.map((o) => o.rgb), ["unreadable colour oklch(0.7 0.2 30)"]);
  });

  it("builds the --builtin set from the page's engine palette and custom properties", () => {
    const allowed = builtinAllowed({ bg: "#111111", shadowColor: "#000000", accents: { orange: "#ff8800" } },
      { "--ink": "rgba(1, 2, 3, 0.5)", "--shadow-soft": "0 2px 10px rgba(0, 0, 0, 0.1)", "--sans": "x" });
    assert.deepEqual(allowed.map((a) => a.key).sort(), ["--ink", "engine.accents.orange", "engine.bg"]);
  });
});

describe("check-palette: fit and exit status", () => {
  it("flags a label wider than its background less the slack", () => {
    const bad = fitProblems([
      { id: "a:badge", text: "LIVE", textWidth: 30, rectWidth: 38 },
      { id: "b:badge", text: "OVERFLOWING", textWidth: 37, rectWidth: 38 },
    ]);
    assert.deepEqual(bad.map((p) => p.id), ["b:badge"]);
  });

  it("fails only a themed page", () => {
    const clean = { themed: true, outside: 0, font: true, fit: 0, pageErrors: 0 };
    assert.equal(exitFor(clean), 0);
    assert.equal(exitFor({ ...clean, outside: 1 }), 1);
    assert.equal(exitFor({ ...clean, font: false }), 1);
    assert.equal(exitFor({ ...clean, fit: 2 }), 1);
    assert.equal(exitFor({ ...clean, themed: false, outside: 3, font: false }), 0);
  });
});
