export const RECORD_SQLITE_FORMAT = "niceeval.record.4";
export const RECORD_SQLITE_CHUNK_BYTES = 256 * 1024;
export const RECORD_SQLITE_MAX_PUBLISH_ROWS = 4_096;
export const RECORD_SQLITE_MAX_PUBLISH_BYTES = 8 * 1024 * 1024;
export const RECORD_SQLITE_MAX_ROW_BYTES = 1024 * 1024;
export const RECORD_SQLITE_MAX_PAGE_ROWS = 64;
export const RECORD_SQLITE_MAX_PAGE_BYTES = 4 * 1024 * 1024;
export const RECORD_SQLITE_VALIDATION_DEADLINE_MS = 30_000;
export type RecordOwnerKind = import("../model/core.ts").RecordAttachmentOwner;
export type GradingCause = import("../model/core.ts").GradingCause;
export type BindingAction = "executed" | "regraded" | "carried" | "accepted";

export interface PersistedSlot {
  readonly slotId: string;
  readonly ordinal: number;
  readonly evalId: string;
  readonly attemptOrdinal: number;
  readonly executionIdentityDigest: string;
  readonly gradingIdentityDigest: string;
  readonly runsAgent: boolean;
}

export interface PersistedAttempt {
  readonly attemptId: string;
  /** Canonical, persisted 60-bit locator projection. It is intentionally non-unique. */
  readonly attemptLocator: string;
  readonly slotId: string;
  readonly outcome: import("../model/core.ts").AttemptOutcome;
  readonly closureDigest: string;
  readonly publishedRevision: number;
}

export interface PersistedSkip {
  readonly reason: string;
  readonly truncated: boolean;
}

/** One grading published by this Run; its Attempt can belong to another Run. */
export interface PersistedGrading {
  readonly attemptId: string;
  readonly gradingId: string;
  readonly gradingIdentityDigest: string;
  readonly cause: GradingCause;
  readonly baseGradingId: string | undefined;
  readonly skip: PersistedSkip | undefined;
  readonly closureDigest: string;
  readonly publishedRevision: number;
}

export type PersistedMember =
  | {
      readonly slotId: string;
      readonly action: BindingAction;
      readonly bindingRevision: number;
      readonly attempt: {
        readonly originRunId: string;
        readonly attemptId: string;
        readonly publishedRevision: number;
      };
      readonly grading: { readonly runId: string; readonly gradingId: string };
    }
  | {
      readonly slotId: string;
      readonly absenceReason: import("../../run/protocol.ts").RunAbsenceReason;
      readonly absenceRevision: number;
    };

export interface PersistedAttachmentReference {
  readonly ordinal: number;
  readonly owner: RecordOwnerKind;
  readonly family: string;
  readonly canonicalBytes: Uint8Array;
  readonly referenceDigest: string;
}

export interface PersistedCollectionItem {
  readonly ordinal: number;
  readonly logicalIdentity: string;
  readonly canonicalBytes: Uint8Array;
  readonly canonicalDigest: string;
}

export interface PersistedContentChunk {
  readonly ordinal: number;
  readonly bytes: Uint8Array;
  readonly chunkDigest: string;
}

export interface SealedRunSummary {
  readonly runId: string;
  /** Absent for a Run rebuilt from its archive. */
  readonly writerGeneration: string | undefined;
  readonly startedAt: string;
  readonly logicalSealIdentity: string;
  readonly slotCount: number;
  readonly memberCount: number;
  readonly attemptCount: number;
  readonly attachmentCount: number;
  readonly contentCount: number;
  readonly contentByteLength: number;
}

export interface SealedRunCutoff {
  /** Pinned publication identity; standalone inventory reads hash the ordered Seals. */
  readonly identity: string;
  readonly runCount: number;
}

export interface SealedRunSummaryPage {
  readonly cutoff: SealedRunCutoff;
  readonly afterRunId: string;
  readonly summaries: readonly SealedRunSummary[];
  readonly nextAfterRunId: string | null;
}

