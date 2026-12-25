// @concord-file
// @concord-implements docs/feature/result-retention/data-model.md
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Result, Schema } from "effect";
import { encodeAttemptLocator, parseAttemptLocator } from "../../attempt-locator.ts";
import type { AttemptId } from "../model/identifiers.ts";
import { executionTracesRecordCollection } from "../family/execution-traces/definition.ts";
import {
  executionTraceIndexRecordCollection,
  ExecutionTraceIndexRecordSchema,
} from "../family/execution-traces/index-definition.ts";
import { ExecutionTraceIndexProjection } from "../family/execution-traces/index-projection.ts";
import {
  ExecutionTraceArchiveRecordSchema,
  ExecutionTraceStoredRecordSchema,
} from "../family/execution-traces/schema.ts";
import { recordStatement, requiredRecordRow, type RecordDatabase } from "./database.ts";
import { sqliteError } from "./errors.ts";
import {
  collectionItemContentJoin,
  contentMetadata,
  readCollectionItemPage,
  requireCollectionItemStorage,
  verifyStoredAttachmentInventory,
} from "./pages.ts";
import {
  bytes,
  digestBytes,
  integer,
  oneOf,
  optionalInteger,
  optionalText,
  selectRows,
  text,
  type Row,
} from "./rows.ts";
import {
  attachmentId as recordAttachmentId,
  attachmentLogicalIdentity,
  CanonicalTupleHash,
  collectionItemLogicalIdentity,
  contentId as recordContentId,
} from "./seal.ts";
import { RECORD_SQLITE_MAX_PAGE_ROWS, RECORD_SQLITE_VALIDATION_DEADLINE_MS } from "./types.ts";

const encoder = new TextEncoder();
const OWNER_KINDS = ["run", "attempt", "grading"] as const;

type Owner =
  | { readonly kind: "run"; readonly runId: string }
  | { readonly kind: "attempt"; readonly attemptId: string }
  | { readonly kind: "grading"; readonly attemptId: string; readonly gradingId: string };

function incomplete(operation: string, message: string): never {
  throw sqliteError("record-seal-incomplete", operation, message);
}

/** `a` is ne19_attachments. */
function ownedBy(owner: Owner): { readonly sql: string; readonly parameters: readonly string[] } {
  switch (owner.kind) {
    case "run":
      return { sql: "a.run_id=? AND a.owner_kind='run'", parameters: [owner.runId] };
    case "attempt":
      return { sql: "a.attempt_id=? AND a.grading_id IS NULL", parameters: [owner.attemptId] };
    case "grading":
      return { sql: "a.attempt_id=? AND a.grading_id=?", parameters: [owner.attemptId, owner.gradingId] };
  }
}

function attachmentClosureDigest(connection: RecordDatabase, row: Row): string {
  const id = text(row, "attachment_id");
  const canonicalDigest = optionalText(row, "canonical_digest");
  if (canonicalDigest === undefined) incomplete("seal-closure", `Attachment ${id} was never finished`);
  const hash = new CanonicalTupleHash("niceeval.record.attachment-closure").add(
    text(row, "family"),
    optionalInteger(row, "family_revision") ?? null,
    canonicalDigest,
  );
  for (const reference of recordStatement(
    connection,
    `SELECT target_owner_kind,target_family,reference_digest FROM ne19_attachment_references
    WHERE attachment_id=? ORDER BY ordinal`,
  ).iterate(id))
    hash.add(
      "reference",
      text(reference, "target_owner_kind"),
      text(reference, "target_family"),
      text(reference, "reference_digest"),
    );
  for (const item of recordStatement(
    connection,
    "SELECT canonical_digest FROM ne19_collection_items WHERE attachment_id=? ORDER BY ordinal",
  ).iterate(id))
    hash.add("item", text(item, "canonical_digest"));
  for (const content of recordStatement(
    connection,
    `SELECT logical_handle,byte_length,overall_digest FROM ne19_contents
    WHERE attachment_id=? ORDER BY logical_handle`,
  ).iterate(id)) {
    if (content.overall_digest === null)
      incomplete("seal-closure", `Content ${text(content, "logical_handle")} was never finished`);
    hash.add(
      "content",
      text(content, "logical_handle"),
      integer(content, "byte_length"),
      text(content, "overall_digest"),
    );
  }
  return hash.digest();
}

