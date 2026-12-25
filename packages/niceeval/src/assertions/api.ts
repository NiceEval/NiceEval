// @concord-file
// @concord-implements docs/feature/assertions/README.md
// @concord-implements docs/feature/assertions/library/README.md
// @concord-implements docs/feature/assertions/library/value-assertions.md
// @concord-implements docs/feature/assertions/library/scoped-assertions.md
import type { Effect } from "effect";

import type {
  BooleanMatch,
  CollectionMatch,
  ManagedToolCalls,
  MatchDiagnostic,
  NumericMaterial,
  NumericComparisonMatch,
  ScoreMatch,
  EventMatch,
  ManagedEventOccurrences,
  ToolMatch,
} from "./match.ts";
import type { AgentWorkspaceDiff } from "./workspace-diff.ts";
import type { EvaluationKind } from "../shared/evaluation.ts";
import type { JudgeImage } from "../judge/image.ts";
import type {
  WorkspaceAccessAssertionPolarity,
  WorkspaceAccessCollectionMode,
  WorkspaceAccessMatch,
} from "../workspace-access/types.ts";

/** The two Evaluation kinds deliberately share one Assertion entry model. */
export type AssertionEvaluationKind = EvaluationKind;

/**
 * A bounded JSON-shaped value owned by the authoring runtime.  It is a
 * domain value, not the durable Assertions attachment material type.
 */
export type AssertionSnapshotValue =
  | null
  | boolean
  | number
  | string
  | readonly AssertionSnapshotValue[]
  | AssertionSnapshotObject;

export interface AssertionSnapshotObject {
  readonly [key: string]: AssertionSnapshotValue;
}

export interface AssertionDisplay {
  readonly label: string | undefined;
  readonly groupPath: readonly string[];
}

export type AssertionCoverage =
  | { readonly state: "complete" }
  | {
      readonly state: "partial";
      readonly reason: "sampled" | "truncated" | "redacted" | "provider-limited" | "capacity-limited";
    }
  | {
      readonly state: "unavailable";
      readonly reason: "not-collected" | "source-unavailable" | "producer-failed";
    }
  | {
      readonly state: "not-applicable";
      readonly reason: "optional-material" | "unsupported-subject";
    };

export type AssertionLimitation =
  | { readonly kind: "redacted"; readonly fieldCount: number }
  | { readonly kind: "sampled"; readonly captured: number; readonly knownTotal: number | undefined }
  | { readonly kind: "truncated"; readonly omittedBytes: number }
  | { readonly kind: "provider-limited" }
  | {
      readonly kind: "capacity-limited";
      readonly capturedItems: number;
      readonly knownTotalItems: number;
      readonly omittedBytes: number | null;
    };

/**
 * Authoring material intentionally has no blob ref, attachment entry ID, or
 * durable schema identity. The private producer adapter selects the exact
 * same-owner Attachment schema when it serializes this domain reference.
 */
export type AssertionMaterial =
  | { readonly kind: "snapshot"; readonly value: AssertionSnapshotValue }
  | { readonly kind: "judge-image"; readonly image: JudgeImage }
  | {
      readonly kind: "record-attachment";
      readonly preview: string;
    };

export type AssertionCriterion =
  | {
      readonly kind: "value-match";
      readonly subject: "explicit-value";
      readonly matcher: { readonly state: "declared"; readonly name: string } | { readonly state: "unavailable" };
    }
  | {
      /** Package-private runtime variant encoded as numeric-comparison. */
      readonly kind: "value-match";
      readonly numeric: import("./match.ts").NumericComparison & {
        readonly subject:
          | { readonly kind: "explicit-value" }
          | {
              readonly kind: "scope-metric";
              readonly metric: "tokens";
              readonly scope: "turn" | "session" | "attempt";
              readonly unit: "tokens";
            }
          | {
              readonly kind: "scope-metric";
              readonly metric: "cost";
              readonly scope: "turn" | "session" | "attempt";
              readonly unit: "usd";
            }
          | {
              readonly kind: "collection-cardinality";
              readonly collection: "tool-calls";
              readonly scope: "turn" | "session" | "attempt";
            };
      };
    }
  | {
      readonly kind: "scope-status";
      readonly scope: "turn" | "session" | "attempt";
      readonly assertion: "succeeded" | "no-failed-actions";
    }
  | {
      readonly kind: "occurrence";
      readonly scope: "turn" | "session" | "attempt";
      readonly occurrence: "tool" | "skill" | "event";
      readonly assertion: "present" | "absent" | "count" | "order";
      readonly matcher: string | undefined;
      readonly quantifier:
        | { readonly kind: "absent" }
        | {
            readonly kind: "at-least" | "less-than" | "at-most" | "greater-than" | "exact";
            readonly count: number;
          }
        | undefined;
    }
  | {
      readonly kind: "judge-measurement";
      readonly name: string;
      readonly scale: "unit-interval";
    }
  | {
      readonly kind: "managed-score-measurement" | "agent-judge-measurement";
      readonly name: string;
      readonly scale: "unit-interval";
    }
  | SandboxAssertionCriterion
  | { readonly kind: "direct-score"; readonly source: "author" }
  | {
      readonly kind: "third-party";
      readonly name: string;
      readonly schemaId: string;
      readonly data: AssertionSnapshotValue;
    };