export interface AttemptLocatorCandidateRun {
  readonly locator: string;
  readonly originRunId: string;
  readonly attemptId: string;
  readonly relation: "origin" | "target";
  readonly runId: string;
}

export interface AttemptLocatorCandidates {
  readonly locator: string;
  /** True when the non-unique locator names more than one exact Attempt identity. */
  readonly ambiguous: boolean;
  readonly candidates: readonly AttemptLocatorCandidateRun[];
}

/** One logical position; the current execution Run is not its own source. */
export interface SourceBarrierRequest {
  readonly experimentId: string;
  readonly evalId: string;
  readonly attemptOrdinal: number;
  readonly excludeRunId: string | undefined;
}

export interface SourceBarrierCandidate {
  readonly runId: string;
  readonly createdRevision: number;
}

export interface ContentChunkPage {
  readonly contentId: string;
  readonly afterOrdinal: number;
  readonly chunks: readonly PersistedContentChunk[];
  readonly nextOrdinal: number | null;
}

export interface CollectionItemPage {
  readonly attachmentId: string;
  readonly afterOrdinal: number;
  readonly items: readonly PersistedCollectionItem[];
  readonly nextOrdinal: number | null;
}

export interface AppendContentChunksInput {
  readonly runId: string;
  readonly writerGeneration: string;
  readonly contentId: string;
  readonly chunks: readonly PersistedContentChunk[];
  readonly completion?: Pick<PersistedContentMetadata, "byteLength" | "digest" | "chunkCount">;
  readonly deadlineEpochMs: number;
}

/** Bounded ordered content operations committed in one worker transaction. */
export interface StageContentBatchInput {
  readonly runId: string;
  readonly writerGeneration: string;
  readonly deadlineEpochMs: number;
  readonly commands: readonly (
    | {
        readonly kind: "admit";
        readonly attachmentId: string;
        readonly contentId: string;
        readonly logicalHandle: string;
      }
    | {
        readonly kind: "append";
        readonly contentId: string;
        readonly chunks: readonly PersistedContentChunk[];
        readonly completion?: Pick<PersistedContentMetadata, "byteLength" | "digest" | "chunkCount">;
      }
  )[];
}

export interface AdmitAttemptInput {
  readonly runId: string;
  readonly writerGeneration: string;
  readonly slotId: string;
  readonly attemptId: string;
  readonly attemptLocator: string;
  readonly deadlineEpochMs: number;
}

export interface DiscardAttemptInput {
  readonly runId: string;
  readonly writerGeneration: string;
  readonly attemptId: string;
  readonly deadlineEpochMs: number;
}

export interface AdmitGradingInput {
  readonly runId: string;
  readonly writerGeneration: string;
  readonly attemptId: string;
  readonly gradingId: string;
  readonly gradingIdentityDigest: string;
  readonly cause: GradingCause;
  readonly baseGradingId: string | undefined;
  readonly deadlineEpochMs: number;
}

export interface DiscardGradingInput {
  readonly runId: string;
  readonly writerGeneration: string;
  readonly attemptId: string;
  readonly gradingId: string;
  readonly deadlineEpochMs: number;
}

export interface SealAttemptInput {
  readonly runId: string;
  readonly writerGeneration: string;
  readonly attemptId: string;
  readonly outcome: import("../model/core.ts").AttemptOutcome;
  readonly deadlineEpochMs: number;
}

export interface SealGradingInput {
  readonly runId: string;
  readonly writerGeneration: string;
  readonly attemptId: string;
  readonly gradingId: string;
  readonly skip: PersistedSkip | undefined;
  readonly deadlineEpochMs: number;
}

/** The frozen content a publication transaction must match. */
export interface SealedClosure {
  readonly closureDigest: string;
}

export interface AdmitAttachmentInput {
  readonly runId: string;
  readonly writerGeneration: string;
  readonly attachmentId: string;
  readonly ownerKind: RecordOwnerKind;
  readonly ownerAttemptId: string | undefined;
  readonly ownerGradingId: string | undefined;
  readonly family: string;
  readonly familyRevision: number | undefined;
  readonly deadlineEpochMs: number;
}

