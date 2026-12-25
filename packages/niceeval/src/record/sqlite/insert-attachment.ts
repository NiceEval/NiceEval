import type { SQLInputValue } from "node:sqlite";
import { Result } from "effect";
import { RecordAttachmentCanonicalLimits } from "../attachment/protocol.ts";
import { canonicalizeRecordJson } from "../definition/canonical.ts";
import type { RecordAttachmentOwner } from "../model/core.ts";
import { encodeRecordJsonUtf8 } from "../writer/limits.ts";
import {
  ATTACHMENT_INLINE_BYTES,
  ATTACHMENT_INVENTORY_HANDLE,
  ATTACHMENT_PAYLOAD_HANDLE,
  attachmentInventoryPointerBytes,
  attachmentPayloadPointerBytes,
} from "./attachment-payload.ts";
import { recordStatement, type RecordDatabase } from "./database.ts";
import { sqliteError } from "./errors.ts";
import { digestBytes } from "./rows.ts";
import { attachmentLogicalIdentity, contentId } from "./seal.ts";
import { RECORD_SQLITE_CHUNK_BYTES, type PersistedContentMetadata } from "./types.ts";

export interface CompleteAttachment {
  readonly attachmentId: string;
  readonly owner: RecordAttachmentOwner;
  readonly runId: string;
  readonly attemptId: string | undefined;
  readonly gradingId: string | undefined;
  readonly family: string;
  readonly familyRevision: number | undefined;
  readonly value: unknown;
  readonly references: readonly {
    readonly owner: string;
    readonly family: string;
    readonly payload: SQLInputValue;
    readonly digest: string;
  }[];
  readonly contents: readonly { readonly logicalHandle: string; readonly bytes: Uint8Array }[];
}

export function attachmentJsonBytes(value: unknown, label: string): Uint8Array {
  const canonical = canonicalizeRecordJson(value, RecordAttachmentCanonicalLimits);
  if (Result.isFailure(canonical))
    throw sqliteError("record-content-invalid", "insert-attachment", `Failed to canonicalize ${label}`);
  return encodeRecordJsonUtf8(canonical.success);
}

/** Inserts one finished Attachment with all its rows, for writers that already hold every byte in memory. */
export function insertCompleteAttachment(target: RecordDatabase, attachment: CompleteAttachment): void {
  const { attachmentId, family } = attachment;
  const stored: { readonly meta: PersistedContentMetadata; readonly bytes: Uint8Array }[] = [];
  const store = (logicalHandle: string, bytes: Uint8Array): PersistedContentMetadata => {
    const meta = {
      contentId: contentId(attachmentId, logicalHandle),
      logicalHandle,
      byteLength: bytes.byteLength,
      digest: digestBytes(bytes),
      chunkCount: Math.ceil(bytes.byteLength / RECORD_SQLITE_CHUNK_BYTES),
    };
    stored.push({ meta, bytes });
    return meta;
  };
  for (const { logicalHandle, bytes } of attachment.contents) store(logicalHandle, bytes);
  let payload = attachmentJsonBytes(attachment.value, `${family}:${attachmentId}`);
  if (payload.byteLength > ATTACHMENT_INLINE_BYTES) {
    store(ATTACHMENT_PAYLOAD_HANDLE, payload);
    payload = attachmentPayloadPointerBytes;
  }
  const canonicalDigest = digestBytes(payload);
  let inventory = attachmentJsonBytes(
    {
      references: attachment.references.map(({ owner, family: target, digest }, ordinal) => ({
        ordinal,
        owner,
        family: target,
        digest,
      })),
      contents: stored.map(({ meta }) => meta),
    },
    `inventory:${family}:${attachmentId}`,
  );
  const inventoryDigest = digestBytes(inventory);
  if (inventory.byteLength > ATTACHMENT_INLINE_BYTES)
    inventory = attachmentInventoryPointerBytes(store(ATTACHMENT_INVENTORY_HANDLE, inventory));
  recordStatement(
    target,
    `INSERT INTO ne19_attachments(attachment_id,owner_kind,run_id,attempt_id,grading_id,family,family_revision,
      logical_identity,canonical_payload,canonical_digest,logical_inventory,inventory_digest)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    attachmentId,
    attachment.owner,
    attachment.runId,
    attachment.attemptId ?? null,
    attachment.gradingId ?? null,
    family,
    attachment.familyRevision ?? null,
    attachmentLogicalIdentity(attachmentId, canonicalDigest, inventoryDigest),
    payload,
    canonicalDigest,
    inventory,
    inventoryDigest,
  );
  for (const [ordinal, reference] of attachment.references.entries())
    recordStatement(
      target,
      `INSERT INTO ne19_attachment_references(attachment_id,ordinal,target_owner_kind,target_family,canonical_payload,reference_digest)
       VALUES (?,?,?,?,?,?)`,
    ).run(attachmentId, ordinal, reference.owner, reference.family, reference.payload, reference.digest);
  for (const { meta, bytes } of stored) {
    recordStatement(
      target,
      "INSERT INTO ne19_contents(content_id,attachment_id,logical_handle,byte_length,overall_digest,chunk_count) VALUES (?,?,?,?,?,?)",
    ).run(meta.contentId, attachmentId, meta.logicalHandle, meta.byteLength, meta.digest, meta.chunkCount);
    for (let ordinal = 0; ordinal < meta.chunkCount; ordinal += 1) {
      const start = ordinal * RECORD_SQLITE_CHUNK_BYTES;
      const chunk = bytes.subarray(start, start + RECORD_SQLITE_CHUNK_BYTES);
      recordStatement(
        target,
        "INSERT INTO ne19_content_chunks(content_id,ordinal,bytes,chunk_digest) VALUES (?,?,?,?)",
      ).run(meta.contentId, ordinal, chunk, digestBytes(chunk));
    }
  }
}
