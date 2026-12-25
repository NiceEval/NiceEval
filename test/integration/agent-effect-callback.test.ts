// @feature docs/feature/adapters/architecture/agent-contract.md
import { rm } from "node:fs/promises";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createJudgeProject, planAndRunExperiment, showJsonDocuments } from "./fixtures/judge-harness/harness.ts";

const callbacks = {
  before: "before: () => Effect.void,",
  create: "create: () => Effect.succeed({ value: 1 }),",
  send: "send: () => Effect.succeed({ status: 'completed', events: [] }),",
  "async-send": "send: async () => Effect.succeed({ status: 'completed', events: [] }),",
  after: "after: () => Effect.void,",
} as const;

type Callback = keyof typeof callbacks;
interface AttemptFacts {
  readonly core: { readonly outcome: string };
  readonly diagnostics: { readonly items: readonly { readonly phase: string; readonly summary: string }[] };
}

let projectDir: string;
const attempts = new Map<Callback, AttemptFacts>();

beforeAll(async () => {
  projectDir = await createJudgeProject("niceeval-agent-effect-", {
    evals: {
      "effect.eval.ts": `
        import { defineEval } from "niceeval";
        export default defineEval({ async test(t) { await t.send("hello"); } });
      `,
    },
    experiments: Object.fromEntries(
      Object.entries(callbacks).map(([name, callback]) => [
        `effect-${name}.ts`,
        `
          import { Effect } from "effect";
          import { defineExperiment } from "niceeval";
          import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
          export default defineExperiment({
            evals: ["effect"],
            adapter: defineAgent({
              name: "effect-callback",
              evidenceCoverage: completeEvidenceCoverage,
              send: async () => ({ status: "completed", events: [] }),
              ${callback}
            } as never),
          });
        `,
      ]),
    ),
  });
  for (const name of Object.keys(callbacks) as Callback[]) attempts.set(name, await runAttempt(name));
}, 30_000);

afterAll(() => rm(projectDir, { recursive: true, force: true }));

async function runAttempt(name: Callback): Promise<AttemptFacts> {
  const result = await planAndRunExperiment(projectDir, `effect-${name}`);
  if (result.status !== "ready" || !result.run) throw new Error(`Expected a Run, got ${result.status}`);
  const [run] = await showJsonDocuments(projectDir, [`run:${result.run.runId}`]);
  const locator = /@[0-9A-Z]{13}/u.exec(JSON.stringify(run))![0];
  const [attempt] = await showJsonDocuments(projectDir, [locator]);
  return (attempt as unknown as { readonly attempt: AttemptFacts }).attempt;
}

// A completed Attempt would hide that the work inside the Effect never ran.
test.each([
  { name: "before", outcome: "errored", phase: "attempt.before" },
  { name: "create", outcome: "errored", phase: "attempt.before" },
  { name: "send", outcome: "errored", phase: "eval.run" },
  { name: "async-send", outcome: "errored", phase: "eval.run" },
  { name: "after", outcome: "completed", phase: "attempt.after" },
] as const)("reports an Effect returned from Agent $name", ({ name, outcome, phase }) => {
  const attempt = attempts.get(name)!;
  expect(attempt.core.outcome).toBe(outcome);
  expect(attempt.diagnostics.items).toEqual([
    expect.objectContaining({ phase, summary: expect.stringContaining("returned an Effect") }),
  ]);
});
