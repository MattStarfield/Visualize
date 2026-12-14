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
// With --engine A (the CLI's state for a 3D lesson) it also checks the 3D drawing, whose WebGL pixels no colour read can
// place (rp1-home#3595): once the scene has mounted, at every step of every variant in each scheme, settled by frames
// (--settle-frames), it reads the engine's scene-colour registry (__STUDIO_ENGINE_A.sceneColours) and requires every
// registered colour to be in the theme FILE's engineA set (or to follow its declared derivation), what is drawn to
// match what is registered, and no colour source outside the registry (an unregistered material, a lesson's own
// shader, a texture map, vertex or unregistered instance colours, fog, a sprite, a background that is not a colour,
// an empty registry). It prints one "palette-3d:" line. --nav-timeout sets the page load timeout.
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
import { ENGINE_A_FIXED, isHexColour, liftTowardWhite } from "../src/studio/engine-a-palette.mjs";
import { DEFAULT_NAV_TIMEOUT_MS, DEFAULT_SETTLE_FRAMES, parseEngineArg, parseNavTimeout, parseSettleFrames, waitStageSettled } from "./check-studio.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
export const ALPHA_TOLERANCE = 0.02;
// The CLI reads this line as text to tell an install whose palette check walks the 3D drawing's scene colours
// (--engine A, rp1-home#3595) from one that does not.
export const ENGINE_A_SCENE_COLOURS = true;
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

/* ---------------------------------------------------------------------------------------------------------------- */
/*  The 3D drawing (Engine A): its scene-colour registry against the theme (rp1-home#3595, ER-D1)                   */
/* ---------------------------------------------------------------------------------------------------------------- */

