// @concord-file
// @concord-implements docs/feature/result-retention/architecture.md
import { createHash } from "node:crypto";
import { parseAttemptLocator } from "../../attempt-locator.ts";
import { ATTEMPT_OUTCOMES, GRADING_CAUSES } from "../model/core.ts";
import { RUN_ABSENCE_REASONS } from "../../run/protocol.ts";
import {
  ATTACHMENT_INVENTORY_HANDLE,
  ATTACHMENT_PAYLOAD_HANDLE,
  COLLECTION_ITEM_CONTENT_PREFIX,
  collectionItemContentHandle,
  readAttachmentInventory,
} from "./attachment-payload.ts";
import {
  attemptClosureDigest,
  gradingClosureDigest,
  requireAttemptLocator,
  requireSealableOwner,
  verifyAttemptExecutionTraceIndex,
} from "./closure.ts";
import { recordStatement, requiredRecordRow, type RecordDatabase } from "./database.ts";
import { sqliteError } from "./errors.ts";
import {
  collectionItemContentJoin,
  contentMetadata,
  readContentChunkPage,
  readContentMetadata,
  READABLE_ATTACHMENT_SQL,
  READABLE_RUN_SQL,
  requireAttachmentInventory,
  requireCollectionItemStorage,
} from "./pages.ts";
import {
  bytes,
  bytesEqual,
  integer,
  oneOf,
  optionalInteger,
  optionalText,
  requireBytesDigest,
  requireDigest,
  requireIdentity,
  requireOrdinal,
  selectRows,
  text,
  transferableBytes,
  type Row,
} from "./rows.ts";
import {
  attachmentId as recordAttachmentId,
  attachmentLogicalIdentity,
  collectionItemLogicalIdentity,
  contentId as recordContentId,
} from "./seal.ts";
import { withImmediateTransaction } from "./transaction.ts";
import {
  RECORD_SQLITE_CHUNK_BYTES,
  RECORD_SQLITE_MAX_PAGE_ROWS,
  RECORD_SQLITE_MAX_PUBLISH_BYTES,
  RECORD_SQLITE_MAX_PUBLISH_ROWS,
  RECORD_SQLITE_MAX_ROW_BYTES,
  RECORD_SQLITE_VALIDATION_DEADLINE_MS,
  type AdmitAttachmentInput,
  type AdmitAttemptInput,
  type AdmitContentInput,
  type AdmitGradingInput,
  type AppendContentChunksInput,
  type AppendRunSourcesInput,
  type AttemptLocatorCandidates,
  type DiscardAttemptInput,
  type DiscardGradingInput,
  type FinalizeAttachmentInput,
  type FinalizedAttachmentMetadata,
  type PersistedMember,
  type PublishedSealedRun,
  type SealAttemptInput,
  type SealedAttachmentMetadata,
  type SealedClosure,
  type SealedRunCore,
  type SealedRunCutoff,
  type SealedRunSummary,
  type SealedRunSummaryPage,
  type SealGradingInput,
  type SourceBarrierCandidate,
  type SourceBarrierRequest,
  type StageAttachmentReferencesInput,
  type StageCollectionItemsInput,
  type StageContentBatchInput,
} from "./types.ts";

export { readCollectionItemPage, readContentChunkPage } from "./pages.ts";

const BINDING_ACTIONS = ["executed", "regraded", "carried", "accepted"] as const;

const OWNER_KINDS = ["run", "attempt", "grading"] as const;
const RUN_SOURCES = ["executed", "archive"] as const;

function conflict(operation: string, message: string): never {
  throw sqliteError("record-command-conflict", operation, message);
}

function assertBoundedBatch(operation: string, rowCount: number, byteCount: number): void {
  if (
    !Number.isSafeInteger(rowCount) ||
    rowCount < 0 ||
    !Number.isSafeInteger(byteCount) ||
    byteCount < 0 ||
    rowCount > RECORD_SQLITE_MAX_PUBLISH_ROWS ||
    byteCount > RECORD_SQLITE_MAX_PUBLISH_BYTES
  ) {
    throw sqliteError(
      "record-resource-limit-exceeded",
      operation,
      `staging batch exceeds its bound (${rowCount} rows, ${byteCount} bytes)`,
    );
  }
}

function assertBoundedRow(operation: string, field: string, value: Uint8Array): void {
  if (value.byteLength > RECORD_SQLITE_MAX_ROW_BYTES) {
    throw sqliteError(
      "record-resource-limit-exceeded",
      operation,
      `${field} exceeds the ${RECORD_SQLITE_MAX_ROW_BYTES} byte row ceiling`,
    );
  }
}

/** Every staging write proves that its writer still owns an active Run. Recovery replaces the generation. */
function assertRunFence(connection: RecordDatabase, runId: string, writerGeneration: string, operation: string): void {
  const barrier = recordStatement(connection, "SELECT barrier_state FROM ne19_record_metadata WHERE singleton=1").get();
  if (barrier === undefined || text(barrier, "barrier_state") !== "open")
    conflict(operation, "ProjectDatabase writer barrier is not open");
  if (
    recordStatement(
      connection,
      "SELECT 1 FROM ne19_runs WHERE run_id=? AND terminal_state IS NULL AND writer_generation=?",
    ).get(runId, writerGeneration) === undefined
  )
    conflict(operation, `Run ${runId} admission fence is missing or changed`);
}

function assertAttachmentFence(
  connection: RecordDatabase,
  runId: string,
  attachmentId: string,
  operation: string,
): void {
  const row = recordStatement(
    connection,
    `SELECT a.run_id,CASE a.owner_kind WHEN 'run' THEN 'staging'
      WHEN 'attempt' THEN (SELECT phase FROM ne19_attempts WHERE attempt_id=a.attempt_id)
      ELSE (SELECT phase FROM ne19_gradings WHERE attempt_id=a.attempt_id AND grading_id=a.grading_id) END phase
    FROM ne19_attachments a WHERE a.attachment_id=?`,
  ).get(attachmentId);
  if (row === undefined || text(row, "run_id") !== runId || text(row, "phase") !== "staging")
    conflict(operation, `Attachment ${attachmentId} is not writable by Run ${runId}`);
}

export function admitAttempt(connection: RecordDatabase, input: AdmitAttemptInput): void {
  requireIdentity(input.attemptId, "attemptId");
  requireAttemptLocator(input.attemptId, input.attemptLocator, "admit-attempt");
  withImmediateTransaction(connection, input.deadlineEpochMs, "admit-attempt", () => {
    assertRunFence(connection, input.runId, input.writerGeneration, "admit-attempt");
    if (
      recordStatement(connection, "SELECT 1 FROM ne19_planned_attempts WHERE run_id=? AND slot_id=?").get(
        input.runId,
        input.slotId,
      ) === undefined
    )
      conflict("admit-attempt", `Run ${input.runId} does not plan Slot ${input.slotId}`);
    recordStatement(
      connection,
      `INSERT OR IGNORE INTO ne19_attempts(attempt_id,attempt_locator,run_id,slot_id,writer_generation,phase)
      VALUES (?,?,?,?,?,'staging')`,
    ).run(input.attemptId, input.attemptLocator, input.runId, input.slotId, input.writerGeneration);
    const stored = requiredRecordRow(
      recordStatement(connection, "SELECT run_id,slot_id,phase FROM ne19_attempts WHERE attempt_id=?").get(
        input.attemptId,
      ),
    );
    if (
      text(stored, "run_id") !== input.runId ||
      text(stored, "slot_id") !== input.slotId ||
      text(stored, "phase") !== "staging"
    )
      conflict("admit-attempt", `Attempt ${input.attemptId} conflicts with its durable admission`);
    // The Agent starts only after this commit. The staging row cannot prove that later, because recovery deletes it.
    recordStatement(
      connection,
      "UPDATE ne19_planned_attempts SET runs_agent=1 WHERE run_id=? AND slot_id=? AND runs_agent=0",
    ).run(input.runId, input.slotId);
  });
}

