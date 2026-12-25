import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { expect } from "vitest";

const packageRoot = new URL("../../../../packages/niceeval/", import.meta.url);
const require = createRequire(new URL("package.json", packageRoot));
const { Effect, Result, Schema } = require("effect") as typeof import("effect");
const { makeRecordHost, makeRecordRoot } =
  require("./src/record/index.ts") as typeof import("../../../../packages/niceeval/src/record/index.ts");
const { AttemptIdSchema, ExperimentIdSchema, GradingIdSchema, RunIdSchema, SlotIdSchema } =
  require("./src/record/codec/identifiers.ts") as typeof import("../../../../packages/niceeval/src/record/codec/identifiers.ts");
// No public command stops between two storage steps, so the sequences drive the storage contract directly.
const storage =
  require("./src/run/storage/sqlite.ts") as typeof import("../../../../packages/niceeval/src/run/storage/sqlite.ts");
const { observeRunWriterTermination } =
  require("./src/run/storage/owner-identity.ts") as typeof import("../../../../packages/niceeval/src/run/storage/owner-identity.ts");

export const RUNS = ["run-a", "run-b", "run-c"];
const EVALS = ["first", "second"];
const DIGEST = "0".repeat(64);
export const AT = new Date(1_000).toISOString();
const host = makeRecordHost({ records: [] });
const experimentId = Schema.decodeUnknownSync(ExperimentIdSchema)("model");
export const slotsOf = (runId: string) => EVALS.map((evalId) => ({ slotId: `${runId}-${evalId}`, evalId }));

export const command = fc.record({
  kind: fc.constantFrom(
    ...(["create", "execute", "regrade", "delete"] as const),
    ...(["create", "execute", "regrade", "delete"] as const),
    ...(["abandon-execution", "abandon-regrade", "carry", "close", "recover"] as const),
  ),
  run: fc.constantFrom(...RUNS),
  position: fc.nat(EVALS.length - 1),
  source: fc.nat(20),
  /** An abandoned result stops either while it is being written or after it was sealed. */
  sealed: fc.boolean(),
});
export type Command = typeof command extends import("fast-check").Arbitrary<infer Value> ? Value : never;

interface Binding {
  readonly action: "executed" | "regraded" | "carried";
  readonly originRunId: string;
  readonly attemptId: string;
  readonly gradingRunId: string;
  readonly gradingId: string;
}
interface ModelRun {
  state: "active" | "completed" | "interrupted";
  readonly bindings: Map<string, Binding>;
  /** Results written but never published. A regrade names the Run whose Attempt it was grading. */
  abandoned: { readonly regradedRunId?: string }[];
}

// Recovery only accepts a writer whose process has exited.
const identity = fileURLToPath(new URL("src/run/storage/owner-identity.ts", packageRoot));
export const deadWriter = execFileSync(process.execPath, [
  "--input-type=module", "-e",
  `import { createRunWriterGeneration } from ${JSON.stringify(identity)}; process.stdout.write(createRunWriterGeneration("model"));`,
], { encoding: "utf8" });

export const codeOf = (result: import("effect").Result.Result<unknown, unknown>) =>
  Result.isFailure(result) ? (result.failure as { readonly code?: string }).code : "succeeded";

