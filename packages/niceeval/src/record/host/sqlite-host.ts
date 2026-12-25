import { createHash } from "node:crypto";
import { Cause, Effect, Result, Exit, Option, Queue, Schema, Semaphore, Stream } from "effect";
import { encodeAttemptLocator } from "../../attempt-locator.ts";
import { RecordCoordination, type RecordCoordinationService } from "../../coordination/record-leases.ts";
import {
  makeRecordAttachmentCatalog,
  type AnyRecordAttachmentPersistence,
  type RecordAttachmentCatalog,
  type RecordAttachmentDefinition,
  type RecordAttachmentPersistence,
} from "../attachment/index.ts";
import {
  enumerateRecordAttachmentClosure,
  hydrateRecordAttachmentCurrent,
  isRecordAttachmentSchema,
  mintRecordAttachmentReference,
  recordAttachmentReferenceWire,
  resolveRecordAttachmentDefinition,
  RecordAttachmentReference,
  RecordAttachmentCanonicalLimits,
} from "../attachment/protocol.ts";
import {
  isRecordTextContentHandle,
  mintRecordContentHandle,
  type RecordContentHandle,
  type RecordTextContentHandle,
} from "../attachment/content.ts";
import {
  AttemptIdSchema,
  GradingIdSchema,
  RecordBlobKeySchema,
  RunIdSchema,
  Sha256DigestSchema,
} from "../codec/identifiers.ts";
import {
  ATTACHMENT_INLINE_BYTES,
  ATTACHMENT_INVENTORY_HANDLE,
  ATTACHMENT_PAYLOAD_HANDLE,
  attachmentInventoryPointerBytes,
  attachmentPayloadPointerBytes,
  attachmentValueContents,
  collectionItemContentHandle,
  collectionItemPointerBytes,
  readAttachmentPayload,
} from "../sqlite/attachment-payload.ts";
import { decodeMemberDocument } from "../codec/index.ts";
import { decodeStoredRun, type StoredRunDocuments } from "../codec/stored-run.ts";
import { canonicalizeRecordJson } from "../definition/canonical.ts";
import {
  RecordCoreInvalid,
  RecordReferenceInvalid,
  nonEmptyRecordIssues,
  recordIssue,
  type NonEmptyRecordIssues,
} from "../errors/record-errors.ts";
import { sourcesRecordAttachment } from "../family/sources/definition.ts";
import type { SourcesAttachmentBuild } from "../../sources/attachment.ts";
import { NiceEvalRecordAttachmentPersistences } from "../family/catalog.ts";
import {
  attemptRecordAppendCommandRuntime,
  attemptRecordCollectionRuntime,
  recordContributionFromAttachmentPersistence,
  recordContributionRuntime,
  recordDefinitionAttachment,
  recordWriteCommandPayload,
  type AttemptRecordAppendCommand,
  type AttemptRecordCollectionDefinition,
  type AttemptRecordCollectionLimitation,
  type AttemptRecordCollectionRuntime,
  type RecordContribution,
  type RecordWriteCommand,
} from "../authoring.ts";
import type { AttemptOutcome, GradingSkip, RecordAttachmentOwner, RecordGradingRef } from "../model/core.ts";
import {
  compareCanonicalIdentity,
  type AttemptId,
  type GradingId,
  type RunId,
  type Sha256Digest,
  type SlotId,
} from "../model/identifiers.ts";
import type { RecordCoreRead, RecordWarning } from "../model/read-state.ts";
import { RecordResourceLimitExceeded } from "../platform/errors.ts";
import { recordRootPaths, type RecordRoot } from "../platform/root.ts";
import { RecordEntropy, type RecordEntropyService } from "../platform/services.ts";
import {
  FamilyDefinitionRequired,
  RecordBootstrapInvalid,
  RecordHandleInvalid,
  RecordIntegrityFailure,
  RecordReaderClosed,
  RecordSealIncomplete,
  type RecordReaderOpenError,
  type RecordReaderReadError,
} from "../reader/errors.ts";
import {
  ProjectStateDatabase,
  RECORD_SQLITE_CHUNK_BYTES,
  RECORD_SQLITE_MAX_PAGE_ROWS,
  RECORD_SQLITE_MAX_PUBLISH_BYTES,
  RECORD_SQLITE_MAX_PUBLISH_ROWS,
  SqliteRecordError,
  type FinalizedAttachmentMetadata,
  type PersistedAttachmentReference,
  type PersistedCollectionItem,
  type PersistedContentChunk,
  type PersistedContentMetadata,
  type SealedAttachmentMetadata,
  type SealedRunCore,
  type StorageWorkerClient,
} from "../sqlite/index.ts";
import {
  attachmentId,
  attachmentLogicalIdentity,
  collectionItemLogicalIdentity,
  compareCanonicalCodeUnits,
  contentId,
  hashCanonicalTuple,
} from "../sqlite/seal.ts";
import {
  prepareStreamingRecordAttachment,
  type AttachedContentError,
  type AttachedContentRequirements,
  type PreparedStreamingRecordAttachment,
  type RecordAttachmentSessionBuilder,
} from "../writer/current-attachment.ts";
import {
  recordAlreadyWritten,
  recordAppendCommandInvalid,
  recordCollectionDefinitionInvalid,
  recordCollectionNotClosed,
  recordDraftStateError,
  recordOwnerDefinitionMismatch,
  recordWriterClosed,
} from "../writer/errors.ts";
import { encodeRecordJsonUtf8, RECORD_JSON_MAXIMUM_BYTES } from "../writer/limits.ts";
import type { RecordWriteError } from "../writer/types.ts";
import type {
  AttemptRecordsWriter,
  AttemptWriteSession,
  GradingWriteSession,
  OpenRunWriterRequest,
  OwnerRecordsWriter,
  ReadableAttempt,
  ReadableRun,
  RecordAttachmentContentReader,
  RecordAttachmentRead,
  RecordCompleteView,
  RecordHostSDK,
  RecordReadSession,
  RecordSelection,
  RecordSelectionProblem,
  RecordSelectionRequest,
  RunWriteSession,
  SelectedAttemptRef,
  SelectedOwnerRef,
  SelectedRunFacts,
  SelectedRunRef,
} from "./types.ts";
import {
  attemptWriteSessionBrand,
  gradingWriteSessionBrand,
  runWriteSessionBrand,
  selectedAttemptRefBrand,
  selectedOwnerRefBrand,
  selectedRunRefBrand,
} from "./types.ts";
import {
  acquireProjectRecordReadSession,
  type PinnedRecordReadSession,
  type SealedRunSummary,
} from "../sqlite/index.ts";
import type { SealedClosure, StageContentBatchInput, SourceBarrierRequest } from "../sqlite/types.ts";
import { bindReference, type RunStorageCommandError } from "../../run/storage/sqlite.ts";
import type {
  BindReferenceInput,
  PublicationReceipt,
  PublishedGradingRef,
  RunResourcePage,
} from "../../run/storage/types.ts";
import { RunStorageError } from "../../run/storage/errors.ts";

type AnyDefinition<Owner extends RecordAttachmentOwner = RecordAttachmentOwner> = RecordAttachmentDefinition<
  Owner,
  string,
  Schema.Top
>;
type AnyPersistence = RecordAttachmentPersistence<AnyDefinition, number | undefined>;
const WRITE_DEADLINE_MS = 30_000;
const MAILBOX_COMMANDS = 64;
const COLLECTION_READ_MAX_ROWS = 10_000;
const WHOLE_VALUE_MAX_BYTES = 16 * 1024 * 1024;
const CONTENT_BATCH_CHUNKS = Math.min(
  4,
  Math.max(1, Math.floor(RECORD_SQLITE_MAX_PUBLISH_BYTES / RECORD_SQLITE_CHUNK_BYTES)),
);
const CONTENT_READ_PAGE_ROWS = Math.min(4, RECORD_SQLITE_MAX_PAGE_ROWS);
const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const canonicalLimits = {
  maximumJsonBytes: RECORD_JSON_MAXIMUM_BYTES,
  maximumDepth: 64,
  maximumNodes: 100_000,
  maximumObjectKeys: 10_000,
  maximumArrayItems: 100_000,
  maximumKeyUtf8Bytes: 16_384,
  maximumStringUtf8Bytes: 1_048_576,
};

function digest(bytes: Uint8Array): Sha256Digest {
  const value = createHash("sha256").update(bytes).digest("hex");
  const decoded = Schema.decodeUnknownResult(Sha256DigestSchema)(value);
  if (Result.isFailure(decoded)) throw new Error("invalid SHA-256");
  return decoded.success;
}
function canonicalBytes(value: unknown, limits = canonicalLimits): Uint8Array | undefined {
  const canonical = canonicalizeRecordJson(value, limits);
  return Result.isFailure(canonical) ? undefined : encodeRecordJsonUtf8(canonical.success);
}
function parseJson(bytes: Uint8Array): unknown | undefined {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return undefined;
  }
}
function invalidIssues(path: readonly string[] = []): NonEmptyRecordIssues {
  return nonEmptyRecordIssues([recordIssue("record-schema-invalid", path)])!;
}
function coreInvalid(): RecordCoreInvalid {
  return new RecordCoreInvalid({ code: "record-core-invalid", issues: invalidIssues(["core"]) });
}
function deadline(): number {
  return Date.now() + WRITE_DEADLINE_MS;
}
function storageRoot(root: RecordRoot): string | undefined {
  return recordRootPaths(root)?.portableRoot;
}
function sameRoot(a: RecordRoot, b: RecordRoot): boolean {
  return storageRoot(a) !== undefined && storageRoot(a) === storageRoot(b);
}
function storageFailureCause(cause: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  while (cause !== undefined && !seen.has(cause)) {
    seen.add(cause);
    if (!(cause instanceof Error)) {
      parts.push(typeof cause === "string" ? cause : `non-Error failure (${typeof cause})`);
      break;
    }
    const code: unknown = Reflect.get(cause, "code");
    parts.push(`${cause.name}${typeof code === "string" ? ` [${code}]` : ""}: ${cause.message}`);
    cause = cause.cause;
  }
  return parts.join("; caused by: ");
}
function sqliteEffect<A>(operation: () => Promise<A>): Effect.Effect<A, SqliteRecordError> {
  return Effect.tryPromise({
    try: operation,
    catch: (cause) =>
      cause instanceof SqliteRecordError
        ? cause
        : new SqliteRecordError(
            "record-sqlite-error",
            "record-host",
            `storage worker failed: ${storageFailureCause(cause)}`,
            { cause },
          ),
  });
}
function withWriteAdmission<A>(
  coordination: RecordCoordinationService,
  root: RecordRoot,
  operation: (deadlineEpochMs: number) => Promise<A>,
): Effect.Effect<A, RecordWriteError> {
  const deadlineEpochMs = deadline();
  return Effect.uninterruptibleMask((restore) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* restore(
          coordination.enterRecordWriteBatch({
            root,
            deadlineEpochMs,
          }),
        );
        // The storage worker owns the synchronous SQLite transaction. Once it has
        // admission, interruption waits for its Promise to settle so the scope
        // cannot release the writer owner before COMMIT or ROLLBACK.
        return yield* sqliteEffect(() => operation(deadlineEpochMs));
      }),
    ),
  );
}
function exactMarker(value: unknown, key: string): unknown | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== 1 || keys[0] !== key) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor?.enumerable && "value" in descriptor ? descriptor.value : undefined;
}
function hasOwnMarker(value: unknown, key: string): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, key)
  );
}

interface CollectionState {
  readonly authoring: AttemptRecordCollectionRuntime;
  readonly attachmentId: string;
  nextOrdinal: number;
  encodedBytes: number;
  readonly itemHash: ReturnType<typeof createHash>;
  completion:
    | { readonly state: "complete" }
    | {
        readonly state: "partial";
        readonly limitations: readonly [AttemptRecordCollectionLimitation, ...AttemptRecordCollectionLimitation[]];
      }
    | undefined;
}
type OwnerRuntime =
  | { readonly kind: "run"; readonly runId: RunId }
  | { readonly kind: "attempt"; readonly runId: RunId; readonly attemptId: AttemptId }
  | {
      readonly kind: "grading";
      /** The Run that publishes the grading. */
      readonly runId: RunId;
      readonly attemptId: AttemptId;
      readonly gradingId: GradingId;
    };
