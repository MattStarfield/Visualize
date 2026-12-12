import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  acceptanceTable,
  auditChallenges,
  auditNumbers,
  compileCheck,
  extractNumbers,
  headerNumbers,
  modelConstants,
  modelTable,
  pinnedControls,
  stepParams,
} from "./lib/narration-audit.mjs";

// A small schedule model in the shape of a lesson's model.mjs: issues handed to peer sessions in waves.
const WORK_TICKS = 3;
const WINDOW_K = 1000;
const HEADER = `// Schedule model.
//
// VERIFIED_ARCHITECTURE (checked 2026-12-06):
//   - A node enforces a cap at spawn time: server/src/daemon/spawner.ts:894 (see #3524).
// ILLUSTRATIVE: 150k tokens of work per issue and a 40k manager baseline.
`;
function simModel(params = {}, variant = "busy") {
  const issues = Math.round(params.issues ?? 8);
  const slots = Math.round(params.slots ?? (variant === "quiet" ? 6 : 3));
  const tick = Math.round(params.tick ?? 0);
  const workK = params.workK ?? 150;
  const waves = Math.ceil(issues / slots);
  const finishTick = 1 + WORK_TICKS * waves;
  const doneCount = Math.min(issues, Math.max(0, Math.floor((tick - 1) / WORK_TICKS)) * slots);
  return { issues, slots, tick, workK, waves, finishTick, doneCount, pmPct: 4 + tick };
}
const mod = { WORK_TICKS, WINDOW_K, simModel };

const CHECK_OK = "(sim) => sim.issues === 8 && sim.slots <= 4 && sim.finishTick <= 7 && sim.doneCount === sim.issues";
const CHECK_ROUND1 = "(sim) => sim.slots <= 4 && sim.finishTick <= 7 && sim.doneCount === sim.issues";

const lesson = (overrides = {}) => ({
  variants: [
    { name: "busy", label: "Busy node (3 free)", defaults: { slots: 3, issues: 8, workK: 150 } },
    { name: "quiet", label: "Quiet node (6 free)", defaults: { slots: 6, issues: 8, workK: 150 } },
  ],
  controls: [
    { id: "slots", label: "Free slots", min: 1, max: 6, step: 1, unit: "" },
    { id: "tick", label: "Tick", min: 0, max: 31, step: 1, unit: "" },
    { id: "issues", label: "Issues", min: 4, max: 10, step: 1, unit: "" },
    { id: "workK", label: "Work per issue", min: 50, max: 300, step: 10, unit: "k" },
  ],
  steps: [
    {
      narration:
        "A manager starts with a set of eight issues. Say each one takes about 150 thousand tokens. One session has a one-million-token window, so all eight would not fit.",
      sim: { tick: 0 },
      callouts: [{ target: "q", label: "8 issues, about 150k tokens each" }],
      tryOut: null,
    },
    {
      narration: "By the end every issue is done.",
      sim: { tick: 31 },
      callouts: [{ target: "pm", label: "Under a tenth of its window" }],
      tryOut: {
        prompt: "Open Tune and keep Issues at 8. Find the fewest Free slots that finish them by tick 7.",
        checkSrc: CHECK_OK,
        successText: "Verified! 4 slots finish in two waves, exactly as fast as 6.",
      },
    },
  ],
  ...overrides,
});

const audit = (config) =>
  auditNumbers({ config, simModel, constants: modelConstants(mod), headerNums: headerNumbers(HEADER) });

describe("narration audit: extracting numbers", () => {
  const ns = (text) => extractNumbers(text).map((x) => x.n);

  it("reads digits with glued units, separators, scales and percents", () => {
    assert.deepEqual(ns("5V at 3A is 15W, 60W peak"), [5, 3, 15, 60]);
    assert.deepEqual(ns("4,000 rows, 2.5 mm and 150k tokens, 1M window"), [4000, 2.5, 150000, 1000000]);
    assert.deepEqual(ns("90% then 45 percent"), [90, 45]);
    assert.ok(extractNumbers("90% then 45 percent").every((x) => x.pct));
    assert.deepEqual(ns("3 thousand and 2 million"), [3000, 2000000]);
  });

  it("skips digits after letters, inside identifiers and in ordinals", () => {
    assert.deepEqual(ns("LM74800 and N1 and U12"), []);
    assert.deepEqual(ns("commit 2eb9ab12e"), []);
    assert.deepEqual(ns("the 3rd step and the 21st"), []);
  });

  it("reads cardinal words, compound ones included, and leaves 'one' alone", () => {
    assert.deepEqual(ns("twenty-five sessions and three thousand tokens"), [25, 3000]);
    assert.deepEqual(ns("one session, one hundred slots, a one-million-token window"), [100, 1000000]);
    assert.deepEqual(ns("eight issues, all eight"), [8, 8]);
    assert.deepEqual(ns("ninety nine"), [99]);
  });

  it("takes header numbers from the comment only, without citations, dates and #N", () => {
    const src = `${HEADER}export const A = 77;\n// 88 after code is not header\n`;
    assert.deepEqual(headerNumbers(src), [150000, 40000]);
    assert.deepEqual(headerNumbers("/**\n * VERIFIED: cap 10 at a/b.ts:12-14, 2026-01-02T03:04:05Z\n */\nexport const x = 1;"), [10]);
    assert.deepEqual(headerNumbers("// see https://example.com/a/123 and owner/repo#45\nx"), []);
  });
});

