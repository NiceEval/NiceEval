import { recordStatement, type RecordDatabase } from "./database.ts";
import { sqliteError } from "./errors.ts";
import {
  ATTACHMENT_INVENTORY_HANDLE,
  COLLECTION_ITEM_CONTENT_PREFIX,
  attachmentInventoryPointerBytes,
  collectionItemPointerBytes,
  readCollectionItemPayload,
} from "./attachment-payload.ts";
import {
  bytes,
  bytesEqual,
  integer,
  requireBytesDigest,
  requireDigest,
  text,
  transferableBytes,
  type Row,
} from "./rows.ts";
import {
  RECORD_SQLITE_MAX_PAGE_BYTES,
  RECORD_SQLITE_MAX_PAGE_ROWS,
  type CollectionItemPage,
  type ContentChunkPage,
  type PersistedCollectionItem,
  type PersistedContentMetadata,
} from "./types.ts";

/** An active Run becomes readable with its first published execution or grading. `r` is ne19_runs. */
export const READABLE_RUN_SQL = `(r.terminal_state IS NOT NULL
  OR EXISTS (SELECT 1 FROM ne19_attempts p WHERE p.run_id=r.run_id AND p.phase='published')
  OR EXISTS (SELECT 1 FROM ne19_gradings p WHERE p.run_id=r.run_id AND p.phase='published'))`;

/** The one visibility rule for Attachment content. `a` is ne19_attachments and `r` its writing Run. */
export const READABLE_ATTACHMENT_SQL = `CASE a.owner_kind
  WHEN 'run' THEN a.canonical_payload IS NOT NULL AND ${READABLE_RUN_SQL}
  WHEN 'attempt' THEN (SELECT phase FROM ne19_attempts WHERE attempt_id=a.attempt_id)='published'
  ELSE (SELECT phase FROM ne19_gradings WHERE attempt_id=a.attempt_id AND grading_id=a.grading_id)='published' END`;

export function contentMetadata(row: Row): PersistedContentMetadata {
  return {
    contentId: text(row, "content_id"),
    logicalHandle: text(row, "logical_handle"),
    byteLength: integer(row, "byte_length"),
    digest: text(row, "overall_digest"),
    chunkCount: integer(row, "chunk_count"),
  };
}

export function requireAttachmentInventory(
  bytes: Uint8Array,
  digest: string,
  external: Pick<PersistedContentMetadata, "byteLength" | "digest"> | undefined,
): void {
  if (external === undefined) {
    requireBytesDigest(bytes, digest, "attachment inventory");
    return;
  }
  requireDigest(digest, "attachment inventory digest");
  if (external.digest !== digest || !bytesEqual(bytes, attachmentInventoryPointerBytes(external))) {
    throw sqliteError("record-content-invalid", "attachment-inventory", "Attachment inventory pointer is invalid");
  }
}

export function verifyStoredAttachmentInventory(
  connection: RecordDatabase,
  attachment: Row,
): PersistedContentMetadata | undefined {
  const metadata = readContentMetadata(connection, text(attachment, "attachment_id"), ATTACHMENT_INVENTORY_HANDLE);
  requireAttachmentInventory(bytes(attachment, "logical_inventory"), text(attachment, "inventory_digest"), metadata);
  return metadata;
}

export function readContentMetadata(
  connection: RecordDatabase,
  attachmentId: string,
  logicalHandle: string,
): PersistedContentMetadata | undefined {
  const content = recordStatement(
    connection,
    `SELECT content_id,logical_handle,byte_length,overall_digest,chunk_count
    FROM ne19_contents WHERE attachment_id=? AND logical_handle=?`,
  ).get(attachmentId, logicalHandle);
  return content === undefined ? undefined : contentMetadata(content);
}

export const collectionItemContentJoin = `LEFT JOIN ne19_contents c ON
  c.attachment_id=i.attachment_id AND c.logical_handle='${COLLECTION_ITEM_CONTENT_PREFIX}' || i.ordinal`;

export function requireCollectionItemStorage(
  payload: Uint8Array,
  digest: string,
  content: Pick<PersistedContentMetadata, "digest" | "byteLength"> | undefined,
): void {
  if (content === undefined) {
    requireBytesDigest(payload, digest, "Collection item");
    return;
  }
  requireDigest(digest, "Collection item digest");
  if (content.digest !== digest || !bytesEqual(payload, collectionItemPointerBytes(content))) {
    throw sqliteError("record-content-invalid", "collection-item", "Collection item pointer is invalid");
  }
}