/** One owner that still accepts Attachments. */
interface OwnerWriter<Owner extends OwnerRuntime = OwnerRuntime> {
  readonly run: RunRuntime;
  readonly owner: Owner;
  state: "open" | "completing" | "completed" | "failed";
  readonly families: Set<string>;
}
interface AttemptRuntime extends OwnerWriter<Extract<OwnerRuntime, { readonly kind: "attempt" }>> {
  readonly collections: Map<string, CollectionState>;
  pendingAppends: number;
  readonly appendAcks: Queue.Queue<void>;
  handle: AttemptWriteSession | undefined;
}
type GradingRuntime = OwnerWriter<Extract<OwnerRuntime, { readonly kind: "grading" }>>;
interface AppendCommand {
  readonly attempt: AttemptRuntime;
  readonly attachmentId: string;
  readonly bytes: number;
  readonly item: PersistedCollectionItem;
}
interface RunRuntime {
  readonly root: RecordRoot;
  readonly client: StorageWorkerClient;
  readonly coordination: RecordCoordinationService;
  readonly entropy: RecordEntropyService;
  readonly catalog: RecordAttachmentCatalog;
  readonly writerGeneration: string;
  readonly runId: RunId;
  readonly lock: Semaphore.Semaphore;
  readonly queue: Queue.Queue<AppendCommand>;
  readonly attempts: Map<AttemptId, AttemptRuntime>;
  /** The Run as an Attachment owner. */
  readonly writer: OwnerWriter;
  state: "open" | "closed" | "failed";
  failure: RecordWriteError | undefined;
  handle: RunWriteSession | undefined;
}
interface ReaderLifecycle {
  closed: boolean;
}
interface ReaderRuntime {
  readonly root: RecordRoot;
  readonly catalog: RecordAttachmentCatalog;
  readonly lifecycle: ReaderLifecycle;
  readonly session: PinnedRecordReadSession;
  readonly runs: WeakMap<SelectedRunRef, RunId>;
  readonly attempts: WeakMap<
    SelectedAttemptRef,
    { readonly runId: RunId; readonly attemptId: AttemptId; readonly grading: RecordGradingRef }
  >;
  readonly owners: WeakMap<SelectedOwnerRef, OwnerRuntime>;
  readonly selections: WeakSet<RecordSelection>;
  readonly coreCache: Map<RunId, SealedRunCore>;
  readonly runRefs: Map<RunId, SelectedRunRef>;
  readonly attemptRefs: Map<string, SelectedAttemptRef>;
  readonly content: WeakMap<
    RecordContentHandle,
    {
      readonly contentId: string;
      readonly logicalHandle: string;
      readonly byteLength: number;
      readonly digest: string;
      readonly chunkCount: number;
    }
  >;
}
function pinnedReadError(cause: unknown): SqliteRecordError {
  return cause instanceof SqliteRecordError
    ? cause
    : new SqliteRecordError(
        cause instanceof RunStorageError && cause.code === "run-storage-invalid"
          ? "record-database-invalid"
          : "record-sqlite-error",
        "record-reader",
        "Could not read selected facts",
        { cause },
      );
}
function pinnedRead<A>(read: () => A): Effect.Effect<A, SqliteRecordError> {
  return Effect.try({ try: read, catch: pinnedReadError });
}
const readers = new WeakMap<RecordReadSession, ReaderRuntime>();
const runSessions = new WeakMap<object, RunRuntime>();
const attemptSessions = new WeakMap<object, AttemptRuntime>();
const gradingSessions = new WeakMap<object, GradingRuntime>();
const selectedAttemptCapabilities = new WeakMap<
  SelectedAttemptRef,
  { readonly root: RecordRoot; readonly lifecycle: ReaderLifecycle }
>();

const exactReferenceBrand: unique symbol = Symbol("record/planning-reference");
/** Host-private proof of an exact publication, independent of a reader. */
export interface PlanningExactReference {
  readonly record: RecordRoot;
  readonly originRunId: RunId;
  readonly attemptId: AttemptId;
  readonly grading: RecordGradingRef;
  readonly [exactReferenceBrand]: true;
}
const exactReferences = new WeakSet<PlanningExactReference>();

function planningCorruption(error: RecordReaderReadError): boolean {
  return (
    error instanceof RecordIntegrityFailure ||
    (error instanceof SqliteRecordError &&
      ["record-database-invalid", "record-content-invalid", "record-seal-incomplete"].includes(error.code))
  );
}

export function detachPlanningReference(
  reader: RecordReadSession,
  attempt: SelectedAttemptRef,
): PlanningExactReference | undefined {
  const runtime = readers.get(reader),
    capability = selectedAttemptCapabilities.get(attempt);
  if (runtime === undefined || runtime.lifecycle.closed || capability?.lifecycle !== runtime.lifecycle)
    return undefined;
  const reference: PlanningExactReference = Object.freeze({
    record: runtime.root,
    originRunId: attempt.originRunId,
    attemptId: attempt.attemptId,
    grading: attempt.grading,
    [exactReferenceBrand]: true as const,
  });
  exactReferences.add(reference);
  return reference;
}

/** Binds a planned reference; the transaction checks that both publications still exist. */
export function bindPlanningReference(
  root: RecordRoot,
  input: Omit<BindReferenceInput, "reference" | "deadlineEpochMs"> & { readonly reference: PlanningExactReference },
): Effect.Effect<PublicationReceipt, RecordReferenceInvalid | RunStorageCommandError, ProjectStateDatabase> {
  const { reference } = input;
  const rootPath = storageRoot(root);
  if (rootPath === undefined || !exactReferences.has(reference) || !sameRoot(root, reference.record))
    return Effect.fail(new RecordReferenceInvalid({ code: "record-reference-invalid" }));
  const published: PublishedGradingRef = {
    originRunId: reference.originRunId,
    attemptId: reference.attemptId,
    gradingRunId: reference.grading.runId,
    gradingId: reference.grading.gradingId,
  };
  return bindReference(rootPath, { ...input, reference: published, deadlineEpochMs: deadline() });
}

/** Selects the origin Run of an Attempt and, for a later grading, every closed Run that binds one of its gradings. */
export function selectPlanningLocator(
  reader: RecordReadSession,
  locator: string,
  laterGrading: boolean,
): Effect.Effect<RecordSelection, RecordReaderReadError> {
  return Effect.gen(function* () {
    const runtime = readers.get(reader);
    if (runtime === undefined || runtime.lifecycle.closed)
      return yield* Effect.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
    const candidates = yield* pinnedRead(() =>
      runtime.session.findAttemptLocatorCandidates(locator, 256, laterGrading),
    );
    const runIds = yield* Schema.decodeUnknownEffect(Schema.Array(RunIdSchema))([
      ...new Set(candidates.candidates.map((candidate) => candidate.runId)),
    ]).pipe(Effect.mapError(() => new RecordHandleInvalid({ code: "record-handle-invalid" })));
    return yield* reader.selectRuns({ runIds, includePublishedActive: true });
  });
}

/** Select barriers before loading Core; fetch only those barriers and necessary origins. */
export function selectPlanningSources(reader: RecordReadSession, positions: readonly SourceBarrierRequest[]) {
  return Effect.gen(function* () {
    const runtime = readers.get(reader);
    if (runtime === undefined || runtime.lifecycle.closed)
      return yield* Effect.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
    const candidates = yield* pinnedRead(() =>
      positions.flatMap((position) => {
        const candidate = runtime.session.findSourceBarrierCandidate(position);
        return candidate === undefined ? [] : [{ ...candidate, position }];
      }),
    );
    const sourceIds = [...new Set(candidates.map((candidate) => candidate.runId))];
    const experimentByRun = new Map(candidates.map((candidate) => [candidate.runId, candidate.position.experimentId]));
    const issuesByExperiment = new Map<string, NonEmptyRecordIssues>();
    const sourceProblem = (id: string, error: RecordReaderReadError) => {
      const experiment = experimentByRun.get(id);
      if (experiment !== undefined)
        issuesByExperiment.set(
          experiment,
          invalidIssues(["run", id, error.code, ...(error instanceof RecordIntegrityFailure ? [error.reason] : [])]),
        );
    };
    const resources: RunResourcePage["runs"][number][] = [];
    for (const id of sourceIds) {
      const result = yield* Effect.result(pinnedRead(() => runtime.session.readRunResource(id)));
      if (Result.isFailure(result)) {
        if (!planningCorruption(result.failure)) return yield* Effect.fail(result.failure);
        sourceProblem(id, result.failure);
      } else if (result.success !== undefined) resources.push(result.success);
    }
    const members = new Map<RunId, ReadableRun["members"]>();
    const ids = new Set(sourceIds);
    const witnessIds = new Set<string>();
    for (const resource of resources) {
      const runId = yield* Schema.decodeUnknownEffect(RunIdSchema)(resource.runId).pipe(
        Effect.mapError(() => new RecordHandleInvalid({ code: "record-handle-invalid" })),
      );
      const bindings: ReadableRun["members"][number][] = [];
      for (const slot of resource.slots) {
        if (
          !candidates.some(
            (candidate) =>
              candidate.runId === resource.runId &&
              candidate.position.evalId === slot.evalId &&
              candidate.position.attemptOrdinal === slot.attemptOrdinal,
          )
        )
          continue;
        const publication = slot.publication;
        if (publication.state !== "published") continue;
        const decoded = decodeMemberDocument({
          slotId: slot.slotId,
          action: publication.action,
          attempt: { originRunId: publication.originRunId, attemptId: publication.attemptId },
          grading: { runId: publication.gradingRunId, gradingId: publication.gradingId },
        });
        if (Result.isFailure(decoded) || decoded.success.attempt === null)
          return yield* Effect.fail(
            new RecordIntegrityFailure({ code: "record-integrity-failure", runId, reason: "core-invalid" }),
          );
        ids.add(publication.originRunId);
        ids.add(publication.gradingRunId);
        // A carried rename still needs its earlier accepted membership as
        // proof. The latest barrier and origin alone cannot establish it.
        if (publication.action === "carried") {
          const witnesses = yield* pinnedRead(() =>
            runtime.session.findAcceptedAttemptRunIds({
              experimentId: resource.experimentId,
              originRunId: publication.originRunId,
              attemptId: publication.attemptId,
              bindingRevision: publication.bindingRevision,
            }),
          );
          for (const witness of witnesses) {
            ids.add(witness);
            witnessIds.add(witness);
          }
        }
        bindings.push({
          document: decoded.success,
          bindingRevision: publication.bindingRevision,
          attempt: attemptRef(
            runtime,
            decoded.success.attempt.originRunId,
            decoded.success.attempt.attemptId,
            decoded.success.grading,
          ),
        });
      }
      members.set(runId, bindings);
    }
    // The planned grading identity of a witness is only in its Run resource. Without it the witness proves nothing.
    const witnesses: RunResourcePage["runs"][number][] = [];
    for (const id of witnessIds) {
      if (sourceIds.includes(id)) continue;
      const read = yield* Effect.result(pinnedRead(() => runtime.session.readRunResource(id)));
      if (Result.isFailure(read) && !planningCorruption(read.failure)) return yield* Effect.fail(read.failure);
      if (Result.isSuccess(read) && read.success !== undefined) witnesses.push(read.success);
    }
    // A legacy barrier's members can reference origins outside this Experiment.
    const selections: RecordSelection[] = [];
    for (const id of ids) {
      const runId = yield* Schema.decodeUnknownEffect(RunIdSchema)(id).pipe(
        Effect.mapError(() => new RecordHandleInvalid({ code: "record-handle-invalid" })),
      );
      const result = yield* Effect.result(reader.selectRuns({ runIds: [runId], includePublishedActive: true }));
      if (Result.isFailure(result)) {
        if (!planningCorruption(result.failure)) return yield* Effect.fail(result.failure);
        sourceProblem(id, result.failure);
        continue;
      }
      selections.push(result.success);
      if (sourceIds.includes(id))
        for (const ref of result.success.runRefs) {
          const run = yield* reader.readRun(ref);
          if (run.state !== "available") continue;
          const resource = resources.find((resource) => resource.runId === id);
          if (
            run.value.document.experimentId !== experimentByRun.get(id) ||
            (resource !== undefined &&
              (resource.slots.length !== run.value.document.expectedSlots.length ||
                resource.slots.some(
                  (slot) =>
                    !run.value.document.expectedSlots.some(
                      (expected) =>
                        expected.slotId === slot.slotId &&
                        expected.evalId === slot.evalId &&
                        expected.attemptOrdinal === slot.attemptOrdinal &&
                        expected.executionIdentityDigest === slot.executionIdentityDigest,
                    ),
                )))
          ) {
            sourceProblem(
              id,
              new RecordIntegrityFailure({ code: "record-integrity-failure", runId, reason: "core-invalid" }),
            );
          }
          for (const member of run.value.members) {
            const slot = run.value.document.expectedSlots.find((slot) => slot.slotId === member.document.slotId);
            if (
              slot !== undefined &&
              member.attempt !== undefined &&
              candidates.some(
                (candidate) =>
                  candidate.runId === id &&
                  candidate.position.evalId === slot.evalId &&
                  candidate.position.attemptOrdinal === slot.attemptOrdinal,
              )
            )
              ids.add(member.attempt.originRunId).add(member.attempt.grading.runId);
          }
        }
    }
    // Resource-only and missing origins are assessed per slot, never discarded
    // in favour of an older source barrier.
    const selection: RecordSelection = {
      runRefs: selections.flatMap((selection) => selection.runRefs),
      runFacts: selections.flatMap((selection) => selection.runFacts),
      expectedSlots: selections.flatMap((selection) => selection.expectedSlots),
      warnings: [],
      problems: selections
        .flatMap((selection) => selection.problems)
        .filter((problem) => sourceIds.includes(problem.runId) && !members.has(problem.runId)),
    };
    return {
      selection,
      resources: [...resources, ...witnesses],
      members,
      issuesByExperiment,
      experimentByRun,
    };
  });
}

