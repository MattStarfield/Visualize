import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  TokenLimitError,
  countSpeechTokens,
  encodeWavCompact,
  fitPiecesToTokenLimit,
  normalizeDisplayText,
  normalizeSpokenText,
  speechTokenLimit,
  splitClauses,
  splitSentences,
} from "./studio-voice.mjs";

describe("scripts/studio-voice.mjs Kokoro spoken-text normalizer", () => {
  it("normalizes Big-O complexity notation cleanly for TTS", () => {
    assert.equal(
      normalizeSpokenText("An LRU cache answers every lookup in O(1) time."),
      "An LRU cache answers every lookup in big O of 1 time.",
    );
    assert.equal(
      normalizeSpokenText("Linear search scans in O(n) steps."),
      "Linear search scans in big O of n steps.",
    );
    assert.equal(
      normalizeSpokenText("Balanced trees search in O(log n) and merge sort runs in O(n log n)."),
      "Balanced trees search in big O of log n and merge sort runs in big O of n log n.",
    );
    assert.equal(
      normalizeSpokenText("Naive quadratic loops take O(n^2) time."),
      "Naive quadratic loops take big O of n squared time.",
    );
  });

  it("normalizes ratios while leaving timestamps untouched", () => {
    assert.equal(
      normalizeSpokenText("High-bypass turbofans reach an 8:1 bypass ratio versus 1:1 in early jets."),
      "High-bypass turbofans reach an 8 to 1 bypass ratio versus 1 to 1 in early jets.",
    );
    assert.equal(
      normalizeSpokenText("Aspect ratio is 16:9 at 12:30:45."),
      "Aspect ratio is 16 to 9 at 12:30:45.",
    );
  });

  it("normalizes multipliers (× and x) without mangling hex literals or CSS units", () => {
    assert.equal(
      normalizeSpokenText("Pressure rises 26× across the compressor, or 30x at takeoff."),
      "Pressure rises 26 times across the compressor, or 30 times at takeoff.",
    );
    assert.equal(
      normalizeSpokenText("A 2.5× speedup beats 16px margins and 0x1F flags."),
      "A 2.5 times speedup beats 16px margins and 0x1F flags.",
    );
  });

  it("normalizes physics units and comparison/arrow symbols", () => {
    assert.equal(
      normalizeSpokenText("Throat ΔP reaches 14 kPa at 45 m/s, atomizing droplets to 33 µm through a 1.2 mm nozzle."),
      "Throat pressure drop reaches 14 kilopascals at 45 meters per second, atomizing droplets to 33 micrometers through a 1.2 millimeters nozzle.",
    );
    assert.equal(
      normalizeSpokenText("Greek mu 25μm also expands cleanly."),
      "Greek mu 25 micrometers also expands cleanly.",
    );
    assert.equal(
      normalizeSpokenText("Set throttle ≥85% and capacity ≤3 to watch A → B and B ↔ C."),
      "Set throttle at least 85% and capacity at most 3 to watch A to B and B and C.",
    );
  });

  it("preserves explicit phonetic markers in spoken text while keeping crisp symbols in display text", () => {
    const raw = "Follow [A|ay] → {B} in O(1) time with ΔP ≥ 12 kPa and 8:1 ratio (26×).";
    assert.equal(
      normalizeSpokenText(raw),
      "Follow ay to bee in big O of 1 time with pressure drop at least 12 kilopascals and 8 to 1 ratio (26 times).",
    );
    assert.equal(
      normalizeDisplayText(raw),
      "Follow A → B in O(1) time with ΔP ≥ 12 kPa and 8:1 ratio (26×).",
    );
  });
});

describe("scripts/studio-voice.mjs encoder", () => {
  const wav = Buffer.from("RIFF-fake-wav");
  const stubExec = (ok) => {
    const calls = [];
    const exec = (cmd, args) => {
      calls.push([cmd, ...args]);
      if (!ok.includes(cmd)) throw new Error(`${cmd}: not found`);
    };
    return { calls, exec, readFile: (path) => Buffer.from(`encoded:${path.split(".").pop()}`) };
  };

  it("encodes MP3 at 48 kb/s mono with ffmpeg first", () => {
    const s = stubExec(["ffmpeg", "afconvert"]);
    const out = encodeWavCompact(wav, "t", { exec: s.exec, readFile: s.readFile });
    assert.equal(out.type, "audio/mpeg");
    assert.equal(out.format, "mp3");
    assert.equal(String(out.encoded), "encoded:mp3");
    assert.equal(s.calls.length, 1);
    const args = s.calls[0];
    assert.equal(args[0], "ffmpeg");
    for (const a of ["libmp3lame", "48k"]) assert.ok(args.includes(a), `missing ${a}`);
    assert.equal(args[args.indexOf("-ac") + 1], "1");
  });

  it("falls back to AAC with afconvert when ffmpeg cannot write MP3", () => {
    const s = stubExec(["afconvert"]);
    const out = encodeWavCompact(wav, "t", { exec: s.exec, readFile: s.readFile });
    assert.equal(out.type, "audio/mp4");
    assert.equal(out.format, "aac");
  });

  it("fails instead of writing WAV unless --allow-wav", () => {
    const s = stubExec([]);
    assert.throws(() => encodeWavCompact(wav, "t", { exec: s.exec, readFile: s.readFile }), /no MP3 encoder.*--allow-wav/);
    const out = encodeWavCompact(wav, "t", { exec: s.exec, readFile: s.readFile, allowWav: true });
    assert.equal(out.type, "audio/wav");
    assert.equal(out.encoded, wav);
  });
});

