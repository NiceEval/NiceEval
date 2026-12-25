// @concord-file
// @concord-implements docs/feature/run/architecture/storage.md
import { Result } from "effect";
import type { SQLInputValue } from "node:sqlite";
import { canonicalizeRunContext } from "../../record/model/run-context.ts";
import { attemptClosureDigest, gradingClosureDigest, runSealDigest } from "../../record/sqlite/closure.ts";
import {
  closeRecordDatabase,
  makeProjectDatabasePortable,
  openRecordReader,
  openRecordWriter,
  recordStatement,
  reopenProjectDatabaseOnConnection,
  requiredRecordRow,
  type RecordDatabase,
} from "../../record/sqlite/database.ts";
import { archivedRunRecordAttachment } from "../../record/family/archived-run/definition.ts";
import { sqliteError } from "../../record/sqlite/errors.ts";
import { readContentChunkPage } from "../../record/sqlite/pages.ts";
import { validatePortableRecordDatabase } from "../../record/sqlite/portable-capture.ts";
import { bytes, integer, optionalText, text, type Row } from "../../record/sqlite/rows.ts";
import { withImmediateTransaction } from "../../record/sqlite/transaction.ts";
import { readStoredArchivedRun, type StoredRunArchiveSource } from "../archive/index.ts";
import { currentRevision } from "./active-run.ts";
import { RunStorageError, type ArchivedRunOrigin } from "./errors.ts";
import type { RunImportSkip } from "../protocol.ts";
import { publicAttachmentWriter, type PublicExportConfig } from "./public-export.ts";

export type { PublicExportConfig } from "./public-export.ts";

export interface RunImportReceipt {
  readonly imported: readonly string[];
  readonly alreadyPresent: readonly string[];
  readonly skipped: readonly RunImportSkip[];
}

function checkDeadline(deadline: number): void {
  if (Date.now() >= deadline)
    throw sqliteError("record-resource-limit-exceeded", "transfer-runs", "Run transfer exceeded its deadline");
}

function insert(connection: RecordDatabase, table: string, row: Record<string, SQLInputValue>): void {
  const names = Object.keys(row);
  recordStatement(
    connection,
    `INSERT INTO ne19_${table}(${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`,
  ).run(...Object.values(row));
}

/** The archive that a loaded Run came from, or undefined for a Run that can be copied. */
function requireTransferable(source: RecordDatabase, runId: string): ArchivedRunOrigin | undefined {
  const run = recordStatement(
    source,
    "SELECT source,terminal_state,experiment_id,context_payload FROM ne19_runs WHERE run_id=?",
  ).get(runId);
  if (run === undefined) throw new RunStorageError("run-not-found", `Run ${runId} does not exist`);
  if (text(run, "source") === "archive")
    return { runId, niceevalVersion: readStoredArchivedRun(storedArchive(source, runId), runId).value.niceevalVersion };
  if (run.terminal_state === null)
    throw new RunStorageError("run-not-active", `Run ${runId} must be completely sealed before transfer`);
  const context = canonicalizeRunContext(JSON.parse(Buffer.from(bytes(run, "context_payload")).toString("utf8")));
  if (Result.isFailure(context) || context.success.experimentId !== text(run, "experiment_id"))
    throw sqliteError("record-content-invalid", "transfer-runs", `Run ${runId} context is invalid`);
  return undefined;
}

function storedArchive(source: RecordDatabase, runId: string): StoredRunArchiveSource {
  return {
    contents: recordStatement(
      source,
      `SELECT c.content_id,c.logical_handle FROM ne19_contents c JOIN ne19_attachments a USING(attachment_id)
      WHERE a.run_id=? AND a.family=?`,
    )
      .all(runId, archivedRunRecordAttachment.family)
      .map((row) => ({ contentId: text(row, "content_id"), logicalHandle: text(row, "logical_handle") })),
    readPage: (contentId, afterOrdinal, pageSize) => readContentChunkPage(source, contentId, afterOrdinal, pageSize),
  };
}

function archivedRunsError(archivedRuns: readonly ArchivedRunOrigin[]): RunStorageError {
  return new RunStorageError(
    "run-archived",
    archivedRuns
      .map(
        ({ runId, niceevalVersion }) =>
          `${runId} was loaded from the archive and has no full evidence.\n` +
          `Export it with niceeval@${niceevalVersion} from the project copy that still has its original store.`,
      )
      .join("\n"),
    { archivedRuns },
  );
}