function addAttachments(connection: RecordDatabase, hash: CanonicalTupleHash, owner: Owner): string {
  const { sql, parameters } = ownedBy(owner);
  for (const row of selectRows(
    connection,
    `SELECT a.attachment_id,a.family,a.family_revision,a.canonical_digest FROM ne19_attachments a
    WHERE ${sql} ORDER BY a.family`,
    ...parameters,
  ))
    hash.add("attachment", text(row, "family"), attachmentClosureDigest(connection, row));
  return hash.digest();
}

/** Revisions, writer generations and phases are storage facts, so equal content has equal digests in every store. */
export function attemptClosureDigest(connection: RecordDatabase, attemptId: string, outcome: string): string {
  const row = requiredRecordRow(
    recordStatement(connection, "SELECT attempt_locator,run_id,slot_id FROM ne19_attempts WHERE attempt_id=?").get(
      attemptId,
    ),
  );
  return addAttachments(
    connection,
    new CanonicalTupleHash("niceeval.record.attempt-closure").add(
      attemptId,
      text(row, "attempt_locator"),
      text(row, "run_id"),
      text(row, "slot_id"),
      outcome,
    ),
    { kind: "attempt", attemptId },
  );
}

export function gradingClosureDigest(
  connection: RecordDatabase,
  attemptId: string,
  gradingId: string,
  skip: { readonly reason: string; readonly truncated: boolean } | undefined,
): string {
  const row = requiredRecordRow(
    recordStatement(
      connection,
      `SELECT run_id,grading_identity_digest,cause,base_grading_id FROM ne19_gradings
      WHERE attempt_id=? AND grading_id=?`,
    ).get(attemptId, gradingId),
  );
  return addAttachments(
    connection,
    new CanonicalTupleHash("niceeval.record.grading-closure").add(
      attemptId,
      gradingId,
      text(row, "run_id"),
      text(row, "grading_identity_digest"),
      text(row, "cause"),
      optionalText(row, "base_grading_id") ?? null,
      skip === undefined ? null : encoder.encode(skip.reason),
      skip?.truncated === true ? 1 : 0,
    ),
    { kind: "grading", attemptId, gradingId },
  );
}

/** Requires every planned position to have one binding or one absence. */
export function runSealDigest(
  connection: RecordDatabase,
  runId: string,
  terminal: { readonly state: string; readonly completedAt: string },
): string {
  const run = requiredRecordRow(
    recordStatement(
      connection,
      `SELECT source,invocation_id,experiment_id,context_payload,started_at,
      (SELECT count(*) FROM ne19_planned_attempts WHERE run_id=r.run_id) planned,
      (SELECT count(*) FROM ne19_bindings WHERE run_id=r.run_id) bound,
      (SELECT count(*) FROM ne19_absences WHERE run_id=r.run_id) absent,
      (SELECT count(*) FROM ne19_bindings JOIN ne19_absences USING(run_id,slot_id) WHERE run_id=r.run_id) both
      FROM ne19_runs r WHERE run_id=?`,
    ).get(runId),
  );
  const planned = integer(run, "planned");
  const bound = integer(run, "bound");
  const absent = integer(run, "absent");
  if (integer(run, "both") !== 0 || bound + absent !== planned)
    incomplete("seal-run", `Run ${runId} does not have exactly one result or absence per planned Attempt`);
  const hash = new CanonicalTupleHash("niceeval.record.run-seal").add(
    runId,
    text(run, "source"),
    text(run, "invocation_id"),
    text(run, "experiment_id"),
    digestBytes(bytes(run, "context_payload")),
    text(run, "started_at"),
    terminal.completedAt,
    terminal.state,
    planned,
  );
  for (const row of recordStatement(
    connection,
    `SELECT slot_id,eval_id,attempt_ordinal,execution_identity_digest,grading_identity_digest,runs_agent
    FROM ne19_planned_attempts WHERE run_id=? ORDER BY ordinal`,
  ).iterate(runId))
    hash.add(
      text(row, "slot_id"),
      text(row, "eval_id"),
      integer(row, "attempt_ordinal"),
      text(row, "execution_identity_digest"),
      text(row, "grading_identity_digest"),
      integer(row, "runs_agent"),
    );
  hash.add(bound);
  for (const row of recordStatement(
    connection,
    `SELECT b.slot_id,b.action,b.attempt_id,b.grading_id,a.closure_digest attempt_digest,g.closure_digest grading_digest
    FROM ne19_bindings b JOIN ne19_attempts a ON a.attempt_id=b.attempt_id
    JOIN ne19_gradings g ON g.attempt_id=b.attempt_id AND g.grading_id=b.grading_id
    WHERE b.run_id=? ORDER BY b.slot_id`,
  ).iterate(runId))
    hash.add(
      text(row, "slot_id"),
      text(row, "action"),
      text(row, "attempt_id"),
      text(row, "grading_id"),
      text(row, "attempt_digest"),
      text(row, "grading_digest"),
    );
  hash.add(absent);
  for (const row of recordStatement(
    connection,
    "SELECT slot_id,reason FROM ne19_absences WHERE run_id=? ORDER BY slot_id",
  ).iterate(runId))
    hash.add(text(row, "slot_id"), text(row, "reason"));
  return addAttachments(connection, hash, { kind: "run", runId });
}

