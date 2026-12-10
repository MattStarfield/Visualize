#!/usr/bin/env node
// Offline Kokoro TTS narrator for Antigravity Studio pages.
//
//   node scripts/studio-voice.mjs <steps-or-config.json> --out <voice.json> [--voice af_heart] [--speed 0.95]
//   node scripts/studio-voice.mjs --from-html <dist/page.html> --out <folder>/voice.json [--voice af_heart] [--speed 0.95]
//
// Extracts STUDIO_CONFIG steps & variants (or reads a JSON file), synthesizes every step's
// narration offline with kokoro-js one sentence at a time (applying spoken-text normalization for
// TTS while keeping original crisp subtitle text in voice.json), encodes each clip as MP3 (48 kb/s,
// mono) with ffmpeg, and writes:
//   { voice, variants: { [name]: [{ duration, type, audio, text }] } }
//
// The speech model drops whatever is past its token limit without a message, so every sentence is
// counted first: one over the limit is split at its clauses, and the run fails (naming the step) if a
// clause is still too long. Without ffmpeg on macOS it writes AAC with afconvert; with neither it
// fails unless --allow-wav is given.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const LETTER = {
  A: "ay", B: "bee", C: "see", D: "dee", E: "ee", F: "eff", G: "jee",
  H: "aitch", I: "eye", J: "jay", K: "kay", L: "ell", M: "em", N: "en",
  O: "oh", P: "pee", Q: "cue", R: "ar", S: "ess", T: "tee", U: "you",
  V: "vee", W: "double you", X: "ex", Y: "why", Z: "zee",
};

function parseArgs(argv) {
  let inputJson = null;
  let fromHtml = null;
  let outPath = null;
  let voice = "af_heart";
  let speed = 0.95;
  let allowWav = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--from-html") fromHtml = argv[++i] ?? null;
    else if (arg === "--out") outPath = argv[++i] ?? null;
    else if (arg === "--voice") voice = argv[++i] ?? voice;
    else if (arg === "--speed") speed = Number(argv[++i] ?? speed);
    else if (arg === "--allow-wav") allowWav = true;
    else if (arg === "-h" || arg === "--help") {
      console.log(
        [
          "Usage:",
          "  node scripts/studio-voice.mjs <steps-or-config.json> --out <voice.json> [--voice af_heart] [--speed 0.95] [--allow-wav]",
          "  node scripts/studio-voice.mjs --from-html <dist/page.html> --out <folder>/voice.json [--voice af_heart] [--speed 0.95] [--allow-wav]",
        ].join("\n"),
      );
      process.exit(0);
    } else if (!arg.startsWith("--") && !inputJson) {
      inputJson = arg;
    }
  }
  return {
    inputJson,
    fromHtml,
    outPath,
    voice,
    speed: Number.isFinite(speed) && speed > 0 ? speed : 0.95,
    allowWav,
  };
}

/**
 * Extract the serialized STUDIO_CONFIG JSON literal from a built Studio HTML file.
 */
export function extractStudioConfigFromHtml(html) {
  const markerRe = /\bconst\s+STUDIO_CONFIG\s*=\s*/g;
  let lastMatch = null;
  let m;
  while ((m = markerRe.exec(html))) {
    lastMatch = m;
  }
  if (!lastMatch) {
    throw new Error("Could not find `const STUDIO_CONFIG = ...` in the provided HTML file.");
  }

  let idx = lastMatch.index + lastMatch[0].length;
  while (idx < html.length && /\s/.test(html[idx])) idx += 1;
  if (html[idx] !== "{") {
    throw new Error("STUDIO_CONFIG in HTML does not start with a JSON object `{`.");
  }

  let depth = 0;
  let inStr = false;
  let escaped = false;
  let end = -1;

  for (let i = idx; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }

  if (end < 0) {
    throw new Error("Unterminated STUDIO_CONFIG JSON object in HTML.");
  }
  return JSON.parse(html.slice(idx, end));
}

export function normalizeDisplayText(raw) {
  return String(raw ?? "")
    .replace(/\[([^\]|]+)\|[^\]]+\]/g, "$1")
    .replace(/\{([^}]+)\}/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalize technical/math/physics notation into natural spoken phrasing for Kokoro TTS,
 * without altering the crisp on-screen subtitle stored in `voice.json`.
 */
