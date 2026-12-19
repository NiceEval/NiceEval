// @concord-file
// @concord-implements docs/feature/run/cli.md
import { createHash } from "node:crypto";
import { Result } from "effect";
import {
  assertNoUnredactedSecrets,
  redactPublicText,
  redactPublicValue,
  type PublicRedactionOptions,
  type PublicRedactionSecret,
} from "../../inspection/redaction.ts";
import { RecordAttachmentCanonicalLimits } from "../../record/attachment/protocol.ts";
import { canonicalizeRecordJson } from "../../record/definition/canonical.ts";
import {
  ATTACHMENT_INLINE_BYTES,
  ATTACHMENT_INVENTORY_HANDLE,
  ATTACHMENT_PAYLOAD_HANDLE,
  attachmentInventoryPointerBytes,
  attachmentPayloadPointerBytes,
} from "../../record/sqlite/attachment-payload.ts";
import { recordStatement, type RecordDatabase } from "../../record/sqlite/database.ts";
import { sqliteError } from "../../record/sqlite/errors.ts";
import {
  attachmentLogicalIdentity,
  contentId as recordContentId,
  exactLogicalSealIdentityFromOrdered,
} from "../../record/sqlite/seal.ts";
import { collectRunSealEntries, RUN_VALUE_FAMILY } from "../../record/sqlite/storage.ts";
import { RECORD_SQLITE_CHUNK_BYTES, type PersistedContentMetadata } from "../../record/sqlite/types.ts";
import { encodeRecordJsonUtf8 } from "../../record/writer/limits.ts";
import type { SQLInputValue, SQLOutputValue } from "node:sqlite";

type Row = Record<string, SQLOutputValue>;

/** Options for producing a redacted, pruned, valid portable Record for public distribution. */
export interface PublicExportConfig {
  readonly secrets: readonly PublicRedactionSecret[];
  readonly redactHomePaths?: boolean;
  readonly maxTurnTextChars?: number;
  readonly maxToolTextChars?: number;
  readonly maxDiffFileBytes?: number;
}

const DEFAULT_MAX_TURN_TEXT_CHARS = 2_400;
const DEFAULT_MAX_TOOL_TEXT_CHARS = 1_200;
const DEFAULT_MAX_DIFF_FILE_BYTES = 16_000;

/** Optional heavy/internal families omitted in public exports; Inspection handles their absence cleanly. */
const DROPPED_PUBLIC_FAMILIES = new Set([
  "niceeval.sandbox-commands",
  "niceeval.identity-manifests",
  "niceeval.artifacts",
  "niceeval.turn-contexts",
  "niceeval.execution-traces",
  "niceeval.execution-trace-index",
]);

const SKIP_DIFF_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|bun\.lockb|uv\.lock|poetry\.lock)$/i,
  /(^|\/)\.ruff_cache\//,
  /(^|\/)node_modules\//,
  /(^|\/)\.venv\//,
  /(^|\/)__pycache__\//,
  /(^|\/)\.niceeval\//,
];

function digestBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function canonicalJsonBytes(value: unknown, label: string): Uint8Array {
  const canonical = canonicalizeRecordJson(value, RecordAttachmentCanonicalLimits);
  if (Result.isFailure(canonical)) {
    throw sqliteError("record-content-invalid", "public-export", `Failed to canonicalize ${label}`);
  }
  return encodeRecordJsonUtf8(canonical.success);
}