/** Unpublished content belongs to its writer, so abandoning it leaves no row behind. */
export function discardAttempt(connection: RecordDatabase, input: DiscardAttemptInput): void {
  withImmediateTransaction(connection, input.deadlineEpochMs, "discard-attempt", () => {
    assertRunFence(connection, input.runId, input.writerGeneration, "discard-attempt");
    recordStatement(connection, "DELETE FROM ne19_gradings WHERE attempt_id=? AND run_id=? AND phase!='published'").run(
      input.attemptId,
      input.runId,
    );
    recordStatement(connection, "DELETE FROM ne19_attempts WHERE attempt_id=? AND run_id=? AND phase!='published'").run(
      input.attemptId,
      input.runId,
    );
  });
}

export function admitGrading(connection: RecordDatabase, input: AdmitGradingInput): void {
  requireIdentity(input.gradingId, "gradingId");
  requireDigest(input.gradingIdentityDigest, "gradingIdentityDigest");
  withImmediateTransaction(connection, input.deadlineEpochMs, "admit-grading", () => {
    assertRunFence(connection, input.runId, input.writerGeneration, "admit-grading");
    const attempt = recordStatement(connection, "SELECT run_id,phase FROM ne19_attempts WHERE attempt_id=?").get(
      input.attemptId,
    );
    if (attempt === undefined) conflict("admit-grading", `Attempt ${input.attemptId} is not stored`);
    if (input.cause === "executed") {
      // The first grading becomes visible together with its own Attempt.
      if (text(attempt, "run_id") !== input.runId || text(attempt, "phase") === "published")
        conflict("admit-grading", `Attempt ${input.attemptId} already has its first grading`);
    } else if (
      input.baseGradingId === undefined ||
      recordStatement(
        connection,
        "SELECT 1 FROM ne19_gradings WHERE attempt_id=? AND grading_id=? AND phase='published'",
      ).get(input.attemptId, input.baseGradingId) === undefined
    )
      conflict("admit-grading", `Attempt ${input.attemptId} has no published grading to regrade`);
    recordStatement(
      connection,
      `INSERT OR IGNORE INTO ne19_gradings(attempt_id,grading_id,run_id,writer_generation,grading_identity_digest,
      cause,base_grading_id,phase) VALUES (?,?,?,?,?,?,?,'staging')`,
    ).run(
      input.attemptId,
      input.gradingId,
      input.runId,
      input.writerGeneration,
      input.gradingIdentityDigest,
      input.cause,
      input.baseGradingId ?? null,
    );
    const stored = requiredRecordRow(
      recordStatement(
        connection,
        `SELECT run_id,grading_identity_digest,cause,base_grading_id,phase FROM ne19_gradings
        WHERE attempt_id=? AND grading_id=?`,
      ).get(input.attemptId, input.gradingId),
    );
    if (
      text(stored, "run_id") !== input.runId ||
      text(stored, "grading_identity_digest") !== input.gradingIdentityDigest ||
      text(stored, "cause") !== input.cause ||
      optionalText(stored, "base_grading_id") !== input.baseGradingId ||
      text(stored, "phase") !== "staging"
    )
      conflict("admit-grading", `Grading ${input.gradingId} conflicts with its durable admission`);
  });
}

export function discardGrading(connection: RecordDatabase, input: DiscardGradingInput): void {
  withImmediateTransaction(connection, input.deadlineEpochMs, "discard-grading", () => {
    assertRunFence(connection, input.runId, input.writerGeneration, "discard-grading");
    recordStatement(
      connection,
      "DELETE FROM ne19_gradings WHERE attempt_id=? AND grading_id=? AND run_id=? AND phase!='published'",
    ).run(input.attemptId, input.gradingId, input.runId);
  });
}

/** Freezes an execution. Nothing becomes readable until its publication transaction. */
export function sealAttempt(connection: RecordDatabase, input: SealAttemptInput): SealedClosure {
  const sealed = withImmediateTransaction(connection, input.deadlineEpochMs, "seal-attempt", () => {
    assertRunFence(connection, input.runId, input.writerGeneration, "seal-attempt");
    const stored = recordStatement(
      connection,
      "SELECT run_id,phase,outcome,closure_digest FROM ne19_attempts WHERE attempt_id=?",
    ).get(input.attemptId);
    if (stored === undefined || text(stored, "run_id") !== input.runId || text(stored, "phase") === "published")
      conflict("seal-attempt", `Attempt ${input.attemptId} is not staged by Run ${input.runId}`);
    if (text(stored, "phase") === "sealing") {
      if (text(stored, "outcome") !== input.outcome)
        conflict("seal-attempt", `Attempt ${input.attemptId} is already sealed with another outcome`);
      return { closureDigest: text(stored, "closure_digest") };
    }
    requireSealableOwner(connection, { kind: "attempt", attemptId: input.attemptId });
    const closureDigest = attemptClosureDigest(connection, input.attemptId, input.outcome);
    recordStatement(
      connection,
      "UPDATE ne19_attempts SET phase='sealing',outcome=?,closure_digest=? WHERE attempt_id=?",
    ).run(input.outcome, closureDigest, input.attemptId);
    return { closureDigest };
  });
  // Frozen rows can be verified without holding the write lock.
  verifyAttemptExecutionTraceIndex(connection, input.attemptId, input.deadlineEpochMs);
  return sealed;
}

export function sealGrading(connection: RecordDatabase, input: SealGradingInput): SealedClosure {
  return withImmediateTransaction(connection, input.deadlineEpochMs, "seal-grading", () => {
    assertRunFence(connection, input.runId, input.writerGeneration, "seal-grading");
    const stored = recordStatement(
      connection,
      `SELECT g.run_id,g.phase,g.skip_reason,g.skip_reason_truncated,g.closure_digest,a.phase attempt_phase
      FROM ne19_gradings g JOIN ne19_attempts a ON a.attempt_id=g.attempt_id WHERE g.attempt_id=? AND g.grading_id=?`,
    ).get(input.attemptId, input.gradingId);
    if (stored === undefined || text(stored, "run_id") !== input.runId || text(stored, "phase") === "published")
      conflict("seal-grading", `Grading ${input.gradingId} is not staged by Run ${input.runId}`);
    if (text(stored, "attempt_phase") === "staging")
      conflict("seal-grading", `Attempt ${input.attemptId} must be sealed before its grading`);
    if (text(stored, "phase") === "sealing") {
      if (
        optionalText(stored, "skip_reason") !== input.skip?.reason ||
        (integer(stored, "skip_reason_truncated") === 1) !== (input.skip?.truncated ?? false)
      )
        conflict("seal-grading", `Grading ${input.gradingId} is already sealed with another result`);
      return { closureDigest: text(stored, "closure_digest") };
    }
    requireSealableOwner(connection, { kind: "grading", attemptId: input.attemptId, gradingId: input.gradingId });
    const closureDigest = gradingClosureDigest(connection, input.attemptId, input.gradingId, input.skip);
    recordStatement(
      connection,
      `UPDATE ne19_gradings SET phase='sealing',skip_reason=?,skip_reason_truncated=?,closure_digest=?
      WHERE attempt_id=? AND grading_id=?`,
    ).run(
      input.skip?.reason ?? null,
      input.skip?.truncated === true ? 1 : 0,
      closureDigest,
      input.attemptId,
      input.gradingId,
    );
    return { closureDigest };
  });
}

