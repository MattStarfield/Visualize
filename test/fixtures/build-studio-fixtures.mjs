#!/usr/bin/env node
// Builds the two Studio gate fixtures from one small 2D lesson:
//
//   studio-shared-defaults.html        its variants' defaults repeat an input (level) that step 1's
//                                      inputs set; check-studio's click check fails it on a player
//                                      whose variant click re-applies shared defaults.
//   studio-narration-undecodable.html  the same lesson with one narration clip of random bytes typed
//                                      audio/mpeg; check-studio must exit 1 on it.
//
//   node test/fixtures/build-studio-fixtures.mjs [--out-dir <dir>] [--director <director.mjs>] [--engine <engine-c.ts>]
//
// --director and --engine build against another copy of the player (for example an older release),
// to show what the gate says about it.
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? resolve(process.argv[i + 1]) : fallback;
};
const outDir = arg("--out-dir", HERE);
const directorPath = arg("--director", join(ROOT, "src/studio/director.mjs"));
const enginePath = arg("--engine", join(ROOT, "src/studio/engine-c.ts"));

const { studioPage } = await import(pathToFileURL(directorPath).href);
const { buildSync } = createRequire(join(ROOT, "package.json"))("esbuild");

const sceneSrc = `
import { createEditorialStage } from ${JSON.stringify(enginePath)};
globalThis.STUDIO_SCENE = {
  mount(canvas, ctx = {}) {
    const stage = createEditorialStage(canvas, {
      width: 720, height: 400, theme: ctx.theme === "dark" ? "dark" : "light", initialCamera: "overview",
    });
    function sync(sim = {}) {
      stage.stageNode("level", {
        x: 140, y: 140, w: 180, h: 110, shape: "tile", value: String(sim.level ?? 0), sublabel: "level",
        group: "main", visible: true,
      });
      stage.stageNode("mode", {
        x: 400, y: 140, w: 180, h: 110, shape: "tile", value: "mode " + String(sim.mode ?? 1), sublabel: "mode",
        group: "main", visible: true,
      });
      stage.removeMissing(new Set(["level", "mode"]));
    }
    return {
      engineKind: "C",
      getRegisteredIds: () => stage.getRegisteredIds(),
      getCameraPresets: () => stage.getCameraPresets(),
      setFocus: (ids, accents) => stage.setFocus(ids, accents),
      setReveal: (ids) => stage.setReveal(ids),
      setCamera: (preset, zoom) => stage.setCamera(preset || "overview", zoom),
      resetCamera: () => stage.resetCamera(),
      setTheme: (theme) => stage.setTheme(theme === "dark" ? "dark" : "light"),
      resize: () => stage.resize(),
      getCalloutPos: (id) => stage.projectAnchor(id),
      update(dt, sim = {}) {
        sync(sim);
        stage.render(Number.isFinite(dt) ? Math.max(0, Math.min(0.1, dt)) : 0.016);
      },
    };
  },
};
`;

const engineBundle = buildSync({
  stdin: { contents: sceneSrc, resolveDir: ROOT, sourcefile: "fixture-scene.mjs" },
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  nodePaths: [join(ROOT, "node_modules")],
}).outputFiles[0].text;

const step = (i, tab, title, sim) => ({
  step: i,
  tab,
  title,
  narration: `${title}.`,
  focus: null,
  reveal: null,
  camera: { preset: "overview", zoom: 1 },
  sim,
  callouts: [{ target: "level", label: `Level on "${tab}"`, place: "bottom" }],
  tryOut: null,
});

const spec = {
  title: "Shared Defaults Fixture",
  about: "Two variants share a starting level that each step sets",
  hint: "",
  sceneId: "studio-shared-defaults",
  themeDefault: "light",
  // "level" is the same in both variants, so it does not tell them apart; step 1 sets it to 8.
  variants: [
    { name: "low", label: "Low mode", defaults: { mode: 1, level: 5 } },
    { name: "high", label: "High mode", defaults: { mode: 2, level: 5 } },
  ],
  controls: [
    { id: "level", label: "Level", min: 0, max: 10, step: 1, unit: "" },
    { id: "mode", label: "Mode", min: 1, max: 2, step: 1, unit: "" },
  ],
  steps: [
    step(0, "Start", "Two settings, one shared", {}),
    step(1, "Raise", "This step raises the level", { level: 8 }),
    step(2, "Lower", "This step lowers the level", { level: 2 }),
  ],
  telemetry: [
    { id: "level", label: "LEVEL", formatSrc: "(s) => String(s.level)" },
    { id: "mode", label: "MODE", formatSrc: "(s) => String(s.mode)" },
  ],
  modelSrc: "function simModel(params) { return { level: Number(params.level ?? 0), mode: Number(params.mode ?? 1) }; }",
  engineBundle,
};

// 2 KiB of deterministic noise: not a decodable MP3.
const noise = Buffer.alloc(2048);
let x = 0x2545f491;
for (let i = 0; i < noise.length; i++) {
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  noise[i] = x & 0xff;
}
const badClip = { duration: 2, type: "audio/mpeg", audio: noise.toString("base64"), text: "Two settings, one shared." };

mkdirSync(outDir, { recursive: true });
const write = (name, page) => {
  writeFileSync(join(outDir, name), page);
  console.log(`Built ${join(outDir, name)} (${(Buffer.byteLength(page) / 1024).toFixed(1)} KB)`);
};
write("studio-shared-defaults.html", studioPage({ ...spec, voice: null }));
write(
  "studio-narration-undecodable.html",
  studioPage({
    ...spec,
    sceneId: "studio-narration-undecodable",
    title: "Undecodable Narration Fixture",
    voice: { voice: "af_heart", variants: { low: [badClip, null, null], high: [badClip, null, null] } },
  }),
);
