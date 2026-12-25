import { dirname, join } from "node:path";
import { Result } from "effect";
import { encodeAttemptLocator } from "../../attempt-locator.ts";
import { archivedRunRecordAttachment } from "../../record/family/archived-run/definition.ts";
import { modelRolesToWire, type ResolvedModelRoles } from "../../model-roles.ts";
import type { AttemptId, ExperimentId } from "../../record/model/identifiers.ts";
import { encodeRunContext, type RunContextJsonObject } from "../../record/model/run-context.ts";
import {
  attemptClosureDigest,
  gradingClosureDigest,
  runSealDigest,
  verifyClosedRun,
} from "../../record/sqlite/closure.ts";
import { recordStatement, type RecordDatabase } from "../../record/sqlite/database.ts";
import { sqliteError } from "../../record/sqlite/errors.ts";
import { insertCompleteAttachment } from "../../record/sqlite/insert-attachment.ts";
import { recordSqlitePath } from "../../record/sqlite/project-store.ts";
import { attachmentId } from "../../record/sqlite/seal.ts";
import { listRunArchives, readRunArchive, type ReadRunArchive } from "./files.ts";
import { RunArchiveInvalid, type ArchivedRun } from "./format.ts";
import { conversationHandle, RUN_HANDLE } from "./stored.ts";
import { planArchiveLoad, type ArchiveLoadPlan } from "./load-plan.ts";

/** Replaced in the same transaction, once the rows it covers exist. */
const PENDING_DIGEST = "0".repeat(64);

/** The archive directory of the project whose stores are in `directory`. */
export const runArchiveRoot = (directory: string): string => join(directory, "archive");

export const projectArchiveRoot = (recordStorageRoot: string): string =>
  runArchiveRoot(dirname(recordSqlitePath(recordStorageRoot)));

function contextBytes({ experimentId, conditions }: ArchivedRun): Uint8Array {
  const { adapter, models, model, reasoningEffort, flags, experimentHooks, labels } = conditions;
  return encodeRunContext({
    experimentId: experimentId as ExperimentId,
    execution: {
      ...(models === undefined ? {} : { models: modelRolesToWire(models as ResolvedModelRoles) }),
      adapter:
        adapter === undefined
          ? null
          : {
              name: adapter.name,
              contract: adapter.contract,
              behaviorRevision: adapter.behaviorRevision ?? null,
            },
      model: model ?? null,
      reasoningEffort: reasoningEffort ?? null,
      flags: flags as RunContextJsonObject,
      ...(experimentHooks === undefined ? {} : { experimentHooks }),
    },
    labels: labels as Readonly<Record<string, string | number>>,
  });
}

/** What the store requires of a Run and the archive format alone does not. */
function unloadable(run: ArchivedRun): string | undefined {
  try {
    contextBytes(run);
  } catch {
    return "its conditions are not a valid Run context";
  }
  const attempt = run.attempts.find(
    ({ attemptId, locator }) => encodeAttemptLocator(attemptId as AttemptId) !== locator,
  );
  return attempt === undefined ? undefined : `Attempt ${attempt.attemptId} has the locator of another Attempt`;
}

/** Reads every archive completely, but keeps only the Runs: conversations are read again one Run at a time. */
export function planRunArchives(root: string): ArchiveLoadPlan {
  const valid: ArchivedRun[] = [];
  const invalid: RunArchiveInvalid[] = [];
  for (const runId of listRunArchives(root)) {
    const archive = readRunArchive(root, runId);
    if (Result.isFailure(archive)) {
      invalid.push(archive.failure);
      continue;
    }
    const message = unloadable(archive.success.run);
    if (message === undefined) valid.push(archive.success.run);
    else invalid.push(new RunArchiveInvalid({ runId, reason: "shape-invalid", message }));
  }
  const plan = planArchiveLoad(valid);
  return { runs: plan.runs, invalid: [...invalid, ...plan.invalid] };
}