interface SourcesAppendState {
  readonly items: readonly Record<string, unknown>[];
  readonly contents: readonly PersistedContentMetadata[];
  readonly logicalIdentity: string;
}
const sourcesAppendState = new WeakMap<RunRuntime, SourcesAppendState>();

/** Package-private Sources append. Ordinary attachment writers remain write-once. */
export function appendRunSources(
  session: RunWriteSession,
  writer: AttemptWriteSession | GradingWriteSession,
  value: SourcesAttachmentBuild,
): Effect.Effect<void, RecordWriteError> {
  const run = runSessions.get(session);
  const user = attemptSessions.get(writer) ?? gradingSessions.get(writer);
  if (run === undefined || user === undefined || user.run !== run) return Effect.fail(recordWriterClosed());
  return run.lock
    .withPermits(1)(
      Effect.gen(function* () {
        yield* assertRunOpen(run);
        if (user.state !== "open") return yield* Effect.fail(recordWriterClosed());
        const persistence = resolvePersistence(run.catalog, sourcesRecordAttachment, "run");
        if (Result.isFailure(persistence)) return yield* Effect.fail(persistence.failure);
        const prepared = yield* prepareStreamingRecordAttachment({ definition: sourcesRecordAttachment, value });
        const incoming = JSON.parse(new TextDecoder().decode(prepared.payloadBytes))["items-data"] as Record<
          string,
          unknown
        >[];
        const previous = sourcesAppendState.get(run);
        if (previous === undefined && run.writer.families.has(sourcesRecordAttachment.family))
          return yield* Effect.fail(recordAlreadyWritten({ owner: "run", family: sourcesRecordAttachment.family }));
        const items = [...(previous?.items ?? [])];
        const known = new Map(items.map((item) => [JSON.stringify([item.path, item.sha256]), item]));
        const additions: {
          readonly item: Record<string, unknown>;
          readonly source: (typeof prepared.contents)[number];
        }[] = [];
        for (const item of incoming) {
          const old = known.get(JSON.stringify([item.path, item.sha256]));
          if (old !== undefined) {
            if (old.sourceItemId !== item.sourceItemId) return yield* Effect.fail(coreInvalid());
            continue;
          }
          if (items.some((old) => old.sourceItemId === item.sourceItemId)) return yield* Effect.fail(coreInvalid());
          const oldHandle = (item.content as Record<string, string>)["$niceeval.record.content"];
          const source = prepared.contents.find(({ logicalHandle }) => logicalHandle === oldHandle);
          if (source === undefined) return yield* Effect.fail(coreInvalid());
          const logicalHandle = `source-${String(item.sourceItemId)}`;
          const next = { ...item, content: { "$niceeval.record.content": logicalHandle } };
          items.push(next);
          known.set(JSON.stringify([item.path, item.sha256]), next);
          additions.push({
            item: next,
            source: { ...source, logicalHandle, key: Schema.decodeUnknownSync(RecordBlobKeySchema)(logicalHandle) },
          });
        }
        if (additions.length === 0 && previous !== undefined) return;
        const gradingId = user.owner.kind === "grading" ? user.owner.gradingId : undefined;
        const targetId = attachmentIdentity({ kind: "run", runId: run.runId }, sourcesRecordAttachment.family);
        const stagingId = attachmentIdentity(user.owner, sourcesRecordAttachment.family);
        for (const [attachmentId, ownerKind, ownerAttemptId] of [
          [targetId, "run", undefined],
          [stagingId, user.owner.kind, user.owner.attemptId],
        ] as const)
          yield* withWriteAdmission(run.coordination, run.root, (deadlineEpochMs) =>
            run.client.admitAttachment({
              runId: run.runId,
              writerGeneration: run.writerGeneration,
              attachmentId,
              ownerKind,
              ownerAttemptId,
              ownerGradingId: ownerKind === "grading" ? gradingId : undefined,
              family: sourcesRecordAttachment.family,
              familyRevision: persistence.success.revision,
              deadlineEpochMs,
            }),
          );
        const contents = [...(previous?.contents ?? [])];
        for (const { source } of additions) {
          const stagedContent = yield* processContent({ run, attachmentId: stagingId, source });
          contents.push({ ...stagedContent, contentId: contentIdentity(targetId, stagedContent.logicalHandle) });
        }
        items.sort((a, b) => compareCanonicalIdentity(String(a.sourceItemId), String(b.sourceItemId)));
        const payloadBytes = canonicalBytes({ "items-data": items }, RecordAttachmentCanonicalLimits);
        if (payloadBytes === undefined) return yield* Effect.fail(coreInvalid());
        const staged = yield* storeAttachmentMetadata({
          run,
          attachmentId: stagingId,
          contentOwnerAttachmentId: targetId,
          payloadBytes,
          references: [],
          contents,
          collection: undefined,
        });
        const metadata = {
          ...staged,
          attachmentId: targetId,
          logicalIdentity: attachmentLogicalIdentity(targetId, staged.canonicalDigest, staged.inventoryDigest),
        };
        yield* withWriteAdmission(run.coordination, run.root, (deadlineEpochMs) =>
          run.client.appendRunSources({
            runId: run.runId,
            writerGeneration: run.writerGeneration,
            attemptId: user.owner.attemptId,
            gradingId,
            stagingAttachmentId: stagingId,
            expectedLogicalIdentity: previous?.logicalIdentity,
            attachment: metadata,
            deadlineEpochMs,
          }),
        );
        sourcesAppendState.set(run, { items, contents, logicalIdentity: metadata.logicalIdentity });
        run.writer.families.add(sourcesRecordAttachment.family);
      }),
    )
    .pipe(Effect.tapError((error) => Effect.sync(() => poison(run, error))));
}

export function discardAttemptWriteSession(session: AttemptWriteSession): Effect.Effect<void, RecordWriteError> {
  const attempt = attemptSessions.get(session);
  if (attempt === undefined) return Effect.fail(recordWriterClosed());
  return Effect.gen(function* () {
    yield* attempt.run.lock.withPermits(1)(
      Effect.gen(function* () {
        yield* assertRunOpen(attempt.run);
        if (attempt.state !== "open") return yield* Effect.fail(recordWriterClosed());
        attempt.state = "failed";
        yield* withWriteAdmission(attempt.run.coordination, attempt.run.root, (deadlineEpochMs) =>
          attempt.run.client.discardAttempt({
            runId: attempt.run.runId,
            writerGeneration: attempt.run.writerGeneration,
            attemptId: attempt.owner.attemptId,
            deadlineEpochMs,
          }),
        );
        attempt.run.attempts.delete(attempt.owner.attemptId);
        attemptSessions.delete(session);
      }),
    );
  }).pipe(Effect.tapError((error) => Effect.sync(() => poison(attempt.run, error))));
}

function attachmentIdentity(owner: OwnerRuntime, family: string): string {
  return attachmentId({
    runId: owner.runId,
    owner: owner.kind,
    attemptId: owner.kind === "run" ? undefined : owner.attemptId,
    gradingId: owner.kind === "grading" ? owner.gradingId : undefined,
    family,
  });
}
function contentIdentity(attachmentId: string, logicalHandle: string): string {
  return contentId(attachmentId, logicalHandle);
}
function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) if (left[index] !== right[index]) return false;
  return true;
}
function attachmentMetadata(input: {
  readonly attachmentId: string;
  readonly payloadBytes: Uint8Array;
  readonly references: readonly PersistedAttachmentReference[];
  readonly contents: readonly PersistedContentMetadata[];
  readonly collection: { readonly count: number; readonly byteLength: number; readonly digest: string } | undefined;
}): FinalizedAttachmentMetadata {
  const canonicalDigest = digest(input.payloadBytes);
  const inventoryBytes = canonicalBytes(
    {
      references: input.references.map(({ ordinal, owner, family, referenceDigest }) => ({
        ordinal,
        owner,
        family,
        digest: referenceDigest,
      })),
      contents: input.contents,
      ...(input.collection === undefined ? {} : { collection: input.collection }),
    },
    RecordAttachmentCanonicalLimits,
  );
  if (inventoryBytes === undefined) throw new Error("invalid attachment inventory");
  const inventoryDigest = digest(inventoryBytes);
  return {
    attachmentId: input.attachmentId,
    logicalIdentity: attachmentLogicalIdentity(input.attachmentId, canonicalDigest, inventoryDigest),
    canonicalBytes: input.payloadBytes,
    canonicalDigest,
    logicalInventoryBytes: inventoryBytes,
    inventoryDigest,
    contents: input.contents,
  };
}
function resolvePersistence(
  catalog: RecordAttachmentCatalog,
  definition: unknown,
  owner: RecordAttachmentOwner,
): Result.Result<AnyPersistence, RecordWriteError> {
  const attachment = recordDefinitionAttachment(definition) ?? resolveRecordAttachmentDefinition(definition);
  if (attachment === undefined) return Result.fail(recordCollectionDefinitionInvalid());
  if (attachment.owner !== owner)
    return Result.fail(recordOwnerDefinitionMismatch({ expected: owner, actual: attachment.owner }));
  const persistence = catalog.persistence(attachment);
  return persistence === undefined
    ? Result.fail(
        new FamilyDefinitionRequired({
          code: "family-definition-required",
          owner,
          family: attachment.family,
          revision: 1,
        }),
      )
    : Result.succeed(persistence as AnyPersistence);
}
function poison(run: RunRuntime, error: RecordWriteError): void {
  if (run.failure === undefined) run.failure = error;
  run.state = "failed";
}
function assertRunOpen(run: RunRuntime): Effect.Effect<void, RecordWriteError> {
  if (run.failure !== undefined) return Effect.fail(run.failure);
  return run.state === "open"
    ? Effect.void
    : Effect.fail(
        recordDraftStateError({
          code: "record-draft-state-invalid",
          operation: "record",
          state: run.state === "failed" ? "failed" : "published",
        }),
      );
}

