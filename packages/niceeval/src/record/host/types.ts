import type { Effect, Schema, Stream } from "effect";
import type { ProjectStateDatabase } from "../sqlite/project-state-database.ts";
import type { RecordAttachmentCatalog, RecordAttachmentDefinition } from "../attachment/index.ts";
import type { RecordContentHandle, RecordTextContentHandle } from "../attachment/content.ts";
import type {
  AttachedContentError,
  AttachedContentRequirements,
  RecordAttachmentSessionBuilder,
} from "../writer/current-attachment.ts";
import type {
  AttemptDocument,
  AttemptOutcome,
  GradingDocument,
  GradingSkip,
  MemberDocument,
  RecordAttachmentOwner,
  RecordGradingRef,
  RecordSlotIdentity,
  RunDocument,
} from "../model/core.ts";
import type { RunContext } from "../model/run-context.ts";
import type { AttemptId, ExperimentId, GradingId, RunId, SlotId, UtcMillis } from "../model/identifiers.ts";
import type { RecordRoot } from "../platform/root.ts";
import type { SealedClosure } from "../sqlite/types.ts";
import type { RunResourcePage } from "../../run/storage/types.ts";
import type {
  RecordAttachmentRead as ModelRecordAttachmentRead,
  RecordCoreRead,
  RecordWarning,
} from "../model/read-state.ts";
import type { RecordCompletenessError, RecordReaderOpenError, RecordReaderReadError } from "../reader/errors.ts";
import type { RecordWriteError } from "../writer/types.ts";
import type {
  AnyRecordDefinition,
  AttemptRecordAppendCommand,
  AttemptRecordAppendReceipt,
  AttemptRecordCollectionLimitation,
  AttemptRecordCollectionDefinition,
  RecordDefinitionValue,
  RecordWriteCommand,
} from "../authoring.ts";

export const selectedRunRefBrand: unique symbol = Symbol("@niceeval/record/SelectedRunRef");
export const selectedAttemptRefBrand: unique symbol = Symbol("@niceeval/record/SelectedAttemptRef");
export const selectedOwnerRefBrand: unique symbol = Symbol("@niceeval/record/SelectedOwnerRef");
export const runWriteSessionBrand: unique symbol = Symbol("@niceeval/record/RunWriteSession");
export const gradingWriteSessionBrand: unique symbol = Symbol("@niceeval/record/GradingWriteSession");
export const attemptWriteSessionBrand: unique symbol = Symbol("@niceeval/record/AttemptWriteSession");

type AnyDefinition<Owner extends RecordAttachmentOwner = RecordAttachmentOwner> = RecordAttachmentDefinition<
  Owner,
  string,
  Schema.Top
>;
type DefinitionValue<Definition extends AnyDefinition> = Schema.Schema.Type<Definition["schema"]>;

/** Nominal ref issued only by one live RecordReadSession. */
export interface SelectedRunRef {
  readonly runId: RunId;
  readonly [selectedRunRefBrand]: () => void;
}

/** Nominal exact reference to one immutable origin Attempt with one of its gradings. */
export interface SelectedAttemptRef {
  readonly originRunId: RunId;
  readonly attemptId: AttemptId;
  readonly grading: RecordGradingRef;
  readonly [selectedAttemptRefBrand]: () => void;
}

/** Owner handle for a later catalog-authorized Attachment read. */
export interface SelectedOwnerRef<out Owner extends RecordAttachmentOwner = RecordAttachmentOwner> {
  readonly [selectedOwnerRefBrand]: () => void;
  /** Nominal type witness only; the actual owner identity stays Host-private. */
  readonly __owner?: () => Owner;
}

/**
 * The Host exposes current Attachment states without importing maintenance.
 * A third-party persistence revision mismatch remains unsupported data; malformed envelopes and
 * closures are invalid, never a reader-wide failure.
 */
export interface RecordAttachmentContentReader {
  /** Exact persisted byte length without loading Content bytes. */
  readonly byteLength: (handle: RecordContentHandle) => Effect.Effect<number, RecordReaderReadError>;
  readonly bytes: (handle: RecordContentHandle) => Effect.Effect<Uint8Array, RecordReaderReadError>;
  readonly text: (handle: RecordTextContentHandle) => Effect.Effect<string, RecordReaderReadError>;
  readonly stream: (handle: RecordContentHandle) => Stream.Stream<Uint8Array, RecordReaderReadError>;
}

