// Reads the STUDIO_CONFIG object a built Studio page embeds.
//
// A page can contain the text `const STUDIO_CONFIG = ` more than once (a scene bundle or a lesson's
// own model may mention it), and the page's own config is the last one, written just before the
// runtime starts. Every tool reads it through this file, so they all read the same object.

const MARKER = /\bconst\s+STUDIO_CONFIG\s*=\s*/g;

/**
 * Returns { start, end } of the last STUDIO_CONFIG JSON object in `html` (end is exclusive), or null
 * when there is none or it is not a complete object. String contents are skipped, so braces inside
 * strings (narration, base64 audio) do not end the object early.
 */
export function findStudioConfigSpan(html) {
  if (typeof html !== "string") return null;
  const matches = [...html.matchAll(MARKER)];
  const last = matches.at(-1);
  if (!last) return null;

  let start = last.index + last[0].length;
  while (start < html.length && /\s/.test(html[start])) start += 1;
  if (html[start] !== "{") return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { start, end: i + 1 };
    }
  }
  return null;
}

/** Returns the page's STUDIO_CONFIG object, or null when it is missing or not valid JSON. */
export function readStudioConfig(html) {
  const span = findStudioConfigSpan(html);
  if (!span) return null;
  try {
    return JSON.parse(html.slice(span.start, span.end));
  } catch {
    return null;
  }
}

// ---- Page themes ---------------------------------------------------------------------------------------------------

const SCHEMES = ["light", "dark"];

/**
 * The schemes a page shows and the one it opens in: its theme's (STUDIO_CONFIG.theme), or light and dark with light
 * first for a page without a theme, which is how every page was shot before themes.
 */
export function pageSchemes(config) {
  const t = config?.theme;
  const declared = Array.isArray(t?.schemes) ? t.schemes.filter((s) => SCHEMES.includes(s)) : [];
  const schemes = declared.length && declared.length === t.schemes.length ? [...new Set(declared)] : [...SCHEMES];
  const defaultScheme = schemes.includes(t?.defaultScheme) ? t.defaultScheme : schemes.includes("light") ? "light" : schemes[0];
  return { schemes, defaultScheme };
}

/**
 * The gate's frames, each named by the scheme it shows: step 0 in every scheme (the default first), then the middle and
 * final steps in the default scheme, and with allSteps every step in the default scheme. A page without a theme gets
 * today's names: step0-light, step0-dark, mid-focus, final-step (and stepK-light).
 */
export function frameShots(config, { stepCount, allSteps = false, prefix = "" } = {}) {
  const steps = Number.isInteger(stepCount) ? stepCount : Array.isArray(config?.steps) ? config.steps.length : 0;
  const { schemes, defaultScheme } = pageSchemes(config);
  const midIdx = Math.min(steps - 1, Math.max(1, Math.floor(steps / 2)));
  const finalIdx = Math.max(0, steps - 1);
  const order = [defaultScheme, ...schemes.filter((s) => s !== defaultScheme)];
  const shots = order.map((s) => ({ name: `${prefix}step0-${s}.png`, step: 0, theme: s }));
  shots.push({ name: `${prefix}mid-focus.png`, step: midIdx, theme: defaultScheme });
  shots.push({ name: `${prefix}final-step.png`, step: finalIdx, theme: defaultScheme });
  if (allSteps) for (let k = 0; k < steps; k++) shots.push({ name: `${prefix}step${k}-${defaultScheme}.png`, step: k, theme: defaultScheme });
  return shots;
}

const THEME_GLOBAL = /<script>globalThis\.STUDIO_THEME = (\{.*?\});<\/script>\n/;

/**
 * The page's STUDIO_THEME global ({schemes, engineC: {light, dark}}), from the one-line script a themed page carries
 * before its main script, or null when the page has none or it does not parse.
 */
export function readStudioTheme(html) {
  if (typeof html !== "string") return null;
  const m = html.match(THEME_GLOBAL);
  if (!m) return null;
  try {
    const t = JSON.parse(m[1]);
    return t && typeof t === "object" && !Array.isArray(t) ? t : null;
  } catch {
    return null;
  }
}
