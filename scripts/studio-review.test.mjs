import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CHECK_STAMP_FILE,
  EXPECTED_SHOTS,
  MAX_REVIEW_ROUNDS,
  buildReviewBrief,
  computeFileSha256,
  computeHtmlSha256,
  REVIEW_DATA_RULE,
  REVIEW_MANIFEST,
  expectedReviewTiles,
  readReviewManifest,
  reviewCoverageErrors,
  shotPath,
  verifyReviewFile,
  expectedShots,
  themeGuidance,
} from "./studio-review.mjs";
import {
  clipTextMismatches,
  computeContentSha256,
  stripVoice,
  topLevelEntries,
} from "./lib/content-hash.mjs";
import { normalizeDisplayText } from "./studio-voice.mjs";
import { frameShots } from "./lib/studio-config.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const STUDIO_REVIEW = join(ROOT, "scripts", "studio-review.mjs");
const TMP_ROOT = mkdtempSync(join(tmpdir(), "viz-studio-review-test-"));

after(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

function makeFixtureHtml(sceneId = "perfume-atomizer", extraBody = "") {
  const cfg = {
    sceneId,
    title: "Perfume Venturi Atomizer",
    variants: [
      { name: "fine", label: "Fine Mist", defaults: { press: 70 } },
      { name: "coarse", label: "Coarse Spray", defaults: { press: 40 } },
    ],
    controls: [{ id: "press", label: "Thumb Force", min: 10, max: 100, unit: "%" }],
    telemetry: [{ id: "dropKpa", label: "Throat ΔP", formatSrc: "(s) => `${s.dropKpa} kPa`" }],
    steps: [
      {
        step: 0,
        tab: "Overview",
        title: "Press the nozzle",
        narration: "Pressing the pump pushes air over the dip tube throat.",
        focus: null,
        sim: { press: 70 },
        callouts: [{ target: "nozzle", label: "Venturi throat" }],
        tryOut: null,
      },
      {
        step: 1,
        tab: "Try",
        title: "Atomize the perfume",
        narration: "Increase thumb force past 80% to drop throat pressure below atmospheric.",
        focus: ["throat", "mist"],
        sim: { press: 85 },
        callouts: [{ target: "mist", label: "Atomized plume" }],
        tryOut: {
          prompt: "Raise Thumb Force to at least 85%.",
          checkSrc: "(sim) => sim.press >= 85",
          successText: "Verified!",
        },
      },
    ],
  };

  return `<!doctype html>
<html>
<body>
<script>
const STUDIO_CONFIG = ${JSON.stringify(cfg)};
</script>
${extraBody}
</body>
</html>
`;
}

function writeFreshShots(shotsDir, offsetMs = 2000, htmlForStamp = null, { contentStamp = false } = {}) {
  mkdirSync(shotsDir, { recursive: true });
  const futureDate = new Date(Date.now() + offsetMs);
  const shas = {};
  for (let i = 0; i < EXPECTED_SHOTS.length; i++) {
    const name = EXPECTED_SHOTS[i];
    const p = join(shotsDir, name);
    const buf = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(`shot-${i}-${name}`)]);
    writeFileSync(p, buf);
    utimesSync(p, futureDate, futureDate);
    shas[name] = computeHtmlSha256(buf);
  }
  if (htmlForStamp !== null) {
    writeFileSync(
      join(shotsDir, CHECK_STAMP_FILE),
      JSON.stringify({
        status: "passed",
        htmlSha256: computeHtmlSha256(htmlForStamp),
        ...(contentStamp ? { contentSha256: computeContentSha256(htmlForStamp), shotSha256s: { ...shas } } : {}),
        timestamp: new Date().toISOString(),
      }),
      "utf8",
    );
  }
  return shas;
}

