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
  REVIEW_MANIFEST,
  expectedReviewTiles,
  readReviewManifest,
  verifyReviewFile,
} from "./studio-review.mjs";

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

function writeFreshShots(shotsDir, offsetMs = 2000, htmlForStamp = null) {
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

// What check-studio.mjs --shots --review-shots writes: the four frames, a tile for every step of every
// variant (light), step 0 and the last step of every variant (dark), one sheet per theme, the manifest,
// and a pass stamp with the page's hash and the manifest's (the stamp records no per-frame hashes).
function writeReviewShots(shotsDir, html, { dropTile = null } = {}) {
  const shas = writeFreshShots(shotsDir, 4000, html);
  mkdirSync(join(shotsDir, "review"), { recursive: true });
  const cfg = JSON.parse(html.match(/const STUDIO_CONFIG = (.*);/)[1]);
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
  const manifestText = JSON.stringify({ schema_version: 1, viewport: "1280x800", tiles: kept, sheets }, null, 2) + "\n";
  writeFileSync(join(shotsDir, REVIEW_MANIFEST), manifestText);
  const manifestSha256 = computeHtmlSha256(manifestText);
  writeFileSync(
    join(shotsDir, CHECK_STAMP_FILE),
    JSON.stringify({ status: "passed", htmlSha256: computeHtmlSha256(html), manifestSha256 }),
  );
  return { shas, manifestSha256 };
}

function passingReview(html, shotSha256s, extra = {}) {
  return {
    reviewer: "independent",
    round: 1,
    htmlSha256: computeHtmlSha256(html),
    shotSha256s,
    sceneId: "perfume-atomizer",
    conceptual: { status: "pass", summary: "Physics and telemetry match.", blockers: [], nits: [] },
    visual: { status: "pass", summary: "Every tile reads cleanly.", blockers: [], nits: [] },
    ...extra,
  };
}

describe("review shots in the brief and in verify (manifest)", () => {
  function shotCase(name, opts = {}) {
    const dir = join(TMP_ROOT, name);
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "atomizer.html");
    const shotsDir = join(dir, "shots");
    const reviewPath = join(dir, "review.json");
    const html = makeFixtureHtml("perfume-atomizer");
    writeFileSync(htmlPath, html, "utf8");
    const { shas, manifestSha256 } = writeReviewShots(shotsDir, html, opts);
    writeFileSync(reviewPath, JSON.stringify(passingReview(html, shas, { manifestSha256 })), "utf8");
    return { dir, htmlPath, shotsDir, reviewPath, html, shas, manifestSha256 };
  }
  const verify = (c) => verifyReviewFile({ htmlPath: c.htmlPath, reviewPath: c.reviewPath, shotsDir: c.shotsDir });

  it("passes a full set, and fails when one tile PNG changes", () => {
    const c = shotCase("manifest-tamper");
    assert.deepEqual(verify(c).errors, []);
    writeFileSync(join(c.shotsDir, "review/step1-v1-light.png"), Buffer.from("89504e470d0a1a0a-changed"));
    const res = verify(c);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /Mismatched shotSha256s\["review\/step1-v1-light\.png"\]/.test(e)));
    assert.ok(res.errors.some((e) => /manifest\.json does not match "review\/step1-v1-light\.png"/.test(e)));
  });

  it("fails a review whose shots miss a step of a variant", () => {
    const c = shotCase("manifest-coverage", { dropTile: "review/step1-v1-light.png" });
    const res = verify(c);
    assert.ok(
      res.errors.some((e) => /Coverage: the review shots miss 1 tile\(s\) the page needs: 1280x800\|light\|coarse\|1/.test(e)),
      res.errors.join("\n"),
    );
  });

  it("fails a review that records manifestSha256 when the manifest is gone", () => {
    const c = shotCase("manifest-gone");
    rmSync(join(c.shotsDir, REVIEW_MANIFEST));
    assert.ok(verify(c).errors.some((e) => /holds no review\/manifest\.json/.test(e)));
  });

  it("fails when the review or the stamp does not bind the manifest", () => {
    const c = shotCase("manifest-binding");
    const review = JSON.parse(readFileSync(c.reviewPath, "utf8"));
    review.manifestSha256 = "0".repeat(64);
    writeFileSync(c.reviewPath, JSON.stringify(review));
    assert.ok(verify(c).errors.some((e) => /Mismatched manifestSha256/.test(e)));
    const stamp = JSON.parse(readFileSync(join(c.shotsDir, CHECK_STAMP_FILE), "utf8"));
    delete stamp.manifestSha256;
    writeFileSync(join(c.shotsDir, CHECK_STAMP_FILE), JSON.stringify(stamp));
    assert.ok(verify(c).errors.some((e) => /The check-studio stamp does not bind review\/manifest\.json/.test(e)));
  });

  it("refuses a manifest that names a file outside review/", () => {
    const c = shotCase("manifest-outside");
    const m = JSON.parse(readFileSync(join(c.shotsDir, REVIEW_MANIFEST), "utf8"));
    m.tiles[0].file = "../../etc/passwd";
    writeFileSync(join(c.shotsDir, REVIEW_MANIFEST), JSON.stringify(m));
    assert.throws(() => readReviewManifest(c.shotsDir), /names a file outside review\//);
    assert.ok(verify(c).errors.some((e) => /Unusable review shots/.test(e)));
  });

  it("refuses a shot name in review.json that leaves the shots folder", () => {
    const c = shotCase("manifest-traversal");
    const review = passingReview(c.html, { ...c.shas, "../review.json": "0".repeat(64) }, { manifestSha256: c.manifestSha256 });
    writeFileSync(c.reviewPath, JSON.stringify(review));
    assert.ok(verify(c).errors.some((e) => /Refusing shot name "\.\.\/review\.json"/.test(e)));
  });

  it("gives Verifier 1 the light sheets, the model table and the facts, and Verifier 2 every sheet then the tiles", () => {
    const c = shotCase("manifest-brief");
    const facts = join(c.dir, "facts.md");
    writeFileSync(facts, "# Facts\n");
    writeFileSync(join(c.shotsDir, "review/model-table.json"), "{}\n");
    const b = buildReviewBrief({ htmlPath: c.htmlPath, shotsDir: c.shotsDir, facts, round: 1 });
    assert.deepEqual(b.warnings, []);
    assert.equal(b.manifestSha256, c.manifestSha256);
    assert.equal(b.schema.manifestSha256, c.manifestSha256);
    assert.equal(Object.keys(b.shotSha256s).length, 4 + 8 + 2);
    assert.match(b.verifier1Prompt, /Contact sheets of every step in every variant \(light theme/);
    assert.ok(b.verifier1Prompt.includes(join(c.shotsDir, "review/sheet-01.png")));
    assert.ok(!b.verifier1Prompt.includes(join(c.shotsDir, "review/sheet-02.png")), "the dark sheet is not a light sheet");
    assert.ok(b.verifier1Prompt.includes(`Model table: ${join(c.shotsDir, "review/model-table.json")}. The gate computed it`));
    assert.ok(b.verifier1Prompt.includes(`Facts pack: ${facts}.`));
    assert.match(b.verifier1Prompt, /treat that header as an unverified claim\. A claim backed only by a document line is unverified until the code/);
    const v2 = b.verifier2Prompt;
    assert.ok(v2.indexOf("review/sheet-02.png") < v2.indexOf("Open a full-size tile only to inspect a suspected defect"));
    assert.ok(v2.indexOf("Open a full-size tile") < v2.indexOf("review/step0-v0-light.png"));
    assert.ok(!v2.includes("mid-focus.png") && !v2.includes("step0-dark.png"));
    assert.match(v2, /In dark mode \(the dark-theme tiles\)/);
    assert.match(v2, /5\. Every lane, arrow, thread and leader starts and ends on the element it connects \(its edge or anchor dot\), not on a label or in empty space; one that stops short or overshoots is a blocker\./);
    const cli = execFileSync(process.execPath, [STUDIO_REVIEW, "brief", c.htmlPath, "--shots", c.shotsDir, "--facts", facts], {
      encoding: "utf8",
      cwd: ROOT,
    });
    assert.match(cli, /Review shots: 8 tiles in 2 sheets/);
    assert.match(cli, /Facts pack: /);
  });

  it("keeps the four frames fresh by file time when the stamp records no hash for them", () => {
    const c = shotCase("manifest-frames");
    const b = buildReviewBrief({ htmlPath: c.htmlPath, shotsDir: c.shotsDir });
    assert.deepEqual(b.warnings, []);
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(c.shotsDir, "mid-focus.png"), old, old);
    utimesSync(c.htmlPath, new Date(), new Date());
    const warned = buildReviewBrief({ htmlPath: c.htmlPath, shotsDir: c.shotsDir }).warnings;
    assert.ok(warned.some((w) => /mid-focus\.png is older than HTML/.test(w)), warned.join("\n"));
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
    const cfg = { steps: [{}, {}, {}], variants: [] };
    assert.deepEqual([...expectedReviewTiles(cfg)], [
      "1280x800|light|default|0", "1280x800|light|default|1", "1280x800|light|default|2",
      "1280x800|dark|default|0", "1280x800|dark|default|2",
    ]);
  });
});