/** Surrogate-safe string truncation preserving valid UTF-16/UTF-8 text. */
function truncateSafeText(input: string, maxChars: number): string {
  if (input.length <= maxChars) return input;
  let end = maxChars;
  if (end > 0) {
    const last = input.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return `${input.slice(0, end)}\n... [truncated ${input.length - end} chars]`;
}

function shouldOmitDiffPath(path: string): boolean {
  return SKIP_DIFF_PATH_PATTERNS.some((pattern) => pattern.test(path));
}

function readSourceContentBytes(
  source: RecordDatabase,
  attachmentId: string,
  logicalHandle: string,
): Uint8Array | undefined {
  const content = recordStatement(
    source,
    "SELECT content_id,byte_length FROM ne19_contents WHERE attachment_id=? AND logical_handle=?",
  ).get(attachmentId, logicalHandle) as Row | undefined;
  if (content === undefined) return undefined;
  const byteLength = Number(content.byte_length);
  const output = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of recordStatement(
    source,
    "SELECT bytes FROM ne19_content_chunks WHERE content_id=? ORDER BY ordinal",
  ).iterate(String(content.content_id)) as Iterable<Row>) {
    const bytes = chunk.bytes as Uint8Array;
    output.set(bytes, offset);
    offset += bytes.byteLength;
  }
  return output;
}

function readSourceAttachmentPayload(source: RecordDatabase, row: Row): Uint8Array {
  const attachmentId = String(row.attachment_id);
  const external = readSourceContentBytes(source, attachmentId, ATTACHMENT_PAYLOAD_HANDLE);
  if (external !== undefined) return external;
  return row.canonical_payload as Uint8Array;
}

interface PendingContent {
  readonly logicalHandle: string;
  readonly bytes: Uint8Array;
  readonly meta: PersistedContentMetadata;
}

function buildPendingContent(attachmentId: string, logicalHandle: string, bytes: Uint8Array): PendingContent {
  const cid = recordContentId(attachmentId, logicalHandle);
  const overallDigest = digestBytes(bytes);
  const chunkCount = bytes.byteLength === 0 ? 0 : Math.ceil(bytes.byteLength / RECORD_SQLITE_CHUNK_BYTES);
  return {
    logicalHandle,
    bytes,
    meta: {
      contentId: cid,
      logicalHandle,
      byteLength: bytes.byteLength,
      digest: overallDigest,
      chunkCount,
    },
  };
}

function flushPendingContent(target: RecordDatabase, attachmentId: string, pending: PendingContent): void {
  const { meta, bytes } = pending;
  recordStatement(
    target,
    "INSERT INTO ne19_contents(content_id,attachment_id,logical_handle,byte_length,overall_digest,chunk_count) VALUES (?,?,?,?,?,?)",
  ).run(meta.contentId, attachmentId, meta.logicalHandle, meta.byteLength, meta.digest, meta.chunkCount);

  const insertChunk = recordStatement(
    target,
    "INSERT INTO ne19_content_chunks(content_id,ordinal,bytes,chunk_digest) VALUES (?,?,?,?)",
  );
  for (let ordinal = 0; ordinal < meta.chunkCount; ordinal += 1) {
    const start = ordinal * RECORD_SQLITE_CHUNK_BYTES;
    const slice = bytes.subarray(start, Math.min(bytes.byteLength, start + RECORD_SQLITE_CHUNK_BYTES));
    insertChunk.run(meta.contentId, ordinal, slice, digestBytes(slice));
  }
}

function stripAssertionContentMaterials(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripAssertionContentMaterials);
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (
      obj.kind === "content" &&
      typeof obj.encoding === "string" &&
      typeof obj.byteLength === "number" &&
      obj.content !== null &&
      typeof obj.content === "object" &&
      typeof (obj.content as Record<string, unknown>)["$niceeval.record.content"] === "string"
    ) {
      return { kind: "unavailable", reason: "not-recorded" };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = stripAssertionContentMaterials(v);
    }
    return out;
  }
  return value;
}

