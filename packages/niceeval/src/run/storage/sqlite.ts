// @concord-file
// @concord-implements docs/feature/run/architecture/README.md
// @concord-implements docs/feature/run/architecture/lifecycle.md
// @concord-implements docs/feature/inspection/architecture.md#run-inspection-insight

import { createHash } from "node:crypto";
import { Effect } from "effect";
import { encodeRunContext } from "../../record/model/run-context.ts";
import {
  recordStatement,
  reopenProjectDatabaseOnConnection,
  type RecordDatabase,
} from "../../record/sqlite/database.ts";
import { recoverRunCaseLocksOnConnection } from "../../record/sqlite/case-repository.ts";
import { exactProcessState } from "../../coordination/platform/node-process-identity.ts";
import {
  readInvocationOnConnection,
  recoverFinishedInvocationOnConnection,
} from "../../record/sqlite/coordination-repository.ts";
import {
  missingAttachments,
  requireSealableRun,
  runSealDigest,
  type MissingAttachment,
} from "../../record/sqlite/closure.ts";
import { ProjectStateDatabase } from "../../record/sqlite/project-state-database.ts";
import { SqliteRecordError, sqliteError } from "../../record/sqlite/errors.ts";
import { integer, oneOf, optionalText, text, type Row } from "../../record/sqlite/rows.ts";
import {
  finishRunStateRecovery,
  readRunSandboxState,
  requireRunStateTerminal,
  writeAttemptState,
} from "../../record/sqlite/state-repository.ts";
import { normalizeExternalCause, type ExternalCause } from "../../shared/external-cause.ts";
import { withImmediateTransaction } from "../../record/sqlite/transaction.ts";
import {
  placeRunArchive,
  projectArchiveRoot,
  RunArchiveFileError,
  withdrawRunArchive,
  type WithdrawnRunArchive,
} from "../archive/index.ts";
import { currentRevision, insertActiveRun, nextRevision } from "./active-run.ts";
import { RunStorageError } from "./errors.ts";
import { createRunWriterGeneration, observeRunWriterTermination } from "./owner-identity.ts";
import {
  RUN_ABSENCE_REASONS,
  RUN_TERMINAL_STATES,
  type BindReferenceInput,
  type CloseRunInput,
  type CreateRunInput,
  type CreateRunRows,
  type DeleteRunInput,
  type DeleteRunReceipt,
  type PlannedAttempt,
  type PublicationCutoff,
  type PublicationReceipt,
  type PublishExecutionInput,
  type PublishRegradeInput,
  type ReadableRunResource,
  type RecoverRunInput,
  type RecoverRunReceipt,
  type RunAbsenceReason,
  type RunMutationReceipt,
  type RunReferenceDependency,
  type RunResourcePage,
  type RunSlotPublication,
  type RunState,
  type RunTerminalState,
} from "./types.ts";

const BINDING_ACTIONS = ["executed", "regraded", "carried", "accepted"] as const;

function invalid(message: string): RunStorageError {
  return new RunStorageError("run-storage-invalid", message);
}

function requireIdentity(value: string, field: string): void {
  if (value.length === 0 || value.length > 1_024 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw invalid(`${field} is not a bounded domain identity`);
  }
}

function requireIsoInstant(value: string, field: string): void {
  requireIdentity(value, field);
  if (!Number.isFinite(Date.parse(value))) throw invalid(`${field} is not an ISO instant`);
}

function requireDigest(value: string, field: string): void {
  if (!/^[a-f0-9]{64}$/u.test(value)) throw invalid(`${field} is not a lowercase SHA-256 digest`);
}

function requireTerminalState(value: string): asserts value is RunTerminalState {
  if (!(RUN_TERMINAL_STATES as readonly string[]).includes(value)) throw invalid(`Run state ${value} is not terminal`);
}

function requireAbsenceReason(value: string): asserts value is RunAbsenceReason {
  if (!(RUN_ABSENCE_REASONS as readonly string[]).includes(value))
    throw invalid(`Run absence reason ${value} is invalid`);
}

function metadataGeneration(connection: RecordDatabase): string {
  const row = recordStatement(
    connection,
    "SELECT storage_generation FROM ne19_record_metadata WHERE singleton=1",
  ).get();
  if (row === undefined) throw invalid("ProjectDatabase storage generation is missing");
  return text(row, "storage_generation");
}

function cutoffAt(connection: RecordDatabase, revision: number): PublicationCutoff {
  return { storeGeneration: metadataGeneration(connection), revision };
}

function requireCutoff(connection: RecordDatabase, requested?: PublicationCutoff): PublicationCutoff {
  const latest = cutoffAt(connection, currentRevision(connection));
  if (requested === undefined) return latest;
  if (
    requested.storeGeneration !== latest.storeGeneration ||
    requested.revision < 0 ||
    !Number.isSafeInteger(requested.revision) ||
    requested.revision > latest.revision
  ) {
    throw new RunStorageError(
      "publication-cutoff-restart-required",
      "PublicationCutoff cannot be continued in the current store generation",
    );
  }
  // Deleted rows cannot be read back, so an earlier cutoff has no complete answer.
  if (
    recordStatement(connection, "SELECT 1 FROM ne19_run_tombstones WHERE deletion_revision>? LIMIT 1").get(
      requested.revision,
    ) !== undefined
  )
    throw new RunStorageError("publication-cutoff-restart-required", "A Run was deleted after this PublicationCutoff");
  return requested;
}

interface RunHeader {
  readonly runId: string;
  readonly invocationId: string;
  readonly writerGeneration: string | undefined;
  readonly terminalState: RunTerminalState | undefined;
}

function runHeader(connection: RecordDatabase, runId: string): RunHeader | undefined {
  const row = recordStatement(
    connection,
    "SELECT run_id,invocation_id,writer_generation,terminal_state FROM ne19_runs WHERE run_id=?",
  ).get(runId);
  if (row === undefined) return undefined;
  const terminalState = optionalText(row, "terminal_state");
  if (terminalState !== undefined) requireTerminalState(terminalState);
  return {
    runId: text(row, "run_id"),
    invocationId: text(row, "invocation_id"),
    writerGeneration: optionalText(row, "writer_generation"),
    terminalState,
  };
}

