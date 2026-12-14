// Engine A's palette (rp1-home#3595): every colour the 3D drawing uses, by role, and the rule that merges a page
// theme's engineA group over the built-in values. Dependency-free, so theme.mjs reads the key lists without loading
// three.js, and the check scripts read the built-in set without a browser.
//
// Keys come in two kinds:
//  - shared: the same in both schemes, because primitives create their materials before any scheme is known
//    (structure tones, accents, the contour edge, the key, fill and rim lights, and the effect colours);
//  - per scheme: what the stage sets when the scheme changes (background, the hemisphere's sky and ground, the dim
//    target, the base mount's shadow, contact shadow and ring).
// A theme's values are #rrggbb only: three.js drops alpha, and Color.setHex floors its argument, so a string reaching
// it draws black. The built-in values are exactly the colours Engine A drew before themes; the seven shader colours
// were GLSL literals and are their nearest #rrggbb (at most 0.0016 off per channel).

/** Shared keys, in display order. */
export const ENGINE_A_SHARED_KEYS = Object.freeze([
  "clayLight", "clayMid", "clayDark", "graphite",
  "orange", "cobalt", "ember", "teal", "gold",
  "edge",
  "keyLight", "fillLight", "rimLight",
  "glass", "airSecondary",
  "flameCore", "flameMid", "flameTail",
  "plumeCore", "plumeHot", "plumeMid", "plumeTail",
  "sparkHot", "sparkMid", "sparkTail",
  "ribbonHighlight",
]);

/** Per-scheme keys. */
export const ENGINE_A_SCHEME_KEYS = Object.freeze([
  "background", "hemiSky", "hemiGround", "dimTarget", "shadow", "contact", "ring",
]);

/** The structure tones and accents lessons name (tone: "clayLight", accent: "cobalt"). */
export const ENGINE_A_TONE_KEYS = Object.freeze(["clayLight", "clayMid", "clayDark", "graphite"]);
export const ENGINE_A_ACCENT_KEYS = Object.freeze(["orange", "cobalt", "ember", "teal", "gold"]);

const freeze = (o) => Object.freeze(o);

/** The built-in palette: what a page without a theme (or a theme without engineA) draws. */
export const ENGINE_A_BUILTIN = freeze({
  shared: freeze({
    clayLight: "#f1f0ea",
    clayMid: "#d6d4cc",
    clayDark: "#9b9991",
    graphite: "#4b4e54",
    orange: "#e05a1e",
    cobalt: "#2563eb",
    ember: "#ef4444",
    teal: "#0d9488",
    gold: "#d69624",
    edge: "#2d3036",
    keyLight: "#fff6ea",
    fillLight: "#dce8ff",
    rimLight: "#fff2e2",
    glass: "#eef3f6",
    airSecondary: "#7dd3fc",
    flameCore: "#fff0b8",
    flameMid: "#ff700f",
    flameTail: "#e0290a",
    plumeCore: "#fff5cc",
    plumeHot: "#ff6b0f",
    plumeMid: "#db1f0d",
    plumeTail: "#94120a",
    sparkHot: "#fff1c2",
    sparkMid: "#ff5e14",
    sparkTail: "#dc2626",
    ribbonHighlight: "#ffffff",
  }),
  light: freeze({
    background: "#f6f5f0",
    hemiSky: "#f8f7f2",
    hemiGround: "#c8c5bc",
    dimTarget: "#e6e4dc",
    shadow: "#181a1f",
    contact: "#181a1f",
    ring: "#2d3036",
  }),
  dark: freeze({
    background: "#111317",
    hemiSky: "#d8dde8",
    hemiGround: "#1e222b",
    dimTarget: "#6b6f78",
    shadow: "#050608",
    contact: "#040507",
    ring: "#ffffff",
  }),
});

/**
 * Colours that are not palette entries and never take a theme: white is the neutral multiplier of a mesh coloured per
 * instance and the target of a lift toward white; black is "no emission".
 */
export const ENGINE_A_FIXED = freeze({ neutral: "#ffffff", off: "#000000" });

/** Derivation rules the engine applies to a base colour, with the role they produce. */
export const ENGINE_A_DERIVATIONS = freeze({
  // The liquid's meniscus is its base colour lifted 45% toward white.
  meniscus: freeze({ rule: "lift", toward: ENGINE_A_FIXED.neutral, amount: 0.45 }),
});

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

/** True when `v` is exactly #rrggbb. */
export function isHexColour(v) {
  return typeof v === "string" && HEX_RE.test(v);
}

/** "#rrggbb" to a number (0xrrggbb). Throws on anything else, so a bad value never draws black. */
export function hexToNumber(hex) {
  if (!isHexColour(hex)) throw new Error(`not a #rrggbb colour: ${JSON.stringify(String(hex).slice(0, 16))}`);
  return Number.parseInt(hex.slice(1), 16);
}

/** A number (0xrrggbb) to lowercase "#rrggbb". */
export function numberToHex(n) {
  return `#${(Math.max(0, Math.min(0xffffff, Math.floor(n))) >>> 0).toString(16).padStart(6, "0")}`;
}

const srgbToLinear = (c) => (c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4));
const linearToSrgb = (c) => (c < 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 0.41666) - 0.055);

/**
 * A colour lifted `amount` of the way toward white, as "#rrggbb": the same arithmetic as three.js's
 * new Color(hex).lerp(white, amount).getHex() (decode to linear, interpolate, encode, round), so the palette check
 * can verify a derived colour the engine draws.
 */
export function liftTowardWhite(hex, amount) {
  const n = hexToNumber(hex);
  const lift = (c) => {
    const lin = srgbToLinear(c / 255);
    const out = linearToSrgb(lin + (1 - lin) * amount);
    return Math.round(Math.max(0, Math.min(1, out)) * 255);
  };
  return numberToHex((lift((n >> 16) & 255) << 16) | (lift((n >> 8) & 255) << 8) | lift(n & 255));
}

const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The resolved palette for a page: a fresh copy of the built-ins with the theme's engineA group merged over them,
 * as {shared, light, dark} of lowercase "#rrggbb". `source` is STUDIO_THEME.engineA ({shared, light, dark}; a
 * one-scheme theme carries its one set under both scheme keys). Only known keys with a #rrggbb value are taken, so a
 * malformed page global falls back to the built-in value rather than drawing black. Never mutates the built-ins.
 */
export function resolveEngineAPalette(source) {
  const out = {
    shared: { ...ENGINE_A_BUILTIN.shared },
    light: { ...ENGINE_A_BUILTIN.light },
    dark: { ...ENGINE_A_BUILTIN.dark },
  };
  if (isPlain(source)) {
    const take = (target, over, keys) => {
      if (!isPlain(over)) return;
      for (const k of keys) {
        if (Object.prototype.hasOwnProperty.call(over, k) && isHexColour(over[k])) target[k] = over[k].toLowerCase();
      }
    };
    take(out.shared, source.shared, ENGINE_A_SHARED_KEYS);
    take(out.light, source.light, ENGINE_A_SCHEME_KEYS);
    take(out.dark, source.dark, ENGINE_A_SCHEME_KEYS);
  }
  for (const part of Object.values(out)) {
    for (const k of Object.keys(part)) part[k] = part[k].toLowerCase();
  }
  return out;
}
