import * as Data from "effect/Data";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { encodeAttemptLocator, parseGradedLocator } from "../attempt-locator.ts";
import { mintRecordContentHandle } from "../record/attachment/content.ts";
import { hydrateRecordAttachmentCurrent } from "../record/attachment/protocol.ts";
import { RecordExactParseOptions } from "../record/codec/core.ts";
import { ArtifactIdSchema, Sha256DigestSchema } from "../record/codec/identifiers.ts";
import { attemptArtifactsRecordAttachment } from "../record/family/artifacts/definition.ts";
import { attemptArtifactsRecordAttachmentPersistence } from "../record/family/artifacts/persistence.ts";
import { MediaTypeSchema, NonNegativeSafeIntegerSchema, SafeTextSchema } from "../record/family/common.ts";
import type { PersistedContentMetadata } from "../record/sqlite/types.ts";
import { encodeBase64Bytes, InspectionSha256 } from "./bytes.ts";
import type { ResolvedInspectionAttempt } from "./facts.ts";
import type { InspectionFactSource } from "./source.ts";

export const InspectionArtifactLimits = Object.freeze({ defaultBytes: 64 * 1024, maximumBytes: 256 * 1024 });
export const InspectionArtifactOffsetSchema = NonNegativeSafeIntegerSchema;
export const InspectionArtifactLimitSchema = NonNegativeSafeIntegerSchema.pipe(
  Schema.check(Schema.makeFilter((value) => value > 0 && value <= InspectionArtifactLimits.maximumBytes)),
);
const ReadRequestSchema = Schema.Struct({
  artifactId: ArtifactIdSchema,
  offset: Schema.optional(InspectionArtifactOffsetSchema),
  limit: Schema.optional(InspectionArtifactLimitSchema),
});
export type InspectionArtifactRequest = Schema.Schema.Type<typeof ReadRequestSchema>;

export const InspectionArtifactResultSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal("not-found"), artifactId: ArtifactIdSchema }),
  Schema.Struct({
    state: Schema.Literal("available"),
    artifactId: ArtifactIdSchema,
    name: Schema.toType(SafeTextSchema),
    mediaType: Schema.toType(MediaTypeSchema),
    byteLength: NonNegativeSafeIntegerSchema,
    sha256: Sha256DigestSchema,
    offset: InspectionArtifactOffsetSchema,
    base64: Schema.String.pipe(
      Schema.check(
        Schema.makeFilter(
          (value) =>
            value.length <= Math.ceil(InspectionArtifactLimits.maximumBytes / 3) * 4 &&
            value.length % 4 === 0 &&
            /^[A-Za-z0-9+/]*={0,2}$/.test(value),
        ),
      ),
    ),
    nextOffset: Schema.NullOr(InspectionArtifactOffsetSchema),
  }),
]);
export type InspectionArtifactResult = Schema.Schema.Type<typeof InspectionArtifactResultSchema>;

export interface InspectionArtifactSource {
  readonly artifactId: string;
  readonly name: string;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly chunks: () => Iterable<Uint8Array>;
}

export class InspectionArtifactError extends Data.TaggedError("InspectionArtifactError")<{
  readonly code: "inspection-request-invalid" | "inspection-record-integrity-failure";
  readonly reason: string;
}> {}

const decodeRequest = Schema.decodeUnknownResult(ReadRequestSchema, RecordExactParseOptions);
const decodeMarker = Schema.decodeUnknownResult(
  Schema.Struct({ "$niceeval.record.content": Schema.String }),
  RecordExactParseOptions,
);