function requireOpenBarrier(connection: RecordDatabase): void {
  const barrier = recordStatement(connection, "SELECT barrier_state FROM ne19_record_metadata WHERE singleton=1").get();
  if (barrier === undefined || text(barrier, "barrier_state") !== "open")
    throw new RunStorageError("run-not-active", "ProjectDatabase writer barrier is not open");
}

function requireActiveWriter(connection: RecordDatabase, runId: string, writerGeneration: string): RunHeader {
  requireOpenBarrier(connection);
  const run = runHeader(connection, runId);
  if (run === undefined) throw new RunStorageError("run-not-found", `Run ${runId} does not exist`);
  if (run.terminalState !== undefined)
    throw new RunStorageError("run-not-active", `Run ${runId} is already ${run.terminalState}`);
  if (run.writerGeneration !== writerGeneration) {
    throw new RunStorageError("writer-generation-mismatch", `Run ${runId} writer generation is fenced`);
  }
  if (recordStatement(connection, "SELECT 1 FROM ne19_run_recoveries WHERE run_id=?").get(runId) !== undefined) {
    throw new RunStorageError("run-not-active", `Run ${runId} is recovering`);
  }
  return run;
}

/** A planned position takes one binding for the lifetime of its Run. */
function requireOpenSlot(connection: RecordDatabase, runId: string, slotId: string): void {
  if (
    recordStatement(connection, "SELECT 1 FROM ne19_planned_attempts WHERE run_id=? AND slot_id=?").get(
      runId,
      slotId,
    ) === undefined
  )
    throw new RunStorageError("slot-not-found", `Run ${runId} does not expect slot ${slotId}`);
  if (
    recordStatement(connection, "SELECT 1 FROM ne19_bindings WHERE run_id=? AND slot_id=?").get(runId, slotId) !==
    undefined
  )
    throw new RunStorageError("slot-already-bound", `Run ${runId} slot ${slotId} is already bound`);
}

function deletionRevision(connection: RecordDatabase, runId: string): number | undefined {
  const row = recordStatement(connection, "SELECT deletion_revision FROM ne19_run_tombstones WHERE run_id=?").get(
    runId,
  );
  return row === undefined ? undefined : integer(row, "deletion_revision");
}

function requireSourceRun(connection: RecordDatabase, runId: string): void {
  if (deletionRevision(connection, runId) !== undefined)
    throw new RunStorageError("source-run-deleted", `Source Run ${runId} is deleted`);
}

function validatePlannedAttempts(planned: readonly PlannedAttempt[]): void {
  const ids = new Set<string>();
  for (const slot of planned) {
    requireIdentity(slot.slotId, "plannedAttempts.slotId");
    requireIdentity(slot.evalId, "plannedAttempts.evalId");
    if (!Number.isSafeInteger(slot.attemptOrdinal) || slot.attemptOrdinal < 0)
      throw invalid("plannedAttempts.attemptOrdinal is not a non-negative safe integer");
    requireDigest(slot.executionIdentityDigest, "plannedAttempts.executionIdentityDigest");
    requireDigest(slot.gradingIdentityDigest, "plannedAttempts.gradingIdentityDigest");
    if (ids.has(slot.slotId)) throw invalid(`planned slot ${slot.slotId} is duplicated`);
    ids.add(slot.slotId);
  }
}

export function currentPublicationCutoffOnConnection(connection: RecordDatabase): PublicationCutoff {
  return requireCutoff(connection);
}

export const stateRunClock = { requireActiveWriter, nextRevision };

// @concord-code
// @concord-implements docs/feature/run/architecture/README.md
// @concord-implements docs/feature/run/architecture/lifecycle.md
export function createRunOnConnection(connection: RecordDatabase, input: CreateRunRows): RunMutationReceipt {
  requireIdentity(input.runId, "runId");
  requireIdentity(input.invocationId, "invocationId");
  requireIdentity(input.experimentId, "experimentId");
  requireIdentity(input.writerGeneration, "writerGeneration");
  requireIsoInstant(input.startedAt, "startedAt");
  validatePlannedAttempts(input.plannedAttempts);
  return withImmediateTransaction(connection, input.deadlineEpochMs, "create-run", () => {
    reopenProjectDatabaseOnConnection(connection);
    if (runHeader(connection, input.runId) !== undefined)
      throw new RunStorageError("run-storage-invalid", `Run ${input.runId} already exists`);
    if (deletionRevision(connection, input.runId) !== undefined)
      throw new RunStorageError("run-id-collision", `Run ${input.runId} was deleted`);
    return { runId: input.runId, cutoff: cutoffAt(connection, insertActiveRun(connection, input)) };
  });
}

function requireSealed(row: Row | undefined, digest: string, subject: string): void {
  if (row === undefined || text(row, "phase") !== "sealing" || text(row, "closure_digest") !== digest)
    throw new RunStorageError("run-storage-invalid", `${subject} is not sealed at the closure being published`);
}

function publishGrading(
  connection: RecordDatabase,
  input: { readonly runId: string; readonly slotId: string; readonly attemptId: string; readonly gradingId: string },
  digest: string,
  expected: "executed" | "regraded",
  revision: number,
): void {
  const grading = recordStatement(
    connection,
    `SELECT run_id,cause,phase,closure_digest,grading_identity_digest=(SELECT grading_identity_digest
      FROM ne19_planned_attempts WHERE run_id=? AND slot_id=?) planned
    FROM ne19_gradings WHERE attempt_id=? AND grading_id=?`,
  ).get(input.runId, input.slotId, input.attemptId, input.gradingId);
  requireSealed(grading, digest, `Grading ${input.gradingId}`);
  if (
    text(grading!, "run_id") !== input.runId ||
    (text(grading!, "cause") === "executed") !== (expected === "executed")
  )
    throw invalid(`Grading ${input.gradingId} was not written for this publication`);
  if (integer(grading!, "planned") !== 1)
    throw invalid(`Grading ${input.gradingId} has another grading identity than its planned position`);
  recordStatement(
    connection,
    "UPDATE ne19_gradings SET phase='published',published_revision=? WHERE attempt_id=? AND grading_id=?",
  ).run(revision, input.attemptId, input.gradingId);
}