/** Agent-attributed workspace diff criteria; `window` names the one send window a Turn-scoped check reads. */
export type SandboxAssertionCriterion = (
  | {
      readonly kind: "sandbox-result";
      readonly operation: "changed-paths";
      readonly paths: readonly string[];
    }
  | { readonly kind: "sandbox-change-scope"; readonly paths: readonly string[] }
  | { readonly kind: "sandbox-unchanged-within"; readonly paths: readonly string[] }
  /** Matches only agent-attributed changed paths; content elision does not affect the result. */
  | {
      readonly kind: "sandbox-diff-paths";
      readonly operation: "not-in-diff" | "in-diff";
      readonly pattern: string;
      readonly flags: string;
    }
  | {
      readonly kind: "sandbox-in-diff";
      readonly pattern: string;
      readonly flags: string;
      readonly content: "added" | "removed" | "both";
    }
  | { readonly kind: "sandbox-result"; readonly operation: "no-changes" }
  | {
      readonly kind: "sandbox-result";
      readonly operation: "file-changed";
      readonly path: string;
      readonly status: "added" | "modified" | "deleted" | undefined;
      readonly before: string | undefined;
      readonly after: string | undefined;
    }
  | { readonly kind: "sandbox-result"; readonly operation: "file-deleted"; readonly path: string }
  | {
      readonly kind: "sandbox-result";
      readonly operation: "not-in-diff";
      readonly pattern: string;
      readonly flags: string;
      readonly content: "added" | "removed" | "both";
    }
  | {
      readonly kind: "sandbox-workspace-access";
      readonly polarity: WorkspaceAccessAssertionPolarity;
      readonly collectionMode: WorkspaceAccessCollectionMode;
      readonly match: WorkspaceAccessMatch;
      readonly summary: string;
    }
) & { readonly window?: string | undefined };

export type AssertionScoreContribution =
  | { readonly state: "not-scored" }
  | { readonly state: "earned"; readonly points: number; readonly earned: number }
  | {
      readonly state: "unavailable";
      readonly points: number;
      readonly reason: "source-unavailable" | "evaluation-errored" | "not-applicable";
    };

/** Constant-size semantic receipt for one collection evaluation. */
export interface AssertionCollectionReceipt {
  readonly examined: number;
  readonly matched: number;
  readonly mismatched: number;
  readonly unavailable: number;
  readonly knownTotal: number | null;
  readonly complete: boolean;
  readonly exhaustive: boolean;
  readonly decisive: boolean;
}

export type MatcherRelationStatus =
  | { readonly state: "exact" }
  | {
      readonly state: "unavailable";
      readonly reason: "historical-not-recorded" | "source-unavailable" | "ambiguous";
    };

// Record JSON boundary: locators are shared with the persisted matcher artifact codec.
export type MatcherSourceLocator =
  | {
      readonly kind: "tool-occurrence";
      readonly toolOccurrenceId: string;
      readonly relation: MatcherRelationStatus;
    }
  | {
      readonly kind: "event";
      readonly eventId: string;
      readonly toolOccurrenceId?: string;
      readonly relation: MatcherRelationStatus;
    };

export interface MatcherRetainedRow {
  readonly locator: MatcherSourceLocator;
  readonly result: "matched" | "mismatched" | "unavailable" | "not-evaluated";
  readonly difference: AssertionSnapshotValue | undefined;
}

export interface MatcherQueryStep {
  readonly step: number;
  readonly summary: AssertionSnapshotValue;
}

export type MatcherSourceSnapshot =
  | {
      readonly scope: "turn";
      readonly sessionId: string;
      readonly turnId: string;
      readonly scopeId: string;
      readonly throughSessionSequence: number;
      readonly source: {
        readonly family: "niceeval.agent-turns";
      };
      readonly collectionAtCut: "complete" | "partial" | "unavailable";
    }
  | {
      readonly scope: "session";
      readonly sessionId: string;
      readonly scopeId: string;
      readonly throughSessionSequence: number;
      readonly source: {
        readonly family: "niceeval.agent-turns";
      };
      readonly collectionAtCut: "complete" | "partial" | "unavailable";
    }
  | {
      readonly scope: "attempt";
      readonly scopeId: string;
      readonly sessions: readonly {
        readonly sessionId: string;
        readonly throughSessionSequence: number;
      }[];
      readonly source: {
        readonly family: "niceeval.agent-turns";
      };
      readonly collectionAtCut: "complete" | "partial" | "unavailable";
    };

export interface OrderStepReceipt {
  readonly step: number;
  readonly comparisons: number;
  readonly matched: number;
  readonly mismatched: number;
  readonly unavailable: number;
}

export interface OrderEvaluationReceipt {
  readonly sourceRows: number;
  readonly comparisons: number;
  readonly unavailableComparisons: number;
  readonly definitePrefixLength: number;
  readonly possiblePrefixLength: number;
  readonly stepReceipts: readonly OrderStepReceipt[];
  readonly complete: boolean;
  readonly exhaustive: boolean;
  readonly decisive: boolean;
}

export interface MatcherOrderPathNode {
  readonly step: number;
  readonly locator: MatcherSourceLocator;
  readonly sessionId: string;
  readonly sessionSequence: number;
  readonly result: "matched" | "unavailable";
}

export interface MatcherFailureFrontier {
  readonly longestDefinitePrefix: readonly MatcherOrderPathNode[];
  readonly longestPossiblePrefix: readonly MatcherOrderPathNode[];
  readonly firstBlockingStep: number;
  readonly suffixChecked: AssertionCollectionReceipt;
  readonly representatives: readonly MatcherRetainedRow[];
}