describe("scripts/studio-review.mjs fresh-context final verifier gate", () => {
  it("builds a 2-prompt Dispatch Packet with SHA-256 bindings, fork_turns guidance, and dark-mode tile token note", () => {
    const dir = join(TMP_ROOT, "brief-case");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "atomizer.html");
    const modelPath = join(dir, "model.mjs");
    const shotsDir = join(dir, "shots");
    const outPath = join(dir, "review.json");

    const html = makeFixtureHtml("perfume-atomizer");
    const modelSrc = "export function simModel() { return { press: 70, dropKpa: 12 }; }\n";
    writeFileSync(htmlPath, html, "utf8");
    writeFileSync(modelPath, modelSrc, "utf8");
    const expectedShotShas = writeFreshShots(shotsDir, 5000, html);

    const sha = computeHtmlSha256(html);
    const modelSha = computeFileSha256(modelPath);
    assert.equal(sha.length, 64);
    assert.equal(sha, computeHtmlSha256(Buffer.from(html, "utf8")));

    const brief = buildReviewBrief({ htmlPath, shotsDir, modelPath, outPath });
    assert.equal(brief.htmlSha256, sha);
    assert.equal(brief.modelSha256, modelSha);
    assert.deepEqual(brief.shotSha256s, expectedShotShas);
    assert.equal(brief.round, 1);
    assert.equal(brief.sceneId, "perfume-atomizer");
    assert.equal(brief.warnings.length, 0);
    assert.equal(brief.shots.length, 4);
    assert.ok(brief.shots.every((s) => s.exists && s.fresh && typeof s.sha256 === "string"));

    // Two clearly delimited ready-to-send verifier prompts
    assert.match(brief.text, /=== COPY-PASTE PROMPT: VERIFIER 1 ===/);
    assert.match(brief.text, /=== END PROMPT: VERIFIER 1 ===/);
    assert.match(brief.text, /=== COPY-PASTE PROMPT: VERIFIER 2 ===/);
    assert.match(brief.text, /=== END PROMPT: VERIFIER 2 ===/);
    assert.match(brief.text, /VERIFIER 1 — End-to-End Concept & Physics Auditor/);
    assert.match(brief.text, /VERIFIER 2 — Visual Design Director/);
    assert.match(brief.text, /ZERO CODE BIAS/);
    assert.match(brief.text, /fork_turns="none"/);
    assert.match(brief.text, /matte-ivory ceramic tiles on `#111317` dark obsidian/i);
    assert.doesNotMatch(brief.text, /self-review is blocked by/i);
    assert.match(brief.text, /verify enforces independent metadata, live HTML\/model\/screenshot SHA-256 freshness/i);
    assert.match(brief.text, new RegExp(sha));
    assert.match(brief.text, new RegExp(modelSha));
    assert.match(brief.text, /"reviewer": "independent"/);
    assert.match(brief.text, /"blockers": \[\]/);
    assert.match(brief.text, /"nits": \[\]/);
    assert.match(brief.text, /"shotSha256s":/);
    assert.match(brief.text, /studio-review\.mjs verify/);

    // CLI brief smoke check
    const cliOut = execFileSync(
      process.execPath,
      [STUDIO_REVIEW, "brief", htmlPath, "--shots", shotsDir, "--model", modelPath, "--out", outPath],
      { encoding: "utf8", cwd: ROOT },
    );
    assert.match(cliOut, /2-VERIFIER FRESH-CONTEXT DISPATCH PACKET/);
    assert.match(cliOut, /=== COPY-PASTE PROMPT: VERIFIER 1 ===/);
    assert.match(cliOut, /=== COPY-PASTE PROMPT: VERIFIER 2 ===/);
    assert.match(cliOut, new RegExp(sha));
  });

  it("warns clearly when screenshots are missing or stale", () => {
    const dir = join(TMP_ROOT, "stale-shots");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    const shotsDir = join(dir, "shots");
    mkdirSync(shotsDir, { recursive: true });

    writeFileSync(htmlPath, makeFixtureHtml("stale-demo"), "utf8");
    const pastDate = new Date(Date.now() - 60_000);
    const stalePng = join(shotsDir, "step0-light.png");
    writeFileSync(stalePng, Buffer.from("89504e470d0a1a0a", "hex"));
    utimesSync(stalePng, pastDate, pastDate);

    const brief = buildReviewBrief({ htmlPath, shotsDir });
    assert.equal(brief.warnings.length, 5); // 1 stale + 3 missing + 1 missing check-studio stamp
    assert.ok(brief.warnings.some((w) => /Stale screenshot: .*step0-light\.png/.test(w)));
    assert.ok(brief.warnings.some((w) => /Missing screenshot: .*step0-dark\.png/.test(w)));
    assert.match(brief.text, /WARNINGS:/);
  });

  it("passes verification with blockers[]/nits[], shotSha256s, and modelSha256 — allowing non-blocking nits", () => {
    const dir = join(TMP_ROOT, "valid-pass-v2");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "atomizer.html");
    const modelPath = join(dir, "model.mjs");
    const shotsDir = join(dir, "shots");
    const reviewPath = join(dir, "review.json");

    const html = makeFixtureHtml("perfume-atomizer");
    writeFileSync(htmlPath, html, "utf8");
    writeFileSync(modelPath, "export function simModel() { return { press: 70 }; }\n", "utf8");
    const shotSha256s = writeFreshShots(shotsDir, 4000, html);
    const sha = computeHtmlSha256(html);
    const modelSha = computeFileSha256(modelPath);

    writeFileSync(
      reviewPath,
      JSON.stringify(
        {
          reviewer: "independent",
          round: 1,
          htmlSha256: sha,
          modelSha256: modelSha,
          shotSha256s,
          sceneId: "perfume-atomizer",
          conceptual: {
            status: "pass",
            summary: "Physics and telemetry match.",
            blockers: [],
            nits: ["Step 0 narration could trim 4 words for brevity."],
          },
          visual: {
            status: "pass",
            summary: "Clean 3D CAD in light and dark modes.",
            blockers: [],
            nits: ["Consider slightly warmer rim highlight in dark mode."],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const res = verifyReviewFile({ htmlPath, reviewPath, shotsDir, modelPath });
    assert.equal(res.ok, true);
    assert.equal(res.errors.length, 0);
    assert.equal(res.warnings.length, 0);
    assert.equal(res.nits.length, 2);
    assert.equal(res.sceneId, "perfume-atomizer");
    assert.equal(res.htmlSha256, sha);

    const stdout = execFileSync(
      process.execPath,
      [STUDIO_REVIEW, "verify", htmlPath, "--review", reviewPath, "--shots", shotsDir, "--model", modelPath],
      { encoding: "utf8", cwd: ROOT },
    );
    assert.match(
      stdout,
      new RegExp(`studio-review: passed \\(perfume-atomizer, conceptual: pass, visual: pass, sha256: ${sha.slice(0, 12)}\\)`),
    );
    assert.match(stdout, /non-blocking nits \(2\)/);
  });

  it("maintains backwards compatibility with legacy findings[] schema", () => {
    const dir = join(TMP_ROOT, "legacy-pass");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "atomizer.html");
    const reviewPath = join(dir, "review.json");

    const html = makeFixtureHtml("perfume-atomizer");
    writeFileSync(htmlPath, html, "utf8");
    const sha = computeHtmlSha256(html);

    writeFileSync(
      reviewPath,
      JSON.stringify(
        {
          reviewer: "independent",
          htmlSha256: sha,
          sceneId: "perfume-atomizer",
          conceptual: { status: "pass", summary: "Physics and telemetry match.", findings: [] },
          visual: { status: "pass", summary: "Clean 3D CAD in light and dark modes.", findings: [] },
        },
        null,
        2,
      ),
      "utf8",
    );

    const res = verifyReviewFile(htmlPath, reviewPath);
    assert.equal(res.ok, true);
    assert.equal(res.errors.length, 0);

    const stdout = execFileSync(
      process.execPath,
      [STUDIO_REVIEW, "verify", htmlPath, "--review", reviewPath],
      { encoding: "utf8", cwd: ROOT },
    );
    assert.equal(
      stdout.trim(),
      `studio-review: passed (perfume-atomizer, conceptual: pass, visual: pass, sha256: ${sha.slice(0, 12)})`,
    );
  });

  it("rejects non-empty blockers[] even if status claims pass", () => {
    const dir = join(TMP_ROOT, "open-blockers");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    const reviewPath = join(dir, "review.json");
    const html = makeFixtureHtml("open-blockers-demo");
    writeFileSync(htmlPath, html, "utf8");
    const sha = computeHtmlSha256(html);

    writeFileSync(
      reviewPath,
      JSON.stringify({
        reviewer: "independent",
        round: 1,
        htmlSha256: sha,
        modelSha256: null,
        shotSha256s: {},
        sceneId: "open-blockers-demo",
        conceptual: {
          status: "pass",
          summary: "Mostly good",
          blockers: ["Step 1 checkSrc disagrees with prompt threshold"],
          nits: [],
        },
        visual: {
          status: "pass",
          summary: "Overlap present",
          blockers: ["Callout clips subtitle in mid-focus.png"],
          nits: ["Tiny spacing polish"],
        },
      }),
      "utf8",
    );

    const res = verifyReviewFile(htmlPath, reviewPath);
    assert.equal(res.ok, false);
    assert.equal(res.errors.length, 2);
    assert.ok(res.errors.some((e) => /Open conceptual blocker/.test(e)));
    assert.ok(res.errors.some((e) => /Open visual blocker/.test(e)));
  });

  it("detects shotSha256s tampering and stale screenshots during verify --shots", () => {
    const dir = join(TMP_ROOT, "shot-tamper");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    const shotsDir = join(dir, "shots");
    const reviewPath = join(dir, "review.json");

    const html = makeFixtureHtml("shot-tamper-demo");
    writeFileSync(htmlPath, html, "utf8");
    const shotSha256s = writeFreshShots(shotsDir, 4000, html);
    const sha = computeHtmlSha256(html);

    writeFileSync(
      reviewPath,
      JSON.stringify({
        reviewer: "independent",
        round: 1,
        htmlSha256: sha,
        modelSha256: null,
        shotSha256s,
        sceneId: "shot-tamper-demo",
        conceptual: { status: "pass", summary: "ok", blockers: [], nits: [] },
        visual: { status: "pass", summary: "ok", blockers: [], nits: [] },
      }),
      "utf8",
    );

    // Passes initially
    assert.equal(verifyReviewFile({ htmlPath, reviewPath, shotsDir }).ok, true);

    // 1. Tamper PNG bytes -> SHA mismatch must fail
    const tamperedPath = join(shotsDir, "mid-focus.png");
    writeFileSync(tamperedPath, Buffer.from("89504e470d0a1a0a-tampered"));
    const futureDate = new Date(Date.now() + 6000);
    utimesSync(tamperedPath, futureDate, futureDate);
    const tampered = verifyReviewFile({ htmlPath, reviewPath, shotsDir });
    assert.equal(tampered.ok, false);
    assert.ok(tampered.errors.some((e) => /Mismatched shotSha256s\["mid-focus\.png"\]/.test(e)));

    // 2. Make step0-dark.png older than HTML -> stale screenshot must fail
    const stalePath = join(shotsDir, "step0-dark.png");
    const pastDate = new Date(Date.now() - 60_000);
    utimesSync(stalePath, pastDate, pastDate);
    const stale = verifyReviewFile({ htmlPath, reviewPath, shotsDir });
    assert.equal(stale.ok, false);
    assert.ok(stale.errors.some((e) => /Stale screenshot "step0-dark\.png"/.test(e)));
  });

  it("detects modelSha256 mismatch when model.mjs changes after review", () => {
    const dir = join(TMP_ROOT, "model-tamper");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    const modelPath = join(dir, "model.mjs");
    const reviewPath = join(dir, "review.json");

    const html = makeFixtureHtml("model-tamper-demo");
    writeFileSync(htmlPath, html, "utf8");
    writeFileSync(modelPath, "export function simModel() { return { x: 1 }; }\n", "utf8");
    const sha = computeHtmlSha256(html);
    const modelSha = computeFileSha256(modelPath);

    writeFileSync(
      reviewPath,
      JSON.stringify({
        reviewer: "independent",
        round: 1,
        htmlSha256: sha,
        modelSha256: modelSha,
        shotSha256s: {},
        sceneId: "model-tamper-demo",
        conceptual: { status: "pass", summary: "ok", blockers: [], nits: [] },
        visual: { status: "pass", summary: "ok", blockers: [], nits: [] },
      }),
      "utf8",
    );

    assert.equal(verifyReviewFile({ htmlPath, reviewPath, modelPath }).ok, true);

    // Edit model.mjs -> must now fail
    writeFileSync(modelPath, "export function simModel() { return { x: 999 }; }\n", "utf8");
    const afterModelEdit = verifyReviewFile({ htmlPath, reviewPath, modelPath });
    assert.equal(afterModelEdit.ok, false);
    assert.ok(afterModelEdit.errors.some((e) => /Stale or mismatched modelSha256/i.test(e)));
  });

  it("emits circuit breaker warning when round exceeds max_rounds (2)", () => {
    assert.equal(MAX_REVIEW_ROUNDS, 2);
    const dir = join(TMP_ROOT, "round-warning");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    const reviewPath = join(dir, "review.json");
    const html = makeFixtureHtml("round-demo");
    writeFileSync(htmlPath, html, "utf8");
    const sha = computeHtmlSha256(html);

    writeFileSync(
      reviewPath,
      JSON.stringify({
        reviewer: "independent",
        round: 3,
        htmlSha256: sha,
        modelSha256: null,
        shotSha256s: {},
        sceneId: "round-demo",
        conceptual: { status: "pass", summary: "ok", blockers: [], nits: [] },
        visual: { status: "pass", summary: "ok", blockers: [], nits: [] },
      }),
      "utf8",
    );

    const res = verifyReviewFile(htmlPath, reviewPath);
    assert.equal(res.ok, true);
    assert.ok(res.warnings.some((w) => /exceeds max_rounds \(2\)/i.test(w)));
  });

  it("rejects missing or invalid JSON review files", () => {
    const dir = join(TMP_ROOT, "missing-review");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    writeFileSync(htmlPath, makeFixtureHtml("missing-demo"), "utf8");

    const missing = verifyReviewFile(htmlPath, join(dir, "does-not-exist.json"));
    assert.equal(missing.ok, false);
    assert.ok(missing.errors.some((e) => /Review file not found/i.test(e)));

    const badJsonPath = join(dir, "bad.json");
    writeFileSync(badJsonPath, "{ not valid json", "utf8");
    const bad = verifyReviewFile(htmlPath, badJsonPath);
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => /Invalid JSON/i.test(e)));
  });

  it("rejects non-independent reviewer metadata via API and CLI", () => {
    const dir = join(TMP_ROOT, "self-review");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    const reviewPath = join(dir, "review.json");
    const html = makeFixtureHtml("self-demo");
    writeFileSync(htmlPath, html, "utf8");

    writeFileSync(
      reviewPath,
      JSON.stringify({
        reviewer: "self",
        round: 1,
        htmlSha256: computeHtmlSha256(html),
        sceneId: "self-demo",
        conceptual: { status: "pass", summary: "ok", blockers: [], nits: [] },
        visual: { status: "pass", summary: "ok", blockers: [], nits: [] },
      }),
      "utf8",
    );

    const res = verifyReviewFile(htmlPath, reviewPath);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /independent/i.test(e)));

    assert.throws(
      () =>
        execFileSync(process.execPath, [STUDIO_REVIEW, "verify", htmlPath, "--review", reviewPath], {
          stdio: "pipe",
          cwd: ROOT,
        }),
      (err) => err.status === 1 && /independent/i.test(String(err.stderr || "")),
    );
  });

  it("rejects stale SHA-256 after the HTML file is edited", () => {
    const dir = join(TMP_ROOT, "stale-sha");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    const reviewPath = join(dir, "review.json");

    const htmlV1 = makeFixtureHtml("stale-sha-demo", "<!-- v1 -->");
    writeFileSync(htmlPath, htmlV1, "utf8");
    const shaV1 = computeHtmlSha256(htmlV1);

    writeFileSync(
      reviewPath,
      JSON.stringify({
        reviewer: "independent",
        round: 1,
        htmlSha256: shaV1,
        sceneId: "stale-sha-demo",
        conceptual: { status: "pass", summary: "ok", blockers: [], nits: [] },
        visual: { status: "pass", summary: "ok", blockers: [], nits: [] },
      }),
      "utf8",
    );

    assert.equal(verifyReviewFile(htmlPath, reviewPath).ok, true);

    // Edit HTML after review -> must now fail!
    writeFileSync(htmlPath, makeFixtureHtml("stale-sha-demo", "<!-- v2 tweaked -->"), "utf8");
    const afterEdit = verifyReviewFile(htmlPath, reviewPath);
    assert.equal(afterEdit.ok, false);
    assert.ok(afterEdit.errors.some((e) => /Stale or mismatched htmlSha256/i.test(e)));
  });

  it("rejects failed conceptual or visual status", () => {
    const dir = join(TMP_ROOT, "failed-status");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    const reviewPath = join(dir, "review.json");
    const html = makeFixtureHtml("fail-status-demo");
    writeFileSync(htmlPath, html, "utf8");
    const sha = computeHtmlSha256(html);

    writeFileSync(
      reviewPath,
      JSON.stringify({
        reviewer: "independent",
        round: 1,
        htmlSha256: sha,
        sceneId: "fail-status-demo",
        conceptual: { status: "fail", summary: "Sign error in delta-P", blockers: [], nits: [] },
        visual: { status: "pass", summary: "ok", blockers: [], nits: [] },
      }),
      "utf8",
    );
    const res1 = verifyReviewFile(htmlPath, reviewPath);
    assert.equal(res1.ok, false);
    assert.ok(res1.errors.some((e) => /"conceptual\.status" must be "pass"/.test(e)));

    writeFileSync(
      reviewPath,
      JSON.stringify({
        reviewer: "independent",
        round: 1,
        htmlSha256: sha,
        sceneId: "fail-status-demo",
        conceptual: { status: "pass", summary: "ok", blockers: [], nits: [] },
        visual: { status: "fail", summary: "Label overlaps dock", blockers: [], nits: [] },
      }),
      "utf8",
    );
    const res2 = verifyReviewFile(htmlPath, reviewPath);
    assert.equal(res2.ok, false);
    assert.ok(res2.errors.some((e) => /"visual\.status" must be "pass"/.test(e)));
  });

  it("rejects non-empty legacy findings[] even if status claims pass", () => {
    const dir = join(TMP_ROOT, "open-findings");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    const reviewPath = join(dir, "review.json");
    const html = makeFixtureHtml("open-findings-demo");
    writeFileSync(htmlPath, html, "utf8");
    const sha = computeHtmlSha256(html);

    writeFileSync(
      reviewPath,
      JSON.stringify({
        reviewer: "independent",
        htmlSha256: sha,
        sceneId: "open-findings-demo",
        conceptual: {
          status: "pass",
          summary: "Mostly good",
          findings: ["Step 1 narration says kPa while telemetry displays Pa"],
        },
        visual: {
          status: "pass",
          summary: "Minor overlap",
          findings: ["Bottom callout clips subtitle bar in mid-focus.png"],
        },
      }),
      "utf8",
    );

    const res = verifyReviewFile(htmlPath, reviewPath);
    assert.equal(res.ok, false);
    assert.equal(res.errors.length, 2);
    assert.ok(res.errors.some((e) => /Open conceptual finding/.test(e)));
    assert.ok(res.errors.some((e) => /Open visual finding/.test(e)));
  });

  it("refuses copy-pasting the brief schema verbatim (uses <pass|fail> placeholders instead of pre-filled pass)", () => {
    const dir = join(TMP_ROOT, "anti-copy-paste");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    const shotsDir = join(dir, "shots");
    const reviewPath = join(dir, "review.json");
    const html = makeFixtureHtml("anti-copy-demo");
    writeFileSync(htmlPath, html, "utf8");
    writeFreshShots(shotsDir, 4000, html);

    const brief = buildReviewBrief({ htmlPath, shotsDir, outPath: reviewPath });
    assert.equal(brief.schema.conceptual.status, "<pass|fail>");
    assert.equal(brief.schema.visual.status, "<pass|fail>");
    assert.doesNotMatch(JSON.stringify(brief.schema), /"status":"pass"/);
    assert.match(brief.text, /"status": "<pass\|fail>"/);

    // Copying brief.schema verbatim into review.json must FAIL verify!
    writeFileSync(reviewPath, JSON.stringify(brief.schema, null, 2), "utf8");
    const res = verifyReviewFile({ htmlPath, reviewPath, shotsDir });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /"conceptual\.status" must be "pass"/.test(e)));
    assert.ok(res.errors.some((e) => /"visual\.status" must be "pass"/.test(e)));
  });

  it("rejects verify --shots when check-studio pass stamp is missing, failed, or stale", () => {
    const dir = join(TMP_ROOT, "check-stamp-gate");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    const shotsDir = join(dir, "shots");
    const reviewPath = join(dir, "review.json");
    const html = makeFixtureHtml("stamp-demo");
    writeFileSync(htmlPath, html, "utf8");
    const sha = computeHtmlSha256(html);

    // Fresh screenshots WITHOUT a check-studio pass stamp (e.g. page failed check-studio!)
    const shotSha256s = writeFreshShots(shotsDir, 4000, null);
    writeFileSync(
      reviewPath,
      JSON.stringify({
        reviewer: "independent",
        round: 1,
        htmlSha256: sha,
        shotSha256s,
        sceneId: "stamp-demo",
        conceptual: { status: "pass", summary: "ok", blockers: [], nits: [] },
        visual: { status: "pass", summary: "ok", blockers: [], nits: [] },
      }),
      "utf8",
    );

    const missingStamp = verifyReviewFile({ htmlPath, reviewPath, shotsDir });
    assert.equal(missingStamp.ok, false);
    assert.ok(missingStamp.errors.some((e) => /Missing check-studio pass stamp/.test(e)));

    // Stale/wrong-hash pass stamp -> must still fail!
    writeFileSync(
      join(shotsDir, CHECK_STAMP_FILE),
      JSON.stringify({ status: "passed", htmlSha256: "0".repeat(64) }),
      "utf8",
    );
    const staleStamp = verifyReviewFile({ htmlPath, reviewPath, shotsDir });
    assert.equal(staleStamp.ok, false);
    assert.ok(staleStamp.errors.some((e) => /Stale check-studio pass stamp/.test(e)));

    // Valid matching pass stamp -> now passes!
    writeFileSync(
      join(shotsDir, CHECK_STAMP_FILE),
      JSON.stringify({ status: "passed", htmlSha256: sha }),
      "utf8",
    );
    const validStamp = verifyReviewFile({ htmlPath, reviewPath, shotsDir });
    assert.equal(validStamp.ok, true);
  });

  it("v3.2 adversarial facts-first protocol: passes visual shots to Verifier 1, enforces pro/cross-model dispatch, and validates verifiedFacts[]", () => {
    const dir = join(TMP_ROOT, "v32-adversarial");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    const modelPath = join(dir, "model.mjs");
    const shotsDir = join(dir, "shots");
    const reviewPath = join(dir, "review.json");
    const html = makeFixtureHtml("raptor-test");
    writeFileSync(htmlPath, html, "utf8");
    writeFileSync(modelPath, "export function simModel() { return { press: 70, dropKpa: 12 }; }\n", "utf8");
    const shotSha256s = writeFreshShots(shotsDir, 4000, html);

    const brief = buildReviewBrief({ htmlPath, shotsDir, modelPath, outPath: reviewPath });
    // Verifier 1 now receives step0-light.png + mid-focus.png to close the Geometry-Physics Crack
    assert.match(brief.verifier1Prompt, /ADVERSARIAL FACTS-FIRST PROTOCOL/);
    assert.match(brief.verifier1Prompt, /FALSIFY/);
    assert.match(brief.verifier1Prompt, /step0-light\.png/);
    assert.match(brief.verifier1Prompt, /mid-focus\.png/);
    assert.match(brief.verifier1Prompt, /Geometry–Physics Crack/);
    assert.match(brief.verifier1Prompt, /verifiedFacts/);
    // Verifier 2 enforces anti-halo adversarial check
    assert.match(brief.verifier2Prompt, /ADVERSARIAL VISUAL PROTOCOL/);
    // Dispatch packet encourages distinct model / pro tier
    assert.match(brief.text, /Model: "pro"/);

    // Valid review with verifiedFacts[] passes
    writeFileSync(
      reviewPath,
      JSON.stringify({
        reviewer: "independent",
        round: 1,
        htmlSha256: brief.htmlSha256,
        modelSha256: brief.modelSha256,
        shotSha256s,
        sceneId: "raptor-test",
        conceptual: {
          status: "pass",
          summary: "All facts verified against model and PNGs.",
          verifiedFacts: ["Fact 1", "Fact 2", "Fact 3"],
          blockers: [],
          nits: [],
        },
        visual: { status: "pass", summary: "Clean CAD.", blockers: [], nits: [] },
      }),
      "utf8",
    );
    assert.equal(verifyReviewFile({ htmlPath, reviewPath, modelPath, shotsDir }).ok, true);

    // Malformed verifiedFacts (string instead of array) fails
    writeFileSync(
      reviewPath,
      JSON.stringify({
        reviewer: "independent",
        round: 1,
        htmlSha256: brief.htmlSha256,
        modelSha256: brief.modelSha256,
        shotSha256s,
        sceneId: "raptor-test",
        conceptual: {
          status: "pass",
          summary: "ok",
          verifiedFacts: "not-an-array",
          blockers: [],
          nits: [],
        },
        visual: { status: "pass", summary: "ok", blockers: [], nits: [] },
      }),
      "utf8",
    );
    const badFacts = verifyReviewFile({ htmlPath, reviewPath, modelPath, shotsDir });
    assert.equal(badFacts.ok, false);
    assert.ok(badFacts.errors.some((e) => /"conceptual\.verifiedFacts" must be an array/.test(e)));
  });
});

