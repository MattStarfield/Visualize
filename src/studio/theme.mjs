// Page themes for Studio lessons.
//
// A theme is one theme.json (plus, optionally, a woff2 sans face and its licence file beside it) that recolours both
// layers of a Studio page: the player chrome (director.css custom properties) and Engine C's drawing palette. The key
// lists come from this repository, never from a second copy: Engine C's keys are THEME_PALETTES' keys, and the player's
// are the colour custom properties director.css declares.
//
//   import { loadTheme, themePieces, applyThemeToPage } from "./theme.mjs";
//   const theme = loadTheme({ file: "theme.json" });            // or { theme: {...}, dir }, or VISUALIZE_THEME_FILE
//   const html2 = applyThemeToPage(html, themePieces(theme));
//
//   node src/studio/theme.mjs validate <theme.json>            prints "ok <name> <sha256>" or the errors (exit 1)
//   node src/studio/theme.mjs export --scheme light|dark       prints a complete theme of the built-in values
//
// Every value that reaches the page is checked against a strict grammar first: a colour is exactly #rrggbb or
// rgba(R, G, B, A), so no theme value can carry ; { } < > quotes @ /* or url( into a style element.

import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { THEME_PALETTES } from "./engine-c.ts";
import { ENGINE_A_BUILTIN, ENGINE_A_SCHEME_KEYS, ENGINE_A_SHARED_KEYS, isHexColour } from "./engine-a-palette.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

export const THEME_SCHEMA = 1;
export const MAX_FONT_BYTES = 400 * 1024;
const MAX_THEME_BYTES = 256 * 1024;
const MAX_LICENCE_BYTES = 256 * 1024;

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const FONT_FILE_RE = /^[a-z0-9][a-z0-9-]*\.woff2$/;
const LICENCE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SPDX_RE = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/;
// `=` is refused so a label can never hold the text a config reader searches for; control characters, quotes,
// braces, angle brackets, backslash and @ are refused so a label is plain text wherever it lands.
const LABEL_BAD_RE = /[<>{};"'\\@=\u0000-\u001f\u007f]/;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const RGBA_RE = /^rgba\( *(\d{1,3}) *, *(\d{1,3}) *, *(\d{1,3}) *, *(\d*\.?\d+) *\)$/;
const SCHEME_SETS = [["light"], ["dark"], ["light", "dark"]];
const TOP_KEYS = ["schema", "name", "label", "schemes", "defaultScheme", "fonts", "player", "engineC"];
// Optional groups: engineA themes the 3D drawing (rp1-home#3595); without it the drawing keeps its built-in look.
const OPTIONAL_KEYS = ["engineA"];
// Notes a host keeps about where the values came from. Never read by the page.
const HOST_KEYS = ["brand"];

const LIGHT_SELECTORS = ':root,\nhtml[data-theme="light"],\nbody[data-theme="light"]';
const DARK_SELECTORS = 'html[data-theme="dark"],\nbody[data-theme="dark"]';
const STOCK_SANS = '"Studio Sans", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';
const STOCK_MONO = '"Studio Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace';
const SYSTEM_MONO = 'ui-monospace, "SF Mono", Menlo, Consolas, monospace';

/* ---------------------------------------------------------------------------------------------------------------- */
/*  Key lists, read from this repository                                                                           */
/* ---------------------------------------------------------------------------------------------------------------- */

function cssBlock(css, selectors) {
  const start = css.indexOf(`${selectors} {`);
  if (start < 0) throw new Error(`director.css has no block for ${selectors.replace(/\n/g, " ")}`);
  const open = css.indexOf("{", start);
  return css.slice(open + 1, css.indexOf("}", open));
}

function cssProps(block) {
  const props = new Map();
  for (const m of block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) props.set(m[1], m[2].trim());
  return props;
}

/** True when `v` is exactly #rrggbb or rgba(R, G, B, A) with R, G, B integers 0-255 and A from 0 to 1. */
export function isColour(v) {
  if (typeof v !== "string") return false;
  if (HEX_RE.test(v)) return true;
  const m = v.match(RGBA_RE);
  if (!m) return false;
  const [r, g, b] = [m[1], m[2], m[3]].map(Number);
  const a = Number(m[4]);
  return [r, g, b].every((x) => x <= 255) && a >= 0 && a <= 1;
}

const DIRECTOR_CSS = readFileSync(join(HERE, "director.css"), "utf8");
const STOCK_PLAYER = {
  light: cssProps(cssBlock(DIRECTOR_CSS, LIGHT_SELECTORS)),
  dark: cssProps(cssBlock(DIRECTOR_CSS, DARK_SELECTORS)),
};

/** The player's colour keys: the light block's custom properties whose value is one colour, except --canvas (which a
 *  theme derives from engineC.bg, bgInner and bgOuter, so the two layers share one ground). */
export const PLAYER_KEYS = Object.freeze(
  [...STOCK_PLAYER.light].filter(([k, v]) => k !== "canvas" && isColour(v)).map(([k]) => k),
);

/** The shape of Engine C's palette, from THEME_PALETTES itself. */
const ENGINE_SHAPE = THEME_PALETTES.light;

/* ---------------------------------------------------------------------------------------------------------------- */
/*  Grammar                                                                                                         */
/* ---------------------------------------------------------------------------------------------------------------- */

function isPlain(v) {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

function checkLabel(v, key, errors) {
  if (typeof v !== "string" || v.length < 1 || v.length > 60) errors.push(`${key}: 1 to 60 characters`);
  else if (LABEL_BAD_RE.test(v)) errors.push(`${key}: holds a character a label may not (< > { } ; " ' \\ @ = or a control character)`);
}

function checkExactKeys(obj, allowed, key, errors) {
  const at = (k) => `${key}${key ? "." : ""}${k}`;
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) errors.push(`${at(k)}: not a key a theme has`);
  for (const k of allowed) if (!has(obj, k)) errors.push(`${at(k)}: missing`);
}

function checkEngineValue(value, shape, key, errors) {
  if (isPlain(shape)) {
    if (!isPlain(value)) {
      errors.push(`${key}: not an object`);
      return;
    }
    checkExactKeys(value, Object.keys(shape), key, errors);
    for (const k of Object.keys(shape)) if (has(value, k)) checkEngineValue(value[k], shape[k], `${key}.${k}`, errors);
  } else if (typeof shape === "number") {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) errors.push(`${key}: a number from 0 to 1`);
  } else if (!isColour(value)) {
    errors.push(`${key}: not a colour (#rrggbb or rgba(R, G, B, A))`);
  }
}