/** The structured form of an `archive-invalid` error, as its cause. */
export class InvalidRunArchives extends Error {
  readonly name = "InvalidRunArchives";
  readonly archives: readonly RunArchiveInvalid[];
  constructor(archives: readonly RunArchiveInvalid[]) {
    super(`${archives.length} archives are invalid`);
    this.archives = archives;
  }
}

/** A store that starts from archives gets all of them or is not created. */
export function refuseInvalidArchives(root: string, invalid: readonly RunArchiveInvalid[]): void {
  if (invalid.length === 0) return;
  const known = new Set(invalid.map(({ runId }) => runId));
  // A Run that uses an invalid archive becomes loadable with that archive, so it needs no advice of its own.
  const incomplete = invalid.some(
    ({ reason, missingRunId }) =>
      reason === "reference-missing" && (missingRunId === undefined || !known.has(missingRunId)),
  );
  const damaged = invalid.some(({ reason }) => reason !== "reference-missing");
  throw sqliteError(
    "archive-invalid",
    "load-archives",
    [
      "No result store was created because these archives are invalid:",
      ...invalid.map(({ runId, message }) => `  ${join(root, runId)}: ${message}`),
      ...(incomplete
        ? [
            "A Run whose results are used by another Run has no archive, usually because it was killed before it finished.",
            "First run, with the NiceEval version that wrote the store of these Runs: niceeval run recover --orphaned",
          ]
        : []),
      ...(damaged
        ? [
            `Restore the damaged archives or move them out of ${root}. ` +
              "If only a conversation is damaged, delete its file to keep the results.",
          ]
        : []),
      "Then retry.",
    ].join("\n"),
    new InvalidRunArchives(invalid),
  );
}

type RevisionSource = () => number;