// ---- Content hash (the page with STUDIO_CONFIG.voice set to null) ----------------------------------

// A page as studioPage writes it: STUDIO_CONFIG with `voice` as its last key.
function makePage(cfg, voice = null) {
  return `<!doctype html>
<html>
<body>
<script>
function simModel(p) { return { ...p }; }
const STUDIO_CONFIG = ${JSON.stringify({ ...cfg, voice })};
(function () {})(STUDIO_CONFIG);
</script>
</body>
</html>
`;
}

const seamCfg = () => ({
  sceneId: "seam-demo",
  title: "Seam demo",
  variants: [
    { name: "busy", label: "Busy", defaults: { slots: 2 } },
    { name: "quiet", label: "Quiet", defaults: { slots: 6 } },
  ],
  controls: [{ id: "slots", label: "Slots", min: 1, max: 10, unit: "" }],
  steps: [
    { step: 0, tab: "One", title: "One", narration: "Press [LM74800|L M seven four eight hundred] now.", sim: {}, callouts: [] },
    { step: 1, tab: "Two", title: "Two", narration: "  Check {N}1   twice. ", sim: {}, callouts: [] },
    { step: 2, tab: "Quiet", title: "Quiet", narration: "", sim: {}, callouts: [] },
  ],
});

// The pin's voice shape: { voice, variants: { [name]: [clip | null] } }; clip text in display form.
function pinVoice(cfg, edit = {}) {
  const clips = cfg.steps.map((s, k) =>
    s.narration.trim()
      ? { duration: 2, type: "audio/mpeg", audio: `QUJD${k}`, text: edit[k] ?? normalizeDisplayText(s.narration) }
      : null,
  );
  return { voice: "af_heart", variants: { busy: clips, quiet: clips.map((c) => (c ? { ...c } : null)) } };
}