export type MatcherQueryArtifact =
  | {
      readonly kind: "collection-filter";
      readonly sourceSnapshot: MatcherSourceSnapshot;
      readonly query: MatcherQueryStep;
      readonly receipt: AssertionCollectionReceipt;
      readonly retainedRows: readonly MatcherRetainedRow[];
    }
  | {
      readonly kind: "ordered-sequence";
      readonly sourceSnapshot: Extract<MatcherSourceSnapshot, { readonly scope: "turn" | "session" }>;
      readonly querySteps: readonly MatcherQueryStep[];
      readonly receipt: OrderEvaluationReceipt;
      readonly result:
        | { readonly state: "matched"; readonly witnessPath: readonly MatcherOrderPathNode[] }
        | { readonly state: "mismatched"; readonly failureFrontier: MatcherFailureFrontier }
        | { readonly state: "unavailable"; readonly reason: string };
      readonly retainedRows: readonly MatcherRetainedRow[];
    };

export type AssertionConditionPolicy =
  | { readonly kind: "boolean"; readonly expected: true }
  | { readonly kind: "at-least"; readonly threshold: number }
  | { readonly kind: "record-only" };

export interface AssertionPolicy {
  readonly requirement: "required" | "optional";
  readonly condition: AssertionConditionPolicy;
}

export type AssertionObserved =
  | {
      readonly kind: "boolean";
      readonly outcome: "matched" | "mismatched" | "unavailable" | "errored" | "not-applicable";
      readonly commandResult?: AssertionSnapshotObject;
    }
  | { readonly kind: "measurement"; readonly state: "available"; readonly value: number }
  | { readonly kind: "measurement"; readonly state: "unavailable" }
  | { readonly kind: "direct-score"; readonly state: "available"; readonly value: number }
  | { readonly kind: "direct-score"; readonly state: "unavailable" };

export type AssertionResult =
  | {
      readonly state: "matched";
      readonly gate: "not-gate" | "satisfied";
      readonly score: Extract<AssertionScoreContribution, { readonly state: "not-scored" | "earned" }>;
      readonly diagnostic: AssertionSnapshotObject | undefined;
      readonly receipt: AssertionCollectionReceipt | undefined;
    }
  | {
      readonly state: "mismatched";
      readonly reason: "condition-not-met";
      readonly gate: "not-gate" | "failed";
      readonly score: Extract<AssertionScoreContribution, { readonly state: "not-scored" | "earned" }>;
      readonly diagnostic: AssertionSnapshotObject | undefined;
      readonly receipt: AssertionCollectionReceipt | undefined;
    }
  | {
      readonly state: "unavailable";
      readonly reason: "evidence-unavailable" | "source-unavailable" | "redacted";
      readonly gate: "not-gate" | "unavailable";
      readonly score: Extract<AssertionScoreContribution, { readonly state: "not-scored" | "unavailable" }>;
      readonly diagnostic: AssertionSnapshotObject | undefined;
      readonly receipt: AssertionCollectionReceipt | undefined;
    }
  | {
      readonly state: "errored";
      readonly reason: "evaluator-failed" | "producer-interrupted" | "invalid-subject";
      readonly gate: "not-gate" | "unavailable";
      readonly score: Extract<AssertionScoreContribution, { readonly state: "not-scored" | "unavailable" }>;
      readonly diagnostic: AssertionSnapshotObject | undefined;
      readonly receipt: AssertionCollectionReceipt | undefined;
    }
  | {
      readonly state: "not-applicable";
      readonly reason: "coverage-not-applicable";
      readonly gate: "not-gate" | "not-applicable";
      readonly score: Extract<AssertionScoreContribution, { readonly state: "not-scored" | "unavailable" }>;
      readonly diagnostic: AssertionSnapshotObject | undefined;
      readonly receipt: AssertionCollectionReceipt | undefined;
    };

/** One fully formed author/runtime result, before durable attachment encoding. */
export interface SealedAssertionEntry {
  readonly display: AssertionDisplay;
  readonly criterion: AssertionCriterion;
  readonly subject: AssertionMaterial;
  readonly evidence: readonly AssertionMaterial[];
  readonly coverage: AssertionCoverage;
  readonly limitations: readonly AssertionLimitation[];
  readonly result: AssertionResult;
  readonly evaluatorFailure?: import("./record/model.ts").EvaluatorFailure;
  readonly policy: AssertionPolicy;
  readonly control: import("./record/model.ts").AssertionControl;
  readonly observed: AssertionObserved;
  readonly matcherArtifact: MatcherQueryArtifact | undefined;
  /** The earlier grading whose Judge result this entry repeats. Absent when this grading asked the Judge. */
  readonly judgedIn?: string;
}

/**
 * Assertion handles are runtime-owned capabilities, not subjects for another
 * `t.check`. The symbol is public only for TypeScript's nominal boundary; the
 * runtime also keeps an unforgeable ownership registry.
 */
export const assertionHandleBrand: unique symbol = Symbol("niceeval.assertion-handle");

declare const assertionConditionStateBrand: unique symbol;
declare const assertionGateStateBrand: unique symbol;
declare const assertionScoreStateBrand: unique symbol;