function insertBinding(
  connection: RecordDatabase,
  binding: {
    readonly runId: string;
    readonly slotId: string;
    readonly attemptId: string;
    readonly gradingId: string;
    readonly action: "executed" | "regraded" | "carried" | "accepted";
  },
  revision: number,
): PublicationReceipt {
  recordStatement(
    connection,
    `INSERT INTO ne19_bindings(run_id,slot_id,attempt_id,grading_id,action,binding_revision)
    VALUES (?,?,?,?,?,?)`,
  ).run(binding.runId, binding.slotId, binding.attemptId, binding.gradingId, binding.action, revision);
  return { runId: binding.runId, slotId: binding.slotId, cutoff: cutoffAt(connection, revision) };
}

// @concord-code
// @concord-implements docs/feature/run/architecture/README.md
// @concord-implements docs/feature/run/architecture/lifecycle.md
export function publishExecutionOnConnection(
  connection: RecordDatabase,
  input: PublishExecutionInput,
): PublicationReceipt {
  return withImmediateTransaction(connection, input.deadlineEpochMs, "publish-execution", () => {
    requireActiveWriter(connection, input.runId, input.writerGeneration);
    requireOpenSlot(connection, input.runId, input.slotId);
    const attempt = recordStatement(
      connection,
      "SELECT run_id,slot_id,phase,closure_digest FROM ne19_attempts WHERE attempt_id=?",
    ).get(input.attemptId);
    if (attempt !== undefined && text(attempt, "phase") === "published")
      throw new RunStorageError("attempt-already-published", `Attempt ${input.attemptId} is already published`);
    requireSealed(attempt, input.attemptClosureDigest, `Attempt ${input.attemptId}`);
    if (text(attempt!, "run_id") !== input.runId || text(attempt!, "slot_id") !== input.slotId)
      throw invalid(`Attempt ${input.attemptId} was not executed for this publication`);
    const revision = nextRevision(connection);
    recordStatement(
      connection,
      "UPDATE ne19_attempts SET phase='published',published_revision=? WHERE attempt_id=?",
    ).run(revision, input.attemptId);
    publishGrading(connection, input, input.gradingClosureDigest, "executed", revision);
    if (input.attemptState !== undefined) writeAttemptState(connection, input.attemptId, input, input.attemptState);
    return insertBinding(connection, { ...input, action: "executed" }, revision);
  });
}

// @concord-code
// @concord-implements docs/feature/run/architecture/README.md
// @concord-implements docs/feature/run/architecture/lifecycle.md
export function publishRegradeOnConnection(connection: RecordDatabase, input: PublishRegradeInput): PublicationReceipt {
  return withImmediateTransaction(connection, input.deadlineEpochMs, "publish-regrade", () => {
    requireActiveWriter(connection, input.runId, input.writerGeneration);
    requireOpenSlot(connection, input.runId, input.slotId);
    requireSourceRun(connection, input.originRunId);
    if (
      recordStatement(
        connection,
        "SELECT 1 FROM ne19_attempts WHERE attempt_id=? AND run_id=? AND phase='published'",
      ).get(input.attemptId, input.originRunId) === undefined
    )
      throw new RunStorageError("attempt-not-published", `Attempt ${input.attemptId} is not published`);
    const revision = nextRevision(connection);
    publishGrading(connection, input, input.gradingClosureDigest, "regraded", revision);
    return insertBinding(connection, { ...input, action: "regraded" }, revision);
  });
}

// @concord-code
// @concord-implements docs/feature/run/architecture/README.md
export function bindReferenceOnConnection(connection: RecordDatabase, input: BindReferenceInput): PublicationReceipt {
  const { reference } = input;
  return withImmediateTransaction(connection, input.deadlineEpochMs, "bind-reference", () => {
    requireActiveWriter(connection, input.runId, input.writerGeneration);
    requireOpenSlot(connection, input.runId, input.slotId);
    requireSourceRun(connection, reference.originRunId);
    requireSourceRun(connection, reference.gradingRunId);
    if (
      recordStatement(
        connection,
        `SELECT 1 FROM ne19_attempts a JOIN ne19_gradings g ON g.attempt_id=a.attempt_id
        WHERE a.attempt_id=? AND a.run_id=? AND a.phase='published'
          AND g.grading_id=? AND g.run_id=? AND g.phase='published'`,
      ).get(reference.attemptId, reference.originRunId, reference.gradingId, reference.gradingRunId) === undefined
    )
      throw new RunStorageError(
        "attempt-not-published",
        `Attempt ${reference.attemptId} is not published with the supplied grading`,
      );
    return insertBinding(
      connection,
      {
        runId: input.runId,
        slotId: input.slotId,
        attemptId: reference.attemptId,
        gradingId: reference.gradingId,
        action: input.action,
      },
      nextRevision(connection),
    );
  });
}

function pendingSlotIds(connection: RecordDatabase, runId: string): readonly string[] {
  const rows = recordStatement(
    connection,
    `SELECT s.slot_id FROM ne19_planned_attempts s
    LEFT JOIN ne19_bindings b ON b.run_id=s.run_id AND b.slot_id=s.slot_id
    WHERE s.run_id=? AND b.slot_id IS NULL ORDER BY s.ordinal`,
  ).all(runId);
  return rows.map((row) => text(row, "slot_id"));
}

function validateAbsenceClosure(connection: RecordDatabase, runId: string, absences: CloseRunInput["absences"]): void {
  const expected = pendingSlotIds(connection, runId);
  const supplied = new Map<string, RunAbsenceReason>();
  for (const absence of absences) {
    requireIdentity(absence.slotId, "absences.slotId");
    requireAbsenceReason(absence.reason);
    if (supplied.has(absence.slotId)) {
      throw new RunStorageError("absence-coverage-invalid", `Run ${runId} absence repeats slot ${absence.slotId}`);
    }
    supplied.set(absence.slotId, absence.reason);
  }
  if (expected.length !== supplied.size || expected.some((slotId) => !supplied.has(slotId))) {
    throw new RunStorageError(
      "absence-coverage-invalid",
      `Run ${runId} absence closure does not exactly cover pending slots`,
    );
  }
}

function insertAbsences(
  connection: RecordDatabase,
  runId: string,
  revision: number,
  absences: CloseRunInput["absences"],
): void {
  const insert = recordStatement(
    connection,
    `INSERT INTO ne19_absences(run_id,slot_id,reason,absence_revision)
    VALUES (?,?,?,?)`,
  );
  for (const absence of absences) insert.run(runId, absence.slotId, absence.reason, revision);
}

