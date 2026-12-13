# Studio Director — Unified Frameless Shell & Storyboard Contract

`src/studio/director.mjs` compiles your math model, engine scene bundle, storyboard beats, and offline Kokoro voiceover into **one standalone, zero-external-dependency HTML file** with Cinema-Minimal chrome, Dim & Illuminate focus, Progressive Reveal, collision-free callouts, and live-verified micro-challenges.

---

## 1. `studioPage(options)` Contract

```js
import { studioPage } from "../../src/studio/director.mjs";

const html = studioPage({
  title: "How a Jet Engine Works",
  about: "High-bypass cutaway turbofan · Interactive 3D CAD studio",
  hint: "Drag to orbit · Scroll to zoom", // default for Engine A; pass "" for Engine C!
  sceneId: "turbofan-studio",
  themeDefault: "light", // "light" | "dark"
  variants: [
    { name: "airliner", label: "Airliner (8:1)", defaults: { bypassRatio: 8, throttlePct: 85 } },
    { name: "fighter",  label: "Fighter (1:1)",  defaults: { bypassRatio: 1, throttlePct: 85 } },
  ],
  controls: [
    { id: "throttlePct", label: "Throttle",     min: 20, max: 100, step: 1, unit: "%" },
    { id: "bypassRatio", label: "Bypass ratio", min: 1,  max: 10,  step: 1, unit: ":1" },
  ],
  telemetry: [
    { id: "bypassRatio",   label: "Bypass",   formatSrc: "(s) => `${s.bypassRatio}:1`" },
    { id: "fanPushPct",    label: "Fan push", formatSrc: "(s) => `${s.fanPushPct}%`" },
    { id: "corePushPct",   label: "Core jet", formatSrc: "(s) => `${s.corePushPct}%`" },
    { id: "squeezeFactor", label: "Squeeze",  formatSrc: "(s) => `${s.squeezeFactor}×`" },
  ],
  steps: STEPS,
  voice: VOICE,        // parsed voice.json or null before recording
  modelSrc,            // raw JS source defining `function simModel(params, variant, t?)`
  engineBundle,        // esbuild IIFE bundle of scene.mjs + engine-a.ts or engine-c.ts
});
```

### Top-Level Options Reference

| Option | Type | Required | Notes |
| :--- | :--- | :---: | :--- |
| `title` | `string` | Yes | Page `<title>` and top-left `<h1>`. Keep concise (3–6 words). |
| `about` | `string` | No | Quiet single-line caption under `title`. |
| `hint` | `string` | No | Subtle interaction hint under `about`. Defaults to `"Drag to orbit · Scroll to zoom"` (ideal for **Engine A** 3D CAD stages). Pass `hint: ""` for **Engine C** 2D tactile stages so no 3D orbit text is rendered. |
| `sceneId` | `string` | Yes | Slug written to `body[data-scene]` and `window.__studio.state().sceneId`. |
| `themeDefault` | `"light" \| "dark"` | No | Defaults to `"light"`. Users and QA can toggle anytime (`D` or `#theme=dark`). A page theme's `defaultScheme` wins over it. |
| `theme` | `object \| string` | No | A page theme (see **Page themes** below): a theme object (with `themeDir`, the folder of its font) or a path to a `theme.json`. Without it, the `VISUALIZE_THEME_FILE` environment variable names one; with neither the page is unthemed and written as before (one drawing colour changed with page themes: badge text on graphite takes `inkOnGraphite`, `#f7f6f2`, where it was `#ffffff`). An invalid theme throws, naming each bad key. |
| `variants` | `{ name, label, defaults? }[]` | No | What-if preset pills in the bottom dock (on a phone, a menu). Keys whose defaults differ across variants persist automatically when stepping through the story — **never override variant-controlled keys inside `step.sim`**! Every variant lists the same keys; a click changes only the keys whose values differ; shared starting values may live in `defaults` or in `step.sim` (a click on a variant gives a step exactly the inputs that seeking the step under that variant gives). |
| `controls` | `{ id, label, min, max, step?, unit? }[]` | No | Live sliders tucked inside the collapsible **Tune** drawer (`T`). Values 0–1 with `unit: "%"` auto-format as `0%–100%`. |
| `telemetry` | `{ id, label, formatSrc? }[]` | No | 2–4 quiet monospace KPIs in the top-right strip. `formatSrc` (string or function) receives `(sim, params, variant)` and returns a formatted string. |
| `steps` | `Step[]` | Yes | 5–7 storyboard beats (schema below). |
| `phoneView` | `boolean` | No | `true` when the lesson was made with a phone view: its scene draws a portrait layout when the player passes `layout: "portrait"` (§7), and the QA gate holds its diagram labels to 8 px at 393 × 852. Defaults to `false` (a phone shows the desktop layout, with pinch zoom and a "turn your phone sideways" hint). Written to `STUDIO_CONFIG` before `voice`. |
| `voice` | `object \| null` | No | Parsed JSON from `scripts/studio-voice.mjs` (`{ variants: { [name]: [{ text, audio, type, duration }] } }`). The page stores each distinct clip once (a pool referenced by index), however many variants repeat it; `voice.json` keeps its own shape. Stays the last key of `STUDIO_CONFIG`. |
| `modelSrc` | `string` | Yes | Raw JS string defining `function simModel(params, variant, t?)`. Leading `export` keywords are stripped automatically. |
| `engineBundle` | `string` | Yes | Browser IIFE bundle (via `esbuild.buildSync`) that assigns `globalThis.STUDIO_SCENE = { mount }`. |

