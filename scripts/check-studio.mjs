#!/usr/bin/env node
// Automated Headless Chrome Visual QA & Strict Content Correctness Gate for Studio pages.
//
//   node scripts/check-studio.mjs <page.html> [--shots <dir>] [--fast] [--all-steps] [--nav-timeout <ms>]
//                                 [--review-shots] [--model <model.mjs>]
//
// --review-shots (needs --shots) also writes <shots>/review/: every step of every variant at
// 1280x800 in light theme, step 0 and the last step of every variant in dark theme, contact sheets of
// at most four tiles, and manifest.json listing every tile and sheet with its SHA-256. With
// phoneView, every step of every variant at 393x852 too, six tiles to a sheet.
//
// --model <model.mjs> checks the narration against the model (scripts/lib/narration-audit.mjs): every
// number in a step's narration and callouts must be a model value at that step in every variant, a
// model constant or a number in the model's header; a challenge whose prompt pins a control ("keep
// Issues at 8") must accept only that value; every challenge must be solvable in every variant; and
// the page must embed this model. With --shots it writes <shots>/review/model-table.json.
//
// --nav-timeout is how long each page load may take, in milliseconds (default 20000); 0 is refused,
// although Puppeteer would read it as no limit.
//
// Exits 0 with "studio: passed" when every invariant holds, or exits 1 listing every failure.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import puppeteer from "puppeteer-core";
import { chromePath } from "./lib/browser.mjs";
import { frameShots, pageSchemes, readStudioConfig } from "./lib/studio-config.mjs";
import { computeContentSha256 } from "./lib/content-hash.mjs";
import { renderSheet, sheetLayout } from "./lib/contact-sheet.mjs";
import { auditChallenges, auditNumbers, headerNumbers, modelConstants, modelTable } from "./lib/narration-audit.mjs";
import { safeScript, stripExports } from "../src/studio/director.mjs";

export const CHECK_STAMP_FILE = ".studio-check.json";
// The CLI reads this line as text to tell an install whose gate checks 3D callouts at phone sizes and
// shoots 3D phone tiles (rp1-home#3595) from one that does not.
export const ENGINE_A_PHONE_CHECKS = true;
export const BAD_VALUE_RE = /(?:^|[^A-Za-z0-9_])(?:-?Infinity|NaN|undefined)(?:$|[^A-Za-z0-9_])/;

export function normalizeEngineId(engine) {
  if (!engine) return "A";
  const norm = String(engine).trim().toLowerCase();
  if (norm === "c" || norm === "engine-c" || norm === "engine_c" || norm === "2d") return "C";
  return "A";
}

/**
 * Strict telemetry hygiene predicate.
 * Rejects null/undefined, blank/whitespace-only strings, any `?` placeholder (e.g. `?`, `? %`),
 * and any NaN / undefined / Infinity / -Infinity token.
 */
export function isBadTelemetryValue(value) {
  if (value === null || value === undefined) return true;
  const str = String(value).trim();
  if (str.length === 0) return true;
  if (str.includes("?")) return true;
  if (BAD_VALUE_RE.test(str)) return true;
  return false;
}

function boxesOverlap(a, b) {
  return !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
}

/**
 * Checks whether any rendered callout box overlaps visible Director chrome
 * (`#sd-subtitle`, `#sd-challenge`, `.sd-dock`) beyond `tolerance` pixels on both axes.
 */
export function checkCalloutChromeOverlap(callouts, chromeRects, tolerance = 2) {
  const conflicts = [];
  if (!Array.isArray(callouts) || !Array.isArray(chromeRects)) return conflicts;

  for (const box of callouts) {
    if (!box || !(box.w > 0) || !(box.h > 0)) continue;
    for (const chrome of chromeRects) {
      if (!chrome || !(chrome.w > 0) || !(chrome.h > 0)) continue;
      const overlapX = Math.min(box.x + box.w, chrome.x + chrome.w) - Math.max(box.x, chrome.x);
      const overlapY = Math.min(box.y + box.h, chrome.y + chrome.h) - Math.max(box.y, chrome.y);
      if (overlapX > tolerance && overlapY > tolerance) {
        conflicts.push({
          calloutLabel: box.label ?? "",
          calloutTarget: box.target ?? "",
          chromeName: chrome.name ?? "chrome",
          overlapX: Math.round(overlapX * 10) / 10,
          overlapY: Math.round(overlapY * 10) / 10,
          message: `callout "${box.label ?? box.target ?? ""}" overlaps ${chrome.name ?? "chrome"} by ${Math.round(overlapX)}x${Math.round(overlapY)}px`,
        });
      }
    }
  }
  return conflicts;
}

/**
 * Identifies keys whose default values differ across variants.
 */
export function computeVariantKeys(variants) {
  if (!Array.isArray(variants) || variants.length < 2) return [];
  const allKeys = new Set();
  for (const v of variants) {
    if (v?.defaults && typeof v.defaults === "object") {
      for (const k of Object.keys(v.defaults)) allKeys.add(k);
    }
  }
  const diffKeys = [];
  const firstDefaults = variants[0]?.defaults || {};
  for (const k of allKeys) {
    const first = firstDefaults[k];
    if (variants.some((v) => v?.defaults?.[k] !== first)) {
      diffKeys.push(k);
    }
  }
  return diffKeys;
}

/**
 * Fails if ANY step's `sim` patch explicitly overrides a distinguishing variant key,
 * preventing active variant pill desync.
 */
export function checkVariantOverrideConflict(stepsMeta, variantKeys) {
  const conflicts = [];
  const keySet =
    variantKeys instanceof Set
      ? variantKeys
      : new Set(Array.isArray(variantKeys) ? variantKeys : []);
  if (keySet.size === 0 || !Array.isArray(stepsMeta)) return conflicts;

  for (let i = 0; i < stepsMeta.length; i++) {
    const step = stepsMeta[i];
    if (!step) continue;
    const stepIdx = typeof step.step === "number" ? step.step : i;
    const simKeys = Array.isArray(step.simKeys)
      ? step.simKeys
      : step.sim && typeof step.sim === "object"
        ? Object.keys(step.sim)
        : [];
    for (const key of simKeys) {
      if (keySet.has(key)) {
        conflicts.push({
          step: stepIdx,
          key,
          message: `step ${stepIdx}: step.sim explicitly overrides variant key "${key}" (causes variant pill desync)`,
        });
      }
    }
  }
  return conflicts;
}

/**
 * Pure step-level correctness & content audit.
 * Used both by headless Chrome QA (`auditViewport`) and unit tests (`check-studio.test.mjs`).
 */
export function auditStepMeta(stepMeta, context = {}) {
  const failures = [];
  if (!stepMeta || typeof stepMeta !== "object") return failures;

  const stepIdx = typeof stepMeta.step === "number" ? stepMeta.step : 0;
  const prefix = `step ${stepIdx}`;
  const engine = normalizeEngineId(context.engine);
  const maxCallouts = engine === "C" ? 1 : 2;

  // 1. Raw callout budget (BEFORE silent truncation)
  const declaredCallouts = Array.isArray(stepMeta.callouts) ? stepMeta.callouts : [];
  const rawCalloutCount =
    typeof stepMeta.rawCalloutCount === "number"
      ? stepMeta.rawCalloutCount
      : declaredCallouts.length;
  if (rawCalloutCount > maxCallouts) {
    failures.push(
      `${prefix}: raw callout budget exceeded for Engine ${engine} (${rawCalloutCount} > ${maxCallouts})`,
    );
  }

  // 2. Strict ID validation against registeredIds (focus, reveal, callout targets)
  const registeredSet =
    context.registeredIds instanceof Set
      ? context.registeredIds
      : Array.isArray(context.registeredIds) && context.registeredIds.length > 0
        ? new Set(context.registeredIds)
        : null;

  if (registeredSet && registeredSet.size > 0) {
    for (const id of Array.isArray(stepMeta.focus) ? stepMeta.focus : []) {
      if (!registeredSet.has(id)) {
        failures.push(`${prefix}: unknown focus ID "${id}" (not in registeredIds)`);
      }
    }
    for (const id of Array.isArray(stepMeta.reveal) ? stepMeta.reveal : []) {
      if (!registeredSet.has(id)) {
        failures.push(`${prefix}: unknown reveal ID "${id}" (not in registeredIds)`);
      }
    }
    for (const c of declaredCallouts) {
      const target = typeof c === "string" ? c : c?.target;
      if (target && !registeredSet.has(target)) {
        failures.push(`${prefix}: unknown callout target "${target}" (not in registeredIds)`);
      }
    }
  }

  // 3. Strict camera preset validation
  const presetSet =
    context.cameraPresets instanceof Set
      ? context.cameraPresets
      : Array.isArray(context.cameraPresets) && context.cameraPresets.length > 0
        ? new Set(context.cameraPresets)
        : null;
  const cameraPreset = stepMeta.cameraPreset ?? stepMeta.camera?.preset;
  if (presetSet && presetSet.size > 0 && typeof cameraPreset === "string" && cameraPreset.length > 0) {
    if (!presetSet.has(cameraPreset)) {
      failures.push(`${prefix}: unknown camera preset "${cameraPreset}" (not in cameraPresets)`);
    }
  }

  // 4. Rendered callout visibility, bounds, pairwise overlap & chrome overlap
  if (Array.isArray(stepMeta.visibleCallouts)) {
    const visibleCallouts = stepMeta.visibleCallouts;
    if (visibleCallouts.length > maxCallouts) {
      failures.push(
        `${prefix}: visible callout budget exceeded for Engine ${engine} (${visibleCallouts.length} > ${maxCallouts})`,
      );
    }

    const expectedCount = Math.min(declaredCallouts.length, 2);
    if (visibleCallouts.length < expectedCount) {
      const visibleTargets = new Set(visibleCallouts.map((c) => c?.target).filter(Boolean));
      const missing = declaredCallouts
        .slice(0, expectedCount)
        .map((c) => (typeof c === "string" ? c : c?.target))
        .filter((t) => t && !visibleTargets.has(t));
      const detail = missing.length ? ` (missing anchors: ${missing.join(", ")})` : "";
      failures.push(
        `${prefix}: expected ${expectedCount} visible callout(s) but only ${visibleCallouts.length} projected on screen${detail}`,
      );
    }

    const vw = context.viewport?.width;
    const vh = context.viewport?.height;
    for (const box of visibleCallouts) {
      if (
        !Number.isFinite(box.x) ||
        !Number.isFinite(box.y) ||
        !Number.isFinite(box.w) ||
        !Number.isFinite(box.h) ||
        box.w <= 0 ||
        box.h <= 0
      ) {
        failures.push(`${prefix}: callout "${box.label}" has invalid box ${JSON.stringify(box)}`);
      } else if (
        Number.isFinite(vw) &&
        Number.isFinite(vh) &&
        (box.x < -1 || box.y < -1 || box.x + box.w > vw + 1 || box.y + box.h > vh + 1)
      ) {
        failures.push(
          `${prefix}: callout "${box.label}" out of viewport (${box.x},${box.y} ${box.w}x${box.h} in ${vw}x${vh})`,
        );
      }
    }

    for (let i = 0; i < visibleCallouts.length; i++) {
      for (let j = i + 1; j < visibleCallouts.length; j++) {
        if (boxesOverlap(visibleCallouts[i], visibleCallouts[j])) {
          failures.push(
            `${prefix}: callout overlap between "${visibleCallouts[i].label}" and "${visibleCallouts[j].label}"`,
          );
        }
      }
    }

    if (Array.isArray(stepMeta.chromeRects) && stepMeta.chromeRects.length > 0) {
      const chromeConflicts = checkCalloutChromeOverlap(
        visibleCallouts,
        stepMeta.chromeRects,
        context.chromeTolerance ?? 2,
      );
      for (const c of chromeConflicts) {
        failures.push(`${prefix}: ${c.message}`);
      }
    }
  }

  // 5. Strict telemetry hygiene (zero blank, `?`, NaN/undefined/Infinity)
  for (const item of Array.isArray(stepMeta.telemetry) ? stepMeta.telemetry : []) {
    if (isBadTelemetryValue(item?.value)) {
      failures.push(
        `${prefix}: telemetry "${item?.id ?? "unknown"}" has invalid/blank/placeholder value ("${item?.value ?? ""}")`,
      );
    }
    if (item?.label != null && BAD_VALUE_RE.test(String(item.label))) {
      failures.push(`${prefix}: telemetry "${item?.id ?? "unknown"}" label contains invalid token ("${item.label}")`);
    }
  }

  // 6. Variant-key override conflict (when variantKeys passed into context)
  if (context.variantKeys) {
    const conflicts = checkVariantOverrideConflict([stepMeta], context.variantKeys);
    for (const c of conflicts) {
      failures.push(c.message);
    }
  }

  // 7. TryOut challenge compilation & non-trivial arrival state
  if (stepMeta.tryOutCompiledOk === false) {
    failures.push(`${prefix}: tryOut checkSrc failed to compile`);
  }
  if (stepMeta.hasTryOut && stepMeta.challengeVerifiedOnArrival === true) {
    failures.push(`${prefix}: tryOut challenge is already verified on initial arrival (trivially pre-solved)`);
  }

  return failures;
}