export function admitAttachment(connection: RecordDatabase, input: AdmitAttachmentInput): void {
  requireIdentity(input.family, "family");
  if (
    (input.ownerKind === "run") !== (input.ownerAttemptId === undefined) ||
    (input.ownerKind === "grading") !== (input.ownerGradingId !== undefined) ||
    input.attachmentId !==
      recordAttachmentId({
        runId: input.runId,
        owner: input.ownerKind,
        attemptId: input.ownerAttemptId,
        gradingId: input.ownerGradingId,
        family: input.family,
      })
  )
    throw sqliteError("record-content-invalid", "admit-attachment", "attachment owner does not match its identity");
  withImmediateTransaction(connection, input.deadlineEpochMs, "admit-attachment", () => {
    assertRunFence(connection, input.runId, input.writerGeneration, "admit-attachment");
    if (input.ownerKind !== "run") {
      const owner =
        input.ownerKind === "attempt"
          ? recordStatement(connection, "SELECT run_id,phase FROM ne19_attempts WHERE attempt_id=?").get(
              input.ownerAttemptId!,
            )
          : recordStatement(
              connection,
              "SELECT run_id,phase FROM ne19_gradings WHERE attempt_id=? AND grading_id=?",
            ).get(input.ownerAttemptId!, input.ownerGradingId!);
      if (owner === undefined || text(owner, "run_id") !== input.runId || text(owner, "phase") !== "staging")
        conflict("admit-attachment", `${input.ownerKind} owner is not writable`);
    }
    // The identity covers the Run, owner and family, so only the revision can differ on a retry.
    recordStatement(
      connection,
      `INSERT OR IGNORE INTO ne19_attachments(attachment_id,owner_kind,run_id,attempt_id,grading_id,family,family_revision)
      VALUES (?,?,?,?,?,?,?)`,
    ).run(
      input.attachmentId,
      input.ownerKind,
      input.runId,
      input.ownerAttemptId ?? null,
      input.ownerGradingId ?? null,
      input.family,
      input.familyRevision ?? null,
    );
    const stored = recordStatement(
      connection,
      "SELECT family_revision FROM ne19_attachments WHERE attachment_id=?",
    ).get(input.attachmentId);
    if (stored === undefined || optionalInteger(stored, "family_revision") !== input.familyRevision)
      conflict("admit-attachment", `Attachment ${input.attachmentId} conflicts with its durable admission`);
  });
}

function requireAttachmentMetadata(operation: string, attachment: FinalizedAttachmentMetadata): void {
  requireBytesDigest(attachment.canonicalBytes, attachment.canonicalDigest, `attachment ${attachment.attachmentId}`);
  requireAttachmentInventory(
    attachment.logicalInventoryBytes,
    attachment.inventoryDigest,
    attachment.contents.find(({ logicalHandle }) => logicalHandle === ATTACHMENT_INVENTORY_HANDLE),
  );
  assertBoundedRow(operation, `attachment ${attachment.attachmentId}`, attachment.canonicalBytes);
  assertBoundedRow(operation, `attachment ${attachment.attachmentId} inventory`, attachment.logicalInventoryBytes);
  if (
    attachment.logicalIdentity !==
    attachmentLogicalIdentity(attachment.attachmentId, attachment.canonicalDigest, attachment.inventoryDigest)
  )
    throw sqliteError("record-content-invalid", operation, "attachment logical identity is invalid");
}

function writeAttachmentMetadata(connection: RecordDatabase, attachment: FinalizedAttachmentMetadata): void {
  recordStatement(
    connection,
    `UPDATE ne19_attachments SET logical_identity=?,canonical_payload=?,canonical_digest=?,logical_inventory=?,
    inventory_digest=? WHERE attachment_id=?`,
  ).run(
    attachment.logicalIdentity,
    attachment.canonicalBytes,
    attachment.canonicalDigest,
    attachment.logicalInventoryBytes,
    attachment.inventoryDigest,
    attachment.attachmentId,
  );
}

/** An Attachment is finished once, by its writer, before its owner seals. */
export function finalizeAttachment(connection: RecordDatabase, input: FinalizeAttachmentInput): void {
  const { attachment } = input;
  requireAttachmentMetadata("finalize-attachment", attachment);
  withImmediateTransaction(connection, input.deadlineEpochMs, "finalize-attachment", () => {
    assertRunFence(connection, input.runId, input.writerGeneration, "finalize-attachment");
    assertAttachmentFence(connection, input.runId, attachment.attachmentId, "finalize-attachment");
    const contents = selectRows(
      connection,
      `SELECT content_id,logical_handle,byte_length,overall_digest,chunk_count FROM ne19_contents
      WHERE attachment_id=? AND logical_handle NOT GLOB '${COLLECTION_ITEM_CONTENT_PREFIX}*'`,
      attachment.attachmentId,
    );
    const declared = new Map(attachment.contents.map((content) => [content.logicalHandle, content]));
    if (
      contents.length !== attachment.contents.length ||
      contents.some((row) => {
        const content = declared.get(text(row, "logical_handle"));
        return (
          content === undefined ||
          content.contentId !== text(row, "content_id") ||
          content.byteLength !== optionalInteger(row, "byte_length") ||
          content.digest !== optionalText(row, "overall_digest") ||
          content.chunkCount !== optionalInteger(row, "chunk_count")
        );
      })
    )
      conflict("finalize-attachment", `Attachment ${attachment.attachmentId} Content differs from its inventory`);
    const stored = requiredRecordRow(
      recordStatement(connection, "SELECT logical_identity FROM ne19_attachments WHERE attachment_id=?").get(
        attachment.attachmentId,
      ),
    );
    const identity = optionalText(stored, "logical_identity");
    if (identity === undefined) writeAttachmentMetadata(connection, attachment);
    else if (identity !== attachment.logicalIdentity)
      conflict("finalize-attachment", `Attachment ${attachment.attachmentId} is already finished`);
  });
}