export type RecordAttachmentRead<Payload> =
  | Exclude<ModelRecordAttachmentRead<Payload>, { readonly state: "available" }>
  | {
      readonly state: "available";
      /** Direct business fields from the current owner value definition. */
      readonly value: Payload;
      /** Scope-owned logical content consumption; it exposes no path or pointer. */
      readonly content: RecordAttachmentContentReader;
    };

type AttemptRecordCollectionRead<Payload> =
  | Exclude<RecordAttachmentRead<Payload>, { readonly state: "available" }>
  | { readonly state: "available"; readonly value: Payload };

export type RecordSelectionProblem =
  | {
      readonly code: "incomplete-run";
      readonly runId: RunId;
    }
  | {
      readonly code: "record-core-invalid";
      readonly runId: RunId;
    }
  | {
      readonly code: "selection-run-missing";
      readonly runId: RunId;
    };

export interface RecordSelectionRequest {
  /** Omitted means every terminal Run eligible for reuse during this scan. */
  readonly runIds?: readonly RunId[] | undefined;
  /** Explicit locator resolution may include immutable publications from an active origin Run. */
  readonly includePublishedActive?: boolean | undefined;
}

/**
 * Closed Run facts verified by scanSelection. They retain the denominator
 * frame if a later member read becomes unavailable; they are not a durable
 * schema and contain no owner capability.
 */
export interface SelectedRunFacts {
  readonly run: SelectedRunRef;
  readonly experimentId: ExperimentId;
  readonly startedAt: UtcMillis;
  /** Absent while the Run is still active. */
  readonly completedAt: UtcMillis | undefined;
  readonly expectedSlots: readonly RecordSlotIdentity[];
}

/** A closed candidate set with only selected minimal Core; never Attachment payloads. */
export interface RecordSelection {
  readonly runRefs: readonly SelectedRunRef[];
  readonly runFacts: readonly SelectedRunFacts[];
  readonly expectedSlots: readonly {
    readonly run: SelectedRunRef;
    /** Closed at scan time from the selected Run, not stored in RecordSlotIdentity. */
    readonly experimentId: ExperimentId;
    readonly slot: RecordSlotIdentity;
  }[];
  readonly problems: readonly RecordSelectionProblem[];
  readonly warnings: readonly RecordWarning[];
}

export interface ReadableRun {
  readonly createdRevision: number | undefined;
  readonly ref: SelectedRunRef;
  readonly owner: SelectedOwnerRef<"run">;
  readonly document: RunDocument;
  readonly members: readonly {
    readonly document: MemberDocument;
    readonly bindingRevision: number | undefined;
    readonly attempt: SelectedAttemptRef | undefined;
  }[];
}

export interface ReadableAttempt {
  readonly ref: SelectedAttemptRef;
  readonly owner: SelectedOwnerRef<"attempt">;
  readonly document: AttemptDocument;
  readonly grading: {
    readonly owner: SelectedOwnerRef<"grading">;
    readonly document: GradingDocument;
  };
  /**
   * Verified while resolving the exact nominal Attempt reference. It is the
   * only origin Run Core projection Sample may use. In particular, a carried
   * or accepted member must retain this origin's execution facts rather than
   * substituting the selected target Run.
   */
  readonly origin: {
    readonly owner: SelectedOwnerRef<"run">;
    readonly runId: RunId;
    readonly experimentId: ExperimentId;
    readonly startedAt: UtcMillis;
    readonly context: RunContext;
  };
}