/** Reads a regular file beside the theme without following a link: {bytes} or {error}. */
function readBeside(dir, name, maxBytes) {
  let fd;
  try {
    fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    return { error: e.code === "ELOOP" ? "a symbolic link" : e.code === "ENOENT" ? "missing" : `unreadable (${e.code})` };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { error: "not a regular file" };
    if (st.size > maxBytes) return { error: `over ${maxBytes} bytes` };
    const bytes = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, bytes, got, st.size - got, got);
      if (n === 0) break;
      got += n;
    }
    if (got !== st.size) return { error: "changed while it was read" };
    return { bytes };
  } finally {
    closeSync(fd);
  }
}

function checkFonts(fonts, dir, errors) {
  let fontBytes = null;
  if (!isPlain(fonts)) {
    errors.push("fonts: not an object");
    return fontBytes;
  }
  checkExactKeys(fonts, ["sans", "mono"], "fonts", errors);
  if (has(fonts, "mono") && fonts.mono !== "system" && fonts.mono !== null) errors.push('fonts.mono: "system" or null');
  const sans = fonts.sans;
  if (!has(fonts, "sans") || sans === null) return fontBytes;
  if (!isPlain(sans)) {
    errors.push("fonts.sans: an object or null");
    return fontBytes;
  }
  checkExactKeys(sans, ["file", "family", "licence"], "fonts.sans", errors);
  if (has(sans, "family")) checkLabel(sans.family, "fonts.sans.family", errors);
  const fileOk = typeof sans.file === "string" && FONT_FILE_RE.test(sans.file);
  if (has(sans, "file") && !fileOk) errors.push("fonts.sans.file: a .woff2 file name beside theme.json (lowercase letters, digits and -)");
  const lic = sans.licence;
  let licOk = false;
  if (has(sans, "licence")) {
    if (!isPlain(lic)) errors.push("fonts.sans.licence: not an object");
    else {
      checkExactKeys(lic, ["spdx", "file"], "fonts.sans.licence", errors);
      if (has(lic, "spdx") && (typeof lic.spdx !== "string" || !SPDX_RE.test(lic.spdx))) errors.push("fonts.sans.licence.spdx: an SPDX identifier");
      licOk = typeof lic.file === "string" && LICENCE_FILE_RE.test(lic.file);
      if (has(lic, "file") && !licOk) errors.push("fonts.sans.licence.file: a file name beside theme.json");
    }
  }
  if (dir === null) {
    errors.push("fonts.sans: a theme given as an object needs its folder (dir) to check its font");
    return fontBytes;
  }
  if (fileOk) {
    const r = readBeside(dir, sans.file, MAX_FONT_BYTES);
    if (r.error) errors.push(`fonts.sans.file: ${sans.file} is ${r.error}`);
    else if (r.bytes.subarray(0, 4).toString("latin1") !== "wOF2") errors.push(`fonts.sans.file: ${sans.file} is not a woff2 font (no wOF2 signature)`);
    else fontBytes = r.bytes;
  }
  if (licOk) {
    const r = readBeside(dir, lic.file, MAX_LICENCE_BYTES);
    if (r.error) errors.push(`fonts.sans.licence.file: ${lic.file} is ${r.error}`);
    else if (r.bytes.length === 0) errors.push(`fonts.sans.licence.file: ${lic.file} is empty`);
  }
  return fontBytes;
}