// The pooled shape (one clip per distinct text): { voice, pool: [{ type, audio }], variants: { [name]: [{ duration, text, src } | null] } }.
function pooledVoice(cfg) {
  const pool = [];
  const list = cfg.steps.map((s) => {
    if (!s.narration.trim()) return null;
    pool.push({ type: "audio/mpeg", audio: `UE9PTA${pool.length}` });
    return { duration: 2, text: normalizeDisplayText(s.narration), src: pool.length - 1 };
  });
  return { voice: "af_heart", pool, variants: { busy: list, quiet: list } };
}

function contentReview(html, shotSha256s, extra = {}) {
  return {
    reviewer: "independent",
    round: 1,
    htmlSha256: computeHtmlSha256(html),
    contentSha256: computeContentSha256(html),
    modelSha256: null,
    shotSha256s,
    sceneId: "seam-demo",
    conceptual: { status: "pass", summary: "ok", blockers: [], nits: [] },
    visual: { status: "pass", summary: "ok", blockers: [], nits: [] },
    ...extra,
  };
}

// What check-studio.mjs --shots --review-shots writes: the four frames, the review tiles for every
// step of every variant, one sheet per theme, the manifest, and a stamp binding all of them.
function writeContentShots(shotsDir, html, cfg, { dropTile = null } = {}) {
  const shas = writeFreshShots(shotsDir, -60_000, html);
  mkdirSync(join(shotsDir, "review"), { recursive: true });
  const variants = cfg.variants?.length ? cfg.variants.map((v) => v.name) : ["default"];
  const last = cfg.steps.length - 1;
  const tiles = [];
  variants.forEach((variant, vi) => {
    cfg.steps.forEach((_, k) => tiles.push({ file: `review/step${k}-v${vi}-light.png`, step: k, variant, variantIndex: vi, theme: "light", viewport: "1280x800" }));
    for (const k of last > 0 ? [0, last] : [0]) {
      tiles.push({ file: `review/step${k}-v${vi}-dark.png`, step: k, variant, variantIndex: vi, theme: "dark", viewport: "1280x800" });
    }
  });
  const kept = tiles.filter((t) => t.file !== dropTile);
  const png = (label) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(label)]);
  for (const t of kept) {
    writeFileSync(join(shotsDir, t.file), png(t.file));
    t.sha256 = computeHtmlSha256(png(t.file));
    shas[t.file] = t.sha256;
  }
  const sheets = ["light", "dark"].map((theme, n) => {
    const file = `review/sheet-0${n + 1}.png`;
    writeFileSync(join(shotsDir, file), png(file));
    shas[file] = computeHtmlSha256(png(file));
    const members = kept.filter((t) => t.theme === theme);
    members.forEach((t, cell) => Object.assign(t, { sheet: file, cell }));
    return { file, viewport: "1280x800", cols: 2, rows: 2, sha256: shas[file], tiles: members.map((t) => t.file) };
  });
  const manifestText = JSON.stringify({ schema_version: 1, viewport: "1280x800", phone_viewport: null, tiles: kept, sheets }, null, 2) + "\n";
  writeFileSync(join(shotsDir, REVIEW_MANIFEST), manifestText);
  const manifestSha256 = computeHtmlSha256(manifestText);
  writeFileSync(
    join(shotsDir, CHECK_STAMP_FILE),
    JSON.stringify({ status: "passed", htmlSha256: computeHtmlSha256(html), contentSha256: computeContentSha256(html), shotSha256s: { ...shas }, manifestSha256 }),
  );
  return { shas, manifestSha256 };
}