export interface AdmitContentInput {
  readonly runId: string;
  readonly writerGeneration: string;
  readonly attachmentId: string;
  readonly contentId: string;
  readonly logicalHandle: string;
  readonly deadlineEpochMs: number;
}

export interface FinalizedAttachmentMetadata {
  readonly attachmentId: string;
  readonly logicalIdentity: string;
  readonly canonicalBytes: Uint8Array;
  readonly canonicalDigest: string;
  readonly logicalInventoryBytes: Uint8Array;
  readonly inventoryDigest: string;
  readonly contents: readonly PersistedContentMetadata[];
}

export interface FinalizeAttachmentInput {
  readonly runId: string;
  readonly writerGeneration: string;
  readonly attachment: FinalizedAttachmentMetadata;
  readonly deadlineEpochMs: number;
}

export interface StageAttachmentReferencesInput {
  readonly runId: string;
  readonly writerGeneration: string;
  readonly attachmentId: string;
  readonly references: readonly PersistedAttachmentReference[];
  readonly deadlineEpochMs: number;
}

export interface StageCollectionItemsInput {
  readonly runId: string;
  readonly writerGeneration: string;
  readonly attachmentId: string;
  readonly items: readonly PersistedCollectionItem[];
  readonly deadlineEpochMs: number;
}

export interface PersistedContentMetadata {
  readonly contentId: string;
  readonly logicalHandle: string;
  readonly byteLength: number;
  readonly digest: string;
  readonly chunkCount: number;
}

export interface SealedAttachmentDocument {
  readonly attachmentId: string;
  readonly ownerKind: RecordOwnerKind;
  /** The Run that wrote it; for a grading, the Run that published the grading. */
  readonly ownerRunId: string;
  readonly ownerAttemptId: string | undefined;
  readonly ownerGradingId: string | undefined;
  readonly family: string;
  readonly familyRevision: number | undefined;
  readonly logicalIdentity: string;
  readonly canonicalBytes: Uint8Array;
  readonly canonicalDigest: string;
  readonly logicalInventoryBytes: Uint8Array;
  readonly inventoryDigest: string;
  readonly references: readonly PersistedAttachmentReference[];
  readonly collectionItems: readonly PersistedCollectionItem[];
  readonly contents: readonly PersistedContentMetadata[];
}

export interface SealedAttachmentMetadata extends Omit<SealedAttachmentDocument, "collectionItems"> {
  readonly collectionItemCount: number;
  readonly collectionItemByteLength: number;
}

export interface SealedRunCore {
  readonly runId: string;
  readonly source: "executed" | "archive";
  readonly createdRevision: number;
  readonly invocationId: string;
  readonly experimentId: string;
  readonly contextBytes: Uint8Array;
  readonly writerGeneration: string | undefined;
  readonly startedAt: string;
  /** Absent while the Run is still active. */
  readonly completedAt: string | undefined;
  readonly logicalSealIdentity: string;
  readonly slots: readonly PersistedSlot[];
  readonly attempts: readonly PersistedAttempt[];
  readonly gradings: readonly PersistedGrading[];
  readonly members: readonly PersistedMember[];
  readonly attachments: readonly SealedAttachmentMetadata[];
}

/** One immutable Record read owns publication visibility, closure, and its derived overview. */
export interface PublishedSealedRun {
  readonly core: SealedRunCore;
  readonly summary: SealedRunSummary;
}

/** Host-private Sources append; staged Content belongs to an unpublished Attempt until this commit. */
export interface AppendRunSourcesInput {
  readonly runId: string;
  readonly writerGeneration: string;
  readonly attemptId: string;
  /** Set when a regrade needs the Sources; its Attempt then belongs to an earlier Run. */
  readonly gradingId: string | undefined;
  readonly stagingAttachmentId: string;
  readonly expectedLogicalIdentity: string | undefined;
  readonly attachment: FinalizedAttachmentMetadata;
  readonly deadlineEpochMs: number;
}
