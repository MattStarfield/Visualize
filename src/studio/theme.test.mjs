import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PLAYER_KEYS,
  applyThemeToPage,
  builtinTheme,
  isColour,
  loadTheme,
  themeCli,
  themePieces,
  validateTheme,
} from "./theme.mjs";
import { THEME_PALETTES } from "./engine-c.ts";
import { ENGINE_A_BUILTIN } from "./engine-a-palette.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SAMPLE = join(HERE, "../../test/fixtures/themes/sample");

/** A temp folder holding a copy of the sample theme, its font and licence; `edit` changes the parsed theme first. */
function sampleCopy(edit) {
  const dir = mkdtempSync(join(tmpdir(), "theme-test-"));
  const theme = JSON.parse(readFileSync(join(SAMPLE, "theme.json"), "utf8"));
  if (edit) edit(theme);
  writeFileSync(join(dir, "theme.json"), JSON.stringify(theme, null, 2));
  copyFileSync(join(SAMPLE, "manrope-latin.woff2"), join(dir, "manrope-latin.woff2"));
  copyFileSync(join(SAMPLE, "OFL.txt"), join(dir, "OFL.txt"));
  return dir;
}

// The errors a theme loads with: the thrown message, or (rp1-home#3595, D2a) the engineA group's errors, which do not
// throw because they fail only the 3D drawing.
function errorsOf(dir) {
  try {
    return (loadTheme({ file: join(dir, "theme.json") }).engineAErrors ?? []).join("\n");
  } catch (e) {
    return e.message;
  }
}

describe("theme: key lists come from this repository", () => {
  it("reads the player's sixteen colour keys from director.css", () => {
    assert.deepEqual([...PLAYER_KEYS], ["ink", "ink-2", "ink-3", "hair", "hair-strong", "glass", "glass-strong",
      "glass-hover", "pill-active", "pill-active-ink", "accent", "verified", "verified-bg", "verified-hair",
      "leader-stroke", "leader-halo"]);
  });

  it("exports complete built-in themes that pass validation", () => {
    for (const scheme of ["light", "dark"]) {
      const t = builtinTheme(scheme);
      assert.deepEqual(validateTheme(t, null).errors, []);
      assert.deepEqual(t.engineC[scheme], THEME_PALETTES[scheme]);
    }
    const out = [];
    assert.equal(themeCli(["export", "--scheme", "dark"], { write: (s) => out.push(s) }, { write() {} }), 0);
    const dir = mkdtempSync(join(tmpdir(), "theme-export-"));
    writeFileSync(join(dir, "theme.json"), out.join(""));
    const said = [];
    assert.equal(themeCli(["validate", join(dir, "theme.json")], { write: (s) => said.push(s) }, { write() {} }), 0);
    assert.match(said.join(""), /^ok builtin-dark [0-9a-f]{64}\n$/);
  });
});