export interface AssertionHandleBase<HasCondition extends boolean = boolean, HasScore extends boolean = boolean> {
  readonly [assertionHandleBrand]: true;
  readonly [assertionConditionStateBrand]: HasCondition;
  readonly [assertionScoreStateBrand]: HasScore;
  label(value: string): this;
  /** Adds one display-only group segment to this already registered entry. */
  group(title: string): this;
}

/** A result kept for diagnosis. It has no gate, score or stop operation. */
export interface RecordOnlyAssertionHandle extends AssertionHandleBase<false, false> {
  readonly kind: "boolean" | "measurement";
}

/** A value that is not an AssertionHandle. */
export type AssertionSubject<Value> = Value extends AssertionHandleBase ? never : Value;

/** Numeric cardinality deliberately excludes the managed event occurrence subject. */
export type NumericAssertionSubject<Value> = Value extends ManagedEventOccurrences ? never : AssertionSubject<Value>;

export interface AssertionStopError {
  readonly _tag: "AssertionStopError";
  readonly entryIndex: number;
  readonly reason: "condition-not-met" | "source-unavailable" | "evaluator-failed" | "not-applicable";
}

/**
 * A public authoring call reached an Attempt boundary which is no longer able
 * to accept it. Keeping this distinct from an evaluator failure lets a
 * detached Promise diagnose its own lifecycle error instead of looking like a
 * failed assertion.
 */
export class AssertionAuthoringClosedError extends Error {
  readonly _tag = "AssertionAuthoringClosedError";

  readonly reason: "stop-latched" | "attempt-sealing" | "attempt-sealed" | "attempt-interrupted" | "runtime-unattached";
  constructor(
    reason: "stop-latched" | "attempt-sealing" | "attempt-sealed" | "attempt-interrupted" | "runtime-unattached",
  ) {
    super(`Cannot use an Assertion authoring handle after ${reason}`);
    this.reason = reason;
    this.name = "AssertionAuthoringClosedError";
  }
}

/** An Eval returned with checks whose result reaches neither the Verdict nor the score. */
export class UnusedAssertionError extends Error {
  override readonly name = "UnusedAssertionError";

  constructor(
    evaluationKind: AssertionEvaluationKind,
    unused: readonly {
      readonly label: string;
      readonly location: import("../shared/types.ts").SourceLoc | undefined;
    }[],
  ) {
    const where = unused.map(({ label, location }) =>
      location === undefined ? JSON.stringify(label) : `${location.file}:${location.line} ${JSON.stringify(label)}`,
    );
    const fix =
      evaluationKind === "score"
        ? "A check in a Score Eval needs .score(points), .gate(), .require() or .recordOnly()."
        : "A measurement in a Pass Eval needs .gate(minimum), .require(minimum) or .recordOnly().";
    // Long messages lose their middle, so the first location and the fix stay at the ends.
    super(`Result ignored: ${where.join(", ")}. ${fix}`);
  }
}

/**
 * The owning Attempt executes a requested stop barrier in its existing Effect
 * scope. Handles only enqueue this request; they never create a runtime.
 */
export type AssertionStopExecutor = <Value>(effect: Effect.Effect<Value, AssertionStopError, never>) => Promise<Value>;

/** A Boolean entry is evaluated once and may retain a refinement witness. */
export type BooleanAssertionEvaluation<Refined> =
  | {
      readonly state: "matched";
      readonly value: Refined;
      readonly diagnostic: MatchDiagnostic | undefined;
      readonly receipt: AssertionCollectionReceipt | undefined;
      readonly matcherArtifact: MatcherQueryArtifact | undefined;
    }
  | {
      readonly state: "mismatched";
      readonly diagnostic: MatchDiagnostic | undefined;
      readonly receipt: AssertionCollectionReceipt | undefined;
      readonly matcherArtifact: MatcherQueryArtifact | undefined;
    }
  | {
      readonly state: "unavailable";
      readonly reason: "evidence-unavailable" | "source-unavailable" | "redacted";
      readonly diagnostic: MatchDiagnostic | undefined;
      readonly receipt: AssertionCollectionReceipt | undefined;
      readonly matcherArtifact: MatcherQueryArtifact | undefined;
    }
  | {
      readonly state: "not-applicable";
      readonly diagnostic: MatchDiagnostic | undefined;
      readonly matcherArtifact: MatcherQueryArtifact | undefined;
    };

/** A measurement is always a finite unit-interval value when it is available. */
export type MeasurementAssertionEvaluation = { readonly receipt: AssertionCollectionReceipt | undefined } & (
  | { readonly state: "measured"; readonly value: number; readonly detail: AssertionSnapshotObject | undefined }
  | {
      readonly state: "unavailable";
      readonly reason: "evidence-unavailable" | "source-unavailable" | "redacted";
      readonly detail: AssertionSnapshotObject | undefined;
    }
  | { readonly state: "not-applicable"; readonly detail: AssertionSnapshotObject | undefined }
  | { readonly state: "errored"; readonly detail: AssertionSnapshotObject | undefined }
);

/** Construct an evaluator result once; diagnostic, collection receipt and retained artifact are independent facts. */
export function matchedAssertionEvaluation<Refined>(
  value: Refined,
  diagnostic?: MatchDiagnostic,
  receipt?: AssertionCollectionReceipt,
  matcherArtifact?: MatcherQueryArtifact,
): BooleanAssertionEvaluation<Refined> {
  return { state: "matched", value, diagnostic, receipt, matcherArtifact };
}