/** The selected Runs, and every Run that executed or graded a result they bind. */
function selectedClosure(source: RecordDatabase, selected: readonly string[], deadline: number): readonly string[] {
  const result = new Set(selected);
  const archived: ArchivedRunOrigin[] = [];
  for (const runId of result) {
    checkDeadline(deadline);
    const origin = requireTransferable(source, runId);
    if (origin !== undefined) archived.push(origin);
    for (const row of recordStatement(
      source,
      `SELECT a.run_id FROM ne19_bindings b JOIN ne19_attempts a ON a.attempt_id=b.attempt_id WHERE b.run_id=?
      UNION SELECT g.run_id FROM ne19_bindings b
      JOIN ne19_gradings g ON g.attempt_id=b.attempt_id AND g.grading_id=b.grading_id WHERE b.run_id=?`,
    ).iterate(runId, runId))
      result.add(text(row, "run_id"));
  }
  if (archived.length > 0) throw archivedRunsError(archived);
  return [...result];
}

type AttachmentWriter = (source: RecordDatabase, target: RecordDatabase, row: Row) => void;

/** Each cursor retains at most one row, including one chunk. */
const copyAttachment: AttachmentWriter = (source, target, row) => {
  const attachmentId = text(row, "attachment_id");
  insert(target, "attachments", row);
  const copyRows = (table: string, where: string): void => {
    for (const item of recordStatement(source, `SELECT * FROM ne19_${table} WHERE ${where}`).iterate(attachmentId))
      insert(target, table, item);
  };
  copyRows("attachment_references", "attachment_id=? ORDER BY ordinal");
  copyRows("collection_items", "attachment_id=? ORDER BY ordinal");
  copyRows("contents", "attachment_id=? ORDER BY content_id");
  copyRows(
    "content_chunks",
    "content_id IN (SELECT content_id FROM ne19_contents WHERE attachment_id=?) ORDER BY content_id,ordinal",
  );
};

/**
 * Writes closed Runs into a store whose triggers stay active, so rows go in the order a live writer would use:
 * open Runs and plans, Attempts, gradings, Run Attachments, bindings and absences, then the terminal state.
 */