/** `a` is the referring Attachment and `ref` its reference. */
const REFERENCE_MISSING = `NOT CASE ref.target_owner_kind
  WHEN 'run' THEN EXISTS (SELECT 1 FROM ne19_attachments t WHERE t.run_id=a.run_id AND t.owner_kind='run'
    AND t.family=ref.target_family AND t.canonical_payload IS NOT NULL)
  WHEN 'attempt' THEN a.owner_kind!='run' AND EXISTS (SELECT 1 FROM ne19_attachments t
    WHERE t.attempt_id=a.attempt_id AND t.grading_id IS NULL
    AND t.family=ref.target_family AND t.canonical_payload IS NOT NULL)
  ELSE a.owner_kind='grading' AND EXISTS (SELECT 1 FROM ne19_attachments t
    WHERE t.attempt_id=a.attempt_id AND t.grading_id=a.grading_id
    AND t.family=ref.target_family AND t.canonical_payload IS NOT NULL) END`;

/** `c` is a Content. Chunk lengths come from row headers, so this never loads Content bytes. */
const CONTENT_INCOMPLETE = `(c.chunk_count IS NULL OR
  c.chunk_count!=(SELECT count(*) FROM ne19_content_chunks k WHERE k.content_id=c.content_id) OR
  c.byte_length!=(SELECT coalesce(sum(length(k.bytes)),0) FROM ne19_content_chunks k WHERE k.content_id=c.content_id))`;

/**
 * A Run Attachment refers only to its Run. An Attempt refers to its Run and itself. A grading refers to the Run
 * that published it, its Attempt and itself, never to the Run that executed the Attempt.
 */
function requireReferences(
  connection: RecordDatabase,
  owner: Owner | { readonly kind: "written-by"; readonly runId: string },
  targets: "own" | "all",
): void {
  const { sql, parameters } =
    owner.kind === "written-by" ? { sql: "a.run_id=?", parameters: [owner.runId] } : ownedBy(owner);
  const missing = recordStatement(
    connection,
    `SELECT a.family,ref.target_owner_kind,ref.target_family FROM ne19_attachments a
    JOIN ne19_attachment_references ref ON ref.attachment_id=a.attachment_id
    WHERE ${sql} ${targets === "own" ? "AND ref.target_owner_kind!='run'" : ""} AND ${REFERENCE_MISSING} LIMIT 1`,
  ).get(...parameters);
  if (missing !== undefined)
    incomplete(
      "seal-closure",
      `${text(missing, "family")} refers to missing ${text(missing, "target_owner_kind")} family ${text(missing, "target_family")}`,
    );
}