export function normalizeSpokenText(raw) {
  let out = String(raw ?? "")
    // Explicit phonetic markers from Studio narration scripts
    .replace(/\[([^\]|]+)\|[^\]]+\]/g, (_, phrase) =>
      /^[A-Z]$/.test(phrase.trim()) ? LETTER[phrase.trim()] : phrase,
    )
    .replace(/\{([A-Z])\}/g, (_, l) => LETTER[l])
    .replace(/\{([^}]+)\}/g, "$1");

  // Big-O complexity notation: O(1), O(n), O(log n), O(n log n), O(n^2), etc.
  out = out.replace(/\bO\(\s*([^)]+?)\s*\)/g, (_, inner) => {
    const expr = inner
      .replace(/\s+/g, " ")
      .trim()
      .replace(/\^2\b|²/g, " squared")
      .replace(/\^3\b|³/g, " cubed")
      .replace(/\s*\+\s*/g, " plus ");
    return `big O of ${expr}`;
  });

  // Ratios such as 8:1, 1:1, 16:9 (skip timestamps like 12:30:45)
  out = out.replace(/(?<!\d:)\b(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\b(?!:\d)/g, "$1 to $2");

  // Multipliers such as 26×, 30x, 2.5× (avoid hex like 0x1F or CSS units like 16px)
  out = out.replace(
    /(?<![A-Za-z0-9.])(\d+(?:\.\d+)?)\s*(?:×|(?<![A-Za-z])[xX](?![A-Za-z0-9]))/g,
    "$1 times",
  );

  // Units and physics/math symbols
  out = out
    .replace(/[\u0394\u2206]P\b/g, "pressure drop")
    .replace(/(\d+(?:\.\d+)?)\s*[\u00b5\u03bc]m\b/g, "$1 micrometers")
    .replace(/(?<![A-Za-z])[\u00b5\u03bc]m\b/g, "micrometers")
    .replace(/(\d+(?:\.\d+)?)\s*kPa\b/g, "$1 kilopascals")
    .replace(/\bkPa\b/g, "kilopascals")
    .replace(/(\d+(?:\.\d+)?)\s*m\/s\b/g, "$1 meters per second")
    .replace(/\bm\/s\b/g, "meters per second")
    .replace(/(\d+(?:\.\d+)?)\s*mm\b/g, "$1 millimeters")
    .replace(/\bmm\b/g, "millimeters")
    .replace(/≥\s*/g, "at least ")
    .replace(/≤\s*/g, "at most ")
    .replace(/↔/g, " and ")
    .replace(/→/g, " to ");

  return out.replace(/\s+/g, " ").trim();
}

function resolveVariantSteps(config) {
  if (Array.isArray(config)) {
    return { default: config };
  }
  if (config && typeof config === "object") {
    if (Array.isArray(config.steps)) {
      const variants =
        Array.isArray(config.variants) && config.variants.length > 0
          ? config.variants.map((v) => String(v?.name ?? "default"))
          : ["default"];
      const out = {};
      for (const name of variants) {
        out[name] = config.steps.map((step) => {
          const perVariant = step?.narrationByVariant?.[name];
          return {
            ...step,
            narration: perVariant != null ? String(perVariant) : String(step?.narration ?? step?.voice ?? ""),
          };
        });
      }
      return out;
    }
    if (config.variants && typeof config.variants === "object" && !Array.isArray(config.variants)) {
      const out = {};
      for (const [name, list] of Object.entries(config.variants)) {
        if (Array.isArray(list)) out[name] = list;
      }
      if (Object.keys(out).length > 0) return out;
    }
  }
  throw new Error("Input must contain `steps` array (or be a JSON array of step objects).");
}

function encodeFloatPcmToWav(samples, rate) {
  const wav = Buffer.alloc(44 + samples.length * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + samples.length * 2, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767)));
    wav.writeInt16LE(clamped, 44 + i * 2);
  }
  return wav;
}

/**
 * Encodes a WAV buffer for the page. MP3 (48 kb/s, mono) through ffmpeg plays in every browser;
 * without ffmpeg, macOS's afconvert writes AAC; with neither the call throws, unless `allowWav`.
 * Returns { encoded, type, format }. `exec` and `readFile` are injectable for tests.
 */
export function encodeWavCompact(wav, tag, { allowWav = false, exec = execFileSync, readFile = readFileSync } = {}) {
  const base = join(tmpdir(), `studio-voice-${process.pid}-${Date.now()}-${tag}`);
  const wavPath = `${base}.wav`;
  const mp3Path = `${base}.mp3`;
  const m4aPath = `${base}.m4a`;
  try {
    writeFileSync(wavPath, wav);
    try {
      exec(
        "ffmpeg",
        ["-y", "-loglevel", "error", "-i", wavPath, "-c:a", "libmp3lame", "-b:a", "48k", "-ac", "1", mp3Path],
        { stdio: "ignore" },
      );
      return { encoded: readFile(mp3Path), type: "audio/mpeg", format: "mp3" };
    } catch {
      // No ffmpeg, or an ffmpeg without libmp3lame.
    }
    try {
      exec("afconvert", ["-f", "m4af", "-d", "aac", "-b", "64000", wavPath, m4aPath], { stdio: "ignore" });
      return { encoded: readFile(m4aPath), type: "audio/mp4", format: "aac" };
    } catch {
      // Not macOS.
    }
    if (allowWav) return { encoded: wav, type: "audio/wav", format: "wav" };
    throw new Error(
      "no MP3 encoder: install ffmpeg with libmp3lame (on macOS, afconvert writes AAC instead), or pass --allow-wav to write uncompressed WAV",
    );
  } finally {
    rmSync(wavPath, { force: true });
    rmSync(mp3Path, { force: true });
    rmSync(m4aPath, { force: true });
  }
}

