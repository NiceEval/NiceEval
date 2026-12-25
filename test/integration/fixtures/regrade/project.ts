// `exp --regrade` is not available yet, so regraded Runs are written through the storage contract it will use.
// The Assertions come from a donor Run of the same Evals whose Adapter flag selects other criteria.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const packageRoot = new URL("../../../../packages/niceeval/", import.meta.url);
const require = createRequire(new URL("package.json", packageRoot));
const { Effect, Result, Schema } = require("effect") as typeof import("effect");
const { makeRecordRoot, NodeRecordLive } =
  require("./src/record/index.ts") as typeof import("../../../../packages/niceeval/src/record/index.ts");
const { recordHost } =
  require("./src/record/host/sqlite-host.ts") as typeof import("../../../../packages/niceeval/src/record/host/sqlite-host.ts");
const { NiceEvalRecordAttachments } =
  require("./src/record/family/current.ts") as typeof import("../../../../packages/niceeval/src/record/family/current.ts");
const { ExperimentIdSchema, RunIdSchema } =
  require("./src/record/codec/identifiers.ts") as typeof import("../../../../packages/niceeval/src/record/codec/identifiers.ts");
const storage =
  require("./src/run/storage/sqlite.ts") as typeof import("../../../../packages/niceeval/src/run/storage/sqlite.ts");
const { createRunWriterGeneration } =
  require("./src/run/storage/owner-identity.ts") as typeof import("../../../../packages/niceeval/src/run/storage/owner-identity.ts");
const { openInspectionSource, operationalInspectionSource } =
  require("./src/inspection/source.ts") as typeof import("../../../../packages/niceeval/src/inspection/source.ts");
const facts =
  require("./src/inspection/facts.ts") as typeof import("../../../../packages/niceeval/src/inspection/facts.ts");

/**
 * `before` refuses the refund; `after` accepts it, drops one unlabelled check and adds another.
 * With `judgeUrl`, `before` also asks an OpenRouter Judge at that address about the greeting.
 */
export async function createRegradeProject(judgeUrl?: string): Promise<string> {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "niceeval-regrade-"));
  await Promise.all(["evals/billing", "experiments"].map((dir) => mkdir(join(cwd, dir), { recursive: true })));
  const experiment = (criteria: string) => `
    import { defineExperiment } from "niceeval";
    import adapter from "../adapter.ts";
    export default defineExperiment({ adapter, evals: ["billing/refund", "greeting"], attempts: 1, flags: { criteria: "${criteria}" } });`;
  await Promise.all([
    writeFile(join(cwd, "package.json"), '{"name":"regrade-fixture","private":true,"type":"module"}'),
    writeFile(join(cwd, "niceeval.config.ts"), judgeUrl === undefined ? "export default { maxConcurrency: 1, maxRetries: 0 };\n" : `
      import { OpenRouterProvider } from "niceeval/judge";
      export default { maxConcurrency: 1, maxRetries: 0,
        judgeProvider: OpenRouterProvider({ model: "judge/model", apiKey: "fixture", baseUrl: ${JSON.stringify(judgeUrl)} }) };`),
    writeFile(join(cwd, "adapter.ts"), `
      import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
      export default defineAgent({ name: "direct", evidenceCoverage: completeEvidenceCoverage,
        send: async () => ({ status: "completed", events: [], usage: { inputTokens: 11, outputTokens: 7, costUSD: 0.25 } }) });`),
    writeFile(join(cwd, "evals", "billing", "refund.eval.ts"), `
      import { defineEval } from "niceeval";
      import { atLeast, equals, includes } from "niceeval/expect";
      export default defineEval({ test(t) {
        const after = t.flags.criteria === "after";
        t.check(12.5, after ? equals(12.5) : equals(12)).gate().label("Refund amount is correct");
        t.check("Refunded", includes("Refund")).gate().label("Reply names the refund");
        t.check(3, atLeast(after ? 2 : 1)).gate();
        if (after) t.check("EUR", equals("EUR")).gate().label("Currency is named");
      } });`),
    writeFile(join(cwd, "evals", "greeting.eval.ts"), `
      import { defineEval } from "niceeval";
      import { defineGrade, equals } from "niceeval/expect";
      export default defineEval({ async test(t) {
        await t.send("hi");
        t.check("hi", equals("hi")).gate().label("Greets");
        ${judgeUrl === undefined ? "" : `if (t.flags.criteria === "before") t.check("hi", defineGrade({
          rubric: "Score the greeting.",
          anchors: [{ measurement: 0, description: "Rude" }, { measurement: 1, description: "Polite" }],
        }));`}
      } });`),
    writeFile(join(cwd, "experiments", "base.ts"), experiment("before")),
    writeFile(join(cwd, "experiments", "donor.ts"), experiment("after")),
  ]);
  return cwd;
}