/** Install a Sources manifest and its newly staged Content together, before the Attempt or grading is published. */
export function appendRunSources(connection: RecordDatabase, input: AppendRunSourcesInput): void {
  const { attachment } = input;
  const targetId = recordAttachmentId({
    runId: input.runId,
    owner: "run",
    attemptId: undefined,
    gradingId: undefined,
    family: "niceeval.sources",
  });
  const stagingId = recordAttachmentId({
    runId: input.runId,
    owner: input.gradingId === undefined ? "attempt" : "grading",
    attemptId: input.attemptId,
    gradingId: input.gradingId,
    family: "niceeval.sources",
  });
  if (attachment.attachmentId !== targetId || input.stagingAttachmentId !== stagingId)
    throw sqliteError("record-command-conflict", "append-run-sources", "Sources owner admission differs");
  requireAttachmentMetadata("append-run-sources", attachment);
  assertBoundedBatch(
    "append-run-sources",
    2,
    attachment.canonicalBytes.byteLength + attachment.logicalInventoryBytes.byteLength,
  );
  withImmediateTransaction(connection, input.deadlineEpochMs, "append-run-sources", () => {
    assertRunFence(connection, input.runId, input.writerGeneration, "append-run-sources");
    const owner =
      input.gradingId === undefined
        ? recordStatement(connection, "SELECT phase FROM ne19_attempts WHERE run_id=? AND attempt_id=?").get(
            input.runId,
            input.attemptId,
          )
        : recordStatement(
            connection,
            "SELECT phase FROM ne19_gradings WHERE run_id=? AND attempt_id=? AND grading_id=?",
          ).get(input.runId, input.attemptId, input.gradingId);
    const previous = recordStatement(
      connection,
      "SELECT logical_identity FROM ne19_attachments WHERE attachment_id=?",
    ).get(targetId);
    if (
      owner === undefined ||
      text(owner, "phase") !== "staging" ||
      previous === undefined ||
      optionalText(previous, "logical_identity") !== input.expectedLogicalIdentity
    )
      throw sqliteError("record-command-conflict", "append-run-sources", "Sources append generation changed");
    // Only host transport metadata is replaced. Source item Content is immutable.
    recordStatement(connection, "DELETE FROM ne19_contents WHERE attachment_id=? AND logical_handle IN (?,?)").run(
      targetId,
      ATTACHMENT_PAYLOAD_HANDLE,
      ATTACHMENT_INVENTORY_HANDLE,
    );
    const staged = recordStatement(
      connection,
      "SELECT content_id,logical_handle,byte_length,overall_digest,chunk_count FROM ne19_contents WHERE attachment_id=?",
    ).all(stagingId);
    for (const content of staged) {
      const id = recordContentId(targetId, text(content, "logical_handle"));
      recordStatement(
        connection,
        "INSERT INTO ne19_contents(content_id,attachment_id,logical_handle,byte_length,overall_digest,chunk_count) VALUES (?,?,?,?,?,?)",
      ).run(
        id,
        targetId,
        text(content, "logical_handle"),
        integer(content, "byte_length"),
        text(content, "overall_digest"),
        integer(content, "chunk_count"),
      );
      recordStatement(connection, "UPDATE ne19_content_chunks SET content_id=? WHERE content_id=?").run(
        id,
        text(content, "content_id"),
      );
    }
    writeAttachmentMetadata(connection, attachment);
    recordStatement(connection, "DELETE FROM ne19_attachments WHERE attachment_id=?").run(stagingId);
  });
}

export function stageContentBatch(connection: RecordDatabase, input: StageContentBatchInput): void {
  let rows = 0;
  let bytes = 0;
  for (const command of input.commands) {
    rows += 1;
    if (command.kind === "append") {
      rows += command.chunks.length;
      for (const chunk of command.chunks) bytes += chunk.bytes.byteLength;
    }
  }
  assertBoundedBatch("stage-content-batch", rows, bytes);
  withImmediateTransaction(connection, input.deadlineEpochMs, "stage-content-batch", () => {
    for (const command of input.commands) {
      const operation = {
        ...command,
        runId: input.runId,
        writerGeneration: input.writerGeneration,
        deadlineEpochMs: input.deadlineEpochMs,
      };
      if (operation.kind === "admit") admitContentInTransaction(connection, operation);
      else appendContentChunksInTransaction(connection, operation);
    }
  });
}

export function admitContent(connection: RecordDatabase, input: AdmitContentInput): void {
  withImmediateTransaction(connection, input.deadlineEpochMs, "admit-content", () => {
    admitContentInTransaction(connection, input);
  });
}

function admitContentInTransaction(connection: RecordDatabase, input: AdmitContentInput): void {
  requireIdentity(input.contentId, "contentId");
  requireIdentity(input.logicalHandle, "logicalHandle");
  assertRunFence(connection, input.runId, input.writerGeneration, "admit-content");
  assertAttachmentFence(connection, input.runId, input.attachmentId, "admit-content");
  recordStatement(
    connection,
    `INSERT OR IGNORE INTO ne19_contents(content_id,attachment_id,logical_handle,byte_length,overall_digest,chunk_count)
    VALUES (?,?,?,NULL,NULL,NULL)`,
  ).run(input.contentId, input.attachmentId, input.logicalHandle);
  const stored = recordStatement(
    connection,
    "SELECT attachment_id,logical_handle FROM ne19_contents WHERE content_id=?",
  ).get(input.contentId);
  if (
    stored === undefined ||
    text(stored, "attachment_id") !== input.attachmentId ||
    text(stored, "logical_handle") !== input.logicalHandle
  ) {
    throw sqliteError(
      "record-command-conflict",
      "admit-content",
      `Content ${input.contentId} conflicts with its durable admission`,
    );
  }
}

export function stageAttachmentReferences(connection: RecordDatabase, input: StageAttachmentReferencesInput): void {
  for (const reference of input.references) {
    requireBytesDigest(
      reference.canonicalBytes,
      reference.referenceDigest,
      `reference ${input.attachmentId}/${reference.ordinal}`,
    );
    assertBoundedRow(
      "stage-references",
      `reference ${input.attachmentId}/${reference.ordinal}`,
      reference.canonicalBytes,
    );
  }
  assertBoundedBatch(
    "stage-references",
    input.references.length,
    input.references.reduce((sum, value) => sum + value.canonicalBytes.byteLength, 0),
  );
  withImmediateTransaction(connection, input.deadlineEpochMs, "stage-references", () => {
    assertRunFence(connection, input.runId, input.writerGeneration, "stage-references");
    assertAttachmentFence(connection, input.runId, input.attachmentId, "stage-references");
    for (const reference of input.references) {
      const stored = recordStatement(
        connection,
        `SELECT target_owner_kind,target_family,canonical_payload,reference_digest FROM ne19_attachment_references
        WHERE attachment_id=? AND ordinal=?`,
      ).get(input.attachmentId, reference.ordinal);
      if (stored === undefined) {
        const count = requiredRecordRow(
          recordStatement(
            connection,
            "SELECT count(*) AS count FROM ne19_attachment_references WHERE attachment_id=?",
          ).get(input.attachmentId),
        );
        if (reference.ordinal !== integer(count, "count"))
          throw sqliteError(
            "record-command-conflict",
            "stage-references",
            "reference batch does not extend the committed prefix",
          );
        recordStatement(
          connection,
          `INSERT INTO ne19_attachment_references(attachment_id,ordinal,target_owner_kind,target_family,canonical_payload,reference_digest)
          VALUES (?,?,?,?,?,?)`,
        ).run(
          input.attachmentId,
          reference.ordinal,
          reference.owner,
          reference.family,
          reference.canonicalBytes,
          reference.referenceDigest,
        );
      } else if (
        text(stored, "target_owner_kind") !== reference.owner ||
        text(stored, "target_family") !== reference.family ||
        text(stored, "reference_digest") !== reference.referenceDigest ||
        !bytesEqual(bytes(stored, "canonical_payload"), reference.canonicalBytes)
      )
        throw sqliteError(
          "record-command-conflict",
          "stage-references",
          `Reference ${input.attachmentId}/${reference.ordinal} conflicts with its committed retry`,
        );
    }
  });
}