function requireCompleteContents(connection: RecordDatabase, owner: Owner): void {
  const { sql, parameters } = ownedBy(owner);
  const broken = recordStatement(
    connection,
    `SELECT a.family,c.logical_handle FROM ne19_attachments a JOIN ne19_contents c ON c.attachment_id=a.attachment_id
    WHERE ${sql} AND ${CONTENT_INCOMPLETE} LIMIT 1`,
  ).get(...parameters);
  if (broken !== undefined)
    incomplete("seal-closure", `${text(broken, "family")} Content ${text(broken, "logical_handle")} is incomplete`);
}

/** The structural checks a writer passes before its owner freezes. */
export function requireSealableOwner(connection: RecordDatabase, owner: Exclude<Owner, { kind: "run" }>): void {
  requireReferences(connection, owner, "own");
  requireCompleteContents(connection, owner);
}

/** A closing Run also proves the Run families its Attempts and gradings refer to. */
export function requireSealableRun(connection: RecordDatabase, runId: string): void {
  requireReferences(connection, { kind: "written-by", runId }, "all");
  requireCompleteContents(connection, { kind: "run", runId });
}

export interface MissingAttachment {
  /** Absent when the Run itself owns the Attachment that needs it. */
  readonly attemptLocator?: string;
  readonly family: string;
}

/**
 * What keeps an unfinished Run from ever closing: families that its published results or finished Run Attachments
 * need, and their incomplete Contents. Unpublished rows do not count, because recovery discards them.
 */
export function missingAttachments(connection: RecordDatabase, runId: string): readonly MissingAttachment[] {
  const kept = `a.run_id=? AND CASE a.owner_kind
    WHEN 'run' THEN a.canonical_payload IS NOT NULL
    WHEN 'attempt' THEN (SELECT phase FROM ne19_attempts WHERE attempt_id=a.attempt_id)='published'
    ELSE (SELECT phase FROM ne19_gradings WHERE attempt_id=a.attempt_id AND grading_id=a.grading_id)='published' END`;
  return recordStatement(
    connection,
    `SELECT (SELECT attempt_locator FROM ne19_attempts WHERE attempt_id=m.attempt_id) attempt_locator,m.family FROM (
      SELECT a.attempt_id,ref.target_family family FROM ne19_attachments a
      JOIN ne19_attachment_references ref ON ref.attachment_id=a.attachment_id
      WHERE ${kept} AND ${REFERENCE_MISSING}
      UNION SELECT a.attempt_id,a.family FROM ne19_attachments a
      JOIN ne19_contents c ON c.attachment_id=a.attachment_id WHERE ${kept} AND ${CONTENT_INCOMPLETE}
    ) m ORDER BY 1,2`,
  )
    .all(runId, runId)
    .map((row) => {
      const attemptLocator = optionalText(row, "attempt_locator");
      return { ...(attemptLocator === undefined ? {} : { attemptLocator }), family: text(row, "family") };
    });
}

export function requireAttemptLocator(attemptId: string, locator: string, operation: string): void {
  if (!parseAttemptLocator(locator).valid || encodeAttemptLocator(attemptId as AttemptId) !== locator) {
    throw sqliteError(
      "record-content-invalid",
      operation,
      `Attempt ${attemptId} locator is not its canonical projection`,
    );
  }
}

const decodeTraceRecord = Schema.decodeUnknownResult(ExecutionTraceStoredRecordSchema, { onExcessProperty: "error" });
const decodeTraceIndexRecord = Schema.decodeUnknownResult(ExecutionTraceIndexRecordSchema, {
  onExcessProperty: "error",
});
const decodeTraceArchive = Schema.decodeUnknownResult(ExecutionTraceArchiveRecordSchema, { onExcessProperty: "error" });