export function mismatchedAssertionEvaluation(
  diagnostic?: MatchDiagnostic,
  receipt?: AssertionCollectionReceipt,
  matcherArtifact?: MatcherQueryArtifact,
): BooleanAssertionEvaluation<never> {
  return { state: "mismatched", diagnostic, receipt, matcherArtifact };
}

export function unavailableAssertionEvaluation(
  reason: "evidence-unavailable" | "source-unavailable" | "redacted",
  diagnostic?: MatchDiagnostic,
  receipt?: AssertionCollectionReceipt,
  matcherArtifact?: MatcherQueryArtifact,
): BooleanAssertionEvaluation<never> {
  return { state: "unavailable", reason, diagnostic, receipt, matcherArtifact };
}

export interface CapturedAssertionSnapshot {
  readonly material: Extract<AssertionMaterial, { readonly kind: "snapshot" }>;
  readonly coverage: AssertionCoverage;
  readonly limitations: readonly AssertionLimitation[];
}

export interface AssertionRegistrationBase {
  /** @internal Seal the criterion for the actual local or managed evaluation path. */
  readonly terminalCriterion: () => AssertionCriterion;
  readonly terminalReceipt: () => AssertionCollectionReceipt | undefined;
  readonly criterion: AssertionCriterion;
  readonly subject: AssertionMaterial;
  readonly evidence: readonly AssertionMaterial[];
  readonly coverage: AssertionCoverage;
  readonly limitations: readonly AssertionLimitation[];
}

/**
 * Scope, Judge, and Sandbox adapters use this internal registration shape.
 * They still register exactly one Assertion entry; they do not manufacture a
 * separate intermediate value for a later consumer.
 */
export interface BooleanAssertionRegistration<Refined> extends AssertionRegistrationBase {
  /** Same-owner evidence produced by the post-run evaluator and sealed once. */
  readonly terminalEvidence: () => readonly AssertionMaterial[];
  /** Sealed when Attempt interruption prevents the ordinary evaluator from running. */
  readonly interruptedMatcherArtifact: MatcherQueryArtifact | undefined;
  readonly evaluate: () => Effect.Effect<BooleanAssertionEvaluation<Refined>, unknown, never>;
}

export interface MeasurementAssertionRegistration extends AssertionRegistrationBase {
  /** @internal Managed material projected with the evidence policy at seal time. */
  readonly terminalSubject?: (() => AssertionMaterial) | undefined;
  /** Complete terminal Content appended exactly once by the shared sealing path. */
  readonly terminalEvidence: () => readonly AssertionMaterial[];
  /** Terminal producer facts frozen by the shared Assertion sealing path. */
  readonly terminalDetail: () => AssertionSnapshotObject | undefined;
  /** The grading whose Judge calls produced this result, when this evaluation sent none. */
  readonly terminalJudgedIn?: () => string | undefined;
  readonly evaluate: () => Effect.Effect<MeasurementAssertionEvaluation, unknown, never>;
}

export interface PassBooleanAssertionHandle<out Refined, HasGate extends boolean = false>
  extends AssertionHandleBase<true, false> {
  readonly kind: "boolean";
  readonly [assertionGateStateBrand]: HasGate;
  /** An unavailable/errored optional entry does not independently error Verdict. */
  optional(): this;
  gate(this: PassBooleanAssertionHandle<Refined, false>): PassBooleanAssertionHandle<Refined, true>;
  /** Marks this assertion as a gate and stops the current continuation if unmet. */
  require(): Promise<Refined>;
  /** Keeps the result as a diagnostic: it never changes the Verdict or the score, even when unavailable. */
  recordOnly(this: PassBooleanAssertionHandle<Refined, false>): RecordOnlyAssertionHandle;
}

export interface ScoreBooleanAssertionHandle<
  out Refined,
  HasGate extends boolean = false,
  HasScore extends boolean = false,
> extends AssertionHandleBase<true, HasScore> {
  readonly kind: "boolean";
  readonly [assertionGateStateBrand]: HasGate;
  gate(
    this: ScoreBooleanAssertionHandle<Refined, false, HasScore>,
  ): ScoreBooleanAssertionHandle<Refined, true, HasScore>;
  score(
    this: ScoreBooleanAssertionHandle<Refined, HasGate, false>,
    points: number,
  ): ScoreBooleanAssertionHandle<Refined, HasGate, true>;
  /** Marks this assertion as a gate and stops the current continuation if unmet. */
  require(): Promise<Refined>;
  /** Keeps the result as a diagnostic: it never changes the Verdict or the score, even when unavailable. */
  recordOnly(this: ScoreBooleanAssertionHandle<Refined, false, false>): RecordOnlyAssertionHandle;
}

export interface PassMeasurementAssertionHandle<HasCondition extends boolean = false>
  extends AssertionHandleBase<HasCondition, false> {
  readonly kind: "measurement";
  gate(this: PassMeasurementAssertionHandle<false>, minimum: number): PassMeasurementAssertionHandle<true>;
  /** Marks this assertion as a gate at `minimum` and stops the current continuation if unmet. */
  require(this: PassMeasurementAssertionHandle<false>, minimum: number): Promise<number>;
  require(this: PassMeasurementAssertionHandle<true>): Promise<number>;
  /** Keeps the result as a diagnostic: it never changes the Verdict or the score, even when unavailable. */
  recordOnly(this: PassMeasurementAssertionHandle<false>): RecordOnlyAssertionHandle;
}

