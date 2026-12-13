#!/usr/bin/env node
// check-palette: does a Studio page paint only its theme's colours?
//
//   node scripts/check-palette.mjs <page.html> --theme <theme.json>   fail on any colour outside the theme
//   node scripts/check-palette.mjs <page.html> --builtin              the same findings, as warnings only
//   node scripts/check-palette.mjs --self-check <page.html>           the browser checks of this script, built from
//                                                                     one unthemed Engine C page (pnpm check:palette)
//
// For each scheme the theme declares (both, with --builtin) and each step, it seeks the step, lets it settle, and
// reads the computed fill and stroke of every visible painted SVG element and the computed colour, background and
// border colours of every visible element outside SVG and canvas. A colour matches an allowed one when its R, G and B
// are equal and its alpha is within ALPHA_TOLERANCE. The allowed set is read from the theme FILE, never from what the
// page declares, so a page cannot widen its own allowance. It also fails when the page's sans face did not load (a
// face that fails falls back silently under font-display: block) and when a badge, pill or packet label's text is
// wider than its background (Engine C's data-ec-fit pairs), in every variant.
//
// Exit: 0 when the page passes (always with --builtin), 1 on a themed failure, 2 when the check could not run.

import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import puppeteer from "puppeteer-core";
import { chromePath } from "./lib/browser.mjs";
import { readStudioConfig } from "./lib/studio-config.mjs";
import { applyThemeToPage, loadTheme, themePieces } from "../src/studio/theme.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
export const ALPHA_TOLERANCE = 0.02;
export const FIT_SLACK_PX = 2;
const SETTLE_MS = 900;
/** Keys whose colour only reaches a filter's flood in <defs>, which is never painted as a fill or stroke. */
const FLOOD_ONLY = new Set(["shadowColor"]);

/* ---------------------------------------------------------------------------------------------------------------- */
/*  Pure parts (tested without a browser)                                                                           */
/* ---------------------------------------------------------------------------------------------------------------- */

/** {r, g, b, a} for #rrggbb, rgb(...) or rgba(...), or null for anything else (none, transparent, url(...)). */
export function parseColour(value) {
  if (typeof value !== "string") return null;
  const v = value.trim();
  const hex = v.match(/^#([0-9a-fA-F]{6})$/);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
  }
  const m = v.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
  if (!m) return null;
  return { r: Math.round(Number(m[1])), g: Math.round(Number(m[2])), b: Math.round(Number(m[3])), a: m[4] === undefined ? 1 : Number(m[4]) };
}

export const rgbKey = (c) => `${c.r},${c.g},${c.b}`;

function collect(value, path, out) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) collect(v, [...path, k], out);
  } else if (typeof value === "string" && !FLOOD_ONLY.has(path.at(-1))) {
    const c = parseColour(value);
    if (c) out.push({ ...c, key: path.join(".") });
  }
}

/**
 * The colours a theme allows in one scheme: its player values and its engineC values for that scheme (the derived
 * --canvas is engineC.bg), without the flood-only shadowColor. `theme` is a loaded theme or a path to a theme.json.
 */
export function allowedSet(theme, scheme) {
  const t = typeof theme === "string" ? loadTheme({ file: theme }) : theme;
  if (!t.schemes.includes(scheme)) throw new Error(`the theme has no ${scheme} scheme`);
  const out = [];
  collect(t.player[scheme], ["player", scheme], out);
  collect(t.engineC[scheme], ["engineC", scheme], out);
  return out;
}

/** The allowed set from a page's own engine palette and custom properties (the --builtin warning mode). */
export function builtinAllowed(enginePalette, customProps) {
  const out = [];
  if (enginePalette) collect(enginePalette, ["engine"], out);
  for (const [name, value] of Object.entries(customProps ?? {})) {
    const c = parseColour(value);
    if (c) out.push({ ...c, key: name });
  }
  return out;
}

/** True for a computed paint that paints nothing: none, transparent, or a paint server url(...). */
export function paintsNothing(value) {
  const v = String(value ?? "").trim();
  return v === "" || v === "none" || v === "transparent" || v.startsWith("url(");
}

/**
 * The painted colours outside the allowed set. Each colour is {value, tag, cls, prop}; a <line>'s fill is skipped
 * (lines only stroke, so their computed fill is the default black), and so is a fully transparent colour. A colour
 * this check cannot read (oklch(), color(...)) is outside, never skipped.
 */