function* storedTraceItems(
  connection: RecordDatabase,
  attachmentId: string,
  deadlineEpochMs: number | undefined,
): Generator<{ readonly ordinal: number; readonly value: unknown }> {
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  let after = -1;
  for (;;) {
    if (deadlineEpochMs !== undefined && Date.now() > deadlineEpochMs) {
      throw sqliteError(
        "record-resource-limit-exceeded",
        "verify-execution-trace-index",
        "Trace validation deadline expired.",
      );
    }
    const page = readCollectionItemPage(connection, attachmentId, after, RECORD_SQLITE_MAX_PAGE_ROWS, true);
    for (const item of page.items) {
      if (
        item.ordinal !== ++after ||
        createHash("sha256").update(item.canonicalBytes).digest("hex") !== item.canonicalDigest ||
        item.logicalIdentity !== collectionItemLogicalIdentity(item.ordinal, item.canonicalDigest)
      )
        throw new Error("Execution trace collection row identity is invalid.");
      yield { ordinal: item.ordinal, value: JSON.parse(utf8.decode(item.canonicalBytes)) };
    }
    if (page.nextOrdinal === null) break;
  }
}

/** Rebuilds the companion mapping from the same owner's canonical rows for both publication and hostile import. */
export function verifyAttemptExecutionTraceIndex(
  connection: RecordDatabase,
  attemptId: string,
  deadlineEpochMs?: number,
): void {
  const ownerAttachments = recordStatement(
    connection,
    "SELECT attachment_id,family FROM ne19_attachments WHERE owner_kind='attempt' AND attempt_id=? AND family IN (?,?)",
  ).all(attemptId, executionTracesRecordCollection.family, executionTraceIndexRecordCollection.family);
  const fact = ownerAttachments.find(({ family }) => family === executionTracesRecordCollection.family);
  const index = ownerAttachments.find(({ family }) => family === executionTraceIndexRecordCollection.family);
  if (fact === undefined && index === undefined) return;
  try {
    if (fact === undefined) throw new Error("Execution trace index has no owning trace collection.");
    const facts = storedTraceItems(connection, text(fact, "attachment_id"), deadlineEpochMs);
    if (index === undefined) {
      for (const { value } of facts) {
        if (typeof value !== "object" || value === null) continue;
        const kind = Reflect.get(value, "kind");
        if (kind === "scope" || (kind === "trace-header" && Reflect.has(value, "index"))) {
          throw new Error("Execution trace declares a published index but its companion is missing.");
        }
        if (
          kind === "trace-header" &&
          Reflect.has(value, "archive") &&
          Result.isFailure(decodeTraceArchive(Reflect.get(value, "archive")))
        ) {
          throw new Error("Execution trace archive envelope is invalid.");
        }
      }
      return;
    }
    const projection = new ExecutionTraceIndexProjection();
    try {
      for (const { ordinal, value } of facts) {
        const record = decodeTraceRecord(value);
        if (Result.isFailure(record)) throw new Error("Execution trace record envelope is invalid.");
        projection.add(record.success, ordinal);
      }
      if (projection.finish() !== "published") {
        throw new Error("Execution trace index companion has no matching header declaration.");
      }
      const expected = projection.rows();
      for (const { value } of storedTraceItems(connection, text(index, "attachment_id"), deadlineEpochMs)) {
        const actual = decodeTraceIndexRecord(value);
        const next = expected.next();
        if (Result.isFailure(actual) || next.done || !isDeepStrictEqual(actual.success, next.value)) {
          throw new Error("Execution trace index does not match its canonical records.");
        }
      }
      if (!expected.next().done) throw new Error("Execution trace index is missing expected mappings.");
    } finally {
      projection.close();
    }
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "record-resource-limit-exceeded") throw cause;
    throw sqliteError(
      "record-content-invalid",
      "verify-execution-trace-index",
      cause instanceof Error ? cause.message : "Execution trace index validation failed.",
    );
  }
}