/**
 * The largest page an embedding host should be asked to accept: 8 MiB (the embed cap of the hosts
 * that frame these pages). Narration is most of a page's size, so a page past it usually repeats
 * clips or carries uncompressed audio.
 */
export const PAGE_SIZE_LIMIT = 8 * 1024 * 1024;

/** Fails a built page over `max` bytes, naming both numbers. */
export function checkPageSize(bytes, max = PAGE_SIZE_LIMIT) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= max) return [];
  return [`page is ${n} bytes, over the ${max}-byte limit (8 MiB); store each narration clip once and encode it as MP3`];
}

/**
 * Play on every step: `results` holds { step, hasClip, started, status, error } per step, from a
 * real click on the step's button and a real click on Play. A step with a clip must start it.
 */
export function checkNarrationStart(results, ua = "this browser") {
  const failures = [];
  for (const r of Array.isArray(results) ? results : []) {
    if (!r || !r.hasClip || r.started) continue;
    const why = [r.status ?? "no status", r.error].filter(Boolean).join(" ");
    failures.push(`narration step ${r.step}: clip did not start (${why}) in ${ua}`);
  }
  return failures;
}

/** Narration payloads no step reaches by default must still load: { variant, step, type, ok, code }. */
export function checkNarrationDecode(results, ua = "this browser") {
  const failures = [];
  for (const r of Array.isArray(results) ? results : []) {
    if (!r || r.ok) continue;
    failures.push(`narration ${r.variant} step ${r.step}: corrupt ${r.type || "audio"} (error ${r.code ?? "?"}) in ${ua}`);
  }
  return failures;
}

/**
 * Phone layouts: every control box { name, x, y, w, h } lies inside the viewport and is at least
 * `minSize` px in both directions (a finger needs that much).
 */
export function checkControlsInViewport(controls, viewport, minSize = 32) {
  const failures = [];
  const vw = Number(viewport?.width);
  const vh = Number(viewport?.height);
  for (const c of Array.isArray(controls) ? controls : []) {
    if (!c) continue;
    const box = `${Math.round(c.x)},${Math.round(c.y)} ${Math.round(c.w)}x${Math.round(c.h)}`;
    if (c.x < -1 || c.y < -1 || c.x + c.w > vw + 1 || c.y + c.h > vh + 1) {
      failures.push(`${c.name} is outside the viewport (${box} in ${vw}x${vh})`);
    } else if (c.w < minSize - 0.5 || c.h < minSize - 0.5) {
      failures.push(`${c.name} is ${Math.round(c.w)}x${Math.round(c.h)}, under ${minSize}x${minSize}`);
    }
  }
  return failures;
}

/** Phone layouts: no two named parts of the player overlap (by more than `tolerance` px). */
export function checkChromeOverlap(boxes, tolerance = 1) {
  const failures = [];
  const list = (Array.isArray(boxes) ? boxes : []).filter((b) => b && b.w > 0 && b.h > 0);
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ox > tolerance && oy > tolerance) {
        failures.push(`${a.name} overlaps ${b.name} by ${Math.round(ox)}x${Math.round(oy)}px`);
      }
    }
  }
  return failures;
}

/**
 * A lesson made with a phone view: every rendered diagram label { text, px } is at least `min` px
 * on screen, and the step shows at least one label (an empty stage would pass "non-blank").
 */
export function checkTextFloor(labels, min = 8) {
  const list = Array.isArray(labels) ? labels : [];
  if (list.length === 0) return ["no diagram label is rendered"];
  const failures = [];
  for (const l of list) {
    if (!(l.px >= min - 0.05)) {
      const text = String(l.text ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
      failures.push(`"${text}" at ${Number(l.px).toFixed(1)}px (min ${min})`);
    }
  }
  return failures;
}

/** The one-line hint a phone shows: which way to hold the phone for the larger diagram. */
export function expectedPhoneHint(phoneView, orientation, engine = "C") {
  if (orientation === "landscape" && phoneView) return "Turn your phone upright for a larger diagram";
  if (orientation === "portrait" && !phoneView) {
    // A 3D page keeps the model's full width upright (rp1-home#3595, M-D1).
    if (engine === "A") return "Pinch to zoom; turn sideways for a larger view";
    return "Made for a larger screen: turn your phone sideways or pinch to zoom";
  }
  return "Pinch to zoom, drag to move";
}

/** The keys whose values differ between two input objects. */
export function diffParams(a, b) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  return [...keys].filter((k) => JSON.stringify(a?.[k]) !== JSON.stringify(b?.[k])).sort();
}

/**
 * A click on a variant keeps the step's own inputs: for each { step, variant, clicked, seeked }, the
 * inputs after seeking the step and clicking the variant equal those after seeking under it.
 */
export function checkClickKeepsInputs(results) {
  const failures = [];
  for (const r of Array.isArray(results) ? results : []) {
    if (!r) continue;
    if (r.unclickable) {
      failures.push(`step ${r.step} variant ${r.variant}: the variant button is not clickable (${r.unclickable})`);
      continue;
    }
    const keys = diffParams(r.clicked, r.seeked);
    if (keys.length) failures.push(`step ${r.step} variant ${r.variant}: a click changed the step's inputs (${keys.join(", ")})`);
  }
  return failures;
}

/**
 * Extracts and parses the embedded `STUDIO_CONFIG` JSON object from a standalone Studio HTML page
 * (the last one in the page; see lib/studio-config.mjs). Returns null if not found or invalid JSON.
 */
export function parseStudioConfigFromHtml(html) {
  return readStudioConfig(html);
}

// A software renderer can take longer than 20 s to load a heavy 3D page, so the limit is a flag.
export const DEFAULT_NAV_TIMEOUT_MS = 20000;
// Node timers overflow above 2^31 - 1 ms and would then fire at once.
const MAX_NAV_TIMEOUT_MS = 2147483647;

// The digits test comes before the range test, because Number() also accepts "1e3", "0x10" and "45.0".
export function parseNavTimeout(raw) {
  const text = typeof raw === "string" ? raw : "";
  const ms = /^[0-9]+$/.test(text) ? Number(text) : NaN;
  if (!(ms >= 1 && ms <= MAX_NAV_TIMEOUT_MS)) {
    throw new Error(
      `--nav-timeout needs a whole number of milliseconds from 1 to ${MAX_NAV_TIMEOUT_MS}, not "${text}"`,
    );
  }
  return ms;
}

// The 3D settle wait counts animation frames, never seconds (rp1-home#3595): below 10 fps every frame
// moves the camera the same share of the way, so a seconds budget fails a slow node. The CLI passes
// its value from one named block; 40 frames covers a preset move (about 12-14 frames) and the fades.
export const DEFAULT_SETTLE_FRAMES = 40;
const MAX_SETTLE_FRAMES = 100000;

export function parseSettleFrames(raw) {
  const text = typeof raw === "string" ? raw : "";
  const n = /^[0-9]+$/.test(text) ? Number(text) : NaN;
  if (!(n >= 1 && n <= MAX_SETTLE_FRAMES)) {
    throw new Error(`--settle-frames needs a whole number of frames from 1 to ${MAX_SETTLE_FRAMES}, not "${text}"`);
  }
  return n;
}

// The engine the CLI's state says the lesson uses: A (3D) or C (2D).
export function parseEngineArg(raw) {
  const text = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  if (text === "A" || text === "C") return text;
  throw new Error(`--engine needs A or C, not "${String(raw ?? "").slice(0, 16)}"`);
}

export function parseArgs(argv) {
  let file = null;
  let shotsDir = null;
  let fast = false;
  let allSteps = false;
  let navTimeoutMs = DEFAULT_NAV_TIMEOUT_MS;
  let reviewShots = false;
  let modelPath = null;
  let engine = null;
  let settleFrames = DEFAULT_SETTLE_FRAMES;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--shots") {
      shotsDir = argv[++i] ?? null;
    } else if (arg === "--fast") {
      fast = true;
    } else if (arg === "--all-steps") {
      allSteps = true;
    } else if (arg === "--review-shots") {
      reviewShots = true;
    } else if (arg === "--model") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("--model needs a path to model.mjs");
      modelPath = value;
      i++;
    } else if (arg === "--nav-timeout") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--nav-timeout needs a value in milliseconds");
      }
      navTimeoutMs = parseNavTimeout(value);
      i++;
    } else if (arg.startsWith("--nav-timeout=")) {
      navTimeoutMs = parseNavTimeout(arg.slice("--nav-timeout=".length));
    } else if (arg === "--engine") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("--engine needs A or C");
      engine = parseEngineArg(value);
      i++;
    } else if (arg.startsWith("--engine=")) {
      engine = parseEngineArg(arg.slice("--engine=".length));
    } else if (arg === "--settle-frames") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("--settle-frames needs a number of frames");
      settleFrames = parseSettleFrames(value);
      i++;
    } else if (arg.startsWith("--settle-frames=")) {
      settleFrames = parseSettleFrames(arg.slice("--settle-frames=".length));
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: node scripts/check-studio.mjs <page.html> [--shots <dir>] [--fast] [--all-steps] [--nav-timeout <ms>] [--review-shots] [--model <model.mjs>] [--engine A|C] [--settle-frames <n>]",
      );
      process.exit(0);
    } else if (!arg.startsWith("--") && !file) {
      file = arg;
    }
  }
  if (reviewShots && !shotsDir) throw new Error("--review-shots needs --shots <dir>");
  return { file, shotsDir, fast, allSteps, navTimeoutMs, reviewShots, modelPath, engine, settleFrames };
}