export function stageCollectionItems(connection: RecordDatabase, input: StageCollectionItemsInput): void {
  for (const item of input.items) {
    requireCollectionItemStorage(
      item.canonicalBytes,
      item.canonicalDigest,
      readContentMetadata(connection, input.attachmentId, collectionItemContentHandle(item.ordinal)),
    );
    assertBoundedRow("stage-collection-items", `item ${input.attachmentId}/${item.ordinal}`, item.canonicalBytes);
    const expectedLogicalIdentity = collectionItemLogicalIdentity(item.ordinal, item.canonicalDigest);
    if (item.logicalIdentity !== expectedLogicalIdentity) {
      throw sqliteError(
        "record-content-invalid",
        "stage-collection-items",
        `Item ${input.attachmentId}/${item.ordinal} logical identity is invalid`,
      );
    }
  }
  assertBoundedBatch(
    "stage-collection-items",
    input.items.length,
    input.items.reduce((sum, value) => sum + value.canonicalBytes.byteLength, 0),
  );
  withImmediateTransaction(connection, input.deadlineEpochMs, "stage-collection-items", () => {
    assertRunFence(connection, input.runId, input.writerGeneration, "stage-collection-items");
    assertAttachmentFence(connection, input.runId, input.attachmentId, "stage-collection-items");
    // The immediate transaction owns this prefix until commit. Counting for
    // every appended item rescans a growing collection quadratically.
    const count = requiredRecordRow(
      recordStatement(
        connection,
        "SELECT coalesce(max(ordinal) + 1, 0) AS count FROM ne19_collection_items WHERE attachment_id=?",
      ).get(input.attachmentId),
    );
    let nextOrdinal = integer(count, "count");
    for (const item of input.items) {
      const stored = recordStatement(
        connection,
        `SELECT logical_identity,canonical_payload,canonical_digest FROM ne19_collection_items
        WHERE attachment_id=? AND ordinal=?`,
      ).get(input.attachmentId, item.ordinal);
      if (stored === undefined) {
        if (item.ordinal !== nextOrdinal)
          throw sqliteError(
            "record-command-conflict",
            "stage-collection-items",
            "collection batch does not extend the committed prefix",
          );
        recordStatement(
          connection,
          `INSERT INTO ne19_collection_items(attachment_id,ordinal,logical_identity,canonical_payload,canonical_digest)
          VALUES (?,?,?,?,?)`,
        ).run(input.attachmentId, item.ordinal, item.logicalIdentity, item.canonicalBytes, item.canonicalDigest);
        nextOrdinal += 1;
      } else if (
        text(stored, "logical_identity") !== item.logicalIdentity ||
        text(stored, "canonical_digest") !== item.canonicalDigest ||
        !bytesEqual(bytes(stored, "canonical_payload"), item.canonicalBytes)
      )
        throw sqliteError(
          "record-command-conflict",
          "stage-collection-items",
          `Item ${input.attachmentId}/${item.ordinal} conflicts with its committed retry`,
        );
    }
  });
}

export function appendContentChunks(connection: RecordDatabase, input: AppendContentChunksInput): void {
  withImmediateTransaction(connection, input.deadlineEpochMs, "append-content-chunks", () => {
    appendContentChunksInTransaction(connection, input);
  });
}

function appendContentChunksInTransaction(connection: RecordDatabase, input: AppendContentChunksInput): void {
  assertBoundedBatch(
    "append-content-chunks",
    input.chunks.length,
    input.chunks.reduce((sum, value) => sum + value.bytes.byteLength, 0),
  );
  const completion = input.completion;
  if (completion !== undefined) {
    requireOrdinal(completion.byteLength, "Content byte length");
    requireOrdinal(completion.chunkCount, "Content chunk count");
    requireDigest(completion.digest, "Content digest");
  }
  let previousOrdinal: number | undefined;
  for (const chunk of input.chunks) {
    requireOrdinal(chunk.ordinal, `content ${input.contentId} chunk ordinal`);
    if (previousOrdinal !== undefined && chunk.ordinal !== previousOrdinal + 1) {
      throw sqliteError("record-content-invalid", "append-content-chunks", "content chunk batch is not sequential");
    }
    previousOrdinal = chunk.ordinal;
    if (chunk.bytes.byteLength > RECORD_SQLITE_CHUNK_BYTES)
      throw sqliteError(
        "record-resource-limit-exceeded",
        "append-content-chunks",
        "content chunk exceeds durable row ceiling",
      );
    requireBytesDigest(chunk.bytes, chunk.chunkDigest, `content chunk ${input.contentId}/${chunk.ordinal}`);
  }
  assertRunFence(connection, input.runId, input.writerGeneration, "append-content-chunks");
  const metadata = recordStatement(
    connection,
    "SELECT attachment_id,byte_length,overall_digest,chunk_count FROM ne19_contents WHERE content_id=?",
  ).get(input.contentId);
  if (metadata === undefined) conflict("append-content-chunks", "Content admission is missing");
  assertAttachmentFence(connection, input.runId, text(metadata, "attachment_id"), "append-content-chunks");
  for (const chunk of input.chunks) {
    const stored = recordStatement(
      connection,
      "SELECT bytes,chunk_digest FROM ne19_content_chunks WHERE content_id=? AND ordinal=?",
    ).get(input.contentId, chunk.ordinal);
    if (stored === undefined) {
      const count = requiredRecordRow(
        recordStatement(
          connection,
          "SELECT coalesce(max(ordinal) + 1, 0) AS count FROM ne19_content_chunks WHERE content_id=?",
        ).get(input.contentId),
      );
      if (metadata.chunk_count !== null || chunk.ordinal !== integer(count, "count"))
        throw sqliteError(
          "record-command-conflict",
          "append-content-chunks",
          "Content batch does not extend the committed prefix",
        );
      recordStatement(
        connection,
        "INSERT INTO ne19_content_chunks(content_id,ordinal,bytes,chunk_digest) VALUES (?,?,?,?)",
      ).run(input.contentId, chunk.ordinal, chunk.bytes, chunk.chunkDigest);
    } else if (text(stored, "chunk_digest") !== chunk.chunkDigest || !bytesEqual(bytes(stored, "bytes"), chunk.bytes)) {
      throw sqliteError(
        "record-command-conflict",
        "append-content-chunks",
        `Chunk ${input.contentId}/${chunk.ordinal} conflicts with its committed retry`,
      );
    }
  }
  if (completion !== undefined) {
    const prefix = requiredRecordRow(
      recordStatement(
        connection,
        "SELECT coalesce(max(ordinal) + 1, 0) AS count FROM ne19_content_chunks WHERE content_id=?",
      ).get(input.contentId),
    );
    if (
      integer(prefix, "count") !== completion.chunkCount ||
      (metadata.chunk_count !== null &&
        (integer(metadata, "chunk_count") !== completion.chunkCount ||
          integer(metadata, "byte_length") !== completion.byteLength ||
          text(metadata, "overall_digest") !== completion.digest))
    ) {
      throw sqliteError(
        "record-command-conflict",
        "append-content-chunks",
        "Content completion differs from its committed prefix",
      );
    }
    if (metadata.chunk_count === null) {
      recordStatement(
        connection,
        "UPDATE ne19_contents SET byte_length=?,overall_digest=?,chunk_count=? WHERE content_id=?",
      ).run(completion.byteLength, completion.digest, completion.chunkCount, input.contentId);
    }
  }
}