function verifyWrittenAttachments(connection: RecordDatabase, runId: string): void {
  const attachments = recordStatement(
    connection,
    `SELECT attachment_id,owner_kind,attempt_id,grading_id,family,family_revision,logical_identity,
    canonical_payload,canonical_digest,logical_inventory,inventory_digest FROM ne19_attachments WHERE run_id=?`,
  ).iterate(runId);
  for (const attachment of attachments) {
    const attachmentId = text(attachment, "attachment_id");
    if (digestBytes(bytes(attachment, "canonical_payload")) !== text(attachment, "canonical_digest"))
      incomplete("verify-seal", `attachment ${attachmentId} payload digest is invalid`);
    verifyStoredAttachmentInventory(connection, attachment);
    const expectedAttachmentId = recordAttachmentId({
      runId,
      owner: oneOf(attachment, "owner_kind", OWNER_KINDS),
      attemptId: optionalText(attachment, "attempt_id"),
      gradingId: optionalText(attachment, "grading_id"),
      family: text(attachment, "family"),
    });
    const expectedLogicalIdentity = attachmentLogicalIdentity(
      attachmentId,
      text(attachment, "canonical_digest"),
      text(attachment, "inventory_digest"),
    );
    if (
      attachmentId !== expectedAttachmentId ||
      text(attachment, "logical_identity") !== expectedLogicalIdentity ||
      (attachment.family_revision !== null && integer(attachment, "family_revision") < 1)
    ) {
      throw sqliteError(
        "record-seal-incomplete",
        "verify-seal",
        `attachment ${attachmentId} logical identity is invalid`,
      );
    }
    for (const [label, counts] of [
      [
        "reference",
        recordStatement(
          connection,
          "SELECT count(*) AS count,min(ordinal) AS minimum,max(ordinal) AS maximum FROM ne19_attachment_references WHERE attachment_id=?",
        ).get(attachmentId),
      ],
      [
        "collection item",
        recordStatement(
          connection,
          "SELECT count(*) AS count,min(ordinal) AS minimum,max(ordinal) AS maximum FROM ne19_collection_items WHERE attachment_id=?",
        ).get(attachmentId),
      ],
    ] as const) {
      const decoded = requiredRecordRow(counts);
      const count = integer(decoded, "count");
      if (
        count > 0 &&
        (optionalInteger(decoded, "minimum") !== 0 || optionalInteger(decoded, "maximum") !== count - 1)
      ) {
        throw sqliteError(
          "record-seal-incomplete",
          "verify-seal",
          `attachment ${attachmentId} ${label} ordinals are not contiguous`,
        );
      }
    }
  }
  const items = recordStatement(
    connection,
    `SELECT i.attachment_id,i.ordinal,i.logical_identity,i.canonical_payload,i.canonical_digest,c.content_id,
    c.logical_handle,c.byte_length,c.overall_digest,c.chunk_count FROM ne19_collection_items i
    JOIN ne19_attachments a ON a.attachment_id=i.attachment_id ${collectionItemContentJoin} WHERE a.run_id=?`,
  ).iterate(runId);
  for (const item of items) {
    requireCollectionItemStorage(
      bytes(item, "canonical_payload"),
      text(item, "canonical_digest"),
      item.content_id === null ? undefined : contentMetadata(item),
    );
    const expected = collectionItemLogicalIdentity(integer(item, "ordinal"), text(item, "canonical_digest"));
    if (text(item, "logical_identity") !== expected) {
      throw sqliteError(
        "record-seal-incomplete",
        "verify-seal",
        `collection item ${text(item, "attachment_id")}/${integer(item, "ordinal")} logical identity is invalid`,
      );
    }
  }
  for (const reference of recordStatement(
    connection,
    `SELECT r.canonical_payload,r.reference_digest FROM ne19_attachment_references r
    JOIN ne19_attachments a ON a.attachment_id=r.attachment_id WHERE a.run_id=?`,
  ).iterate(runId))
    if (digestBytes(bytes(reference, "canonical_payload")) !== text(reference, "reference_digest"))
      incomplete("verify-seal", `Run ${runId} has an invalid Attachment reference digest`);
  const contents = recordStatement(
    connection,
    `SELECT c.content_id,c.attachment_id,c.logical_handle,c.byte_length,c.overall_digest,c.chunk_count FROM ne19_contents c
    JOIN ne19_attachments a ON a.attachment_id=c.attachment_id WHERE a.run_id=?`,
  ).iterate(runId);
  for (const content of contents) {
    const contentId = text(content, "content_id");
    const expectedContentId = recordContentId(text(content, "attachment_id"), text(content, "logical_handle"));
    if (contentId !== expectedContentId)
      throw sqliteError("record-seal-incomplete", "verify-seal", `content ${contentId} logical handle is invalid`);
    const hash = createHash("sha256");
    let byteLength = 0;
    let ordinal = 0;
    const chunks = recordStatement(
      connection,
      "SELECT ordinal,bytes,chunk_digest FROM ne19_content_chunks WHERE content_id=? ORDER BY ordinal",
    ).iterate(contentId);
    for (const chunk of chunks) {
      if (integer(chunk, "ordinal") !== ordinal)
        throw sqliteError("record-seal-incomplete", "verify-seal", `content ${contentId} chunk ordinals are invalid`);
      const value = bytes(chunk, "bytes");
      if (digestBytes(value) !== text(chunk, "chunk_digest"))
        throw sqliteError("record-seal-incomplete", "verify-seal", `content ${contentId}/${ordinal} digest is invalid`);
      hash.update(value);
      byteLength += value.byteLength;
      ordinal += 1;
    }
    if (
      ordinal !== integer(content, "chunk_count") ||
      byteLength !== integer(content, "byte_length") ||
      hash.digest("hex") !== text(content, "overall_digest")
    ) {
      throw sqliteError("record-seal-incomplete", "verify-seal", `content ${contentId} whole digest is invalid`);
    }
  }
}