function pruneAgentTurns(
  value: unknown,
  redactionOptions: PublicRedactionOptions,
  maxTurnTextChars: number,
  maxToolTextChars: number,
): unknown {
  const redacted = redactPublicValue(value, redactionOptions);
  if (redacted === null || typeof redacted !== "object") return redacted;
  const obj = redacted as Record<string, unknown>;
  const segmentsKey = Array.isArray(obj["segments-data"])
    ? "segments-data"
    : Array.isArray(obj.segments)
      ? "segments"
      : undefined;
  if (segmentsKey === undefined) return redacted;

  const segments = (obj[segmentsKey] as unknown[]).map((seg) => {
    if (seg === null || typeof seg !== "object") return seg;
    const segObj = seg as Record<string, unknown>;
    if (!Array.isArray(segObj.items)) return seg;
    const items = segObj.items.map((item) => {
      if (item === null || typeof item !== "object") return item;
      const it = { ...(item as Record<string, unknown>) };
      if (typeof it.text === "string") it.text = truncateSafeText(it.text, maxTurnTextChars);
      if (typeof it.inputSummary === "string") it.inputSummary = truncateSafeText(it.inputSummary, maxToolTextChars);
      if (typeof it.outputSummary === "string") it.outputSummary = truncateSafeText(it.outputSummary, maxToolTextChars);
      if (typeof it.summary === "string") it.summary = truncateSafeText(it.summary, maxToolTextChars);
      return it;
    });
    return { ...segObj, items };
  });

  return { ...obj, [segmentsKey]: segments };
}

function collectContentHandles(value: unknown, handles: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectContentHandles(item, handles);
    return;
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const handle = obj["$niceeval.record.content"];
    if (typeof handle === "string") {
      handles.add(handle);
      return;
    }
    for (const entry of Object.values(obj)) collectContentHandles(entry, handles);
  }
}

function transformFileEndpoint(
  source: RecordDatabase,
  attachmentId: string,
  path: string,
  endpoint: unknown,
  redactionOptions: PublicRedactionOptions,
  maxDiffFileBytes: number,
  pendingContents: Map<string, PendingContent>,
): unknown {
  if (endpoint === null || typeof endpoint !== "object") return endpoint;
  const ep = endpoint as Record<string, unknown>;
  if (ep.state !== "present" || ep.revision === null || typeof ep.revision !== "object") return endpoint;
  const rev = ep.revision as Record<string, unknown>;
  if (rev.kind !== "text" || rev.content === null || typeof rev.content !== "object") return endpoint;
  const content = rev.content as Record<string, unknown>;
  if (content.state !== "available" || content.content === null || typeof content.content !== "object") return endpoint;
  const handle = (content.content as Record<string, unknown>)["$niceeval.record.content"];
  if (typeof handle !== "string") return endpoint;

  const origByteLength = typeof rev.byteLength === "number" ? rev.byteLength : 0;
  if (shouldOmitDiffPath(path) || origByteLength > maxDiffFileBytes) {
    return {
      ...ep,
      revision: {
        ...rev,
        content: { state: "omitted", reason: "collection-cap" },
      },
    };
  }

  const rawBytes = readSourceContentBytes(source, attachmentId, handle);
  if (rawBytes === undefined) {
    return {
      ...ep,
      revision: {
        ...rev,
        content: { state: "omitted", reason: "collection-cap" },
      },
    };
  }

  const rawText = new TextDecoder("utf-8").decode(rawBytes);
  const cleanText = redactPublicText(rawText, redactionOptions);
  assertNoUnredactedSecrets(cleanText, redactionOptions.secrets ?? [], `file-changes:${path}`);
  const cleanBytes = new TextEncoder().encode(cleanText);
  if (!pendingContents.has(handle)) {
    pendingContents.set(handle, buildPendingContent(attachmentId, handle, cleanBytes));
  }
  return {
    ...ep,
    revision: {
      ...rev,
      sha256: digestBytes(cleanBytes),
      byteLength: cleanBytes.byteLength,
    },
  };
}