export interface ScoreMeasurementAssertionHandle<HasCondition extends boolean = false, HasScore extends boolean = false>
  extends AssertionHandleBase<HasCondition, HasScore> {
  readonly kind: "measurement";
  gate(
    this: ScoreMeasurementAssertionHandle<false, HasScore>,
    minimum: number,
  ): ScoreMeasurementAssertionHandle<true, HasScore>;
  score(
    this: ScoreMeasurementAssertionHandle<HasCondition, false>,
    points: number,
  ): ScoreMeasurementAssertionHandle<HasCondition, true>;
  /** Marks this assertion as a gate at `minimum` and stops the current continuation if unmet. */
  require(this: ScoreMeasurementAssertionHandle<false, HasScore>, minimum: number): Promise<number>;
  require(this: ScoreMeasurementAssertionHandle<true, HasScore>): Promise<number>;
  /** Keeps the result as a diagnostic: it never changes the Verdict or the score, even when unavailable. */
  recordOnly(this: ScoreMeasurementAssertionHandle<false, false>): RecordOnlyAssertionHandle;
}

/** A Boolean Assertion that intentionally has no author control-flow operation. */
interface PostRunPassBooleanAssertionHandle<Refined, HasGate extends boolean = false>
  extends AssertionHandleBase<true, false> {
  readonly kind: "boolean";
  readonly [assertionGateStateBrand]: HasGate;
  optional(): this;
  gate(this: PostRunPassBooleanAssertionHandle<Refined, false>): PostRunPassBooleanAssertionHandle<Refined, true>;
  /** Keeps the result as a diagnostic: it never changes the Verdict or the score, even when unavailable. */
  recordOnly(this: PostRunPassBooleanAssertionHandle<Refined, false>): RecordOnlyAssertionHandle;
}

interface PostRunScoreBooleanAssertionHandle<Refined, HasGate extends boolean = false, HasScore extends boolean = false>
  extends AssertionHandleBase<true, HasScore> {
  readonly kind: "boolean";
  readonly [assertionGateStateBrand]: HasGate;
  gate(
    this: PostRunScoreBooleanAssertionHandle<Refined, false, HasScore>,
  ): PostRunScoreBooleanAssertionHandle<Refined, true, HasScore>;
  score(
    this: PostRunScoreBooleanAssertionHandle<Refined, HasGate, false>,
    points: number,
  ): PostRunScoreBooleanAssertionHandle<Refined, HasGate, true>;
  /** Keeps the result as a diagnostic: it never changes the Verdict or the score, even when unavailable. */
  recordOnly(this: PostRunScoreBooleanAssertionHandle<Refined, false, false>): RecordOnlyAssertionHandle;
}

/** Configures an already recorded Boolean assertion for Pass or Score evaluation; modifiers update the same entry rather than rerunning its Match. */
export type PostRunBooleanAssertionHandle<
  Kind extends AssertionEvaluationKind,
  Refined,
  HasGate extends boolean = false,
  HasScore extends boolean = false,
> = Kind extends "pass"
  ? PostRunPassBooleanAssertionHandle<Refined, HasGate>
  : PostRunScoreBooleanAssertionHandle<Refined, HasGate, HasScore>;

/** Direct score is an Assertion entry, but has no condition or stop barrier. */
export interface DirectScoreAssertionHandle extends AssertionHandleBase<false, true> {
  readonly kind: "direct-score";
}

/**
 * Definition-time handle shared by Adapter Assertion factories. It exposes
 * only operations whose meaning is identical in Pass and Score Evals; the
 * bound Eval factory replaces it with the native handle for its Kind.
 */
export interface PolymorphicBooleanAssertionHandle<out Refined, HasGate extends boolean = false>
  extends AssertionHandleBase<true, false> {
  readonly kind: "boolean";
  readonly [assertionGateStateBrand]: HasGate;
  gate(this: PolymorphicBooleanAssertionHandle<Refined, false>): PolymorphicBooleanAssertionHandle<Refined, true>;
  require(): Promise<Refined>;
}

/** Definition-time measurement counterpart to PolymorphicBooleanAssertionHandle. */
export interface PolymorphicMeasurementAssertionHandle<HasCondition extends boolean = false>
  extends AssertionHandleBase<HasCondition, false> {
  readonly kind: "measurement";
  gate(
    this: PolymorphicMeasurementAssertionHandle<false>,
    minimum: number,
  ): PolymorphicMeasurementAssertionHandle<true>;
  require(this: PolymorphicMeasurementAssertionHandle<false>, minimum: number): Promise<number>;
  require(this: PolymorphicMeasurementAssertionHandle<true>): Promise<number>;
}

export type AssertionCheckKind = AssertionEvaluationKind | "polymorphic";

type CheckedBooleanHandle<Kind extends AssertionCheckKind, Refined> = Kind extends AssertionEvaluationKind
  ? BooleanAssertionHandle<Kind, Refined>
  : PolymorphicBooleanAssertionHandle<Refined>;

type CheckedMeasurementHandle<Kind extends AssertionCheckKind> = Kind extends AssertionEvaluationKind
  ? MeasurementAssertionHandle<Kind>
  : PolymorphicMeasurementAssertionHandle;

/**
 * A gated assertion handle that stops the current continuation when awaited and
 * unmet. Calling `require(...)` registers and gates the entry synchronously;
 * awaiting it settles the entry once and resolves to the refined value or
 * measurement.
 */
