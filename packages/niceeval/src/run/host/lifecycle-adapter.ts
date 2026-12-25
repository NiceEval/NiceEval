import { createHmac, generateKeySync, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { DateTime, Effect } from "effect";
import { ProjectStateDatabase } from "../../record/sqlite/project-state-database.ts";
import type { RunStorageCommandError } from "../storage/sqlite.ts";

import { archiveRuns, convergeRunArchives, removeDeletedRunArchive } from "../archive/converge.ts";
import {
  currentPublicationCutoff,
  deleteRun,
  observeRunWriterTermination,
  createRunWriterGeneration,
  readRunResource,
  recoveryWriterGeneration,
  recoverRun,
} from "../storage/index.ts";

import type { RunDeleteReceipt, RunRecoverReceipt } from "./types.ts";
import { RunDeleteError, RunRecoverError } from "./types.ts";
import { projectResultsExist } from "../../record/sqlite/project-read-store.ts";

// Only this Host can reconstruct its per-Run proof. Completed and abandoned Runs
// need no process-local entry. The set covers only outstanding SQLite commands.
const recoveryKey = generateKeySync("hmac", { length: 256 });
const activeRecoveries = new Set<string>();

/**
 * Narrow wiring seam for the Run-owned SQLite adapter. The current Record
 * runtime cannot yet delete terminal Runs or fence and recover an active
 * writer, so the public Host fails closed instead of rebranding `clean`.
 */
export interface RunLifecycleAdapter {
  readonly delete: (request: {
    readonly cwd: string;
    readonly runId: string;
  }) => Effect.Effect<RunDeleteReceipt, RunDeleteError, ProjectStateDatabase>;
  readonly recover: (request: {
    readonly cwd: string;
    readonly runId: string;
  }) => Effect.Effect<RunRecoverReceipt, RunRecoverError, ProjectStateDatabase>;
}

function storageRoot(cwd: string): string {
  return resolve(cwd, ".niceeval");
}

function databaseExists(root: string): boolean {
  return projectResultsExist(root);
}

function deleteFailure(runId: string, cause: RunDeleteError | RunStorageCommandError): RunDeleteError {
  switch (cause._tag) {
    case "RunDeleteError":
      return cause;
    case "RunStorageError": {
      const reason = cause.reason;
      switch (reason._tag) {
        case "run-not-found":
          return new RunDeleteError({
            operation: "delete",
            code: "run-not-found",
            message: `Run ${runId} was not found.`,
            cause,
          });
        case "run-delete-reference-conflict": {
          const dependencies = cause.dependencies
            .map(
              (dependency) =>
                `${dependency.dependentRunId}/${dependency.dependentSlotId ?? "regrading"} -> ${dependency.attemptLocator}`,
            )
            .join(", ");
          return new RunDeleteError({
            operation: "delete",
            code: "run-referenced",
            message: `Run ${runId} is referenced by ${cause.dependencies.length} published Attempt binding(s): ${dependencies}.`,
            cause,
          });
        }
        case "run-not-active":
          return new RunDeleteError({
            operation: "delete",
            code: "run-active",
            message: cause.message,
            cause,
          });
        case "run-archive-delete-failed":
          return new RunDeleteError({
            operation: "delete",
            code: reason._tag,
            message: cause.message,
            cause,
            archive: { path: cause.archivePath ?? "", cause: cause.archiveCause ?? "unknown" },
          });
        case "run-lease-recovery-required":
          return new RunDeleteError({ operation: "delete", code: reason._tag, message: cause.message, cause });
        case "recovery-evidence-required":
          return new RunDeleteError({
            operation: "delete",
            code: "run-owner-termination-unproven",
            message: cause.message,
            cause,
          });
        case "run-session-recovery-required":
          return new RunDeleteError({
            operation: "delete",
            code: reason._tag,
            message: `${cause.message} Wait for the Session to finish, or recover this Run after the owner stops.`,
            cause,
          });
        case "run-id-collision":
        case "run-archived":
        case "run-damaged":
        case "writer-generation-mismatch":
        case "slot-not-found":
        case "slot-already-bound":
        case "attempt-already-published":
        case "attempt-not-published":
        case "source-run-deleted":
        case "absence-coverage-invalid":
        case "run-state-mismatch":
        case "publication-cutoff-restart-required":
        case "run-storage-invalid":
          break;
        default:
          return reason satisfies never;
      }
      break;
    }
    case "SqliteRecordError":
    case "Error":
    case "Object":
    case "ThrownValue":
      break;
    default:
      return cause satisfies never;
  }
  return new RunDeleteError({
    operation: "delete",
    code: "run-delete-failed",
    message:
      cause._tag === "Object" || cause._tag === "ThrownValue" ? `Run ${runId} could not be deleted.` : cause.message,
    cause,
  });
}

function recoverFailure(runId: string, cause: RunRecoverError | RunStorageCommandError): RunRecoverError {
  switch (cause._tag) {
    case "RunRecoverError":
      return cause;
    case "RunStorageError": {
      const reason = cause.reason;
      switch (reason._tag) {
        case "run-not-found":
          return new RunRecoverError({
            operation: "recover",
            code: "run-not-found",
            message: `Run ${runId} was not found.`,
            cause,
          });
        case "run-not-active":
        case "writer-generation-mismatch":
          return new RunRecoverError({
            operation: "recover",
            code: "run-recover-failed",
            message: `Run ${runId} changed before recovery could fence its writer.`,
            cause,
          });
        case "run-damaged":
          return new RunRecoverError({
            operation: "recover",
            code: "run-damaged",
            message: `Run ${runId} cannot be closed because attachments it needs are missing.`,
            cause,
            missing: cause.missing,
          });
        case "run-id-collision":
        case "run-archived":
        case "slot-not-found":
        case "slot-already-bound":
        case "attempt-already-published":
        case "attempt-not-published":
        case "source-run-deleted":
        case "absence-coverage-invalid":
        case "run-state-mismatch":
        case "run-delete-reference-conflict":
        case "run-archive-delete-failed":
        case "run-lease-recovery-required":
        case "run-session-recovery-required":
        case "recovery-evidence-required":
        case "publication-cutoff-restart-required":
        case "run-storage-invalid":
          break;
        default:
          return reason satisfies never;
      }
      break;
    }
    case "SqliteRecordError":
    case "Error":
    case "Object":
    case "ThrownValue":
      break;
    default:
      return cause satisfies never;
  }
  return new RunRecoverError({
    operation: "recover",
    code: "run-recover-failed",
    message:
      cause._tag === "Object" || cause._tag === "ThrownValue" ? `Run ${runId} could not be recovered.` : cause.message,
    cause,
  });
}

export const sqliteRunLifecycleAdapter: RunLifecycleAdapter = Object.freeze({
  delete: ({ cwd, runId }: { readonly cwd: string; readonly runId: string }) => {
    const root = storageRoot(cwd);
    if (!databaseExists(root)) {
      return Effect.fail(
        new RunDeleteError({
          operation: "delete",
          code: "run-not-found",
          message: `Run ${runId} was not found.`,
          cause: undefined,
        }),
      );
    }
    return Effect.flatMap(DateTime.now, (now) =>
      Effect.gen(function* () {
        yield* convergeRunArchives(root);
        // Deleting an already deleted Run succeeds and changes nothing.
        yield* deleteRun(root, {
          runId,
          deletedAt: DateTime.formatIso(now),
          deadlineEpochMs: DateTime.toEpochMillis(now) + 30_000,
        });
        yield* removeDeletedRunArchive(root, runId);
        return { runId, state: "deleted" as const };
      }).pipe(Effect.mapError((cause) => deleteFailure(runId, cause))),
    );
  },
  recover: ({ cwd, runId }: { readonly cwd: string; readonly runId: string }) =>
    Effect.map(recoverAtRoot(storageRoot(cwd), runId, false), ({ state }) => {
      // Only lease recovery leaves a damaged Run unfinished; here it fails instead.
      if (state === "active" || state === "recovering") throw new Error(`Run ${runId} stayed ${state} after recovery.`);
      return { runId, state };
    }),
});

// Lease recovery reuses the Run-owned actor and keeps its ProjectDatabase
// worker available for the subsequent after and lease-set transactions.
export function recoverRunForLeaseSet(root: string, runId: string) {
  return recoverAtRoot(root, runId, true);
}

function recoverAtRoot(root: string, runId: string, leaseRecovery: boolean) {
  if (!databaseExists(root)) {
    return Effect.fail(
      new RunRecoverError({
        operation: "recover",
        code: "run-not-found",
        message: `Run ${runId} was not found.`,
        cause: undefined,
      }),
    );
  }
  return Effect.flatMap(DateTime.now, (now) =>
    Effect.gen(function* () {
      yield* convergeRunArchives(root);
      const cutoff = yield* currentPublicationCutoff(root);
      const run = yield* readRunResource(root, runId, cutoff);
      if (run === undefined) {
        return yield* Effect.fail(
          new RunRecoverError({
            operation: "recover",
            code: "run-not-found",
            message: `Run ${runId} was not found.`,
            cause: undefined,
          }),
        );
      }
      if (run.state !== "active" && run.state !== "recovering") {
        if (leaseRecovery) return { runId, state: run.state };
        // A Run rebuilt from its archive never had a writer here, so nothing can be left over.
        const repaired =
          run.writerGeneration === undefined
            ? undefined
            : yield* recoverRun(root, {
                mode: "terminal",
                runId,
                expectedState: run.state,
                expectedWriterGeneration: run.writerGeneration,
                recoveryWriterGeneration: createRunWriterGeneration(`recovery-v1:${randomUUID()}`),
                completedAt: DateTime.formatIso(now),
                deadlineEpochMs: DateTime.toEpochMillis(now) + 30_000,
              });
        if (repaired === undefined)
          return yield* Effect.fail(
            new RunRecoverError({
              operation: "recover",
              code: "run-terminal",
              message: `Run ${runId} is already ${run.state} and has no abandoned recovery work.`,
              cause: undefined,
            }),
          );
        yield* (yield* ProjectStateDatabase).closeInvocationPortable(root);
        return { runId, state: repaired.state };
      }
      const observation = observeRunWriterTermination(run.writerGeneration);
      const actorProof = createHmac("sha256", recoveryKey)
        .update(JSON.stringify([root, runId]))
        .digest("hex");
      const generation = recoveryWriterGeneration(actorProof);
      const resuming = run.state === "recovering" && run.writerGeneration === generation;
      if ((observation.state === "active" && !resuming) || activeRecoveries.has(actorProof)) {
        return yield* Effect.fail(
          new RunRecoverError({
            operation: "recover",
            code: "run-owner-active",
            message: `Run ${runId} still has a live writer; recovery is refused.`,
            cause: undefined,
          }),
        );
      }
      if (observation.state === "unproven") {
        return yield* Effect.fail(
          new RunRecoverError({
            operation: "recover",
            code: "run-owner-termination-unproven",
            message: `Run ${runId} recovery requires verified owner-termination evidence.`,
            cause: undefined,
          }),
        );
      }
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
      const mutation = recoverRun(root, {
        ...intent,
        runId,
        expectedWriterGeneration: run.writerGeneration,
        recoveryWriterGeneration: generation,
        completedAt: DateTime.formatIso(now),
        deadlineEpochMs: DateTime.toEpochMillis(now) + 30_000,
        settleDamagedState: leaseRecovery,
      });
      activeRecoveries.add(actorProof);
      const closed = yield* mutation.pipe(
        Effect.ensuring(Effect.sync(() => activeRecoveries.delete(actorProof))),
        Effect.uninterruptible,
      );
      if (closed !== undefined) yield* archiveRuns(root, [runId]);
      if (!leaseRecovery) yield* (yield* ProjectStateDatabase).closeInvocationPortable(root);
      return { runId, state: closed?.state ?? run.state };
    }).pipe(Effect.mapError((cause) => recoverFailure(runId, cause))),
  );
}