// @concord-code
// @concord-implements docs/feature/run/architecture/README.md
// @concord-implements docs/feature/run/architecture/lifecycle.md
export function closeRunOnConnection(connection: RecordDatabase, input: CloseRunInput): RunMutationReceipt {
  requireTerminalState(input.state);
  requireIsoInstant(input.completedAt, "completedAt");
  return withImmediateTransaction(connection, input.deadlineEpochMs, "close-run", () => {
    requireActiveWriter(connection, input.runId, input.writerGeneration);
    requireRunStateTerminal(connection, input.runId, currentRevision(connection));
    validateAbsenceClosure(connection, input.runId, input.absences);
    return finishRun(connection, input, input.absences);
  });
}

/** Absences, the seal digest and the terminal state appear together, so a terminal Run is always a complete one. */
function finishRun(
  connection: RecordDatabase,
  run: {
    readonly runId: string;
    readonly writerGeneration: string;
    readonly state: RunTerminalState;
    readonly completedAt: string;
  },
  absences: CloseRunInput["absences"],
  revision = nextRevision(connection),
): RunMutationReceipt {
  const leftover = recordStatement(
    connection,
    `SELECT 'Attempt ' || attempt_id subject FROM ne19_attempts WHERE run_id=? AND phase!='published'
    UNION ALL SELECT 'Grading ' || grading_id FROM ne19_gradings WHERE run_id=? AND phase!='published'
    UNION ALL SELECT 'Attachment ' || family FROM ne19_attachments
      WHERE run_id=? AND owner_kind='run' AND canonical_payload IS NULL LIMIT 1`,
  ).get(run.runId, run.runId, run.runId);
  if (leftover !== undefined)
    throw sqliteError(
      "record-seal-incomplete",
      "close-run",
      `Run ${run.runId} still has unfinished ${text(leftover, "subject")}`,
    );
  requireSealableRun(connection, run.runId);
  insertAbsences(connection, run.runId, revision, absences);
  const changed = recordStatement(
    connection,
    `UPDATE ne19_runs SET terminal_state=?,completed_at=?,close_revision=?,seal_digest=?
    WHERE run_id=? AND terminal_state IS NULL AND writer_generation=?`,
  ).run(
    run.state,
    run.completedAt,
    revision,
    runSealDigest(connection, run.runId, run),
    run.runId,
    run.writerGeneration,
  );
  if (Number(changed.changes) !== 1)
    throw new RunStorageError("run-not-active", `Run ${run.runId} changed before close`);
  return { runId: run.runId, cutoff: cutoffAt(connection, revision) };
}

export interface RunDamage {
  /** Empty when recovery can close the Run. */
  readonly missing: readonly MissingAttachment[];
  readonly publishedAttempts: number;
}

/** Undefined for a Run that is closed or does not exist. */
export function readRunDamageOnConnection(connection: RecordDatabase, runId: string): RunDamage | undefined {
  const run = runHeader(connection, runId);
  if (run === undefined || run.terminalState !== undefined) return undefined;
  const count = recordStatement(
    connection,
    "SELECT count(*) count FROM ne19_attempts WHERE run_id=? AND phase='published'",
  ).get(runId)!;
  return { missing: missingAttachments(connection, runId), publishedAttempts: integer(count, "count") };
}

/** Bind the Host's per-Run proof to the current OS process without persisting the proof itself. */
export function recoveryWriterGeneration(actorProof: string): string {
  return createRunWriterGeneration(`recovery-v2:${createHash("sha256").update(actorProof).digest("hex")}`);
}

/** Nobody can publish what a dead writer left staged. Deletion includes gradings it wrote for other Runs' Attempts. */
function discardUnpublished(connection: RecordDatabase, runId: string): void {
  recordStatement(connection, "DELETE FROM ne19_gradings WHERE run_id=? AND phase!='published'").run(runId);
  recordStatement(connection, "DELETE FROM ne19_attempts WHERE run_id=? AND phase!='published'").run(runId);
  recordStatement(
    connection,
    "DELETE FROM ne19_attachments WHERE run_id=? AND owner_kind='run' AND canonical_payload IS NULL",
  ).run(runId);
}

/**
 * A damaged Run can never close, so recovery stops before its first write. Lease recovery still settles the Run's
 * State, because the lease set must become free before the user can delete the Run.
 */
function stopAtDamage(connection: RecordDatabase, input: Exclude<RecoverRunInput, { mode: "terminal" }>): boolean {
  const missing = missingAttachments(connection, input.runId);
  if (missing.length === 0) return false;
  if (input.settleDamagedState !== true)
    throw new RunStorageError(
      "run-damaged",
      `Run ${input.runId} cannot be closed because attachments it needs are missing`,
      { missing },
    );
  finishRunStateRecovery(connection, input.runId, input.recoveryWriterGeneration, nextRevision(connection));
  return true;
}

/**
 * Commits the new fence first. A crash after it leaves an exact recovery actor the next recovery can prove dead.
 * Returns undefined when a damaged Run stays unfinished.
 */
