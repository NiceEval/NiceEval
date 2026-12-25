import { Data } from "effect";
import type { MissingAttachment } from "../../record/sqlite/closure.ts";
import type { RunReferenceDependency } from "./types.ts";

export const RUN_STORAGE_ERROR_CODES = [
  "run-id-collision",
  "run-not-found",
  "run-not-active",
  "run-archived",
  "run-damaged",
  "writer-generation-mismatch",
  "slot-not-found",
  "slot-already-bound",
  "attempt-already-published",
  "attempt-not-published",
  "source-run-deleted",
  "absence-coverage-invalid",
  "run-state-mismatch",
  "run-delete-reference-conflict",
  "run-archive-delete-failed",
  "run-lease-recovery-required",
  "run-session-recovery-required",
  "recovery-evidence-required",
  "publication-cutoff-restart-required",
  "run-storage-invalid",
] as const;

export type RunStorageErrorCode = (typeof RUN_STORAGE_ERROR_CODES)[number];

export type RunStorageFailure = {
  readonly [Code in RunStorageErrorCode]: { readonly _tag: Code };
}[RunStorageErrorCode];

export interface ArchivedRunOrigin {
  readonly runId: string;
  readonly niceevalVersion: string;
}

export interface RunStorageErrorFacts {
  readonly dependencies?: readonly RunReferenceDependency[];
  readonly missing?: readonly MissingAttachment[];
  readonly archivedRuns?: readonly ArchivedRunOrigin[];
  readonly archivePath?: string | undefined;
  readonly archiveCause?: string | undefined;
}

export class RunStorageError extends Data.TaggedError("RunStorageError")<{
  readonly reason: RunStorageFailure;
}> {
  readonly name = "RunStorageError";

  readonly code: RunStorageErrorCode;
  /** Only for `run-delete-reference-conflict`. */
  readonly dependencies: readonly RunReferenceDependency[];
  /** Only for `run-damaged`. */
  readonly missing: readonly MissingAttachment[];
  /** Only for `run-archived`: every selected Run without full evidence, and the version that has it. */
  readonly archivedRuns: readonly ArchivedRunOrigin[];
  /** Only for `run-archive-delete-failed`. */
  readonly archivePath: string | undefined;
  readonly archiveCause: string | undefined;
  /** The storage command that failed. The worker client sets it when the error arrives. */
  operation: string | undefined = undefined;
  constructor(code: RunStorageErrorCode, message: string, facts: RunStorageErrorFacts = {}) {
    super({ reason: { _tag: code } });
    this.code = code;
    this.message = message;
    this.dependencies = facts.dependencies ?? [];
    this.missing = facts.missing ?? [];
    this.archivedRuns = facts.archivedRuns ?? [];
    this.archivePath = facts.archivePath;
    this.archiveCause = facts.archiveCause;
  }
}