/** One Judge call that the provider charged for. */
const judgeLedger = (costUSD: number) => ({
  collection: { state: "complete" as const, limitations: [] },
  calls: [{
    callId: "judge:0:1:1", entryIndex: 0, entryId: `ae_${"0".repeat(20)}`, logicalOrdinal: 1, transmissionOrdinal: 1,
    operation: "score" as const, requestModel: "judge/model", transportProvider: "openrouter" as const,
    provider: null, model: null, status: "succeeded" as const, httpStatus: 200,
    inputTokens: null, inputTotalTokens: 100, outputTokens: 10, cacheReadTokens: null, cacheWriteTokens: null,
    cost: { amount: String(costUSD), currency: "USD", source: { kind: "reported" as const, id: "openrouter.usage.cost" } },
    receipt: {
      state: "available" as const, reason: null, responseDigest: `sha256:${"0".repeat(64)}`,
      fields: [
        { path: "usage.completion_tokens" as const, value: 10 },
        { path: "usage.cost" as const, value: costUSD },
        { path: "usage.prompt_tokens" as const, value: 100 },
      ],
    },
  }],
  priceReceipts: [],
}) as never;

/**
 * Publishes a finished Run that grades every Attempt of `sourceRunId` again with the Assertions of `donorRunId`.
 * With `open`, the Run stays active after its last result. `carriedFrom` instead publishes a Run that reuses the results of an earlier regraded Run.
 * `judgeCost` is what the Judge of the greeting Eval charged. `positions` publishes a Run of one Eval whose nth Attempt reuses the result that the nth named Run has for it.
 */