export interface RecordReadSession {
  /** Lifecycle resources at this reader's cutoff, including zero-publication Runs. */
  readonly listRunResources: (input?: {
    readonly invocationId?: string | undefined;
    readonly afterRunId?: string | undefined;
    readonly pageSize?: number | undefined;
  }) => Effect.Effect<RunResourcePage, RecordReaderReadError>;
  readonly selectRuns: (request?: RecordSelectionRequest) => Effect.Effect<RecordSelection, RecordReaderReadError>;
  readonly readRun: (ref: SelectedRunRef) => Effect.Effect<RecordCoreRead<ReadableRun>, RecordReaderReadError>;
  readonly readAttempt: (
    ref: SelectedAttemptRef,
  ) => Effect.Effect<RecordCoreRead<ReadableAttempt>, RecordReaderReadError>;
  readonly read: {
    <Definition extends AttemptRecordCollectionDefinition<string, Schema.Top>>(
      owner: SelectedOwnerRef<"attempt">,
      definition: Definition,
    ): Effect.Effect<AttemptRecordCollectionRead<Schema.Schema.Type<Definition["schema"]>>, RecordReaderReadError>;
    <Owner extends RecordAttachmentOwner, Definition extends AnyRecordDefinition<Owner>>(
      owner: SelectedOwnerRef<Owner>,
      definition: Definition,
    ): Effect.Effect<RecordAttachmentRead<RecordDefinitionValue<Definition>>, RecordReaderReadError>;
    <Owner extends RecordAttachmentOwner, Definition extends AnyDefinition<Owner>>(
      owner: SelectedOwnerRef<Owner>,
      definition: Definition,
    ): Effect.Effect<RecordAttachmentRead<DefinitionValue<Definition>>, RecordReaderReadError>;
  };
  readonly openCollection: <Definition extends AttemptRecordCollectionDefinition<string, Schema.Top>>(
    owner: SelectedOwnerRef<"attempt">,
    definition: Definition,
  ) => Effect.Effect<
    | Exclude<AttemptRecordCollectionRead<Schema.Schema.Type<Definition["schema"]>>, { readonly state: "available" }>
    | {
        readonly state: "available";
        readonly collection: Schema.Schema.Type<Definition["schema"]>["collection"];
        readonly logicalIdentity: string;
        readonly logicalSealIdentity: string;
        readonly count: number;
        readonly digest: string;
        readonly items: Stream.Stream<Schema.Schema.Type<Definition["item"]>, RecordReaderReadError>;
      },
    RecordReaderReadError
  >;
  readonly requireComplete: (selection: RecordSelection) => Effect.Effect<RecordCompleteView, RecordCompletenessError>;
}

/** Complete only for this session's frozen selection and immutable catalog. */
export interface RecordCompleteView {
  readonly selection: RecordSelection;
  readonly attachments: RecordAttachmentCatalog;
}

export interface OpenRunWriterRequest {
  readonly root: RecordRoot;
  /** An active Run already created by its Invocation. */
  readonly runId: RunId;
  /** The fence that Run was created with; storage rejects writes under any other. */
  readonly writerGeneration: string;
}

/** Writes one grading: its Assertions, Judge usage and notes. */
export interface GradingWriteSession {
  readonly attemptId: AttemptId;
  readonly gradingId: GradingId;
  readonly [gradingWriteSessionBrand]: () => void;
  readonly attach: OwnerAttachmentWriter<"grading">;
  readonly records: OwnerRecordsWriter<"grading">;
  /** Freezes the grading; the returned digest is what publication must match. */
  readonly complete: (completion?: {
    readonly skip?: GradingSkip | undefined;
  }) => Effect.Effect<SealedClosure, RecordWriteError>;
}

export interface AttemptWriteSession {
  readonly attemptId: AttemptId;
  readonly [attemptWriteSessionBrand]: () => void;
  /** The grading made during this execution; it is published together with the Attempt. */
  readonly createGrading: (input: {
    readonly gradingIdentityDigest: string;
  }) => Effect.Effect<GradingWriteSession, RecordWriteError>;
  /** Freezes the execution; the returned digest is what publication must match. */
  readonly complete: (completion: {
    readonly outcome: AttemptOutcome;
  }) => Effect.Effect<SealedClosure, RecordWriteError>;
  readonly attach: OwnerAttachmentWriter<"attempt">;
  readonly record: AttemptRecordWriter;
  readonly records: AttemptRecordsWriter;
}