function beginRecovery(
  connection: RecordDatabase,
  input: Exclude<RecoverRunInput, { mode: "terminal" }>,
): string | undefined {
  const run = runHeader(connection, input.runId);
  if (run === undefined) throw new RunStorageError("run-not-found", `Run ${input.runId} does not exist`);
  if (run.terminalState !== undefined)
    throw new RunStorageError("run-not-active", `Run ${input.runId} is already ${run.terminalState}`);
  if (run.writerGeneration !== input.expectedWriterGeneration)
    throw new RunStorageError("writer-generation-mismatch", `Run ${input.runId} writer changed before recovery`);
  requireOpenBarrier(connection);
  if (input.mode === "resume") {
    const actor = recordStatement(
      connection,
      "SELECT recovery_writer_generation,evidence_observed_at FROM ne19_run_recoveries WHERE run_id=?",
    ).get(input.runId);
    if (
      run.writerGeneration !== input.recoveryWriterGeneration ||
      actor === undefined ||
      text(actor, "recovery_writer_generation") !== run.writerGeneration ||
      observeRunWriterTermination(run.writerGeneration).state !== "active" ||
      recoveryWriterGeneration(input.actorProof) !== run.writerGeneration
    )
      throw new RunStorageError("writer-generation-mismatch", `Run ${input.runId} recovery actor changed`);
    return stopAtDamage(connection, input) ? undefined : text(actor, "evidence_observed_at");
  }
  if (input.expectedWriterGeneration === input.recoveryWriterGeneration)
    throw new RunStorageError("recovery-evidence-required", "Recovery must advance to a distinct writer generation");
  const observation = observeRunWriterTermination(run.writerGeneration);
  if (
    observation.state !== "terminated" ||
    input.evidence.identity !== observation.evidenceIdentity ||
    input.evidence.kind !== observation.evidenceKind
  )
    throw new RunStorageError(
      "recovery-evidence-required",
      `Run ${input.runId} owner termination could not be revalidated`,
    );
  if (stopAtDamage(connection, input)) return undefined;
  recordStatement(connection, "UPDATE ne19_runs SET writer_generation=? WHERE run_id=?").run(
    input.recoveryWriterGeneration,
    input.runId,
  );
  recordStatement(
    connection,
    `INSERT INTO ne19_run_recoveries(run_id,previous_writer_generation,recovery_writer_generation,
    evidence_kind,evidence_identity,evidence_observed_at,recovery_revision) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(run_id) DO UPDATE SET previous_writer_generation=excluded.previous_writer_generation,
    recovery_writer_generation=excluded.recovery_writer_generation,evidence_kind=excluded.evidence_kind,
    evidence_identity=excluded.evidence_identity,evidence_observed_at=excluded.evidence_observed_at`,
  ).run(
    input.runId,
    input.expectedWriterGeneration,
    input.recoveryWriterGeneration,
    observation.evidenceKind,
    observation.evidenceIdentity,
    input.completedAt,
    nextRevision(connection),
  );
  discardUnpublished(connection, input.runId);
  return input.completedAt;
}

/** A process can stop after closing its last Run and before closing its Session. The Run itself never changes. */
function finishAbandonedSession(
  connection: RecordDatabase,
  input: Extract<RecoverRunInput, { mode: "terminal" }>,
): RecoverRunReceipt | undefined {
  const run = runHeader(connection, input.runId);
  if (run === undefined) throw new RunStorageError("run-not-found", `Run ${input.runId} does not exist`);
  if (run.terminalState !== input.expectedState)
    throw new RunStorageError("run-state-mismatch", `Run ${input.runId} terminal state changed`);
  const session = readInvocationOnConnection(connection, run.invocationId);
  if (session === undefined || (session.state !== "active" && session.state !== "recovering")) return undefined;
  if (
    recordStatement(connection, "SELECT 1 FROM ne19_runs WHERE invocation_id=? AND terminal_state IS NULL LIMIT 1").get(
      run.invocationId,
    ) !== undefined
  )
    return undefined;
  if (exactProcessState(session.owner) !== "dead")
    throw new RunStorageError(
      "recovery-evidence-required",
      `Run ${input.runId} Session owner termination could not be revalidated`,
    );
  recoverRunCaseLocksOnConnection(connection, input.runId);
  recoverFinishedInvocationOnConnection(connection, run.invocationId, input.completedAt, input.deadlineEpochMs);
  return { runId: input.runId, state: input.expectedState, cutoff: currentPublicationCutoffOnConnection(connection) };
}

// @concord-code
// @concord-implements docs/feature/run/architecture/lifecycle.md
export function recoverRunOnConnection(
  connection: RecordDatabase,
  input: RecoverRunInput,
): RecoverRunReceipt | undefined {
  requireIdentity(input.runId, "runId");
  requireIsoInstant(input.completedAt, "completedAt");
  if (input.mode === "terminal")
    return withImmediateTransaction(connection, input.deadlineEpochMs, "finish-abandoned-session", () =>
      finishAbandonedSession(connection, input),
    );
  requireIdentity(input.expectedWriterGeneration, "expectedWriterGeneration");
  requireIdentity(input.recoveryWriterGeneration, "recoveryWriterGeneration");
  const completedAt = withImmediateTransaction(connection, input.deadlineEpochMs, "begin-run-recovery", () =>
    beginRecovery(connection, input),
  );
  if (completedAt === undefined) return undefined;
  return withImmediateTransaction(connection, input.deadlineEpochMs, "finish-run-recovery", () => {
    const run = runHeader(connection, input.runId);
    if (run?.terminalState !== undefined || run?.writerGeneration !== input.recoveryWriterGeneration)
      throw new RunStorageError("writer-generation-mismatch", `Run ${input.runId} recovery actor changed`);
    const revision = nextRevision(connection);
    finishRunStateRecovery(connection, input.runId, input.recoveryWriterGeneration, revision);
    const { cutoff } = finishRun(
      connection,
      {
        runId: input.runId,
        writerGeneration: input.recoveryWriterGeneration,
        state: "interrupted",
        completedAt,
      },
      pendingSlotIds(connection, input.runId).map((slotId) => ({ slotId, reason: "interrupted-before-publication" })),
      revision,
    );
    recoverRunCaseLocksOnConnection(connection, input.runId);
    recoverFinishedInvocationOnConnection(connection, run.invocationId, input.completedAt, input.deadlineEpochMs);
    return { runId: input.runId, state: "interrupted", cutoff };
  });
}

/** Other Runs that would lose content: their bindings, and the gradings they are still writing. */
function incomingReferences(connection: RecordDatabase, runId: string): readonly RunReferenceDependency[] {
  return recordStatement(
    connection,
    `SELECT b.run_id,b.slot_id,a.attempt_id,a.attempt_locator FROM ne19_bindings b
    JOIN ne19_attempts a ON a.attempt_id=b.attempt_id
    JOIN ne19_gradings g ON g.attempt_id=b.attempt_id AND g.grading_id=b.grading_id
    WHERE (a.run_id=? OR g.run_id=?) AND b.run_id<>?
    UNION SELECT g.run_id,NULL,a.attempt_id,a.attempt_locator FROM ne19_gradings g
    JOIN ne19_attempts a ON a.attempt_id=g.attempt_id
    WHERE a.run_id=? AND g.run_id<>? AND g.phase!='published'
    ORDER BY 1,2,3`,
  )
    .all(runId, runId, runId, runId, runId)
    .map((row) => ({
      dependentRunId: text(row, "run_id"),
      dependentSlotId: optionalText(row, "slot_id"),
      attemptId: text(row, "attempt_id"),
      attemptLocator: text(row, "attempt_locator"),
    }));
}

