// Narration-vs-model checks for a Studio page, run by check-studio.mjs --model <model.mjs>.
//
// Numbers: every number in a step's narration and callouts must be a value the model gives at that
// step, in every variant: a scalar output or input of simModel with the step's own inputs, an exported
// numeric constant of the model, or a number stated in the model's header comment (so a builder backs a
// sourced figure by citing it in the header). Challenge text is not checked this way: it states a goal
// or a counterfactual ("by tick 7", "as fast as 6"), which holds in no step state.
//
// Challenges: when a prompt pins a control by its label ("keep Issues at 8"), every state the
// challenge's check accepts must hold that value, in every variant; and a challenge whose check
// accepts no state is unsolvable. Checks are compiled and called as the page does.
//
// The same sweep gives the model table: per step and variant the inputs and scalar outputs, and per
// challenge and variant whether it is solvable and the accepted values of each control. Reviewers read
// it instead of probing the model themselves.

import { normalizeDisplayText } from "../studio-voice.mjs";

export const GRID_CAP = 60000;
export const AXIS_THIN = 9;
const MATCH_TOLERANCE = 0.005;

// ---- extracting numbers from text ----------------------------------------------------------------

const ONES = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19,
};
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const WORD_SCALES = { thousand: 1e3, million: 1e6, billion: 1e9 };
const GLUED_SCALES = { k: 1e3, K: 1e3, M: 1e6 };
const ORDINAL = /^(?:st|nd|rd|th)$/i;

const isNumberWord = (w) => w in ONES || w in TENS || w === "hundred" || w in WORD_SCALES;

// The value of a run of number words ("twenty-five", "three thousand", "one hundred twenty").
function wordValue(words) {
  let total = 0;
  let current = 0;
  for (const w of words) {
    if (w in ONES) current += ONES[w];
    else if (w in TENS) current += TENS[w];
    else if (w === "hundred") current = (current || 1) * 100;
    else {
      total += (current || 1) * WORD_SCALES[w];
      current = 0;
    }
  }
  return total + current;
}

/**
 * The numbers in `text`, as [{ raw, n, pct }].
 *
 * Digits count with a decimal part, a thousands separator ("4,000"), a glued scale (k, K, M), a
 * following "thousand", "million" or "billion", a percent ("%", "percent") or a glued unit ("5V",
 * "3A", "60W", "10ms"). Digits after a letter ("N1", "LM74800") or inside an identifier ("2eb9a")
 * are not numbers, nor are ordinals ("3rd"). Cardinal words count, compound ones included
 * ("twenty-five", "three thousand", "one hundred"); "one" alone does not (it is usually an article).
 */