function makeBatches(commands: readonly AppendCommand[]): readonly (readonly AppendCommand[])[] {
  const result: AppendCommand[][] = [];
  let batch: AppendCommand[] = [];
  let bytes = 0;
  for (const command of commands) {
    if (
      batch.length > 0 &&
      (command.attachmentId !== batch[0]!.attachmentId ||
        batch.length >= RECORD_SQLITE_MAX_PUBLISH_ROWS ||
        bytes + command.bytes > RECORD_SQLITE_MAX_PUBLISH_BYTES)
    ) {
      result.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(command);
    bytes += command.bytes;
  }
  if (batch.length > 0) result.push(batch);
  return result;
}
function collectionWorker(run: RunRuntime): Effect.Effect<never, never> {
  return Effect.forever(
    Effect.gen(function* () {
      const first = yield* Queue.take(run.queue);
      const tail = yield* Queue.clear(run.queue);
      for (const batch of makeBatches([first, ...tail])) {
        const exit = yield* Effect.exit(
          Effect.gen(function* () {
            const attachmentId = batch[0]!.attachmentId;
            const items: PersistedCollectionItem[] = [];
            for (const { item } of batch) {
              if (item.canonicalBytes.byteLength <= ATTACHMENT_INLINE_BYTES) {
                items.push(item);
                continue;
              }
              const logicalHandle = collectionItemContentHandle(item.ordinal);
              const content = yield* processContent({
                run,
                attachmentId,
                source: {
                  key: Schema.decodeUnknownSync(RecordBlobKeySchema)(logicalHandle),
                  logicalHandle,
                  kind: "bytes",
                  maximumBytes: undefined,
                  stream: Stream.succeed(item.canonicalBytes),
                },
              });
              items.push({ ...item, canonicalBytes: collectionItemPointerBytes(content) });
            }
            yield* withWriteAdmission(run.coordination, run.root, (deadlineEpochMs) =>
              run.client.stageCollectionItems({
                runId: run.runId,
                writerGeneration: run.writerGeneration,
                attachmentId,
                items,
                deadlineEpochMs,
              }),
            );
          }),
        );
        if (Exit.isFailure(exit)) {
          const error = Cause.findErrorOption(exit.cause);
          poison(
            run,
            Option.getOrElse(
              error,
              () => new SqliteRecordError("record-sqlite-error", "stage-collection-items", "collection batch failed"),
            ),
          );
        }
        const attempt = batch[0]!.attempt;
        attempt.pendingAppends -= batch.length;
        yield* Queue.offer(attempt.appendAcks, undefined);
      }
    }),
  ).pipe(Effect.catchCause(() => Effect.never));
}
function snapshotItem(
  authoring: AttemptRecordCollectionRuntime,
  item: unknown,
  ordinal: number,
): Result.Result<PersistedCollectionItem, RecordWriteError> {
  if (!isRecordAttachmentSchema(authoring.item)) return Result.fail(recordAppendCommandInvalid());
  const encoded = Schema.encodeUnknownResult(authoring.item)(item);
  if (Result.isFailure(encoded)) return Result.fail(recordAppendCommandInvalid());
  const bytes = canonicalBytes(encoded.success, RecordAttachmentCanonicalLimits);
  if (bytes === undefined) return Result.fail(recordAppendCommandInvalid());
  const canonicalDigest = digest(bytes);
  return Result.succeed({
    ordinal,
    logicalIdentity: collectionItemLogicalIdentity(ordinal, canonicalDigest),
    canonicalBytes: bytes,
    canonicalDigest,
  });
}
function admitCollection(
  run: RunRuntime,
  attempt: AttemptRuntime,
  authoring: AttemptRecordCollectionRuntime,
): Effect.Effect<CollectionState, RecordWriteError> {
  const current = attempt.collections.get(authoring.attachment.family);
  if (current !== undefined) return Effect.succeed(current);
  const attachmentId = attachmentIdentity(attempt.owner, authoring.attachment.family);
  return Effect.gen(function* () {
    yield* withWriteAdmission(run.coordination, run.root, (deadlineEpochMs) =>
      run.client.admitAttachment({
        runId: run.runId,
        writerGeneration: run.writerGeneration,
        attachmentId,
        ownerKind: "attempt",
        ownerAttemptId: attempt.owner.attemptId,
        ownerGradingId: undefined,
        family: authoring.attachment.family,
        familyRevision: authoring.persistence.revision,
        deadlineEpochMs,
      }),
    );
    const state: CollectionState = {
      authoring,
      attachmentId,
      nextOrdinal: 0,
      encodedBytes: 0,
      itemHash: createHash("sha256"),
      completion: undefined,
    };
    attempt.collections.set(authoring.attachment.family, state);
    attempt.families.add(authoring.attachment.family);
    return state;
  });
}
function appendCollectionBatch(
  attempt: AttemptRuntime,
  definition: unknown,
  items: readonly unknown[],
): Effect.Effect<{ readonly state: "retained" }, RecordWriteError> {
  const run = attempt.run;
  return Effect.uninterruptibleMask(() =>
    run.lock.withPermits(1)(
      Effect.gen(function* () {
        yield* assertRunOpen(run);
        if (attempt.state !== "open") return yield* Effect.fail(recordWriterClosed());
        const authoring = attemptRecordCollectionRuntime(definition);
        if (authoring === undefined) return yield* Effect.fail(recordCollectionDefinitionInvalid());
        const collection = yield* admitCollection(run, attempt, authoring);
        if (collection.completion !== undefined) return yield* Effect.fail(recordWriterClosed());
        const commands: AppendCommand[] = [];
        for (let index = 0; index < items.length; index += 1) {
          const frozen = snapshotItem(authoring, items[index], collection.nextOrdinal + index);
          if (Result.isFailure(frozen)) return yield* Effect.fail(frozen.failure);
          commands.push({
            attempt,
            attachmentId: collection.attachmentId,
            bytes: frozen.success.canonicalBytes.byteLength,
            item: frozen.success,
          });
        }
        attempt.pendingAppends += commands.length;
        for (const command of commands) {
          collection.nextOrdinal += 1;
          collection.encodedBytes += command.bytes;
          collection.itemHash.update(command.item.canonicalBytes).update("\n");
        }
        // Freeze the aggregate before the worker transfers ownership of the item buffers.
        yield* Queue.offerAll(run.queue, commands);
        return { state: "retained" as const };
      }),
    ),
  );
}
function appendCollection(
  attempt: AttemptRuntime,
  definition: unknown,
  item: unknown,
): Effect.Effect<{ readonly state: "retained" }, RecordWriteError> {
  return appendCollectionBatch(attempt, definition, [item]);
}
function closeCollection(
  attempt: AttemptRuntime,
  definition: unknown,
  completion: CollectionState["completion"],
): Effect.Effect<void, RecordWriteError> {
  return attempt.run.lock.withPermits(1)(
    Effect.gen(function* () {
      yield* assertRunOpen(attempt.run);
      if (attempt.state !== "open") return yield* Effect.fail(recordWriterClosed());
      const authoring = attemptRecordCollectionRuntime(definition);
      if (authoring === undefined || completion === undefined)
        return yield* Effect.fail(recordCollectionDefinitionInvalid());
      const collection = yield* admitCollection(attempt.run, attempt, authoring);
      if (collection.completion !== undefined) return yield* Effect.fail(recordWriterClosed());
      collection.completion =
        completion.state === "complete"
          ? { state: "complete" as const }
          : {
              state: "partial" as const,
              limitations: completion.limitations,
            };
    }),
  );
}

interface ContentBatch {
  readonly offer: (command: StageContentBatchInput["commands"][number]) => Effect.Effect<void, RecordWriteError>;
  readonly flush: () => Effect.Effect<void, RecordWriteError>;
}

/** One bounded transaction/coordination round trip for many small Contents. */
function makeContentBatch(run: RunRuntime): ContentBatch {
  let commands: StageContentBatchInput["commands"][number][] = [];
  let rows = 0;
  let bytes = 0;
  const flush = () =>
    Effect.gen(function* () {
      if (commands.length === 0) return;
      const frozen = commands;
      commands = [];
      rows = 0;
      bytes = 0;
      yield* withWriteAdmission(run.coordination, run.root, (deadlineEpochMs) =>
        run.client.stageContentBatch({
          runId: run.runId,
          writerGeneration: run.writerGeneration,
          commands: frozen,
          deadlineEpochMs,
        }),
      );
    });
  return {
    flush,
    offer: (command) =>
      Effect.gen(function* () {
        const addedRows = 1 + (command.kind === "append" ? command.chunks.length : 0);
        const addedBytes =
          command.kind === "append" ? command.chunks.reduce((sum, chunk) => sum + chunk.bytes.byteLength, 0) : 0;
        if (rows + addedRows > RECORD_SQLITE_MAX_PUBLISH_ROWS || bytes + addedBytes > RECORD_SQLITE_MAX_PUBLISH_BYTES)
          yield* flush();
        commands.push(command);
        rows += addedRows;
        bytes += addedBytes;
      }),
  };
}

function processContent<Error, Requirements>(input: {
  readonly run: RunRuntime;
  readonly attachmentId: string;
  readonly source: PreparedStreamingRecordAttachment<Error, Requirements>["contents"][number];
  readonly batch?: ContentBatch;
}): Effect.Effect<PersistedContentMetadata, RecordWriteError | Error, Requirements> {
  const contentId = contentIdentity(input.attachmentId, input.source.logicalHandle);
  return Effect.gen(function* () {
    if (input.batch !== undefined) {
      yield* input.batch.offer({
        kind: "admit",
        attachmentId: input.attachmentId,
        contentId,
        logicalHandle: input.source.logicalHandle,
      });
    } else
      yield* withWriteAdmission(input.run.coordination, input.run.root, (deadlineEpochMs) =>
        input.run.client.admitContent({
          runId: input.run.runId,
          writerGeneration: input.run.writerGeneration,
          attachmentId: input.attachmentId,
          contentId,
          logicalHandle: input.source.logicalHandle,
          deadlineEpochMs,
        }),
      );
    const overall = createHash("sha256");
    let ordinal = 0;
    let byteLength = 0;
    const available: Uint8Array[] = [];
    const takePending = (): Uint8Array => available.pop() ?? new Uint8Array(RECORD_SQLITE_CHUNK_BYTES);
    let pending: Uint8Array | undefined;
    let pendingLength = 0;
    let batch: PersistedContentChunk[] = [];
    let batchBytes = 0;
    const flushBatch = (completion?: {
      readonly byteLength: number;
      readonly digest: string;
      readonly chunkCount: number;
    }): Effect.Effect<void, RecordWriteError> => {
      if (batch.length === 0 && completion === undefined) return Effect.void;
      const frozen = batch;
      batch = [];
      batchBytes = 0;
      if (input.batch !== undefined)
        return input.batch.offer({
          kind: "append",
          contentId,
          chunks: frozen,
          ...(completion === undefined ? {} : { completion }),
        });
      return withWriteAdmission(input.run.coordination, input.run.root, (deadlineEpochMs) =>
        input.run.client.appendContentChunks({
          runId: input.run.runId,
          writerGeneration: input.run.writerGeneration,
          contentId,
          chunks: frozen,
          ...(completion === undefined ? {} : { completion }),
          deadlineEpochMs,
        }),
      ).pipe(
        Effect.map((returned) => {
          for (const value of returned) available.push(value);
        }),
      );
    };
    const emit = (frozen: Uint8Array): Effect.Effect<void, RecordWriteError> =>
      Effect.gen(function* () {
        overall.update(frozen);
        byteLength += frozen.byteLength;
        if (input.source.maximumBytes !== undefined && byteLength > input.source.maximumBytes)
          return yield* Effect.fail(
            new RecordResourceLimitExceeded({
              code: "record-resource-limit-exceeded",
              resource: "file-bytes",
              maximum: input.source.maximumBytes,
              observedAtLeast: byteLength,
              path: input.source.logicalHandle,
            }),
          );
        batch.push({ ordinal: ordinal++, bytes: frozen, chunkDigest: digest(frozen) });
        batchBytes += frozen.byteLength;
        if (batch.length >= CONTENT_BATCH_CHUNKS || batchBytes >= RECORD_SQLITE_MAX_PUBLISH_BYTES) yield* flushBatch();
      });
    yield* Stream.runForEach(input.source.stream, (incoming) =>
      Effect.gen(function* () {
        if (!(incoming instanceof Uint8Array)) return yield* Effect.fail(recordAppendCommandInvalid());
        let offset = 0;
        while (offset < incoming.byteLength) {
          const take = Math.min(RECORD_SQLITE_CHUNK_BYTES - pendingLength, incoming.byteLength - offset);
          pending ??= takePending();
          pending.set(incoming.subarray(offset, offset + take), pendingLength);
          pendingLength += take;
          offset += take;
          if (pendingLength === RECORD_SQLITE_CHUNK_BYTES) {
            yield* emit(pending);
            pending = undefined;
            pendingLength = 0;
          }
        }
      }),
    );
    // A full pending buffer is uniquely owned here and can be transferred
    // directly. Only the final partial chunk needs an exact-size copy.
    if (pending !== undefined && pendingLength > 0) yield* emit(pending.slice(0, pendingLength));
    const metadata = {
      contentId,
      logicalHandle: input.source.logicalHandle,
      byteLength,
      digest: overall.digest("hex"),
      chunkCount: ordinal,
    };
    yield* flushBatch(metadata);
    return metadata;
  });
}

function storeAttachmentMetadata(input: {
  readonly run: RunRuntime;
  readonly contentOwnerAttachmentId?: string;
  readonly attachmentId: string;
  readonly payloadBytes: Uint8Array;
  readonly references: readonly PersistedAttachmentReference[];
  readonly contents: readonly PersistedContentMetadata[];
  readonly collection: { readonly count: number; readonly byteLength: number; readonly digest: string } | undefined;
}): Effect.Effect<FinalizedAttachmentMetadata, RecordWriteError> {
  const store = (logicalHandle: string, bytes: Uint8Array) =>
    processContent({
      run: input.run,
      attachmentId: input.attachmentId,
      source: {
        key: Schema.decodeUnknownSync(RecordBlobKeySchema)(logicalHandle),
        logicalHandle,
        kind: "bytes",
        maximumBytes: undefined,
        stream: Stream.succeed(bytes),
      },
    }).pipe(
      Effect.map((stored) =>
        input.contentOwnerAttachmentId === undefined
          ? stored
          : {
              ...stored,
              contentId: contentIdentity(input.contentOwnerAttachmentId, logicalHandle),
            },
      ),
    );

  return Effect.gen(function* () {
    let payloadBytes = input.payloadBytes;
    const contents = [...input.contents];
    if (payloadBytes.byteLength > ATTACHMENT_INLINE_BYTES) {
      contents.push(yield* store(ATTACHMENT_PAYLOAD_HANDLE, payloadBytes));
      // Final metadata transfers ownership to the worker.
      payloadBytes = attachmentPayloadPointerBytes.slice();
    }
    const metadata = attachmentMetadata({ ...input, payloadBytes, contents });
    if (metadata.logicalInventoryBytes.byteLength <= ATTACHMENT_INLINE_BYTES) return metadata;
    const inventory = yield* store(ATTACHMENT_INVENTORY_HANDLE, metadata.logicalInventoryBytes);
    return {
      ...metadata,
      logicalInventoryBytes: attachmentInventoryPointerBytes(inventory),
      contents: [...contents, inventory],
    };
  });
}

function writeAttachment<Value>(
  writer: OwnerWriter,
  persistence: AnyPersistence,
  value: Value | ((builder: RecordAttachmentSessionBuilder) => Value),
): Effect.Effect<void, RecordWriteError | AttachedContentError<Value>, AttachedContentRequirements<Value>> {
  const { run, owner, families } = writer;
  const family = persistence.attachment.family;
  let storageAdmissionStarted = false;
  return Effect.gen(function* () {
    yield* run.lock.withPermits(1)(
      Effect.gen(function* () {
        yield* assertRunOpen(run);
        if (writer.state !== "open") return yield* Effect.fail(recordWriterClosed());
        if (families.has(family)) return yield* Effect.fail(recordAlreadyWritten({ owner: owner.kind, family }));
        families.add(family);
      }),
    );
    const prepared = yield* prepareStreamingRecordAttachment({
      definition: persistence.attachment,
      value: value as never,
    });
    const attachmentId = attachmentIdentity(owner, family);
    storageAdmissionStarted = true;
    yield* withWriteAdmission(run.coordination, run.root, (deadlineEpochMs) =>
      run.client.admitAttachment({
        runId: run.runId,
        writerGeneration: run.writerGeneration,
        attachmentId,
        ownerKind: owner.kind,
        ownerAttemptId: owner.kind === "run" ? undefined : owner.attemptId,
        ownerGradingId: owner.kind === "grading" ? owner.gradingId : undefined,
        family,
        familyRevision: persistence.revision,
        deadlineEpochMs,
      }),
    );
    const contentBatch = makeContentBatch(run);
    const contents = yield* Effect.forEach(
      prepared.contents,
      (source) => processContent({ run, attachmentId, source, batch: contentBatch }),
      { concurrency: 1 },
    );
    yield* contentBatch.flush();
    const references: PersistedAttachmentReference[] = prepared.references.map((reference, ordinal) => {
      const bytes = canonicalBytes(reference);
      if (bytes === undefined) throw new Error("invalid reference");
      return {
        ordinal,
        owner: reference.owner,
        family: reference.family,
        canonicalBytes: bytes,
        referenceDigest: digest(bytes),
      };
    });
    for (let offset = 0; offset < references.length; offset += RECORD_SQLITE_MAX_PUBLISH_ROWS) {
      const refs = references.slice(offset, offset + RECORD_SQLITE_MAX_PUBLISH_ROWS);
      yield* withWriteAdmission(run.coordination, run.root, (deadlineEpochMs) =>
        run.client.stageAttachmentReferences({
          runId: run.runId,
          writerGeneration: run.writerGeneration,
          attachmentId,
          references: refs,
          deadlineEpochMs,
        }),
      );
    }
    const metadata = yield* storeAttachmentMetadata({
      run,
      attachmentId,
      payloadBytes: prepared.payloadBytes,
      references,
      contents,
      collection: undefined,
    });
    yield* finalizeAttachment(run, metadata);
  }).pipe(
    Effect.tapError((error) =>
      Effect.sync(() => {
        // Encoding completes before storage admission. Rejected values own no
        // durable rows and must not poison an otherwise publishable Attempt.
        if (
          !storageAdmissionStarted &&
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "record-attachment-encode-error"
        ) {
          families.delete(family);
        } else {
          poison(run, error as RecordWriteError);
        }
      }),
    ),
  ) as Effect.Effect<void, RecordWriteError | AttachedContentError<Value>, AttachedContentRequirements<Value>>;
}

/** Freezes one Attachment; its owner cannot be sealed while any is unfinished. */
function finalizeAttachment(
  run: RunRuntime,
  attachment: FinalizedAttachmentMetadata,
): Effect.Effect<void, RecordWriteError> {
  return withWriteAdmission(run.coordination, run.root, (deadlineEpochMs) =>
    run.client.finalizeAttachment({
      runId: run.runId,
      writerGeneration: run.writerGeneration,
      attachment,
      deadlineEpochMs,
    }),
  );
}

function finishCollections(attempt: AttemptRuntime): Effect.Effect<void, RecordWriteError> {
  return Effect.gen(function* () {
    for (const collection of attempt.collections.values())
      if (collection.completion === undefined)
        return yield* Effect.fail(recordCollectionNotClosed(collection.authoring.attachment.family));
    while (attempt.pendingAppends > 0) yield* Queue.take(attempt.appendAcks);
    if (attempt.run.failure !== undefined) return yield* Effect.fail(attempt.run.failure);
    for (const collection of attempt.collections.values()) {
      const completion = collection.completion!;
      const shell = {
        collection:
          completion.state === "complete"
            ? { state: "complete" as const, limitations: [] as const }
            : { state: "partial" as const, limitations: completion.limitations },
        items: [] as const,
      };
      if (!isRecordAttachmentSchema(collection.authoring.attachment.schema))
        return yield* Effect.fail(recordCollectionDefinitionInvalid());
      const encoded = Schema.encodeUnknownResult(collection.authoring.attachment.schema)(shell);
      if (Result.isFailure(encoded)) return yield* Effect.fail(recordCollectionDefinitionInvalid());
      const payloadBytes = canonicalBytes(encoded.success, RecordAttachmentCanonicalLimits);
      if (payloadBytes === undefined) return yield* Effect.fail(recordCollectionDefinitionInvalid());
      const metadata = yield* storeAttachmentMetadata({
        run: attempt.run,
        attachmentId: collection.attachmentId,
        payloadBytes,
        references: [],
        contents: [],
        collection: {
          count: collection.nextOrdinal,
          byteLength: collection.encodedBytes,
          digest: collection.itemHash.digest("hex"),
        },
      });
      yield* finalizeAttachment(attempt.run, metadata);
    }
  });
}
function completeAttempt(
  attempt: AttemptRuntime,
  completion: { readonly outcome: AttemptOutcome },
): Effect.Effect<SealedClosure, RecordWriteError> {
  return Effect.gen(function* () {
    yield* attempt.run.lock.withPermits(1)(
      Effect.gen(function* () {
        yield* assertRunOpen(attempt.run);
        if (attempt.state !== "open") return yield* Effect.fail(recordWriterClosed());
        attempt.state = "completing";
        const unclosed = [...attempt.collections.values()].find(({ completion }) => completion === undefined);
        if (unclosed !== undefined) {
          attempt.state = "failed";
          return yield* Effect.fail(recordCollectionNotClosed(unclosed.authoring.attachment.family));
        }
      }),
    );
    yield* finishCollections(attempt);
    const closure = yield* withWriteAdmission(attempt.run.coordination, attempt.run.root, (deadlineEpochMs) =>
      attempt.run.client.sealAttempt({
        runId: attempt.run.runId,
        writerGeneration: attempt.run.writerGeneration,
        attemptId: attempt.owner.attemptId,
        outcome: completion.outcome,
        deadlineEpochMs,
      }),
    );
    attempt.state = "completed";
    if (attempt.handle !== undefined) attemptSessions.delete(attempt.handle);
    return closure;
  }).pipe(
    Effect.tapError((error) =>
      Effect.sync(() => {
        attempt.state = "failed";
        poison(attempt.run, error);
      }),
    ),
  );
}
/** Six Crockford characters; the store rejects a repeat within one Attempt. */
function mintGradingId(entropy: RecordEntropyService): Effect.Effect<GradingId, RecordWriteError> {
  return Effect.flatMap(entropy.uuid, (raw) => {
    const bytes = createHash("sha256").update(raw).digest();
    const decoded = Schema.decodeUnknownResult(GradingIdSchema)(
      Array.from({ length: 6 }, (_, index) => CROCKFORD_ALPHABET[bytes[index]! & 31]).join(""),
    );
    return Result.isFailure(decoded) ? Effect.fail(coreInvalid()) : Effect.succeed(decoded.success);
  });
}
function createGrading(
  run: RunRuntime,
  input: {
    readonly attemptId: AttemptId;
    readonly gradingIdentityDigest: string;
    readonly cause: "executed" | "replayed" | "judge-only";
    readonly baseGradingId: GradingId | undefined;
  },
): Effect.Effect<GradingWriteSession, RecordWriteError> {
  return run.lock.withPermits(1)(
    Effect.gen(function* () {
      yield* assertRunOpen(run);
      const gradingId = yield* mintGradingId(run.entropy);
      yield* withWriteAdmission(run.coordination, run.root, (deadlineEpochMs) =>
        run.client.admitGrading({
          runId: run.runId,
          writerGeneration: run.writerGeneration,
          gradingId,
          ...input,
          deadlineEpochMs,
        }),
      );
      return makeGradingSession({
        run,
        owner: { kind: "grading", runId: run.runId, attemptId: input.attemptId, gradingId },
        state: "open",
        families: new Set(),
      });
    }),
  );
}
function makeGradingSession(grading: GradingRuntime): GradingWriteSession {
  const { run, owner } = grading;
  const { write } = definitionWriter(grading);
  const session: GradingWriteSession = Object.freeze({
    attemptId: owner.attemptId,
    gradingId: owner.gradingId,
    [gradingWriteSessionBrand]: () => undefined,
    attach: write as GradingWriteSession["attach"],
    records: Object.freeze({ write: write as OwnerRecordsWriter<"grading">["write"] }),
    complete: ({ skip }: { readonly skip?: GradingSkip | undefined } = {}) =>
      Effect.gen(function* () {
        yield* run.lock.withPermits(1)(
          Effect.gen(function* () {
            yield* assertRunOpen(run);
            if (grading.state !== "open") return yield* Effect.fail(recordWriterClosed());
            grading.state = "completing";
          }),
        );
        const closure = yield* withWriteAdmission(run.coordination, run.root, (deadlineEpochMs) =>
          run.client.sealGrading({
            runId: run.runId,
            writerGeneration: run.writerGeneration,
            attemptId: owner.attemptId,
            gradingId: owner.gradingId,
            skip,
            deadlineEpochMs,
          }),
        );
        grading.state = "completed";
        return closure;
      }).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            grading.state = "failed";
            poison(run, error);
          }),
        ),
      ),
  });
  gradingSessions.set(session, grading);
  return session;
}
/** Resolves a definition for this owner and writes its value once. */
function definitionWriter(writer: OwnerWriter) {
  return {
    write: (definition: unknown, value: unknown) => {
      const persistence = resolvePersistence(writer.run.catalog, definition, writer.owner.kind);
      return Result.isFailure(persistence)
        ? Effect.fail(persistence.failure)
        : writeAttachment(writer, persistence.success, value);
    },
  };
}
function makeAttemptSession(attempt: AttemptRuntime): AttemptWriteSession {
  const { write: writeDefinition } = definitionWriter(attempt);
  const record = Object.freeze({
    write<Value, Error, Requirements>(command: RecordWriteCommand<"attempt", Value, Error, Requirements>) {
      const payload = recordWriteCommandPayload(command, "attempt");
      return payload === undefined
        ? Effect.fail(recordAppendCommandInvalid())
        : writeDefinition(payload.definition, payload.input);
    },
    start(definition: AttemptRecordCollectionDefinition<string, Schema.Top>) {
      const authoring = attemptRecordCollectionRuntime(definition);
      return authoring === undefined
        ? Effect.fail(recordCollectionDefinitionInvalid())
        : admitCollection(attempt.run, attempt, authoring).pipe(Effect.asVoid);
    },
    append<Item>(command: AttemptRecordAppendCommand<Item>) {
      const runtime = attemptRecordAppendCommandRuntime(command);
      return runtime === undefined
        ? Effect.fail(recordAppendCommandInvalid())
        : appendCollection(attempt, runtime.definition, runtime.item);
    },
  }) as AttemptWriteSession["record"];
  const append: AttemptRecordsWriter["append"] = (definition, item) => appendCollection(attempt, definition, item);
  const appendAll: AttemptRecordsWriter["appendAll"] = <
    Definition extends AttemptRecordCollectionDefinition<string, Schema.Top>,
    Error,
    Requirements,
  >(
    definition: Definition,
    items: Stream.Stream<Schema.Schema.Type<Definition["item"]>, Error, Requirements>,
  ) =>
    items.pipe(
      Stream.grouped(MAILBOX_COMMANDS),
      Stream.runForEach((group) => appendCollectionBatch(attempt, definition, group).pipe(Effect.asVoid)),
    );
  const close: AttemptRecordsWriter["close"] = (definition, completion) =>
    closeCollection(attempt, definition, completion);
  const records: AttemptRecordsWriter = Object.freeze({
    write: writeDefinition as AttemptRecordsWriter["write"],
    append,
    appendAll,
    close,
  });
  const session: AttemptWriteSession = Object.freeze({
    attemptId: attempt.owner.attemptId,
    [attemptWriteSessionBrand]: () => undefined,
    createGrading: ({ gradingIdentityDigest }: { readonly gradingIdentityDigest: string }) =>
      createGrading(attempt.run, {
        attemptId: attempt.owner.attemptId,
        gradingIdentityDigest,
        cause: "executed",
        baseGradingId: undefined,
      }),
    complete: (completion: { readonly outcome: AttemptOutcome }) =>
      attemptSessions.get(session) === attempt
        ? completeAttempt(attempt, completion)
        : Effect.fail(recordWriterClosed()),
    attach: writeDefinition as AttemptWriteSession["attach"],
    record,
    records,
  });
  attempt.handle = session;
  attemptSessions.set(session, attempt);
  return session;
}
function mintId<A>(entropy: RecordEntropyService, schema: Schema.Codec<A, string>): Effect.Effect<A, RecordWriteError> {
  return Effect.flatMap(entropy.uuid, (raw) => {
    const decoded = Schema.decodeUnknownResult(schema)(raw);
    return Result.isFailure(decoded) ? Effect.fail(coreInvalid()) : Effect.succeed(decoded.success);
  });
}
function createAttempt(run: RunRuntime, slotId: SlotId): Effect.Effect<AttemptWriteSession, RecordWriteError> {
  return run.lock.withPermits(1)(
    Effect.gen(function* () {
      yield* assertRunOpen(run);
      const attemptId = yield* mintId(run.entropy, AttemptIdSchema);
      yield* withWriteAdmission(run.coordination, run.root, (deadlineEpochMs) =>
        run.client.admitAttempt({
          runId: run.runId,
          writerGeneration: run.writerGeneration,
          slotId,
          attemptId,
          attemptLocator: encodeAttemptLocator(attemptId),
          deadlineEpochMs,
        }),
      );
      const appendAcks = yield* Queue.unbounded<void>();
      const attempt: AttemptRuntime = {
        run,
        owner: { kind: "attempt", runId: run.runId, attemptId },
        state: "open",
        families: new Set(),
        collections: new Map(),
        pendingAppends: 0,
        appendAcks,
        handle: undefined,
      };
      run.attempts.set(attemptId, attempt);
      return makeAttemptSession(attempt);
    }),
  );
}
function makeRunSession(run: RunRuntime): RunWriteSession {
  const { write: writeDefinition } = definitionWriter(run.writer);
  const session: RunWriteSession = Object.freeze({
    runId: run.runId,
    [runWriteSessionBrand]: () => undefined,
    createAttempt: ({ slotId }: { readonly slotId: SlotId }) => createAttempt(run, slotId),
    createRegrade: (input: Parameters<RunWriteSession["createRegrade"]>[0]) => createGrading(run, input),
    attach: writeDefinition as RunWriteSession["attach"],
    record: Object.freeze({
      write<Value, Error, Requirements>(command: RecordWriteCommand<"run", Value, Error, Requirements>) {
        const payload = recordWriteCommandPayload(command, "run");
        return payload === undefined
          ? Effect.fail(recordAppendCommandInvalid())
          : writeDefinition(payload.definition, payload.input);
      },
    }) as RunWriteSession["record"],
    records: Object.freeze({ write: writeDefinition as OwnerRecordsWriter<"run">["write"] }),
  });
  run.handle = session;
  runSessions.set(session, run);
  return session;
}
function openRunWriter(
  request: OpenRunWriterRequest,
  catalog: RecordAttachmentCatalog,
): Effect.Effect<
  RunWriteSession,
  RecordReaderOpenError | RecordWriteError,
  import("effect").Scope.Scope | RecordEntropy | RecordCoordination | ProjectStateDatabase