export interface RequireAssertionHandle<out Refined> extends PromiseLike<Refined> {
  label(value: string): this;
  group(title: string): this;
}

/** Gated stop-on-failure wrapper over the same Match check engine. */
export interface AssertionRequire<Context = unknown> {
  <T>(match: import("./context-match.ts").MaterialMatch<Context, T>): RequireAssertionHandle<void>;
  <T>(match: import("./context-match.ts").ContextBooleanMatch<Context, T>): RequireAssertionHandle<void>;
  <T>(
    match: import("./context-match.ts").ContextScoreMatch<Context, T>,
    minimum: number,
  ): RequireAssertionHandle<number>;
  (value: import("./match.ts").NumericMaterial, match: NumericComparisonMatch): RequireAssertionHandle<number>;
  <Value, Refined extends Value>(
    value: AssertionSubject<Value>,
    match: BooleanMatch<NoInfer<Value>, Refined, "value">,
  ): RequireAssertionHandle<Refined>;
  <Value>(
    value: AssertionSubject<Value>,
    match: import("./match.ts").Match<NoInfer<Value>, "value"> & { readonly kind: "boolean" },
  ): RequireAssertionHandle<Value>;
  <Value extends readonly unknown[]>(
    value: NumericAssertionSubject<Value>,
    match: NumericComparisonMatch,
  ): RequireAssertionHandle<Value>;
  <S extends "turn" | "session" | "attempt">(
    value: AssertionSubject<ManagedToolCalls<S>>,
    match: ToolMatch,
  ): RequireAssertionHandle<ManagedToolCalls<S>>;
  <S extends "turn" | "session" | "attempt">(
    value: AssertionSubject<ManagedEventOccurrences<S>>,
    match: EventMatch,
  ): RequireAssertionHandle<ManagedEventOccurrences<S>>;
  <Value>(value: AssertionSubject<Value>, match: CollectionMatch<NoInfer<Value>>): RequireAssertionHandle<Value>;
  <Value>(
    value: AssertionSubject<Value>,
    match: ScoreMatch<NoInfer<Value>>,
    minimum: number,
  ): RequireAssertionHandle<number>;
  <U extends import("./quantity.ts").Unit>(
    value: import("./match.ts").NumericMaterial<U>,
    match: NumericComparisonMatch<NoInfer<U>>,
  ): RequireAssertionHandle<number>;
}

/** Single owner for the public check overload set, including Adapter-polymorphic factories. */
export interface AssertionCheck<Kind extends AssertionCheckKind, Context = unknown> {
  <T>(match: import("./context-match.ts").MaterialMatch<Context, T>): CheckedBooleanHandle<Kind, void>;
  <T>(match: import("./context-match.ts").ContextBooleanMatch<Context, T>): CheckedBooleanHandle<Kind, void>;
  <T>(match: import("./context-match.ts").ContextScoreMatch<Context, T>): CheckedMeasurementHandle<Kind>;
  (
    match:
      | import("./context-match.ts").MaterialMatch<Context, unknown>
      | import("./context-match.ts").ContextBooleanMatch<Context, unknown>
      | import("./context-match.ts").ContextScoreMatch<Context, unknown>,
  ): CheckedBooleanHandle<Kind, void> | CheckedMeasurementHandle<Kind>;
  (value: import("./match.ts").NumericMaterial, match: NumericComparisonMatch): CheckedBooleanHandle<Kind, number>;
  <Value, Refined extends Value>(
    value: AssertionSubject<Value>,
    match: BooleanMatch<NoInfer<Value>, Refined, "value">,
  ): CheckedBooleanHandle<Kind, Refined>;
  <Value>(
    value: AssertionSubject<Value>,
    match: import("./match.ts").Match<NoInfer<Value>, "value"> & { readonly kind: "boolean" },
  ): CheckedBooleanHandle<Kind, Value>;
  <Value extends readonly unknown[]>(
    value: NumericAssertionSubject<Value>,
    match: NumericComparisonMatch,
  ): CheckedBooleanHandle<Kind, Value>;
  <S extends "turn" | "session" | "attempt">(
    value: AssertionSubject<ManagedToolCalls<S>>,
    match: ToolMatch,
  ): CheckedBooleanHandle<Kind, ManagedToolCalls<S>>;
  <S extends "turn" | "session" | "attempt">(
    value: AssertionSubject<ManagedEventOccurrences<S>>,
    match: EventMatch,
  ): CheckedBooleanHandle<Kind, ManagedEventOccurrences<S>>;
  <Value>(value: AssertionSubject<Value>, match: CollectionMatch<NoInfer<Value>>): CheckedBooleanHandle<Kind, Value>;
  <Value>(value: AssertionSubject<Value>, match: ScoreMatch<NoInfer<Value>>): CheckedMeasurementHandle<Kind>;
  <U extends import("./quantity.ts").Unit>(
    value: import("./match.ts").NumericMaterial<U>,
    match: NumericComparisonMatch<NoInfer<U>>,
  ): CheckedBooleanHandle<Kind, number>;
}

export interface AssertionGroupContext {
  /**
   * Runs an ordinary author callback with one display-only group segment. The
   * callback remains inside the Attempt's outer Promise boundary; this facade
   * does not evaluate an Effect or create an independent runtime.
   */
  group<Value>(title: string, body: () => Value | PromiseLike<Value>): Promise<Awaited<Value>>;
}