const LOGICAL_SEAL_SQL = `coalesce(r.seal_digest,'published:' || (SELECT max(revision) FROM (
  SELECT max(published_revision) revision FROM ne19_attempts WHERE run_id=r.run_id
  UNION ALL SELECT max(published_revision) FROM ne19_gradings WHERE run_id=r.run_id)))`;

/** Summary metadata never materializes Attachment payload or collection rows. */
export function readSealedRunSummary(connection: RecordDatabase, runId: string): SealedRunSummary | undefined {
  const row = recordStatement(
    connection,
    `WITH visible(attachment_id) AS MATERIALIZED (SELECT a.attachment_id FROM ne19_attachments a
      JOIN ne19_runs r ON r.run_id=a.run_id WHERE a.run_id=? AND ${READABLE_ATTACHMENT_SQL})
    SELECT r.run_id,r.writer_generation,r.started_at,${LOGICAL_SEAL_SQL} logical_seal_identity,
    (SELECT count(*) FROM ne19_planned_attempts WHERE run_id=r.run_id) slot_count,
    (SELECT count(*) FROM ne19_bindings WHERE run_id=r.run_id)+
      (SELECT count(*) FROM ne19_absences WHERE run_id=r.run_id) member_count,
    (SELECT count(*) FROM ne19_attempts WHERE run_id=r.run_id AND phase='published') attempt_count,
    (SELECT count(*) FROM visible) attachment_count,
    (SELECT count(*) FROM ne19_contents JOIN visible USING(attachment_id)) content_count,
    (SELECT coalesce(sum(byte_length),0) FROM ne19_contents JOIN visible USING(attachment_id)) content_bytes
    FROM ne19_runs r WHERE r.run_id=? AND ${READABLE_RUN_SQL}`,
  ).get(runId, runId);
  if (row === undefined) return undefined;
  return {
    runId: text(row, "run_id"),
    writerGeneration: optionalText(row, "writer_generation"),
    startedAt: text(row, "started_at"),
    logicalSealIdentity: text(row, "logical_seal_identity"),
    slotCount: integer(row, "slot_count"),
    memberCount: integer(row, "member_count"),
    attemptCount: integer(row, "attempt_count"),
    attachmentCount: integer(row, "attachment_count"),
    contentCount: integer(row, "content_count"),
    contentByteLength: integer(row, "content_bytes"),
  };
}

/** Pinned publication identity, plus a metadata-only count; no Seal hashing. */
export function readSealedRunCutoff(connection: RecordDatabase, identity: string): SealedRunCutoff {
  const row = requiredRecordRow(
    recordStatement(connection, `SELECT count(*) count FROM ne19_runs r WHERE ${READABLE_RUN_SQL}`).get(),
  );
  return { identity, runCount: integer(row, "count") };
}

/** Filter lightweight Run metadata before loading any selected Core or payload. */
export function findSourceBarrierCandidate(
  connection: RecordDatabase,
  request: SourceBarrierRequest,
  cutoffRevision: number,
): SourceBarrierCandidate | undefined {
  requireIdentity(request.experimentId, "experimentId");
  requireIdentity(request.evalId, "evalId");
  if (!Number.isSafeInteger(request.attemptOrdinal) || request.attemptOrdinal < 0) {
    throw sqliteError("record-content-invalid", "find-source-barrier", "Attempt ordinal must be non-negative");
  }
  // Planned membership, including that of empty active Runs, selects the
  // barrier before any policy evidence is loaded. A position that never
  // started an Agent hides nothing until it has a result.
  const current = selectRows(
    connection,
    `SELECT r.run_id,r.created_revision FROM ne19_runs r
    WHERE r.experiment_id=? AND r.created_revision<=? AND r.run_id<>?
      AND EXISTS (SELECT 1 FROM ne19_planned_attempts s
        WHERE s.eval_id=? AND s.attempt_ordinal=? AND s.run_id=r.run_id
          AND (s.runs_agent=1 OR EXISTS (SELECT 1 FROM ne19_bindings b
            WHERE b.run_id=s.run_id AND b.slot_id=s.slot_id AND b.binding_revision<=?)))
    ORDER BY r.created_revision DESC LIMIT 1`,
    request.experimentId,
    cutoffRevision,
    request.excludeRunId ?? "",
    request.evalId,
    request.attemptOrdinal,
    cutoffRevision,
  )[0];
  return current === undefined
    ? undefined
    : { runId: text(current, "run_id"), createdRevision: integer(current, "created_revision") };
}

/** Locate adoption proofs for one exact Attempt without scanning Run Core. */
export function findAcceptedAttemptRunIds(
  connection: RecordDatabase,
  request: {
    readonly experimentId: string;
    readonly originRunId: string;
    readonly attemptId: string;
    readonly bindingRevision: number;
  },
  cutoffRevision: number,
): readonly string[] {
  return selectRows(
    connection,
    `SELECT DISTINCT b.run_id FROM ne19_bindings b JOIN ne19_runs r ON r.run_id=b.run_id
    JOIN ne19_attempts a ON a.attempt_id=b.attempt_id
    WHERE b.attempt_id=? AND a.run_id=? AND b.action='accepted'
      AND r.experiment_id=? AND b.binding_revision<=? AND b.binding_revision<=?
    ORDER BY b.run_id`,
    request.attemptId,
    request.originRunId,
    request.experimentId,
    request.bindingRevision,
    cutoffRevision,
  ).map((row) => text(row, "run_id"));
}

export function findExperimentRunIds(connection: RecordDatabase, experimentId: string): readonly string[] {
  requireIdentity(experimentId, "experimentId");
  return selectRows(
    connection,
    `SELECT r.run_id FROM ne19_runs r WHERE r.experiment_id=? AND ${READABLE_RUN_SQL} ORDER BY r.run_id`,
    experimentId,
  ).map((row) => text(row, "run_id"));
}

/**
 * Computes the stable sealed cutoff without retaining the inventory, then
 * returns one bounded page from the same caller-owned read transaction.
 */