/**
 * Checks a theme object. `dir` is the folder its font and licence sit in (null when there is none: a theme with a
 * sans face then fails). Returns {errors, engineAErrors, fontBytes}; every error names its key. The engineA group's
 * errors are kept apart (Matt's ruling D2a, rp1-home#3595): they fail only the 3D drawing, so 2D pages still build.
 */
export function validateTheme(obj, dir) {
  const errors = [];
  if (!isPlain(obj)) return { errors: ["the theme is not a JSON object"], fontBytes: null };
  for (const k of Object.keys(obj)) {
    if (!TOP_KEYS.includes(k) && !OPTIONAL_KEYS.includes(k) && !HOST_KEYS.includes(k)) errors.push(`${k}: not a key a theme has`);
  }
  for (const k of TOP_KEYS) if (!has(obj, k)) errors.push(`${k}: missing`);
  for (const k of HOST_KEYS) if (has(obj, k) && !isPlain(obj[k])) errors.push(`${k}: not an object`);

  if (has(obj, "schema") && obj.schema !== THEME_SCHEMA) errors.push(`schema: must be ${THEME_SCHEMA}`);
  if (has(obj, "name") && (typeof obj.name !== "string" || !NAME_RE.test(obj.name))) {
    errors.push("name: lowercase letters, digits and -, starting with a letter or digit, at most 40");
  }
  if (has(obj, "label")) checkLabel(obj.label, "label", errors);

  const schemes = Array.isArray(obj.schemes)
    && SCHEME_SETS.some((s) => s.length === obj.schemes.length && s.every((x, i) => x === obj.schemes[i]))
    ? obj.schemes
    : null;
  if (has(obj, "schemes") && !schemes) errors.push('schemes: ["light"], ["dark"] or ["light", "dark"]');
  if (has(obj, "defaultScheme") && (!schemes || !schemes.includes(obj.defaultScheme))) {
    errors.push("defaultScheme: one of the theme's schemes");
  }

  const fontBytes = has(obj, "fonts") ? checkFonts(obj.fonts, dir, errors) : null;

  const checkPlayer = (v, key) => {
    if (!isPlain(v)) return void errors.push(`${key}: not an object`);
    checkExactKeys(v, PLAYER_KEYS, key, errors);
    for (const k of PLAYER_KEYS) if (has(v, k) && !isColour(v[k])) errors.push(`${key}.${k}: not a colour (#rrggbb or rgba(R, G, B, A))`);
  };
  const checkEngine = (v, key) => checkEngineValue(v, ENGINE_SHAPE, key, errors);
  for (const [group, check] of [["player", checkPlayer], ["engineC", checkEngine]]) {
    if (!has(obj, group)) continue;
    const v = obj[group];
    if (!isPlain(v)) {
      errors.push(`${group}: not an object`);
      continue;
    }
    if (schemes) checkExactKeys(v, schemes, group, errors);
    else for (const k of Object.keys(v)) if (k !== "light" && k !== "dark") errors.push(`${group}.${k}: not a scheme`);
    for (const s of ["light", "dark"]) if (has(v, s)) check(v[s], `${group}.${s}`);
  }
  const engineAErrors = [];
  if (has(obj, "engineA")) checkEngineA(obj.engineA, schemes, obj.engineC, engineAErrors);
  return { errors, engineAErrors, fontBytes: errors.length ? null : fontBytes };
}