### Page themes

A page theme recolours both layers of a lesson, the player chrome and Engine C's drawing, from one `theme.json`, with
no change to the lesson's code. `src/studio/theme.mjs` loads and checks it; `node src/studio/theme.mjs validate
<theme.json>` prints `ok <name> <sha256>` or every error, and `node src/studio/theme.mjs export --scheme light|dark`
prints a complete theme of the built-in values to start from.

```json
{"schema": 1, "name": "my-theme", "label": "My theme",
 "schemes": ["dark"], "defaultScheme": "dark",
 "fonts": {"sans": {"file": "my-sans.woff2", "family": "My Sans", "licence": {"spdx": "OFL-1.1", "file": "OFL.txt"}},
           "mono": "system"},
 "player": {"dark": {"ink": "#ffffff", "...": "every colour custom property of director.css"}},
 "engineC": {"dark": {"bg": "#1c1c1e", "...": "every key of Engine C's THEME_PALETTES"}}}
```

- **Keys come from this repository.** `player` holds exactly the colour custom properties of `director.css`'s light block
  (`--canvas` is derived from `engineC.bg`, `bgInner` and `bgOuter`, so the two layers share one ground); `engineC`
  holds exactly the keys of `THEME_PALETTES`. A missing or unknown key is an error naming it, so a palette key added
  here fails every theme that lacks it instead of falling back to a built-in colour.
- **Grammar.** A colour is exactly `#rrggbb` or `rgba(R, G, B, A)`; `name` is lowercase letters, digits and `-`;
  `label` refuses `< > { } ; " ' \ @ =` and control characters. `engineA` is reserved for the 3D drawing's theme.
- **Font.** An optional woff2 sans face beside `theme.json` (at most 400 KiB, starting with `wOF2`, never a link) with
  its licence file. It replaces the stock sans face, so the page carries one `Studio Sans` face. `mono: "system"` drops
  the embedded mono face for the system monospace; `mono: null` keeps it.
- **Schemes.** `["light"]`, `["dark"]` or `["light", "dark"]`. A theme with one scheme holds the page in it: the theme
  button is not rendered, and the `D` key, a `#theme=` link and `__studio.setTheme` all leave the page in its scheme;
  Engine C draws in that scheme too. A two-scheme theme switches as an unthemed page does.
- **What the page carries.** A `<style data-studio-theme="<name>">` after the player's style, a one-line
  `<script>globalThis.STUDIO_THEME = {schemes, engineC}</script>` before the main script (Engine C reads it when its
  bundle runs), and `STUDIO_CONFIG.theme = {name, label, schemes, defaultScheme, sha256}` before `phoneView` and
  `voice`, so the content hash covers the theme. `sha256` covers the file and its font.
- **The build hands it over by environment.** A host sets `VISUALIZE_THEME_FILE=/path/theme.json` for the lesson's
  `build.mjs`; nothing the lesson's own build script passes can keep `studioPage` from reading it.

---