export function readSealedRunSummaryPage(
  connection: RecordDatabase,
  afterRunId = "",
  pageSize = 100,
  expectedCutoffIdentity?: string,
  deadlineEpochMs = Date.now() + RECORD_SQLITE_VALIDATION_DEADLINE_MS,
  pinnedCutoff?: SealedRunCutoff,
): SealedRunSummaryPage {
  requireIdentity(afterRunId === "" ? "start" : afterRunId, "afterRunId");
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 256) {
    throw sqliteError("record-resource-limit-exceeded", "page-sealed-runs", "page size must be between 1 and 256");
  }
  const cutoff =
    pinnedCutoff ??
    (() => {
      const cutoffHash = createHash("sha256");
      cutoffHash.update("[");
      let runCount = 0;
      const inventory = recordStatement(
        connection,
        `SELECT r.run_id,${LOGICAL_SEAL_SQL} logical_seal_identity FROM ne19_runs r
        WHERE ${READABLE_RUN_SQL} ORDER BY r.run_id`,
      ).iterate();
      for (const row of inventory) {
        if ((runCount & 255) === 0 && Date.now() >= deadlineEpochMs) {
          throw sqliteError(
            "record-resource-limit-exceeded",
            "page-sealed-runs",
            "sealed cutoff exceeded its deadline",
          );
        }
        if (runCount > 0) cutoffHash.update(",");
        cutoffHash.update(
          JSON.stringify({ runId: text(row, "run_id"), logicalSealIdentity: text(row, "logical_seal_identity") }),
        );
        runCount += 1;
      }
      cutoffHash.update("]");
      const identity = cutoffHash.digest("hex");
      return { identity, runCount };
    })();
  const { identity, runCount } = cutoff;
  if (expectedCutoffIdentity !== undefined && expectedCutoffIdentity !== identity) {
    throw sqliteError("record-command-conflict", "page-sealed-runs", "sealed cutoff changed; restart pagination");
  }
  const pageRows = selectRows(
    connection,
    `SELECT r.run_id FROM ne19_runs r WHERE r.run_id>? AND ${READABLE_RUN_SQL} ORDER BY r.run_id LIMIT ?`,
    afterRunId,
    pageSize + 1,
  );
  const selected = pageRows.slice(0, pageSize);
  const summaries = selected.map((row) => {
    const summary = readSealedRunSummary(connection, text(row, "run_id"));
    if (summary === undefined)
      throw sqliteError(
        "record-database-invalid",
        "page-sealed-runs",
        "sealed Run disappeared inside pinned read generation",
      );
    return summary;
  });
  const nextAfterRunId = pageRows.length > pageSize && summaries.length > 0 ? summaries.at(-1)!.runId : null;
  return {
    cutoff: { identity, runCount },
    afterRunId,
    summaries,
    nextAfterRunId,
  };
}

/** Reads the indexed locator projection in batches of Run identities. */
export function findAttemptLocatorCandidates(
  connection: RecordDatabase,
  locator: string,
  candidatePageSize: number,
  includeTargets = true,
): AttemptLocatorCandidates {
  if (!parseAttemptLocator(locator).valid) {
    throw sqliteError("record-content-invalid", "find-attempt-locator", "Attempt locator is malformed");
  }
  if (!Number.isSafeInteger(candidatePageSize) || candidatePageSize < 1) {
    throw sqliteError(
      "record-resource-limit-exceeded",
      "find-attempt-locator",
      "candidate Run page size must be a positive safe integer",
    );
  }
  const pageSize = Math.min(candidatePageSize, RECORD_SQLITE_MAX_PAGE_ROWS);
  const selectOrigins = recordStatement(
    connection,
    `SELECT run_id,attempt_id FROM ne19_attempts
    WHERE attempt_locator=? AND (run_id,attempt_id)>(?,?) AND phase='published'
    ORDER BY run_id,attempt_id LIMIT ?`,
  );
  const selectTargets = recordStatement(
    connection,
    // A regraded result is readable as soon as it is published, like an executed one.
    `SELECT DISTINCT b.run_id FROM ne19_bindings b
    JOIN ne19_runs r ON r.run_id=b.run_id AND (r.terminal_state IS NOT NULL OR b.action='regraded')
    WHERE b.attempt_id=? AND b.run_id>? ORDER BY b.run_id LIMIT ?`,
  );
  const candidates: AttemptLocatorCandidates["candidates"][number][] = [];
  let originRunId = "";
  let attemptId = "";
  let originCount = 0;
  for (;;) {
    const origins = selectOrigins.all(locator, originRunId, attemptId, pageSize);
    for (const origin of origins) {
      originRunId = text(origin, "run_id");
      attemptId = text(origin, "attempt_id");
      originCount++;
      candidates.push({ locator, originRunId, attemptId, relation: "origin", runId: originRunId });
      if (!includeTargets) continue;
      let targetRunId = "";
      for (;;) {
        const targets = selectTargets.all(attemptId, targetRunId, pageSize);
        for (const target of targets) {
          targetRunId = text(target, "run_id");
          candidates.push({ locator, originRunId, attemptId, relation: "target", runId: targetRunId });
        }
        if (targets.length < pageSize) break;
      }
    }
    if (origins.length < pageSize) break;
  }
  return { locator, ambiguous: originCount > 1, candidates };
}

/** Bounded sealed Core projection. Collection item bytes and Content chunk bytes are never selected. */
type DeferredRecordRead = <A>(read: () => A) => A;

function memoRecordRead<A>(read: () => A, defer?: DeferredRecordRead): () => A {
  if (defer === undefined) {
    const value = read();
    return () => value;
  }
  let cached: { readonly value: A } | undefined;
  return () => defer(() => (cached ??= { value: read() }).value);
}

function readMembers(connection: RecordDatabase, runId: string): readonly PersistedMember[] {
  const bindings = selectRows(
    connection,
    `SELECT b.slot_id,b.action,b.attempt_id,b.grading_id,b.binding_revision,a.run_id origin_run_id,
    a.published_revision,g.run_id grading_run_id FROM ne19_bindings b
    JOIN ne19_attempts a ON a.attempt_id=b.attempt_id
    JOIN ne19_gradings g ON g.attempt_id=b.attempt_id AND g.grading_id=b.grading_id
    WHERE b.run_id=? ORDER BY b.slot_id`,
    runId,
  ).map(
    (row): PersistedMember => ({
      slotId: text(row, "slot_id"),
      action: oneOf(row, "action", BINDING_ACTIONS),
      bindingRevision: integer(row, "binding_revision"),
      attempt: {
        originRunId: text(row, "origin_run_id"),
        attemptId: text(row, "attempt_id"),
        publishedRevision: integer(row, "published_revision"),
      },
      grading: { runId: text(row, "grading_run_id"), gradingId: text(row, "grading_id") },
    }),
  );
  const absences = selectRows(
    connection,
    "SELECT slot_id,reason,absence_revision FROM ne19_absences WHERE run_id=? ORDER BY slot_id",
    runId,
  ).map(
    (row): PersistedMember => ({
      slotId: text(row, "slot_id"),
      absenceReason: oneOf(row, "reason", RUN_ABSENCE_REASONS),
      absenceRevision: integer(row, "absence_revision"),
    }),
  );
  return [...bindings, ...absences].sort((left, right) => (left.slotId < right.slotId ? -1 : 1));
}