/**
 * The 3D drawing's group (rp1-home#3595): {shared, <each scheme>}, its keys from engine-a-palette.mjs (this
 * validator alone owns the list), every value #rrggbb (three.js drops alpha), and each scheme's background equal to
 * engineC.<scheme>.bg, because both layers draw on the one canvas. Values are never quoted back.
 */
function checkEngineA(v, schemes, engineC, errors) {
  if (!isPlain(v)) return void errors.push("engineA: not an object");
  const groups = ["shared", ...(schemes ?? ["light", "dark"])];
  if (schemes) checkExactKeys(v, groups, "engineA", errors);
  else for (const k of Object.keys(v)) if (!groups.includes(k)) errors.push(`engineA.${k}: not a key a theme has`);
  const checkGroup = (g, keys) => {
    if (!has(v, g)) return;
    if (!isPlain(v[g])) return void errors.push(`engineA.${g}: not an object`);
    checkExactKeys(v[g], keys, `engineA.${g}`, errors);
    for (const k of keys) {
      if (has(v[g], k) && !isHexColour(v[g][k])) errors.push(`engineA.${g}.${k}: not a #rrggbb colour (the 3D drawing takes no alpha)`);
    }
  };
  checkGroup("shared", ENGINE_A_SHARED_KEYS);
  for (const s of ["light", "dark"]) {
    if (!has(v, s)) continue;
    checkGroup(s, ENGINE_A_SCHEME_KEYS);
    const bg = isPlain(engineC) && isPlain(engineC[s]) ? engineC[s].bg : null;
    const own = isPlain(v[s]) ? v[s].background : null;
    if (isHexColour(own) && typeof bg === "string" && own.toLowerCase() !== bg.toLowerCase()) {
      errors.push(`engineA.${s}.background: must equal engineC.${s}.bg (the canvas both layers share)`);
    }
  }
}

/* ---------------------------------------------------------------------------------------------------------------- */
/*  Loading                                                                                                         */
/* ---------------------------------------------------------------------------------------------------------------- */