## 2. Step Storyboard JSON Schema

Every entry in `steps[]` follows this exact contract:

```js
{
  step: 4,                                // 0-based step index
  tab: "Squeeze & burn",                  // 1–3 words for top step pill
  title: "30× compression and steady burning", // headline tooltip & QA state title
  narration:
    "Inside the core, tight spinning compressor blades squeeze the incoming air thirty times tighter. Then fuel sprays into the glowing annular burner ring, where it burns steadily and expands outward with huge force.",
  focus: ["compressor", "combustor", "core_flow"], // string[] | null (null = all neutral)
  accents: { compressor: "gold", combustor: "ember", core_flow: "ember" }, // optional per-part AccentKey overrides
  reveal: ["fan", "core_casing", "compressor", "combustor", "turbine", "shaft", "core_flow"], // string[] | null
  camera: { preset: "core_burner", zoom: 1.52 },   // named camera preset + optional zoom multiplier
  sim: { throttlePct: 100 },              // step parameter overrides — NEVER override variant-controlled keys!
  callouts: [                             // HARD BUDGET: MAX 2 per step (MAX 1 outer-margin in Engine C)!
    { target: "compressor", label: "30× axial compressor", place: "top" },
    { target: "combustor",  label: "Steady annular burner", place: "bottom" },
  ],
  tryOut: null,                           // or { prompt, checkSrc, successText }
}
```

> **Variant Key Rule (`step.sim`):** Never put a variant-controlled parameter (any key whose value differs across `variants[].defaults`, such as `bypassRatio` or `capacity`) inside `step.sim`. Doing so fights the user's active What-if preset when stepping through the story. Keep `step.sim` strictly to step-specific progression parameters (e.g. `throttlePct`, `opIndex`, `phase`).

### Callout `place` Property (Outer-Margin Placement)

Each item in `steps[].callouts` accepts an optional `place` hint controlling which outer side of the target anchor the callout chip sits on:

| Value | Placement | Best For |
| :--- | :--- | :--- |
| `"top"` | Centered cleanly **above** the anchor (`ay - 52 - h`) | Top switchboard strips (`Engine C`), upper housings (`Engine A`) |
| `"bottom"` | Centered cleanly **below** the anchor (`ay + 46`) | Lower sliding rails / eviction edges (`Engine C`), under-slung components (`Engine A`) |
| `"left"` | Offset to the **left** margin (`ax - 54 - w`) | Intake / left-edge anchors (`Engine A`) |
| `"right"` | Offset to the **right** margin (`ax + 54`) | Exhaust / nozzle / right-edge anchors (`Engine A`) |
| *(omitted)* | Automatic side selection away from viewport center + 2D AABB repulsion | Default for 3D orbiting rigs (`Engine A`) |

> **Engine C Rule:** Use **at most 1 callout per step** with `place: "top"` or `place: "bottom"` on an outer margin anchor so the callout chip and leader line never cross active tiles or Bézier tension threads.

### `tryOut` Micro-Challenge Schema

Include **1–2** verified micro-challenges on synthesis or final comparison steps:

```js
tryOut: {
  prompt: "Switch to Fighter (1:1) below and open Tune to push Throttle past 90% — watch the core jet take over thrust.",
  checkSrc: "(sim, params, variant) => sim.bypassRatio <= 2 && sim.throttlePct >= 90",
  successText: "Verified! At 1:1 bypass and ≥90% throttle, the nacelle slims down and the blazing core jet delivers 65% of thrust.",
}
```

- `checkSrc` may be a function or stringified arrow function receiving `(sim, params, variant)` and returning a boolean.
- Prefer testing `sim.*` (the Single Source of Truth output) rather than raw DOM state.

---

## 3. The 4 Automatic Director Behaviors

1. **Dim & Illuminate**
   - When `step.focus` is an array of part IDs, the Director calls `controller.setFocus(step.focus, step.accents)` so focused parts stay crisp and accent-tinted while all non-focused parts automatically dim into quiet background monochrome.
   - When `step.focus` is `null` (typically overview & final comparison steps), the entire assembly renders in balanced architectural monochrome with live saturated flows/packets.

2. **Progressive Reveal**
   - `step.reveal` lets you build up an architecture layer-by-layer OR peel back outer shells (e.g., hiding `nacelle` on a macro core step) via `controller.setReveal(step.reveal)`.
   - Pass `reveal: null` or `ALL_PARTS` to show the full assembly.