function copyRawAttachmentVerbatim(source: RecordDatabase, target: RecordDatabase, row: Row): void {
  const attachmentId = String(row.attachment_id);
  const insertRow = (table: string, r: Row) => {
    const names = Object.keys(r);
    recordStatement(
      target,
      `INSERT INTO ne19_${table}(${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`,
    ).run(...(Object.values(r) as SQLInputValue[]));
  };
  insertRow("attachments", row);
  for (const ref of recordStatement(
    source,
    "SELECT * FROM ne19_attachment_references WHERE attachment_id=? ORDER BY ordinal",
  ).iterate(attachmentId) as Iterable<Row>) {
    insertRow("attachment_references", ref);
  }
  for (const item of recordStatement(
    source,
    "SELECT * FROM ne19_collection_items WHERE attachment_id=? ORDER BY ordinal",
  ).iterate(attachmentId) as Iterable<Row>) {
    insertRow("collection_items", item);
  }
  for (const content of recordStatement(
    source,
    "SELECT * FROM ne19_contents WHERE attachment_id=? ORDER BY content_id",
  ).iterate(attachmentId) as Iterable<Row>) {
    insertRow("contents", content);
    for (const chunk of recordStatement(
      source,
      "SELECT * FROM ne19_content_chunks WHERE content_id=? ORDER BY ordinal",
    ).iterate(String(content.content_id)) as Iterable<Row>) {
      insertRow("content_chunks", chunk);
    }
  }
}

/**
 * Copies and transforms attachments for a set of Runs into a redacted, pruned,
 * schema-valid target Record, then recomputes all attachment digests & inventories.
 */
