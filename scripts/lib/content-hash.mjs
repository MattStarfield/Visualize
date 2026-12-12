// The content hash of a built Studio page: the SHA-256 of the page with its narration payload
// (the value of STUDIO_CONFIG.voice) replaced by `null`.
//
// Narration is added after a lesson is reviewed, and it changes exactly one value in the page: the
// last key of STUDIO_CONFIG. So a reviewed page and the same page with narration added have the same
// content hash, and a review can stay valid through the voice step. For a page without narration
// the content hash equals the plain SHA-256 of the page.
//
// Narration also carries the captions: a voiced page shows each clip's `text` instead of the step's
// narration. clipTextMismatches() checks that every clip's text is its step's narration in display
// form, so the captions a learner reads are the captions that were reviewed.
//
// The definition is in references/studio-qa.md, "Content hash".

import { createHash } from "node:crypto";
import { findStudioConfigSpan } from "./studio-config.mjs";
import { normalizeDisplayText, normalizeSpokenText } from "../studio-voice.mjs";

const sha256 = (text) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

// The end of the JSON value starting at `from`: the index of the comma or closing brace that ends it
// at the object's own level. Strings are skipped, so braces and commas inside them do not count.
function valueEnd(text, from, limit) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let j = from; j < limit; j++) {
    const ch = text[j];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") {
      if (depth === 0) return j;
      depth -= 1;
    } else if (ch === "," && depth === 0) return j;
  }
  return limit;
}

// The end of the string literal opening at `from` (index just past its closing quote).
function stringEnd(text, from, limit) {
  let escaped = false;
  for (let j = from + 1; j < limit; j++) {
    const ch = text[j];
    if (escaped) escaped = false;
    else if (ch === "\\") escaped = true;
    else if (ch === '"') return j + 1;
  }
  throw new Error("STUDIO_CONFIG has an unterminated string");
}

/**
 * The top-level keys of the JSON object in text[start, end) (text[start] is "{", text[end - 1] is
 * "}"), in order, each with the span of its value: [{ key, valueStart, valueEnd }].
 */
export function topLevelEntries(text, start, end) {
  if (text[start] !== "{" || text[end - 1] !== "}") throw new Error("STUDIO_CONFIG is not an object");
  const close = end - 1;
  const entries = [];
  let i = start + 1;
  const skipSpace = () => {
    while (i < close && /\s/.test(text[i])) i += 1;
  };
  for (;;) {
    skipSpace();
    if (i >= close) break;
    if (text[i] !== '"') throw new Error(`STUDIO_CONFIG has no key at offset ${i - start}`);
    const keyEnd = stringEnd(text, i, close);
    const key = JSON.parse(text.slice(i, keyEnd));
    i = keyEnd;
    skipSpace();
    if (text[i] !== ":") throw new Error(`STUDIO_CONFIG key "${key}" has no value`);
    i += 1;
    skipSpace();
    const valueStart = i;
    let stop = valueEnd(text, i, close);
    i = stop;
    while (stop > valueStart && /\s/.test(text[stop - 1])) stop -= 1;
    entries.push({ key, valueStart, valueEnd: stop });
    if (text[i] === ",") i += 1;
  }
  return entries;
}

function asText(html) {
  if (typeof html === "string") return html;
  if (Buffer.isBuffer(html)) {
    const text = html.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(html)) throw new Error("the page is not valid UTF-8");
    return text;
  }
  throw new Error("expected the page as a string or a Buffer");
}

/**
 * The page with the value of STUDIO_CONFIG.voice replaced by `null`, byte for byte otherwise.
 * The page's own config is found by findStudioConfigSpan (the last one in the page). `voice` must be
 * its last top-level key; anything after it would be outside what the voice step may change, so
 * that throws, naming the key. A config with no `voice` key is returned unchanged.
 */
export function stripVoice(html) {
  const text = asText(html);
  const span = findStudioConfigSpan(text);
  if (!span) throw new Error("the page has no complete STUDIO_CONFIG object");
  const entries = topLevelEntries(text, span.start, span.end);
  const at = entries.map((e) => e.key).lastIndexOf("voice");
  if (at === -1) return text;
  if (entries.filter((e) => e.key === "voice").length > 1) {
    throw new Error("STUDIO_CONFIG has more than one top-level \"voice\" key");
  }
  if (at !== entries.length - 1) {
    throw new Error(`STUDIO_CONFIG.voice is not the last key: "${entries[at + 1].key}" follows it`);
  }
  const { valueStart, valueEnd: stop } = entries[at];
  return text.slice(0, valueStart) + "null" + text.slice(stop);
}

/** The content hash: lowercase hex SHA-256 of stripVoice(html). */
export function computeContentSha256(html) {
  return sha256(stripVoice(html));
}

// The clip list the player uses for a variant (director.mjs getVoiceClip): the variant's own list,
// else the first variant's, else a bare list, else the first list in the map.
function clipListFor(voice, variantName, firstVariant) {
  const map = voice && typeof voice.variants === "object" && voice.variants !== null ? voice.variants : voice;
  if (Array.isArray(map?.[variantName])) return map[variantName];
  if (Array.isArray(map?.[firstVariant])) return map[firstVariant];
  if (Array.isArray(voice)) return voice;
  if (map && typeof map === "object") return Object.values(map).find((v) => Array.isArray(v)) ?? null;
  return null;
}

/**
 * Every place a voiced page's captions differ from its reviewed narration, as readable strings
 * naming the step and the variant. Empty when the page has no voice or every clip matches.
 *
 * Reads every voice shape the player reads: `{ voice, variants: { [name]: clips } }`, the pooled
 * `{ voice, pool, variants }`, a bare `{ [name]: clips }` map and a bare clip list. For each of the
 * page's variants (one named "default" when it has none) the list the player would use must have one
 * entry per step, and entry k's `text` must equal normalizeDisplayText(steps[k].narration). A `null`
 * entry is accepted only where the step has nothing to speak (normalizeSpokenText is empty).
 */
export function clipTextMismatches(config) {
  const voice = config?.voice;
  if (voice == null) return [];
  const steps = Array.isArray(config?.steps) ? config.steps : [];
  const names = Array.isArray(config?.variants) && config.variants.length
    ? config.variants.map((v) => String(v?.name ?? "default"))
    : ["default"];
  const out = [];
  for (const name of names) {
    const list = clipListFor(voice, name, names[0]);
    if (!list) {
      out.push(`variant ${name}: the voice has no clip list`);
      continue;
    }
    if (list.length !== steps.length) {
      out.push(`variant ${name}: the voice has ${list.length} clips for ${steps.length} steps`);
    }
    for (let k = 0; k < steps.length; k++) {
      const clip = list[k] ?? null;
      const narration = steps[k]?.narration ?? "";
      if (clip === null || typeof clip !== "object") {
        if (normalizeSpokenText(narration)) out.push(`step ${k} [${name}]: no clip, but the step has narration`);
        continue;
      }
      const expected = normalizeDisplayText(narration);
      if (clip.text !== expected) {
        out.push(`step ${k} [${name}]: clip text ${JSON.stringify(clip.text ?? null)} is not the narration ${JSON.stringify(expected)}`);
      }
    }
  }
  return out;
}