function copyRuns(
  source: RecordDatabase,
  target: RecordDatabase,
  runIds: readonly string[],
  offset: number,
  deadline: number,
  publicExport: PublicExportConfig | undefined,
): void {
  const publicWriter = publicExport === undefined ? undefined : publicAttachmentWriter(publicExport);
  const writeAttachment = publicWriter?.write ?? copyAttachment;
  const each = (sql: string, visit: (row: Row, runId: string) => void): void => {
    for (const runId of runIds)
      for (const row of recordStatement(source, sql).iterate(runId)) {
        checkDeadline(deadline);
        visit(row, runId);
      }
  };
  const copyAttachments = (where: string, ...parameters: readonly string[]): void => {
    for (const row of recordStatement(
      source,
      `SELECT * FROM ne19_attachments WHERE ${where} ORDER BY attachment_id`,
    ).iterate(...parameters)) {
      checkDeadline(deadline);
      writeAttachment(source, target, row);
    }
  };
  const revision = (row: Row, field: string): number => integer(row, field) + offset;

  each("SELECT * FROM ne19_runs WHERE run_id=?", (row) =>
    insert(target, "runs", {
      ...row,
      created_revision: revision(row, "created_revision"),
      terminal_state: null,
      completed_at: null,
      close_revision: null,
      seal_digest: null,
    }),
  );
  each("SELECT * FROM ne19_planned_attempts WHERE run_id=? ORDER BY ordinal", (row) =>
    insert(target, "planned_attempts", row),
  );
  each("SELECT * FROM ne19_run_recoveries WHERE run_id=?", (row) =>
    insert(target, "run_recoveries", { ...row, recovery_revision: revision(row, "recovery_revision") }),
  );
  each("SELECT * FROM ne19_attempts WHERE run_id=? ORDER BY attempt_id", (row) => {
    const attemptId = text(row, "attempt_id");
    insert(target, "attempts", {
      ...row,
      phase: "staging",
      outcome: null,
      closure_digest: null,
      published_revision: null,
    });
    copyAttachments("attempt_id=? AND grading_id IS NULL", attemptId);
    recordStatement(
      target,
      "UPDATE ne19_attempts SET phase='published',outcome=?,closure_digest=?,published_revision=? WHERE attempt_id=?",
    ).run(
      text(row, "outcome"),
      publicWriter === undefined
        ? text(row, "closure_digest")
        : attemptClosureDigest(target, attemptId, text(row, "outcome")),
      revision(row, "published_revision"),
      attemptId,
    );
  });
  each("SELECT * FROM ne19_gradings WHERE run_id=? ORDER BY attempt_id,grading_id", (row) => {
    const attemptId = text(row, "attempt_id");
    const gradingId = text(row, "grading_id");
    const storedReason = optionalText(row, "skip_reason");
    const reason =
      storedReason === undefined || publicWriter === undefined ? storedReason : publicWriter.redact(storedReason);
    insert(target, "gradings", {
      ...row,
      skip_reason: reason ?? null,
      phase: "staging",
      closure_digest: null,
      published_revision: null,
    });
    copyAttachments("attempt_id=? AND grading_id=?", attemptId, gradingId);
    recordStatement(
      target,
      `UPDATE ne19_gradings SET phase='published',closure_digest=?,published_revision=?
      WHERE attempt_id=? AND grading_id=?`,
    ).run(
      publicWriter === undefined
        ? text(row, "closure_digest")
        : gradingClosureDigest(
            target,
            attemptId,
            gradingId,
            reason === undefined ? undefined : { reason, truncated: integer(row, "skip_reason_truncated") === 1 },
          ),
      revision(row, "published_revision"),
      attemptId,
      gradingId,
    );
  });
  for (const runId of runIds) copyAttachments("run_id=? AND owner_kind='run'", runId);
  each("SELECT * FROM ne19_bindings WHERE run_id=? ORDER BY slot_id", (row) =>
    insert(target, "bindings", { ...row, binding_revision: revision(row, "binding_revision") }),
  );
  each("SELECT * FROM ne19_absences WHERE run_id=? ORDER BY slot_id", (row) =>
    insert(target, "absences", { ...row, absence_revision: revision(row, "absence_revision") }),
  );
  each("SELECT terminal_state,completed_at,close_revision,seal_digest FROM ne19_runs WHERE run_id=?", (row, runId) => {
    const terminal = { state: text(row, "terminal_state"), completedAt: text(row, "completed_at") };
    const digest = runSealDigest(target, runId, terminal);
    if (publicWriter === undefined && digest !== text(row, "seal_digest"))
      throw sqliteError("record-seal-incomplete", "transfer-runs", `Run ${runId} changed while it was copied`);
    recordStatement(
      target,
      "UPDATE ne19_runs SET terminal_state=?,completed_at=?,close_revision=?,seal_digest=? WHERE run_id=?",
    ).run(terminal.state, terminal.completedAt, revision(row, "close_revision"), digest, runId);
  });
}

/** Source is an already validated private generation, or a pinned local read transaction. */
function merge(
  source: RecordDatabase,
  target: RecordDatabase,
  selected: readonly string[],
  deadline: number,
  publicExport?: PublicExportConfig,
) {
  const closure = selectedClosure(source, selected, deadline);
  return withImmediateTransaction(target, deadline, "import-runs", () => {
    const imported: string[] = [];
    const alreadyPresent: string[] = [];
    for (const runId of closure) {
      checkDeadline(deadline);
      if (recordStatement(target, "SELECT 1 FROM ne19_run_tombstones WHERE run_id=?").get(runId) !== undefined)
        throw new RunStorageError("run-id-collision", `Run ${runId} was deleted from this Record`);
      const seal = (connection: RecordDatabase) =>
        recordStatement(connection, "SELECT seal_digest FROM ne19_runs WHERE run_id=?").get(runId);
      const existing = seal(target);
      if (existing === undefined) imported.push(runId);
      else if (existing.seal_digest === requiredRecordRow(seal(source)).seal_digest) alreadyPresent.push(runId);
      else throw new RunStorageError("run-id-collision", `Run ${runId} already exists with different content`);
    }
    if (imported.length === 0) return { imported, alreadyPresent };
    reopenProjectDatabaseOnConnection(target);
    // Revisions belong to the destination clock. A constant offset keeps their order.
    const offset = currentRevision(target);
    const end = offset + currentRevision(source);
    if (!Number.isSafeInteger(end))
      throw sqliteError(
        "record-resource-limit-exceeded",
        "import-runs",
        "Publication clock exceeds safe integer range",
      );
    copyRuns(source, target, imported, offset, deadline, publicExport);
    recordStatement(target, "UPDATE ne19_run_publication_clock SET revision=? WHERE singleton=1").run(end);
    return { imported, alreadyPresent };
  });
}