describe("scripts/studio-voice.mjs sentences and the token limit", () => {
  // A stand-in for the speech model's count: one token per word, plus two markers.
  const countWords = async (text) => text.split(/\s+/).filter(Boolean).length + 2;

  it("splits at clause punctuation and keeps the punctuation", () => {
    assert.deepEqual(splitClauses("One, two; three: four \u2014 five."), ["One,", "two;", "three:", "four \u2014", "five."]);
  });

  it("keeps sentences within the limit as they are", async () => {
    const { pieces } = await fitPiecesToTokenLimit(["A short one.", "Another short one."], countWords, 10);
    assert.deepEqual(pieces, ["A short one.", "Another short one."]);
  });

  it("splits a sentence over the limit at its clauses, joining clauses while they fit", async () => {
    const long = "alpha beta gamma, delta epsilon zeta, eta theta iota, kappa lambda.";
    assert.ok((await countWords(long)) > 10);
    const { pieces, counts } = await fitPiecesToTokenLimit([long], countWords, 10);
    assert.deepEqual(pieces, ["alpha beta gamma, delta epsilon zeta,", "eta theta iota, kappa lambda."]);
    assert.ok(counts.every((c) => c <= 10));
    assert.equal(pieces.join(" "), long, "nothing is dropped");
  });

  it("fails, naming the step and the count, when a clause is still over the limit", async () => {
    const clause = Array.from({ length: 20 }, (_, i) => `w${i}`).join(" ");
    await assert.rejects(
      fitPiecesToTokenLimit([`${clause}.`], countWords, 10, "busy step 3"),
      (err) => err instanceof TokenLimitError && /busy step 3: .* 22 tokens, over .* limit of 10/.test(err.message),
    );
  });
});

// The real tokenizer and phonemizer, without the speech model. Needs the Kokoro tokenizer files in
// the transformers cache (present after the first studio-voice run); skipped when they are not.
const kokoroRequire = (() => {
  try {
    return createRequire(import.meta.resolve("kokoro-js"));
  } catch {
    return null;
  }
})();
const transformersPath = (() => {
  try {
    return kokoroRequire?.resolve("@huggingface/transformers") ?? null;
  } catch {
    return null;
  }
})();
const tokenizerCached =
  transformersPath != null &&
  (() => {
    let dir = dirname(transformersPath);
    for (let i = 0; i < 4; i++) {
      if (existsSync(join(dir, ".cache/onnx-community/Kokoro-82M-v1.0-ONNX/tokenizer.json"))) return true;
      dir = dirname(dir);
    }
    return false;
  })();

describe("scripts/studio-voice.mjs with the real tokenizer", { skip: tokenizerCached ? false : "Kokoro tokenizer files are not cached" }, () => {
  it("keeps the last sentence and counts the speech model's tokens", async () => {
    const tm = await import(pathToFileURL(transformersPath).href);
    const AutoTokenizer = tm.AutoTokenizer ?? tm.default?.AutoTokenizer;
    const { KokoroTTS, TextSplitterStream } = await import("kokoro-js");
    const tts = new KokoroTTS(null, await AutoTokenizer.from_pretrained("onnx-community/Kokoro-82M-v1.0-ONNX"));
    assert.equal(speechTokenLimit(tts), 512);
    const text =
      "The first sentence sets the scene. The second adds a detail, and then another one. The third and last sentence ends here.";
    const sentences = splitSentences(text, TextSplitterStream);
    assert.equal(sentences.length, 3);
    assert.equal(sentences.at(-1), "The third and last sentence ends here.");
    const count = (t) => countSpeechTokens(tts, t, "af_heart");
    const long = Array.from({ length: 9 }, () => text).join(" ");
    assert.ok((await count(long)) > 512, "a long paragraph is over the limit as one piece");
    const { counts } = await fitPiecesToTokenLimit(splitSentences(long, TextSplitterStream), count, 512);
    assert.ok(counts.every((c) => c <= 512));
    assert.equal(typeof tts.tokenizer, "function", "the tokenizer is restored after counting");
  });
});