/** Reads the exact origin's sealed bytes; only the requested range is retained in memory. */
export function projectAttemptArtifact(
  resolved: ResolvedInspectionAttempt,
  request: InspectionArtifactRequest,
): Result.Result<InspectionArtifactResult, InspectionArtifactError> {
  const decoded = decodeRequest(request);
  if (Result.isFailure(decoded)) return requestInvalid("Invalid artifact ID, offset, or limit.");
  const { artifactId, offset = 0, limit = InspectionArtifactLimits.defaultBytes } = decoded.success;
  try {
    if (
      encodeAttemptLocator(resolved.attempt.attemptId) !== parseGradedLocator(resolved.locator)?.attempt ||
      resolved.attempt.originRunId !== resolved.origin.run.runId
    ) {
      throw new Error("Artifact origin does not match the requested Attempt locator.");
    }
    const attachments = resolved.origin.attachments.filter(
      ({ physical }) =>
        physical.ownerKind === "attempt" &&
        physical.ownerAttemptId === resolved.attempt.attemptId &&
        physical.family === attemptArtifactsRecordAttachment.family,
    );
    if (attachments.length === 0) return Result.succeed({ state: "not-found", artifactId });
    if (attachments.length !== 1) throw new Error("Artifact owner has duplicate attachments.");
    const attachment = attachments[0]!;
    if (
      attachment.physical.ownerRunId !== resolved.attempt.originRunId ||
      attachment.physical.familyRevision !== attemptArtifactsRecordAttachmentPersistence.revision ||
      attachment.physical.references.length !== 0
    ) {
      throw new Error("Artifact attachment ownership or revision is invalid.");
    }
    const byLogicalHandle = new Map(attachment.physical.contents.map((content) => [content.logicalHandle, content]));
    const bound = new WeakMap<object, PersistedContentMetadata>();
    const used = new Set<string>();
    if (byLogicalHandle.size !== attachment.physical.contents.length)
      throw new Error("Duplicate artifact content handle.");
    const hydrated = hydrateRecordAttachmentCurrent(attemptArtifactsRecordAttachment, attachment.value, {
      content: (token, declaration) => {
        const marker = decodeMarker(token);
        if (Result.isFailure(marker)) return Result.succeed(undefined);
        const logicalHandle = marker.success["$niceeval.record.content"];
        const metadata = byLogicalHandle.get(logicalHandle);
        if (
          metadata === undefined ||
          used.has(logicalHandle) ||
          declaration.kind !== "bytes" ||
          (declaration.maximumBytes !== undefined && metadata.byteLength > declaration.maximumBytes)
        ) {
          return Result.fail({ code: "current-content-bind-failed" as const });
        }
        const handle = mintRecordContentHandle("bytes");
        bound.set(handle, metadata);
        used.add(logicalHandle);
        return Result.succeed(handle);
      },
      reference: () => Result.succeed(undefined),
    });
    if (Result.isFailure(hydrated) || used.size !== attachment.physical.contents.length) {
      throw new Error("Artifact content closure is invalid.");
    }
    // Validate every descriptor, even when the requested ID is absent.
    for (const artifact of hydrated.success.artifacts) {
      const metadata = bound.get(artifact.content);
      if (
        metadata === undefined ||
        metadata.byteLength !== artifact.byteLength ||
        metadata.digest !== artifact.sha256
      ) {
        throw new Error("Artifact descriptor does not match sealed content metadata.");
      }
    }
    const artifact = hydrated.success.artifacts.find((item) => item.artifactId === artifactId);
    if (artifact === undefined) return Result.succeed({ state: "not-found", artifactId });
    if (offset > artifact.byteLength) return requestInvalid("Artifact offset exceeds its byte length.");
    const range = readVerifiedRange(resolved.origin.source, bound.get(artifact.content)!, offset, limit);
    const bytes =
      isTextMediaType(artifact.mediaType) && offset + range.byteLength < artifact.byteLength
        ? range.subarray(0, utf8PageLength(range))
        : range;
    return Result.succeed({
      state: "available",
      artifactId,
      name: artifact.label,
      mediaType: artifact.mediaType,
      byteLength: artifact.byteLength,
      sha256: artifact.sha256,
      offset,
      base64: encodeBase64Bytes(bytes),
      nextOffset: offset + bytes.byteLength < artifact.byteLength ? offset + bytes.byteLength : null,
    });
  } catch (cause) {
    return Result.fail(
      new InspectionArtifactError({
        code: "inspection-record-integrity-failure",
        reason: cause instanceof Error ? cause.message : "Artifact content validation failed.",
      }),
    );
  }
}

/** Media types whose bytes a reader can show as text. */
export function isTextMediaType(mediaType: string): boolean {
  const essence = mediaType.split(";", 1)[0]!.toLowerCase();
  return (
    essence.startsWith("text/") ||
    /^application\/(?:json|xml|yaml|x-yaml|toml|javascript|x-ndjson|jsonl|x-jsonlines|sql)$/u.test(essence) ||
    /\+(?:json|xml|yaml)$/u.test(essence)
  );
}