describe("content hash: stripVoice and computeContentSha256", () => {
  it("replaces only the value of the top-level voice key, even when it holds a nested \"voice\"", () => {
    const html = makePage(seamCfg(), pinVoice(seamCfg()));
    assert.match(html, /"voice":"af_heart"/);
    const stripped = stripVoice(html);
    assert.ok(stripped.endsWith(html.slice(html.indexOf("(function () {})"))));
    assert.equal(stripped, makePage(seamCfg(), null));
  });

  it("gives a voiced page and its unvoiced build the same content hash, equal to the plain hash", () => {
    const plain = makePage(seamCfg(), null);
    const voiced = makePage(seamCfg(), pooledVoice(seamCfg()));
    assert.notEqual(computeHtmlSha256(voiced), computeHtmlSha256(plain));
    assert.equal(computeContentSha256(voiced), computeContentSha256(plain));
    assert.equal(computeContentSha256(plain), computeHtmlSha256(plain));
    assert.equal(computeContentSha256(Buffer.from(voiced)), computeContentSha256(plain));
  });

  it("changes when the page changes outside the voice value", () => {
    const cfg = seamCfg();
    const edited = seamCfg();
    edited.steps[0].narration = "Press the other button now.";
    assert.notEqual(computeContentSha256(makePage(edited)), computeContentSha256(makePage(cfg)));
  });

  it("reads the page's own (last) config and ignores an earlier STUDIO_CONFIG mention", () => {
    const html = makePage(seamCfg(), pinVoice(seamCfg())).replace(
      "function simModel",
      'const STUDIO_CONFIG = {"voice":{"x":1},"z":2};\nfunction simModel',
    );
    assert.equal(stripVoice(html).includes('{"voice":{"x":1},"z":2}'), true);
  });

  it("refuses a config whose voice key is not last, naming the key after it", () => {
    const html = makePage(seamCfg(), pinVoice(seamCfg())).replace('"sceneId":"seam-demo",', "").replace(
      /\};\n\(function/,
      ',"sceneId":"seam-demo"};\n(function',
    );
    assert.throws(() => computeContentSha256(html), /not the last key: "sceneId" follows it/);
  });

  it("refuses a second top-level voice key and a page that is not valid UTF-8", () => {
    const html = makePage(seamCfg(), null).replace('{"sceneId"', '{"voice":{"a":1},"sceneId"');
    assert.throws(() => stripVoice(html), /more than one top-level "voice"/);
    assert.throws(() => computeContentSha256(Buffer.from([0xff, 0xfe, 0x41])), /not valid UTF-8/);
  });

  it("leaves a config without a voice key unchanged", () => {
    const html = makeFixtureHtml("no-voice");
    assert.equal(stripVoice(html), html);
  });

  it("lists top-level keys with braces, commas and quotes inside strings", () => {
    const text = '{"a":"x,}{\\"","b":[1,{"c":2}],"voice":{"voice":"af"}}';
    assert.deepEqual(
      topLevelEntries(text, 0, text.length).map((e) => [e.key, text.slice(e.valueStart, e.valueEnd)]),
      [["a", '"x,}{\\""'], ["b", '[1,{"c":2}]'], ["voice", '{"voice":"af"}']],
    );
  });
});

describe("content hash: clipTextMismatches", () => {
  it("passes the pin shape, the pooled shape, a bare list and no voice", () => {
    const cfg = seamCfg();
    assert.deepEqual(clipTextMismatches({ ...cfg, voice: pinVoice(cfg) }), []);
    assert.deepEqual(clipTextMismatches({ ...cfg, voice: pooledVoice(cfg) }), []);
    assert.deepEqual(clipTextMismatches({ ...cfg, voice: pinVoice(cfg).variants.busy }), []);
    assert.deepEqual(clipTextMismatches({ ...cfg, voice: null }), []);
  });

  it("uses the first list for a variant without its own, as the player does", () => {
    const cfg = seamCfg();
    const voice = pinVoice(cfg);
    delete voice.variants.quiet;
    assert.deepEqual(clipTextMismatches({ ...cfg, voice }), []);
  });

  it("names the step and the variant of a clip whose text differs", () => {
    const cfg = seamCfg();
    const voice = pinVoice(cfg);
    voice.variants.quiet[1] = { ...voice.variants.quiet[1], text: "Check N1 three times." };
    const out = clipTextMismatches({ ...cfg, voice });
    assert.equal(out.length, 1);
    assert.match(out[0], /^step 1 \[quiet\]: clip text "Check N1 three times\." is not the narration "Check N1 twice\."/);
  });

  it("accepts a null clip only on a step with nothing to speak", () => {
    const cfg = seamCfg();
    const voice = pooledVoice(cfg);
    assert.equal(voice.variants.busy[2], null);
    assert.deepEqual(clipTextMismatches({ ...cfg, voice }), []);
    const missing = pooledVoice(cfg);
    missing.variants = { busy: [...missing.variants.busy], quiet: missing.variants.quiet };
    missing.variants.busy[0] = null;
    assert.match(clipTextMismatches({ ...cfg, voice: missing })[0], /^step 0 \[busy\]: no clip, but the step has narration/);
  });

  it("fails a list with the wrong number of clips", () => {
    const cfg = seamCfg();
    const voice = pinVoice(cfg);
    voice.variants.busy = voice.variants.busy.slice(0, 2);
    assert.ok(clipTextMismatches({ ...cfg, voice }).some((m) => /variant busy: the voice has 2 clips for 3 steps/.test(m)));
  });
});

