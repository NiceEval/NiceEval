import type {
  AttemptId,
  EvalId,
  ExecutionIdentityDigest,
  ExperimentId,
  GradingId,
  RunId,
  Sha256Digest,
  SlotId,
  UtcMillis,
} from "./identifiers.ts";
import type { RunContext } from "./run-context.ts";
import type { RunAbsenceReason } from "../../run/protocol.ts";
import type { SafeText } from "../family/source-receipt/model.ts";

/** An exact reference to an immutable origin Attempt. */
export interface RecordAttemptRef {
  readonly originRunId: RunId;
  readonly attemptId: AttemptId;
}

/** One grading of that Attempt, named with the Run that published it. */
export interface RecordGradingRef {
  readonly runId: RunId;
  readonly gradingId: GradingId;
}

/** The terminal execution fact required to interpret an origin Attempt. */
export const ATTEMPT_OUTCOMES = ["completed", "errored", "cancelled", "interrupted"] as const;
export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number];

/** `executed` grades a new execution; the others grade an existing Attempt again. */
export const GRADING_CAUSES = ["executed", "replayed", "judge-only"] as const;
export type GradingCause = (typeof GRADING_CAUSES)[number];

/** Why `t.skip()` ended the test, redacted and bounded. */
export interface GradingSkip {
  readonly reason: SafeText;
  readonly truncated: boolean;
}

/** The immutable final action for one planned denominator Slot. */
export const MEMBERSHIP_ACTIONS = [
  "executed",
  "regraded",
  "carried",
  "accepted",
  "not-dispatched",
  "interrupted",
] as const;
export type MembershipAction = (typeof MEMBERSHIP_ACTIONS)[number];
export const MEMBERSHIP_ACTIONS_WITH_ATTEMPT = ["executed", "regraded", "carried", "accepted"] as const;
export const MEMBERSHIP_ACTIONS_WITHOUT_ATTEMPT = ["not-dispatched", "interrupted"] as const;

/** Exact planned identity; its existing digest remains the only execution identity. */
export interface RecordSlotIdentity {
  readonly slotId: SlotId;
  readonly evalId: EvalId;
  /** Zero-based planned attempt identity; never inferred from array position. */
  readonly attemptOrdinal: number;
  readonly executionIdentityDigest: ExecutionIdentityDigest;
}

/** One Run with its frozen plan. */
export interface RunDocument {
  readonly runId: RunId;
  readonly experimentId: ExperimentId;
  /** Written once when the Run is created. */
  readonly context: RunContext;
  readonly startedAt: UtcMillis;
  /** Absent while the Run is still active. */
  readonly completedAt?: UtcMillis;
  readonly expectedSlots: readonly RecordSlotIdentity[];
}

/** The result bound to one planned position, or why there is none. */
export type MemberDocument =
  | {
      readonly slotId: SlotId;
      readonly action: (typeof MEMBERSHIP_ACTIONS_WITH_ATTEMPT)[number];
      readonly attempt: RecordAttemptRef;
      readonly grading: RecordGradingRef;
    }
  | {
      readonly slotId: SlotId;
      readonly action: "not-dispatched" | "interrupted";
      readonly attempt: null;
      readonly absenceReason: RunAbsenceReason;
    };

/** One execution, frozen when it is published. */
export interface AttemptDocument {
  readonly attemptId: AttemptId;
  readonly originRunId: RunId;
  readonly slotId: SlotId;
  readonly evalId: EvalId;
  readonly executionIdentityDigest: ExecutionIdentityDigest;
  readonly outcome: AttemptOutcome;
}

/** One judgement of an Attempt, frozen when it is published. */
export interface GradingDocument {
  readonly attemptId: AttemptId;
  readonly gradingId: GradingId;
  /** The Run that published it, which can differ from the Attempt's origin Run. */
  readonly runId: RunId;
  readonly gradingIdentityDigest: Sha256Digest;
  readonly cause: GradingCause;
  readonly baseGradingId: GradingId | undefined;
  readonly skip: GradingSkip | undefined;
}

export const RECORD_ATTACHMENT_OWNERS = ["run", "attempt", "grading"] as const;
export type RecordAttachmentOwner = (typeof RECORD_ATTACHMENT_OWNERS)[number];