export function publishRegradedRun(
  cwd: string,
  input:
    | { readonly sourceRunId: string; readonly donorRunId: string; readonly cause?: "replayed" | "judge-only"; readonly open?: boolean; readonly judgeCost?: number }
    | { readonly carriedFrom: string }
    | { readonly positions: readonly string[]; readonly evalId: string },
): Promise<string> {
  const rootPath = join(cwd, ".niceeval");
  const runId = randomUUID();
  const digest = createHash("sha256").update("criteria after").digest("hex");
  const at = new Date().toISOString();
  return Effect.runPromise(
    Effect.gen(function* () {
      const root = Result.getOrThrow(makeRecordRoot(rootPath));
      const writerGeneration = createRunWriterGeneration("regrade-fixture");
      const fence = () => ({ runId, writerGeneration, deadlineEpochMs: Date.now() + 30_000 });
      const source = yield* openInspectionSource(operationalInspectionSource(cwd));
      const load = (id: string) => facts.loadInspectionRunResource(source, id)!;
      const sourceRunId = "positions" in input ? input.positions[0]! : "carriedFrom" in input ? input.carriedFrom : input.sourceRunId;
      const origin = load(sourceRunId);
      const run = origin.published!.run;
      const positions = "positions" in input
        ? input.positions.map((id, attemptOrdinal) => {
            const from = load(id);
            const slot = from.published!.run.expectedSlots.find(({ evalId }) => evalId === input.evalId)!;
            return { from, slot, attemptOrdinal, slotId: `position-${attemptOrdinal}-${runId}` };
          })
        : run.expectedSlots.map((slot, index) => ({
            from: origin, slot, attemptOrdinal: slot.attemptOrdinal, slotId: `position-${index}-${runId}`,
          }));
      yield* storage.createRun(rootPath, {
        ...fence(),
        invocationId: `regrade-${runId}`,
        experimentId: Schema.decodeUnknownSync(ExperimentIdSchema)(run.experimentId),
        startedAt: at,
        context: run.context,
        plannedAttempts: positions.map(({ slot, slotId, attemptOrdinal }) => ({
          slotId,
          evalId: slot.evalId,
          attemptOrdinal,
          executionIdentityDigest: slot.executionIdentityDigest,
          gradingIdentityDigest: digest,
        })),
      });
      const writer = yield* recordHost.openRunWriter({
        root, runId: Schema.decodeUnknownSync(RunIdSchema)(runId), writerGeneration,
      });
      for (const { from, slot, slotId } of positions) {
        const member = from.members.find((candidate) => candidate.slotId === slot.slotId)!;
        const base = facts.resolveInspectionResourceMemberAttempt(from, member)!;
        const { attemptId, originRunId } = base.attempt;
        const { gradingId: baseGradingId } = base.grading.document;
        if (!("sourceRunId" in input)) {
          yield* storage.bindReference(rootPath, {
            ...fence(), slotId, action: "carried",
            reference: { originRunId, attemptId, gradingRunId: base.grading.document.runId, gradingId: baseGradingId },
          });
          continue;
        }
        const donor = load(input.donorRunId);
        const donorSlot = donor.published!.run.expectedSlots.find(({ evalId }) => evalId === slot.evalId)!;
        const donated = facts.readInspectionAssertions(
          facts.resolveInspectionResourceMemberAttempt(donor, donor.members.find(({ slotId }) => slotId === donorSlot.slotId)!)!,
        );
        if (donated.state !== "available") throw new Error("The donor Attempt has no Assertions");
        const grading = yield* writer.createRegrade({
          attemptId, baseGradingId, cause: input.cause ?? "replayed", gradingIdentityDigest: digest,
        });
        // Source sites point into the donor Run, which this Run must not depend on.
        const bytesOf = (content: { readonly contentId: string; readonly chunkCount: number }) => {
          const chunks: Uint8Array[] = [];
          while (chunks.length < content.chunkCount)
            chunks.push(...source.readContentPage(content.contentId, chunks.length - 1, 8).chunks.map(({ bytes }) => bytes));
          return Buffer.concat(chunks);
        };
        yield* grading.records.write(NiceEvalRecordAttachments.assertions, (build) => {
          const copy = (value: unknown): unknown => {
            if (typeof value !== "object" || value === null) return value;
            const content = donated.contents.get(value);
            if (content !== undefined) return build.content.bytes(bytesOf(content));
            return Array.isArray(value)
              ? value.map(copy)
              : Object.fromEntries(Object.entries(value).map(([key, child]) => [key, copy(child)]));
          };
          return copy({ ...donated.value, sourceSites: [] }) as typeof donated.value;
        });
        if (input.judgeCost !== undefined && slot.evalId === "greeting")
          yield* grading.records.write(NiceEvalRecordAttachments.judgeUsage, () => judgeLedger(input.judgeCost!));
        const { closureDigest } = yield* grading.complete();
        yield* storage.publishRegrade(rootPath, {
          ...fence(), slotId, originRunId, attemptId, gradingId: grading.gradingId, gradingClosureDigest: closureDigest,
        });
      }
      if ("open" in input && input.open === true) return runId;
      yield* storage.closeRun(rootPath, { ...fence(), state: "completed", completedAt: new Date().toISOString(), absences: [] });
      return runId;
    }).pipe(Effect.scoped, Effect.provide(NodeRecordLive)) as import("effect").Effect.Effect<string, unknown>,
  );
}