/**
 * Runs that cannot leave the source: archives, which have no complete evidence, unfinished Runs, and every Run that
 * refers to a skipped one. The target may hold a skipped Run already, but its content need not be the same.
 */
function skippedRuns(source: RecordDatabase, deadline: number): readonly RunImportSkip[] {
  const reasons = new Map<string, "archived" | "active" | "references-skipped">();
  for (const row of recordStatement(
    source,
    "SELECT run_id,source FROM ne19_runs WHERE source='archive' OR terminal_state IS NULL",
  ).iterate())
    reasons.set(text(row, "run_id"), text(row, "source") === "archive" ? "archived" : "active");
  const dependents = recordStatement(
    source,
    `SELECT b.run_id FROM ne19_bindings b JOIN ne19_attempts a ON a.attempt_id=b.attempt_id WHERE a.run_id=?
    UNION SELECT b.run_id FROM ne19_bindings b
    JOIN ne19_gradings g ON g.attempt_id=b.attempt_id AND g.grading_id=b.grading_id WHERE g.run_id=?`,
  );
  const because = new Map<string, string[]>();
  // The loop also visits the Runs it adds.
  for (const runId of reasons.keys()) {
    checkDeadline(deadline);
    for (const row of dependents.all(runId, runId)) {
      const dependent = text(row, "run_id");
      if (dependent === runId) continue;
      if (!reasons.has(dependent)) reasons.set(dependent, "references-skipped");
      because.set(dependent, [...(because.get(dependent) ?? []), runId]);
    }
  }
  return [...reasons.keys()].sort().map((runId) => {
    const reason = reasons.get(runId)!;
    return reason === "references-skipped" ? { runId, reason, because: because.get(runId)!.sort() } : { runId, reason };
  });
}

export function importRunsOnConnection(target: RecordDatabase, path: string, deadline: number): RunImportReceipt {
  const source = openRecordReader(path);
  try {
    source.db.exec("BEGIN");
    const skipped = skippedRuns(source, deadline);
    const excluded = new Set(skipped.map(({ runId }) => runId));
    const selected = recordStatement(source, "SELECT run_id FROM ne19_runs ORDER BY run_id")
      .all()
      .map((row) => text(row, "run_id"))
      .filter((runId) => !excluded.has(runId));
    return { ...merge(source, target, selected, deadline), skipped };
  } finally {
    closeRecordDatabase(source);
  }
}

function normalizeExperimentPrefix(prefix: string): string {
  return prefix.replace(/\/+$/, "");
}

function matchesExperimentPrefix(experimentId: string, prefix: string): boolean {
  return experimentId === prefix || experimentId.startsWith(`${prefix}/`);
}