describe("narration audit: the number rule", () => {
  it("passes narration and callouts backed by the model in both variants", () => {
    const res = audit(lesson());
    assert.deepEqual(res.failures, []);
    assert.equal(res.checked, 12);
  });

  it("fails a planted 'nine issues' and 'about 250k tokens' in both variants", () => {
    const cfg = lesson();
    cfg.steps[0].narration = "A manager starts with a set of nine issues of about 250k tokens.";
    const res = audit(cfg);
    for (const v of ["busy", "quiet"]) {
      assert.ok(res.failures.includes(`step 0 [${v}] narration: "nine" (9) matches no model value`), res.failures.join("\n"));
      assert.ok(res.failures.includes(`step 0 [${v}] narration: "250k" (250000) matches no model value`));
    }
  });

  it("does not count challenge text, and counts only the shown half of a [shown|spoken] marker", () => {
    const cfg = lesson();
    cfg.steps[1].tryOut.successText = "Verified! 97 slots.";
    cfg.steps[1].narration = "Done at [tick 31|thirty-one ticks, ninety-seven]";
    assert.deepEqual(audit(cfg).failures, []);
  });

  it("backs a percent by a 0-1 value and a cited header number by the header", () => {
    const cfg = lesson();
    cfg.steps[1].narration = "The manager holds 35% here and the baseline is 40k.";
    const model = (p, v) => ({ ...simModel(p, v), share: 0.35 });
    const constants = modelConstants(mod);
    assert.deepEqual(auditNumbers({ config: cfg, simModel: model, constants, headerNums: headerNumbers(HEADER) }).failures, []);
    assert.deepEqual(auditNumbers({ config: cfg, simModel: model, constants, headerNums: [] }).failures, [
      'step 1 [busy] narration: "40k" (40000) matches no model value',
      'step 1 [quiet] narration: "40k" (40000) matches no model value',
    ]);
  });

  it("uses the step's own inputs under each variant, as the player does", () => {
    const cfg = lesson();
    assert.deepEqual(stepParams(cfg, 1, "quiet"), { slots: 6, issues: 8, workK: 150, tick: 31 });
    cfg.steps[1].sim = { tick: 31, slots: 2 };
    assert.equal(stepParams(cfg, 1, "busy").slots, 2);
    assert.equal(stepParams(cfg, 1, "quiet").slots, 6); // the key that tells the variants apart follows the variant
  });
});

