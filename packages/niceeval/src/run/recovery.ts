// @concord-file
// @concord-implements docs/feature/run/architecture/lifecycle.md#崩溃与-recovery
import { createHmac, generateKeySync } from "node:crypto";
import { Data, DateTime, Effect } from "effect";
import {
  observeRunWriterTermination,
  recoverRun,
  recoveryWriterGeneration,
  type ReadableRunResource,
} from "./storage/index.ts";

// Only this process can reconstruct its per-Run proof. Completed and abandoned Runs
// need no process-local entry. The set covers only outstanding SQLite commands.
const recoveryKey = generateKeySync("hmac", { length: 256 });
const activeRecoveries = new Set<string>();

/** An unfinished Run that may not be recovered: its owner still runs, or nothing proves that it stopped. */
export class RunOwnerNotStopped extends Data.TaggedError("RunOwnerNotStopped")<{
  readonly runId: string;
  readonly owner: "active" | "unproven" | "possible-clone";
}> {}

export type UnfinishedRun = Extract<ReadableRunResource, { readonly state: "active" | "recovering" }>;

/**
 * Closes one unfinished Run as `interrupted`, and only when its owner is proven to have stopped. Undefined when a
 * damaged Run was left as it is, which only `settleDamagedState` allows.
 */
export const closeAbandonedRun = Effect.fnUntraced(function* (
  recordStorageRoot: string,
  run: UnfinishedRun,
  options: {
    readonly settleDamagedState: boolean;
    readonly deadlineEpochMs?: number;
    /** Nobody asked for this recovery, so a machine that can be a clone of the owner's is not proof enough. */
    readonly automatic?: boolean;
  },
) {
  const { runId } = run;
  const now = yield* DateTime.now;
  const observation = observeRunWriterTermination(run.writerGeneration);
  const actorProof = createHmac("sha256", recoveryKey)
    .update(JSON.stringify([recordStorageRoot, runId]))
    .digest("hex");
  const generation = recoveryWriterGeneration(actorProof);
  const resuming = run.state === "recovering" && run.writerGeneration === generation;
  if ((observation.state === "active" && !resuming) || activeRecoveries.has(actorProof))
    return yield* new RunOwnerNotStopped({ runId, owner: "active" });
  if (observation.state === "unproven") return yield* new RunOwnerNotStopped({ runId, owner: "unproven" });
  if (options.automatic === true && observation.state === "terminated" && observation.possibleClone)
    return yield* new RunOwnerNotStopped({ runId, owner: "possible-clone" });
  const intent =
    observation.state === "active"
      ? { mode: "resume" as const, actorProof }
      : {
          mode: "active" as const,
          evidence: {
            kind: observation.evidenceKind,
            identity: observation.evidenceIdentity,
            observedAt: DateTime.formatIso(now),
          },
        };
  const mutation = recoverRun(recordStorageRoot, {
    ...intent,
    runId,
    expectedWriterGeneration: run.writerGeneration,
    recoveryWriterGeneration: generation,
    completedAt: DateTime.formatIso(now),
    deadlineEpochMs: options.deadlineEpochMs ?? DateTime.toEpochMillis(now) + 30_000,
    settleDamagedState: options.settleDamagedState,
  });
  activeRecoveries.add(actorProof);
  return yield* mutation.pipe(
    Effect.ensuring(Effect.sync(() => activeRecoveries.delete(actorProof))),
    Effect.uninterruptible,
  );
});