function insertRun(connection: RecordDatabase, { run, bytes, conversations }: ReadRunArchive, next: RevisionSource) {
  const { runId } = run;
  const statement = (sql: string) => recordStatement(connection, sql);
  statement(`INSERT INTO ne19_runs(run_id,source,invocation_id,experiment_id,context_payload,started_at,
    initial_writer_generation,writer_generation,terminal_state,completed_at,created_revision,close_revision,seal_digest)
    VALUES (?,'archive',?,?,?,?,NULL,NULL,?,?,?,?,?)`).run(
    runId,
    run.invocationId,
    run.experimentId,
    contextBytes(run),
    run.startedAt,
    run.state,
    run.completedAt,
    next(),
    // Replaced below, when the last binding has its revision.
    Number.MAX_SAFE_INTEGER,
    PENDING_DIGEST,
  );
  for (const [ordinal, slot] of run.slots.entries())
    statement("INSERT INTO ne19_planned_attempts VALUES (?,?,?,?,?,?,?,?)").run(
      runId,
      slot.slotId,
      ordinal,
      slot.evalId,
      slot.attemptOrdinal,
      slot.executionIdentityDigest,
      slot.gradingIdentityDigest,
      slot.runsAgent === false ? 0 : 1,
    );
  const attempts = new Map(run.attempts.map((attempt) => [attempt.attemptId, attempt]));
  const gradings = new Map(run.gradings.map((grading) => [`${grading.attemptId}/${grading.gradingId}`, grading]));
  const published = run.slots
    .flatMap((slot) => ("action" in slot.result ? [{ slot, result: slot.result }] : []))
    .sort((left, right) => left.result.revision - right.result.revision);
  for (const { slot, result } of published) {
    const revision = next();
    const attempt = result.action === "executed" ? attempts.get(result.attemptId) : undefined;
    if (attempt !== undefined) {
      statement(`INSERT INTO ne19_attempts(attempt_id,attempt_locator,run_id,slot_id,writer_generation,phase,outcome,
        closure_digest,published_revision) VALUES (?,?,?,?,NULL,'published',?,?,?)`).run(
        attempt.attemptId,
        attempt.locator,
        runId,
        attempt.slotId,
        attempt.outcome,
        PENDING_DIGEST,
        revision,
      );
      statement("UPDATE ne19_attempts SET closure_digest=? WHERE attempt_id=?").run(
        attemptClosureDigest(connection, attempt.attemptId, attempt.outcome),
        attempt.attemptId,
      );
    }
    const grading = gradings.get(`${result.attemptId}/${result.gradingId}`);
    if (grading !== undefined) {
      statement(`INSERT INTO ne19_gradings(attempt_id,grading_id,run_id,writer_generation,grading_identity_digest,cause,
        base_grading_id,skip_reason,skip_reason_truncated,phase,closure_digest,published_revision)
        VALUES (?,?,?,NULL,?,?,?,?,?,'published',?,?)`).run(
        grading.attemptId,
        grading.gradingId,
        runId,
        slot.gradingIdentityDigest,
        grading.cause,
        grading.baseGradingId ?? null,
        grading.skip?.reason ?? null,
        grading.skip?.truncated === true ? 1 : 0,
        PENDING_DIGEST,
        revision,
      );
      statement("UPDATE ne19_gradings SET closure_digest=? WHERE attempt_id=? AND grading_id=?").run(
        gradingClosureDigest(connection, grading.attemptId, grading.gradingId, grading.skip),
        grading.attemptId,
        grading.gradingId,
      );
    }
    statement("INSERT INTO ne19_bindings VALUES (?,?,?,?,?,?)").run(
      runId,
      slot.slotId,
      result.attemptId,
      result.gradingId,
      result.action,
      revision,
    );
  }
  const close = next();
  for (const { slotId, result } of run.slots)
    if ("absenceReason" in result)
      statement("INSERT INTO ne19_absences VALUES (?,?,?,?)").run(runId, slotId, result.absenceReason, close);
  const files = [...conversations].map(([attemptId, conversation]) => ({
    attemptId,
    logicalHandle: conversationHandle(attemptId),
    bytes: conversation.bytes,
  }));
  const content = (logicalHandle: string) => ({ "$niceeval.record.content": logicalHandle });
  const { family } = archivedRunRecordAttachment;
  insertCompleteAttachment(connection, {
    attachmentId: attachmentId({ runId, owner: "run", attemptId: undefined, gradingId: undefined, family }),
    owner: "run",
    runId,
    attemptId: undefined,
    gradingId: undefined,
    family,
    familyRevision: undefined,
    value: {
      run: content(RUN_HANDLE),
      conversations: files.map(({ attemptId, logicalHandle }) => ({ attemptId, content: content(logicalHandle) })),
    },
    references: [],
    contents: [{ logicalHandle: RUN_HANDLE, bytes }, ...files],
  });
  statement("UPDATE ne19_runs SET close_revision=?,seal_digest=? WHERE run_id=?").run(
    close,
    runSealDigest(connection, runId, { state: run.state, completedAt: run.completedAt }),
    runId,
  );
}

/**
 * Fills a store that is being created, inside its creating transaction and before its triggers exist. New revisions
 * start above every archived one, and earlier Runs get lower revisions.
 */
export function loadRunArchives(connection: RecordDatabase, root: string, runs: readonly ArchivedRun[]): void {
  let revision = runs.reduce((highest, { closeRevision }) => Math.max(highest, closeRevision), 0);
  const next = () => (revision += 1);
  for (const { runId, digest } of runs) {
    const archive = readRunArchive(root, runId);
    if (Result.isFailure(archive) || archive.success.run.digest !== digest)
      throw sqliteError("archive-invalid", "load-archives", `${join(root, runId)} changed while it was loaded`);
    insertRun(connection, archive.success, next);
  }
  recordStatement(connection, "UPDATE ne19_run_publication_clock SET revision=? WHERE singleton=1").run(revision);
  for (const { runId } of runs) verifyClosedRun(connection, runId);
}