> {
  return Effect.gen(function* () {
    const rootPath = storageRoot(request.root);
    if (rootPath === undefined) return yield* Effect.fail(coreInvalid());
    const { runId } = request;
    const coordination = yield* RecordCoordination,
      entropy = yield* RecordEntropy;
    const projectState = yield* ProjectStateDatabase;
    const client = (yield* projectState.bind(rootPath)).record;
    const lock = yield* Semaphore.make(1),
      queue = yield* Queue.bounded<AppendCommand>(MAILBOX_COMMANDS);
    const run: RunRuntime = {
      root: request.root,
      client,
      coordination,
      entropy,
      catalog,
      writerGeneration: request.writerGeneration,
      runId,
      lock,
      queue,
      attempts: new Map(),
      get writer() {
        return runWriter;
      },
      state: "open",
      failure: undefined,
      handle: undefined,
    };
    const runWriter: OwnerWriter = { run, owner: { kind: "run", runId }, state: "open", families: new Set() };
    yield* Effect.forkScoped(collectionWorker(run));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (run.state === "open") run.state = "closed";
        if (run.handle !== undefined) runSessions.delete(run.handle);
        for (const attempt of run.attempts.values())
          if (attempt.handle !== undefined) attemptSessions.delete(attempt.handle);
      }),
    );
    return makeRunSession(run);
  });
}