function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (isPlain(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/**
 * Loads and checks a theme. `theme` is an object (with `dir`, the folder of its font and licence) or a path to a
 * theme.json; `file` is a path; with neither, VISUALIZE_THEME_FILE names the file. With none of them it returns null.
 * Throws an Error listing every problem, each naming its key. The result carries `sha256`: of the file's bytes (for
 * an object, of its canonical JSON: sorted keys, no spaces) followed by the sans woff2's bytes, so a font swap is a
 * theme change.
 */
export function loadTheme({ theme, file, dir } = {}) {
  let obj;
  let head;
  let folder;
  if (isPlain(theme)) {
    obj = theme;
    folder = dir ?? null;
    head = Buffer.from(canonicalJson(theme), "utf8");
  } else {
    if (theme !== undefined && theme !== null && typeof theme !== "string") throw new Error("theme: an object or a path to a theme.json");
    const path = (typeof theme === "string" && theme) || file || process.env.VISUALIZE_THEME_FILE || null;
    if (!path) return null;
    folder = dirname(path);
    const r = readBeside(folder, basename(path), MAX_THEME_BYTES);
    if (r.error) throw new Error(`theme file ${path} is ${r.error}`);
    try {
      obj = JSON.parse(r.bytes.toString("utf8"));
    } catch (e) {
      throw new Error(`theme file ${path} is not JSON: ${e.message}`);
    }
    head = r.bytes;
  }
  const { errors, engineAErrors, fontBytes } = validateTheme(obj, folder);
  if (errors.length) throw new Error(`invalid theme:\n  ${errors.join("\n  ")}`);
  const sha256 = createHash("sha256").update(head).update(fontBytes ?? Buffer.alloc(0)).digest("hex");
  if (!engineAErrors.length) return { ...obj, sha256, fontBytes };
  // A bad engineA group is dropped, so the page's 3D drawing keeps the built-in look; engineAErrors says why, and the
  // Visualize CLI refuses 3D lessons in this theme (rp1-home#3595, D2a). The sha256 is still the file's.
  const { engineA: _dropped, ...rest } = obj;
  return { ...rest, sha256, fontBytes, engineAErrors };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/*  Page pieces                                                                                                     */
/* ---------------------------------------------------------------------------------------------------------------- */

function schemeFor(theme, scheme) {
  return theme.schemes.includes(scheme) ? scheme : theme.defaultScheme;
}

function cssRule(theme, selectors, scheme) {
  const player = theme.player[scheme];
  const eng = theme.engineC[scheme];
  const lines = PLAYER_KEYS.map((k) => `  --${k}: ${player[k]};`);
  lines.push(`  --canvas: ${eng.bg};`);
  lines.push(`  --canvas-bg: radial-gradient(ellipse 88% 82% at 50% 45%, ${eng.bgInner} 0%, ${eng.bg} 58%, ${eng.bgOuter} 100%);`);
  lines.push(`  --sans: ${STOCK_SANS};`);
  lines.push(`  --mono: ${theme.fonts.mono === "system" ? SYSTEM_MONO : STOCK_MONO};`);
  lines.push(`  color-scheme: ${scheme};`);
  return `${selectors} {\n${lines.join("\n")}\n}`;
}

/**
 * What a page needs from a loaded theme:
 *  - css: one rule per selector list of director.css, in its order, each setting every colour property, the canvas,
 *    --sans, --mono and color-scheme. A one-scheme theme writes its scheme into both lists. No @font-face.
 *  - font: {sansBytes, dropMono} for the page's face rules.
 *  - pageGlobal: {schemes, engineC: {light, dark}, engineA?: {shared, light, dark}}, for globalThis.STUDIO_THEME (a
 *    one-scheme theme's one set is under both keys).
 *  - config: {name, label, schemes, defaultScheme, sha256}, for the page's config.
 */
export function themePieces(theme) {
  const light = schemeFor(theme, "light");
  const dark = schemeFor(theme, "dark");
  return {
    name: theme.name,
    defaultScheme: theme.defaultScheme,
    css: `${cssRule(theme, LIGHT_SELECTORS, light)}\n\n${cssRule(theme, DARK_SELECTORS, dark)}\n`,
    font: { sansBytes: theme.fontBytes ?? null, dropMono: theme.fonts.mono === "system" },
    pageGlobal: {
      schemes: [...theme.schemes],
      engineC: { light: theme.engineC[light], dark: theme.engineC[dark] },
      // A one-scheme theme's one set goes under both keys, as engineC's does.
      ...(theme.engineA
        ? { engineA: { shared: theme.engineA.shared, light: theme.engineA[light], dark: theme.engineA[dark] } }
        : {}),
    },
    config: { name: theme.name, label: theme.label, schemes: [...theme.schemes], defaultScheme: theme.defaultScheme, sha256: theme.sha256 },
  };
}

function safeJson(data) {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const SANS_FACE_RE = /@font-face \{\n {2}font-family: "Studio Sans";[^}]*\}\n?/g;
const MONO_FACE_RE = /@font-face \{\n {2}font-family: "Studio Mono";[^}]*\}\n?/g;

function onlyMatch(html, re, what) {
  const found = html.match(re) ?? [];
  if (found.length !== 1) throw new Error(`the page has ${found.length} ${what} rules, not one`);
  return found[0];
}

/** The Studio Sans face rule for a woff2's bytes: the stock rule's descriptors with the theme's font. */
export function sansFace(bytes) {
  return `@font-face {\n  font-family: "Studio Sans";\n  font-style: normal;\n  font-weight: 400 700;\n  font-display: block;\n  src: url(data:font/woff2;base64,${Buffer.from(bytes).toString("base64")}) format("woff2");\n}\n`;
}

/**
 * Applies a theme's pieces to a Studio page as studioPage writes it: the theme's sans face replaces the stock one (a
 * later style cannot remove a face), the mono face goes when the theme uses the system mono, a
 * <style data-studio-theme> follows the first style, a one-line STUDIO_THEME script goes before the main script (the
 * engine reads it when the bundle runs), and both data-theme attributes name the default scheme. Throws when the page
 * is not shaped that way, rather than leave a page half-themed.
 */
export function applyThemeToPage(html, pieces) {
  const page = String(html);
  // The faces are edited only inside the page's first style element, so no text in a lesson's model or bundle can
  // match them.
  const styleStart = page.indexOf("<style>");
  const styleEnd = styleStart < 0 ? -1 : page.indexOf("</style>", styleStart);
  if (styleEnd < 0) throw new Error("the page has no style element");
  let css = page.slice(styleStart, styleEnd);
  if (pieces.font.sansBytes) {
    const face = onlyMatch(css, SANS_FACE_RE, "Studio Sans face");
    css = css.replace(face, () => sansFace(pieces.font.sansBytes));
  }
  if (pieces.font.dropMono) {
    const face = onlyMatch(css, MONO_FACE_RE, "Studio Mono face");
    css = css.replace(face, () => "");
  }
  let out = `${page.slice(0, styleStart)}${css}</style>`
    + `\n<style data-studio-theme="${pieces.name}">\n${pieces.css}</style>${page.slice(styleEnd + "</style>".length)}`;
  const script = out.indexOf("\n<script>\n");
  if (script < 0) throw new Error("the page has no main script");
  out = `${out.slice(0, script)}\n<script>globalThis.STUDIO_THEME = ${safeJson(pieces.pageGlobal)};</script>${out.slice(script)}`;
  return out
    .replace(/(<html\b[^>]*\bdata-theme=")(?:light|dark)(")/, `$1${pieces.defaultScheme}$2`)
    .replace(/(<body\b[^>]*\bdata-theme=")(?:light|dark)(")/, `$1${pieces.defaultScheme}$2`);
}

/* ---------------------------------------------------------------------------------------------------------------- */
/*  Built-in values, as a theme                                                                                     */
/* ---------------------------------------------------------------------------------------------------------------- */

/** A complete theme of the built-in values for one scheme, with the stock fonts; it passes validateTheme. */
export function builtinTheme(scheme) {
  const s = scheme === "dark" ? "dark" : "light";
  const player = Object.fromEntries(PLAYER_KEYS.map((k) => [k, STOCK_PLAYER[s].get(k)]));
  return {
    schema: THEME_SCHEMA,
    name: `builtin-${s}`,
    label: `Built-in ${s}`,
    schemes: [s],
    defaultScheme: s,
    fonts: { sans: null, mono: null },
    player: { [s]: player },
    engineC: { [s]: structuredClone(THEME_PALETTES[s]) },
    engineA: { shared: { ...ENGINE_A_BUILTIN.shared }, [s]: { ...ENGINE_A_BUILTIN[s] } },
  };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/*  CLI                                                                                                             */
/* ---------------------------------------------------------------------------------------------------------------- */

export function themeCli(argv, out = process.stdout, err = process.stderr) {
  const [cmd, ...rest] = argv;
  if (cmd === "validate" && rest.length === 1) {
    try {
      const t = loadTheme({ file: rest[0] });
      for (const e of t.engineAErrors ?? []) err.write(`warn ${e}\n`);
      out.write(`ok ${t.name} ${t.sha256}\n`);
      return 0;
    } catch (e) {
      err.write(`${e.message}\n`);
      return 1;
    }
  }
  if (cmd === "export" && rest.length === 2 && rest[0] === "--scheme" && (rest[1] === "light" || rest[1] === "dark")) {
    out.write(`${JSON.stringify(builtinTheme(rest[1]), null, 2)}\n`);
    return 0;
  }
  err.write("usage: theme.mjs validate <theme.json> | theme.mjs export --scheme light|dark\n");
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = themeCli(process.argv.slice(2));
