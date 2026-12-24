import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import { withInspectionReader } from "niceeval/inspection/host";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { makeRecordRoot, NodeRecordLive, recordHost } from "../../packages/niceeval/src/record/index.ts";
import { createRunWriterGeneration } from "../../packages/niceeval/src/run/storage/owner-identity.ts";
import { createRunResource } from "../../packages/niceeval/src/run/storage/sqlite.ts";

async function runProjectExperiment(
  cwd: string,
  experimentSelector: string,
  options: {
    readonly rerun?: "all" | "failed";
    readonly evalSelectors?: readonly string[];
  } = {},
) {
  const planned = await Effect.runPromise(
    experimentHost.invocation.plan({
      cwd,
      experimentSelector,
      ...(options.evalSelectors === undefined ? {} : { evalSelectors: [...options.evalSelectors] }),
      config: { maxConcurrency: 1 },
      overrides: { rerun: options.rerun ?? "all" },
    }),
  );
  if (planned.status !== "ready") throw new Error(`Could not plan ${experimentSelector}: ${JSON.stringify(planned)}`);
  return Effect.runPromise(experimentHost.invocation.run({ plan: planned.plan }));
}

describe("InspectionReader readExperimentSnapshot history boundary, eval metadata merge, and state filtering", () => {
  let cwd = "";
  let oldVersionRunId = "";
  let newVersionRunId = "";
  let oldModelRunId = "";
  let newModelRunId = "";
  let oldEffortRunId = "";
  let newEffortRunId = "";
  let metaFullRunId = "";
  let metaPartialRunId = "";
  let completedRunId = "";
  let activeRunId = "";

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), "niceeval-sdk-boundary-"));
    await mkdir(join(cwd, "evals"), { recursive: true });
    await mkdir(join(cwd, "experiments", "bench"), { recursive: true });

    await writeFile(
      join(cwd, "niceeval.config.ts"),
      `import { defineConfig } from "niceeval";
export default defineConfig({ maxConcurrency: 1 });
`,
    );

    await writeFile(
      join(cwd, "agent.ts"),
      `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
export const echoAgent = defineAgent({
  name: "echo-agent",
  evidenceCoverage: completeEvidenceCoverage,
  async send(input) {
    return {
      status: "completed",
      data: "Reply for " + input.text,
      events: [{ type: "message", role: "assistant", text: "Reply for " + input.text }],
    };
  },
});
`,
    );

    const alphaEvalPath = join(cwd, "evals", "alpha.eval.ts");
    await writeFile(
      alphaEvalPath,
      `import { defineScoreEval } from "niceeval";
import { includes } from "niceeval/expect";

export default defineScoreEval({
  description: "Legacy alpha description",
  tags: ["legacy"],
  async test(t) {
    const turn = await t.send("alpha");
    t.check(turn.reply, includes("alpha")).score(5).label("contains alpha");
  },
});
`,
    );

    await writeFile(
      join(cwd, "evals", "beta.eval.ts"),
      `import { defineScoreEval } from "niceeval";
import { includes } from "niceeval/expect";

export default defineScoreEval({
  description: "Checks beta score",
  tags: ["core"],
  async test(t) {
    const turn = await t.send("beta");
    t.check(turn.reply, includes("beta")).score(10).label("contains beta");
  },
});
`,
    );

    // 1. Version / candidateVersion boundary (flags change)
    const versionExpPath = join(cwd, "experiments", "bench", "versioned.ts");
    await writeFile(
      versionExpPath,
      `import { defineExperiment } from "niceeval";
import { echoAgent } from "../../agent.ts";

export default defineExperiment({
  displayName: "Versioned Benchmark",
  adapter: echoAgent,
  model: "mock-model-v1",
  flags: { candidateVersion: "0.22.2-canary.163", variant: "with-skill" },
});
`,
    );
    oldVersionRunId = (await runProjectExperiment(cwd, "bench/versioned")).receipt.createdRunIds[0]!;

    await writeFile(
      versionExpPath,
      `import { defineExperiment } from "niceeval";
import { echoAgent } from "../../agent.ts";

export default defineExperiment({
  displayName: "Versioned Benchmark",
  adapter: echoAgent,
  model: "mock-model-v1",
  flags: { candidateVersion: "0.23.0", variant: "with-skill" },
});
`,
    );
    newVersionRunId = (await runProjectExperiment(cwd, "bench/versioned", { evalSelectors: ["beta"] })).receipt
      .createdRunIds[0]!;

    // 2. Model boundary
    const modelExpPath = join(cwd, "experiments", "bench", "modeled.ts");
    await writeFile(
      modelExpPath,
      `import { defineExperiment } from "niceeval";
import { echoAgent } from "../../agent.ts";

export default defineExperiment({
  displayName: "Model Shift Benchmark",
  adapter: echoAgent,
  model: "mock-model-v1",
  reasoningEffort: "low",
  flags: { candidateVersion: "0.23.0" },
});
`,
    );
    oldModelRunId = (await runProjectExperiment(cwd, "bench/modeled")).receipt.createdRunIds[0]!;

    await writeFile(
      modelExpPath,
      `import { defineExperiment } from "niceeval";
import { echoAgent } from "../../agent.ts";

export default defineExperiment({
  displayName: "Model Shift Benchmark",
  adapter: echoAgent,
  model: "mock-model-v2",
  reasoningEffort: "low",
  flags: { candidateVersion: "0.23.0" },
});
`,
    );
    newModelRunId = (await runProjectExperiment(cwd, "bench/modeled", { evalSelectors: ["beta"] })).receipt
      .createdRunIds[0]!;

    // 3. reasoningEffort boundary
    const effortExpPath = join(cwd, "experiments", "bench", "effort.ts");
    await writeFile(
      effortExpPath,
      `import { defineExperiment } from "niceeval";
import { echoAgent } from "../../agent.ts";

export default defineExperiment({
  displayName: "Reasoning Effort Benchmark",
  adapter: echoAgent,
  model: "mock-model-v1",
  reasoningEffort: "low",
  flags: { candidateVersion: "0.23.0" },
});
`,
    );
    oldEffortRunId = (await runProjectExperiment(cwd, "bench/effort")).receipt.createdRunIds[0]!;

    await writeFile(
      effortExpPath,
      `import { defineExperiment } from "niceeval";
import { echoAgent } from "../../agent.ts";

export default defineExperiment({
  displayName: "Reasoning Effort Benchmark",
  adapter: echoAgent,
  model: "mock-model-v1",
  reasoningEffort: "high",
  flags: { candidateVersion: "0.23.0" },
});
`,
    );
    newEffortRunId = (await runProjectExperiment(cwd, "bench/effort", { evalSelectors: ["beta"] })).receipt
      .createdRunIds[0]!;

    // 4. Same execution context partial rerun with newer eval metadata (null description, new tags & definitionDigest)
    const metaExpPath = join(cwd, "experiments", "bench", "meta-merge.ts");
    await writeFile(
      metaExpPath,
      `import { defineExperiment } from "niceeval";
import { echoAgent } from "../../agent.ts";

export default defineExperiment({
  displayName: "Meta Merge Benchmark",
  adapter: echoAgent,
  model: "mock-model-v1",
  flags: { candidateVersion: "0.23.0" },
});
`,
    );
    metaFullRunId = (await runProjectExperiment(cwd, "bench/meta-merge")).receipt.createdRunIds[0]!;

    await writeFile(
      alphaEvalPath,
      `import { defineScoreEval } from "niceeval";
import { includes } from "niceeval/expect";

export default defineScoreEval({
  tags: ["current"],
  async test(t) {
    const turn = await t.send("alpha v2");
    t.check(turn.reply, includes("alpha")).score(5).label("contains alpha");
  },
});
`,
    );
    metaPartialRunId = (await runProjectExperiment(cwd, "bench/meta-merge", { evalSelectors: ["alpha"] })).receipt
      .createdRunIds[0]!;

    // 5. Completed run followed by an active run with zero published attempts (no sealed Core => context === undefined)
    const stateExpPath = join(cwd, "experiments", "bench", "stateful.ts");
    await writeFile(
      stateExpPath,
      `import { defineExperiment } from "niceeval";
import { echoAgent } from "../../agent.ts";

export default defineExperiment({
  displayName: "Stateful Benchmark",
  adapter: echoAgent,
  model: "mock-model-v1",
  flags: { candidateVersion: "0.23.0" },
});
`,
    );
    completedRunId = (await runProjectExperiment(cwd, "bench/stateful")).receipt.createdRunIds[0]!;

    activeRunId = randomUUID();
    const activeSlotId = randomUUID();
    const activeInvocationId = "sdk-boundary-active-run";
    const activeWriterGeneration = createRunWriterGeneration(activeInvocationId);
    const activeStartedAtMs = Date.now() + 60_000;
    const activeStartedAt = new Date(activeStartedAtMs).toISOString();
    const storageRoot = join(cwd, ".niceeval");
    const root = makeRecordRoot(storageRoot);
    if (Result.isFailure(root)) throw new Error(JSON.stringify(root.failure));

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          // Open staging without sealing so the operational barrier opens cleanly while Core stays absent.
          yield* recordHost.createRun({
            root: root.success,
            runId: activeRunId as never,
            writerGeneration: activeWriterGeneration,
            experimentId: "bench/stateful" as never,
            startedAt: activeStartedAtMs as never,
            expectedSlots: [],
            context: {
              experimentId: "bench/stateful" as never,
              execution: { adapter: null, model: null, reasoningEffort: null, flags: {} },
              labels: {},
            },
          });
          yield* createRunResource(storageRoot, {
            runId: activeRunId,
            invocationId: activeInvocationId,
            experimentId: "bench/stateful",
            writerGeneration: activeWriterGeneration,
            startedAt: activeStartedAt,
            expectedSlots: [
              {
                slotId: activeSlotId,
                evalId: "beta",
                attemptOrdinal: 0,
                executionIdentityDigest: "0".repeat(64),
              },
            ],
            deadlineEpochMs: Date.now() + 30_000,
          });
        }).pipe(Effect.provide(NodeRecordLive)),
      ),
    );
  }, 60_000);

  afterAll(async () => {
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  test("default historyBoundary refuses cross-version merge while historyBoundary: 'none' explicitly merges all history", async () => {
    await withInspectionReader({ cwd }, async (reader) => {
      const latestOnly = await reader.readExperimentSnapshot("bench/versioned");
      expect(latestOnly.latestRunId).toBe(newVersionRunId);
      expect(latestOnly.cells.map((cell) => cell.evalId)).toEqual(["beta"]);

      const bounded = await reader.readExperimentSnapshot("bench/versioned", { includeHistory: true });
      expect(bounded.latestRunId).toBe(newVersionRunId);
      expect(bounded.sourceRunIds).toEqual([newVersionRunId]);
      expect(bounded.cells.map((cell) => cell.evalId)).toEqual(["beta"]);
      expect([bounded.score.earned, bounded.score.possible]).toEqual([10, 10]);
      expect(bounded.flags).toEqual({ candidateVersion: "0.23.0", variant: "with-skill" });

      const unbounded = await reader.readExperimentSnapshot("bench/versioned", {
        includeHistory: true,
        historyBoundary: "none",
      });
      expect(unbounded.sourceRunIds.toSorted()).toEqual([oldVersionRunId, newVersionRunId].toSorted());
      expect(unbounded.cells.map((cell) => cell.evalId)).toEqual(["alpha", "beta"]);
      expect([unbounded.score.earned, unbounded.score.possible]).toEqual([15, 15]);
    });
  });

  test("default historyBoundary refuses merging across model or reasoningEffort changes", async () => {
    await withInspectionReader({ cwd }, async (reader) => {
      const modelBounded = await reader.readExperimentSnapshot("bench/modeled", { includeHistory: true });
      expect(modelBounded.latestRunId).toBe(newModelRunId);
      expect(modelBounded.sourceRunIds).toEqual([newModelRunId]);
      expect(modelBounded.sourceRunIds).not.toContain(oldModelRunId);
      expect(modelBounded.cells.map((cell) => cell.evalId)).toEqual(["beta"]);

      const effortBounded = await reader.readExperimentSnapshot("bench/effort", { includeHistory: true });
      expect(effortBounded.latestRunId).toBe(newEffortRunId);
      expect(effortBounded.sourceRunIds).toEqual([newEffortRunId]);
      expect(effortBounded.sourceRunIds).not.toContain(oldEffortRunId);
      expect(effortBounded.cells.map((cell) => cell.evalId)).toEqual(["beta"]);
    });
  });

  test("same-context partial rerun merges cells and backfills missing description without clobbering newer definitionDigest or tags", async () => {
    await withInspectionReader({ cwd }, async (reader) => {
      const newerRun = await reader.readRunSnapshot(metaPartialRunId);
      const olderRun = await reader.readRunSnapshot(metaFullRunId);
      expect(newerRun.evals["alpha"]?.definitionDigest).not.toBe(olderRun.evals["alpha"]?.definitionDigest);

      const merged = await reader.readExperimentSnapshot("bench/meta-merge", { includeHistory: true });
      expect(merged.latestRunId).toBe(metaPartialRunId);
      expect(merged.sourceRunIds.toSorted()).toEqual([metaFullRunId, metaPartialRunId].toSorted());
      expect(merged.cells.map((cell) => cell.evalId)).toEqual(["alpha", "beta"]);
      expect(merged.evals["alpha"]).toEqual({
        evalId: "alpha",
        description: "Legacy alpha description",
        tags: ["current"],
        definitionDigest: newerRun.evals["alpha"]?.definitionDigest ?? null,
      });
    });
  });

  test("zero-published active run never merges older runs under default boundary, and states filter skips non-matching runs when includeHistory is true", async () => {
    await withInspectionReader({ cwd }, async (reader) => {
      const activeSnap = await reader.readRunSnapshot(activeRunId);
      expect(activeSnap.state).toBe("active");
      expect(activeSnap.model).toBeNull();

      // Latest run has context === undefined, so execution-context boundary never merges older runs.
      const latestWithHistory = await reader.readExperimentSnapshot("bench/stateful", { includeHistory: true });
      expect(latestWithHistory.latestRunId).toBe(activeRunId);
      expect(latestWithHistory.sourceRunIds).toEqual([activeRunId]);
      expect(latestWithHistory.cells.every((cell) => cell.locator === null)).toBe(true);

      // Default includeHistory: false still selects latest first, so filtering to completed rejects.
      await expect(reader.readExperimentSnapshot("bench/stateful", { states: ["completed"] })).rejects.toMatchObject({
        code: "inspection-selection-missing",
        operation: "experiment.get",
        reason: expect.stringContaining("bench/stateful"),
      });

      // With includeHistory: true and states: ["completed"], skips the active run and selects the completed run.
      const completedOnly = await reader.readExperimentSnapshot("bench/stateful", {
        includeHistory: true,
        states: ["completed"],
      });
      expect(completedOnly.latestRunId).toBe(completedRunId);
      expect(completedOnly.sourceRunIds).toEqual([completedRunId]);
      expect(completedOnly.cells.map((cell) => cell.evalId)).toEqual(["alpha", "beta"]);
      expect([completedOnly.score.earned, completedOnly.score.possible]).toEqual([15, 15]);
    });
  });
});