function decodeCore(core: SealedRunCore): StoredRunDocuments | undefined {
  const decoded = decodeStoredRun(core);
  return Result.isSuccess(decoded) ? decoded.success : undefined;
}
function readCore(
  runtime: ReaderRuntime,
  runId: RunId,
): Effect.Effect<SealedRunCore | undefined, RecordReaderReadError> {
  if (runtime.lifecycle.closed) return Effect.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
  return pinnedRead(() => {
    const cached = runtime.coreCache.get(runId);
    if (cached !== undefined) return cached;
    const core = runtime.session.readSealedRunCore(runId, true);
    if (core !== undefined) runtime.coreCache.set(runId, core);
    return core;
  });
}
function runRef(runtime: ReaderRuntime, runId: RunId): SelectedRunRef {
  const old = runtime.runRefs.get(runId);
  if (old !== undefined) return old;
  const ref: SelectedRunRef = Object.freeze({ runId, [selectedRunRefBrand]: () => undefined });
  runtime.runRefs.set(runId, ref);
  runtime.runs.set(ref, runId);
  return ref;
}
function attemptRef(
  runtime: ReaderRuntime,
  runId: RunId,
  attemptId: AttemptId,
  grading: RecordGradingRef,
): SelectedAttemptRef {
  const key = hashCanonicalTuple("niceeval.record.attempt-ref", [runId, attemptId, grading.gradingId]),
    old = runtime.attemptRefs.get(key);
  if (old !== undefined) return old;
  const ref: SelectedAttemptRef = Object.freeze({
    originRunId: runId,
    attemptId,
    grading,
    [selectedAttemptRefBrand]: () => undefined,
  });
  runtime.attemptRefs.set(key, ref);
  runtime.attempts.set(ref, { runId, attemptId, grading });
  selectedAttemptCapabilities.set(ref, { root: runtime.root, lifecycle: runtime.lifecycle });
  return ref;
}
function ownerRef<Owner extends RecordAttachmentOwner>(
  runtime: ReaderRuntime,
  owner: Extract<OwnerRuntime, { readonly kind: Owner }>,
): SelectedOwnerRef<Owner> {
  const ref: SelectedOwnerRef<Owner> = Object.freeze({ [selectedOwnerRefBrand]: () => undefined });
  runtime.owners.set(ref, owner);
  return ref;
}
function readRun(
  runtime: ReaderRuntime,
  ref: SelectedRunRef,
): Effect.Effect<RecordCoreRead<ReadableRun>, RecordReaderReadError> {
  if (runtime.lifecycle.closed) return Effect.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
  const runId = runtime.runs.get(ref);
  if (runId === undefined) return Effect.fail(new RecordHandleInvalid({ code: "record-handle-invalid" }));
  return Effect.flatMap(
    readCore(runtime, runId),
    (core): Effect.Effect<RecordCoreRead<ReadableRun>, RecordReaderReadError> => {
      if (core === undefined) return Effect.succeed({ state: "missing" });
      const decoded = decodeCore(core);
      if (decoded === undefined)
        return Effect.fail(
          new RecordIntegrityFailure({ code: "record-integrity-failure", runId, reason: "core-invalid" }),
        );
      return Effect.succeed({
        state: "available",
        value: {
          ref,
          owner: ownerRef(runtime, { kind: "run", runId }),
          document: decoded.run,
          createdRevision: core.createdRevision,
          members: decoded.members.map((document) => {
            const stored = core.members.find((member) => member.slotId === document.slotId);
            return {
              document,
              bindingRevision: stored !== undefined && "attempt" in stored ? stored.bindingRevision : undefined,
              attempt:
                document.attempt === null
                  ? undefined
                  : attemptRef(runtime, document.attempt.originRunId, document.attempt.attemptId, document.grading),
            };
          }),
        },
      });
    },
  );
}
function readAttempt(
  runtime: ReaderRuntime,
  ref: SelectedAttemptRef,
): Effect.Effect<RecordCoreRead<ReadableAttempt>, RecordReaderReadError> {
  if (runtime.lifecycle.closed) return Effect.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
  const location = runtime.attempts.get(ref);
  if (location === undefined) return Effect.fail(new RecordHandleInvalid({ code: "record-handle-invalid" }));
  const { runId, attemptId, grading } = location;
  const failed = (
    failedRunId: RunId,
    reason: "core-invalid" | "publication-closure-invalid",
  ): Effect.Effect<never, RecordIntegrityFailure> =>
    Effect.fail(new RecordIntegrityFailure({ code: "record-integrity-failure", runId: failedRunId, reason }));
  return Effect.gen(function* () {
    const originCore = yield* readCore(runtime, runId);
    if (originCore === undefined) return { state: "missing" as const };
    const origin = decodeCore(originCore);
    if (origin === undefined) return yield* failed(runId, "core-invalid");
    const document = origin.attempts.find((attempt) => attempt.attemptId === attemptId);
    if (document === undefined) return yield* failed(runId, "publication-closure-invalid");
    let publisher = origin;
    if (grading.runId !== runId) {
      const core = yield* readCore(runtime, grading.runId);
      if (core === undefined) return yield* failed(grading.runId, "publication-closure-invalid");
      const decoded = decodeCore(core);
      if (decoded === undefined) return yield* failed(grading.runId, "core-invalid");
      publisher = decoded;
    }
    const graded = publisher.gradings.find(
      (candidate) => candidate.attemptId === attemptId && candidate.gradingId === grading.gradingId,
    );
    if (graded === undefined) return yield* failed(grading.runId, "publication-closure-invalid");
    return {
      state: "available" as const,
      value: {
        ref,
        owner: ownerRef(runtime, { kind: "attempt", runId, attemptId }),
        document,
        grading: {
          owner: ownerRef(runtime, {
            kind: "grading",
            runId: grading.runId,
            attemptId,
            gradingId: grading.gradingId,
          }),
          document: graded,
        },
        origin: {
          owner: ownerRef(runtime, { kind: "run", runId }),
          runId,
          experimentId: origin.run.experimentId,
          startedAt: origin.run.startedAt,
          context: origin.run.context,
        },
      },
    };
  });
}
function findAttachment(
  core: SealedRunCore,
  owner: OwnerRuntime,
  family: string,
): SealedAttachmentMetadata | undefined {
  return core.attachments.find(
    (a) =>
      a.family === family &&
      a.ownerKind === owner.kind &&
      (owner.kind === "run" || a.ownerAttemptId === owner.attemptId) &&
      (owner.kind !== "grading" || a.ownerGradingId === owner.gradingId),
  );
}
function contentStream(
  runtime: ReaderRuntime,
  handle: RecordContentHandle,
): Stream.Stream<Uint8Array, RecordReaderReadError> {
  if (runtime.lifecycle.closed) return Stream.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
  const metadata = runtime.content.get(handle);
  if (metadata === undefined) return Stream.fail(new RecordHandleInvalid({ code: "record-handle-invalid" }));
  return Stream.unwrap(
    Effect.suspend(() => {
      if (runtime.lifecycle.closed) return Effect.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
      const hash = createHash("sha256");
      type ContentReadState = { readonly after: number; readonly ordinal: number; readonly byteLength: number };
      return Effect.succeed(
        Stream.paginate<ContentReadState, Uint8Array, RecordReaderReadError>(
          { after: -1, ordinal: 0, byteLength: 0 },
          (
            state,
          ): Effect.Effect<
            readonly [readonly Uint8Array[], Option.Option<ContentReadState>],
            RecordReaderReadError
          > => {
            if (runtime.lifecycle.closed) return Effect.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
            return pinnedRead(() =>
              runtime.session.readContentChunkPage(metadata.contentId, state.after, CONTENT_READ_PAGE_ROWS),
            ).pipe(
              Effect.flatMap(
                (
                  page,
                ): Effect.Effect<
                  readonly [readonly Uint8Array[], Option.Option<ContentReadState>],
                  RecordReaderReadError
                > => {
                  if (page.chunks.length === 0) {
                    return state.ordinal === metadata.chunkCount &&
                      state.byteLength === metadata.byteLength &&
                      hash.digest("hex") === metadata.digest
                      ? Effect.succeed([[], Option.none()] as const)
                      : Effect.fail(
                          new SqliteRecordError(
                            "record-content-invalid",
                            "read-content",
                            "Content closure does not match sealed metadata",
                          ),
                        );
                  }
                  let ordinal = state.ordinal;
                  let byteLength = state.byteLength;
                  const output: Uint8Array[] = [];
                  for (const chunk of page.chunks) {
                    if (chunk.ordinal !== ordinal || digest(chunk.bytes) !== chunk.chunkDigest)
                      return Effect.fail(
                        new SqliteRecordError(
                          "record-content-invalid",
                          "read-content",
                          "Content chunk inventory is invalid",
                        ),
                      );
                    const bytes = chunk.bytes;
                    hash.update(bytes);
                    byteLength += bytes.byteLength;
                    ordinal += 1;
                    output.push(bytes);
                  }
                  const after = page.chunks[page.chunks.length - 1]!.ordinal;
                  return Effect.succeed([output, Option.some({ after, ordinal, byteLength })] as const);
                },
              ),
            );
          },
        ),
      );
    }),
  );
}
function contentReader(runtime: ReaderRuntime): RecordAttachmentContentReader {
  const byteLength = (handle: RecordContentHandle): Effect.Effect<number, RecordReaderReadError> => {
    if (runtime.lifecycle.closed) return Effect.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
    const metadata = runtime.content.get(handle);
    return metadata === undefined
      ? Effect.fail(new RecordHandleInvalid({ code: "record-handle-invalid" }))
      : Effect.succeed(metadata.byteLength);
  };
  const bytes = (handle: RecordContentHandle): Effect.Effect<Uint8Array, RecordReaderReadError> =>
    Effect.flatMap(byteLength(handle), (size) =>
      size > WHOLE_VALUE_MAX_BYTES
        ? Effect.fail(
            new RecordResourceLimitExceeded({
              code: "record-resource-limit-exceeded",
              resource: "file-bytes",
              maximum: WHOLE_VALUE_MAX_BYTES,
              observedAtLeast: size,
              path: "content",
            }),
          )
        : Stream.runCollect(contentStream(runtime, handle)).pipe(
            Effect.map((chunks) => {
              const output = new Uint8Array(size);
              let offset = 0;
              for (const chunk of chunks) {
                output.set(chunk, offset);
                offset += chunk.byteLength;
              }
              return output;
            }),
          ),
    );
  return {
    byteLength,
    bytes,
    text: (handle: RecordTextContentHandle) =>
      !isRecordTextContentHandle(handle)
        ? Effect.fail(new RecordHandleInvalid({ code: "record-handle-invalid" }))
        : Effect.flatMap(bytes(handle), (value) =>
            Effect.try({
              try: () => new TextDecoder("utf-8", { fatal: true }).decode(value),
              catch: () => new RecordHandleInvalid({ code: "record-handle-invalid" }),
            }),
          ),
    stream: (handle: RecordContentHandle) => contentStream(runtime, handle),
  };
}
function hydrateAttachment(
  runtime: ReaderRuntime,
  attachment: SealedAttachmentMetadata,
  persistence: AnyPersistence,
): RecordAttachmentRead<unknown> {
  if (attachment.familyRevision !== persistence.revision)
    return { state: "unsupported", family: attachment.family, revision: attachment.familyRevision };
  if (
    digest(attachment.canonicalBytes) !== attachment.canonicalDigest ||
    digest(attachment.logicalInventoryBytes) !== attachment.inventoryDigest
  )
    return { state: "invalid", issues: invalidIssues(["attachment", "digest"]) };
  const payload = parseJson(
    readAttachmentPayload(attachment, (id, after, size) => runtime.session.readContentChunkPage(id, after, size)),
  );
  if (payload === undefined) return { state: "invalid", issues: invalidIssues(["attachment"]) };
  const contents = attachmentValueContents(attachment);
  const byHandle = new Map(contents.map((content) => [content.logicalHandle, content])),
    used = new Set<string>();
  const hydrated = hydrateRecordAttachmentCurrent(persistence.attachment, payload, {
    content: (token, declaration) => {
      const logicalHandle = exactMarker(token, "$niceeval.record.content");
      if (logicalHandle === undefined && !hasOwnMarker(token, "$niceeval.record.content"))
        return Result.succeed(undefined);
      const metadata = typeof logicalHandle === "string" ? byHandle.get(logicalHandle) : undefined;
      if (
        metadata === undefined ||
        (declaration.maximumBytes !== undefined && metadata.byteLength > declaration.maximumBytes)
      )
        return Result.fail({ code: "current-content-bind-failed" as const });
      const handle = mintRecordContentHandle(declaration.kind);
      runtime.content.set(handle, metadata);
      used.add(logicalHandle as string);
      return Result.succeed(handle);
    },
    reference: (token, declaration) => {
      const marker = exactMarker(token, "$niceeval.record.reference");
      if (marker === undefined && !hasOwnMarker(token, "$niceeval.record.reference")) return Result.succeed(undefined);
      if (typeof marker !== "object" || marker === null || Array.isArray(marker))
        return Result.fail({ code: "current-reference-bind-failed" as const });
      const value = marker as Record<string, unknown>;
      if (
        value.owner !== declaration.definition.owner ||
        value.family !== declaration.definition.family ||
        !("value" in value)
      )
        return Result.fail({ code: "current-reference-bind-failed" as const });
      return Result.succeed(
        mintRecordAttachmentReference(
          RecordAttachmentReference.to(declaration.definition, declaration.valueSchema),
          value.value,
        ),
      );
    },
  });
  if (Result.isFailure(hydrated) || used.size !== contents.length)
    return { state: "invalid", issues: invalidIssues(["closure"]) };
  const closure = enumerateRecordAttachmentClosure(persistence.attachment, hydrated.success);
  if (Result.isFailure(closure)) return { state: "invalid", issues: invalidIssues(["closure"]) };
  const logicalReferences = new Map<string, { readonly owner: RecordAttachmentOwner; readonly family: string }>();
  for (const reference of closure.success.references) {
    const wire = recordAttachmentReferenceWire(reference);
    if (wire === undefined) return { state: "invalid", issues: invalidIssues(["reference"]) };
    logicalReferences.set(hashCanonicalTuple("niceeval.record.reference-family", [wire.owner, wire.family]), {
      owner: wire.owner,
      family: wire.family,
    });
  }
  const ordered = [...logicalReferences.values()].sort(
    (left, right) =>
      compareCanonicalCodeUnits(left.owner, right.owner) || compareCanonicalCodeUnits(left.family, right.family),
  );
  if (ordered.length !== attachment.references.length)
    return { state: "invalid", issues: invalidIssues(["reference", "count"]) };
  for (let ordinal = 0; ordinal < ordered.length; ordinal += 1) {
    const logical = ordered[ordinal]!,
      physical = attachment.references[ordinal]!,
      canonical = canonicalBytes(logical);
    if (
      canonical === undefined ||
      physical.ordinal !== ordinal ||
      physical.owner !== logical.owner ||
      physical.family !== logical.family ||
      !bytesEqual(physical.canonicalBytes, canonical) ||
      digest(physical.canonicalBytes) !== physical.referenceDigest
    )
      return { state: "invalid", issues: invalidIssues(["reference", String(ordinal)]) };
  }
  return { state: "available", value: hydrated.success, content: contentReader(runtime) };
}
function readFamily(
  runtime: ReaderRuntime,
  ownerValue: SelectedOwnerRef,
  definition: unknown,
): Effect.Effect<RecordAttachmentRead<unknown>, RecordReaderReadError> {
  if (runtime.lifecycle.closed) return Effect.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
  const owner = runtime.owners.get(ownerValue);
  if (owner === undefined) return Effect.fail(new RecordHandleInvalid({ code: "record-handle-invalid" }));
  const resolved = recordDefinitionAttachment(definition) ?? resolveRecordAttachmentDefinition(definition);
  if (resolved === undefined || resolved.owner !== owner.kind)
    return Effect.fail(new RecordHandleInvalid({ code: "record-handle-invalid" }));
  const persistence = runtime.catalog.persistence(resolved);
  if (persistence === undefined)
    return Effect.fail(
      new FamilyDefinitionRequired({
        code: "family-definition-required",
        owner: owner.kind,
        family: resolved.family,
        revision: 1,
      }),
    );
  return Effect.flatMap(readCore(runtime, owner.runId), (core) =>
    pinnedRead(() => {
      if (core === undefined) return { state: "not-recorded" as const };
      const attachment = findAttachment(core, owner, resolved.family);
      return attachment === undefined
        ? { state: "not-recorded" as const }
        : hydrateAttachment(runtime, attachment, persistence as AnyPersistence);
    }),
  );
}
function collectionStream(
  runtime: ReaderRuntime,
  attachment: SealedAttachmentMetadata,
  authoring: AttemptRecordCollectionRuntime,
  expectedDigest: string,
): Stream.Stream<unknown, RecordReaderReadError> {
  if (runtime.lifecycle.closed) return Stream.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
  return Stream.unwrap(
    Effect.suspend(() => {
      if (runtime.lifecycle.closed) return Effect.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
      const hash = createHash("sha256");
      type CollectionReadState = { readonly after: number; readonly ordinal: number; readonly byteLength: number };
      return Effect.succeed(
        Stream.paginate<CollectionReadState, unknown, RecordReaderReadError>(
          { after: -1, ordinal: 0, byteLength: 0 },
          (
            state,
          ): Effect.Effect<
            readonly [readonly unknown[], Option.Option<CollectionReadState>],
            RecordReaderReadError
          > => {
            if (runtime.lifecycle.closed) return Effect.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
            return pinnedRead(() =>
              runtime.session.readCollectionItemPage(attachment.attachmentId, state.after, RECORD_SQLITE_MAX_PAGE_ROWS),
            ).pipe(
              Effect.flatMap(
                (
                  page,
                ): Effect.Effect<
                  readonly [readonly unknown[], Option.Option<CollectionReadState>],
                  RecordReaderReadError
                > => {
                  if (page.items.length === 0) {
                    return state.ordinal === attachment.collectionItemCount &&
                      state.byteLength === attachment.collectionItemByteLength &&
                      hash.digest("hex") === expectedDigest
                      ? Effect.succeed([[], Option.none()] as const)
                      : Effect.fail(
                          new SqliteRecordError(
                            "record-content-invalid",
                            "read-collection",
                            "Collection closure does not match sealed metadata",
                          ),
                        );
                  }
                  let ordinal = state.ordinal;
                  let byteLength = state.byteLength;
                  const output: unknown[] = [];
                  for (const item of page.items) {
                    const value = parseJson(item.canonicalBytes),
                      canonicalDigest = digest(item.canonicalBytes);
                    if (
                      item.ordinal !== ordinal ||
                      canonicalDigest !== item.canonicalDigest ||
                      item.logicalIdentity !== collectionItemLogicalIdentity(ordinal, canonicalDigest) ||
                      value === undefined
                    )
                      return Effect.fail(
                        new SqliteRecordError(
                          "record-content-invalid",
                          "read-collection",
                          "Collection item inventory is invalid",
                        ),
                      );
                    if (!isRecordAttachmentSchema(authoring.item))
                      return Effect.fail(new RecordHandleInvalid({ code: "record-handle-invalid" }));
                    const decoded = Schema.decodeUnknownResult(authoring.item)(value);
                    if (Result.isFailure(decoded))
                      return Effect.fail(new RecordHandleInvalid({ code: "record-handle-invalid" }));
                    hash.update(item.canonicalBytes).update("\n");
                    byteLength += item.canonicalBytes.byteLength;
                    ordinal += 1;
                    output.push(decoded.success);
                  }
                  const after = page.items[page.items.length - 1]!.ordinal;
                  return Effect.succeed([output, Option.some({ after, ordinal, byteLength })] as const);
                },
              ),
            );
          },
        ),
      );
    }),
  );
}
type OpenCollectionResult =
  | { readonly state: "not-recorded" }
  | { readonly state: "unsupported"; readonly family: string; readonly revision: number | undefined }
  | { readonly state: "invalid"; readonly issues: NonEmptyRecordIssues }
  | {
      readonly state: "available";
      readonly collection: unknown;
      readonly logicalIdentity: string;
      readonly logicalSealIdentity: string;
      readonly count: number;
      readonly digest: string;
      readonly canonicalBytes: number;
      readonly items: Stream.Stream<unknown, RecordReaderReadError>;
    };