export function makeSequence(rootPath: string) {
  const root = Result.getOrThrow(makeRecordRoot(rootPath));
  const runs = new Map<string, ModelRun>();
  const deleted = new Set<string>();
  const fence = (runId: string) => ({ runId, writerGeneration: deadWriter, deadlineEpochMs: Date.now() + 30_000 });
  const openWriter = (runId: string) =>
    host.openRunWriter({ root, runId: Schema.decodeUnknownSync(RunIdSchema)(runId), writerGeneration: deadWriter });

  const create = Effect.fn(function* (runId: string) {
    const created = yield* Effect.result(storage.createRun(rootPath, {
      ...fence(runId),
      invocationId: `invocation-${runId}`,
      experimentId: "model",
      startedAt: AT,
      context: { experimentId, execution: { adapter: null, model: null, reasoningEffort: null, flags: {} }, labels: {} },
      plannedAttempts: slotsOf(runId).map((slot) => ({
        ...slot, attemptOrdinal: 0, executionIdentityDigest: DIGEST, gradingIdentityDigest: DIGEST,
      })),
    }));
    expect(codeOf(created)).toBe(deleted.has(runId) ? "run-id-collision" : "succeeded");
    if (Result.isSuccess(created)) runs.set(runId, { state: "active", bindings: new Map(), abandoned: [] });
  });

  const execute = Effect.fn(function* (
    runId: string, slotId: string,
    { abandon, gradingIdentityDigest = DIGEST }: { abandon?: "writing" | "sealed"; gradingIdentityDigest?: string } = {},
  ) {
    const run = runs.get(runId)!;
    const attempt = yield* (yield* openWriter(runId)).createAttempt({
      slotId: Schema.decodeUnknownSync(SlotIdSchema)(slotId),
    });
    const grading = yield* attempt.createGrading({ gradingIdentityDigest });
    if (abandon !== undefined) run.abandoned.push({});
    if (abandon === "writing") return;
    const attemptClosure = yield* attempt.complete({ outcome: "completed" });
    const gradingClosure = yield* grading.complete();
    if (abandon === "sealed") return;
    yield* storage.publishExecution(rootPath, {
      ...fence(runId),
      slotId,
      attemptId: attempt.attemptId,
      attemptClosureDigest: attemptClosure.closureDigest,
      gradingId: grading.gradingId,
      gradingClosureDigest: gradingClosure.closureDigest,
    });
    run.bindings.set(slotId, {
      action: "executed",
      originRunId: runId,
      attemptId: attempt.attemptId,
      gradingRunId: runId,
      gradingId: grading.gradingId,
    });
  });

  const regrade = Effect.fn(function* (
    runId: string, run: ModelRun, slotId: string, source: Binding, abandon?: "writing" | "sealed",
  ) {
    const { originRunId, attemptId } = source;
    const grading = yield* (yield* openWriter(runId)).createRegrade({
      attemptId: Schema.decodeUnknownSync(AttemptIdSchema)(attemptId),
      baseGradingId: Schema.decodeUnknownSync(GradingIdSchema)(source.gradingId),
      cause: "replayed",
      gradingIdentityDigest: DIGEST,
    });
    if (abandon !== undefined) run.abandoned.push({ regradedRunId: originRunId });
    if (abandon === "writing") return;
    const { closureDigest } = yield* grading.complete();
    if (abandon === "sealed") return;
    const { gradingId } = grading;
    yield* storage.publishRegrade(rootPath, {
      ...fence(runId), slotId, originRunId, attemptId, gradingId, gradingClosureDigest: closureDigest,
    });
    run.bindings.set(slotId, { action: "regraded", originRunId, attemptId, gradingRunId: runId, gradingId });
  });

  const close = Effect.fn(function* (runId: string, run: ModelRun) {
    const closed = yield* Effect.result(storage.closeRun(rootPath, {
      ...fence(runId),
      state: "completed",
      completedAt: AT,
      absences: slotsOf(runId).filter(({ slotId }) => !run.bindings.has(slotId))
        .map(({ slotId }) => ({ slotId, reason: "interrupted-before-publication" as const })),
    }));
    expect(codeOf(closed)).toBe(run.abandoned.length > 0 ? "record-seal-incomplete" : "succeeded");
    if (Result.isSuccess(closed)) run.state = "completed";
  });

  const recover = Effect.fn(function* (runId: string, run: ModelRun) {
    const observation = observeRunWriterTermination(deadWriter);
    if (observation.state !== "terminated") throw new Error("Expected an exited writer process");
    yield* storage.recoverRun(rootPath, {
      runId,
      mode: "active",
      expectedWriterGeneration: deadWriter,
      recoveryWriterGeneration: storage.recoveryWriterGeneration(`proof-${runId}`),
      evidence: { kind: observation.evidenceKind, identity: observation.evidenceIdentity, observedAt: AT },
      completedAt: AT,
      deadlineEpochMs: Date.now() + 30_000,
    });
    run.state = "interrupted";
    run.abandoned = [];
  });

  /** Returns true when rows left the store. */
  const remove = Effect.fn(function* (runId: string) {
    const result = yield* Effect.result(
      storage.deleteRun(rootPath, { runId, deletedAt: AT, deadlineEpochMs: Date.now() + 30_000 }),
    );
    const run = runs.get(runId);
    const dependents = [...runs].filter(([id, other]) => id !== runId && (
      other.abandoned.some(({ regradedRunId }) => regradedRunId === runId) ||
      [...other.bindings.values()].some((bound) => bound.originRunId === runId || bound.gradingRunId === runId)
    )).map(([id]) => id);
    if (run === undefined) {
      expect(codeOf(result)).toBe(deleted.has(runId) ? "succeeded" : "run-not-found");
      return false;
    }
    if (run.state === "active") {
      expect(codeOf(result)).toBe("run-not-active");
      return false;
    }
    if (dependents.length > 0) {
      expect(codeOf(result)).toBe("run-delete-reference-conflict");
      expect(result).toMatchObject({
        failure: { dependencies: expect.arrayContaining(dependents.map((id) => expect.objectContaining({ dependentRunId: id }))) },
      });
      return false;
    }
    expect(codeOf(result)).toBe("succeeded");
    runs.delete(runId);
    deleted.add(runId);
    return true;
  });

  const apply = Effect.fn(function* ({ kind, run: runId, position, source: pick, sealed }: Command) {
    if (kind === "delete") return yield* remove(runId);
    const run = runs.get(runId);
    if (kind === "create") {
      if (run === undefined) yield* create(runId);
      return false;
    }
    if (run?.state !== "active") return false;
    if (kind === "close") yield* close(runId, run);
    else if (kind === "recover") yield* recover(runId, run);
    else {
      const { slotId } = slotsOf(runId)[position]!;
      if (run.bindings.has(slotId)) return false;
      const abandon = sealed ? "sealed" : "writing";
      if (kind === "execute" || kind === "abandon-execution") {
        yield* execute(runId, slotId, kind === "execute" ? {} : { abandon });
        return false;
      }
      const sources = [...runs].flatMap(([id, other]) => (id === runId ? [] : [...other.bindings.values()]))
        .filter((bound) => bound.originRunId !== runId && bound.gradingRunId !== runId);
      if (sources.length === 0) return false;
      const source = sources[pick % sources.length]!;
      if (kind === "carry") {
        const { action: _action, ...reference } = source;
        yield* storage.bindReference(rootPath, { ...fence(runId), slotId, action: "carried", reference });
        run.bindings.set(slotId, { ...reference, action: "carried" });
      } else yield* regrade(runId, run, slotId, source, kind === "regrade" ? undefined : abandon);
    }
    return false;
  });

  return { runs, apply, execute };
}