function selectExperimentExportRuns(
  source: RecordDatabase,
  experimentPrefixes: readonly string[],
  deadline: number,
): { readonly runIds: readonly string[]; readonly experimentIds: readonly string[] } {
  const normalizedPrefixes = [...new Set(experimentPrefixes.map(normalizeExperimentPrefix))];
  for (const prefix of normalizedPrefixes) {
    if (prefix.length === 0) {
      throw new RunStorageError("run-not-found", "Experiment prefix for export cannot be empty");
    }
  }
  const allSealed = recordStatement(
    source,
    `SELECT run_id,experiment_id FROM ne19_runs WHERE terminal_state IS NOT NULL
     ORDER BY close_revision DESC`,
  ).all();

  const byExperiment = new Map<string, string[]>();
  for (const prefix of normalizedPrefixes) {
    let matchedAny = false;
    for (const row of allSealed) {
      checkDeadline(deadline);
      const experimentId = String(row.experiment_id);
      if (!matchesExperimentPrefix(experimentId, prefix)) continue;
      matchedAny = true;
      const list = byExperiment.get(experimentId) ?? [];
      const runId = String(row.run_id);
      if (!list.includes(runId)) list.push(runId);
      byExperiment.set(experimentId, list);
    }
    if (!matchedAny) {
      throw new RunStorageError("run-not-found", `No sealed Runs match experiment prefix "${prefix}"`);
    }
  }

  const selectedRunIds = new Set<string>();
  const bindingsStmt = recordStatement(
    source,
    `SELECT e.eval_id, e.attempt_ordinal
     FROM ne19_bindings b
     JOIN ne19_planned_attempts e ON e.run_id=b.run_id AND e.slot_id=b.slot_id
     WHERE b.run_id=?`,
  );

  for (const [, runIds] of byExperiment) {
    const coveredCells = new Set<string>();
    for (let index = 0; index < runIds.length; index++) {
      checkDeadline(deadline);
      const runId = runIds[index]!;
      const bindings = bindingsStmt.all(runId);
      let addsCoverage = index === 0;
      for (const binding of bindings) {
        const cellKey = `${String(binding.eval_id)}\u0000${String(binding.attempt_ordinal)}`;
        if (!coveredCells.has(cellKey)) {
          coveredCells.add(cellKey);
          addsCoverage = true;
        }
      }
      if (addsCoverage) selectedRunIds.add(runId);
    }
  }

  return {
    runIds: [...selectedRunIds],
    experimentIds: [...byExperiment.keys()].sort(),
  };
}

interface ExportSelection {
  readonly runIds: readonly string[];
  readonly experimentIds: readonly string[];
  readonly closure: readonly string[];
}

function selectExport(
  source: RecordDatabase,
  selected: readonly string[],
  experimentPrefixes: readonly string[],
  deadline: number,
): ExportSelection {
  const fromExperiments =
    experimentPrefixes.length > 0
      ? selectExperimentExportRuns(source, experimentPrefixes, deadline)
      : { runIds: [], experimentIds: [] };
  const runIds = [...new Set([...selected, ...fromExperiments.runIds])];
  if (runIds.length === 0) throw new RunStorageError("run-not-found", "Export requires at least one matching Run");
  return { runIds, experimentIds: fromExperiments.experimentIds, closure: selectedClosure(source, runIds, deadline) };
}

/** Says why a store that holds only archives cannot export the selection: it is unknown, or has no full evidence. */
export function refuseArchivedExport(
  path: string,
  selected: readonly string[],
  experimentPrefixes: readonly string[],
  deadline: number,
): void {
  const source = openRecordReader(path);
  try {
    selectExport(source, selected, experimentPrefixes, deadline);
  } finally {
    closeRecordDatabase(source);
  }
}

export function exportRunsOnConnection(
  source: RecordDatabase,
  selected: readonly string[],
  path: string,
  deadline: number,
  experimentPrefixes: readonly string[] = [],
  publicExport?: PublicExportConfig,
) {
  let effectiveSelected: readonly string[] = [];
  let exportedExperimentIds: readonly string[] = [];
  const target = openRecordWriter(path);
  try {
    source.db.exec("BEGIN");
    try {
      const { runIds, experimentIds, closure } = selectExport(source, selected, experimentPrefixes, deadline);
      effectiveSelected = runIds;
      merge(source, target, effectiveSelected, deadline, publicExport);
      const expSet = new Set<string>(experimentIds);
      const expStmt = recordStatement(source, "SELECT experiment_id FROM ne19_runs WHERE run_id=?");
      for (const runId of closure) {
        const row = expStmt.get(runId);
        if (row !== undefined) expSet.add(String(row.experiment_id));
      }
      exportedExperimentIds = [...expSet].sort();
    } finally {
      source.db.exec("ROLLBACK");
    }
  } finally {
    closeRecordDatabase(target);
  }
  if (!makeProjectDatabasePortable(path))
    throw sqliteError("record-command-conflict", "export-runs", "Export could not become portable");
  const reader = openRecordReader(path);
  try {
    validatePortableRecordDatabase(reader, deadline);
  } finally {
    closeRecordDatabase(reader);
  }
  return { runIds: [...effectiveSelected], experimentIds: exportedExperimentIds };
}