type PublicOpenCollectionResult =
  | Exclude<OpenCollectionResult, { readonly state: "available" }>
  | Omit<Extract<OpenCollectionResult, { readonly state: "available" }>, "canonicalBytes">;
function publicOpenCollectionResult(opened: OpenCollectionResult): PublicOpenCollectionResult {
  if (opened.state !== "available") return opened;
  return {
    state: "available",
    collection: opened.collection,
    logicalIdentity: opened.logicalIdentity,
    logicalSealIdentity: opened.logicalSealIdentity,
    count: opened.count,
    digest: opened.digest,
    items: opened.items,
  };
}
function openCollection(
  runtime: ReaderRuntime,
  ownerValue: SelectedOwnerRef<"attempt">,
  definition: unknown,
): Effect.Effect<OpenCollectionResult, RecordReaderReadError> {
  if (runtime.lifecycle.closed) return Effect.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
  const owner = runtime.owners.get(ownerValue),
    authoring = attemptRecordCollectionRuntime(definition);
  if (owner === undefined || owner.kind !== "attempt" || authoring === undefined)
    return Effect.fail(new RecordHandleInvalid({ code: "record-handle-invalid" }));
  return Effect.flatMap(readCore(runtime, owner.runId), (core) =>
    pinnedRead((): OpenCollectionResult => {
      if (core === undefined) return { state: "not-recorded" };
      const attachment = findAttachment(core, owner, authoring.attachment.family);
      if (attachment === undefined) return { state: "not-recorded" };
      if (attachment.familyRevision !== authoring.persistence.revision)
        return { state: "unsupported", family: attachment.family, revision: attachment.familyRevision };
      if (
        digest(attachment.canonicalBytes) !== attachment.canonicalDigest ||
        digest(attachment.logicalInventoryBytes) !== attachment.inventoryDigest
      )
        return { state: "invalid", issues: invalidIssues(["collection", "digest"]) };
      const payload = parseJson(
        readAttachmentPayload(attachment, (id, after, size) => runtime.session.readContentChunkPage(id, after, size)),
      ) as { readonly collection?: unknown } | undefined;
      const inventory = parseJson(attachment.logicalInventoryBytes) as
        | {
            readonly collection?: {
              readonly count?: unknown;
              readonly byteLength?: unknown;
              readonly digest?: unknown;
            };
          }
        | undefined;
      const collection = inventory?.collection;
      if (
        payload?.collection === undefined ||
        collection === undefined ||
        collection.count !== attachment.collectionItemCount ||
        collection.byteLength !== attachment.collectionItemByteLength ||
        typeof collection.digest !== "string"
      )
        return { state: "invalid", issues: invalidIssues(["collection"]) };
      return {
        state: "available",
        collection: payload.collection,
        logicalIdentity: attachment.logicalIdentity,
        logicalSealIdentity: core.logicalSealIdentity,
        count: attachment.collectionItemCount,
        digest: collection.digest,
        canonicalBytes: attachment.collectionItemByteLength,
        items: collectionStream(runtime, attachment, authoring, collection.digest),
      };
    }),
  );
}
function readCollectionWhole(
  runtime: ReaderRuntime,
  owner: SelectedOwnerRef<"attempt">,
  definition: unknown,
): Effect.Effect<RecordAttachmentRead<unknown>, RecordReaderReadError> {
  return Effect.flatMap(
    openCollection(runtime, owner, definition),
    (opened): Effect.Effect<RecordAttachmentRead<unknown>, RecordReaderReadError> => {
      if (opened.state !== "available") return Effect.succeed(opened);
      if (opened.count > COLLECTION_READ_MAX_ROWS)
        return Effect.fail(
          new SqliteRecordError(
            "record-resource-limit-exceeded",
            "read-collection",
            `Collection has ${opened.count} rows, exceeding the whole-read limit of ${COLLECTION_READ_MAX_ROWS}. Use openCollection to stream all rows.`,
          ),
        );
      if (opened.canonicalBytes > WHOLE_VALUE_MAX_BYTES)
        return Effect.fail(
          new RecordResourceLimitExceeded({
            code: "record-resource-limit-exceeded",
            resource: "file-bytes",
            maximum: WHOLE_VALUE_MAX_BYTES,
            observedAtLeast: opened.canonicalBytes,
            path: "collection",
          }),
        );
      return Stream.runCollect(opened.items).pipe(
        Effect.map(
          (items): RecordAttachmentRead<unknown> => ({
            state: "available",
            value: { collection: opened.collection, items },
            content: contentReader(runtime),
          }),
        ),
      );
    },
  );
}