/** Page text in a finding: printable, short, never a line break. */
const shown = (v) => String(v ?? "").replace(/[^A-Za-z0-9 _.,:()#/-]/g, "?").slice(0, 60);

/**
 * The colours a theme FILE allows the 3D drawing in one scheme: its engineA shared values and that scheme's values,
 * as lowercase #rrggbb. Throws when the theme has no engineA group (its 3D drawing is not themed).
 */
export function engineAAllowed(theme, scheme) {
  const a = theme?.engineA;
  if (!a || typeof a !== "object") throw new Error("the theme has no engineA group, so the 3D drawing is not themed");
  const group = a[scheme];
  if (!group) throw new Error(`the theme's engineA has no ${scheme} scheme`);
  return new Set([...Object.values(a.shared ?? {}), ...Object.values(group)].filter(isHexColour).map((h) => h.toLowerCase()));
}

/** The allowed set from a page's own published Engine A palette, for --builtin (warnings only). */
export function engineAAllowedFromPalette(palette, scheme) {
  if (!palette || typeof palette !== "object") return new Set();
  const group = palette[scheme] ?? {};
  return new Set([...Object.values(palette.shared ?? {}), ...Object.values(group)].filter(isHexColour).map((h) => h.toLowerCase()));
}

/**
 * Judges one sceneColours() report against an allowed set. Fails closed: no report, an empty registry, any colour
 * source the registry could not place, a base outside the set, a derived colour that does not follow its rule, and a
 * registered base that differs from what is drawn. White is allowed only as a neutral multiplier, and black only as
 * no glow. Returns {failures, count, roles}.
 */
export function judgeSceneColours(report, allowed) {
  const failures = [];
  if (!report || typeof report !== "object" || !Array.isArray(report.records) || !Array.isArray(report.problems)) {
    return { failures: ["the page published no scene colours (__STUDIO_ENGINE_A.sceneColours)"], count: 0, roles: 0 };
  }
  if (report.records.length === 0) failures.push("the scene-colour registry is empty");
  for (const p of report.problems) failures.push(`a colour source outside the registry: ${shown(p)}`);
  const ok = (hex) => typeof hex === "string" && allowed.has(hex.toLowerCase());
  const roles = new Set();
  for (const r of report.records) {
    const role = shown(r?.role);
    const where = shown(r?.where);
    const base = String(r?.base ?? "").toLowerCase();
    const live = String(r?.live ?? "").toLowerCase();
    roles.add(role);
    if (!isHexColour(base) || !isHexColour(live)) {
      failures.push(`${role} at ${where}: not a readable colour`);
      continue;
    }
    // A glow is a theme colour or black (no emission); a glow in its material's derived colour follows that rule below.
    if (r.glow && !r.rule) {
      if (!ok(live) && live !== ENGINE_A_FIXED.off) failures.push(`${role} at ${where}: glow ${live} is not in the theme`);
      continue;
    }
    if (role === "neutral") {
      if (base !== ENGINE_A_FIXED.neutral || live !== base) failures.push(`${role} at ${where}: ${live} is not the neutral white`);
      continue;
    }
    const rule = r.rule;
    if (rule && rule.name === "mix") {
      const from = Array.isArray(rule.from) ? rule.from : [];
      if (!from.length) failures.push(`${role} at ${where}: a mix with no colours`);
      for (const f of from) if (!ok(f)) failures.push(`${role} at ${where}: mixes ${shown(f)}, which is not in the theme`);
      continue;
    }
    if (rule && rule.name === "lift") {
      const from = String(rule.from?.[0] ?? "").toLowerCase();
      if (!ok(from)) failures.push(`${role} at ${where}: derived from ${shown(from)}, which is not in the theme`);
      else if (liftTowardWhite(from, Number(rule.amount)) !== live) failures.push(`${role} at ${where}: draws ${live}, not its rule's ${liftTowardWhite(from, Number(rule.amount))}`);
      continue;
    }
    if (!ok(base)) failures.push(`${role} at ${where}: ${base} is not in the theme`);
    else if (live !== base) failures.push(`${role} at ${where}: registered ${base} but draws ${live}`);
  }
  return { failures, count: report.records.length, roles: roles.size };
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
 * Checks one page. `theme` is a loaded theme (themed mode) or null (--builtin). With engine "A" (from the CLI's state)
 * it also walks the 3D drawing's scene colours at every step of every variant in each scheme, after the stage settles
 * (counted in frames). Returns {lines, colours, outside, font, fit, playerOnly, themed, outside3d}; `lines` is what
 * the command prints.
 */
export async function checkPage(pagePath, theme, { engine = null, navTimeoutMs = DEFAULT_NAV_TIMEOUT_MS, settleFrames = DEFAULT_SETTLE_FRAMES } = {}) {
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
    await page.goto(pathToFileURL(resolve(pagePath)).href, { waitUntil: "load", timeout: navTimeoutMs });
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
    let outside3d = 0;
    if (engine === "A") outside3d = await walkSceneColours(page, { theme, schemes, variants, stepCount, settleFrames, lines });

    for (const e of errors) lines.push(`page error: ${e}`);
    const outside = outsideKeys.size;
    lines.push(`palette: ${all.size} colours, ${outside} outside, font ${font ? "ok" : "failed"}, fit ${fitBad.size ? `${fitBad.size} overflow` : "ok"}`);
    return { lines, colours: all.size, outside, font, fit: fitBad.size, playerOnly, themed: Boolean(theme), pageErrors: errors.length, outside3d };
  } finally {
    await browser.close();
  }
}

/**
 * The 3D walk: after the scene mounted, each scheme, variant and step, settled by frames, its sceneColours() judged
 * against the theme FILE's engineA set (or, with --builtin, the page's own published palette, as warnings). Prints
 * one "palette-3d:" summary line, which the CLI requires for a 3D lesson. Returns the number of findings.
 */
async function walkSceneColours(page, { theme, schemes, variants, stepCount, settleFrames, lines }) {
  const mounted = await page.evaluate(() => window.__studio?.diagnostics?.()?.mounted === true);
  if (!mounted) {
    lines.push(`${theme ? "" : "warn: "}palette-3d: the page did not mount its scene, so its colours cannot be checked`);
    return 1;
  }
  const warn = theme ? "" : "warn: ";
  const seen = new Set();
  let count = 0;
  const roles = new Set();
  let findings = 0;
  for (const scheme of schemes) {
    let allowed;
    if (theme) {
      try {
        allowed = engineAAllowed(theme, scheme);
      } catch (e) {
        lines.push(`palette-3d: ${e.message}`);
        return 1;
      }
    }
    for (const variant of variants.length ? variants : [null]) {
      for (let k = 0; k < Math.max(1, stepCount); k++) {
        await page.evaluate((s, v, step) => {
          window.__studio.setTheme(s);
          if (v) window.__studio.setVariant(v);
          window.__studio.seekStep(step);
        }, scheme, variant, k);
        const wait = await waitStageSettled(page, "A", settleFrames);
        if (!wait.settled) {
          lines.push(`${warn}palette-3d ${scheme} ${variant ?? "default"} step ${k}: the 3D camera did not settle in ${settleFrames} frames`);
          findings += 1;
          continue;
        }
        const report = await page.evaluate(() => {
          const hooks = window.__STUDIO_ENGINE_A;
          return hooks && typeof hooks.sceneColours === "function" ? hooks.sceneColours() : null;
        });
        if (!theme) allowed = engineAAllowedFromPalette(await page.evaluate(() => window.__STUDIO_ENGINE_A_PALETTE ?? null), scheme);
        const judged = judgeSceneColours(report, allowed);
        count = Math.max(count, judged.count);
        for (const r of report?.records ?? []) roles.add(String(r?.role ?? ""));
        for (const f of judged.failures) {
          if (seen.has(`${scheme}|${f}`)) continue;
          seen.add(`${scheme}|${f}`);
          findings += 1;
          lines.push(`${warn}palette-3d ${scheme} ${variant ?? "default"} step ${k}: ${f}`);
        }
      }
    }
  }
  const where = theme ? "in the theme" : "in the built-in palette";
  lines.push(`palette-3d: ${count} scene colours in ${roles.size} roles, ${findings ? `${findings} outside` : `all ${where}`}`);
  return findings;
}

/** 1 for a themed page that failed, else 0. */
export function exitFor(result) {
  if (!result.themed) return 0;
  return result.outside || !result.font || result.fit || result.pageErrors || result.outside3d ? 1 : 0;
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

const USAGE = "usage: check-palette.mjs <page.html> (--theme <theme.json> | --builtin) [--engine A|C] [--nav-timeout <ms>] [--settle-frames <n>] | --self-check <page.html>";

/** The command's arguments: {pagePath, themeFile, builtin, engine, navTimeoutMs, settleFrames}. Throws on a bad one. */
export function parsePaletteArgs(argv) {
  const out = { pagePath: null, themeFile: null, builtin: false, engine: null, navTimeoutMs: DEFAULT_NAV_TIMEOUT_MS, settleFrames: DEFAULT_SETTLE_FRAMES };
  const value = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--theme") out.themeFile = value(i++, a);
    else if (a === "--builtin") out.builtin = true;
    else if (a === "--engine") out.engine = parseEngineArg(value(i++, a));
    else if (a === "--nav-timeout") out.navTimeoutMs = parseNavTimeout(value(i++, a));
    else if (a === "--settle-frames") out.settleFrames = parseSettleFrames(value(i++, a));
    else if (!a.startsWith("--") && !out.pagePath) out.pagePath = a;
    else throw new Error(`unknown argument ${shown(a)}`);
  }
  if (!out.pagePath || Boolean(out.themeFile) === out.builtin) throw new Error("one page and exactly one of --theme or --builtin");
  return out;
}

async function main(argv) {
  if (argv[0] === "--self-check" && argv.length === 2) return selfCheck(argv[1]);
  let args;
  try {
    args = parsePaletteArgs(argv);
  } catch (e) {
    console.error(`palette: ${e.message}\n${USAGE}`);
    return 2;
  }
  let theme = null;
  if (args.themeFile) {
    try {
      theme = loadTheme({ file: args.themeFile });
    } catch (e) {
      console.error(`palette: ${e.message}`);
      return 2;
    }
  }
  const result = await checkPage(args.pagePath, theme, args);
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