export function readCollectionItemPage(
  connection: RecordDatabase,
  attachmentId: string,
  afterOrdinal: number,
  pageSize: number,
  includeStaged = false,
): CollectionItemPage {
  if (!Number.isSafeInteger(afterOrdinal) || afterOrdinal < -1)
    throw sqliteError("record-content-invalid", "read-collection-page", "afterOrdinal must be -1 or greater");
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > RECORD_SQLITE_MAX_PAGE_ROWS)
    throw sqliteError(
      "record-resource-limit-exceeded",
      "read-collection-page",
      `page size must be between 1 and ${RECORD_SQLITE_MAX_PAGE_ROWS}`,
    );
  const pending: {
    readonly ordinal: number;
    readonly logicalIdentity: string;
    readonly payload: Uint8Array;
    readonly canonicalDigest: string;
  }[] = [];
  let cursor = afterOrdinal;
  let pageBytes = 0;
  let hasMore = false;
  const pageRows = recordStatement(
    connection,
    `SELECT i.ordinal,i.logical_identity,i.canonical_payload,i.canonical_digest,c.content_id,c.logical_handle,c.byte_length,c.overall_digest,c.chunk_count,
      EXISTS(SELECT 1 FROM ne19_collection_items more WHERE more.attachment_id=i.attachment_id AND more.ordinal>i.ordinal) AS has_more
      FROM ne19_collection_items i
      JOIN ne19_attachments a ON a.attachment_id=i.attachment_id JOIN ne19_runs r ON r.run_id=a.run_id
      ${collectionItemContentJoin}
      WHERE i.attachment_id=? AND i.ordinal>? ${includeStaged ? "" : `AND ${READABLE_ATTACHMENT_SQL}`}
      ORDER BY i.ordinal LIMIT ?`,
  ).iterate(attachmentId, afterOrdinal, pageSize);
  for (const row of pageRows) {
    const payload = bytes(row, "canonical_payload");
    const external = row.content_id === null ? undefined : contentMetadata(row);
    const byteLength = external?.byteLength ?? payload.byteLength;
    if (pending.length > 0 && pageBytes + byteLength > RECORD_SQLITE_MAX_PAGE_BYTES) {
      hasMore = true;
      break;
    }
    cursor = integer(row, "ordinal");
    pageBytes += byteLength;
    const canonicalDigest = text(row, "canonical_digest");
    if (external !== undefined) requireCollectionItemStorage(payload, canonicalDigest, external);
    pending.push({
      ordinal: cursor,
      logicalIdentity: text(row, "logical_identity"),
      payload:
        external === undefined
          ? payload
          : readCollectionItemPayload(external, (id, after, size) =>
              readContentChunkPage(connection, id, after, size, includeStaged),
            ),
      canonicalDigest,
    });
    hasMore = integer(row, "has_more") === 1;
  }
  // One page owns one transferable backing store. Transferring a separate
  // ArrayBuffer for every small row makes long streams retain allocator and
  // structured-clone overhead in proportion to row count.
  const packed = new Uint8Array(pageBytes);
  let packedOffset = 0;
  const items = pending.map((item): PersistedCollectionItem => {
    packed.set(item.payload, packedOffset);
    const canonicalBytes = packed.subarray(packedOffset, packedOffset + item.payload.byteLength);
    packedOffset += item.payload.byteLength;
    return {
      ordinal: item.ordinal,
      logicalIdentity: item.logicalIdentity,
      canonicalBytes,
      canonicalDigest: item.canonicalDigest,
    };
  });
  const nextOrdinal = hasMore ? cursor : null;
  return { attachmentId, afterOrdinal, items, nextOrdinal };
}

export function readContentChunkPage(
  connection: RecordDatabase,
  contentId: string,
  afterOrdinal: number,
  pageSize: number,
  includeStaged = false,
): ContentChunkPage {
  if (!Number.isSafeInteger(afterOrdinal) || afterOrdinal < -1)
    throw sqliteError("record-content-invalid", "read-content-page", "afterOrdinal must be -1 or greater");
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > RECORD_SQLITE_MAX_PAGE_ROWS)
    throw sqliteError(
      "record-resource-limit-exceeded",
      "read-content-page",
      `page size must be between 1 and ${RECORD_SQLITE_MAX_PAGE_ROWS}`,
    );
  const page: { readonly ordinal: number; readonly bytes: Uint8Array; readonly chunkDigest: string }[] = [];
  let cursor = afterOrdinal;
  let pageBytes = 0;
  let hasMore = false;
  const pageRows = recordStatement(
    connection,
    `SELECT c.ordinal,c.bytes,c.chunk_digest,
      EXISTS(SELECT 1 FROM ne19_content_chunks more WHERE more.content_id=c.content_id AND more.ordinal>c.ordinal) AS has_more
      FROM ne19_content_chunks c
      JOIN ne19_contents n ON n.content_id=c.content_id JOIN ne19_attachments a ON a.attachment_id=n.attachment_id
      JOIN ne19_runs r ON r.run_id=a.run_id WHERE c.content_id=? AND c.ordinal>? ${includeStaged ? "" : `AND ${READABLE_ATTACHMENT_SQL}`}
      ORDER BY c.ordinal LIMIT ?`,
  ).iterate(contentId, afterOrdinal, pageSize);
  for (const row of pageRows) {
    const value = bytes(row, "bytes");
    if (page.length > 0 && pageBytes + value.byteLength > RECORD_SQLITE_MAX_PAGE_BYTES) {
      hasMore = true;
      break;
    }
    cursor = integer(row, "ordinal");
    pageBytes += value.byteLength;
    page.push({ ordinal: cursor, bytes: transferableBytes(value), chunkDigest: text(row, "chunk_digest") });
    hasMore = integer(row, "has_more") === 1;
  }
  const nextOrdinal = hasMore ? cursor : null;
  return { contentId, afterOrdinal, chunks: page, nextOrdinal };
}