export function extractNumbers(text) {
  const s = String(text ?? "");
  const found = [];
  const used = [];
  const digits = /(?<![\p{L}\p{N}_.])(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?/gu;
  for (const m of s.matchAll(digits)) {
    let n = Number(m[1].replace(/,/g, "") + (m[2] ?? ""));
    let end = m.index + m[0].length;
    let pct = false;
    const glued = s.slice(end).match(/^[\p{L}µΩ°]+/u);
    if (glued) {
      const after = s[end + glued[0].length];
      if (after !== undefined && /[\p{N}_]/u.test(after)) continue; // an identifier: 2eb9a
      if (ORDINAL.test(glued[0])) continue;
      if (glued[0] in GLUED_SCALES) n *= GLUED_SCALES[glued[0]];
      end += glued[0].length;
    } else if (s[end] === "%") {
      pct = true;
      end += 1;
    } else {
      const word = s.slice(end).match(/^[  ](thousand|million|billion|percent)\b/i);
      if (word) {
        const w = word[1].toLowerCase();
        if (w === "percent") pct = true;
        else n *= WORD_SCALES[w];
        end += word[0].length;
      }
    }
    found.push({ raw: s.slice(m.index, end), n, pct, at: m.index });
    used.push([m.index, end]);
  }

  // Runs of number words joined by spaces or hyphens, outside the digits already read ("3 thousand").
  let run = [];
  let runStart = -1;
  let runEnd = -1;
  const flush = () => {
    if (run.length && !(run.length === 1 && run[0] === "one")) {
      const n = wordValue(run);
      let raw = s.slice(runStart, runEnd);
      let pct = false;
      const tail = s.slice(runEnd).match(/^[  ](percent)\b/i);
      if (tail) {
        pct = true;
        raw += tail[0];
      }
      found.push({ raw, n, pct, at: runStart });
    }
    run = [];
  };
  for (const m of s.matchAll(/\p{L}+/gu)) {
    if (used.some(([a, b]) => m.index >= a && m.index < b)) {
      flush();
      continue;
    }
    const w = m[0].toLowerCase();
    const joined = run.length > 0 && /^[  -]$/.test(s.slice(runEnd, m.index));
    if (isNumberWord(w) && (joined || run.length === 0)) {
      if (run.length === 0) runStart = m.index;
      run.push(w);
      runEnd = m.index + m[0].length;
    } else {
      flush();
      if (isNumberWord(w)) {
        runStart = m.index;
        run.push(w);
        runEnd = m.index + m[0].length;
      }
    }
  }
  flush();
  return found.sort((a, b) => a.at - b.at).map(({ raw, n, pct }) => ({ raw, n, pct }));
}

// ---- the model header ----------------------------------------------------------------------------

// Citations as the grounding checker reads them (path:line or a line range, with a `/` or a known
// extension; https URLs), so their line numbers are not taken for stated values.
const PATH_LINE =
  /(?:[\w~.-]*\/[\w~./-]+|[\w~.-]+\.(?:py|sh|mjs|js|ts|tsx|json|ya?ml|md|toml|go|rs|c|h|cpp|txt|html|css)):\d+(?:-\d+)?/g;
const ANY_URL = /\b[a-z][a-z0-9+.-]*:\/\/\S*/gi;
const ISO_DATE = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?\b/g;
const ISSUE_REF = /(?:[\w.-]+\/[\w.-]+)?#\d+\b/g;

/** The text of the comments that open the model file, before its first line of code. */
export function headerText(modelSrc) {
  const out = [];
  let inBlock = false;
  const lines = String(modelSrc ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (inBlock) {
      const end = t.indexOf("*/");
      out.push((end >= 0 ? t.slice(0, end) : t).replace(/^\*\s?/, ""));
      if (end >= 0) inBlock = false;
      continue;
    }
    if (i === 0 && t.startsWith("#!")) continue;
    if (t === "") out.push("");
    else if (t.startsWith("//")) out.push(t.slice(2));
    else if (t.startsWith("/*")) {
      const rest = t.slice(2).replace(/^\*+/, "");
      const end = rest.indexOf("*/");
      if (end >= 0) out.push(rest.slice(0, end));
      else {
        out.push(rest);
        inBlock = true;
      }
    } else break;
  }
  return out.join("\n");
}

/** The numbers stated in the model's header comment, without citations, URLs, ISO dates and #N refs. */
export function headerNumbers(modelSrc) {
  const text = headerText(modelSrc)
    .replace(ANY_URL, " ")
    .replace(PATH_LINE, " ")
    .replace(ISO_DATE, " ")
    .replace(ISSUE_REF, " ");
  return extractNumbers(text).map((x) => x.n);
}

// ---- the model at a step ---------------------------------------------------------------------------

/** The keys whose defaults differ across variants (the runtime's variantKeys). */
export function variantKeys(variants) {
  const keys = new Set();
  if (!Array.isArray(variants) || variants.length < 2) return keys;
  const all = new Set();
  for (const v of variants) for (const k of Object.keys(v?.defaults || {})) all.add(k);
  for (const k of all) {
    const first = variants[0].defaults?.[k];
    if (variants.some((v) => v.defaults?.[k] !== first)) keys.add(k);
  }
  return keys;
}

/** The page's variants, or one named "default" when it has none (as the runtime names it). */
export function pageVariants(config) {
  return Array.isArray(config?.variants) && config.variants.length
    ? config.variants
    : [{ name: "default", label: "Default", defaults: {} }];
}

/**
 * The inputs step k starts with under a variant, exactly as the player's stepParams builds them: the
 * variant's defaults, then the step's own inputs, then (for a variant other than the first) the keys
 * that tell the variants apart.
 */
export function stepParams(config, k, variantName) {
  const variants = Array.isArray(config?.variants) ? config.variants : [];
  const vObj = variants.find((v) => v.name === variantName) || variants[0] || { name: "default", defaults: {} };
  const step = (config?.steps || [])[k];
  const next = { ...(vObj?.defaults || {}), ...(step?.sim || {}) };
  if (variants.length > 1 && vObj.name !== variants[0].name) {
    for (const key of variantKeys(variants)) {
      if (vObj.defaults && key in vObj.defaults) next[key] = vObj.defaults[key];
    }
  }
  return next;
}

/** The page's runSim: simModel on a copy of the inputs at time t; a non-object result means the inputs. */
export function runModel(simModel, params, variantName, t = 0) {
  const out = simModel({ ...params }, variantName, t);
  return out && typeof out === "object" ? out : { ...params };
}

/** [[name, value]] for every finite number in an object, nested objects included, arrays skipped. */
export function scalars(obj, prefix = "", out = []) {
  for (const [k, v] of Object.entries(obj || {})) {
    if (typeof v === "number" && Number.isFinite(v)) out.push([prefix + k, v]);
    else if (v && typeof v === "object" && !Array.isArray(v)) scalars(v, `${prefix}${k}.`, out);
  }
  return out;
}

/** The model's exported numeric constants, as [[name, value]]. */
export function modelConstants(mod) {
  return Object.entries(mod || {})
    .filter(([, v]) => typeof v === "number" && Number.isFinite(v))
    .map(([k, v]) => [`const:${k}`, v]);
}

const close = (n, x) => Math.abs(n - x) <= Math.max(1e-9, Math.abs(x) * MATCH_TOLERANCE);

/**
 * The name of the value that backs `num`, or null: equal within 0.5%, also after ×1000, ×10⁶ or ÷1000
 * (models keep thousands as `…K`), and for a percent, a 0-1 value ×100.
 */
export function backingValue(num, pairs) {
  for (const [name, x] of pairs) {
    if (num.n === 0 && x === 0) return name;
    if (x === 0) continue;
    for (const s of [1, 1e3, 1e6, 1e-3]) if (close(num.n, x * s)) return s === 1 ? name : `${name}×${s}`;
    if (num.pct && x >= 0 && x <= 1 && close(num.n, x * 100)) return `${name}×100`;
  }
  return null;
}

/**
 * The number rule over a page's narration and callouts. Returns { checked, failures, rows }, where
 * failures read `step 0 [busy] narration: "nine" (9) matches no model value`.
 */
export function auditNumbers({ config, simModel, constants = [], headerNums = [] }) {
  const failures = [];
  const rows = [];
  let checked = 0;
  const header = headerNums.map((n) => ["header", n]);
  (config?.steps || []).forEach((step, k) => {
    const texts = [
      ["narration", normalizeDisplayText(step?.narration ?? "")],
      ...(step?.callouts || []).map((c, i) => [`callout ${i + 1}`, String(c?.label ?? "")]),
    ];
    const nums = texts.flatMap(([where, text]) => extractNumbers(text).map((num) => [where, num]));
    if (!nums.length) return;
    for (const v of pageVariants(config)) {
      const params = stepParams(config, k, v.name);
      let out;
      try {
        out = runModel(simModel, params, v.name, 0);
      } catch (err) {
        failures.push(`step ${k} [${v.name}]: simModel threw: ${err?.message ?? err}`);
        continue;
      }
      const pairs = [...scalars(out, "out."), ...scalars(params, "in."), ...constants, ...header];
      for (const [where, num] of nums) {
        checked += 1;
        const hit = backingValue(num, pairs);
        if (hit) rows.push(`step ${k} [${v.name}] ${where}: "${num.raw}" = ${hit}`);
        else failures.push(`step ${k} [${v.name}] ${where}: "${num.raw}" (${num.n}) matches no model value`);
      }
    }
  });
  return { checked, failures, rows };
}

// ---- challenges ------------------------------------------------------------------------------------

/**
 * The page's compiler for a check (director.mjs compileFn): `return (<src>);`, which must give a
 * function. It evaluates the lesson's own check source, which the page itself evaluates the same way;
 * the gate runs it in the same place it runs the lesson (inside the build sandbox).
 */
export function compileCheck(src) {
  const fn = new Function("return (" + src + ");")();
  if (typeof fn !== "function") throw new Error("the check source did not evaluate to a function");
  return fn;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A control the player shows as a percent (director.mjs formatControlValue): unit "%" on a 0-1 range.
const isPercent01 = (c) => c.unit === "%" && Number(c.max) <= 1.0001 && Number(c.min) >= 0;

function pinValue(raw, control) {
  const t = raw.trim().toLowerCase();
  const pct = /%|percent/.test(t);
  let n;
  if (/^\d/.test(t)) n = Number(t.replace(/,/g, "").match(/^[\d.]+/)[0]);
  else {
    const words = t.replace(/\s*(?:%|percent)$/, "").split(/[\s-]+/).filter(Boolean);
    if (!words.length || !words.every(isNumberWord)) return null;
    n = wordValue(words);
  }
  if (!Number.isFinite(n)) return null;
  if (isPercent01(control) && (pct || n > 1)) n /= 100;
  return n;
}

/**
 * The controls a challenge prompt pins by label: "keep|leave|hold|set [the] <label> at|to <n>", with n
 * in digits or words. A pin on a control shown as a percent is scaled to its 0-1 value.
 */
export function pinnedControls(prompt, controls) {
  const text = normalizeDisplayText(prompt);
  const pins = [];
  for (const c of controls || []) {
    const labels = [...new Set([c.label, c.id].filter(Boolean).map(String))];
    for (const label of labels) {
      const re = new RegExp(
        `\\b(?:keep|leave|hold|set)\\s+(?:the\\s+)?${escapeRe(label)}\\s+(?:at|to)\\s+((?:\\d[\\d,]*(?:\\.\\d+)?|[a-z]+(?:-[a-z]+)?(?:\\s+(?:hundred|thousand|million))?)(?:\\s*%|\\s+percent)?)(?!\\w|\\.\\d)`,
        "i",
      );
      const m = text.match(re);
      if (!m) continue;
      const value = pinValue(m[1], c);
      if (value !== null) {
        pins.push({ id: c.id, label: c.label, value, raw: m[0] });
        break;
      }
    }
  }
  return pins;
}

// The values of one control's axis: min to max by its step (the page's input range).
function axisValues(c) {
  const min = Number(c.min);
  const max = Number(c.max);
  if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) return [];
  const step = Number(c.step) > 0 ? Number(c.step) : 1;
  const out = [];
  for (let i = 0; i <= 1e6; i++) {
    const x = Number((min + i * step).toFixed(6));
    if (x > max + 1e-9) break;
    out.push(x);
  }
  if (Math.abs(out[out.length - 1] - max) > 1e-9) out.push(Number(max.toFixed(6)));
  return out;
}

function thin(values, keep) {
  if (values.length <= AXIS_THIN) return values;
  const every = Math.ceil(values.length / AXIS_THIN);
  const picked = values.filter((_, j) => j % every === 0 || j === values.length - 1);
  return [...new Set([...picked, ...keep])].sort((a, b) => a - b);
}

/**
 * The challenge at step k under a variant, swept over the controls' grid with the check compiled as
 * the page compiles it and called as the page calls it, (simOut, params, variant). A check that throws
 * accepts nothing. Long axes are thinned to about nine values when the grid is over GRID_CAP states,
 * keeping each axis's pinned, default and step values; past the cap the sweep stops and is flagged.
 */
export function acceptanceTable({ config, simModel, k, variant }) {
  const step = (config?.steps || [])[k];
  const controls = (config?.controls || []).filter((c) => c && c.id);
  const pins = pinnedControls(step?.tryOut?.prompt ?? "", controls);
  const result = {
    step: k,
    variant,
    solvable: false,
    accepted: Object.fromEntries(controls.map((c) => [c.id, []])),
    pins: pins.map(({ id, label, value }) => ({ id, label, value })),
    states: 0,
    thinned: false,
    truncated: false,
    error: null,
  };
  let check;
  try {
    check = compileCheck(step?.tryOut?.checkSrc ?? "");
  } catch (err) {
    result.error = `the check does not compile: ${err?.message ?? err}`;
    return result;
  }
  const accepts = (params) => {
    try {
      return Boolean(check(runModel(simModel, params, variant, 0), params, variant));
    } catch {
      return false;
    }
  };
  const base = stepParams(config, k, variant);
  if (!controls.length) {
    // No controls: the challenge is solved or not at the step's own inputs.
    result.states = 1;
    result.solvable = accepts(base);
    return result;
  }
  const vObj = pageVariants(config).find((v) => v.name === variant);
  let axes = controls.map((c) => {
    const vals = axisValues(c);
    const pinned = pins.filter((p) => p.id === c.id).map((p) => p.value);
    return [...new Set([...vals, ...pinned])].sort((a, b) => a - b);
  });
  if (axes.reduce((a, b) => a * b.length, 1) > GRID_CAP) {
    result.thinned = true;
    axes = axes.map((vals, i) => {
      const c = controls[i];
      const keep = [base[c.id], vObj?.defaults?.[c.id], step?.sim?.[c.id], ...pins.filter((p) => p.id === c.id).map((p) => p.value)]
        .filter((x) => typeof x === "number" && Number.isFinite(x));
      return thin(vals, keep);
    });
  }
  const seen = controls.map(() => new Set());
  const idx = axes.map(() => 0);
  if (axes.some((a) => a.length === 0)) return result;
  for (;;) {
    if (result.states >= GRID_CAP) {
      result.truncated = true;
      break;
    }
    result.states += 1;
    const params = { ...base };
    controls.forEach((c, i) => {
      params[c.id] = axes[i][idx[i]];
    });
    if (accepts(params)) {
      result.solvable = true;
      controls.forEach((c, i) => seen[i].add(params[c.id]));
    }
    let i = 0;
    while (i < idx.length && ++idx[i] >= axes[i].length) {
      idx[i] = 0;
      i += 1;
    }
    if (i === idx.length) break;
  }
  controls.forEach((c, i) => {
    result.accepted[c.id] = [...seen[i]].sort((a, b) => a - b);
  });
  return result;
}

const fmtSet = (vals) => (vals.length > 12 ? `${vals.slice(0, 12).join(",")},…` : vals.join(","));

/**
 * The pinned-control and solvability rules over every challenge in every variant. Returns
 * { failures, tables }, where failures read `step 5 [busy] prompt pins Issues=8 but the check accepts
 * issues=4,5,6,7` or `step 5 [busy] the check accepts no state (unsolvable)`.
 */
export function auditChallenges({ config, simModel }) {
  const failures = [];
  const tables = [];
  (config?.steps || []).forEach((step, k) => {
    if (!step?.tryOut) return;
    for (const v of pageVariants(config)) {
      const t = acceptanceTable({ config, simModel, k, variant: v.name });
      tables.push(t);
      if (t.error) {
        failures.push(`step ${k} [${v.name}] ${t.error}`);
        continue;
      }
      if (t.truncated) failures.push(`step ${k} [${v.name}] the grid passed ${GRID_CAP} states and was cut short`);
      if (!t.solvable) {
        failures.push(`step ${k} [${v.name}] the check accepts no state (unsolvable)`);
        continue;
      }
      for (const pin of t.pins) {
        const other = t.accepted[pin.id].filter((x) => !close(x, pin.value));
        if (other.length) {
          failures.push(`step ${k} [${v.name}] prompt pins ${pin.label}=${pin.value} but the check accepts ${pin.id}=${fmtSet(other)}`);
        }
      }
    }
  });
  return { failures, tables };
}

/**
 * The model table for reviewers: per step and variant the inputs and scalar outputs, and per
 * challenge and variant the acceptance table. A model whose simModel takes a third argument runs per
 * frame on the page; it is evaluated at t = 0 here and flagged.
 */
export function modelTable({ config, simModel, challengeTables }) {
  const steps = [];
  (config?.steps || []).forEach((_, k) => {
    for (const v of pageVariants(config)) {
      const inputs = stepParams(config, k, v.name);
      let outputs = null;
      let error = null;
      try {
        outputs = Object.fromEntries(scalars(runModel(simModel, inputs, v.name, 0)));
      } catch (err) {
        error = String(err?.message ?? err);
      }
      steps.push({ step: k, variant: v.name, inputs: Object.fromEntries(scalars(inputs)), outputs, error });
    }
  });
  return {
    schema_version: 1,
    time_dependent: typeof simModel === "function" && simModel.length >= 3,
    evaluated_at_t: 0,
    steps,
    challenges: (challengeTables || []).map(({ step, variant, solvable, accepted, pins, states, thinned, truncated, error }) => ({
      step,
      variant,
      solvable,
      accepted,
      pins,
      states,
      thinned,
      truncated,
      error,
    })),
  };
}
