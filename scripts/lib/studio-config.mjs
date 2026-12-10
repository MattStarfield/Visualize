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