export function judge(colours, allowed) {
  const outside = [];
  for (const c of colours) {
    if (c.tag === "line" && c.prop === "fill") continue;
    if (paintsNothing(c.value)) continue;
    const p = parseColour(c.value);
    if (!p) {
      outside.push({ ...c, rgb: `unreadable colour ${String(c.value).slice(0, 60)}`, alpha: 1 });
      continue;
    }
    if (p.a === 0) continue;
    const ok = allowed.some((a) => a.r === p.r && a.g === p.g && a.b === p.b && Math.abs(a.a - p.a) <= ALPHA_TOLERANCE + 1e-9);
    if (!ok) outside.push({ ...c, rgb: rgbKey(p), alpha: p.a });
  }
  return outside;
}

/** The label pairs whose text is wider than its background less FIT_SLACK_PX. */
export function fitProblems(pairs) {
  return pairs.filter((p) => p.textWidth > p.rectWidth - FIT_SLACK_PX);
}

/* ---------------------------------------------------------------------------------------------------------------- */
/*  In-page probes (run inside Chromium)                                                                            */
/* ---------------------------------------------------------------------------------------------------------------- */

function scanColoursInPage() {
  const PAINT = new Set(["rect", "circle", "ellipse", "path", "line", "polyline", "polygon", "text", "tspan"]);
  const visible = (el) => {
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  };
  const seen = new Map();
  const add = (value, el, prop) => {
    if (!value) return;
    const tag = el.tagName.toLowerCase();
    const key = `${value}|${tag}|${prop}`;
    if (!seen.has(key)) seen.set(key, { value, tag, cls: String(el.getAttribute("class") || "").split(/\s+/)[0], prop });
  };
  for (const el of document.querySelectorAll("svg *")) {
    if (!PAINT.has(el.tagName.toLowerCase()) || el.closest("defs") || !visible(el)) continue;
    const cs = getComputedStyle(el);
    add(cs.fill, el, "fill");
    add(cs.stroke, el, "stroke");
  }
  for (const el of document.querySelectorAll("body *")) {
    if (el.closest("svg") || el.tagName === "CANVAS" || el.tagName === "SCRIPT" || !visible(el)) continue;
    const cs = getComputedStyle(el);
    if ([...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) add(cs.color, el, "color");
    add(cs.backgroundColor, el, "background-color");
    for (const side of ["Top", "Right", "Bottom", "Left"]) {
      if (parseFloat(cs[`border${side}Width`]) > 0) add(cs[`border${side}Color`], el, "border-color");
    }
  }
  return [...seen.values()];
}

function scanFitInPage() {
  const groups = new Map();
  for (const el of document.querySelectorAll("[data-ec-fit]")) {
    const id = el.getAttribute("data-ec-fit");
    const g = groups.get(id) ?? {};
    g[el.tagName.toLowerCase()] = el;
    groups.set(id, g);
  }
  const shown = (el) => {
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
    }
    return true;
  };
  const out = [];
  for (const [id, g] of groups) {
    if (!g.rect || !g.text || !shown(g.rect) || !shown(g.text) || !g.text.textContent.trim()) continue;
    out.push({ id, text: g.text.textContent, textWidth: g.text.getBBox().width, rectWidth: g.rect.getBBox().width });
  }
  return out;
}