describe("verify by content hash (a review that records contentSha256)", () => {
  // Reviewed unvoiced, then voiced: the stamp and PNGs are from before the voice step.
  function voicedCase(name, voiceFor = pinVoice) {
    const dir = join(TMP_ROOT, name);
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    const shotsDir = join(dir, "shots");
    const reviewPath = join(dir, "review.json");
    const plain = makePage(seamCfg(), null);
    const { shas, manifestSha256 } = writeContentShots(shotsDir, plain, seamCfg());
    writeFileSync(reviewPath, JSON.stringify(contentReview(plain, shas, { manifestSha256 })), "utf8");
    writeFileSync(htmlPath, makePage(seamCfg(), voiceFor(seamCfg())), "utf8");
    return { dir, htmlPath, shotsDir, reviewPath, plain, shas, manifestSha256 };
  }

  it("passes a voiced copy of the reviewed page with the unvoiced stamp and PNGs older than the page", () => {
    const c = voicedCase("content-voiced");
    const res = verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir });
    assert.deepEqual(res.errors, []);
    assert.equal(res.ok, true);
    assert.equal(res.hashLabel, "content sha256");
    assert.equal(res.shortSha, computeContentSha256(c.plain).slice(0, 12));
    const cli = execFileSync("node", [STUDIO_REVIEW, "verify", c.htmlPath, "--review", c.reviewPath, "--shots", c.shotsDir], { encoding: "utf8" });
    assert.match(cli, /content sha256: [0-9a-f]{12}/);
  });

  it("passes the pooled voice shape", () => {
    const c = voicedCase("content-pooled", pooledVoice);
    assert.deepEqual(verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir }).errors, []);
  });

  it("fails a voiced copy whose one clip text differs, naming the step and the variant", () => {
    const c = voicedCase("content-cliptext");
    const voice = pinVoice(seamCfg(), { 0: "Press LM74800 later." });
    writeFileSync(c.htmlPath, makePage(seamCfg(), voice), "utf8");
    const res = verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /Narration caption differs .*step 0 \[busy\]/.test(e)));
    assert.ok(res.errors.some((e) => /step 0 \[quiet\]/.test(e)));
  });

  it("fails a page edited outside its voice value", () => {
    const c = voicedCase("content-edited");
    const cfg = seamCfg();
    cfg.title = "Seam demo, edited";
    writeFileSync(c.htmlPath, makePage(cfg, pinVoice(cfg)), "utf8");
    const res = verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /Stale or mismatched contentSha256/.test(e)));
  });

  it("needs --shots and a stamp that records the content hash and the shot hashes", () => {
    const c = voicedCase("content-stamp");
    const noShots = verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath });
    assert.ok(noShots.errors.some((e) => /verify needs --shots/.test(e)));

    writeFreshShots(c.shotsDir, -60_000, c.plain);
    const legacyStamp = verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir });
    assert.equal(legacyStamp.ok, false);
    assert.ok(legacyStamp.errors.some((e) => /records no contentSha256/.test(e)));
    assert.ok(legacyStamp.errors.some((e) => /records no shotSha256s map/.test(e)));
  });

  it("fails when a PNG changes after the stamp, even with the review's hash updated to match", () => {
    const c = voicedCase("content-chain");
    writeFileSync(join(c.shotsDir, "mid-focus.png"), Buffer.from("89504e470d0a1a0a-new"));
    const review = JSON.parse(JSON.stringify(contentReview(c.plain, c.shas, { manifestSha256: c.manifestSha256 })));
    review.shotSha256s["mid-focus.png"] = computeFileSha256(join(c.shotsDir, "mid-focus.png"));
    writeFileSync(c.reviewPath, JSON.stringify(review), "utf8");
    const res = verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /The check-studio stamp does not bind "mid-focus\.png"/.test(e)));
  });

  it("refuses a shot name that leaves the shots folder", () => {
    const c = voicedCase("content-traversal");
    const review = contentReview(c.plain, { ...c.shas, "../review.json": "0".repeat(64) }, { manifestSha256: c.manifestSha256 });
    writeFileSync(c.reviewPath, JSON.stringify(review), "utf8");
    const res = verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir });
    assert.ok(res.errors.some((e) => /Refusing shot name "\.\.\/review\.json"/.test(e)));
    assert.equal(shotPath("/x/shots", "review/sheet-01.png"), "/x/shots/review/sheet-01.png");
    for (const bad of ["../a.png", "/etc/passwd", "a/../../b", "a\\b", "", "./a.png", 7]) {
      assert.equal(shotPath("/x/shots", bad), null, String(bad));
    }
  });

  it("keeps the raw-hash checks for a review without contentSha256 (a voiced page then fails)", () => {
    const c = voicedCase("content-legacy");
    const review = contentReview(c.plain, c.shas, { manifestSha256: c.manifestSha256 });
    delete review.contentSha256;
    writeFileSync(c.reviewPath, JSON.stringify(review), "utf8");
    const res = verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /Stale or mismatched htmlSha256/.test(e)));
    assert.ok(res.errors.some((e) => /Stale screenshot/.test(e)));
  });

  it("records contentSha256 in the brief and judges a content stamp by it", () => {
    const dir = join(TMP_ROOT, "content-brief");
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    const shotsDir = join(dir, "shots");
    const plain = makePage(seamCfg(), null);
    writeContentShots(shotsDir, plain, seamCfg());
    writeFileSync(htmlPath, makePage(seamCfg(), pinVoice(seamCfg())), "utf8");
    const brief = buildReviewBrief({ htmlPath, shotsDir });
    assert.equal(brief.contentSha256, computeContentSha256(plain));
    assert.equal(brief.schema.contentSha256, brief.contentSha256);
    assert.ok(!brief.warnings.some((w) => /Stale or non-passing check-studio stamp/.test(w)));
    assert.match(brief.text, /Content hash: [0-9a-f]{64}/);
  });
});