export function readPublishedSealedRun(
  connection: RecordDatabase,
  runId: string,
  defer?: DeferredRecordRead,
): PublishedSealedRun | undefined {
  const run = recordStatement(
    connection,
    `SELECT r.run_id,r.source,r.invocation_id,r.experiment_id,r.context_payload,r.started_at,r.completed_at,
    r.writer_generation,r.created_revision,${LOGICAL_SEAL_SQL} logical_seal_identity
    FROM ne19_runs r WHERE r.run_id=? AND ${READABLE_RUN_SQL}`,
  ).get(runId);
  if (run === undefined) return undefined;
  const slots = selectRows(
    connection,
    `SELECT slot_id,ordinal,eval_id,attempt_ordinal,execution_identity_digest,grading_identity_digest,runs_agent
    FROM ne19_planned_attempts WHERE run_id=? ORDER BY ordinal`,
    runId,
  ).map((row) => ({
    slotId: text(row, "slot_id"),
    ordinal: integer(row, "ordinal"),
    evalId: text(row, "eval_id"),
    attemptOrdinal: integer(row, "attempt_ordinal"),
    executionIdentityDigest: text(row, "execution_identity_digest"),
    gradingIdentityDigest: text(row, "grading_identity_digest"),
    runsAgent: integer(row, "runs_agent") === 1,
  }));
  const attempts = selectRows(
    connection,
    `SELECT attempt_id,attempt_locator,slot_id,outcome,closure_digest,published_revision FROM ne19_attempts
    WHERE run_id=? AND phase='published' ORDER BY attempt_id`,
    runId,
  ).map((row) => ({
    attemptId: text(row, "attempt_id"),
    attemptLocator: text(row, "attempt_locator"),
    slotId: text(row, "slot_id"),
    outcome: oneOf(row, "outcome", ATTEMPT_OUTCOMES),
    closureDigest: text(row, "closure_digest"),
    publishedRevision: integer(row, "published_revision"),
  }));
  const gradings = selectRows(
    connection,
    `SELECT attempt_id,grading_id,grading_identity_digest,cause,base_grading_id,skip_reason,skip_reason_truncated,
    closure_digest,published_revision FROM ne19_gradings
    WHERE run_id=? AND phase='published' ORDER BY attempt_id,grading_id`,
    runId,
  ).map((row) => {
    const reason = optionalText(row, "skip_reason");
    return {
      attemptId: text(row, "attempt_id"),
      gradingId: text(row, "grading_id"),
      gradingIdentityDigest: text(row, "grading_identity_digest"),
      cause: oneOf(row, "cause", GRADING_CAUSES),
      baseGradingId: optionalText(row, "base_grading_id"),
      skip: reason === undefined ? undefined : { reason, truncated: integer(row, "skip_reason_truncated") === 1 },
      closureDigest: text(row, "closure_digest"),
      publishedRevision: integer(row, "published_revision"),
    };
  });
  const attachmentRows = selectRows(
    connection,
    `SELECT a.attachment_id,a.owner_kind,a.run_id,a.attempt_id,a.grading_id,a.family,a.family_revision,
    a.logical_identity,a.canonical_digest,a.inventory_digest FROM ne19_attachments a
    JOIN ne19_runs r ON r.run_id=a.run_id WHERE a.run_id=? AND ${READABLE_ATTACHMENT_SQL} ORDER BY a.attachment_id`,
    runId,
  );
  const attachments: SealedAttachmentMetadata[] = attachmentRows.map((row) => {
    const attachmentId = text(row, "attachment_id");
    const payload = memoRecordRead(() => {
      const stored = recordStatement(
        connection,
        `SELECT attachment_id,canonical_payload,logical_inventory,inventory_digest FROM ne19_attachments WHERE attachment_id=?`,
      ).get(attachmentId) as Row;
      const inventory = readContentMetadata(connection, attachmentId, ATTACHMENT_INVENTORY_HANDLE);
      const storedInventory = bytes(stored, "logical_inventory");
      if (inventory !== undefined) {
        requireAttachmentInventory(storedInventory, text(stored, "inventory_digest"), inventory);
      }
      return {
        canonicalBytes: transferableBytes(bytes(stored, "canonical_payload")),
        logicalInventoryBytes:
          inventory === undefined
            ? transferableBytes(storedInventory)
            : readAttachmentInventory(inventory, (id, after, size) =>
                readContentChunkPage(connection, id, after, size),
              ),
      };
    }, defer);
    const references = memoRecordRead(
      () =>
        selectRows(
          connection,
          `SELECT ordinal,target_owner_kind,target_family,canonical_payload,reference_digest
      FROM ne19_attachment_references WHERE attachment_id=? ORDER BY ordinal`,
          attachmentId,
        ).map((reference) => ({
          ordinal: integer(reference, "ordinal"),
          owner: oneOf(reference, "target_owner_kind", OWNER_KINDS),
          family: text(reference, "target_family"),
          canonicalBytes: transferableBytes(bytes(reference, "canonical_payload")),
          referenceDigest: text(reference, "reference_digest"),
        })),
      defer,
    );
    const contents = memoRecordRead(
      () =>
        selectRows(
          connection,
          `SELECT content_id,logical_handle,byte_length,overall_digest,chunk_count
          FROM ne19_contents WHERE attachment_id=? AND logical_handle NOT GLOB '${COLLECTION_ITEM_CONTENT_PREFIX}*'
          ORDER BY content_id`,
          attachmentId,
        ).map(contentMetadata),
      defer,
    );
    const collection = memoRecordRead(() => {
      const aggregate = recordStatement(
        connection,
        `SELECT count(*) item_count,coalesce(sum(coalesce(c.byte_length,length(i.canonical_payload))),0) item_bytes
        FROM ne19_collection_items i ${collectionItemContentJoin} WHERE i.attachment_id=?`,
      ).get(attachmentId) as Row;
      return { count: integer(aggregate, "item_count"), byteLength: integer(aggregate, "item_bytes") };
    }, defer);
    return {
      attachmentId,
      ownerKind: oneOf(row, "owner_kind", OWNER_KINDS),
      ownerRunId: text(row, "run_id"),
      ownerAttemptId: optionalText(row, "attempt_id"),
      ownerGradingId: optionalText(row, "grading_id"),
      family: text(row, "family"),
      familyRevision: optionalInteger(row, "family_revision"),
      logicalIdentity: text(row, "logical_identity"),
      get canonicalBytes() {
        return payload().canonicalBytes;
      },
      canonicalDigest: text(row, "canonical_digest"),
      get logicalInventoryBytes() {
        return payload().logicalInventoryBytes;
      },
      inventoryDigest: text(row, "inventory_digest"),
      get references() {
        return references();
      },
      get contents() {
        return contents();
      },
      get collectionItemCount() {
        return collection().count;
      },
      get collectionItemByteLength() {
        return collection().byteLength;
      },
    };
  });
  const core: SealedRunCore = {
    runId: text(run, "run_id"),
    source: oneOf(run, "source", RUN_SOURCES),
    createdRevision: integer(run, "created_revision"),
    invocationId: text(run, "invocation_id"),
    experimentId: text(run, "experiment_id"),
    contextBytes: transferableBytes(bytes(run, "context_payload")),
    writerGeneration: optionalText(run, "writer_generation"),
    startedAt: text(run, "started_at"),
    completedAt: optionalText(run, "completed_at"),
    logicalSealIdentity: text(run, "logical_seal_identity"),
    slots,
    attempts,
    gradings,
    members: readMembers(connection, runId),
    attachments,
  };
  return {
    core,
    get summary() {
      return readSealedRunSummary(connection, runId)!;
    },
  };
}

/** Inspection may defer Attachment reads within its existing pinned session. */
export function readSealedRunCore(
  connection: RecordDatabase,
  runId: string,
  defer?: DeferredRecordRead,
): SealedRunCore | undefined {
  return readPublishedSealedRun(connection, runId, defer)?.core;
}