/** Length without a character cut by the page end; the full length when the bytes are not UTF-8. */
export function utf8PageLength(bytes: Uint8Array): number {
  for (let back = 1; back <= Math.min(4, bytes.byteLength - 1); back += 1) {
    const byte = bytes[bytes.byteLength - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    let width = 1;
    if (byte >= 0xf0) width = 4;
    else if (byte >= 0xe0) width = 3;
    else if (byte >= 0xc0) width = 2;
    return width > back ? bytes.byteLength - back : bytes.byteLength;
  }
  return bytes.byteLength;
}

interface HydratedArtifactDescriptor {
  readonly artifactId: string;
  readonly name: string;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly content: PersistedContentMetadata;
}

/** Hydrates and verifies every sealed artifact descriptor of the exact origin Attempt. */
function hydrateArtifactDescriptors(resolved: ResolvedInspectionAttempt): readonly HydratedArtifactDescriptor[] {
  if (
    encodeAttemptLocator(resolved.attempt.attemptId) !== parseGradedLocator(resolved.locator)?.attempt ||
    resolved.attempt.originRunId !== resolved.origin.run.runId
  ) {
    throw new Error("Artifact origin does not match the requested Attempt locator.");
  }
  const attachments = resolved.origin.attachments.filter(
    ({ physical }) =>
      physical.ownerKind === "attempt" &&
      physical.ownerAttemptId === resolved.attempt.attemptId &&
      physical.family === attemptArtifactsRecordAttachment.family,
  );
  if (attachments.length !== 1) throw new Error("Artifact owner attachment is unavailable.");
  const attachment = attachments[0]!;
  if (
    attachment.physical.ownerRunId !== resolved.attempt.originRunId ||
    attachment.physical.familyRevision !== attemptArtifactsRecordAttachmentPersistence.revision ||
    attachment.physical.references.length !== 0
  ) {
    throw new Error("Artifact attachment ownership or revision is invalid.");
  }
  const byLogicalHandle = new Map(attachment.physical.contents.map((content) => [content.logicalHandle, content]));
  const bound = new WeakMap<object, PersistedContentMetadata>();
  const used = new Set<string>();
  if (byLogicalHandle.size !== attachment.physical.contents.length)
    throw new Error("Duplicate artifact content handle.");
  const hydrated = hydrateRecordAttachmentCurrent(attemptArtifactsRecordAttachment, attachment.value, {
    content: (token, declaration) => {
      const marker = decodeMarker(token);
      if (Result.isFailure(marker)) return Result.succeed(undefined);
      const logicalHandle = marker.success["$niceeval.record.content"];
      const persisted = byLogicalHandle.get(logicalHandle);
      if (
        persisted === undefined ||
        used.has(logicalHandle) ||
        declaration.kind !== "bytes" ||
        (declaration.maximumBytes !== undefined && persisted.byteLength > declaration.maximumBytes)
      ) {
        return Result.fail({ code: "current-content-bind-failed" as const });
      }
      const handle = mintRecordContentHandle("bytes");
      bound.set(handle, persisted);
      used.add(logicalHandle);
      return Result.succeed(handle);
    },
    reference: () => Result.succeed(undefined),
  });
  if (Result.isFailure(hydrated) || used.size !== attachment.physical.contents.length) {
    throw new Error("Artifact content closure is invalid.");
  }
  return hydrated.success.artifacts.map((descriptor) => {
    const metadata = bound.get(descriptor.content);
    if (
      metadata === undefined ||
      metadata.byteLength !== descriptor.byteLength ||
      metadata.digest !== descriptor.sha256 ||
      descriptor.byteLength < 0
    ) {
      throw new Error("Artifact descriptor does not match sealed content metadata.");
    }
    return {
      artifactId: descriptor.artifactId,
      name: descriptor.label,
      mediaType: descriptor.mediaType,
      byteLength: descriptor.byteLength,
      sha256: descriptor.sha256,
      content: metadata,
    };
  });
}

/** Internal fixed-family closure reader. Each opened stream verifies the whole sealed artifact. */
export function readInspectionArtifactSources(
  resolved: ResolvedInspectionAttempt,
): Result.Result<ReadonlyMap<string, InspectionArtifactSource>, InspectionArtifactError> {
  try {
    return Result.succeed(
      new Map(
        hydrateArtifactDescriptors(resolved).map(({ content, ...descriptor }) => [
          descriptor.artifactId,
          { ...descriptor, chunks: () => verifiedChunks(resolved.origin.source, content) },
        ]),
      ),
    );
  } catch (cause) {
    return Result.fail(
      new InspectionArtifactError({
        code: "inspection-record-integrity-failure",
        reason: cause instanceof Error ? cause.message : "Artifact content validation failed.",
      }),
    );
  }
}

export interface InspectionArtifactDescriptor {
  readonly artifactId: string;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly sha256: string;
}

/** Descriptor-only closure reader for references that must not load bytes, such as display images. */
export function readInspectionArtifactDescriptors(
  resolved: ResolvedInspectionAttempt,
): Result.Result<ReadonlyMap<string, InspectionArtifactDescriptor>, InspectionArtifactError> {
  try {
    const hasArtifacts = resolved.origin.attachments.some(
      ({ physical }) =>
        physical.ownerKind === "attempt" &&
        physical.ownerAttemptId === resolved.attempt.attemptId &&
        physical.family === attemptArtifactsRecordAttachment.family,
    );
    if (!hasArtifacts) return Result.succeed(new Map());
    return Result.succeed(
      new Map(
        hydrateArtifactDescriptors(resolved).map(
          (artifact) =>
            [
              artifact.artifactId,
              {
                artifactId: artifact.artifactId,
                mediaType: artifact.mediaType,
                byteLength: artifact.byteLength,
                sha256: artifact.sha256,
              },
            ] as const,
        ),
      ),
    );
  } catch (cause) {
    return Result.fail(
      new InspectionArtifactError({
        code: "inspection-record-integrity-failure",
        reason: cause instanceof Error ? cause.message : "Artifact content validation failed.",
      }),
    );
  }
}

function requestInvalid(reason: string): Result.Result<never, InspectionArtifactError> {
  return Result.fail(new InspectionArtifactError({ code: "inspection-request-invalid", reason }));
}

export function readVerifiedRange(
  source: InspectionFactSource,
  metadata: PersistedContentMetadata,
  offset: number,
  limit: number,
): Uint8Array {
  const output = new Uint8Array(Math.min(limit, metadata.byteLength - offset));
  let byteOffset = 0;
  for (const bytes of verifiedChunks(source, metadata)) {
    const start = Math.max(offset, byteOffset);
    const end = Math.min(offset + output.byteLength, byteOffset + bytes.byteLength);
    if (end > start) output.set(bytes.subarray(start - byteOffset, end - byteOffset), start - offset);
    byteOffset += bytes.byteLength;
  }
  return output;
}

function* verifiedChunks(source: InspectionFactSource, metadata: PersistedContentMetadata): Generator<Uint8Array> {
  const digest = new InspectionSha256();
  let byteOffset = 0;
  let expectedOrdinal = 0;
  let afterOrdinal = -1;
  while (true) {
    // One bounded storage chunk at a time, including bytes outside the requested range.
    const page = source.readContentPage(metadata.contentId, afterOrdinal, 1);
    if (
      page.contentId !== metadata.contentId ||
      page.afterOrdinal !== afterOrdinal ||
      page.chunks.length > 1 ||
      (page.chunks.length === 0 && page.nextOrdinal !== null)
    )
      throw new Error("Artifact content page is invalid.");
    for (const chunk of page.chunks) {
      if (
        chunk.ordinal !== expectedOrdinal ||
        expectedOrdinal >= metadata.chunkCount ||
        byteOffset + chunk.bytes.byteLength > metadata.byteLength
      )
        throw new Error("Artifact chunk sequence is invalid.");
      digest.update(chunk.bytes);
      yield chunk.bytes;
      byteOffset += chunk.bytes.byteLength;
      expectedOrdinal += 1;
    }
    if (page.nextOrdinal === null) break;
    if (page.nextOrdinal !== expectedOrdinal - 1 || expectedOrdinal >= metadata.chunkCount) {
      throw new Error("Artifact content continuation is invalid.");
    }
    afterOrdinal = page.nextOrdinal;
  }
  if (
    byteOffset !== metadata.byteLength ||
    expectedOrdinal !== metadata.chunkCount ||
    digest.digestHex() !== metadata.digest
  ) {
    throw new Error("Artifact bytes do not match their sealed digest.");
  }
}