/** Rechecks one closed Run from stored bytes up to its seal digest. */
export function verifyClosedRun(connection: RecordDatabase, runId: string, deadlineEpochMs?: number): void {
  const run = requiredRecordRow(
    recordStatement(
      connection,
      `SELECT terminal_state,completed_at,seal_digest,created_revision,close_revision,
      (SELECT revision FROM ne19_run_publication_clock WHERE singleton=1) clock FROM ne19_runs WHERE run_id=?`,
    ).get(runId),
  );
  const state = text(run, "terminal_state");
  const created = integer(run, "created_revision");
  const closed = integer(run, "close_revision");
  if (closed > integer(run, "clock")) incomplete("verify-seal", `Run ${runId} closed after the publication clock`);
  verifyWrittenAttachments(connection, runId);
  requireSealableRun(connection, runId);
  const requireRevision = (row: Row, field: string): void => {
    const revision = integer(row, field);
    if (revision <= created || revision > closed)
      incomplete("verify-seal", `Run ${runId} has a revision outside its lifetime`);
  };
  for (const attempt of selectRows(
    connection,
    `SELECT attempt_id,attempt_locator,phase,outcome,closure_digest,published_revision
    FROM ne19_attempts WHERE run_id=?`,
    runId,
  )) {
    const attemptId = text(attempt, "attempt_id");
    if (text(attempt, "phase") !== "published") incomplete("verify-seal", `Attempt ${attemptId} was never published`);
    requireRevision(attempt, "published_revision");
    requireAttemptLocator(attemptId, text(attempt, "attempt_locator"), "verify-seal");
    if (attemptClosureDigest(connection, attemptId, text(attempt, "outcome")) !== text(attempt, "closure_digest"))
      incomplete("verify-seal", `Attempt ${attemptId} closure digest is invalid`);
    verifyAttemptExecutionTraceIndex(connection, attemptId, deadlineEpochMs);
  }
  for (const grading of selectRows(
    connection,
    `SELECT attempt_id,grading_id,skip_reason,skip_reason_truncated,phase,closure_digest,published_revision
    FROM ne19_gradings WHERE run_id=?`,
    runId,
  )) {
    const gradingId = text(grading, "grading_id");
    if (text(grading, "phase") !== "published") incomplete("verify-seal", `Grading ${gradingId} was never published`);
    requireRevision(grading, "published_revision");
    const reason = optionalText(grading, "skip_reason");
    const digest = gradingClosureDigest(
      connection,
      text(grading, "attempt_id"),
      gradingId,
      reason === undefined ? undefined : { reason, truncated: integer(grading, "skip_reason_truncated") === 1 },
    );
    if (digest !== text(grading, "closure_digest"))
      incomplete("verify-seal", `Grading ${gradingId} closure digest is invalid`);
  }
  const misbound = recordStatement(
    connection,
    `SELECT b.slot_id FROM ne19_bindings b JOIN ne19_attempts a ON a.attempt_id=b.attempt_id
    JOIN ne19_gradings g ON g.attempt_id=b.attempt_id AND g.grading_id=b.grading_id
    JOIN ne19_planned_attempts p ON p.run_id=b.run_id AND p.slot_id=b.slot_id
    WHERE b.run_id=? AND NOT CASE b.action
      WHEN 'executed' THEN g.grading_identity_digest=p.grading_identity_digest AND a.run_id=b.run_id AND a.slot_id=b.slot_id AND g.run_id=b.run_id AND g.cause='executed'
        AND a.published_revision=b.binding_revision AND g.published_revision=b.binding_revision
      WHEN 'regraded' THEN g.grading_identity_digest=p.grading_identity_digest AND g.run_id=b.run_id AND g.cause!='executed'
        AND a.published_revision<b.binding_revision AND g.published_revision=b.binding_revision
      ELSE a.run_id!=b.run_id AND g.run_id!=b.run_id
        AND a.published_revision<=g.published_revision AND g.published_revision<b.binding_revision END
    UNION ALL SELECT a.slot_id FROM ne19_attempts a WHERE a.run_id=? AND NOT EXISTS
      (SELECT 1 FROM ne19_bindings b WHERE b.run_id=a.run_id AND b.attempt_id=a.attempt_id AND b.action='executed')
    UNION ALL SELECT g.grading_id FROM ne19_gradings g WHERE g.run_id=? AND NOT EXISTS
      (SELECT 1 FROM ne19_bindings b WHERE b.run_id=g.run_id AND b.attempt_id=g.attempt_id AND b.grading_id=g.grading_id)
    UNION ALL SELECT slot_id FROM ne19_absences WHERE run_id=? AND absence_revision!=? LIMIT 1`,
  ).get(runId, runId, runId, runId, closed);
  if (misbound !== undefined) incomplete("verify-seal", `Run ${runId} publications do not match its bindings`);
  for (const binding of selectRows(connection, "SELECT binding_revision FROM ne19_bindings WHERE run_id=?", runId))
    requireRevision(binding, "binding_revision");
  if (runSealDigest(connection, runId, { state, completedAt: text(run, "completed_at") }) !== text(run, "seal_digest"))
    incomplete("verify-seal", `Run ${runId} seal digest is invalid`);
}