3. **Cinema-Minimal Chrome (≥85% Unobstructed Canvas)**
   - **Full-bleed stage** (`100vw × 100vh`) with embedded `Manrope` + `IBM Plex Mono` fonts (zero CDN requests).
   - **Top translucent bar**: title/about (left), numbered step pills (center), quiet monospace telemetry strip + Dark/Light & Sound toggles (right).
   - **Collision-aware callouts**: hard-capped at **max 2** per step (`normalizeSteps` slices to 2). Deterministic 2D AABB repulsion keeps chips separated and draws hairline elbow leaders + halo dots to each part's `getCalloutPos(target)`.
   - **Floating subtitle bar**: displays spoken narration with a live playback progress bar; click to collapse (`CC`).
   - **Bottom pill dock**: `Prev / Play / Next`, variant preset switcher, collapsible `Tune` drawer (closed by default), `Challenge` jump toggle, and `Reset` camera.
   - **Keyboard & Deep-Link support**: `←/→` steps, `Space` play/pause, `T` Tune, `D` Dark/Light, `M` mute, `R` reset view; URL hash `#step=3&theme=dark&variant=fighter`.

4. **Verified "Now You Try" Micro-Challenges**
   - When playing narrated steps, the Director **automatically pauses** at the end of any step with an unverified `tryOut` card.
   - Every slider drag or variant click re-runs `simModel` and re-evaluates `checkSrc(sim, params, variant)`.
   - Once `true`, the card marks `data-verified="true"`, shows `✓ Verified` + `successText`, and highlights `Continue →`.

---

## 4. Single Source of Truth (`simModel`)

**One pure function in `model.mjs` drives everything:**

```js
export function simModel(params, variant, t = 0) {
  // Pure, deterministic math — zero DOM, zero randomness, zero NaN.
  // Optional 3rd argument `t` (elapsed seconds) supports cyclic machines
  // (4-stroke pistons, pumps, heartbeats, waves, escapements) while keeping
  // static/stateful models working identically with `simModel(params, variant)`.
  return { bypassRatio, throttlePct, fanPushPct, corePushPct, squeezeFactor, fanSpeed, burnerGlow };
}
```

The Director automatically feeds the exact same `sim` object from `simModel(params, variant, t)` into:
1. **Scene animation**: `controller.update(dt, sim, params, step)`
2. **Telemetry strip**: `telemetry[i].formatSrc(sim, params, variant)`
3. **Micro-challenges**: `tryOut.checkSrc(sim, params, variant)`

**Rules:**
- Never hardcode telemetry strings or display `? %` / `NaN` / `undefined`.
- Never override a variant-controlled parameter inside `step.sim`.
- Keep all numbers cited in `narration` and `callouts` consistent with `simModel` defaults (verify with unit tests in `model.test.mjs`).
- For cyclic machines accepting `t`, make sure `simModel(params, variant, 0)` (and omitting `t`) produces valid, non-`NaN` resting/reference telemetry values.

---

## 5. Offline Kokoro Voiceover Workflow

Record narration **only after** visual QA and `studio-review.mjs verify` pass so you never re-synthesize clips twice:

```bash
# 1. Extract steps & variants from built HTML and synthesize offline Kokoro audio clips
#    (automatically normalizes O(1), 8:1, µm, kPa, × for natural pronunciation)
node scripts/studio-voice.mjs --from-html dist/<slug>.html --out <dir>/voice.json

# 2. Rebuild standalone HTML with embedded base64 voiceover
node <dir>/build.mjs
```

In `build.mjs`, load `voice.json` conditionally so the build works cleanly both before and after voice recording:

```js
const voicePath = join(HERE, "voice.json");
const VOICE = existsSync(voicePath) ? JSON.parse(readFileSync(voicePath, "utf8")) : null;
```

When `voice` is `null`, a step has no clip, or Sound is muted, the Director falls back to a smooth timed subtitle progress loop (`~5.5s` per beat) so playback always works offline.

