import fc from "fast-check";
import { expect, test, vi } from "vitest";
import { Effect } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import { createFixtureProject } from "./fixtures/adapter-trace-usage-harness/harness.ts";

// @feature docs/feature/experiments/README.md#readonly-cache-preview
test("debug reports each declared before prefix once with its selected Eval consumers", async ({ onTestFinished }) => {
  // The preview fixture can plan without discovering a Docker daemon's platform.
  vi.stubEnv("DOCKER_DEFAULT_PLATFORM", "linux/amd64");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 2, max: 4 }), fc.integer({ min: 1, max: 3 }), async (count, attempts) => {
      const keys = Array.from({ length: count }, (_, index) => `e${index}`);
      const evalIds = keys.map((key) => `fixture/${key}`);
      const project = await createFixtureProject("niceeval-debug-cache", {
        "evals/fixture.eval.ts": `
          import { defineEval } from "niceeval";
          export default Object.fromEntries(${JSON.stringify(keys)}.map((key) => [key, defineEval({ test() {} })]));
        `,
        "experiments/cache.ts": `
          import { defineExperiment } from "niceeval";
          import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
          import { dockerSandbox, shell } from "niceeval/sandbox";
          const adapter = defineSandboxAgent({
            name: "offline-cache-fixture", evidenceCoverage: completeEvidenceCoverage,
            install: { identity: { agent: "fixture", version: "1", revision: "1" }, probe: shell("true") },
            async send() { return { status: "completed", events: [] }; },
          });
          const sandbox = dockerSandbox({
            source: { type: "image", image: "fixture@sha256:${"a".repeat(64)}" },
          }).before(shell({ id: "shared", command: "true" }));
          export default defineExperiment({ adapter, sandbox, evals: "*", attempts: ${attempts} });
        `,
      });
      try {
        const result = await Effect.runPromise(
          experimentHost.debug({ cwd: project.cwd, experimentSelector: "cache", config: {} }),
        );
        if (result.status !== "planned") throw new Error(JSON.stringify(result));
        expect(result.evalIds).toEqual(evalIds);
        expect(result.beforeCachePlan).toMatchObject({
          lookup: "not-probed",
          nodes: [
            {
              lookup: "not-probed",
              capability: "attempt-captured",
              eligibility: { status: "eligible" },
              consumers: evalIds.map((evalId) => ({ experimentId: "cache", evalId })),
            },
          ],
        });
      } finally {
        await project.dispose();
      }
    }),
    { numRuns: 1 },
  );
});