async function fontInPage() {
  try {
    await document.fonts.load('16px "Studio Sans"');
  } catch {
    // a face that fails to load is reported below by its status
  }
  await document.fonts.ready;
  const faces = [...document.fonts].filter((f) => f.family.replace(/["']/g, "") === "Studio Sans");
  const loaded = faces.some((f) => f.status === "loaded") && !faces.some((f) => f.status === "error");
  return loaded && document.fonts.check('16px "Studio Sans"');
}

function customPropsInPage() {
  const names = new Set();
  for (const sheet of document.styleSheets) {
    let rules;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    for (const rule of rules) {
      if (!rule.style) continue;
      for (let i = 0; i < rule.style.length; i++) if (rule.style[i].startsWith("--")) names.add(rule.style[i]);
    }
  }
  const cs = getComputedStyle(document.documentElement);
  return Object.fromEntries([...names].map((n) => [n, cs.getPropertyValue(n).trim()]));
}

/* ---------------------------------------------------------------------------------------------------------------- */
/*  Running a page                                                                                                  */
/* ---------------------------------------------------------------------------------------------------------------- */

async function launchChrome() {
  return puppeteer.launch({
    executablePath: chromePath(),
    headless: true,
    args: ["--allow-file-access-from-files", "--font-render-hinting=none", "--enable-webgl", "--ignore-gpu-blocklist",
      "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Checks one page. `theme` is a loaded theme (themed mode) or null (--builtin). Returns
 * {lines, colours, outside, font, fit, playerOnly, themed}; `lines` is what the command prints.
 */
export async function checkPage(pagePath, theme) {
  const html = readFileSync(pagePath, "utf8");
  const config = readStudioConfig(html);
  if (!config) throw new Error(`${pagePath} has no STUDIO_CONFIG: not a Studio page`);
  const stepCount = Array.isArray(config.steps) ? config.steps.length : 0;
  const variants = (Array.isArray(config.variants) ? config.variants : []).map((v) => String(v?.name ?? "")).filter(Boolean);
  const schemes = theme ? theme.schemes : ["light", "dark"];
  const lines = [];
  const browser = await launchChrome();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
    await page.goto(pathToFileURL(resolve(pagePath)).href, { waitUntil: "load" });
    await page.waitForFunction(() => window.__studio && typeof window.__studio.seekStep === "function", { timeout: 90000 });
    // The engine publishes its palette when its stage mounts, so ask only after the first step has settled.
    await page.evaluate((s) => {
      window.__studio.setTheme(s);
      window.__studio.seekStep(0);
    }, schemes[0]);
    await sleep(SETTLE_MS);
    const playerOnly = await page.evaluate(() => typeof window.__STUDIO_ENGINE_PALETTE !== "object" || !window.__STUDIO_ENGINE_PALETTE);
    if (playerOnly) lines.push("palette: player only (no 2D drawing palette on this page)");

    const all = new Set();
    const outsideKeys = new Set();
    for (const scheme of schemes) {
      let allowed;
      if (theme) allowed = allowedSet(theme, scheme);
      for (let k = 0; k < Math.max(1, stepCount); k++) {
        await page.evaluate((s, step) => {
          window.__studio.setTheme(s);
          window.__studio.seekStep(step);
        }, scheme, k);
        await sleep(SETTLE_MS);
        if (!theme) {
          const pal = await page.evaluate((s) => window.__STUDIO_ENGINE_PALETTE?.[s] ?? null, scheme);
          allowed = builtinAllowed(pal, await page.evaluate(customPropsInPage));
        }
        let colours = await page.evaluate(scanColoursInPage);
        if (playerOnly) colours = colours.filter((c) => !["rect", "circle", "ellipse", "path", "line", "polyline", "polygon", "text", "tspan"].includes(c.tag));
        for (const c of colours) {
          const p = parseColour(c.value);
          if (p && p.a > 0 && !(c.tag === "line" && c.prop === "fill")) all.add(`${rgbKey(p)}/${p.a}`);
        }
        for (const o of judge(colours, allowed)) {
          const key = `${scheme}|${k}|${o.rgb}/${o.alpha}`;
          if (outsideKeys.has(key)) continue;
          outsideKeys.add(key);
          const a = o.alpha === 1 ? "" : ` alpha ${o.alpha}`;
          lines.push(`${theme ? "" : "warn: "}palette ${scheme} step ${k}: ${o.rgb}${a} on ${o.tag}${o.cls ? `.${o.cls}` : ""} ${o.prop}`);
        }
      }
    }

    const font = await page.evaluate(fontInPage);
    if (!font) lines.push(`${theme ? "" : "warn: "}palette font: the "Studio Sans" face did not load`);

    const fitBad = new Map();
    const defaultScheme = theme ? theme.defaultScheme : "light";
    for (const variant of variants.length ? variants : [null]) {
      for (let k = 0; k < Math.max(1, stepCount); k++) {
        await page.evaluate((s, v, step) => {
          window.__studio.setTheme(s);
          if (v) window.__studio.setVariant(v);
          window.__studio.seekStep(step);
        }, defaultScheme, variant, k);
        await sleep(SETTLE_MS);
        for (const p of fitProblems(await page.evaluate(scanFitInPage))) {
          const key = `${variant ?? "default"}|${p.id}`;
          if (fitBad.has(key)) continue;
          fitBad.set(key, p);
          lines.push(`${theme ? "" : "warn: "}palette fit ${variant ?? "default"} step ${k}: "${p.text}" is ${p.textWidth.toFixed(1)}px in a ${p.rectWidth.toFixed(1)}px background`);
        }
      }
    }
    for (const e of errors) lines.push(`page error: ${e}`);
    const outside = outsideKeys.size;
    lines.push(`palette: ${all.size} colours, ${outside} outside, font ${font ? "ok" : "failed"}, fit ${fitBad.size ? `${fitBad.size} overflow` : "ok"}`);
    return { lines, colours: all.size, outside, font, fit: fitBad.size, playerOnly, themed: Boolean(theme), pageErrors: errors.length };
  } finally {
    await browser.close();
  }
}

/** 1 for a themed page that failed, else 0. */
export function exitFor(result) {
  if (!result.themed) return 0;
  return result.outside || !result.font || result.fit || result.pageErrors ? 1 : 0;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/*  Self-check: this script's browser cases, built from one unthemed Engine C page                                  */
/* ---------------------------------------------------------------------------------------------------------------- */

const SAMPLE_DIR = join(HERE, "../test/fixtures/themes/sample");

function runCli(args) {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args], { encoding: "utf8", timeout: 600000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

async function selfCheck(basePage) {
  const started = Date.now();
  const base = readFileSync(basePage, "utf8");
  const dir = mkdtempSync(join(tmpdir(), "check-palette-"));
  const sample = join(SAMPLE_DIR, "theme.json");
  const themed = applyThemeToPage(base, themePieces(loadTheme({ file: sample })));
  const seed = '<script>addEventListener("load", () => { const svg = document.querySelector(".ec-svg");'
    + ' const c = document.createElementNS("http://www.w3.org/2000/svg", "circle");'
    + ' for (const [k, v] of Object.entries({ cx: 60, cy: 60, r: 4, fill: "#ff00ff" })) c.setAttribute(k, String(v));'
    + " svg.appendChild(c); });</script>\n</body>";
  const corrupt = join(dir, "corrupt");
  mkdirSync(corrupt);
  copyFileSync(sample, join(corrupt, "theme.json"));
  copyFileSync(join(SAMPLE_DIR, "OFL.txt"), join(corrupt, "OFL.txt"));
  writeFileSync(join(corrupt, "manrope-latin.woff2"), Buffer.concat([Buffer.from("wOF2"), Buffer.alloc(2048, 7)]));
  const pages = {
    themed: themed,
    seeded: themed.replace("\n</body>", `\n${seed}`),
    corrupt: applyThemeToPage(base, themePieces(loadTheme({ file: join(corrupt, "theme.json") }))),
    builtin: base,
    playerOnly: base.replaceAll("__STUDIO_ENGINE_PALETTE", "__STUDIO_ENGINE_PALETTE_ABSENT"),
  };
  for (const [name, html] of Object.entries(pages)) writeFileSync(join(dir, `${name}.html`), html);
  const cases = [
    ["the sample theme passes", ["--theme", sample], "themed", (r) => r.code === 0 && /, 0 outside, font ok, fit ok/.test(r.out)],
    ["an off-theme fill fails, named", ["--theme", sample], "seeded", (r) => r.code === 1 && /: 255,0,255 on circle fill/.test(r.out)],
    ["a corrupt woff2 fails on the font", ["--theme", join(corrupt, "theme.json")], "corrupt", (r) => r.code === 1 && /font failed/.test(r.out)],
    ["an unthemed page passes --builtin with no warnings", ["--builtin"], "builtin", (r) => r.code === 0 && !/warn:/.test(r.out) && /, 0 outside, font ok, fit ok/.test(r.out)],
    ["a page with no Engine C palette is checked as a player only", ["--builtin"], "playerOnly", (r) => r.code === 0 && /palette: player only \(no 2D drawing palette on this page\)/.test(r.out)],
  ];
  let failed = 0;
  for (const [title, args, page, ok] of cases) {
    const r = runCli([join(dir, `${page}.html`), ...args]);
    const pass = ok(r);
    if (!pass) failed += 1;
    console.log(`${pass ? "ok  " : "FAIL"} ${title}`);
    if (!pass) console.log(r.out.replace(/^/gm, "     "));
  }
  console.log(`check-palette self-check: ${cases.length - failed}/${cases.length} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  rmSync(dir, { recursive: true, force: true });
  return failed ? 1 : 0;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/*  CLI                                                                                                             */
/* ---------------------------------------------------------------------------------------------------------------- */

const USAGE = "usage: check-palette.mjs <page.html> (--theme <theme.json> | --builtin) | --self-check <page.html>";

async function main(argv) {
  if (argv[0] === "--self-check" && argv.length === 2) return selfCheck(argv[1]);
  const [pagePath, flag, value] = argv;
  if (!pagePath || !((flag === "--theme" && value && argv.length === 3) || (flag === "--builtin" && argv.length === 2))) {
    console.error(USAGE);
    return 2;
  }
  let theme = null;
  if (flag === "--theme") {
    try {
      theme = loadTheme({ file: value });
    } catch (e) {
      console.error(`palette: ${e.message}`);
      return 2;
    }
  }
  const result = await checkPage(pagePath, theme);
  for (const line of result.lines) console.log(line);
  return exitFor(result);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(`palette: ${e?.message ?? e}`);
      process.exitCode = 2;
    },
  );
}