/**
 * Splits narration into sentences with kokoro-js's own splitter. Its synchronous iterator flushes
 * the buffer, so the last sentence is kept (its async stream never yields the last one).
 */
export function splitSentences(text, TextSplitterStream) {
  const splitter = new TextSplitterStream();
  splitter.push(String(text ?? ""));
  return [...splitter].map((p) => p.trim()).filter(Boolean);
}

/** Splits a sentence after its clause punctuation (; : , and dashes), keeping the punctuation. */
export function splitClauses(sentence) {
  return String(sentence)
    .split(/(?<=[;:,\u2014\u2013])\s+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

export class TokenLimitError extends Error {
  constructor(label, count, max) {
    super(
      `${label}: a piece of narration is ${count} tokens, over the speech model's limit of ${max} (it would be cut off); write shorter sentences`,
    );
    this.name = "TokenLimitError";
    this.count = count;
    this.max = max;
  }
}

/**
 * Returns the pieces to synthesize, each within `maxTokens`: a sentence that is over is split at its
 * clauses, and neighbouring clauses are joined again while they fit. Throws TokenLimitError (naming
 * `label`) when a single clause is still over. `countTokens(text)` returns a piece's token count.
 */
export async function fitPiecesToTokenLimit(sentences, countTokens, maxTokens, label = "narration") {
  const pieces = [];
  const counts = [];
  for (const sentence of sentences) {
    const whole = await countTokens(sentence);
    if (whole <= maxTokens) {
      pieces.push(sentence);
      counts.push(whole);
      continue;
    }
    let current = null;
    let currentCount = 0;
    for (const clause of splitClauses(sentence)) {
      const alone = await countTokens(clause);
      if (alone > maxTokens) throw new TokenLimitError(label, alone, maxTokens);
      if (current !== null) {
        const joined = `${current} ${clause}`;
        const joinedCount = await countTokens(joined);
        if (joinedCount <= maxTokens) {
          current = joined;
          currentCount = joinedCount;
          continue;
        }
        pieces.push(current);
        counts.push(currentCount);
      }
      current = clause;
      currentCount = alone;
    }
    if (current !== null) {
      pieces.push(current);
      counts.push(currentCount);
    }
  }
  return { pieces, counts };
}

const COUNT_ONLY = Symbol("count-only");

/**
 * Counts the tokens the speech model would get for `text`, including its two markers. kokoro-js's
 * generate() phonemizes the text and then calls its tokenizer with truncation on; this wraps that
 * tokenizer for one call, reads the untruncated count and stops before the model runs.
 */
export async function countSpeechTokens(tts, text, voice) {
  const real = tts.tokenizer;
  let count = null;
  tts.tokenizer = new Proxy(real, {
    apply(target, thisArg, args) {
      const out = Reflect.apply(target, thisArg, [args[0], { ...(args[1] || {}), truncation: false }]);
      count = Number(out?.input_ids?.dims?.at?.(-1));
      throw COUNT_ONLY;
    },
  });
  try {
    await tts.generate(text, { voice });
  } catch (err) {
    if (err !== COUNT_ONLY) throw err;
  } finally {
    tts.tokenizer = real;
  }
  if (!Number.isFinite(count)) throw new Error("could not count the speech model's tokens");
  return count;
}

/** The speech model's token limit (two markers included), read from its tokenizer. */
export function speechTokenLimit(tts) {
  const max = Number(tts?.tokenizer?.model_max_length);
  return Number.isFinite(max) && max > 0 && max < 1e6 ? max : 512;
}

async function synthesizeClip(tts, rawNarration, { voice, speed, tag, label, maxTokens, allowWav, TextSplitterStream }) {
  const displayText = normalizeDisplayText(rawNarration);
  const spokenText = normalizeSpokenText(rawNarration);
  if (!spokenText) return null;

  // One sentence at a time, each counted first, so nothing is cut off at the model's token limit.
  const { pieces } = await fitPiecesToTokenLimit(
    splitSentences(spokenText, TextSplitterStream),
    (text) => countSpeechTokens(tts, text, voice),
    maxTokens,
    label,
  );
  const chunks = [];
  let rate = 24000;
  for (const piece of pieces) {
    const generated = await tts.generate(piece, { voice, speed });
    rate = generated.sampling_rate;
    chunks.push(generated.audio);
  }
  const gap = Math.round(0.15 * rate);
  const total = chunks.reduce((sum, c) => sum + c.length, 0) + gap * Math.max(0, chunks.length - 1);
  const x = new Float32Array(total);
  let at = 0;
  chunks.forEach((c, i) => {
    if (i > 0) at += gap;
    x.set(c, at);
    at += c.length;
  });

  const lead = Math.round(0.15 * rate);
  const tail = Math.round(0.35 * rate);
  const fade = Math.min(Math.round(0.02 * rate), Math.floor(x.length / 2));
  const all = new Float32Array(lead + x.length + tail);
  all.set(x, lead);
  for (let i = 0; i < fade; i++) {
    const gain = i / fade;
    all[lead + i] *= gain;
    all[lead + x.length - 1 - i] *= gain;
  }

  const duration = Number((all.length / rate).toFixed(3));
  const wav = encodeFloatPcmToWav(all, rate);
  const { encoded, type, format } = encodeWavCompact(wav, tag, { allowWav });

  return {
    clip: {
      duration,
      type,
      audio: encoded.toString("base64"),
      text: displayText,
    },
    format,
    pieces: pieces.length,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if ((!opts.inputJson && !opts.fromHtml) || !opts.outPath) {
    console.error(
      "Usage: node scripts/studio-voice.mjs (<steps.json> | --from-html <page.html>) --out <voice.json> [--voice af_heart] [--speed 0.95]",
    );
    process.exit(1);
  }

  let config;
  if (opts.fromHtml) {
    const htmlPath = resolve(opts.fromHtml);
    if (!existsSync(htmlPath)) {
      console.error(`studio-voice: HTML file not found: ${htmlPath}`);
      process.exit(1);
    }
    config = extractStudioConfigFromHtml(readFileSync(htmlPath, "utf8"));
  } else {
    const jsonPath = resolve(opts.inputJson);
    if (!existsSync(jsonPath)) {
      console.error(`studio-voice: JSON file not found: ${jsonPath}`);
      process.exit(1);
    }
    config = JSON.parse(readFileSync(jsonPath, "utf8"));
  }

  const variantSteps = resolveVariantSteps(config);

  let KokoroTTS;
  let TextSplitterStream;
  try {
    ({ KokoroTTS, TextSplitterStream } = await import("kokoro-js"));
  } catch {
    console.error("studio-voice: kokoro-js is not installed. Run `pnpm install` in the repo root.");
    process.exit(1);
  }

  const tts = await KokoroTTS.from_pretrained("onnx-community/Kokoro-82M-v1.0-ONNX", {
    dtype: "q8",
    device: "cpu",
  });

  const maxTokens = speechTokenLimit(tts);
  const clipCache = new Map();
  const variantsOut = {};
  const formats = new Set();
  let synthCount = 0;

  for (const [variantName, steps] of Object.entries(variantSteps)) {
    const tracks = [];
    for (let k = 0; k < steps.length; k++) {
      const raw = steps[k]?.narration ?? steps[k]?.voice ?? steps[k]?.text ?? "";
      const key = `${opts.voice}|${opts.speed}|${normalizeSpokenText(raw)}`;
      let clip;
      if (clipCache.has(key)) {
        clip = clipCache.get(key);
      } else {
        const made = await synthesizeClip(tts, raw, {
          voice: opts.voice,
          speed: opts.speed,
          tag: `${variantName}-${k}`,
          label: `${variantName} step ${k}`,
          maxTokens,
          allowWav: opts.allowWav,
          TextSplitterStream,
        });
        clip = made ? made.clip : null;
        clipCache.set(key, clip);
        if (made) {
          synthCount += 1;
          formats.add(made.format);
          process.stdout.write(
            `studio-voice: ${variantName} step ${k} -> ${clip.duration.toFixed(1)}s (${clip.type}, ${made.pieces} piece${made.pieces === 1 ? "" : "s"})\n`,
          );
        }
      }
      tracks.push(clip);
    }
    variantsOut[variantName] = tracks;
  }

  const absOut = resolve(opts.outPath);
  mkdirSync(dirname(absOut), { recursive: true });
  const payload = {
    voice: opts.voice,
    variants: variantsOut,
  };
  writeFileSync(absOut, JSON.stringify(payload));
  console.log(
    `studio-voice: wrote ${[...formats].join("+") || "no audio"} ${absOut} (${synthCount} unique clip${synthCount === 1 ? "" : "s"}, ${Object.keys(variantsOut).length} variant${Object.keys(variantsOut).length === 1 ? "" : "s"})`,
  );
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error(`studio-voice: ${err?.message ?? err}`);
    process.exit(1);
  });
}