function gradingKey(attemptId: string, gradingId: string): string {
  return `${attemptId}/${gradingId}`;
}
function makeReadSession(runtime: ReaderRuntime): RecordReadSession {
  const listRunResources: RecordReadSession["listRunResources"] = (input = {}) =>
    Effect.suspend((): Effect.Effect<RunResourcePage, RecordReaderReadError> => {
      if (runtime.lifecycle.closed) return Effect.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
      const pageSize = input.pageSize ?? 100;
      if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 256)
        return Effect.fail(new RecordHandleInvalid({ code: "record-handle-invalid" }));
      return pinnedRead(() => runtime.session.listRunResources(input));
    });
  const selectRuns: RecordReadSession["selectRuns"] = (request?: RecordSelectionRequest) =>
    Effect.gen(function* () {
      if (runtime.lifecycle.closed) return yield* Effect.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
      const requested = request?.runIds === undefined ? undefined : new Set(request.runIds);
      const cores: { readonly core: SealedRunCore; readonly decoded: NonNullable<ReturnType<typeof decodeCore>> }[] =
        [];
      let after = "";
      const exact =
        requested === undefined
          ? undefined
          : yield* pinnedRead(() =>
              [...requested].flatMap((id) => {
                const summary = runtime.session.readSealedRunSummary(id);
                return summary === undefined ? [] : [summary];
              }),
            );
      while (true) {
        const page: readonly SealedRunSummary[] =
          exact ?? (yield* pinnedRead(() => runtime.session.readSealedRunSummaryPage(after, 100))).summaries;
        if (page.length === 0) break;
        for (const summary of page) {
          after = summary.runId;
          if (requested !== undefined && !requested.has(summary.runId as RunId)) continue;
          if (
            summary.logicalSealIdentity.startsWith("published:") &&
            request?.includePublishedActive !== true &&
            requested === undefined
          )
            continue;
          const runId = summary.runId as RunId;
          const core = yield* readCore(runtime, runId);
          if (core === undefined) continue;
          const decoded = decodeCore(core);
          if (decoded === undefined)
            return yield* Effect.fail(
              new RecordIntegrityFailure({ code: "record-integrity-failure", runId, reason: "core-invalid" }),
            );
          cores.push({ core, decoded });
        }
        if (exact !== undefined || page.length < 100) break;
      }
      const problems: RecordSelectionProblem[] = [];
      if (requested !== undefined)
        for (const id of requested)
          if (!cores.some(({ core }) => core.runId === id)) problems.push({ code: "selection-run-missing", runId: id });
      const runRefs = cores.map(({ core }) => runRef(runtime, core.runId as RunId));
      const runFacts: SelectedRunFacts[] = cores.map(({ core, decoded }) => ({
        run: runRef(runtime, core.runId as RunId),
        experimentId: decoded.run.experimentId,
        startedAt: decoded.run.startedAt,
        completedAt: decoded.run.completedAt,
        expectedSlots: decoded.run.expectedSlots,
      }));
      const selection: RecordSelection = {
        runRefs,
        runFacts,
        expectedSlots: runFacts.flatMap(({ run, experimentId, expectedSlots }) =>
          expectedSlots.map((slot) => ({ run, experimentId, slot })),
        ),
        problems,
        warnings: [] as readonly RecordWarning[],
      };
      runtime.selections.add(selection);
      return selection;
    });
  const readRunEntry: RecordReadSession["readRun"] = (ref: SelectedRunRef) => readRun(runtime, ref);
  const readAttemptEntry: RecordReadSession["readAttempt"] = (ref: SelectedAttemptRef) => readAttempt(runtime, ref);
  const openCollectionEntry = ((owner: SelectedOwnerRef<"attempt">, definition: unknown) =>
    Effect.map(
      openCollection(runtime, owner, definition),
      publicOpenCollectionResult,
    )) as RecordReadSession["openCollection"];
  const requireComplete: RecordReadSession["requireComplete"] = (selection: RecordSelection) =>
    Effect.gen(function* () {
      if (runtime.lifecycle.closed) return yield* Effect.fail(new RecordReaderClosed({ code: "record-reader-closed" }));
      if (!runtime.selections.has(selection))
        return yield* Effect.fail(new RecordHandleInvalid({ code: "record-handle-invalid" }));
      if (selection.problems.length > 0)
        return yield* Effect.fail(
          new RecordSealIncomplete({ code: "record-seal-incomplete", reason: "selection-invalid" }),
        );
      for (const ref of selection.runRefs) {
        const runId = runtime.runs.get(ref);
        if (runId === undefined) return yield* Effect.fail(new RecordHandleInvalid({ code: "record-handle-invalid" }));
        const core = yield* readCore(runtime, runId);
        if (core === undefined)
          return yield* Effect.fail(
            new RecordSealIncomplete({ code: "record-seal-incomplete", reason: "inventory-invalid" }),
          );
        const attemptIds = new Set(core.attempts.map(({ attemptId }) => attemptId));
        const gradingIds = new Set(core.gradings.map(({ attemptId, gradingId }) => gradingKey(attemptId, gradingId)));
        for (const attachment of core.attachments) {
          if (
            attachment.ownerRunId !== core.runId ||
            (attachment.ownerKind === "attempt" &&
              (attachment.ownerAttemptId === undefined || !attemptIds.has(attachment.ownerAttemptId))) ||
            (attachment.ownerKind === "grading" &&
              !gradingIds.has(gradingKey(attachment.ownerAttemptId ?? "", attachment.ownerGradingId ?? "")))
          )
            return yield* Effect.fail(
              new RecordSealIncomplete({
                code: "record-seal-incomplete",
                reason: "inventory-invalid",
                family: attachment.family,
              }),
            );
          const persistence = runtime.catalog.get(attachment.ownerKind, attachment.family);
          if (persistence === undefined)
            return yield* Effect.fail(
              new FamilyDefinitionRequired({
                code: "family-definition-required",
                owner: attachment.ownerKind,
                family: attachment.family,
                revision: attachment.familyRevision,
              }),
            );
          for (const reference of attachment.references)
            if (runtime.catalog.get(reference.owner, reference.family) === undefined)
              return yield* Effect.fail(
                new FamilyDefinitionRequired({
                  code: "family-definition-required",
                  owner: reference.owner,
                  family: reference.family,
                  revision: 1,
                }),
              );
          const hydrated = hydrateAttachment(runtime, attachment, persistence as AnyPersistence);
          if (hydrated.state !== "available")
            return yield* Effect.fail(
              new RecordSealIncomplete({
                code: "record-seal-incomplete",
                reason: "attachment-invalid",
                family: attachment.family,
              }),
            );
        }
      }
      return { selection, attachments: runtime.catalog } satisfies RecordCompleteView;
    });
  return Object.freeze({
    listRunResources,
    selectRuns,
    readRun: readRunEntry,
    readAttempt: readAttemptEntry,
    read: ((owner: SelectedOwnerRef, definition: unknown) =>
      attemptRecordCollectionRuntime(definition) !== undefined
        ? readCollectionWhole(runtime, owner as SelectedOwnerRef<"attempt">, definition)
        : readFamily(runtime, owner, definition)) as RecordReadSession["read"],
    openCollection: openCollectionEntry,
    requireComplete,
  });
}
function openRead(
  root: RecordRoot,
  catalog: RecordAttachmentCatalog,
): Effect.Effect<RecordReadSession, RecordReaderOpenError, import("effect").Scope.Scope> {
  return Effect.gen(function* () {
    const rootPath = storageRoot(root);
    if (rootPath === undefined)
      return yield* Effect.fail(
        new RecordBootstrapInvalid({ code: "record-bootstrap-invalid", reason: "record-document-invalid" }),
      );
    const lifecycle: ReaderLifecycle = { closed: false };
    const session = yield* acquireProjectRecordReadSession(rootPath, { operationScoped: true }).pipe(
      Effect.mapError(pinnedReadError),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        lifecycle.closed = true;
      }),
    );
    session.beginOperation();
    const runtime: ReaderRuntime = {
      root,
      catalog,
      lifecycle,
      session,
      runs: new WeakMap(),
      attempts: new WeakMap(),
      owners: new WeakMap(),
      selections: new WeakSet(),
      coreCache: new Map(),
      runRefs: new Map(),
      attemptRefs: new Map(),
      content: new WeakMap(),
    };
    const reader = makeReadSession(runtime);
    readers.set(reader, runtime);
    return reader;
  });
}
export function makeRecordHost(input: { readonly records: readonly RecordContribution[] }): RecordHostSDK {
  const persistences = input.records.map((record) => {
    const runtime = recordContributionRuntime(record);
    if (runtime === undefined) throw new TypeError("invalid Record contribution");
    return runtime.persistence;
  });
  const composed = makeRecordAttachmentCatalog(persistences);
  if (Result.isFailure(composed)) throw new TypeError(`invalid Record composition: ${composed.failure.code}`);
  const catalog = composed.success;
  return Object.freeze({
    openRead: ({ root }) => openRead(root, catalog),
    openRunWriter: (request) => openRunWriter(request, catalog),
  } satisfies RecordHostSDK);
}
export const recordHost: RecordHostSDK = makeRecordHost({
  records: (NiceEvalRecordAttachmentPersistences as readonly AnyRecordAttachmentPersistence[]).map((persistence) =>
    recordContributionFromAttachmentPersistence(persistence),
  ),
});
