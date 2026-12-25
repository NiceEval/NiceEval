import { RUN_ABSENCE_REASONS, type RunAbsenceReason } from "../protocol.ts";
import type { RunContext } from "../../record/model/run-context.ts";
import type { AttemptState, RunSandboxState } from "../../state/protocol.ts";

export { RUN_ABSENCE_REASONS, type RunAbsenceReason };

export const RUN_TERMINAL_STATES = ["completed", "interrupted", "failed"] as const;
export type RunTerminalState = (typeof RUN_TERMINAL_STATES)[number];
export type RunState = "active" | "recovering" | RunTerminalState;

export interface PublicationCutoff {
  readonly storeGeneration: string;
  readonly revision: number;
}

/** One position of a Run's plan, written when the Run is created. */
export interface PlannedAttempt {
  readonly slotId: string;
  readonly evalId: string;
  readonly attemptOrdinal: number;
  readonly executionIdentityDigest: string;
  readonly gradingIdentityDigest: string;
  /**
   * Whether the position was planned to start an Agent, or has started one since; true when omitted. A position
   * without a result hides earlier executions only if this is true.
   */
  readonly runsAgent?: boolean;
}

/** The proof a writer presents with every write to its active Run. */
export interface RunFence {
  readonly runId: string;
  readonly writerGeneration: string;
}

export interface CreateRunInput extends RunFence {
  readonly invocationId: string;
  readonly experimentId: string;
  readonly startedAt: string;
  readonly context: RunContext;
  readonly plannedAttempts: readonly PlannedAttempt[];
  readonly deadlineEpochMs: number;
}

/** Storage keeps the context as canonical JSON bytes. */
export type CreateRunRows = Omit<CreateRunInput, "context"> & { readonly contextBytes: Uint8Array };

export interface RunMutationReceipt {
  readonly runId: string;
  readonly cutoff: PublicationCutoff;
}

export interface AttemptPublicationIdentity {
  readonly originRunId: string;
  readonly attemptId: string;
  readonly revision: number;
}

/** One published result: an Attempt with one of its gradings. Either can belong to an earlier Run. */
export interface PublishedGradingRef {
  readonly originRunId: string;
  readonly attemptId: string;
  /** The Run that published the grading. */
  readonly gradingRunId: string;
  readonly gradingId: string;
}

/** Makes an executed Attempt, its first grading and their binding visible at one revision. */
export interface PublishExecutionInput extends RunFence {
  readonly slotId: string;
  readonly attemptId: string;
  readonly attemptClosureDigest: string;
  readonly gradingId: string;
  readonly gradingClosureDigest: string;
  readonly attemptState?: AttemptState | undefined;
  readonly deadlineEpochMs: number;
}

/** Makes a new grading of a published Attempt and its binding visible at one revision. */
export interface PublishRegradeInput extends RunFence {
  readonly slotId: string;
  readonly originRunId: string;
  readonly attemptId: string;
  readonly gradingId: string;
  readonly gradingClosureDigest: string;
  readonly deadlineEpochMs: number;
}

export interface BindReferenceInput extends RunFence {
  readonly slotId: string;
  readonly action: "carried" | "accepted";
  readonly reference: PublishedGradingRef;
  readonly deadlineEpochMs: number;
}

export interface PublicationReceipt extends RunMutationReceipt {
  readonly slotId: string;
}

export interface CloseRunInput extends RunFence {
  readonly state: RunTerminalState;
  readonly completedAt: string;
  readonly absences: readonly {
    readonly slotId: string;
    readonly reason: RunAbsenceReason;
  }[];
  readonly deadlineEpochMs: number;
}

export interface OwnerTerminationEvidence {
  readonly kind: string;
  readonly identity: string;
  readonly observedAt: string;
}

interface RecoverRunBase {
  readonly runId: string;
  readonly expectedWriterGeneration: string;
  readonly recoveryWriterGeneration: string;
  readonly completedAt: string;
  readonly deadlineEpochMs: number;
  /** Lease recovery: settle the State of a damaged Run and leave the Run as it is, instead of failing. */
  readonly settleDamagedState?: boolean;
}

export type RecoverRunInput = RecoverRunBase &
  (
    | { readonly mode: "active"; readonly evidence: OwnerTerminationEvidence }
    | { readonly mode: "resume"; readonly actorProof: string }
    | { readonly mode: "terminal"; readonly expectedState: RunTerminalState }
  );

export interface RecoverRunReceipt extends RunMutationReceipt {
  readonly state: RunTerminalState;
}

export interface DeleteRunInput {
  readonly runId: string;
  readonly deletedAt: string;
  readonly deadlineEpochMs: number;
}

export interface RunReferenceDependency {
  readonly dependentRunId: string;
  /** Absent when the dependent Run is still regrading the Attempt. */
  readonly dependentSlotId: string | undefined;
  readonly attemptId: string;
  readonly attemptLocator: string;
}

export interface DeleteRunReceipt extends RunMutationReceipt {
  /** The Run was already deleted; this call changed nothing. */
  readonly alreadyDeleted: boolean;
}

export type RunSlotPublication =
  | { readonly state: "pending" }
  | {
      readonly state: "published";
      readonly action: "executed" | "regraded" | "carried" | "accepted";
      readonly attemptId: string;
      readonly attemptLocator: string;
      readonly originRunId: string;
      readonly originSlotId: string;
      readonly publicationIdentity: AttemptPublicationIdentity;
      readonly gradingRunId: string;
      readonly gradingId: string;
      readonly bindingRevision: number;
    }
  | {
      readonly state: "absent";
      readonly reason: RunAbsenceReason;
      readonly absenceRevision: number;
    };

export interface ReadableRunResourceBase {
  readonly sandboxState: RunSandboxState;
  readonly runId: string;
  readonly invocationId: string;
  readonly experimentId: string;
  readonly startedAt: string;
  readonly createdRevision: number;
  readonly expected: number;
  readonly published: number;
  readonly missing: number;
  readonly slots: readonly (PlannedAttempt & {
    readonly publication: RunSlotPublication;
  })[];
}

export type ReadableRunResource = ReadableRunResourceBase &
  (
    | { readonly state: "active" | "recovering"; readonly writerGeneration: string }
    | {
        readonly state: RunTerminalState;
        /** Absent for a Run rebuilt from its archive. */
        readonly writerGeneration: string | undefined;
        readonly completedAt: string;
        readonly closeRevision: number;
      }
  );

export interface RunResourcePage {
  readonly cutoff: PublicationCutoff;
  readonly runs: readonly ReadableRunResource[];
  readonly nextAfterRunId: string | null;
}