describe("review shots in the brief and in verify (manifest)", () => {
  function shotCase(name, cfg = seamCfg(), opts = {}) {
    const dir = join(TMP_ROOT, name);
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "page.html");
    const shotsDir = join(dir, "shots");
    const reviewPath = join(dir, "review.json");
    const html = makePage(cfg, null);
    writeFileSync(htmlPath, html, "utf8");
    const { shas, manifestSha256 } = writeContentShots(shotsDir, html, cfg, opts);
    writeFileSync(reviewPath, JSON.stringify(contentReview(html, shas, { manifestSha256 })), "utf8");
    return { dir, htmlPath, shotsDir, reviewPath, html, shas, manifestSha256 };
  }

  it("passes a full set, and fails when one tile PNG changes", () => {
    const c = shotCase("manifest-tamper");
    assert.deepEqual(verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir }).errors, []);
    writeFileSync(join(c.shotsDir, "review/step1-v1-light.png"), Buffer.from("89504e470d0a1a0a-changed"));
    const res = verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /Mismatched shotSha256s\["review\/step1-v1-light\.png"\]/.test(e)));
    assert.ok(res.errors.some((e) => /manifest\.json does not match "review\/step1-v1-light\.png"/.test(e)));
  });

  it("fails a review whose shots miss a step of a variant, or that has no manifest", () => {
    const c = shotCase("manifest-coverage", seamCfg(), { dropTile: "review/step1-v1-light.png" });
    const res = verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir });
    assert.ok(res.errors.some((e) => /Coverage: the review shots miss 1 tile\(s\) the page needs: 1280x800\|light\|quiet\|1/.test(e)), res.errors.join("\n"));
    rmSync(join(c.shotsDir, REVIEW_MANIFEST));
    const none = verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir });
    assert.ok(none.errors.some((e) => /No review\/manifest\.json/.test(e)));
  });

  it("fails when the review or the stamp does not bind the manifest", () => {
    const c = shotCase("manifest-binding");
    const review = JSON.parse(readFileSync(c.reviewPath, "utf8"));
    review.manifestSha256 = "0".repeat(64);
    writeFileSync(c.reviewPath, JSON.stringify(review));
    const res = verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir });
    assert.ok(res.errors.some((e) => /Mismatched manifestSha256/.test(e)));
  });

  it("refuses a manifest that names a file outside review/", () => {
    const c = shotCase("manifest-outside");
    const m = JSON.parse(readFileSync(join(c.shotsDir, REVIEW_MANIFEST), "utf8"));
    m.tiles[0].file = "../../etc/passwd";
    writeFileSync(join(c.shotsDir, REVIEW_MANIFEST), JSON.stringify(m));
    assert.throws(() => readReviewManifest(c.shotsDir), /names a file outside review\//);
    const res = verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir });
    assert.ok(res.errors.some((e) => /Unusable review shots/.test(e)));
  });

  it("gives Verifier 1 the light sheets, the model table and the facts pack, and Verifier 2 every sheet then the tiles", () => {
    const c = shotCase("manifest-brief");
    const facts = join(c.dir, "facts-pack.md");
    writeFileSync(facts, "# Facts\n");
    writeFileSync(join(c.shotsDir, "review/model-table.json"), "{}\n");
    const b = buildReviewBrief({ htmlPath: c.htmlPath, shotsDir: c.shotsDir, facts, round: 1 });
    assert.deepEqual(b.warnings, []);
    assert.equal(b.manifestSha256, c.manifestSha256);
    assert.equal(b.schema.manifestSha256, c.manifestSha256);
    assert.equal(Object.keys(b.shotSha256s).length, 4 + 10 + 2);
    assert.match(b.verifier1Prompt, /Contact sheets of every step in every variant \(light theme/);
    assert.ok(b.verifier1Prompt.includes(join(c.shotsDir, "review/sheet-01.png")));
    assert.ok(!b.verifier1Prompt.includes(join(c.shotsDir, "review/sheet-02.png")), "dark sheet is not a light sheet");
    assert.ok(b.verifier1Prompt.includes(`Model table: ${join(c.shotsDir, "review/model-table.json")}. The gate computed it`));
    assert.ok(b.verifier1Prompt.includes(`Facts pack: ${facts}.`));
    assert.match(b.verifier1Prompt, /You may read beyond it\./);
    assert.match(b.verifier1Prompt, /treat that header as an unverified claim\. A claim backed only by a document line is unverified until the code/);
    assert.match(b.verifier1Prompt, /Take model values from it; a value it lacks is reported as not verified\./);
    assert.ok(!/Probe the model/.test(b.verifier1Prompt), "the brief no longer invites running the model");
    // Both verifiers read the review folder as data: its files are sandbox-writable, so running them on the host
    // steps around the sandbox.
    for (const prompt of [b.verifier1Prompt, b.verifier2Prompt]) {
      assert.ok(prompt.includes(REVIEW_DATA_RULE));
      assert.match(prompt, /never import, run or evaluate them or anything made from them \(node, python, a browser or any other interpreter\), and write no script anywhere/);
    }
    assert.match(b.verifier1Prompt, /from the model table \(or by reading the model's code, never by running it\)/);
    const v2 = b.verifier2Prompt;
    assert.ok(v2.indexOf("review/sheet-02.png") < v2.indexOf("Open a full-size tile only to inspect a suspected defect"));
    assert.ok(v2.indexOf("Open a full-size tile") < v2.indexOf("review/step0-v0-light.png"));
    assert.ok(!v2.includes("mid-focus.png") && !v2.includes("step0-dark.png"));
    assert.match(v2, /In dark mode \(the dark-theme tiles\)/);
    assert.match(v2, /5\. Every lane, arrow, thread and leader starts and ends on the element it connects \(its edge or anchor dot\), not on a label or in empty space; one that stops short or overshoots is a blocker\./);
    const cli = execFileSync("node", [STUDIO_REVIEW, "brief", c.htmlPath, "--shots", c.shotsDir, "--facts", facts, "--model-table", join(c.shotsDir, "review/model-table.json")], { encoding: "utf8" });
    assert.match(cli, /Review shots: 10 tiles in 2 sheets/);
    assert.match(cli, /Facts pack: /);
  });

  it("judges shot freshness by the recorded hashes, not file times, when a manifest exists", () => {
    const c = shotCase("manifest-fresh");
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(c.shotsDir, "review/sheet-01.png"), old, old);
    assert.ok(!buildReviewBrief({ htmlPath: c.htmlPath, shotsDir: c.shotsDir }).warnings.some((w) => /Stale/.test(w)));
    writeFileSync(join(c.shotsDir, "review/sheet-01.png"), Buffer.from("changed"));
    const warned = buildReviewBrief({ htmlPath: c.htmlPath, shotsDir: c.shotsDir }).warnings;
    assert.ok(warned.some((w) => /sheet-01\.png is not the file the check-studio run recorded/.test(w)), warned.join("\n"));
  });

  it("lists one default variant for a page without variants", () => {
    const cfg = { ...seamCfg(), variants: [] };
    assert.deepEqual([...expectedReviewTiles(cfg)], [
      "1280x800|light|default|0", "1280x800|light|default|1", "1280x800|light|default|2",
      "1280x800|dark|default|0", "1280x800|dark|default|2",
    ]);
    const c = shotCase("manifest-novariant", cfg);
    const b = buildReviewBrief({ htmlPath: c.htmlPath, shotsDir: c.shotsDir });
    assert.deepEqual(b.warnings, []);
    assert.match(b.verifier2Prompt, /\(step 0 · default · light\)/);
    assert.deepEqual(verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir }).errors, []);
  });

  it("adds phone tiles to the coverage only for a phone-view page", () => {
    const phone = [...expectedReviewTiles({ ...seamCfg(), phoneView: true })].filter((k) => k.startsWith("393x852"));
    assert.equal(phone.length, 6);
  });
});


// ---- A page theme with one scheme (dark) ---------------------------------------------------------------------------

const DARK_THEME_CFG = { name: "t-dark", label: "Test dark", schemes: ["dark"], defaultScheme: "dark", sha256: "a".repeat(64) };
const DARK_ENGINE = {
  bg: "#202124",
  cardFill: { clayLight: "#2a2a2e", clayMid: "#333338", clayDark: "#3d3d42", graphite: "#4a4a50" },
  accents: { orange: "#33cc88", cobalt: "#5599ee", ember: "#ee6655", teal: "#aa88ff", gold: "#eeaa22" },
};

function themedCfg() {
  return { ...seamCfg(), theme: { ...DARK_THEME_CFG } };
}

function makeThemedPage(cfg, { engineC = true } = {}) {
  const global = JSON.stringify({ schemes: ["dark"], engineC: { light: DARK_ENGINE, dark: DARK_ENGINE } });
  return `<!doctype html>
<html data-theme="dark">
<body>
<script>globalThis.STUDIO_THEME = ${global};</script>
<script>
${engineC ? "globalThis.__STUDIO_ENGINE_PALETTE = null;" : ""}
function simModel(p) { return { ...p }; }
const STUDIO_CONFIG = ${JSON.stringify({ ...cfg, voice: null })};
(function () {})(STUDIO_CONFIG);
</script>
</body>
</html>
`;
}

/** What check-studio writes for a one-scheme dark page: dark frames, dark tiles only, one sheet, a manifest. */
function writeThemedShots(shotsDir, html, cfg, { manifest = true } = {}) {
  mkdirSync(join(shotsDir, "review"), { recursive: true });
  const png = (label) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(label)]);
  const shas = {};
  for (const { name } of frameShots(cfg)) {
    writeFileSync(join(shotsDir, name), png(name));
    shas[name] = computeHtmlSha256(png(name));
  }
  const variants = cfg.variants.map((v) => v.name);
  const tiles = [];
  variants.forEach((variant, vi) => cfg.steps.forEach((_, k) => tiles.push({ file: `review/step${k}-v${vi}-dark.png`, step: k, variant, variantIndex: vi, theme: "dark", viewport: "1280x800" })));
  for (const t of tiles) {
    writeFileSync(join(shotsDir, t.file), png(t.file));
    t.sha256 = shas[t.file] = computeHtmlSha256(png(t.file));
  }
  const sheets = [0, 1].map((n) => {
    const file = `review/sheet-0${n + 1}.png`;
    writeFileSync(join(shotsDir, file), png(file));
    shas[file] = computeHtmlSha256(png(file));
    const members = tiles.slice(n * 4, n * 4 + 4);
    members.forEach((t, cell) => Object.assign(t, { sheet: file, cell }));
    return { file, viewport: "1280x800", cols: 2, rows: 2, sha256: shas[file], tiles: members.map((t) => t.file) };
  });
  let manifestSha256 = null;
  if (manifest) {
    const text = JSON.stringify({ schema_version: 1, viewport: "1280x800", phone_viewport: null, schemes: ["dark"], defaultScheme: "dark", tiles, sheets }, null, 2) + "\n";
    writeFileSync(join(shotsDir, REVIEW_MANIFEST), text);
    manifestSha256 = computeHtmlSha256(text);
  }
  writeFileSync(join(shotsDir, CHECK_STAMP_FILE), JSON.stringify({ status: "passed", htmlSha256: computeHtmlSha256(html),
    contentSha256: computeContentSha256(html), shotSha256s: { ...shas }, ...(manifestSha256 ? { manifestSha256 } : {}) }));
  return { shas, manifestSha256 };
}