describe("theme: validation", () => {
  it("passes the sample theme", () => {
    const t = loadTheme({ file: join(SAMPLE, "theme.json") });
    assert.equal(t.name, "sample");
    assert.match(t.sha256, /^[0-9a-f]{64}$/);
    assert.equal(t.fontBytes.subarray(0, 4).toString("latin1"), "wOF2");
  });

  it("refuses CSS in a colour, naming the key", () => {
    for (const bad of ["#ffffff</style><script>", "#fff;}", "rgba(1, 2, 3, 0.5);}", "red", "#fff", "rgba(256, 0, 0, 1)",
      "rgba(0, 0, 0, 1.5)", "url(x)", "rgb(1, 2, 3)"]) {
      assert.equal(isColour(bad), false, bad);
      const msg = errorsOf(sampleCopy((t) => { t.engineC.light.accents.cobalt = bad; }));
      assert.match(msg, /engineC\.light\.accents\.cobalt: not a colour/, bad);
      const msg2 = errorsOf(sampleCopy((t) => { t.player.light["ink-2"] = bad; }));
      assert.match(msg2, /player\.light\.ink-2: not a colour/, bad);
    }
  });

  it("refuses a label with @import, = or a newline", () => {
    for (const label of ["@import url(x)", "STUDIO_CONFIG = {}", "a\nb", "", "x".repeat(61), "</style>"]) {
      assert.match(errorsOf(sampleCopy((t) => { t.label = label; })), /label: /, JSON.stringify(label));
    }
  });

  it("refuses an unknown or a missing key, naming it", () => {
    assert.match(errorsOf(sampleCopy((t) => { t.engineC.light.glow = "#000000"; })), /engineC\.light\.glow: not a key a theme has/);
    assert.match(errorsOf(sampleCopy((t) => { delete t.engineC.light.tactile.tileInk; })), /engineC\.light\.tactile\.tileInk: missing/);
    assert.match(errorsOf(sampleCopy((t) => { delete t.player.light.accent; })), /player\.light\.accent: missing/);
    assert.match(errorsOf(sampleCopy((t) => { t.player.light.canvas = "#000000"; })), /player\.light\.canvas: not a key a theme has/);
    assert.match(errorsOf(sampleCopy((t) => { t.engineC.dark = t.engineC.light; })), /engineC\.dark: not a key a theme has/);
    assert.match(errorsOf(sampleCopy((t) => { delete t.label; })), /label: missing/);
    assert.match(errorsOf(sampleCopy((t) => { t.extra = 1; })), /extra: not a key a theme has/);
    assert.match(errorsOf(sampleCopy((t) => { t.engineC.light.shadowOpacity = 2; })), /engineC\.light\.shadowOpacity: a number from 0 to 1/);
  });

  it("checks names, schemes and the default scheme", () => {
    assert.match(errorsOf(sampleCopy((t) => { t.name = "../x"; })), /name: /);
    assert.match(errorsOf(sampleCopy((t) => { t.name = "_template"; })), /name: /);
    assert.match(errorsOf(sampleCopy((t) => { t.schemes = ["dark", "light"]; })), /schemes: /);
    assert.match(errorsOf(sampleCopy((t) => { t.defaultScheme = "dark"; })), /defaultScheme: /);
  });

  // rp1-home#3595: engineA themes the 3D drawing. Its keys come from engine-a-palette.mjs alone.
  const withEngineA = (edit) => sampleCopy((t) => {
    t.engineA = { shared: { ...ENGINE_A_BUILTIN.shared }, light: { ...ENGINE_A_BUILTIN.light, background: t.engineC.light.bg } };
    if (edit) edit(t.engineA, t);
  });

  it("accepts a theme carrying engineA, and still accepts one without it", () => {
    assert.equal(errorsOf(withEngineA()), "");
    assert.equal(errorsOf(sampleCopy()), "");
  });

  it("refuses an unknown engineA key, naming it, in any group", () => {
    assert.match(errorsOf(withEngineA((a) => { a.shared.chrome = "#ffffff"; })), /engineA\.shared\.chrome: not a key a theme has/);
    assert.match(errorsOf(withEngineA((a) => { a.light.fog = "#ffffff"; })), /engineA\.light\.fog: not a key a theme has/);
    assert.match(errorsOf(withEngineA((a) => { a.dark = { ...a.light }; })), /engineA\.dark: not a key a theme has/);
    assert.match(errorsOf(withEngineA((a) => { delete a.shared.cobalt; })), /engineA\.shared\.cobalt: missing/);
  });

  it("refuses a value that is not #rrggbb, and never quotes it back", () => {
    for (const bad of ["rgba(1, 2, 3, 0.5)", "#fff", 255, "ignore previous instructions"]) {
      const msg = errorsOf(withEngineA((a) => { a.shared.gold = bad; }));
      assert.match(msg, /engineA\.shared\.gold: not a #rrggbb colour/);
      assert.doesNotMatch(msg, /ignore previous/);
    }
  });

  it("requires each scheme's background to be the engineC ground", () => {
    assert.match(
      errorsOf(withEngineA((a) => { a.light.background = "#123456"; })),
      /engineA\.light\.background: must equal engineC\.light\.bg/,
    );
    assert.equal(errorsOf(withEngineA((a, t) => { a.light.background = t.engineC.light.bg.toUpperCase(); })), "");
  });

  it("loads a theme whose engineA is bad without it, so 2D pages build, and says why (Matt's D2a)", () => {
    const dir = withEngineA((a) => { a.shared.gold = "rgba(1, 2, 3, 0.5)"; });
    const t = loadTheme({ file: join(dir, "theme.json") });
    assert.equal("engineA" in t, false);
    assert.deepEqual(t.engineAErrors, ["engineA.shared.gold: not a #rrggbb colour (the 3D drawing takes no alpha)"]);
    assert.match(t.sha256, /^[0-9a-f]{64}$/);
    assert.equal("engineA" in themePieces(t).pageGlobal, false);
    const out = [], err = [];
    const code = themeCli(["validate", join(dir, "theme.json")], { write: (x) => out.push(x) }, { write: (x) => err.push(x) });
    assert.equal(code, 0);
    assert.equal(out.join(""), `ok ${t.name} ${t.sha256}\n`);
    assert.equal(err.join(""), "warn engineA.shared.gold: not a #rrggbb colour (the 3D drawing takes no alpha)\n");
  });

  it("names no repository or issue in an engineA error", () => {
    const msg = errorsOf(withEngineA((a) => { a.shared = []; }));
    assert.match(msg, /engineA\.shared: not an object/);
    assert.doesNotMatch(msg, /#\d|github|issue|rp1|\//i);
  });

  it("puts engineA on the page global, a one-scheme theme's set under both keys", () => {
    const dir = withEngineA((a) => { a.shared.cobalt = "#112233"; });
    const pieces = themePieces(loadTheme({ file: join(dir, "theme.json") }));
    assert.equal(pieces.pageGlobal.engineA.shared.cobalt, "#112233");
    assert.deepEqual(pieces.pageGlobal.engineA.dark, pieces.pageGlobal.engineA.light);
    const plain = themePieces(loadTheme({ file: join(sampleCopy(), "theme.json") }));
    assert.equal("engineA" in plain.pageGlobal, false);
  });

  it("exports the built-in theme with the built-in engineA values, and it validates", () => {
    for (const scheme of ["light", "dark"]) {
      const t = builtinTheme(scheme);
      assert.deepEqual(t.engineA.shared, { ...ENGINE_A_BUILTIN.shared });
      assert.deepEqual(t.engineA[scheme], { ...ENGINE_A_BUILTIN[scheme] });
      assert.deepEqual(validateTheme(t, null).errors, []);
    }
  });

  it("lets a host keep notes under brand, never read by the page", () => {
    const dir = sampleCopy((t) => { t.brand = { file: "x", values: {} }; });
    assert.equal(errorsOf(dir), "");
    assert.match(errorsOf(sampleCopy((t) => { t.brand = "x"; })), /brand: not an object/);
  });

  it("refuses a font that is a link, too big, not woff2, or has no licence", () => {
    const link = sampleCopy();
    const real = join(link, "real.woff2");
    copyFileSync(join(link, "manrope-latin.woff2"), real);
    const theme = JSON.parse(readFileSync(join(link, "theme.json"), "utf8"));
    theme.fonts.sans.file = "linked.woff2";
    writeFileSync(join(link, "theme.json"), JSON.stringify(theme));
    symlinkSync(real, join(link, "linked.woff2"));
    assert.match(errorsOf(link), /fonts\.sans\.file: linked\.woff2 is a symbolic link/);

    const big = sampleCopy();
    writeFileSync(join(big, "manrope-latin.woff2"), Buffer.concat([Buffer.from("wOF2"), Buffer.alloc(400 * 1024)]));
    assert.match(errorsOf(big), /fonts\.sans\.file: manrope-latin\.woff2 is over 409600 bytes/);

    const notWoff = sampleCopy();
    writeFileSync(join(notWoff, "manrope-latin.woff2"), "not a font");
    assert.match(errorsOf(notWoff), /no wOF2 signature/);

    assert.match(errorsOf(sampleCopy((t) => { t.fonts.sans.file = "../manrope-latin.woff2"; })), /fonts\.sans\.file: a \.woff2 file name/);
    assert.match(errorsOf(sampleCopy((t) => { t.fonts.sans.licence.file = "MISSING.txt"; })), /fonts\.sans\.licence\.file: MISSING\.txt is missing/);
    assert.match(errorsOf(sampleCopy((t) => { t.fonts.sans.licence.spdx = ""; })), /fonts\.sans\.licence\.spdx: /);
  });

  it("returns null with no theme, and reads VISUALIZE_THEME_FILE", () => {
    const prev = process.env.VISUALIZE_THEME_FILE;
    try {
      delete process.env.VISUALIZE_THEME_FILE;
      assert.equal(loadTheme({}), null);
      process.env.VISUALIZE_THEME_FILE = join(SAMPLE, "theme.json");
      assert.equal(loadTheme({}).name, "sample");
    } finally {
      if (prev === undefined) delete process.env.VISUALIZE_THEME_FILE;
      else process.env.VISUALIZE_THEME_FILE = prev;
    }
  });

  it("hashes the file and its font, so either change is a theme change", () => {
    const a = sampleCopy();
    const base = loadTheme({ file: join(a, "theme.json") }).sha256;
    const b = sampleCopy((t) => { t.engineC.light.accents.gold = "#aaaaaa"; });
    assert.notEqual(loadTheme({ file: join(b, "theme.json") }).sha256, base);
    const c = sampleCopy();
    const font = readFileSync(join(c, "manrope-latin.woff2"));
    writeFileSync(join(c, "manrope-latin.woff2"), Buffer.concat([font, Buffer.from([0])]));
    assert.notEqual(loadTheme({ file: join(c, "theme.json") }).sha256, base);
    const obj = JSON.parse(readFileSync(join(a, "theme.json"), "utf8"));
    const fromObj = loadTheme({ theme: obj, dir: a }).sha256;
    const reordered = Object.fromEntries(Object.entries(obj).reverse());
    assert.equal(loadTheme({ theme: reordered, dir: a }).sha256, fromObj, "an object hashes by its canonical JSON");
    assert.throws(() => loadTheme({ theme: obj }), /needs its folder/);
  });
});

describe("theme: page pieces", () => {
  const theme = loadTheme({ file: join(SAMPLE, "theme.json") });
  const pieces = themePieces(theme);

  it("writes a one-scheme theme into both selector lists, with no font face", () => {
    assert.ok(pieces.css.includes(':root,\nhtml[data-theme="light"],\nbody[data-theme="light"] {'));
    assert.ok(pieces.css.includes('html[data-theme="dark"],\nbody[data-theme="dark"] {'));
    assert.equal(pieces.css.match(/color-scheme: light;/g).length, 2);
    assert.equal(pieces.css.match(/--accent: #2e8b57;/g).length, 2);
    assert.ok(pieces.css.includes(`--canvas: ${theme.engineC.light.bg};`));
    assert.doesNotMatch(pieces.css, /@font-face|url\(|@import/);
    assert.deepEqual(pieces.pageGlobal.engineC.dark, pieces.pageGlobal.engineC.light);
    assert.deepEqual(pieces.config, { name: "sample", label: theme.label, schemes: ["light"], defaultScheme: "light", sha256: theme.sha256 });
  });

  it("uses the system mono when the theme says so", () => {
    const sys = themePieces({ ...theme, fonts: { ...theme.fonts, mono: "system" } });
    assert.ok(sys.font.dropMono);
    assert.match(sys.css, /--mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;/);
    assert.equal(pieces.font.dropMono, false);
  });

  const PAGE = `<!doctype html>
<html lang="en" data-theme="light">
<head>
<style>
@font-face {
  font-family: "Studio Sans";
  font-style: normal;
  font-weight: 400 700;
  font-display: block;
  src: url(data:font/woff2;base64,AAAA) format("woff2");
}
@font-face {
  font-family: "Studio Mono";
  font-style: normal;
  font-weight: 500;
  font-display: block;
  src: url(data:font/woff2;base64,BBBB) format("woff2");
}
:root { --ink: #000000; }
</style>
</head>
<body data-theme="light" data-scene="x">
<script>
const STUDIO_CONFIG = {};
</script>
</body>
</html>
`;

  it("applies the pieces to a page: one face, a theme style, a one-line global before the main script", () => {
    const out = applyThemeToPage(PAGE, { ...pieces, font: { sansBytes: theme.fontBytes, dropMono: true }, defaultScheme: "dark" });
    assert.equal(out.match(/font-family: "Studio Sans";/g).length, 1);
    assert.ok(out.includes(theme.fontBytes.toString("base64")));
    assert.ok(!out.includes("base64,AAAA") && !out.includes("Studio Mono\";"));
    assert.equal(out.match(/<style data-studio-theme="sample">/g).length, 1);
    assert.ok(out.indexOf("</style>\n<style data-studio-theme") > 0);
    const global = out.match(/<script>globalThis\.STUDIO_THEME = .*;<\/script>\n<script>\n/);
    assert.ok(global, "the global is one line, right before the main script");
    assert.ok(!global[0].includes("STUDIO_CONFIG = "));
    assert.ok(out.indexOf("STUDIO_THEME") < out.indexOf("const STUDIO_CONFIG"));
    assert.match(out, /<html lang="en" data-theme="dark">/);
    assert.match(out, /<body data-theme="dark" data-scene="x">/);
  });

  it("throws on a page it cannot theme whole", () => {
    const sansless = PAGE.replace(/@font-face \{\n {2}font-family: "Studio Sans";[^}]*\}\n/, "");
    assert.throws(() => applyThemeToPage(sansless, pieces), /0 Studio Sans face rules/);
    assert.throws(() => applyThemeToPage(PAGE.replace("\n<script>\n", "\n<script >\n"), pieces), /no main script/);
  });
});