/** Session-level options for `reviewer(t, options?)`. */
export interface JudgeAgentSessionOptions {
  /** Additional session-level instructions appended to the judge agent's system prompt without an extra chat turn. */
  readonly instructions?: string | undefined;
  /** Additional structured context passed as opening material to the judge agent. */
  readonly context?: import("../judge/image.ts").JudgeMaterial | undefined;
}

export interface PassAssertionsContext extends AssertionGroupContext {
  readonly evaluationKind: "pass";
  readonly check: AssertionCheck<"pass">;
}

/** Adds direct points, or a unit-interval measurement with an explicit fixed weight. */
export interface ScoreFunction {
  (points: number): DirectScoreAssertionHandle;
  (ratio: number | NumericMaterial, options: { readonly weight: number }): ScoreMeasurementAssertionHandle<false, true>;
}

export interface ScoreAssertionsContext extends AssertionGroupContext {
  readonly evaluationKind: "score";
  readonly check: AssertionCheck<"score">;
  readonly score: ScoreFunction;
}

export type AssertionsContext<Kind extends AssertionEvaluationKind> = Kind extends "pass"
  ? PassAssertionsContext
  : ScoreAssertionsContext;

export type BooleanAssertionHandle<
  Kind extends AssertionEvaluationKind,
  Refined,
  HasGate extends boolean = false,
  HasScore extends boolean = false,
> = Kind extends "pass"
  ? PassBooleanAssertionHandle<Refined, HasGate>
  : ScoreBooleanAssertionHandle<Refined, HasGate, HasScore>;

export type MeasurementAssertionHandle<
  Kind extends AssertionEvaluationKind,
  HasCondition extends boolean = false,
  HasScore extends boolean = false,
> = Kind extends "pass"
  ? PassMeasurementAssertionHandle<HasCondition>
  : ScoreMeasurementAssertionHandle<HasCondition, HasScore>;

export interface AssertionSealOptions {
  readonly execution: "completed" | "errored";
  readonly explicitlySkipped: boolean;
  /** @internal Normalize known sensitive text before retaining equality evidence. */
  readonly redactOperandText?: ((value: string) => string) | undefined;
  /**
   * The owning Attempt was interrupted before ordinary evaluation could
   * finish. Unsettled entries are sealed as producer-interrupted instead of
   * being silently omitted or evaluated on a detached runtime.
   */
  readonly interrupted: boolean;
}

/** Sealing has no expected authoring failure after registration-time validation. */
export type AssertionSealError = never;

/** The sealed evaluation is a domain result, not a durable Record payload. */
export interface SealedAssertionEvaluationEntry {
  readonly required: boolean;
  readonly result: AssertionResult;
}

export interface SealedAssertionEvaluation {
  readonly execution: "completed" | "errored";
  readonly explicitlySkipped: boolean;
  readonly assertions: readonly SealedAssertionEvaluationEntry[];
}

/**
 * One immutable result feeds the Verdict/Score fold and the private durable
 * producer adapter. No RecordAttachment writer type crosses this boundary.
 */
export interface SealedAssertionsRuntime {
  readonly entries: readonly SealedAssertionEntry[];
  readonly evaluation: SealedAssertionEvaluation;
}

/** The runtime Verdict is independent of the durable Verdict attachment codec. */
export interface AssertionVerdict {
  readonly state: import("../shared/types.ts").Verdict;
}

export type AssertionScoreIncompleteReason =
  | "execution-errored"
  | "source-unavailable"
  | "evaluation-errored"
  | "not-applicable";

/** The runtime Score is independent of the durable Score attachment codec. */
export type AssertionScore =
  | {
      readonly state: "complete";
      readonly earned: number;
      readonly rawEarned?: number;
      readonly zeroedByGate?: boolean;
    }
  | {
      readonly state: "partial";
      readonly earned: number;
      readonly reasons: readonly AssertionScoreIncompleteReason[];
    }
  | {
      readonly state: "unavailable";
      readonly reasons: readonly AssertionScoreIncompleteReason[];
    };

/**
 * The attempt-owned frozen result is handed from Runner to the Evaluation
 * Record adapter. The adapter alone adds attachment schemas and writes.
 */
export interface SealedAttemptAssertions {
  readonly entries: readonly SealedAssertionEntry[];
  readonly evaluation: SealedAssertionEvaluation;
  readonly workspaceDiff: AgentWorkspaceDiff | undefined;
  readonly verdict: AssertionVerdict;
  readonly score: AssertionScore | undefined;
}

export interface AssertionsRuntime<Kind extends AssertionEvaluationKind> {
  readonly evaluationKind: Kind;
  readonly t: AssertionsContext<Kind>;
  /** @internal Reject before an adapter reads or snapshots author material. */
  assertAuthoringOpen(): void;
  /** Attempt-owned synchronous admission close; sealing still happens once through `seal`. */
  closeAuthoring(reason: "attempt-sealing" | "attempt-interrupted"): void;
  registerBoolean<Refined>(definition: BooleanAssertionRegistration<Refined>): BooleanAssertionHandle<Kind, Refined>;
  registerMeasurement(definition: MeasurementAssertionRegistration): MeasurementAssertionHandle<Kind>;
  seal(options?: AssertionSealOptions): Effect.Effect<SealedAssertionsRuntime, AssertionSealError, never>;
}