/** Returns the number of closed Runs. */
export function verifyAllClosedRuns(
  connection: RecordDatabase,
  requireClosedOnly = false,
  deadlineEpochMs = Date.now() + RECORD_SQLITE_VALIDATION_DEADLINE_MS,
): number {
  const checkDeadline = (): void => {
    if (!Number.isSafeInteger(deadlineEpochMs) || Date.now() >= deadlineEpochMs) {
      throw sqliteError("record-resource-limit-exceeded", "verify-database", "Record validation exceeded its deadline");
    }
  };
  checkDeadline();
  const integrity = recordStatement(connection, "PRAGMA quick_check(1)").get();
  checkDeadline();
  if (integrity === undefined || text(integrity, "quick_check") !== "ok") {
    throw sqliteError("record-database-invalid", "verify-database", "SQLite quick_check failed");
  }
  const foreignKeyViolation = recordStatement(connection, "PRAGMA foreign_key_check").get();
  checkDeadline();
  if (foreignKeyViolation !== undefined)
    throw sqliteError("record-database-invalid", "verify-database", "foreign key check failed");
  let closed = 0;
  for (const row of selectRows(connection, "SELECT run_id,terminal_state FROM ne19_runs ORDER BY run_id")) {
    checkDeadline();
    const runId = text(row, "run_id");
    if (row.terminal_state === null) {
      if (requireClosedOnly)
        throw sqliteError("record-database-invalid", "verify-database", `database contains unpublished run ${runId}`);
      continue;
    }
    closed += 1;
    verifyClosedRun(connection, runId, deadlineEpochMs);
  }
  checkDeadline();
  return closed;
}
