import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import { withInspectionQuery } from "niceeval/inspection/host";
import { runHost } from "niceeval/run/host";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createRecordProject } from "./fixtures/record-harness/project.ts";

const ATTEMPTS = 2;
const kinds = { pass: "defineEval", score: "defineScoreEval" };
type Kind = keyof typeof kinds;
let cwd: string;
let invocations: Record<Kind, Awaited<ReturnType<typeof invoke>>[]>;

/** Runs without an explicit rerun policy, so whatever may be reused is reused. */
async function invoke(kind: Kind) {
  const planned = await Effect.runPromise(
    experimentHost.invocation.plan({ cwd, experimentSelector: kind, config: { maxConcurrency: 1 } }),
  );
  if (planned.status !== "ready") throw new Error(`Planning failed: ${JSON.stringify(planned)}`);
  const { receipt, summary, feedback } = await Effect.runPromise(experimentHost.invocation.run({ plan: planned.plan }));
  const { run } = await Effect.runPromise(runHost.get({ cwd, runId: receipt.createdRunIds[0]! }));
  return {
    summary,
    feedback,
    results: run.slots.map(({ publication }) => {
      if (publication.state !== "published") throw new Error(`Expected a result, got ${publication.state}`);
      return publication;
    }),
  };
}

beforeAll(async () => {
  cwd = await createRecordProject("niceeval-skipped-attempts-", { held: false });
  await Promise.all(
    Object.entries(kinds).flatMap(([kind, define]) => [
      writeFile(join(cwd, "evals", `${kind}.eval.ts`), `
        import adapter from "../adapter.ts";
        export default adapter.${define}({ test(t) { t.skip("No fixture on this host"); } });`),
      writeFile(join(cwd, "experiments", `${kind}.ts`), `
        import { defineExperiment } from "niceeval";
        import adapter from "../adapter.ts";
        export default defineExperiment({ adapter, evals: ["${kind}"], attempts: ${ATTEMPTS}, earlyExit: true });`),
    ]),
  );
  invocations = {
    pass: [await invoke("pass"), await invoke("pass")],
    score: [await invoke("score"), await invoke("score")],
  };
}, 60_000);

afterAll(async () => {
  if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
});

const cases: Kind[] = ["pass", "score"];

// @feature docs/feature/verdict/README.md#verdict-precedence
test.each(cases)("a skipped %s Eval counts as skipped only and leaves the exit code at 0", async (kind) => {
  const { summary, feedback, results } = invocations[kind][0]!;
  expect(summary).toMatchObject({ passed: 0, failed: 0, errored: 0, skipped: ATTEMPTS });
  expect(summary.scored ?? 0).toBe(0);
  if (feedback.kind === "completed") expect(feedback.exitCode).toBe(0);
  const verdicts = await withInspectionQuery({ cwd }, (query) =>
    Promise.all(results.map(async ({ attemptLocator }) =>
      (await query.inspect({ kind: "attempt.get", locator: attemptLocator })).attempt.verdict)));
  expect(verdicts).toEqual(Array.from({ length: ATTEMPTS }, () => "skipped"));
});

// @feature docs/feature/experiments/README.md#partial-reuse
test.each(cases)("a skipped %s Eval neither stops its other Attempts early nor lends its result to a later Run", (kind) => {
  for (const { results } of invocations[kind])
    expect(results.map(({ action }) => action)).toEqual(Array.from({ length: ATTEMPTS }, () => "executed"));
});