**How narration is made.** `studio-voice.mjs` encodes every clip as MP3 (48 kb/s, mono) with ffmpeg, which every browser tested plays; on macOS without ffmpeg it writes AAC with `afconvert`, and with neither it stops (pass `--allow-wav` to write uncompressed WAV instead). Each step is synthesized one sentence at a time and joined with a short gap. The speech model drops whatever is past its token limit (512, two markers included) without a message, so every sentence is counted first: one over the limit is split at its clauses (`; : ,` and dashes), and the run fails, naming the step and the count, when a clause is still too long. Write shorter sentences when it does.

**How narration plays.** Play creates one audio element and reuses it for every clip, so playback continues from step to step on iOS Safari (which lets an element play without a tap only after a tap has played it). A clip that fails to load or start is shown on the narration card ("Narration didn't start — tap Play", with the error name) and playback pauses; Play tries again. A pause the player did not cause (a phone call) pauses playback. Play on the last step plays that step; Play restarts from the first step only after the last step has finished.

---

## 6. Headless QA Bridge (`window.__studio`)

Every built Studio page exposes a deterministic API for automated inspection, diagnostics, and screenshot capture (`scripts/check-studio.mjs`):

```js
window.__studio.steps             // normalized Step[]
window.__studio.currentStep       // number
window.__studio.variant           // string
window.__studio.seekStep(k)       // jump to step k (pauses audio, applies camera/focus/reveal/sim)
window.__studio.setVariant(name)  // switch what-if variant
window.__studio.setSim(patch)     // merge live slider overrides & re-run simModel + challenge check
window.__studio.setTheme(t)       // "light" | "dark"
window.__studio.toggleControls(b) // open/close Tune drawer
window.__studio.setCaptions(b)    // narration card expanded (true) or collapsed (false)
window.__studio.narration()       // { [variant]: [{ poolIndex, type } | null per step] }
window.__studio.state()           // { sceneId, step, stepTitle, variant, theme, playing, ended,
                                  //   narration: { status, error }, soundOn, controlsOpen,
                                  //   captionsOpen, layout, sceneLayout, params, sim, telemetry,
                                  //   callouts, challenge: { active, verified, prompt } }
                                  // narration.status: "none" | "starting" | "playing" |
                                  //   "silent" (no clip, or sound off) | "failed"
window.__studio.diagnostics()     // { engineKind, registeredIds, cameraPresets, variantKeys,
                                  //   controls, stepsMeta, compileErrors, runtimeIssues }
                                  // used by check-studio.mjs to catch unknown IDs, missing presets,
                                  // step.sim overrides of variantKeys, and runtime/compile errors
```

---

## 7. Phone Layouts & the `layout` Hint

The player has two phone layouts beside the desktop one:

- **Portrait** (`max-width: 560px`, upright): a top panel (title row with icon-only theme and sound, one truncated telemetry line that expands on tap, a sideways-scrolling step strip), the **stage band**, and a bottom stack (the narration card as one row that expands in place and changes step on a sideways swipe, the challenge as one row, Tune, a one-line hint, and a one-row dock whose variant button opens a menu). The scene draws only in the band between the two panels.
- **Landscape phone** (`max-height: 500px` and `max-width: 960px`, sideways): the stage stays full screen and the same chrome floats over it.

Every lesson gets pinch zoom (two fingers zoom about their midpoint; one finger pans) and these layouts.

**The hint the scene gets.** `mount(canvas, ctx)` receives `ctx.layout` — `"portrait"` when the band is taller than it is wide (with hysteresis), `"landscape"` otherwise on a phone, `"desktop"` elsewhere — and `ctx.phoneView`. When the hint changes the player calls the scene's optional `setLayout(layout)`, then re-applies the step's focus, reveal and camera. A scene without a phone view can ignore both: its landscape layout is fitted to the band.

**A portrait layout (`phoneView: true`).** Engine C fixes a stage's logical size when the stage is made, so a scene with a phone view keeps two layouts and rebuilds its stage in `setLayout` (keep the requested focus, reveal and camera, and re-apply them to the new stage). Size the portrait frame to the band the scene really gets (`ctx.getSize()`, about 393 × 520–580 px on a phone), not to the whole screen: at 393 px wide, a frame up to about 440 logical px wide keeps every label (the smallest Engine C label is 9 px) at 8 px or more. Keep every focus, reveal and callout id registered and visible in both layouts, and give every camera preset a step names in both.

