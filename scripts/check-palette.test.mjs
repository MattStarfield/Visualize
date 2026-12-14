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


// ---- rp1-home#3595 Task 10b: the 3D drawing's scene colours against the theme (ER-D1: fail closed) ----------

describe("check-palette — the 3D scene-colour check (rp1-home#3595)", async () => {
  const { judgeSceneColours, engineAAllowed, engineAAllowedFromPalette, parsePaletteArgs } = await import("./check-palette.mjs");
  const { ENGINE_A_BUILTIN, liftTowardWhite } = await import("../src/studio/engine-a-palette.mjs");
  const themeWith = (shared = {}, light = {}) => ({
    schemes: ["light"],
    engineA: { shared: { ...ENGINE_A_BUILTIN.shared, ...shared }, light: { ...ENGINE_A_BUILTIN.light, ...light } },
  });
  const allowed = engineAAllowed(themeWith(), "light");
  const rec = (role, base, extra = {}) => ({ role, base, live: base, where: "fan", ...extra });
  const good = () => ({
    records: [
      rec("tone clayLight", "#f1f0ea"),
      rec("accent cobalt", "#2563eb"),
      rec("keyLight", "#fff6ea"),
      rec("background", "#f6f5f0"),
      rec("neutral", "#ffffff"),
      rec("ribbon motes", "#e05a1e", { rule: { name: "mix", from: ["#e05a1e", "#2563eb", "#0d9488"] } }),
      rec("meniscus", liftTowardWhite("#0d9488", 0.45), { rule: { name: "lift", from: ["#0d9488"], amount: 0.45 } }),
      { role: "tone clayLight glow", base: "#2563eb", live: "#2563eb", where: "fan", glow: true },
    ],
    problems: [],
  });

  it("passes a registry whose every colour is in the theme", () => {
    const r = judgeSceneColours(good(), allowed);
    assert.deepEqual(r.failures, []);
    assert.equal(r.count, 8);
  });

  it("fails a seeded #ff00ff, naming it and its role", () => {
    const report = good();
    report.records.push(rec("lesson colour", "#ff00ff"));
    const [f] = judgeSceneColours(report, allowed).failures;
    assert.match(f, /lesson colour at fan: #ff00ff is not in the theme/);
  });

  it("fails every colour source the registry cannot place, each named", () => {
    for (const problem of [
      "a material the engine did not register (scene_raw, MeshStandardMaterial)",
      "a shader the engine did not write (plasma)",
      "a shader colour the engine did not register (plasma, uGlow)",
      "a texture map (decal)",
      "vertex colours (hull)",
      "instance colours the engine did not register (stars)",
      "fog",
      "a sprite (label)",
      "a background that is not a colour",
    ]) {
      const report = good();
      report.problems.push(problem);
      const failures = judgeSceneColours(report, allowed).failures;
      assert.equal(failures.length, 1, problem);
      assert.ok(failures[0].includes(problem.slice(0, 20)), failures[0]);
    }
  });

  it("judges a glow in its material's derived colour by the derivation's rule", () => {
    const lifted = liftTowardWhite("#0d9488", 0.45);
    const glow = { role: "meniscus glow", base: lifted, live: lifted, where: "meniscus", glow: true, rule: { name: "lift", from: ["#0d9488"], amount: 0.45 } };
    assert.deepEqual(judgeSceneColours({ records: [glow], problems: [] }, allowed).failures, []);
    const off = { ...glow, rule: { name: "lift", from: ["#ff00ff"], amount: 0.45 } };
    assert.match(judgeSceneColours({ records: [off], problems: [] }, allowed).failures[0], /derived from #ff00ff, which is not in the theme/);
    const bare = { ...glow, rule: undefined };
    assert.match(judgeSceneColours({ records: [bare], problems: [] }, allowed).failures[0], /glow #[0-9a-f]{6} is not in the theme/);
  });

  it("fails closed on an empty registry and on no report at all", () => {
    assert.match(judgeSceneColours({ records: [], problems: [] }, allowed).failures[0], /registry is empty/);
    for (const none of [null, undefined, {}, { records: null, problems: [] }]) {
      assert.match(judgeSceneColours(none, allowed).failures[0], /published no scene colours/);
    }
  });

  it("fails a tag that disagrees with what is drawn, and a derived colour off its rule", () => {
    const report = good();
    report.records[0].live = "#000000";
    report.records[6].live = "#0d9488";
    const failures = judgeSceneColours(report, allowed).failures;
    assert.ok(failures.some((f) => /registered #f1f0ea but draws #000000/.test(f)), failures.join("\n"));
    assert.ok(failures.some((f) => /meniscus at fan: draws #0d9488, not its rule's/.test(f)), failures.join("\n"));
  });

  it("allows white only as the neutral multiplier, black only as no glow, and a mix only of theme colours", () => {
    const report = good();
    // White is a theme colour here (the ribbon highlight), so only a "neutral" record that is not white fails.
    report.records.push(rec("neutral", "#eeeeee"));
    report.records.push({ role: "gas glow", base: "#000000", live: "#000000", where: "core", glow: true });
    report.records.push(rec("sparks", "#fff1c2", { rule: { name: "mix", from: ["#fff1c2", "#123456"] } }));
    const failures = judgeSceneColours(report, allowed).failures;
    assert.ok(failures.some((f) => /neutral at fan: #eeeeee is not the neutral white/.test(f)));
    assert.ok(failures.some((f) => /sparks at fan: mixes #123456/.test(f)));
    assert.equal(failures.length, 2, failures.join("\n"));
  });

  it("reads the allowed set from the theme file, never from a wider page palette", () => {
    const pageSays = { shared: { ...ENGINE_A_BUILTIN.shared, cobalt: "#ff00ff" }, light: ENGINE_A_BUILTIN.light };
    assert.ok(engineAAllowedFromPalette(pageSays, "light").has("#ff00ff"));
    const report = good();
    report.records.push(rec("accent cobalt", "#ff00ff"));
    assert.ok(judgeSceneColours(report, allowed).failures.some((f) => /#ff00ff is not in the theme/.test(f)));
  });

  it("refuses a theme without engineA, and keeps page text short and printable", () => {
    assert.throws(() => engineAAllowed({ schemes: ["light"] }, "light"), /no engineA group/);
    const report = good();
    report.problems.push(`a sprite (${"x".repeat(300)}\nnext line; rm -rf)`);
    const failure = judgeSceneColours(report, allowed).failures.at(-1);
    assert.ok(failure.length < 120 && !failure.includes("\n") && !failure.includes(";"), failure);
  });

  it("publishes the token the CLI reads as text", async () => {
    assert.equal((await import("./check-palette.mjs")).ENGINE_A_SCENE_COLOURS, true);
  });

  it("parses the CLI's flags, and refuses a page with both or neither of --theme and --builtin", () => {
    const a = parsePaletteArgs(["p.html", "--theme", "t.json", "--engine", "A", "--nav-timeout", "120000", "--settle-frames", "40"]);
    assert.deepEqual([a.pagePath, a.themeFile, a.engine, a.navTimeoutMs, a.settleFrames], ["p.html", "t.json", "A", 120000, 40]);
    assert.equal(parsePaletteArgs(["p.html", "--builtin"]).builtin, true);
    assert.throws(() => parsePaletteArgs(["p.html"]), /exactly one of --theme or --builtin/);
    assert.throws(() => parsePaletteArgs(["p.html", "--builtin", "--theme", "t.json"]), /exactly one/);
    assert.throws(() => parsePaletteArgs(["p.html", "--builtin", "--engine", "B"]), /--engine needs A or C/);
  });
});