async function launchStudioChrome() {
  try {
    return await puppeteer.launch({
      executablePath: chromePath(),
      headless: true,
      args: [
        "--allow-file-access-from-files",
        "--font-render-hinting=none",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-unsafe-swiftshader",
      ],
    });
  } catch (e) {
    const hint =
      "Chrome could not start. If running inside a sandbox, run this command outside the sandbox or in a normal terminal.";
    throw new Error(`${e?.message ?? e}\n${hint}`, { cause: e });
  }
}

async function settleFrames(page, frames = 4) {
  await page.evaluate(
    (n) =>
      new Promise((resolveFrame) => {
        let count = 0;
        const step = () => {
          count += 1;
          if (count >= n) resolveFrame();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    frames,
  );
}

async function waitForTransition(page, ms = 360) {
  await new Promise((r) => setTimeout(r, ms));
  await settleFrames(page, 4);
}

async function checkCanvasNonBlank(page, vp) {
  const canvasEl = await page.$("#studio-canvas");
  if (!canvasEl) {
    return { ok: false, reason: "Missing #studio-canvas element." };
  }

  // The canvas must fill most of the viewport: at least 80% of its width and 40% of its height
  // (on a phone held upright the scene draws in the band between the top and bottom chrome).
  const box = await canvasEl.boundingBox();
  const minW = Math.round(vp.width * 0.8);
  const minH = Math.round(vp.height * 0.4);
  if (!box || box.width < minW || box.height < minH) {
    const w = box ? Math.round(box.width) : 0;
    const h = box ? Math.round(box.height) : 0;
    return {
      ok: false,
      reason: `Canvas dimensions too small (${w}x${h}, require at least ${minW}x${minH} in the ${vp.width}x${vp.height} viewport).`,
    };
  }

  const b64 = await canvasEl.screenshot({ encoding: "base64" });
  const analysis = await page.evaluate(async (pngBase64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${pngBase64}`;
    await new Promise((res, rej) => {
      img.onload = res;
      img.onerror = rej;
    });
    const w = 160;
    const h = 100;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;

    // Measure color variety against the top-left background pixel.
    const r0 = data[0];
    const g0 = data[1];
    const b0 = data[2];
    let diffPixels = 0;
    const buckets = new Set();
    const total = w * h;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const delta = Math.abs(r - r0) + Math.abs(g - g0) + Math.abs(b - b0);
      if (delta > 14) diffPixels += 1;
      buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
    }
    return {
      diffRatio: diffPixels / total,
      colorBuckets: buckets.size,
    };
  }, b64);

  if (analysis.diffRatio < 0.004 || analysis.colorBuckets < 3) {
    return {
      ok: false,
      reason: `Canvas appears blank or flat (${(analysis.diffRatio * 100).toFixed(2)}% non-bg pixels, ${analysis.colorBuckets} color buckets).`,
    };
  }

  return { ok: true, width: Math.round(box.width), height: Math.round(box.height), ...analysis };
}

function snapMid(min, max, step) {
  const raw = (min + max) / 2;
  if (!Number.isFinite(step) || step <= 0) return raw;
  const snapped = min + Math.round((raw - min) / step) * step;
  return Math.min(max, Math.max(min, Number(snapped.toFixed(6))));
}

/**
 * The theme toggle check's [asked, expected] pairs: dark then light for a page that shows both (every page without a
 * theme), and for a one-scheme page its scheme, then the other one, which must leave the page in its scheme.
 */
export function themeToggleChecks(config) {
  const { schemes } = pageSchemes(config);
  if (schemes.length === 2) return [["dark", "dark"], ["light", "light"]];
  const only = schemes[0];
  return [[only, only], [only === "dark" ? "light" : "dark", only]];
}

// The page's opening state: controls closed, the default variant, its default scheme (light for a page without a
// theme), step 0.
async function restoreInitialState(page, defaultVariant, scheme = "light") {
  await page.evaluate((vName, s) => {
    window.__studio.toggleControls?.(false);
    if (vName) window.__studio.setVariant(vName);
    window.__studio.setTheme(s);
    window.__studio.seekStep(0);
  }, defaultVariant, scheme);
  await settleFrames(page, 4);
}

// ---- Phone layouts ----

const PHONE_CONTROLS = [
  ["#sd-prev", "prev"],
  ["#sd-play", "play"],
  ["#sd-next", "next"],
  ["#sd-variant-menu-btn", "variant menu button"],
  ["#sd-tune-btn", "Tune"],
  ["#sd-challenge-btn", "Challenge"],
  ["#sd-reset-btn", "Reset"],
  ["#sd-theme-btn", "theme"],
  ["#sd-sound-btn", "sound"],
];

// The title is measured by its text, which can overflow its own box into the telemetry beside it.
const PHONE_PARTS = [
  [".sd-title", "title", "text"],
  ["#sd-telemetry", "telemetry"],
  ["#sd-steps", "step strip"],
  ["#sd-subtitle", "narration card"],
  ["#sd-challenge", "challenge"],
  ["#sd-tune", "Tune"],
  ["#sd-variant-menu", "variant menu"],
  [".sd-dock", "dock"],
];

// Page-side helpers, installed before the page's own scripts. __studioQaPlays records every media
// play() call and how it ended, so "did the clip start" can be read on any player version.
function installPageProbes() {
  window.__studioQaRejections = [];
  window.addEventListener("unhandledrejection", (ev) => {
    const reason = ev?.reason;
    window.__studioQaRejections.push(
      reason && typeof reason === "object" && "message" in reason ? String(reason.message) : String(reason),
    );
  });
  window.__studioQaPlays = [];
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    const rec = { t: performance.now(), ok: null, error: null };
    window.__studioQaPlays.push(rec);
    let p;
    try {
      p = play.apply(this, args);
    } catch (err) {
      rec.ok = false;
      rec.error = err?.name || String(err);
      throw err;
    }
    if (p && typeof p.then === "function") {
      p.then(
        () => {
          rec.ok = true;
        },
        (err) => {
          rec.ok = false;
          rec.error = err?.name || String(err);
        },
      );
    }
    return p;
  };
  window.__studioQaBox = (el) => {
    if (!el || el.hidden) return null;
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const cs = window.getComputedStyle(n);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return null;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
  };
  // The box of an element's visible text: text can overflow the element's own box, unless the
  // element clips its overflow (an ellipsis), in which case only the part inside the box shows.
  window.__studioQaTextBox = (el) => {
    const own = window.__studioQaBox(el);
    if (!own) return null;
    const range = document.createRange();
    range.selectNodeContents(el);
    const r = range.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return null;
    let box = { x: r.left, y: r.top, w: r.width, h: r.height };
    const cs = window.getComputedStyle(el);
    if (cs.overflowX !== "visible" || cs.overflowY !== "visible") {
      const x = Math.max(box.x, own.x);
      const y = Math.max(box.y, own.y);
      const w = Math.min(box.x + box.w, own.x + own.w) - x;
      const h = Math.min(box.y + box.h, own.y + own.h) - y;
      box = w > 0 && h > 0 ? { x, y, w, h } : null;
    }
    return box;
  };
}

async function measurePhoneChrome(page) {
  return page.evaluate(
    ({ controls, parts }) => {
      const box = window.__studioQaBox;
      const out = { controls: [], parts: [] };
      for (const [sel, name] of controls) {
        const b = box(document.querySelector(sel));
        if (b) out.controls.push({ name, ...b });
      }
      for (const el of document.querySelectorAll("#sd-steps .sd-step")) {
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
        const b = box(el);
        if (b) out.controls.push({ name: `step pill ${Number(el.dataset.step) + 1}`, ...b });
      }
      const menu = document.getElementById("sd-variant-menu");
      if (menu && !menu.hidden) {
        for (const el of menu.querySelectorAll(".sd-variant-btn")) {
          el.scrollIntoView({ block: "nearest", inline: "nearest" });
          const b = box(el);
          if (b) out.controls.push({ name: `variant "${el.dataset.variant}"`, ...b });
        }
      }
      for (const [sel, name, how] of parts) {
        const el = document.querySelector(sel);
        const b = how === "text" ? window.__studioQaTextBox(el) : box(el);
        if (b) out.parts.push({ name, ...b });
      }
      return out;
    },
    { controls: PHONE_CONTROLS, parts: PHONE_PARTS },
  );
}

// Controls and overlap at a phone size, with the panels in each state a learner can put them in.
async function auditPhoneChrome(page, vp, k) {
  const failures = [];
  const check = async (stateName) => {
    await settleFrames(page, 4);
    const m = await measurePhoneChrome(page);
    for (const f of checkControlsInViewport(m.controls, vp)) failures.push(`[${vp.label}] step ${k} (${stateName}): ${f}`);
    for (const f of checkChromeOverlap(m.parts)) failures.push(`[${vp.label}] step ${k} (${stateName}): ${f}`);
  };
  const has = (sel) => page.evaluate((s) => Boolean(window.__studioQaBox(document.querySelector(s))), sel);

  await check("default");
  const canSetCaptions = await page.evaluate(() => typeof window.__studio.setCaptions === "function");
  if (canSetCaptions) {
    const wasOpen = await page.evaluate(() => window.__studio.state().captionsOpen);
    await page.evaluate((open) => window.__studio.setCaptions(open), !wasOpen);
    await check(wasOpen ? "narration collapsed" : "narration expanded");
    await page.evaluate((open) => window.__studio.setCaptions(open), wasOpen);
  }
  if (await has("#sd-tune-btn")) {
    await page.evaluate(() => window.__studio.toggleControls(true));
    await check("Tune open");
    await page.evaluate(() => window.__studio.toggleControls(false));
  }
  if (await has("#sd-variant-menu-btn")) {
    await page.click("#sd-variant-menu-btn");
    await check("variant menu open");
    if (await page.evaluate(() => !document.getElementById("sd-variant-menu")?.hidden)) {
      await page.click("#sd-variant-menu-btn");
    }
  }
  await settleFrames(page, 2);
  return failures;
}

// A sideways swipe on the narration card changes the step (a real touch drag), and back again.
async function auditSwipe(page, vp, stepCount) {
  if (stepCount < 3) return [];
  await page.evaluate(() => window.__studio.seekStep(1));
  await settleFrames(page, 4);
  const card = await page.evaluate(() => window.__studioQaBox(document.getElementById("sd-subtitle")));
  if (!card) return [`[${vp.label}] swipe: the narration card is not shown`];
  const y = card.y + card.h / 2;
  const drag = async (fromX, toX) => {
    await page.touchscreen.touchStart(fromX, y);
    for (let i = 1; i <= 6; i++) await page.touchscreen.touchMove(fromX + ((toX - fromX) * i) / 6, y);
    await page.touchscreen.touchEnd();
    await settleFrames(page, 4);
    return page.evaluate(() => window.__studio.state().step);
  };
  const cx = card.x + card.w / 2;
  const failures = [];
  const afterLeft = await drag(cx + 60, cx - 60);
  if (afterLeft !== 2) failures.push(`[${vp.label}] swipe: a 120 px swipe left on the narration card left the step at ${afterLeft} (expected 2)`);
  const afterRight = await drag(cx - 60, cx + 60);
  if (afterRight !== afterLeft - 1) {
    failures.push(`[${vp.label}] swipe: a 120 px swipe right on the narration card left the step at ${afterRight} (expected ${afterLeft - 1})`);
  }
  return failures;
}

async function auditPhoneHint(page, vp, phoneView, engine) {
  const orientation = vp.height >= vp.width ? "portrait" : "landscape";
  const expected = expectedPhoneHint(phoneView, orientation, engine);
  const hint = await page.evaluate(() => {
    const el = document.getElementById("sd-phone-hint");
    return { shown: Boolean(window.__studioQaBox(el)), text: el ? el.textContent.trim() : null };
  });
  if (!hint.shown) return [`[${vp.label}] phone hint is not shown (expected "${expected}")`];
  if (hint.text !== expected) return [`[${vp.label}] phone hint says "${hint.text}" (expected "${expected}")`];
  return [];
}

// Waits until the Engine C camera has stopped moving: two successive frames give the same transform.
async function waitCameraSettled(page, timeoutMs = 3000) {
  await page
    .waitForFunction(
      () =>
        new Promise((resolveFrame) => {
          const read = () => document.querySelector("svg.ec-svg > g.ec-world")?.getAttribute("transform") ?? "";
          const first = read();
          requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame(read() === first)));
        }),
      { timeout: timeoutMs, polling: 50 },
    )
    .catch(() => {});
}

// With --engine from the CLI, the page must have mounted its scene and agree on its engine, and an
// Engine A page must publish its settle signal (rp1-home#3595). Returns at most one failure line.
export function checkEngineContract(diag, engine) {
  if (!engine) return [];
  const d = diag && typeof diag === "object" ? diag : {};
  const shown = (v) => JSON.stringify(v === undefined ? null : typeof v === "string" ? v.slice(0, 16) : v);
  if (d.mounted !== true) {
    return [`the page did not mount its scene (diagnostics().mounted is ${shown(d.mounted)})`];
  }
  const kind = typeof d.engineKind === "string" ? d.engineKind.trim().toUpperCase() : "";
  if (kind !== engine) {
    return [`--engine ${engine}, but the page reports engineKind ${shown(d.engineKind)}`];
  }
  if (engine === "A" && typeof d.cameraSettled !== "boolean") {
    return ["--engine A, but the page has no Engine A settle signal (__STUDIO_ENGINE_A); the page was built by a Visualize install without it"];
  }
  return [];
}

// Runs in the page: polls Engine A's settle signal once per animation frame, for at most `max` frames
// or `wallMs` of wall time (a transport limit under the protocol timeout, never the budget), whichever
// ends first. Returns the frames waited and the wall time they took.
// Runs in the page (page.evaluate serializes it), so it names nothing from this module: the 150000 default matches
// NO_FRAME_LIMIT_MS, which waitStageSettled passes.
export function pollEngineASettled({ max, wallMs, stallMs = 150000 }) {
  return new Promise((resolveWait) => {
    const start = performance.now();
    let frames = 0;
    let done = false;
    const finish = (settled) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveWait({ settled, frames, elapsedMs: performance.now() - start });
    };
    const settledNow = () => {
      try {
        return window.__studio?.diagnostics?.()?.cameraSettled === true;
      } catch {
        return false;
      }
    };
    // A chunk in which no frame comes at all (a starved renderer) ends at stallMs, below Puppeteer's 180 s protocol
    // timeout, instead of crashing the gate (rp1-home#3595 Task 5). A frame slower than wallMs still counts: the wall
    // limit is checked only when a frame is drawn, so a slow page is never failed by the clock.
    const timer = setTimeout(() => finish(false), Math.max(wallMs, stallMs));
    timer?.unref?.(); // Node only (a test's fake page): a poll the test abandoned does not hold the process open
    // A frame counts when it is drawn (its callback runs), so a chunk in which no frame came reports 0 frames, which
    // ends waitStageSettled's loop.
    const tick = (drawn) => {
      if (done) return;
      if (drawn) frames += 1;
      if (settledNow()) return finish(true);
      if (frames >= max || performance.now() - start >= wallMs) return finish(false);
      requestAnimationFrame(() => tick(true));
    };
    tick(false);
  });
}

// The longest a settle poll waits for a single frame before it ends the chunk with none: below Puppeteer's default
// protocolTimeout (180 s), so a renderer that has stopped drawing gives an unsettled wait, not a crashed gate.
const NO_FRAME_LIMIT_MS = 150000;

// Waits for the stage to settle before a step audit, a gate shot or a review tile. Engine C keeps its
// SVG comparison; Engine A polls its settle signal with a budget in frames. Returns { settled, frames,
// ms }; a page that draws no frame for a whole chunk ends the wait unsettled.
export async function waitStageSettled(page, engine, settleFrames = DEFAULT_SETTLE_FRAMES, chunkMs = 20000) {
  if (engine !== "A") {
    const t0 = Date.now();
    await waitCameraSettled(page);
    return { settled: true, frames: 0, ms: Date.now() - t0 };
  }
  let frames = 0;
  let ms = 0;
  for (;;) {
    const r = await page.evaluate(pollEngineASettled, { max: settleFrames - frames, wallMs: chunkMs, stallMs: NO_FRAME_LIMIT_MS });
    frames += r.frames;
    ms += r.elapsedMs;
    if (r.settled) return { settled: true, frames, ms };
    if (frames >= settleFrames || r.frames === 0) return { settled: false, frames, ms };
  }
}

// Per-viewport settle record: how many waits, the frames and wall time they took, and timeouts.
export function newSettleStats() {
  return { waits: 0, frames: 0, ms: 0, timeouts: 0 };
}

export function addSettle(stats, wait) {
  stats.waits += 1;
  stats.frames += wait.frames;
  stats.ms += wait.ms;
  if (!wait.settled) stats.timeouts += 1;
}

export function settleNote(label, stats) {
  const fps = stats.ms > 0 && stats.frames > 0 ? (stats.frames / (stats.ms / 1000)).toFixed(2) : "n/a";
  return `settle ${label}: ${stats.waits} waits, ${stats.frames} frames in ${(stats.ms / 1000).toFixed(1)} s (${fps} fps), ${stats.timeouts} timeouts`;
}

// The rendered diagram labels inside the stage, with their on-screen size (font size x screen scale).
async function measureDiagramLabels(page) {
  return page.evaluate(() => {
    const stage = document.querySelector(".sd-stage")?.getBoundingClientRect();
    const out = [];
    for (const el of document.querySelectorAll("svg.ec-svg text")) {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) continue;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (stage && (cx < stage.left || cx > stage.right || cy < stage.top || cy > stage.bottom)) continue;
      const ctm = el.getScreenCTM();
      const px = parseFloat(window.getComputedStyle(el).fontSize) * (ctm ? Math.hypot(ctm.a, ctm.b) : 1);
      out.push({ text: el.textContent || "", px });
    }
    return out;
  });
}

// ---- Narration ----

// Play on every step, as a learner does it: a real click on the step's button, then on Play. A clip
// that does not start within 4 s fails. "Started" is the player's own status where it reports one,
// else a play() call on a media element that resolved after the click.
/** Which steps have a narration clip under `variant`, read from the page's config (any voice shape). */
export function clipSteps(voice, variant, stepCount) {
  const none = Array.from({ length: stepCount }, () => false);
  if (!voice || typeof voice !== "object") return none;
  const pool = Array.isArray(voice.pool) ? voice.pool : null;
  const map = voice.variants && typeof voice.variants === "object" ? voice.variants : voice;
  const list =
    (Array.isArray(map?.[variant]) && map[variant]) ||
    (Array.isArray(voice) ? voice : null) ||
    Object.values(map).find((v) => Array.isArray(v)) ||
    null;
  if (!list) return none;
  return none.map((_, k) => {
    const clip = list[k];
    if (!clip) return false;
    if (pool && "src" in clip) return Number.isInteger(clip.src) && Boolean(pool[clip.src]?.audio);
    return Boolean(clip.audio);
  });
}

async function auditNarrationStart(page, vp, stepCount, ua, hasClips) {
  if (!hasClips.some(Boolean)) return [];
  const results = [];
  for (let k = 0; k < stepCount; k++) {
    if (!hasClips[k]) continue;
    const pill = `#sd-steps .sd-step[data-step="${k}"]`;
    await page.evaluate((sel) => document.querySelector(sel)?.scrollIntoView({ block: "nearest", inline: "center" }), pill);
    await page.click(pill);
    await settleFrames(page, 3);
    const t0 = await page.evaluate(() => performance.now());
    await page.click("#sd-play");
    const res = await page
      .waitForFunction(
        ({ since, step }) => {
          const st = window.__studio.state();
          // The clip must be this step's: a player that jumps elsewhere and plays that clip fails.
          if (st.step !== step) return false;
          if (st.narration?.status === "playing") return { started: true };
          if (st.narration?.status === "failed") return { started: false, status: "failed", error: st.narration.error };
          if (window.__studioQaPlays.some((p) => p.t >= since && p.ok === true)) return { started: true };
          return false;
        },
        { timeout: 4000, polling: 50 },
        { since: t0, step: k },
      )
      .then((h) => h.jsonValue())
      .catch(() => null);
    const detail = res ?? (await page.evaluate(({ since, step }) => {
      const st = window.__studio.state();
      const plays = window.__studioQaPlays.filter((p) => p.t >= since);
      const status = st.narration?.status ?? (plays.length ? "play() did not resolve" : "no play() call");
      return {
        started: false,
        status: st.step === step ? status : `${status}, on step ${st.step}`,
        error: st.narration?.error ?? plays.at(-1)?.error ?? null,
        currentStep: st.step,
      };
    }, { since: t0, step: k }));
    results.push({ step: k, hasClip: Boolean(hasClips[k]), ...detail });
    if (await page.evaluate(() => window.__studio.state().playing)) await page.click("#sd-play");
  }
  await page.evaluate(() => window.__studio.seekStep(0));
  return checkNarrationStart(results, ua).map((f) => `[${vp.label}] ${f}`);
}

// Every distinct narration payload in the page that no step reaches under the default variant must
// still load in this browser (a variant's own clips are played only when a learner picks it).
function narrationPayloads(voice, defaultVariant) {
  if (!voice || typeof voice !== "object") return [];
  const pool = Array.isArray(voice.pool) ? voice.pool : null;
  const lists = voice.variants && typeof voice.variants === "object" ? voice.variants : voice;
  const items = [];
  for (const [variant, list] of Object.entries(lists)) {
    if (!Array.isArray(list)) continue;
    list.forEach((clip, step) => {
      if (!clip) return;
      const entry = pool ? (Number.isInteger(clip.src) ? pool[clip.src] : null) : clip;
      if (!entry?.audio) return;
      items.push({ variant, step, type: entry.type || "audio/mpeg", audio: String(entry.audio) });
    });
  }
  const reached = new Set(items.filter((i) => i.variant === defaultVariant).map((i) => `${i.type}|${i.audio}`));
  const seen = new Set();
  return items.filter((i) => {
    const key = `${i.type}|${i.audio}`;
    if (reached.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function auditNarrationDecode(page, vp, voice, defaultVariant, ua) {
  const items = narrationPayloads(voice, defaultVariant);
  if (!items.length) return [];
  const results = await page.evaluate(async (list) => {
    const out = [];
    for (const it of list) {
      const el = new Audio();
      const src = it.audio.startsWith("data:") ? it.audio : `data:${it.type};base64,${it.audio}`;
      const r = await new Promise((done) => {
        const timer = setTimeout(() => done({ ok: false, code: "timeout" }), 4000);
        el.onloadedmetadata = () => {
          clearTimeout(timer);
          done({ ok: true });
        };
        el.onerror = () => {
          clearTimeout(timer);
          done({ ok: false, code: el.error?.code ?? "?" });
        };
        el.preload = "auto";
        el.src = src;
        el.load();
      });
      out.push({ variant: it.variant, step: it.step, type: it.type, ...r });
    }
    return out;
  }, items);
  return checkNarrationDecode(results, ua).map((f) => `[${vp.label}] ${f}`);
}

// ---- Variant clicks ----

// Clicks a variant the way a learner does: on a phone, through the variant menu. Returns an error
// string when the button is not the element at its own centre (covered, or off screen).
async function clickVariant(page, name) {
  const viaMenu = await page.evaluate(() => Boolean(window.__studioQaBox(document.getElementById("sd-variant-menu-btn"))));
  if (viaMenu && (await page.evaluate(() => document.getElementById("sd-variant-menu")?.hidden !== false))) {
    await page.click("#sd-variant-menu-btn");
    await settleFrames(page, 2);
  }
  const sel = `button.sd-variant-btn[data-variant="${String(name).replace(/["\\]/g, "\\$&")}"]`;
  const hit = await page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return "missing";
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
    const b = window.__studioQaBox(el);
    if (!b) return "not shown";
    const top = document.elementFromPoint(b.x + b.w / 2, b.y + b.h / 2);
    return top && (top === el || el.contains(top)) ? null : `covered by ${top ? top.id || top.className || top.tagName : "nothing"}`;
  }, sel);
  if (hit) return hit;
  await page.click(sel);
  await settleFrames(page, 3);
  return null;
}

// For each step and variant: the inputs after seeking the step under the default variant and then
// clicking the variant must equal the inputs after seeking the step under that variant.
async function auditClickKeepsInputs(page, stepCount, variantNames) {
  const results = [];
  if (variantNames.length < 2) return results;
  const defaultVariant = variantNames[0];
  for (let k = 0; k < stepCount; k++) {
    for (const v of variantNames) {
      await page.evaluate(({ d, k }) => {
        window.__studio.setVariant(d);
        window.__studio.seekStep(k);
      }, { d: defaultVariant, k });
      await settleFrames(page, 2);
      const unclickable = await clickVariant(page, v);
      if (unclickable) {
        results.push({ step: k, variant: v, unclickable });
        continue;
      }
      const clicked = await page.evaluate(() => window.__studio.state().params);
      const seeked = await page.evaluate(({ v, k }) => {
        window.__studio.setVariant(v);
        window.__studio.seekStep(k);
        return window.__studio.state().params;
      }, { v, k });
      results.push({ step: k, variant: v, clicked, seeked });
    }
  }
  return results;
}

// The first stage of the challenge sweep in learner order: seek the challenge step under the default
// variant, then click one variant. Prints which single clicks complete each challenge. Each probe
// gets a fresh page, because a verified challenge stays verified.
async function learnerOrderChallengeNotes(browser, url, vp, tryOutSteps, variantNames, navTimeoutMs = DEFAULT_NAV_TIMEOUT_MS) {
  const notes = [];
  if (!tryOutSteps.length || variantNames.length < 2) return notes;
  const defaultVariant = variantNames[0];
  for (const k of tryOutSteps) {
    const completes = [];
    for (const v of variantNames) {
      const page = await browser.newPage();
      try {
        await page.evaluateOnNewDocument(installPageProbes);
        await page.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: 1, isMobile: Boolean(vp.phone), hasTouch: Boolean(vp.phone) });
        await page.goto(url, { waitUntil: "load", timeout: navTimeoutMs });
        await page.waitForFunction(() => Boolean(window.__studio), { timeout: 6000 });
        await page.evaluate(({ d, k }) => {
          window.__studio.setVariant(d);
          window.__studio.seekStep(k);
        }, { d: defaultVariant, k });
        await settleFrames(page, 3);
        if (!(await clickVariant(page, v)) && (await page.evaluate(() => Boolean(window.__studio.state().challenge?.verified)))) {
          completes.push(v);
        }
      } finally {
        await page.close();
      }
    }
    notes.push(
      completes.length
        ? `challenge step ${k}: a click on ${completes.map((v) => `"${v}"`).join(" or ")} completes it`
        : `challenge step ${k}: no single variant click completes it (the learner also needs Tune)`,
    );
  }
  return notes;
}

export const REVIEW_DIR = "review";
export const REVIEW_VIEWPORT = Object.freeze({ label: "1280x800", width: 1280, height: 800 });
export const REVIEW_PHONE_VIEWPORT = Object.freeze({ label: "393x852", width: 393, height: 852, phone: true });

// The review tiles in sheet order: tiles in the page's default scheme by variant then step, then tiles in
// each other scheme the page shows (step 0 and the last step of each variant), then phone tiles by
// variant then step, in the default scheme. Each tile is named and recorded by the scheme it shows; a
// page without a theme shows light then dark, as before. A page without variants counts as one variant
// named "default". File names use the variant's index, because names are free text.
export function reviewTilePlan({ stepCount, variantNames, phoneView, schemes = ["light", "dark"], defaultScheme = "light", engine = null }) {
  const variants = variantNames.length ? variantNames : ["default"];
  const last = Math.max(0, stepCount - 1);
  const others = schemes.filter((s) => s !== defaultScheme);
  const primary = [];
  const second = [];
  const phone = [];
  variants.forEach((variant, vi) => {
    for (let k = 0; k < stepCount; k++) {
      primary.push({ file: `${REVIEW_DIR}/step${k}-v${vi}-${defaultScheme}.png`, step: k, variant, variantIndex: vi, theme: defaultScheme, viewport: REVIEW_VIEWPORT.label });
    }
    for (const scheme of others) {
      for (const k of last > 0 ? [0, last] : [0]) {
        second.push({ file: `${REVIEW_DIR}/step${k}-v${vi}-${scheme}.png`, step: k, variant, variantIndex: vi, theme: scheme, viewport: REVIEW_VIEWPORT.label });
      }
    }
    // Phone tiles: every step of every variant with a phone view. An Engine A lesson has no phone
    // view but fits an upright phone (rp1-home#3595): every step of its first variant and the last
    // step of each other one. Always in the default scheme (a one-scheme theme ignores setTheme).
    const phoneSteps = phoneView
      ? Array.from({ length: stepCount }, (_, k) => k)
      : engine === "A"
        ? vi === 0
          ? Array.from({ length: stepCount }, (_, k) => k)
          : stepCount > 0 ? [last] : []
        : [];
    for (const k of phoneSteps) {
      phone.push({ file: `${REVIEW_DIR}/phone-step${k}-v${vi}.png`, step: k, variant, variantIndex: vi, theme: defaultScheme, viewport: REVIEW_PHONE_VIEWPORT.label });
    }
  });
  return { desktop: [...primary, ...second], phone };
}

// Captures the review tiles, each variant on a freshly loaded page (the player keeps a solved
// challenge solved across variants, so a reused page would show "Verified" in later shots), then the
// contact sheets and review/manifest.json. Every page load takes the gate's navigation timeout.
// Returns { failures, files, manifestSha256 }; `files` are every PNG written.
async function captureReviewShots(browser, url, { shotsDir, parsedConfig, navTimeoutMs, engine = null, settleBudget = DEFAULT_SETTLE_FRAMES }) {
  const failures = [];
  const files = [];
  const settle = newSettleStats();
  const reviewDir = join(shotsDir, REVIEW_DIR);
  rmSync(reviewDir, { recursive: true, force: true });
  mkdirSync(reviewDir, { recursive: true });

  const stepCount = Array.isArray(parsedConfig?.steps) ? parsedConfig.steps.length : 0;
  const variantNames = (Array.isArray(parsedConfig?.variants) ? parsedConfig.variants : [])
    .map((v) => String(v?.name ?? ""))
    .filter(Boolean);
  const phoneView = parsedConfig?.phoneView === true;
  const { schemes, defaultScheme } = pageSchemes(parsedConfig);
  const plan = reviewTilePlan({ stepCount, variantNames, phoneView, schemes, defaultScheme, engine });

  async function shootVariant(vp, vi, tiles) {
    const page = await browser.newPage();
    const errs = [];
    page.on("pageerror", (err) => errs.push(`pageerror: ${err?.message ?? String(err)}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") errs.push(`console.error: ${msg.text()}`);
    });
    try {
      await page.evaluateOnNewDocument(installPageProbes);
      await page.setViewport({
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        isMobile: Boolean(vp.phone),
        hasTouch: Boolean(vp.phone),
      });
      await page.goto(url, { waitUntil: "load", timeout: navTimeoutMs });
      await page.waitForFunction(() => Boolean(window.__studio), { timeout: 6000 });
      await page.evaluate(() => document.fonts?.ready).catch(() => {});
      await settleFrames(page, 6);
      // The variant first, then each step: the step's own inputs then hold under the variant.
      if (variantNames.length) {
        await page.evaluate((name) => window.__studio.setVariant(name), variantNames[vi]);
      }
      for (const tile of tiles) {
        await page.evaluate(
          ({ step, theme }) => {
            window.__studio.toggleControls?.(false);
            window.__studio.setTheme(theme);
            window.__studio.seekStep(step);
          },
          tile,
        );
        await waitForTransition(page, 380);
        if (engine === "A") {
          const wait = await waitStageSettled(page, engine, settleBudget);
          addSettle(settle, wait);
          if (!wait.settled) errs.push(`step ${tile.step}: the 3D camera did not settle in ${settleBudget} frames`);
        }
        const full = join(shotsDir, tile.file);
        await page.screenshot({ path: full });
        files.push(full);
      }
      const rejections = await page.evaluate(() => window.__studioQaRejections || []);
      for (const r of rejections) errs.push(`unhandledrejection: ${r}`);
    } finally {
      await page.close();
    }
    for (const e of errs) failures.push(`[review ${vp.label} variant ${vi}] ${e}`);
  }

  const variantCount = Math.max(1, variantNames.length);
  for (let vi = 0; vi < variantCount; vi++) {
    await shootVariant(REVIEW_VIEWPORT, vi, plan.desktop.filter((t) => t.variantIndex === vi));
    const phoneTiles = plan.phone.filter((t) => t.variantIndex === vi);
    if (phoneTiles.length) await shootVariant(REVIEW_PHONE_VIEWPORT, vi, phoneTiles);
  }

  const caption = (t) => `step ${t.step} · ${t.variant} · ${t.viewport === REVIEW_VIEWPORT.label ? t.theme : "phone"}`;
  const withPaths = (tiles) => tiles.map((t) => ({ ...t, path: join(shotsDir, t.file), caption: caption(t) }));
  const manifestTiles = [];
  const manifestSheets = [];
  const sheetSets = [
    { tiles: plan.desktop, vp: REVIEW_VIEWPORT, perSheet: 4, cols: 2, prefix: "sheet" },
    { tiles: plan.phone, vp: REVIEW_PHONE_VIEWPORT, perSheet: 6, cols: 3, prefix: "phone-sheet" },
  ];
  for (const set of sheetSets) {
    const sheets = sheetLayout(withPaths(set.tiles), { perSheet: set.perSheet, cols: set.cols });
    for (let n = 0; n < sheets.length; n++) {
      const sheet = sheets[n];
      const file = `${REVIEW_DIR}/${set.prefix}-${String(n + 1).padStart(2, "0")}.png`;
      const full = join(shotsDir, file);
      await renderSheet(browser, sheet, full, { tileWidth: set.vp.width, tileHeight: set.vp.height, navTimeoutMs });
      files.push(full);
      manifestSheets.push({
        file,
        viewport: set.vp.label,
        cols: sheet.cols,
        rows: sheet.rows,
        sha256: createHash("sha256").update(readFileSync(full)).digest("hex"),
        tiles: sheet.tiles.map((t) => t.file),
      });
      for (const t of sheet.tiles) {
        manifestTiles.push({
          file: t.file,
          step: t.step,
          variant: t.variant,
          variantIndex: t.variantIndex,
          theme: t.theme,
          viewport: t.viewport,
          sheet: file,
          cell: t.cell,
          sha256: createHash("sha256").update(readFileSync(t.path)).digest("hex"),
        });
      }
    }
  }

  const manifest = {
    schema_version: 1,
    viewport: REVIEW_VIEWPORT.label,
    phone_viewport: plan.phone.length ? REVIEW_PHONE_VIEWPORT.label : null,
    // The engine the tiles were planned for; review verify expects the same phone tiles from it.
    engine: engine === "A" || engine === "C" ? engine : null,
    steps: stepCount,
    variants: variantNames.length ? variantNames : ["default"],
    schemes,
    defaultScheme,
    tiles: manifestTiles,
    sheets: manifestSheets,
  };
  const manifestText = JSON.stringify(manifest, null, 2) + "\n";
  writeFileSync(join(reviewDir, "manifest.json"), manifestText);
  return {
    failures,
    files,
    settle,
    tileCount: manifestTiles.length,
    sheetCount: manifestSheets.length,
    manifestSha256: createHash("sha256").update(manifestText).digest("hex"),
  };
}

async function auditViewport(browser, url, vp, { shotsDir, allSteps, parsedConfig, fast = false, runOnce = false, ua = "this browser", navTimeoutMs = DEFAULT_NAV_TIMEOUT_MS, engineArg = null, settleBudget = DEFAULT_SETTLE_FRAMES }) {
  const failures = [];
  const savedShots = [];
  const notes = [];
  let stepCount = 0;
  let variantNames = [];
  let phoneView = false;
  // The engine from the CLI's state when it passes --engine; a direct run detects it from the page.
  let engine = engineArg;
  const settle = newSettleStats();

  const page = await browser.newPage();
  const runtimeErrors = [];

  page.on("pageerror", (err) => {
    runtimeErrors.push(`pageerror: ${err?.message ?? String(err)}`);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      runtimeErrors.push(`console.error: ${msg.text()}`);
    }
  });

  await page.evaluateOnNewDocument(installPageProbes);

  // Phone viewports emulate a touch screen (isMobile, hasTouch), as a phone reports itself.
  await page.setViewport({
    width: vp.width,
    height: vp.height,
    deviceScaleFactor: 2,
    isMobile: Boolean(vp.phone),
    hasTouch: Boolean(vp.phone),
  });

  try {
    await page.goto(url, { waitUntil: "load", timeout: navTimeoutMs });
    await page.waitForFunction(() => Boolean(window.__studio), { timeout: 6000 }).catch(() => {});
    await page.evaluate(() => document.fonts?.ready).catch(() => {});
    await settleFrames(page, 6);

    // 1. Contract & Diagnostics check
    const contract = await page.evaluate(() => {
      const s = window.__studio;
      if (!s) return { present: false, missing: ["window.__studio"] };
      const missing = [];
      for (const fn of ["seekStep", "setVariant", "setSim", "setTheme", "state"]) {
        if (typeof s[fn] !== "function") missing.push(`__studio.${fn}`);
      }
      const steps = Array.isArray(s.steps) ? s.steps : [];
      const variants = [...document.querySelectorAll(".sd-variant-btn")]
        .map((b) => b.dataset.variant)
        .filter(Boolean);
      const domControls = [...document.querySelectorAll("input[data-control]")].map((el) => ({
        id: el.dataset.control,
        min: Number(el.min),
        max: Number(el.max),
        step: Number(el.step) || 0,
      }));
      const diag = typeof s.diagnostics === "function" ? s.diagnostics() : null;
      const detectedEngine = diag?.engine || (document.querySelector("svg.ec-svg") ? "C" : "A");

      // Verify tryOut checkSrc compilation as a fallback if diagnostics() doesn't report it
      const compiledTryOut = steps.map((st) => {
        if (!st?.tryOut) return null;
        const src = st.tryOut.checkSrc;
        if (!src) return false;
        try {
          const fn = new Function("return (" + src + ");")();
          return typeof fn === "function";
        } catch {
          return false;
        }
      });

      return {
        present: true,
        missing,
        stepsLen: steps.length,
        steps,
        variants,
        domControls,
        diag,
        detectedEngine,
        compiledTryOut,
      };
    });

    if (!contract.present || contract.missing.length) {
      failures.push(`[${vp.label}] Missing Studio contract: ${contract.missing.join(", ")}`);
      return { failures, savedShots, stepCount, variantNames, notes, phoneView, engine, settle };
    }
    // One clear line when the page disagrees with the CLI's engine, then stop: nothing below can be
    // trusted on a page that did not mount or that lacks Engine A's settle signal.
    const engineFailures = checkEngineContract(contract.diag, engineArg);
    if (engineFailures.length) {
      for (const f of engineFailures) failures.push(`[${vp.label}] ${f}`);
      return { failures, savedShots, stepCount, variantNames, notes, phoneView, engine, settle };
    }
    if (contract.stepsLen < 2) {
      failures.push(`[${vp.label}] Expected steps.length >= 2, got ${contract.stepsLen}`);
    }
    stepCount = contract.stepsLen;
    variantNames = contract.variants;
    const defaultVariant = variantNames[0] ?? null;
    engine = engineArg ?? normalizeEngineId(contract.detectedEngine);
    phoneView = parsedConfig?.phoneView === true;
    const diag = contract.diag || {};
    const diagStepsMeta = Array.isArray(diag.stepsMeta) ? diag.stepsMeta : [];
    const parsedSteps = Array.isArray(parsedConfig?.steps) ? parsedConfig.steps : [];

    // Variant-key override conflict check (prevents variant pill desync)
    const variantKeys =
      Array.isArray(diag.variantKeys) && diag.variantKeys.length > 0
        ? diag.variantKeys
        : computeVariantKeys(diag.variants ?? parsedConfig?.variants ?? []);
    const stepsForVariantCheck = Array.from({ length: stepCount }, (_, idx) => {
      const dStep = diagStepsMeta[idx];
      const pStep = parsedSteps[idx];
      const sStep = contract.steps[idx];
      return {
        step: idx,
        sim: dStep?.sim ?? pStep?.sim ?? sStep?.sim ?? {},
        simKeys: dStep?.simKeys,
      };
    });
    for (const conflict of checkVariantOverrideConflict(stepsForVariantCheck, variantKeys)) {
      failures.push(`[${vp.label}] ${conflict.message}`);
    }

    // Resolve controls list
    const controls = (
      Array.isArray(diag.controls) && diag.controls.length > 0
        ? diag.controls
        : Array.isArray(parsedConfig?.controls) && parsedConfig.controls.length > 0
          ? parsedConfig.controls
          : contract.domControls
    ).filter((c) => c && c.id && Number.isFinite(Number(c.min)) && Number.isFinite(Number(c.max)));

    // 2. Canvas dimensions & non-blank visual content
    const canvasRes = await checkCanvasNonBlank(page, vp);
    if (!canvasRes.ok) {
      failures.push(`[${vp.label}] ${canvasRes.reason}`);
    }

    // 3. Step-by-step walk: raw callout budget, anchor visibility, registered IDs, camera presets,
    //    telemetry hygiene, callout/chrome overlap, challenge compile & non-trivial arrival
    const tryOutStepIndices = [];

    for (let k = 0; k < stepCount; k++) {
      await page.evaluate((idx) => window.__studio.seekStep(idx), k);
      await settleFrames(page, 6);
      if (engine === "A") {
        const wait = await waitStageSettled(page, engine, settleBudget);
        addSettle(settle, wait);
        if (!wait.settled) failures.push(`[${vp.label}] step ${k}: the 3D camera did not settle in ${settleBudget} frames`);
      }

      const snap = await page.evaluate((phone) => {
        const st = window.__studio.state();
        const liveDiag =
          typeof window.__studio.diagnostics === "function" ? window.__studio.diagnostics() : null;
        const subEl = document.getElementById("sd-subtitle");
        const subTextEl = document.getElementById("sd-subtitle-text");
        const chEl = document.getElementById("sd-challenge");
        const chPrompt = document.getElementById("sd-challenge-prompt");
        const chStatus = document.getElementById("sd-challenge-status");
        const telEl = document.getElementById("sd-telemetry");

        const isVisibleEl = (el) => {
          if (!el || el.hidden) return false;
          const cs = window.getComputedStyle(el);
          if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) {
            return false;
          }
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };

        const chromeRects = [];
        const chromeSelectors = [
          ["#sd-subtitle", "#sd-subtitle"],
          ["#sd-challenge", "#sd-challenge"],
          [".sd-dock", ".sd-dock"],
        ];
        // At phone sizes the top chrome sits close over the stage, so callouts must clear it too.
        if (phone) {
          for (const sel of [".sd-brand", "#sd-steps", "#sd-telemetry", ".sd-utils", "#sd-tune"]) {
            chromeSelectors.push([sel, sel]);
          }
        }
        for (const [selector, name] of chromeSelectors) {
          const el = document.querySelector(selector);
          if (isVisibleEl(el)) {
            const r = el.getBoundingClientRect();
            chromeRects.push({ name, x: r.left, y: r.top, w: r.width, h: r.height });
          }
        }

        return {
          state: st,
          liveDiag,
          vw: window.innerWidth,
          vh: window.innerHeight,
          chromeRects,
          telemetryText: telEl ? telEl.textContent || "" : "",
          subtitleText: subTextEl ? subTextEl.textContent || "" : "",
          challengeVisible: Boolean(chEl && !chEl.hidden),
          challengeText:
            chEl && !chEl.hidden
              ? `${chPrompt?.textContent || ""} ${chStatus?.textContent || ""}`
              : "",
        };
      }, Boolean(vp.phone));

      const { state, liveDiag, vw, vh, chromeRects } = snap;
      if (state.step !== k) {
        failures.push(`[${vp.label}] step ${k}: seekStep(${k}) landed on step ${state.step}`);
      }

      const dStep = liveDiag?.stepsMeta?.[k] ?? diagStepsMeta[k] ?? null;
      const pStep = parsedSteps[k] ?? null;
      const sStep = contract.steps[k] ?? {};

      const declaredCallouts = Array.isArray(dStep?.callouts)
        ? dStep.callouts
        : Array.isArray(dStep?.calloutTargets) && dStep.calloutTargets.length > 0
          ? dStep.calloutTargets.map((t) => ({ target: String(t), label: String(t) }))
          : Array.isArray(sStep.callouts)
            ? sStep.callouts
            : [];
      const rawCalloutCount =
        typeof dStep?.rawCalloutCount === "number"
          ? dStep.rawCalloutCount
          : typeof pStep?.rawCalloutCount === "number"
            ? pStep.rawCalloutCount
            : declaredCallouts.length;

      const hasTryOut = Boolean(dStep?.hasTryOut ?? sStep.tryOut);
      const tryOutCompiledOk =
        typeof dStep?.tryOutCompiledOk === "boolean"
          ? dStep.tryOutCompiledOk
          : typeof dStep?.tryOutOk === "boolean"
            ? dStep.tryOutOk
            : contract.compiledTryOut[k];

      if (hasTryOut && tryOutCompiledOk !== false) {
        tryOutStepIndices.push(k);
      }

      const stepFailures = auditStepMeta(
        {
          step: k,
          tab: sStep.tab,
          title: sStep.title,
          rawCalloutCount,
          callouts: declaredCallouts,
          // Every engine at every size: a 3D scene keeps the model's full width on an upright phone
          // (rp1-home#3595, M-D1), so its callouts are held to the phone viewport too.
          visibleCallouts: Array.isArray(state.callouts) ? state.callouts : [],
          focus: dStep?.focus ?? sStep.focus ?? null,
          reveal: dStep?.reveal ?? sStep.reveal ?? null,
          camera: dStep?.camera ?? sStep.camera ?? null,
          cameraPreset: dStep?.cameraPreset ?? sStep.camera?.preset ?? null,
          telemetry: Array.isArray(state.telemetry) ? state.telemetry : [],
          hasTryOut,
          tryOutCompiledOk,
          challengeVerifiedOnArrival: Boolean(state.challenge?.verified),
          chromeRects,
        },
        {
          engine,
          registeredIds: liveDiag?.registeredIds ?? diag.registeredIds ?? null,
          cameraPresets: liveDiag?.cameraPresets ?? diag.cameraPresets ?? null,
          viewport: { width: vw, height: vh },
          chromeTolerance: 2,
        },
      );

      for (const f of stepFailures) {
        failures.push(`[${vp.label}] ${f}`);
      }

      if (BAD_VALUE_RE.test(snap.telemetryText)) {
        failures.push(
          `[${vp.label}] step ${k}: telemetry strip contains invalid token ("${snap.telemetryText.trim()}")`,
        );
      }
      if (BAD_VALUE_RE.test(snap.subtitleText)) {
        failures.push(
          `[${vp.label}] step ${k}: subtitle contains invalid token ("${snap.subtitleText.trim()}")`,
        );
      }
      if (snap.challengeVisible && BAD_VALUE_RE.test(snap.challengeText)) {
        failures.push(
          `[${vp.label}] step ${k}: challenge text contains invalid token ("${snap.challengeText.trim()}")`,
        );
      }

      if (vp.phone) {
        failures.push(...(await auditPhoneChrome(page, vp, k)));
        // A lesson made with a phone view holds its diagram labels to 8 px, measured in the band the
        // scene really gets, once the camera has settled.
        if (phoneView && engine === "C" && vp.height > vp.width) {
          await waitCameraSettled(page);
          for (const f of checkTextFloor(await measureDiagramLabels(page), 8)) {
            failures.push(`[${vp.label}] step ${k}: ${f}`);
          }
        }
      }
    }

    // Narration: once per run, with real clicks (a play() no click started is refused).
    if (runOnce) {
      const voice = parsedConfig?.voice ?? null;
      const hasClips = clipSteps(voice, defaultVariant ?? Object.keys(voice?.variants ?? {})[0], stepCount);
      failures.push(...(await auditNarrationStart(page, vp, stepCount, ua, hasClips)));
      failures.push(...(await auditNarrationDecode(page, vp, voice, defaultVariant, ua)));
    }

    if (vp.phone) {
      failures.push(...(await auditPhoneHint(page, vp, phoneView, engine)));
      failures.push(...(await auditSwipe(page, vp, stepCount)));
      await page.evaluate(() => window.__studio.seekStep(0));
      await settleFrames(page, 3);
    }

    // 4. Variant switching check
    await page.evaluate(() => window.__studio.seekStep(0));
    await settleFrames(page, 4);
    const variantSnapshots = [];
    for (const vName of variantNames) {
      await page.evaluate((v) => window.__studio.setVariant(v), vName);
      await settleFrames(page, 5);
      const vSnap = await page.evaluate(() => {
        const st = window.__studio.state();
        return {
          variant: st.variant,
          params: st.params,
          telemetry: st.telemetry,
        };
      });
      if (vSnap.variant !== vName) {
        failures.push(`[${vp.label}] variant "${vName}": state.variant was "${vSnap.variant}"`);
      }
      for (const item of vSnap.telemetry || []) {
        if (isBadTelemetryValue(item?.value)) {
          failures.push(
            `[${vp.label}] variant "${vName}": telemetry "${item?.id}" invalid ("${item?.value ?? ""}")`,
          );
        }
      }
      variantSnapshots.push(JSON.stringify({ params: vSnap.params, telemetry: vSnap.telemetry }));
    }
    if (variantNames.length >= 2 && new Set(variantSnapshots).size < 2) {
      failures.push(
        `[${vp.label}] variants (${variantNames.join(", ")}) produced identical params and telemetry`,
      );
    }
    if (defaultVariant) {
      await page.evaluate((v) => window.__studio.setVariant(v), defaultVariant);
      await settleFrames(page, 3);
    }

    // 5. Theme toggle check, for the schemes the page shows (light and dark without a theme). A
    // one-scheme page must also hold its scheme when asked for the other one.
    for (const [theme, expected] of themeToggleChecks(parsedConfig)) {
      await page.evaluate((t) => window.__studio.setTheme(t), theme);
      await settleFrames(page, 4);
      const tCheck = await page.evaluate(() => ({
        domTheme: document.documentElement.dataset.theme,
        stateTheme: window.__studio.state().theme,
      }));
      if (tCheck.domTheme !== expected || tCheck.stateTheme !== expected) {
        failures.push(
          theme === expected
            ? `[${vp.label}] setTheme("${theme}") mismatch (dom="${tCheck.domTheme}", state="${tCheck.stateTheme}")`
            : `[${vp.label}] setTheme("${theme}") left the page's one scheme "${expected}" (dom="${tCheck.domTheme}", state="${tCheck.stateTheme}")`,
        );
      }
    }

    // 6. Full Slider Min / Mid / Max Sweep on every variant
    if (controls.length > 0) {
      const variantsToSweep = variantNames.length > 0 ? variantNames : [null];
      for (const vName of variantsToSweep) {
        await page.evaluate((v) => {
          if (v) window.__studio.setVariant(v);
          window.__studio.seekStep(0);
        }, vName);
        await settleFrames(page, 2);

        for (const ctrl of controls) {
          const min = Number(ctrl.min);
          const max = Number(ctrl.max);
          const step = Number(ctrl.step) || 0;
          const mid = snapMid(min, max, step);
          const probeVals = [min, mid, max];

          for (const val of probeVals) {
            await page.evaluate(
              ({ id, v }) => window.__studio.setSim({ [id]: v }),
              { id: ctrl.id, v: val },
            );
            await settleFrames(page, 2);
            const telemetry = await page.evaluate(() => window.__studio.state().telemetry || []);
            for (const item of telemetry) {
              if (isBadTelemetryValue(item?.value)) {
                failures.push(
                  `[${vp.label}] slider sweep (${vName ?? "default"}, ${ctrl.id}=${val}): telemetry "${item?.id}" invalid ("${item?.value ?? ""}")`,
                );
              }
            }
          }

          // Restore step 0 baseline between controls
          await page.evaluate((v) => {
            if (v) window.__studio.setVariant(v);
            window.__studio.seekStep(0);
          }, vName);
        }
      }
    }

    // Restore initial state cleanly before shooting PNGs
    await restoreInitialState(page, defaultVariant, pageSchemes(parsedConfig).defaultScheme);

    // 7. Optional screenshots on primary viewport
    if (shotsDir) {
      mkdirSync(shotsDir, { recursive: true });
      // Each frame is named by the scheme it shows (scripts/lib/studio-config.mjs frameShots).
      const prefix = vp.phone ? `phone-${vp.label}-` : "";
      const captures = frameShots(parsedConfig, { stepCount, allSteps, prefix });

      for (const cap of captures) {
        await page.evaluate(
          ({ step, theme }) => {
            window.__studio.toggleControls?.(false);
            window.__studio.setTheme(theme);
            window.__studio.seekStep(step);
          },
          cap,
        );
        await waitForTransition(page, 380);
        if (engine === "A") {
          const wait = await waitStageSettled(page, engine, settleBudget);
          addSettle(settle, wait);
          if (!wait.settled) failures.push(`[${vp.label}] shot ${cap.name}: the 3D camera did not settle in ${settleBudget} frames`);
        }
        const shotPath = join(shotsDir, cap.name);
        await page.screenshot({ path: shotPath });
        savedShots.push(shotPath);
      }
    }

    // 7b. A click on a variant keeps the step's own inputs (full mode).
    if (!fast) {
      for (const f of checkClickKeepsInputs(await auditClickKeepsInputs(page, stepCount, variantNames))) {
        failures.push(`[${vp.label}] ${f}`);
      }
      await restoreInitialState(page, defaultVariant, pageSchemes(parsedConfig).defaultScheme);
    }

    // 8. Challenge reachability sweep (variants × control extremes)
    // Runs after PNG capture so latching verifiedSteps never alters unverified final-step screenshots.
    if (tryOutStepIndices.length > 0) {
      const reachVariants = variantNames.length > 0 ? variantNames : [null];
      for (const k of tryOutStepIndices) {
        const reached = await page.evaluate(
          ({ stepIdx, variantsList, ctrls }) => {
            const snapVal = (min, max, step, frac) => {
              const raw = min + (max - min) * frac;
              if (!Number.isFinite(step) || step <= 0) return raw;
              const s = min + Math.round((raw - min) / step) * step;
              return Math.min(max, Math.max(min, Number(s.toFixed(6))));
            };

            const checkVerified = () => Boolean(window.__studio.state()?.challenge?.verified);

            for (const vName of variantsList) {
              window.__studio.seekStep(stepIdx);
              if (vName) window.__studio.setVariant(vName);
              if (checkVerified()) return true;

              // Single-control sweeps across [min, 25%, mid, 75%, max]
              for (const c of ctrls) {
                const min = Number(c.min);
                const max = Number(c.max);
                const step = Number(c.step) || 0;
                for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
                  window.__studio.seekStep(stepIdx);
                  if (vName) window.__studio.setVariant(vName);
                  window.__studio.setSim({ [c.id]: snapVal(min, max, step, frac) });
                  if (checkVerified()) return true;
                }
              }

              // Multi-control combinations of extremes
              if (ctrls.length >= 2 && ctrls.length <= 5) {
                const total = 1 << ctrls.length;
                for (let mask = 0; mask < total; mask++) {
                  window.__studio.seekStep(stepIdx);
                  if (vName) window.__studio.setVariant(vName);
                  const patch = {};
                  for (let bit = 0; bit < ctrls.length; bit++) {
                    const c = ctrls[bit];
                    patch[c.id] = mask & (1 << bit) ? Number(c.max) : Number(c.min);
                  }
                  window.__studio.setSim(patch);
                  if (checkVerified()) return true;
                }
              } else if (ctrls.length > 5) {
                for (const frac of [0, 0.5, 1]) {
                  window.__studio.seekStep(stepIdx);
                  if (vName) window.__studio.setVariant(vName);
                  const patch = {};
                  for (const c of ctrls) {
                    patch[c.id] = snapVal(Number(c.min), Number(c.max), Number(c.step) || 0, frac);
                  }
                  window.__studio.setSim(patch);
                  if (checkVerified()) return true;
                }
                for (let i = 0; i < ctrls.length; i++) {
                  for (let j = i + 1; j < ctrls.length; j++) {
                    for (const vi of [Number(ctrls[i].min), Number(ctrls[i].max)]) {
                      for (const vj of [Number(ctrls[j].min), Number(ctrls[j].max)]) {
                        window.__studio.seekStep(stepIdx);
                        if (vName) window.__studio.setVariant(vName);
                        window.__studio.setSim({ [ctrls[i].id]: vi, [ctrls[j].id]: vj });
                        if (checkVerified()) return true;
                      }
                    }
                  }
                }
              }
            }
            return false;
          },
          { stepIdx: k, variantsList: reachVariants, ctrls: controls },
        );
        await settleFrames(page, 2);
        if (!reached) {
          failures.push(
            `[${vp.label}] step ${k}: tryOut challenge is unreachable across all tested variant × control min/mid/max combinations`,
          );
        }
      }
      await restoreInitialState(page, defaultVariant, pageSchemes(parsedConfig).defaultScheme);
    }

    if (runOnce && !fast) {
      notes.push(...(await learnerOrderChallengeNotes(browser, url, vp, tryOutStepIndices, variantNames, navTimeoutMs)));
    }

    // 9. Collect any unhandled promise rejections, diagnostics errors & runtime errors
    const { rejections, diagErrors } = await page.evaluate(() => ({
      rejections: window.__studioQaRejections || [],
      diagErrors:
        typeof window.__studio?.diagnostics === "function" &&
        Array.isArray(window.__studio.diagnostics()?.errors)
          ? window.__studio.diagnostics().errors
          : [],
    }));
    for (const r of rejections) {
      runtimeErrors.push(`unhandledrejection: ${r}`);
    }
    for (const e of diagErrors) {
      runtimeErrors.push(`diagnostics.error: ${e}`);
    }
    for (const err of runtimeErrors) {
      failures.push(`[${vp.label}] ${err}`);
    }
  } finally {
    await page.close();
  }

  return { failures, savedShots, stepCount, variantNames, notes, phoneView, engine, settle };
}

// Imports the model (the lesson's own code, run where the gate runs the lesson) and checks the
// page's narration and challenges against it. Returns { failures, lines, table }.
async function auditAgainstModel(html, config, absModel) {
  const failures = [];
  const lines = [];
  if (!existsSync(absModel)) {
    return { failures: [`numbers: --model file not found: ${absModel}`], lines: ["numbers: not run (no model file)"], table: null };
  }
  const src = readFileSync(absModel, "utf8");
  if (!html.includes(safeScript(stripExports(src)))) {
    failures.push(`numbers: the page does not contain this model (${absModel}); rebuild the page from it`);
  }
  let mod;
  try {
    mod = await import(`${pathToFileURL(absModel).href}?t=${Date.now()}`);
  } catch (err) {
    return { failures: [...failures, `numbers: cannot import the model: ${err?.message ?? err}`], lines: ["numbers: not run"], table: null };
  }
  if (typeof mod.simModel !== "function") {
    return { failures: [...failures, "numbers: the model exports no simModel function"], lines: ["numbers: not run"], table: null };
  }
  const numbers = auditNumbers({
    config,
    simModel: mod.simModel,
    constants: modelConstants(mod),
    headerNums: headerNumbers(src),
  });
  const variants = Array.isArray(config?.variants) && config.variants.length ? config.variants.length : 1;
  lines.push(`numbers: ${numbers.checked} checked in ${variants} variant${variants === 1 ? "" : "s"}, ${numbers.failures.length} failed`);
  failures.push(...numbers.failures.map((f) => `numbers: ${f}`));
  const challenges = auditChallenges({ config, simModel: mod.simModel });
  const pinCount = challenges.tables.reduce((n, t) => n + t.pins.length, 0);
  lines.push(`challenges: ${challenges.tables.length} checked (${pinCount} pinned control${pinCount === 1 ? "" : "s"}), ${challenges.failures.length} failed`);
  failures.push(...challenges.failures.map((f) => `challenge: ${f}`));
  return { failures, lines, table: modelTable({ config, simModel: mod.simModel, challengeTables: challenges.tables }) };
}

async function main() {
  const { file, shotsDir, fast, allSteps, navTimeoutMs, reviewShots, modelPath, engine, settleFrames: settleBudget } = parseArgs(process.argv.slice(2));
  if (!file) {
    console.error(
      "Usage: node scripts/check-studio.mjs <page.html> [--shots <dir>] [--fast] [--all-steps] [--nav-timeout <ms>] [--review-shots] [--model <model.mjs>] [--engine A|C] [--settle-frames <n>]",
    );
    process.exit(1);
  }

  if (!engine) {
    console.warn("WARN: no --engine: the engine is detected from the page (the CLI always passes --engine)");
  }

  const absFile = resolve(file);
  if (!existsSync(absFile)) {
    console.error(`FAIL: File not found: ${absFile}`);
    process.exit(1);
  }

  const html = readFileSync(absFile, "utf8");
  const parsedConfig = parseStudioConfigFromHtml(html);
  const allFailures = [...checkPageSize(Buffer.byteLength(html))];

  // Remove the previous pass stamp and review folder before anything else, so no failure (a thrown
  // page-load timeout included) leaves a stamp or review shots from an earlier run beside new shots.
  const absShotsDir = shotsDir ? resolve(shotsDir) : null;
  const stampPath = absShotsDir ? join(absShotsDir, CHECK_STAMP_FILE) : null;
  if (stampPath) {
    rmSync(stampPath, { force: true });
    rmSync(join(absShotsDir, REVIEW_DIR), { recursive: true, force: true });
  }

  // The narration-vs-model checks need no browser, so they run in --fast too.
  let table = null;
  if (modelPath) {
    const audit = await auditAgainstModel(html, parsedConfig, resolve(modelPath));
    for (const line of audit.lines) console.log(`studio: ${line}`);
    allFailures.push(...audit.failures);
    table = audit.table;
  } else {
    console.log("studio: numbers: skipped (no --model)");
  }

  const url = pathToFileURL(absFile).href;
  // Desktop sizes, a phone held upright and a phone held sideways. --fast keeps one desktop size and
  // the upright phone.
  const phonePortrait = { label: "393x852", width: 393, height: 852, phone: true };
  const phoneLandscape = { label: "852x393", width: 852, height: 393, phone: true };
  const viewports = fast
    ? [{ label: "1440x900", width: 1440, height: 900 }, phonePortrait]
    : [
        { label: "1440x900", width: 1440, height: 900 },
        { label: "1280x800", width: 1280, height: 800 },
        phonePortrait,
        phoneLandscape,
      ];

  const browser = await launchStudioChrome();
  const ua = await browser.version().catch(() => "this browser");
  let savedShots = [];
  let review = null;
  let stepsSummary = 0;
  let variantsSummary = 0;
  let reviewEngine = engine;
  const notes = [];

  try {
    for (let i = 0; i < viewports.length; i++) {
      const vp = viewports[i];
      const shoot = shotsDir && (i === 0 || vp === phonePortrait);
      const res = await auditViewport(browser, url, vp, {
        shotsDir: shoot ? resolve(shotsDir) : null,
        allSteps: i === 0 && allSteps,
        parsedConfig,
        fast,
        runOnce: i === 0,
        ua,
        navTimeoutMs,
        engineArg: engine,
        settleBudget,
      });
      allFailures.push(...res.failures);
      notes.push(...res.notes);
      if (res.engine === "A") notes.push(settleNote(vp.label, res.settle));
      if (i === 0 && !reviewEngine) reviewEngine = res.engine;
      savedShots.push(...res.savedShots);
      if (i === 0) {
        stepsSummary = res.stepCount;
        variantsSummary = res.variantNames.length;
      }
    }
    if (reviewShots) {
      review = await captureReviewShots(browser, url, {
        shotsDir: absShotsDir,
        parsedConfig,
        navTimeoutMs,
        engine: reviewEngine,
        settleBudget,
      });
      allFailures.push(...review.failures);
      if (reviewEngine === "A") notes.push(settleNote("review", review.settle));
    }
  } finally {
    await browser.close();
  }

  for (const n of notes) console.log(`studio: ${n}`);
  if (table && absShotsDir) {
    mkdirSync(join(absShotsDir, REVIEW_DIR), { recursive: true });
    writeFileSync(join(absShotsDir, REVIEW_DIR, "model-table.json"), JSON.stringify(table, null, 2) + "\n");
  }
  if (review) {
    console.log(
      `studio: review shots: ${review.tileCount} tiles in ${review.sheetCount} sheets (${join(absShotsDir, REVIEW_DIR, "manifest.json")})`,
    );
  }

  if (savedShots.length) {
    console.log("Saved Studio QA screenshots:");
    for (const p of savedShots) console.log(`  - ${p}`);
    console.log("Vision QA Checklist:");
    console.log("  1. Hero silhouette & framing: subject centered cleanly with breathing room around top/bottom chrome.");
    console.log("  2. Callouts & leader lines: <= 2 crisp labels per step (<= 1 on Engine C), no clipping, no overlap, anchors land on named parts.");
    console.log("  3. Light & Dark themes: strong figure-ground contrast, legible architectural edges and telemetry in both modes.");
    console.log("  4. Mid-step focus & progressive reveal: non-focus parts dim cleanly while focal parts pop with accent tint.");
    console.log("  5. Final step & challenge card: floating challenge card stays clear of the primary visual focal point.");
  }

  // The content hash needs STUDIO_CONFIG.voice to be the config's last key; a page where it is not
  // cannot keep a review through the voice step, so it fails here rather than at verify.
  let contentSha256 = null;
  try {
    contentSha256 = computeContentSha256(readFileSync(absFile));
  } catch (err) {
    allFailures.push(`content hash: ${err?.message ?? err}`);
  }

  if (allFailures.length) {
    if (stampPath) {
      rmSync(stampPath, { force: true });
    }
    for (const f of allFailures) console.error(`FAIL: ${f}`);
    process.exit(1);
  }

  if (stampPath) {
    const pageBuf = readFileSync(absFile);
    const htmlSha256 = createHash("sha256").update(pageBuf).digest("hex");
    // The stamp binds the page's content hash and every PNG this run wrote, so a review can be
    // checked by hashes instead of file times (references/studio-qa.md, "Content hash").
    const shotSha256s = {};
    for (const p of [...savedShots, ...(review?.files ?? [])]) {
      shotSha256s[relative(absShotsDir, p).split(sep).join("/")] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
    mkdirSync(absShotsDir, { recursive: true });
    writeFileSync(
      stampPath,
      JSON.stringify(
        {
          status: "passed",
          htmlSha256,
          contentSha256,
          shotSha256s,
          ...(review ? { manifestSha256: review.manifestSha256 } : {}),
          file: absFile,
          steps: stepsSummary,
          variants: variantsSummary,
          timestamp: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
    );
  }

  console.log(
    `studio: passed (${file}, ${stepsSummary} steps, ${variantsSummary} variants, phone view: ${parsedConfig?.phoneView === true ? "yes" : "no"}, ${viewports.map((v) => v.label).join(" + ")})`,
  );
}

const isDirectRun =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    console.error(`FAIL: ${err?.message ?? err}`);
    process.exit(1);
  });
}