describe("a page theme with one scheme: shots, tiles and the brief", () => {
  function themedCase(name, opts = {}) {
    const dir = join(TMP_ROOT, name);
    mkdirSync(dir, { recursive: true });
    const cfg = themedCfg();
    const html = makeThemedPage(cfg, opts);
    const htmlPath = join(dir, "page.html");
    const shotsDir = join(dir, "shots");
    const reviewPath = join(dir, "review.json");
    writeFileSync(htmlPath, html);
    const { shas, manifestSha256 } = writeThemedShots(shotsDir, html, cfg, opts);
    writeFileSync(reviewPath, JSON.stringify(contentReview(html, shas, manifestSha256 ? { manifestSha256 } : {})));
    return { cfg, html, htmlPath, shotsDir, reviewPath };
  }

  it("expects the frames named by the scheme they show, and today's four without a theme", () => {
    assert.deepEqual(expectedShots(themedCfg()), ["step0-dark.png", "mid-focus.png", "final-step.png"]);
    assert.deepEqual(expectedShots(seamCfg()), [...EXPECTED_SHOTS]);
    const keys = [...expectedReviewTiles(themedCfg())];
    assert.ok(keys.every((k) => k.split("|")[1] === "dark"), keys.join(" "));
    assert.equal(keys.length, 6);
  });

  // expectedReviewTiles was light-first like the frames (the eighth light-first place #3547 folds in). Coverage is
  // judged by the page's own schemes: a dark one-scheme page's tiles pass, a two-scheme page's still pass, a set
  // missing a tile still fails, and neither page's set passes for the other.
  it("judges review-tile coverage by the page's schemes, both ways", () => {
    const tiles = (cfg) => [...expectedReviewTiles(cfg)].map((k) => {
      const [viewport, theme, variant, step] = k.split("|");
      return { viewport, theme, variant, step: Number(step) };
    });
    const dark = themedCfg();
    const two = seamCfg();
    assert.deepEqual(reviewCoverageErrors({ tiles: tiles(dark) }, dark), []);
    assert.ok(tiles(dark).every((t) => t.theme === "dark"), "a dark one-scheme page needs no light tile");
    assert.deepEqual(reviewCoverageErrors({ tiles: tiles(two) }, two), []);
    assert.ok(new Set(tiles(two).map((t) => t.theme)).size === 2, "a two-scheme page still needs both schemes");
    for (const cfg of [dark, two]) {
      const short = tiles(cfg);
      const [gone] = short.splice(1, 1);
      const errs = reviewCoverageErrors({ tiles: short }, cfg);
      assert.equal(errs.length, 1, errs.join("\n"));
      assert.match(errs[0], /miss 1 tile\(s\) the page needs/);
      assert.ok(errs[0].includes(`${gone.viewport}|${gone.theme}|${gone.variant}|${gone.step}`));
    }
    assert.match(reviewCoverageErrors({ tiles: tiles(dark) }, two)[0], /miss \d+ tile/);
    assert.ok(reviewCoverageErrors({ tiles: tiles(two) }, dark).some((e) => /hold \d+ tile\(s\) the page does not have/.test(e)));
  });

  it("verifies a one-scheme dark set with no step0-light.png", () => {
    const c = themedCase("theme-verify");
    const res = verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir });
    assert.deepEqual(res.errors, []);
  });

  it("gives the facts verifier every dark sheet, and the pictures verifier the theme's tokens", () => {
    const c = themedCase("theme-brief");
    const brief = buildReviewBrief({ htmlPath: c.htmlPath, shotsDir: c.shotsDir });
    const text = JSON.stringify(brief);
    assert.ok(text.includes("dark theme; each tile captioned"), "the V1 header names the default scheme");
    for (const n of ["01", "02"]) assert.ok(text.includes(`review/sheet-${n}.png`), `sheet ${n} is in the brief`);
    const v1 = text.slice(text.indexOf("Contact sheets of every step"), text.indexOf("Contact sheets of every step") + 600);
    assert.ok(v1.includes("sheet-01.png") && v1.includes("sheet-02.png"), "Verifier 1's list is not empty");
    assert.ok(text.includes("orange = #33cc88") && text.includes("teal = #aa88ff"));
    assert.ok(text.includes("Theme: Test dark"));
    assert.ok(!text.includes("#111317"));
    assert.ok(text.includes("This theme has one scheme (dark); every shot shows it, and each file is named by it."));
    assert.ok(text.includes("4. Clean figure-ground contrast and crisp legibility in the declared scheme (dark)."));
  });

  it("names step0-dark.png when there is no manifest", () => {
    const c = themedCase("theme-no-manifest", { manifest: false });
    const text = JSON.stringify(buildReviewBrief({ htmlPath: c.htmlPath, shotsDir: c.shotsDir }));
    assert.ok(text.includes("Visual fidelity screenshot (step0-dark.png)"), text.slice(0, 400));
    assert.ok(!text.includes("step0-light.png"));
  });

  it("keeps Engine A's drawing guidance for a page with no engine palette, and the stock text without a theme", () => {
    const a = themeGuidance(themedCfg(), makeThemedPage(themedCfg(), { engineC: false }));
    const joined = a.themeLines.join("\n");
    assert.ok(joined.includes("the 3D drawing keeps its built-in look"));
    assert.ok(!joined.includes("orange = "), "no drawing tokens for a drawing the theme does not reach");
    assert.deepEqual(themeGuidance(seamCfg(), makePage(seamCfg())), { themeLines: null, oneScheme: null });
  });
});


// ---- rp1-home#3595 Task 4: phone tiles for an Engine A lesson, and the 3D drawing's theme guidance ----

describe("studio-review — Engine A phone tiles (rp1-home#3595)", () => {
  const phoneKeys = (cfg, engine) => [...expectedReviewTiles(cfg, engine)].filter((k) => k.startsWith("393x852"));

  it("expects every step of the first variant and the last step of each other, in the default scheme", () => {
    assert.deepEqual(phoneKeys(seamCfg(), "A"), [
      "393x852|light|busy|0",
      "393x852|light|busy|1",
      "393x852|light|busy|2",
      "393x852|light|quiet|2",
    ]);
    // A one-scheme dark theme shoots its phone tiles dark, never light.
    assert.ok(phoneKeys(themedCfg(), "A").every((k) => k.startsWith("393x852|dark|")));
  });

  it("expects no phone tiles for an Engine C page without a phone view, or without an engine", () => {
    assert.deepEqual(phoneKeys(seamCfg(), "C"), []);
    assert.deepEqual(phoneKeys(seamCfg(), null), []);
    assert.deepEqual(phoneKeys(seamCfg()), []);
  });

  it("reads the engine from the manifest: a 3D manifest missing a phone tile is a coverage error", () => {
    const cfg = seamCfg();
    const all = [...expectedReviewTiles(cfg, "A")].map((k) => {
      const [viewport, theme, variant, step] = k.split("|");
      return { viewport, theme, variant, step: Number(step) };
    });
    assert.deepEqual(reviewCoverageErrors({ engine: "A", tiles: all }, cfg), []);
    const missing = reviewCoverageErrors({ engine: "A", tiles: all.filter((t) => !(t.viewport === "393x852" && t.step === 1)) }, cfg);
    assert.equal(missing.length, 1);
    assert.match(missing[0], /393x852\|light\|busy\|1/);
    // The same tiles under a manifest that names no engine are extras, as before.
    assert.ok(reviewCoverageErrors({ tiles: all }, cfg).some((e) => /4 tile\(s\) the page does not have/.test(e)));
  });
});

describe("studio-review — the 3D drawing's theme guidance (rp1-home#3595)", () => {
  const pageWith = (global) => `<!doctype html>
<html data-theme="dark">
<body>
<script>globalThis.STUDIO_THEME = ${JSON.stringify(global)};</script>
<script>
const STUDIO_CONFIG = ${JSON.stringify({ ...themedCfg(), voice: null })};
</script>
</body>
</html>
`;
  it("tells the pictures reviewer the 3D drawing is themed when the theme carries engineA", () => {
    const g = { schemes: ["dark"], engineC: { light: DARK_ENGINE, dark: DARK_ENGINE }, engineA: { clayLight: "#d8d4cb" } };
    const joined = themeGuidance(themedCfg(), pageWith(g)).themeLines.join("\n");
    assert.ok(joined.includes("the 3D drawing is themed too"), joined);
    assert.ok(!joined.includes("keeps its built-in look"));
  });
  it("keeps the built-in-look line when the theme has no engineA group", () => {
    const g = { schemes: ["dark"], engineC: { light: DARK_ENGINE, dark: DARK_ENGINE } };
    const joined = themeGuidance(themedCfg(), pageWith(g)).themeLines.join("\n");
    assert.ok(joined.includes("the 3D drawing keeps its built-in look"));
  });
});