/** An unfinished Run may only be deleted when recovery can never close it and nobody is writing or recovering it. */
function requireDeletableDamage(connection: RecordDatabase, run: RunHeader): void {
  if (missingAttachments(connection, run.runId).length === 0)
    throw new RunStorageError("run-not-active", `Run ${run.runId} is active. Recover it before deleting it.`);
  const writer = observeRunWriterTermination(run.writerGeneration!);
  if (writer.state === "active")
    throw new RunStorageError("run-not-active", `Run ${run.runId} still has a live writer and cannot be deleted.`);
  if (writer.state !== "terminated")
    throw new RunStorageError(
      "recovery-evidence-required",
      `Run ${run.runId} is damaged, but its owner could not be proved to have stopped.`,
    );
}

// @concord-code
// @concord-implements docs/feature/run/architecture/README.md
// @concord-implements docs/feature/run/architecture/lifecycle.md
export function deleteRunOnConnection(
  connection: RecordDatabase,
  input: DeleteRunInput,
  archiveRoot: string,
): DeleteRunReceipt {
  let withdrawn: WithdrawnRunArchive | undefined;
  try {
    return deleteRunRows(connection, input, () => {
      withdrawn = withdrawBeforeDeletion(archiveRoot, input.runId);
    });
  } catch (cause) {
    try {
      withdrawn?.restore();
    } catch {
      // The Run still exists, so the next write open writes its archive again. The first failure says what went wrong.
    }
    throw cause;
  }
}

function withdrawBeforeDeletion(archiveRoot: string, runId: string): WithdrawnRunArchive {
  try {
    return withdrawRunArchive(archiveRoot, runId);
  } catch (cause) {
    if (!(cause instanceof RunArchiveFileError)) throw cause;
    throw new RunStorageError(
      "run-archive-delete-failed",
      `Run ${runId} was not deleted because its archive could not be removed: ${cause.path}: ${cause.code}`,
      { archivePath: cause.path, archiveCause: cause.code },
    );
  }
}

/** `beforeCommit` runs once every check has passed and all rows are gone, so a failure in it keeps the Run. */
function deleteRunRows(connection: RecordDatabase, input: DeleteRunInput, beforeCommit: () => void): DeleteRunReceipt {
  requireIdentity(input.runId, "runId");
  requireIsoInstant(input.deletedAt, "deletedAt");
  return withImmediateTransaction(connection, input.deadlineEpochMs, "delete-run", () => {
    const deleted = deletionRevision(connection, input.runId);
    if (deleted !== undefined)
      return { runId: input.runId, cutoff: cutoffAt(connection, deleted), alreadyDeleted: true };
    reopenProjectDatabaseOnConnection(connection);
    const run = runHeader(connection, input.runId);
    if (run === undefined) throw new RunStorageError("run-not-found", `Run ${input.runId} does not exist`);
    const damaged = run.terminalState === undefined;
    if (damaged) requireDeletableDamage(connection, run);
    const heldLease = recordStatement(
      connection,
      "SELECT 1 FROM state_lease_set WHERE run_id=? AND phase IN ('active','recovering')",
    ).get(input.runId);
    if (heldLease !== undefined) {
      throw new RunStorageError(
        "run-lease-recovery-required",
        `Run ${input.runId} still has a held lease set. Complete explicit lease recovery before deleting the Run.`,
      );
    }
    const unfinishedSessionWithoutSibling = recordStatement(
      connection,
      `SELECT 1 FROM ne19_invocation_sessions s
      WHERE s.invocation_id=? AND s.state IN ('active','recovering')
        AND NOT EXISTS (
          SELECT 1 FROM ne19_runs r WHERE r.invocation_id=s.invocation_id AND r.run_id<>?
        )`,
    ).get(run.invocationId, input.runId);
    // Recovery cannot finish the Session of a damaged Run, so this deletion does it below.
    if (unfinishedSessionWithoutSibling !== undefined && !damaged) {
      throw new RunStorageError(
        "run-session-recovery-required",
        `Run ${input.runId} is the last remaining Run of unfinished Invocation Session ${run.invocationId}.`,
      );
    }
    const dependencies = incomingReferences(connection, input.runId);
    if (dependencies.length > 0) {
      throw new RunStorageError("run-delete-reference-conflict", `Run ${input.runId} has incoming Attempt references`, {
        dependencies,
      });
    }
    if (damaged) recoverRunCaseLocksOnConnection(connection, input.runId);
    const revision = nextRevision(connection);
    // The tombstone comes first: it is what lets the triggers release closed rows to the cascade.
    recordStatement(connection, "INSERT INTO ne19_run_tombstones(run_id,deletion_revision) VALUES (?,?)").run(
      input.runId,
      revision,
    );
    recordStatement(connection, "DELETE FROM ne19_runs WHERE run_id=?").run(input.runId);
    if (damaged)
      recoverFinishedInvocationOnConnection(connection, run.invocationId, input.deletedAt, input.deadlineEpochMs);
    beforeCommit();
    return { runId: input.runId, cutoff: cutoffAt(connection, revision), alreadyDeleted: false };
  });
}

function readSlotPublication(
  connection: RecordDatabase,
  runId: string,
  slotId: string,
  cutoff: PublicationCutoff,
): RunSlotPublication {
  const binding = recordStatement(
    connection,
    `SELECT b.action,b.binding_revision,b.attempt_id,b.grading_id,g.run_id grading_run_id,a.run_id origin_run_id,
    a.slot_id origin_slot_id,a.published_revision,a.attempt_locator FROM ne19_bindings b
    JOIN ne19_attempts a ON a.attempt_id=b.attempt_id
    JOIN ne19_gradings g ON g.attempt_id=b.attempt_id AND g.grading_id=b.grading_id
    WHERE b.run_id=? AND b.slot_id=? AND b.binding_revision<=?`,
  ).get(runId, slotId, cutoff.revision);
  if (binding !== undefined) {
    return {
      state: "published",
      action: oneOf(binding, "action", BINDING_ACTIONS),
      attemptId: text(binding, "attempt_id"),
      attemptLocator: text(binding, "attempt_locator"),
      originRunId: text(binding, "origin_run_id"),
      originSlotId: text(binding, "origin_slot_id"),
      publicationIdentity: {
        originRunId: text(binding, "origin_run_id"),
        attemptId: text(binding, "attempt_id"),
        revision: integer(binding, "published_revision"),
      },
      gradingRunId: text(binding, "grading_run_id"),
      gradingId: text(binding, "grading_id"),
      bindingRevision: integer(binding, "binding_revision"),
    };
  }
  const absence = recordStatement(
    connection,
    `SELECT reason,absence_revision FROM ne19_absences
    WHERE run_id=? AND slot_id=? AND absence_revision<=?`,
  ).get(runId, slotId, cutoff.revision);
  if (absence !== undefined) {
    const reason = text(absence, "reason");
    requireAbsenceReason(reason);
    return { state: "absent", reason, absenceRevision: integer(absence, "absence_revision") };
  }
  return { state: "pending" };
}