describe("narration audit: challenges", () => {
  it("passes the challenge whose check holds the pinned control", () => {
    const res = auditChallenges({ config: lesson(), simModel });
    assert.deepEqual(res.failures, []);
    const busy = res.tables.find((t) => t.variant === "busy");
    assert.deepEqual(busy.pins, [{ id: "issues", label: "Issues", value: 8 }]);
    assert.deepEqual(busy.accepted.issues, [8]);
    assert.deepEqual(busy.accepted.slots, [4]);
  });

  it("fails a check without its issues === 8 term (round 1's defect) in both variants", () => {
    const cfg = lesson();
    cfg.steps[1].tryOut.checkSrc = CHECK_ROUND1;
    const res = auditChallenges({ config: cfg, simModel });
    for (const v of ["busy", "quiet"]) {
      assert.ok(
        res.failures.includes(`step 1 [${v}] prompt pins Issues=8 but the check accepts issues=4,5,6,7`),
        res.failures.join("\n"),
      );
    }
  });

  it("evaluates a check that reads params, and a function declaration, as the page does", () => {
    const cfg = lesson();
    cfg.steps[1].tryOut.checkSrc = "(sim, params) => params.issues >= 4 && sim.slots <= 4 && sim.finishTick <= 7 && sim.doneCount === sim.issues";
    const viaParams = auditChallenges({ config: cfg, simModel });
    assert.ok(viaParams.failures.some((f) => /prompt pins Issues=8 but the check accepts issues=4,5,6,7/.test(f)));
    cfg.steps[1].tryOut.checkSrc = "function check(sim, params, variant) { return variant === 'busy' && sim.issues === 8 && sim.slots === 4 && sim.doneCount === 8; }";
    const decl = auditChallenges({ config: cfg, simModel });
    assert.deepEqual(decl.failures, ["step 1 [quiet] the check accepts no state (unsolvable)"]);
    assert.equal(typeof compileCheck("function f() { return 1; }"), "function");
    assert.throws(() => compileCheck("42"), /did not evaluate to a function/);
  });

  it("fails an unsolvable challenge, a check that throws everywhere, and one that does not compile", () => {
    const cfg = lesson();
    cfg.steps[1].tryOut.checkSrc = "(sim) => sim.issues === 8 && sim.slots > 9";
    assert.ok(auditChallenges({ config: cfg, simModel }).failures.every((f) => /unsolvable/.test(f)));
    cfg.steps[1].tryOut.checkSrc = "(sim) => sim.nothing.here";
    assert.equal(auditChallenges({ config: cfg, simModel }).failures.length, 2);
    cfg.steps[1].tryOut.checkSrc = "(sim) =>";
    assert.ok(auditChallenges({ config: cfg, simModel }).failures.every((f) => /does not compile/.test(f)));
  });

  it("scales a percent pin on a control shown as a percent", () => {
    const controls = [{ id: "throttle", label: "Throttle", min: 0.2, max: 1, step: 0.05, unit: "%" }];
    assert.deepEqual(pinnedControls("Keep Throttle at 85% and watch", controls), [
      { id: "throttle", label: "Throttle", value: 0.85, raw: "Keep Throttle at 85%" },
    ]);
    assert.equal(pinnedControls("Set the Throttle to 40 percent.", controls)[0].value, 0.4);
    assert.equal(pinnedControls("Leave Issues at eight", [{ id: "issues", label: "Issues", min: 4, max: 10 }])[0].value, 8);
    assert.equal(pinnedControls("Open Tune and keep Issues at 8. Then go.", [{ id: "issues", label: "Issues", min: 4, max: 10 }])[0].value, 8);
    assert.equal(pinnedControls("Keep Issues at 8.5 now", [{ id: "issues", label: "Issues", min: 4, max: 10 }])[0].value, 8.5);
    assert.deepEqual(pinnedControls("Raise Issues to 8", [{ id: "issues", label: "Issues", min: 4, max: 10 }]), []);
    const cfg = {
      variants: [],
      controls,
      steps: [{ sim: {}, tryOut: { prompt: "Keep Throttle at 85%.", checkSrc: "(s, p) => p.throttle >= 0.8" } }],
    };
    const model = (p) => ({ ...p });
    const res = auditChallenges({ config: cfg, simModel: model });
    assert.match(res.failures[0], /^step 0 \[default\] prompt pins Throttle=0\.85 but the check accepts throttle=0\.8,0\.9,0\.95,1$/);
  });

  it("thins a grid over the cap, keeps the pinned value, and builds the model table", () => {
    const cfg = lesson({
      controls: [
        { id: "issues", label: "Issues", min: 4, max: 10, step: 1 },
        { id: "slots", label: "Free slots", min: 1, max: 6, step: 1 },
        { id: "tick", label: "Tick", min: 0, max: 31, step: 0.01 },
        { id: "workK", label: "Work per issue", min: 50, max: 300, step: 1 },
      ],
    });
    const t = acceptanceTable({ config: cfg, simModel, k: 1, variant: "busy" });
    assert.equal(t.thinned, true);
    assert.equal(t.truncated, false);
    assert.ok(t.states <= 60000);
    assert.deepEqual(t.accepted.issues, [8]);
    const table = modelTable({ config: cfg, simModel, challengeTables: [t] });
    assert.equal(table.schema_version, 1);
    assert.equal(table.time_dependent, false);
    assert.equal(table.steps.length, 4);
    assert.deepEqual(table.steps.find((s) => s.step === 1 && s.variant === "quiet").outputs.finishTick, 7);
    assert.equal(table.challenges[0].thinned, true);
    const timed = modelTable({ config: cfg, simModel: (_p, _v, t) => ({ t }), challengeTables: [] });
    assert.equal(timed.time_dependent, true);
  });

  it("names a page without variants 'default'", () => {
    const cfg = lesson({ variants: [] });
    const res = auditChallenges({ config: cfg, simModel });
    assert.deepEqual(res.tables.map((t) => t.variant), ["default"]);
  });
});