export interface OwnerRecordsWriter<Owner extends RecordAttachmentOwner> {
  readonly write: {
    <Definition extends AnyRecordDefinition<Owner>>(
      definition: Definition,
      value:
        | RecordDefinitionValue<Definition>
        | ((build: RecordAttachmentSessionBuilder) => RecordDefinitionValue<Definition>),
    ): Effect.Effect<
      void,
      RecordWriteError | AttachedContentError<RecordDefinitionValue<Definition>>,
      AttachedContentRequirements<RecordDefinitionValue<Definition>>
    >;
    <Definition extends AnyDefinition<Owner>, Value extends DefinitionValue<Definition>>(
      definition: Definition,
      value: Value | ((build: RecordAttachmentSessionBuilder) => Value),
    ): Effect.Effect<void, RecordWriteError | AttachedContentError<Value>, AttachedContentRequirements<Value>>;
  };
}

export interface AttemptRecordsWriter extends OwnerRecordsWriter<"attempt"> {
  readonly append: <Definition extends AttemptRecordCollectionDefinition<string, Schema.Top>>(
    definition: Definition,
    item: Schema.Schema.Type<Definition["item"]>,
  ) => Effect.Effect<AttemptRecordAppendReceipt, RecordWriteError>;
  readonly appendAll: <Definition extends AttemptRecordCollectionDefinition<string, Schema.Top>, Error, Requirements>(
    definition: Definition,
    items: Stream.Stream<Schema.Schema.Type<Definition["item"]>, Error, Requirements>,
  ) => Effect.Effect<void, RecordWriteError | Error, Requirements>;
  readonly close: <Definition extends AttemptRecordCollectionDefinition<string, Schema.Top>>(
    definition: Definition,
    completion:
      | { readonly state: "complete" }
      | {
          readonly state: "partial";
          readonly limitations: readonly [AttemptRecordCollectionLimitation, ...AttemptRecordCollectionLimitation[]];
        },
  ) => Effect.Effect<void, RecordWriteError>;
}

export interface OwnerRecordWriter<Owner extends RecordAttachmentOwner> {
  readonly write: <Value, Error, Requirements>(
    command: RecordWriteCommand<Owner, Value, Error, Requirements>,
  ) => Effect.Effect<void, RecordWriteError | Error, Requirements>;
}

export interface AttemptRecordWriter extends OwnerRecordWriter<"attempt"> {
  readonly start: (
    definition: AttemptRecordCollectionDefinition<string, Schema.Top>,
  ) => Effect.Effect<void, RecordWriteError>;
  readonly append: <Item>(
    command: AttemptRecordAppendCommand<Item>,
  ) => Effect.Effect<AttemptRecordAppendReceipt, RecordWriteError>;
}

export interface OwnerAttachmentWriter<Owner extends RecordAttachmentOwner> {
  <Definition extends AnyDefinition<Owner>, Value extends DefinitionValue<Definition>>(
    definition: Definition,
    value: Value | ((build: RecordAttachmentSessionBuilder) => Value),
  ): Effect.Effect<void, RecordWriteError | AttachedContentError<Value>, AttachedContentRequirements<Value>>;
}

/** Writes the Attempts, gradings and Attachments of one active Run. Publishing and closing belong to Run storage. */
export interface RunWriteSession {
  readonly runId: RunId;
  readonly [runWriteSessionBrand]: () => void;
  readonly createAttempt: (input: { readonly slotId: SlotId }) => Effect.Effect<AttemptWriteSession, RecordWriteError>;
  /** Grades a published Attempt again; the Attempt can belong to another Run. */
  readonly createRegrade: (input: {
    readonly attemptId: AttemptId;
    readonly baseGradingId: GradingId;
    readonly cause: "replayed" | "judge-only";
    readonly gradingIdentityDigest: string;
  }) => Effect.Effect<GradingWriteSession, RecordWriteError>;
  readonly attach: OwnerAttachmentWriter<"run">;
  readonly record: OwnerRecordWriter<"run">;
  readonly records: OwnerRecordsWriter<"run">;
}

export interface RecordHostSDK {
  readonly openRead: (input: {
    readonly root: RecordRoot;
  }) => Effect.Effect<RecordReadSession, RecordReaderOpenError, import("effect").Scope.Scope | ProjectStateDatabase>;
  readonly openRunWriter: (
    request: OpenRunWriterRequest,
  ) => Effect.Effect<
    RunWriteSession,
    RecordReaderOpenError | RecordWriteError,
    | import("effect").Scope.Scope
    | import("../platform/services.ts").RecordEntropy
    | import("../../coordination/record-leases.ts").RecordCoordination
    | ProjectStateDatabase
  >;
}