function readRunAtCutoff(
  connection: RecordDatabase,
  runId: string,
  cutoff: PublicationCutoff,
): ReadableRunResource | undefined {
  const row = recordStatement(
    connection,
    `SELECT run_id,invocation_id,experiment_id,started_at,initial_writer_generation,writer_generation,
    terminal_state,completed_at,created_revision,close_revision FROM ne19_runs WHERE run_id=?`,
  ).get(runId);
  if (row === undefined || integer(row, "created_revision") > cutoff.revision) return undefined;
  const closeRevision = row.close_revision === null ? undefined : integer(row, "close_revision");
  const closeVisible = closeRevision !== undefined && closeRevision <= cutoff.revision;
  const terminalState = optionalText(row, "terminal_state");
  if (terminalState !== undefined) requireTerminalState(terminalState);
  const recovery = recordStatement(connection, "SELECT recovery_revision FROM ne19_run_recoveries WHERE run_id=?").get(
    runId,
  );
  const recovering = recovery !== undefined && integer(recovery, "recovery_revision") <= cutoff.revision;
  const visibleRunState = (): RunState => {
    if (closeVisible) {
      if (terminalState === undefined) throw invalid(`Run ${runId} close revision lacks terminal state`);
      return terminalState;
    }
    return recovering ? "recovering" : "active";
  };
  const state = visibleRunState();
  const slotRows = recordStatement(
    connection,
    `SELECT slot_id,eval_id,attempt_ordinal,execution_identity_digest,grading_identity_digest,runs_agent
    FROM ne19_planned_attempts WHERE run_id=? ORDER BY ordinal`,
  ).iterate(runId);
  const slots = Array.from(slotRows, (slot): ReadableRunResource["slots"][number] => ({
    slotId: text(slot, "slot_id"),
    evalId: text(slot, "eval_id"),
    attemptOrdinal: integer(slot, "attempt_ordinal"),
    executionIdentityDigest: text(slot, "execution_identity_digest"),
    gradingIdentityDigest: text(slot, "grading_identity_digest"),
    runsAgent: integer(slot, "runs_agent") === 1,
    publication: readSlotPublication(connection, runId, text(slot, "slot_id"), cutoff),
  }));
  const published = slots.filter((slot) => slot.publication.state === "published").length;
  const base = {
    runId: text(row, "run_id"),
    invocationId: text(row, "invocation_id"),
    experimentId: text(row, "experiment_id"),
    startedAt: text(row, "started_at"),
    createdRevision: integer(row, "created_revision"),
    expected: slots.length,
    published,
    missing: slots.length - published,
    sandboxState: readRunSandboxState(connection, runId, cutoff.revision),
    slots,
  };
  return state === "active" || state === "recovering"
    ? { ...base, state, writerGeneration: text(row, recovering ? "writer_generation" : "initial_writer_generation") }
    : {
        ...base,
        state,
        writerGeneration: optionalText(row, "writer_generation"),
        completedAt: text(row, "completed_at"),
        closeRevision: integer(row, "close_revision"),
      };
}

export function readRunResourceOnConnection(
  connection: RecordDatabase,
  runId: string,
  requestedCutoff?: PublicationCutoff,
): ReadableRunResource | undefined {
  requireIdentity(runId, "runId");
  return readRunAtCutoff(connection, runId, requireCutoff(connection, requestedCutoff));
}

export function listRunResourcesOnConnection(
  connection: RecordDatabase,
  input: {
    readonly cutoff?: PublicationCutoff | undefined;
    readonly invocationId?: string | undefined;
    readonly experimentId?: string | undefined;
    readonly afterRunId?: string | undefined;
    readonly pageSize?: number | undefined;
  } = {},
): RunResourcePage {
  const cutoff = requireCutoff(connection, input.cutoff);
  const afterRunId = input.afterRunId ?? "";
  const pageSize = input.pageSize ?? 100;
  if (input.invocationId !== undefined) requireIdentity(input.invocationId, "invocationId");
  if (input.experimentId !== undefined) requireIdentity(input.experimentId, "experimentId");
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 256)
    throw invalid("Run page size must be between 1 and 256");
  const rows = recordStatement(
    connection,
    `SELECT r.run_id FROM ne19_runs r WHERE r.created_revision<=? AND r.run_id>?
      ${input.invocationId === undefined ? "" : "AND r.invocation_id=?"}
      ${input.experimentId === undefined ? "" : "AND r.experiment_id=?"}
    ORDER BY r.run_id LIMIT ?`,
  ).all(
    cutoff.revision,
    afterRunId,
    ...(input.invocationId === undefined ? [] : [input.invocationId]),
    ...(input.experimentId === undefined ? [] : [input.experimentId]),
    pageSize + 1,
  );
  const selected = rows.slice(0, pageSize);
  const runs = selected
    .map((row) => readRunAtCutoff(connection, text(row, "run_id"), cutoff))
    .filter((run): run is ReadableRunResource => run !== undefined);
  return {
    cutoff,
    runs,
    nextAfterRunId: rows.length > pageSize && selected.length > 0 ? text(selected.at(-1)!, "run_id") : null,
  };
}

/** Which Runs must have an archive, and which must not. */
export interface RunArchiveIndex {
  readonly terminal: readonly string[];
  readonly deleted: readonly string[];
  /** Runs without a terminal state whose Attempts or gradings a terminal Run uses. */
  readonly unfinishedOrigins: readonly { readonly runId: string; readonly dependentRunIds: readonly string[] }[];
}