export function copyPublicAttachments(
  source: RecordDatabase,
  target: RecordDatabase,
  runIds: readonly string[],
  config: PublicExportConfig,
  checkDeadline: () => void,
): void {
  const redactionOptions: PublicRedactionOptions = {
    secrets: config.secrets,
    redactHomePaths: config.redactHomePaths ?? true,
  };
  const maxTurnTextChars = config.maxTurnTextChars ?? DEFAULT_MAX_TURN_TEXT_CHARS;
  const maxToolTextChars = config.maxToolTextChars ?? DEFAULT_MAX_TOOL_TEXT_CHARS;
  const maxDiffFileBytes = config.maxDiffFileBytes ?? DEFAULT_MAX_DIFF_FILE_BYTES;

  const decoder = new TextDecoder("utf-8", { fatal: true });

  for (const runId of runIds) {
    for (const row of recordStatement(
      source,
      "SELECT * FROM ne19_attachments WHERE owner_run_id=? ORDER BY attachment_id",
    ).iterate(runId) as Iterable<Row>) {
      checkDeadline();
      const family = String(row.family);
      if (DROPPED_PUBLIC_FAMILIES.has(family)) continue;
      if (family === RUN_VALUE_FAMILY) {
        copyRawAttachmentVerbatim(source, target, row);
        continue;
      }

      const attachmentId = String(row.attachment_id);
      const rawPayload = readSourceAttachmentPayload(source, row);
      let parsed: unknown;
      try {
        parsed = JSON.parse(decoder.decode(rawPayload));
      } catch {
        throw sqliteError(
          "record-content-invalid",
          "public-export",
          `Attachment ${family} (${attachmentId}) is not valid UTF-8 JSON`,
        );
      }

      const pendingContents = new Map<string, PendingContent>();
      let transformed: unknown;

      if (family === "niceeval.assertions") {
        transformed = redactPublicValue(stripAssertionContentMaterials(parsed), redactionOptions);
      } else if (family === "niceeval.agent-turns") {
        transformed = pruneAgentTurns(parsed, redactionOptions, maxTurnTextChars, maxToolTextChars);
      } else if (family === "niceeval.file-changes") {
        const obj = redactPublicValue(parsed, redactionOptions) as Record<string, unknown>;
        const winKey = Array.isArray(obj["windows-data"])
          ? "windows-data"
          : Array.isArray(obj.windows)
            ? "windows"
            : undefined;
        if (winKey !== undefined) {
          const windows = (obj[winKey] as unknown[]).map((w) => {
            if (w === null || typeof w !== "object") return w;
            const win = w as Record<string, unknown>;
            if (!Array.isArray(win.changes)) return w;
            const changes = win.changes.map((c) => {
              if (c === null || typeof c !== "object") return c;
              const ch = c as Record<string, unknown>;
              const path = typeof ch.path === "string" ? ch.path : "";
              return {
                ...ch,
                before: transformFileEndpoint(
                  source,
                  attachmentId,
                  path,
                  ch.before,
                  redactionOptions,
                  maxDiffFileBytes,
                  pendingContents,
                ),
                after: transformFileEndpoint(
                  source,
                  attachmentId,
                  path,
                  ch.after,
                  redactionOptions,
                  maxDiffFileBytes,
                  pendingContents,
                ),
              };
            });
            return { ...win, changes };
          });
          transformed = { ...obj, [winKey]: windows };
        } else {
          transformed = obj;
        }
      } else if (family === "niceeval.sources") {
        const obj = redactPublicValue(parsed, redactionOptions) as Record<string, unknown>;
        const itemsKey = Array.isArray(obj["items-data"])
          ? "items-data"
          : Array.isArray(obj.items)
            ? "items"
            : undefined;
        if (itemsKey !== undefined) {
          const items = (obj[itemsKey] as unknown[]).map((it) => {
            if (it === null || typeof it !== "object") return it;
            const item = it as Record<string, unknown>;
            const contentObj = item.content as Record<string, unknown> | undefined;
            const handle = contentObj?.["$niceeval.record.content"];
            if (typeof handle !== "string") return item;
            const srcBytes = readSourceContentBytes(source, attachmentId, handle);
            if (srcBytes === undefined) return item;
            const cleanText = redactPublicText(new TextDecoder("utf-8").decode(srcBytes), redactionOptions);
            assertNoUnredactedSecrets(cleanText, config.secrets, `sources:${String(item.path ?? handle)}`);
            const cleanBytes = new TextEncoder().encode(cleanText);
            if (!pendingContents.has(handle)) {
              pendingContents.set(handle, buildPendingContent(attachmentId, handle, cleanBytes));
            }
            return {
              ...item,
              byteLength: cleanBytes.byteLength,
              sha256: digestBytes(cleanBytes),
            };
          });
          transformed = { ...obj, [itemsKey]: items };
        } else {
          transformed = obj;
        }
      } else {
        transformed = redactPublicValue(parsed, redactionOptions);
        const referencedHandles = new Set<string>();
        collectContentHandles(transformed, referencedHandles);
        for (const handle of referencedHandles) {
          const srcBytes = readSourceContentBytes(source, attachmentId, handle);
          if (srcBytes === undefined) continue;
          const cleanText = redactPublicText(new TextDecoder("utf-8").decode(srcBytes), redactionOptions);
          assertNoUnredactedSecrets(cleanText, config.secrets, `${family}:${handle}`);
          const cleanBytes = new TextEncoder().encode(cleanText);
          pendingContents.set(handle, buildPendingContent(attachmentId, handle, cleanBytes));
        }
      }

      const payloadBytes = canonicalJsonBytes(transformed, `${family}:${attachmentId}`);
      assertNoUnredactedSecrets(decoder.decode(payloadBytes), config.secrets, `${family}:${attachmentId}`);

      const pendingRefs: Array<{
        ordinal: number;
        owner: string;
        family: string;
        payload: SQLInputValue;
        digest: string;
      }> = [];
      let refOrdinal = 0;
      for (const ref of recordStatement(
        source,
        "SELECT * FROM ne19_attachment_references WHERE attachment_id=? ORDER BY ordinal",
      ).iterate(attachmentId) as Iterable<Row>) {
        const targetFamily = String(ref.target_family);
        if (DROPPED_PUBLIC_FAMILIES.has(targetFamily)) continue;
        pendingRefs.push({
          ordinal: refOrdinal,
          owner: String(ref.target_owner_kind),
          family: targetFamily,
          payload: ref.canonical_payload! as SQLInputValue,
          digest: String(ref.reference_digest),
        });
        refOrdinal += 1;
      }

      const allPending: PendingContent[] = [...pendingContents.values()];
      const contentsMeta: PersistedContentMetadata[] = allPending.map((p) => p.meta);
      let storedCanonicalPayload: Uint8Array = payloadBytes;
      if (payloadBytes.byteLength > ATTACHMENT_INLINE_BYTES) {
        const payloadContent = buildPendingContent(attachmentId, ATTACHMENT_PAYLOAD_HANDLE, payloadBytes);
        allPending.push(payloadContent);
        contentsMeta.push(payloadContent.meta);
        storedCanonicalPayload = attachmentPayloadPointerBytes;
      }

      const canonicalDigest = digestBytes(storedCanonicalPayload);
      const rawInventoryBytes = canonicalJsonBytes(
        {
          references: pendingRefs.map(({ ordinal, owner, family: targetFamily, digest }) => ({
            ordinal,
            owner,
            family: targetFamily,
            digest,
          })),
          contents: contentsMeta,
        },
        `inventory:${family}:${attachmentId}`,
      );
      const inventoryDigest = digestBytes(rawInventoryBytes);
      let storedInventoryBytes: Uint8Array = rawInventoryBytes;
      if (rawInventoryBytes.byteLength > ATTACHMENT_INLINE_BYTES) {
        const invContent = buildPendingContent(attachmentId, ATTACHMENT_INVENTORY_HANDLE, rawInventoryBytes);
        allPending.push(invContent);
        storedInventoryBytes = attachmentInventoryPointerBytes(invContent.meta);
      }
      const logicalIdentity = attachmentLogicalIdentity(attachmentId, canonicalDigest, inventoryDigest);

      // Insert parent attachment row first to satisfy foreign key constraints.
      recordStatement(
        target,
        `INSERT INTO ne19_attachments(attachment_id,owner_kind,owner_run_id,owner_attempt_id,family,family_revision,
          logical_identity,canonical_payload,canonical_digest,logical_inventory,inventory_digest)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        attachmentId,
        row.owner_kind!,
        row.owner_run_id!,
        row.owner_attempt_id ?? null,
        family,
        row.family_revision ?? null,
        logicalIdentity,
        storedCanonicalPayload,
        canonicalDigest,
        storedInventoryBytes,
        inventoryDigest,
      );

      for (const ref of pendingRefs) {
        recordStatement(
          target,
          `INSERT INTO ne19_attachment_references(attachment_id,ordinal,target_owner_kind,target_family,canonical_payload,reference_digest)
           VALUES (?,?,?,?,?,?)`,
        ).run(attachmentId, ref.ordinal, ref.owner, ref.family, ref.payload, ref.digest);
      }

      for (const pending of allPending) {
        flushPendingContent(target, attachmentId, pending);
      }
    }
  }
}

/** Recomputes seal entries and seals every exported Run directly from the target database rows. */
export function sealExportedRuns(target: RecordDatabase, runIds: readonly string[], checkDeadline: () => void): void {
  const insertSealEntry = recordStatement(
    target,
    "INSERT INTO ne19_run_seal_entries(run_id,ordinal,entry_kind,logical_identity,digest) VALUES (?,?,?,?,?)",
  );
  for (const runId of runIds) {
    checkDeadline();
    recordStatement(target, "UPDATE ne19_attempts SET publication_state='published' WHERE origin_run_id=?").run(runId);
    const entries = collectRunSealEntries(target, runId);
    const identity = exactLogicalSealIdentityFromOrdered(entries, entries.length);
    recordStatement(
      target,
      `UPDATE ne19_runs SET status='sealing',candidate_seal_identity=?,candidate_seal_entry_count=?,candidate_seal_staged_count=? WHERE run_id=?`,
    ).run(identity, entries.length, entries.length, runId);
    for (let ordinal = 0; ordinal < entries.length; ordinal += 1) {
      checkDeadline();
      const entry = entries[ordinal]!;
      insertSealEntry.run(runId, ordinal, entry.kind, entry.logicalIdentity, entry.digest);
    }
    recordStatement(target, "UPDATE ne19_runs SET status='sealed',logical_seal_identity=? WHERE run_id=?").run(
      identity,
      runId,
    );
  }
}
