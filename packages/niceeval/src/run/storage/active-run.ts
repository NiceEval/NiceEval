// @concord-file
// @concord-implements docs/feature/run/architecture/storage.md
import { recordStatement, requiredRecordRow, type RecordDatabase } from "../../record/sqlite/database.ts";
import { integer } from "../../record/sqlite/rows.ts";
import { registerRunState } from "../../record/sqlite/state-repository.ts";
import { RunStorageError } from "./errors.ts";
import type { PlannedAttempt } from "./types.ts";

export function currentRevision(connection: RecordDatabase): number {
  return integer(
    requiredRecordRow(
      recordStatement(connection, "SELECT revision FROM ne19_run_publication_clock WHERE singleton=1").get(),
    ),
    "revision",
  );
}

export function nextRevision(connection: RecordDatabase): number {
  const changed = recordStatement(
    connection,
    "UPDATE ne19_run_publication_clock SET revision=revision+1 WHERE singleton=1",
  ).run();
  if (Number(changed.changes) !== 1)
    throw new RunStorageError("run-storage-invalid", "Run publication clock could not advance");
  return currentRevision(connection);
}

export interface ActiveRunRows {
  readonly runId: string;
  readonly invocationId: string;
  readonly experimentId: string;
  readonly contextBytes: Uint8Array;
  readonly writerGeneration: string;
  readonly startedAt: string;
  readonly plannedAttempts: readonly PlannedAttempt[];
}

/** Planned Attempts are written once here; afterwards only an admitted Attempt sets `runs_agent`. The caller owns the transaction. */
export function insertActiveRun(connection: RecordDatabase, run: ActiveRunRows): number {
  const revision = nextRevision(connection);
  recordStatement(
    connection,
    `INSERT INTO ne19_runs(run_id,source,invocation_id,experiment_id,context_payload,started_at,
    initial_writer_generation,writer_generation,created_revision) VALUES (?,'executed',?,?,?,?,?,?,?)`,
  ).run(
    run.runId,
    run.invocationId,
    run.experimentId,
    run.contextBytes,
    run.startedAt,
    run.writerGeneration,
    run.writerGeneration,
    revision,
  );
  registerRunState(connection, run.runId);
  const insert = recordStatement(
    connection,
    `INSERT INTO ne19_planned_attempts(run_id,slot_id,ordinal,eval_id,attempt_ordinal,
    execution_identity_digest,grading_identity_digest,runs_agent) VALUES (?,?,?,?,?,?,?,?)`,
  );
  run.plannedAttempts.forEach((planned, ordinal) =>
    insert.run(
      run.runId,
      planned.slotId,
      ordinal,
      planned.evalId,
      planned.attemptOrdinal,
      planned.executionIdentityDigest,
      planned.gradingIdentityDigest,
      planned.runsAgent === false ? 0 : 1,
    ),
  );
  return revision;
}