export function readRunArchiveIndexOnConnection(connection: RecordDatabase): RunArchiveIndex {
  const ids = (sql: string) =>
    recordStatement(connection, sql)
      .all()
      .map((row) => text(row, "run_id"));
  return {
    terminal: ids("SELECT run_id FROM ne19_runs WHERE terminal_state IS NOT NULL ORDER BY created_revision"),
    deleted: ids("SELECT run_id FROM ne19_run_tombstones ORDER BY run_id"),
    unfinishedOrigins: ids("SELECT run_id FROM ne19_runs WHERE terminal_state IS NULL ORDER BY created_revision")
      .map((runId) => ({
        runId,
        dependentRunIds: recordStatement(
          connection,
          `SELECT b.run_id FROM ne19_attempts a JOIN ne19_bindings b ON b.attempt_id=a.attempt_id
            JOIN ne19_runs d ON d.run_id=b.run_id AND d.terminal_state IS NOT NULL WHERE a.run_id=?
          UNION SELECT b.run_id FROM ne19_gradings g
            JOIN ne19_bindings b ON b.attempt_id=g.attempt_id AND b.grading_id=g.grading_id
            JOIN ne19_runs d ON d.run_id=b.run_id AND d.terminal_state IS NOT NULL WHERE g.run_id=?
          ORDER BY 1`,
        )
          .all(runId, runId)
          .map((row) => text(row, "run_id")),
      }))
      .filter(({ dependentRunIds }) => dependentRunIds.length > 0),
  };
}

/** What came of a staging directory that was to become the archive of a Run. */
export type RunArchivePlaced =
  | { readonly state: "placed" | "run-deleted" }
  | { readonly state: "failed"; readonly path: string; readonly code: string; readonly message: string };

/**
 * Deletion takes the archive away inside its transaction. Giving an archive its name under the same write lock means
 * that a deleted Run cannot get one afterwards, wherever a process ends. No row changes.
 */
export function placeRunArchiveOnConnection(connection: RecordDatabase, input: PlaceRunArchiveInput): RunArchivePlaced {
  const { runId, archiveRoot, stage, deadlineEpochMs } = input;
  return withImmediateTransaction(connection, deadlineEpochMs, "place-run-archive", () => {
    if (runHeader(connection, runId)?.terminalState === undefined) return { state: "run-deleted" };
    try {
      placeRunArchive(archiveRoot, runId, stage);
      return { state: "placed" };
    } catch (cause) {
      if (!(cause instanceof RunArchiveFileError)) throw cause;
      return { state: "failed", path: cause.path, code: cause.code, message: cause.message };
    }
  });
}

export interface PlaceRunArchiveInput {
  readonly runId: string;
  readonly archiveRoot: string;
  readonly stage: string;
  readonly deadlineEpochMs: number;
}

export type RunStorageCommandError = RunStorageError | SqliteRecordError | ExternalCause;

function decodeWorkerRunError(cause: unknown): RunStorageCommandError {
  if (cause instanceof RunStorageError || cause instanceof SqliteRecordError) return cause;
  return normalizeExternalCause(cause);
}

function runCommand<A extends import("../../record/sqlite/worker-protocol.ts").StorageWorkerResult>(
  recordStorageRoot: string,
  command: import("../../record/sqlite/worker-protocol.ts").RunCommand,
): Effect.Effect<A, RunStorageCommandError, ProjectStateDatabase> {
  return Effect.flatMap(ProjectStateDatabase, (database) =>
    Effect.flatMap(database.bind(recordStorageRoot), (facets) =>
      Effect.tryPromise({ try: () => facets.run.execute<A>(command), catch: decodeWorkerRunError }),
    ),
  );
}

export function currentPublicationCutoff(recordStorageRoot: string) {
  return runCommand<PublicationCutoff>(recordStorageRoot, { _tag: "run-cutoff" });
}
export function createRun(recordStorageRoot: string, input: CreateRunInput) {
  const { context, ...rows } = input;
  return runCommand<RunMutationReceipt>(recordStorageRoot, {
    _tag: "run-create",
    input: { ...rows, contextBytes: encodeRunContext(context) },
  });
}
export function publishExecution(recordStorageRoot: string, input: PublishExecutionInput) {
  return runCommand<PublicationReceipt>(recordStorageRoot, { _tag: "run-publish-execution", input });
}
export function publishRegrade(recordStorageRoot: string, input: PublishRegradeInput) {
  return runCommand<PublicationReceipt>(recordStorageRoot, { _tag: "run-publish-regrade", input });
}
export function bindReference(recordStorageRoot: string, input: BindReferenceInput) {
  return runCommand<PublicationReceipt>(recordStorageRoot, { _tag: "run-bind-reference", input });
}
export function closeRun(recordStorageRoot: string, input: CloseRunInput) {
  return runCommand<RunMutationReceipt>(recordStorageRoot, { _tag: "run-close", input });
}
/** Undefined when nothing was closed: no residue in a terminal Run, or a damaged Run left as it is. */
export function recoverRun(recordStorageRoot: string, input: RecoverRunInput) {
  return runCommand<RecoverRunReceipt | undefined>(recordStorageRoot, { _tag: "run-recover", input });
}
export function deleteRun(recordStorageRoot: string, input: DeleteRunInput) {
  const archiveRoot = projectArchiveRoot(recordStorageRoot);
  return runCommand<DeleteRunReceipt>(recordStorageRoot, { _tag: "run-delete", input, archiveRoot });
}

export function readRunArchiveIndex(recordStorageRoot: string) {
  return runCommand<RunArchiveIndex>(recordStorageRoot, { _tag: "run-archive-index" });
}
export function placeStagedRunArchive(recordStorageRoot: string, input: PlaceRunArchiveInput) {
  return runCommand<RunArchivePlaced>(recordStorageRoot, { _tag: "run-archive-place", input });
}
export function readRunDamage(recordStorageRoot: string, runId: string) {
  return runCommand<RunDamage | undefined>(recordStorageRoot, { _tag: "run-damage", runId });
}
export function readRunResource(recordStorageRoot: string, runId: string, cutoff?: PublicationCutoff) {
  return runCommand<ReadableRunResource | undefined>(recordStorageRoot, {
    _tag: "run-read",
    runId,
    cutoff,
  });
}

/** Convert unexpected SQLite constraint failures into the internal storage vocabulary. */
export function asRunStorageError(cause: unknown): RunStorageError {
  if (cause instanceof RunStorageError) return cause;
  if (cause instanceof Error) return invalid(cause.message);
  throw sqliteError("record-sqlite-error", "run-storage", "Run storage failed with a non-Error defect", cause);
}
