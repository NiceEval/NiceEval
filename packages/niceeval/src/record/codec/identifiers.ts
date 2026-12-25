import * as Schema from "effect/Schema";
import {
  ATTEMPT_ID_BRAND,
  GRADING_ID_BRAND,
  ARTIFACT_ID_BRAND,
  CANONICAL_PROJECT_RELATIVE_PATH_BRAND,
  EVAL_ID_BRAND,
  EXECUTION_IDENTITY_DIGEST_BRAND,
  EXPERIMENT_ID_BRAND,
  FILE_CHANGE_ID_BRAND,
  isPortableSegment,
  isCanonicalProjectRelativePath,
  isRecordDomainIdentity,
  isRecordBlobKey,
  isSha256Digest,
  isUtcMillis,
  RECORD_BLOB_KEY_BRAND,
  RUN_ID_BRAND,
  SHA256_DIGEST_BRAND,
  SLOT_ID_BRAND,
  SOURCE_ITEM_ID_BRAND,
  UTC_MILLIS_BRAND,
  type AttemptId,
  type GradingId,
  type ArtifactId,
  type CanonicalProjectRelativePath,
  type EvalId,
  type ExecutionIdentityDigest,
  type ExperimentId,
  type FileChangeId,
  type RecordBlobKey,
  type RunId,
  type Sha256Digest,
  type SlotId,
  type SourceItemId,
  type UtcMillis,
} from "../model/identifiers.ts";

const PortableSegmentTextSchema = Schema.String.check(
  Schema.makeFilter(isPortableSegment, {
    identifier: "RecordPortableSegment",
    description: "an ASCII portable file-name segment without path separators or reserved device names",
  }),
);

export const RunIdSchema: Schema.Codec<RunId, string> = PortableSegmentTextSchema.pipe(Schema.brand(RUN_ID_BRAND));

export const SlotIdSchema: Schema.Codec<SlotId, string> = PortableSegmentTextSchema.pipe(Schema.brand(SLOT_ID_BRAND));

export const AttemptIdSchema: Schema.Codec<AttemptId, string> = PortableSegmentTextSchema.pipe(
  Schema.brand(ATTEMPT_ID_BRAND),
);

export const GradingIdSchema: Schema.Codec<GradingId, string> = Schema.String.check(
  Schema.isPattern(/^[0-9A-HJKMNP-TV-Z]{6}$/u),
).pipe(Schema.brand(GRADING_ID_BRAND));

const RecordDomainIdentitySchema = Schema.String.check(
  Schema.makeFilter(isRecordDomainIdentity, {
    identifier: "RecordDomainIdentity",
    description: "a bounded durable identity without control characters",
  }),
);

export const ExperimentIdSchema: Schema.Codec<ExperimentId, string> = RecordDomainIdentitySchema.pipe(
  Schema.brand(EXPERIMENT_ID_BRAND),
);

export const EvalIdSchema: Schema.Codec<EvalId, string> = RecordDomainIdentitySchema.pipe(Schema.brand(EVAL_ID_BRAND));

export const ExecutionIdentityDigestSchema: Schema.Codec<ExecutionIdentityDigest, string> = Schema.String.check(
  Schema.makeFilter(isSha256Digest, {
    identifier: "ExecutionIdentityDigest",
    description: "a lowercase hexadecimal SHA-256 execution identity digest",
  }),
).pipe(Schema.brand(EXECUTION_IDENTITY_DIGEST_BRAND));

export const Sha256DigestSchema: Schema.Codec<Sha256Digest, string> = Schema.String.check(
  Schema.makeFilter(isSha256Digest, {
    identifier: "Sha256Digest",
    description: "a lowercase hexadecimal SHA-256 digest",
  }),
).pipe(Schema.brand(SHA256_DIGEST_BRAND));

export const SourceItemIdSchema: Schema.Codec<SourceItemId, string> = PortableSegmentTextSchema.pipe(
  Schema.brand(SOURCE_ITEM_ID_BRAND),
);

export const FileChangeIdSchema: Schema.Codec<FileChangeId, string> = PortableSegmentTextSchema.pipe(
  Schema.brand(FILE_CHANGE_ID_BRAND),
);

export const ArtifactIdSchema: Schema.Codec<ArtifactId, string> = PortableSegmentTextSchema.pipe(
  Schema.brand(ARTIFACT_ID_BRAND),
);

export const RecordBlobKeySchema: Schema.Codec<RecordBlobKey, string> = Schema.String.check(
  Schema.makeFilter(isRecordBlobKey, {
    identifier: "RecordBlobKey",
    description: "an opaque portable Attachment blob key",
  }),
).pipe(Schema.brand(RECORD_BLOB_KEY_BRAND));

export const CanonicalProjectRelativePathSchema: Schema.Codec<CanonicalProjectRelativePath, string> =
  Schema.String.check(
    Schema.makeFilter(isCanonicalProjectRelativePath, {
      identifier: "CanonicalProjectRelativePath",
      description: "a slash-separated project-relative path without dot segments",
    }),
  ).pipe(Schema.brand(CANONICAL_PROJECT_RELATIVE_PATH_BRAND));

export const UtcMillisSchema: Schema.Codec<UtcMillis, number> = Schema.Number.check(
  Schema.makeFilter(isUtcMillis, {
    identifier: "UtcMillis",
    description: "a non-negative JSON-safe Unix-epoch millisecond value",
  }),
).pipe(Schema.brand(UTC_MILLIS_BRAND));
