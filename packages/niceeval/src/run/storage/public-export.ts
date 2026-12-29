// @concord-file
// @concord-implements docs/feature/run/cli.md
import { createHash } from "node:crypto";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  assertNoUnredactedSecrets,
  redactPublicText,
  redactPublicValue,
  type PublicRedactionOptions,
  type PublicRedactionSecret,
} from "../../inspection/redaction.ts";
import {
  IdentityManifestsAttachmentSchema,
  validateIdentityManifestsAttachment,
  type IdentityManifestsAttachment,
} from "../../record/family/identity-manifests/schema.ts";
import { RECORD_ATTACHMENT_OWNERS } from "../../record/model/core.ts";
import { isCanonicalProjectRelativePath, isSha256Digest } from "../../record/model/identifiers.ts";
import { ATTACHMENT_PAYLOAD_HANDLE } from "../../record/sqlite/attachment-payload.ts";
import { recordStatement, type RecordDatabase } from "../../record/sqlite/database.ts";
import { sqliteError } from "../../record/sqlite/errors.ts";
import {
  attachmentJsonBytes,
  insertCompleteAttachment,
  type CompleteAttachment,
} from "../../record/sqlite/insert-attachment.ts";
import { oneOf, optionalInteger, optionalText, text, type Row } from "../../record/sqlite/rows.ts";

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
  "niceeval.interaction-log",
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
  pendingContents: Map<string, Uint8Array>,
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
    pendingContents.set(handle, cleanBytes);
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

function sanitizePublicIdentityManifests(
  parsed: unknown,
  attachmentId: string,
  redactionOptions: PublicRedactionOptions,
): IdentityManifestsAttachment {
  const decoded = Schema.decodeUnknownResult(IdentityManifestsAttachmentSchema)(parsed);
  if (Result.isFailure(decoded)) {
    throw sqliteError(
      "record-content-invalid",
      "public-export",
      `Attachment niceeval.identity-manifests (${attachmentId}) failed schema validation`,
    );
  }

  const entries = decoded.success.entries.map((entry) => {
    const evalSource: Record<string, (typeof entry.source)[string]> = {};
    for (const [path, digest] of Object.entries(entry.source)) {
      if (path.startsWith("experiments/")) continue;
      if (!isCanonicalProjectRelativePath(path) || !isSha256Digest(digest)) {
        throw sqliteError(
          "record-content-invalid",
          "public-export",
          `Attachment niceeval.identity-manifests (${attachmentId}) has invalid source entry ${path}`,
        );
      }
      evalSource[path] = digest;
    }

    const evalData: Record<string, (typeof entry.data)[string]> = {};
    for (const [path, digest] of Object.entries(entry.data)) {
      if (!isCanonicalProjectRelativePath(path) || !isSha256Digest(digest)) {
        throw sqliteError(
          "record-content-invalid",
          "public-export",
          `Attachment niceeval.identity-manifests (${attachmentId}) has invalid data entry ${path}`,
        );
      }
      evalData[path] = digest;
    }

    return {
      evalId: entry.evalId,
      niceeval: redactPublicValue(entry.niceeval, redactionOptions),
      config: {},
      source: evalSource,
      data: evalData,
    };
  });

  const sanitized: IdentityManifestsAttachment = { entries };
  if (validateIdentityManifestsAttachment(sanitized).length > 0) {
    throw sqliteError(
      "record-content-invalid",
      "public-export",
      `Sanitized niceeval.identity-manifests (${attachmentId}) failed validation`,
    );
  }
  return sanitized;
}

/**
 * Writes one Attachment as redacted, pruned, schema-valid content with recomputed digests. The caller owns the
 * transaction and the owner's phase, and computes closure digests from what this wrote.
 */
export function publicAttachmentWriter(config: PublicExportConfig): {
  readonly redact: (value: string) => string;
  readonly write: (source: RecordDatabase, target: RecordDatabase, row: Row) => void;
} {
  const redactionOptions: PublicRedactionOptions = {
    secrets: config.secrets,
    redactHomePaths: config.redactHomePaths ?? true,
  };
  const maxTurnTextChars = config.maxTurnTextChars ?? DEFAULT_MAX_TURN_TEXT_CHARS;
  const maxToolTextChars = config.maxToolTextChars ?? DEFAULT_MAX_TOOL_TEXT_CHARS;
  const maxDiffFileBytes = config.maxDiffFileBytes ?? DEFAULT_MAX_DIFF_FILE_BYTES;

  const decoder = new TextDecoder("utf-8", { fatal: true });

  const redact = (value: string): string => {
    const clean = redactPublicText(value, redactionOptions);
    assertNoUnredactedSecrets(clean, config.secrets, "skip reason");
    return clean;
  };
  const write = (source: RecordDatabase, target: RecordDatabase, row: Row): void => {
    const family = String(row.family);
    if (DROPPED_PUBLIC_FAMILIES.has(family)) return;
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

    const pendingContents = new Map<string, Uint8Array>();
    let transformed: unknown;

    if (family === "niceeval.identity-manifests") {
      transformed = sanitizePublicIdentityManifests(parsed, attachmentId, redactionOptions);
    } else if (family === "niceeval.assertions") {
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
      const itemsKey = Array.isArray(obj["items-data"]) ? "items-data" : Array.isArray(obj.items) ? "items" : undefined;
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
            pendingContents.set(handle, cleanBytes);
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
        pendingContents.set(handle, cleanBytes);
      }
    }

    const label = `${family}:${attachmentId}`;
    assertNoUnredactedSecrets(decoder.decode(attachmentJsonBytes(transformed, label)), config.secrets, label);
    const references: CompleteAttachment["references"][number][] = [];
    for (const ref of recordStatement(
      source,
      "SELECT * FROM ne19_attachment_references WHERE attachment_id=? ORDER BY ordinal",
    ).iterate(attachmentId)) {
      const target = text(ref, "target_family");
      if (DROPPED_PUBLIC_FAMILIES.has(target)) continue;
      references.push({
        owner: text(ref, "target_owner_kind"),
        family: target,
        payload: ref.canonical_payload!,
        digest: text(ref, "reference_digest"),
      });
    }
    insertCompleteAttachment(target, {
      attachmentId,
      owner: oneOf(row, "owner_kind", RECORD_ATTACHMENT_OWNERS),
      runId: text(row, "run_id"),
      attemptId: optionalText(row, "attempt_id"),
      gradingId: optionalText(row, "grading_id"),
      family,
      familyRevision: optionalInteger(row, "family_revision"),
      value: transformed,
      references,
      contents: [...pendingContents].map(([logicalHandle, bytes]) => ({ logicalHandle, bytes })),
    });
  };
  return { redact, write };
}
