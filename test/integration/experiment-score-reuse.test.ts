import fc from "fast-check";
import { afterAll, beforeAll, expect, test } from "vitest";
import { Effect } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import {
  createFixtureProject,
  runSingleAttempt,
  selectInspectionOperation,
  withOperational,
  type FixtureProject,
} from "./fixtures/adapter-trace-usage-harness/harness.ts";

const awardedPoints = fc.sample(fc.nat(100), { seed: 20261121, numRuns: 1 })[0]!;
const rawPoints = fc.sample(fc.integer({ min: 2, max: 50 }), { seed: 20261216, numRuns: 1 })[0]!;
let project: FixtureProject;
let observed: { gaps: string[]; verdict: string | null; score: unknown };
let gateObserved: {
  summary: { scored: number | undefined; failed: number; errored: number };
  exitCode: number | undefined;
  tally: { passed: number; failed: number; scored: number; errored: number; skipped: number };
  totalScore: unknown;
  passVerdict: string | null;
  passScore: unknown;
  zeroVerdict: string | null;
  zeroScore: unknown;
};

beforeAll(async () => {
  project = await createFixtureProject("niceeval-score-reuse", {
    "adapter.ts": `
      import { defineAdapter } from "niceeval/adapter";
      export default defineAdapter({ name: "score-fixture", behaviorRevision: "1", create() { return {}; } });
    `,
    "evals/score.eval.ts": `
      // Cache-read usage is unavailable in this fixture.
      import adapter from "../adapter.ts";
      export default adapter.defineScoreEval({
        test(t) {
          t.score(${awardedPoints});
          t.score(t.usage.cacheRead.rate(), { weight: 50 });
        },
      });
    `,
    "evals/gate-pass.eval.ts": `
      import { equals } from "niceeval/expect";
      import adapter from "../adapter.ts";
      export default adapter.defineScoreEval({
        test(t) {
          t.check(true, equals(true)).gate().label("must hold");
          t.score(${rawPoints}).label("earned work");
        },
      });
    `,
    "evals/gate-zero.eval.ts": `
      import { equals } from "niceeval/expect";
      import adapter from "../adapter.ts";
      export default adapter.defineScoreEval({
        test(t) {
          t.check(false, equals(true)).gate().label("must hold");
          t.score(${rawPoints}).label("earned work");
        },
      });
    `,
    "experiments/score.ts": `
      import { defineExperiment } from "niceeval";
      import adapter from "../adapter.ts";
      export default defineExperiment({ adapter, evals: ["score"] });
    `,
    "experiments/score-gates.ts": `
      import { defineExperiment } from "niceeval";
      import adapter from "../adapter.ts";
      export default defineExperiment({ adapter, evals: ["gate-pass", "gate-zero"] });
    `,
  });
  const { cwd } = project;
  const locator = await runSingleAttempt(cwd, "score");
  const attempt = await withOperational(
    cwd,
    (facts) => selectInspectionOperation(facts, { kind: "attempt.get", locator }).attempt,
  );
  const plan = await Effect.runPromise(
    experimentHost.invocation.plan({ cwd, experimentSelector: "score", preview: true, config: {} }),
  );
  if (plan.status !== "ready" || !plan.dry) throw new Error(JSON.stringify(plan));
  observed = {
    verdict: attempt.verdict,
    score: attempt.score,
    gaps: plan.dry.slots.map((slot) => (slot.state === "gap" ? slot.reason : "reuse")),
  };

  const gatePlan = await Effect.runPromise(
    experimentHost.invocation.plan({ cwd, experimentSelector: "score-gates", config: {} }),
  );
  if (gatePlan.status !== "ready" || gatePlan.dry) throw new Error(JSON.stringify(gatePlan));
  const gateRun = await Effect.runPromise(experimentHost.invocation.run({ plan: gatePlan.plan }));
  const overview = await withOperational(
    cwd,
    (facts) => selectInspectionOperation(facts, { kind: "overview.get" }).overview,
  );
  const gateExp = overview.experiments.find((exp) => exp.experimentId === "score-gates")!;
  const passCell = overview.cells.find((cell) => cell.evalId === "gate-pass")!;
  const zeroCell = overview.cells.find((cell) => cell.evalId === "gate-zero")!;
  const passPub = passCell.members[0]!.publication;
  const zeroPub = zeroCell.members[0]!.publication;
  if (passPub.state !== "published" || zeroPub.state !== "published") throw new Error("Expected published attempts");
  const [passAttempt, zeroAttempt] = await withOperational(cwd, (facts) => [
    selectInspectionOperation(facts, { kind: "attempt.get", locator: passPub.attemptLocator }).attempt,
    selectInspectionOperation(facts, { kind: "attempt.get", locator: zeroPub.attemptLocator }).attempt,
  ]);
  gateObserved = {
    summary: { scored: gateRun.summary.scored, failed: gateRun.summary.failed, errored: gateRun.summary.errored },
    exitCode: gateRun.feedback.kind === "completed" ? gateRun.feedback.exitCode : undefined,
    tally: gateExp.verdict.tally,
    totalScore: gateExp.score,
    passVerdict: passAttempt.verdict,
    passScore: passAttempt.score,
    zeroVerdict: zeroAttempt.verdict,
    zeroScore: zeroAttempt.score,
  };
}, 25_000);

afterAll(async () => {
  await project?.dispose();
});

// @feature docs/feature/experiments/README.md#partial-reuse
test("an incomplete score cannot be carried when it includes unavailable scoring evidence", () => {
  expect(observed.verdict, JSON.stringify(observed)).toBe("errored");
  expect(observed.score).toMatchObject({ state: "unavailable", earned: awardedPoints });
  expect(observed.gaps, JSON.stringify(observed)).toEqual(["attempt-outcome-ineligible"]);
});

// @feature docs/feature/verdict/README.md#verdict-precedence
test("Score Eval folds to scored and zeroes final score on gate failure while retaining rawEarned", () => {
  expect(gateObserved.summary).toEqual({ scored: 2, failed: 0, errored: 0 });
  if (gateObserved.exitCode !== undefined) expect(gateObserved.exitCode).toBe(0);
  expect(gateObserved.tally).toEqual({ passed: 0, failed: 0, scored: 2, errored: 0, skipped: 0 });
  expect(gateObserved.totalScore).toMatchObject({ state: "available", value: rawPoints });
  expect(gateObserved.passVerdict).toBe("scored");
  expect(gateObserved.passScore).toMatchObject({
    state: "complete",
    earned: rawPoints,
    rawEarned: rawPoints,
    zeroedByGate: false,
  });
  expect(gateObserved.zeroVerdict).toBe("scored");
  expect(gateObserved.zeroScore).toMatchObject({
    state: "complete",
    earned: 0,
    rawEarned: rawPoints,
    zeroedByGate: true,
  });
});
