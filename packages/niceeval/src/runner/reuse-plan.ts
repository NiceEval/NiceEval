// @concord-file
// @concord-implements docs/feature/experiments/architecture/cache.md
// @concord-implements docs/feature/experiments/use-case/cache-explicit-rerun.md
// @concord-implements docs/feature/experiments/use-case/rerun-all.md

import type { IdentityManifestEntry } from "../record/family/identity-manifests/schema.ts";
import type { AttemptIdentity, IdentityOwner } from "./identity-ownership.ts";
import type { IdentityExplanation, RecordedIdentityInputs } from "./manifest.ts";
import { isJudgeEntry } from "./regrade/stored-grading.ts";
import { compareRecordedIdentity, type IdentityComparison } from "./identity-comparison.ts";
import { readRecordedIdentityInputs } from "./identity-explanation-read.ts";
import { Effect, Result, Schema } from "effect";
import { RecordIntegrityFailure } from "../record/reader/errors.ts";
import { SqliteRecordError } from "../record/sqlite/errors.ts";
import {
  detachPlanningReference,
  selectPlanningSources,
  type PlanningExactReference,
} from "../record/host/sqlite-host.ts";
import { RunIdSchema, ExperimentIdSchema, UtcMillisSchema } from "../record/codec/identifiers.ts";
import { RecordSlotIdentitySchema } from "../record/codec/core.ts";
import type { ReadableRunResource } from "../run/storage/types.ts";
import { foldRecordedAttemptScore } from "../eval/record/score.ts";
import { archivedDuration, readArchivedResult, type ArchivedResult } from "./archived-result.ts";
import type { ModuleReuseEligibility } from "./module-graph.ts";

import type { RecordIssue } from "../record/errors/record-errors.ts";
import { nonEmptyRecordIssues, recordIssue } from "../record/errors/record-errors.ts";
import type { AssertionsAttachment } from "../record/family/assertions/definition.ts";
import { NiceEvalRecordAttachments } from "../record/family/catalog.ts";
import {
  readAttemptExecutionDuration,
  type DurationLimit,
  type AttemptExecutionTimingFacts,
} from "../eval/record/eligibility.ts";
import {
  COMPARISON_SOURCE_STATES,
  type ComparisonAttachment,
  type ComparisonResult,
  type RecordedAttemptClaim,
} from "../eval/record/membership-provenance.ts";
import { foldRecordedAttemptVerdict, type VerdictState } from "../eval/record/verdict.ts";
import type { RecordedAttemptFoldInput } from "../eval/record/sealed-assertion.ts";
import type {
  RecordReadSession,
  ReadableAttempt,
  ReadableRun,
  SelectedAttemptRef,
  SelectedRunRef,
} from "../record/host/types.ts";
import type { RecordCoreRead, RecordAttachmentRead } from "../record/model/read-state.ts";
import {
  compareCanonicalIdentity,
  isPortableSegment,
  isSha256Digest,
  isUtcMillis,
  type ExecutionIdentityDigest,
  type RunId,
  type SlotId,
  type UtcMillis,
} from "../record/model/identifiers.ts";
import type {
  AttemptDocument,
  GradingDocument,
  MemberDocument,
  RunDocument,
  RecordSlotIdentity,
} from "../record/model/core.ts";
import type { RecordReaderReadError } from "../record/reader/errors.ts";
import type { EvaluationKind } from "./types.ts";

export const PROJECT_TARGET_POLICY_NAME = "project-target" as const;
export const PROJECT_TARGET_POLICY_VERSION = 2 as const;
export const PROJECT_TARGET_INVOCATION_ID_MAXIMUM_LENGTH = 255 as const;
export const PROJECT_TARGET_RECORD_IDENTITY_MAXIMUM_LENGTH = 4096 as const;

export interface ExecutionPolicyIdentity {
  readonly name: typeof PROJECT_TARGET_POLICY_NAME;
  readonly version: typeof PROJECT_TARGET_POLICY_VERSION;
}

export const projectTargetPolicyIdentity: ExecutionPolicyIdentity = Object.freeze({
  name: PROJECT_TARGET_POLICY_NAME,
  version: PROJECT_TARGET_POLICY_VERSION,
});

/** Current planner input, kept in memory rather than persisted as an Attachment. */
export interface ExecutionIdentity {
  readonly domain: string;
  readonly value: string;
}

export interface ExecutionDurationLimit {
  readonly domain: string;
  readonly milliseconds: number;
}

/**
 * Reuse compares current execution identity with the immutable Core Slot,
 * folds Core outcome with Assertions, and reads duration from Runner Activity
 * receipts. None of these facts is a separate eligibility/verdict family.
 */
export const EXECUTION_COMPARISON_SOURCE_STATES = COMPARISON_SOURCE_STATES;
export type ExecutionComparisonAttachment = ComparisonAttachment;
export type ExecutionComparisonSourceState = (typeof EXECUTION_COMPARISON_SOURCE_STATES)[number];
export type ExecutionComparisonResult = ComparisonResult;
export type ExecutionRecordedClaim = RecordedAttemptClaim;

export interface ExecutionComparison {
  readonly explanation: IdentityExplanation | undefined;
  readonly attachment: ExecutionComparisonAttachment;
  readonly recordedClaim: ExecutionRecordedClaim;
  readonly sourceState: ExecutionComparisonSourceState;
  readonly result: ExecutionComparisonResult;
  readonly reason: string;
}

type PlanningIssue =
  | RecordIssue
  | {
      readonly code: "dynamic-module-unresolved";
      readonly path: readonly string[];
      readonly file: string;
      readonly line: number;
      readonly column: number;
    };

export type ExecutionGapReason =
  | "no-source-run"
  | "source-slot-missing"
  | "source-member-missing"
  | "source-core-invalid"
  | "source-attachment-unavailable"
  | "source-attachment-unsupported"
  | "source-attachment-invalid"
  | "reuse-contract-mismatch"
  | "identity-mismatch"
  | "grading-identity-mismatch"
  | "duration-domain-mismatch"
  | "timeout-exceeded"
  | "attempt-outcome-ineligible"
  | "adoption-unproven"
  | "verdict-ineligible"
  | "score-incomplete"
  | "dynamic-module-unresolved"
  | "adapter-behavior-revision-required"
  | "stateful-input"
  | "rerun-requested"
  | "regrade-requested"
  | "sandbox-retention-requested";

/** The execution of a gap still applies, so its grading may be made again instead of running the Agent. */
export interface RegradeBasis {
  /** What changed in the grading identity; undefined when nothing did and the recorded grading is incomplete. */
  readonly explanation: IdentityExplanation | undefined;
  readonly verdict: AssertionsVerdict;
}

export type ExecutionGapScope = "slot" | "experiment" | "target";

/** Origin identity is read from the immutable Attempt, never reconstructed. */
export interface ExecutionSourceOrigin {
  readonly runId: RunId;
  readonly slotId: SlotId;
}

/** The selected Run boundary may itself be a reference Run. */
export interface ExecutionSourceBarrier {
  readonly runId: RunId;
  readonly startedAt: UtcMillis;
}

export interface ExecutionReuseEffectiveOptions {
  readonly rerun: "none" | "failed" | "all";
  readonly regrade: RegradePolicy;
  readonly keepSandbox: boolean;
  readonly reuseContract: ExecutionIdentity;
}

export interface ExecutionTarget {
  readonly invocationId: string;
  readonly runs: readonly TargetRun[];
}

export interface TargetRun {
  readonly runId: RunId;
  readonly experimentId: string;
  readonly startedAt: UtcMillis;
  readonly slots: readonly TargetSlot[];
}

/**
 * `slotId` and `executionIdentityDigest` are deterministic current planning
 * facts. A carried Member can therefore point at the exact immutable origin
 * Attempt without an out-of-band provenance Attachment.
 */
export interface TargetSlot {
  readonly identityManifest: IdentityManifestEntry | undefined;
  /** Digests of the two identities. `executionIdentityDigest` also covers the position and the timeout. */
  readonly identity: AttemptIdentity;
  readonly renamedExecution: (experimentId: string) => string | undefined;
  readonly runId: RunId;
  readonly slotId: SlotId;
  readonly experimentId: string;
  readonly evalId: string;
  readonly attempt: number;
  readonly evaluationKind: EvaluationKind;
  readonly executionIdentityDigest: ExecutionIdentityDigest;
  readonly timeout: ExecutionDurationLimit | undefined;
  /** Current-only eligibility facts never enter execution identity material. */
  readonly reuseEligibility:
    | ModuleReuseEligibility
    | { readonly kind: "adapter-behavior-revision-required" | "stateful-input" };
}

/** Logical current input; evaluating it never allocates durable identities. */
export type CurrentTargetSlot = Omit<TargetSlot, "runId" | "slotId">;

export interface CurrentAssessmentRun<Ref> {
  readonly createdRevision: number | undefined;
  readonly lifecycle:
    | {
        readonly state: ReadableRunResource["state"] | "deleted";
        readonly slots: ReadableRunResource["slots"];
      }
    | undefined;
  readonly document: Pick<RunDocument, "runId" | "experimentId" | "startedAt" | "expectedSlots"> & {
    readonly context: RunDocument["context"] | undefined;
  };
  readonly members: readonly {
    readonly document: MemberDocument;
    readonly bindingRevision: number | undefined;
    readonly attempt: Ref | undefined;
  }[];
}

export interface CurrentAssessmentSource {
  readonly attemptId: AttemptDocument["attemptId"];
  readonly origin: ExecutionSourceOrigin;
  readonly sourceBarrier: ExecutionSourceBarrier;
}

export type CurrentSlotAssessment<Target extends CurrentTargetSlot, Source extends CurrentAssessmentSource> = Target &
  (
    | {
        readonly state: "reuse";
        readonly adoption: "carried";
        readonly source: Source;
        readonly comparisons: readonly ExecutionComparison[];
      }
    | {
        readonly state: "gap";
        readonly reason: ExecutionGapReason;
        readonly scope: ExecutionGapScope;
        readonly issues: readonly PlanningIssue[];
        readonly sourceBarrier: ExecutionSourceBarrier | undefined;
        readonly candidate: Source | undefined;
        readonly regrade: RegradeBasis | undefined;
        readonly comparisons: readonly ExecutionComparison[];
      }
  );

export interface CurrentAssessmentAttempt {
  readonly document: AttemptDocument;
  readonly grading: { readonly document: GradingDocument };
}

/** Both consumers retain every expected lifecycle position at one cutoff. */
export function mergeCurrentAssessmentRuns<Ref>(
  runs: readonly CurrentAssessmentRun<Ref>[],
  resources: readonly ReadableRunResource[],
): Effect.Effect<readonly CurrentAssessmentRun<Ref>[], RecordIntegrityFailure> {
  return Effect.map(
    Effect.forEach(
      resources,
      (resource) => {
        const published = runs.find((run) => run.document.runId === resource.runId);
        const lifecycle = { state: resource.state, slots: resource.slots };
        if (published !== undefined)
          return Effect.succeed({ ...published, createdRevision: resource.createdRevision, lifecycle });
        return Schema.decodeUnknownEffect(
          Schema.Struct({
            runId: RunIdSchema,
            experimentId: ExperimentIdSchema,
            startedAt: UtcMillisSchema,
            expectedSlots: Schema.Array(RecordSlotIdentitySchema),
          }),
        )({
          runId: resource.runId,
          experimentId: resource.experimentId,
          startedAt: Date.parse(resource.startedAt),
          expectedSlots: resource.slots.map(({ publication: _publication, ...slot }) => slot),
        }).pipe(
          Effect.map(
            (document): CurrentAssessmentRun<Ref> => ({
              createdRevision: resource.createdRevision,
              lifecycle,
              document: { ...document, context: undefined },
              members: [],
            }),
          ),
          Effect.mapError(
            () =>
              new RecordIntegrityFailure({
                code: "record-integrity-failure",
                runId: resource.runId,
                reason: "core-invalid",
              }),
          ),
        );
      },
      { concurrency: 1 },
    ),
    (lifecycle) => [
      ...lifecycle,
      ...runs.filter((run) => !resources.some((resource) => resource.runId === run.document.runId)),
    ],
  );
}

export type AssertionsVerdict = VerdictState;

/** Read references are consumed during planning; binding uses the detached proof. */
export interface ExecutionReusePlanSource {
  readonly reference: PlanningExactReference;
  readonly attemptId: SelectedAttemptRef["attemptId"];
  readonly attempt: SelectedAttemptRef;
  readonly origin: ExecutionSourceOrigin;
  readonly originRun: SelectedRunRef;
  readonly sourceBarrier: ExecutionSourceBarrier;
  readonly evaluationKind: EvaluationKind;
}

export interface ProjectTargetPolicy {
  readonly identity: ExecutionPolicyIdentity;
  readonly reuseContract: ExecutionIdentity;
  readonly rerun: "none" | "failed" | "all";
  readonly regrade: RegradePolicy;
  readonly keepSandbox: boolean;
}

/** `auto` also runs positions, `only` never does, and `all` never does and asks every Judge again. */
export type RegradePolicy = "auto" | "only" | "all";

export interface ExecutionReusePlanSlotBase extends TargetSlot {
  readonly comparisons: readonly ExecutionComparison[];
}

export interface ReusePlanSlot extends ExecutionReusePlanSlotBase {
  readonly state: "reuse";
  readonly adoption: "carried";
  readonly source: ExecutionReusePlanSource;
}

export interface ExecutionGapSlot extends ExecutionReusePlanSlotBase {
  readonly state: "gap";
  readonly reason: ExecutionGapReason;
  readonly scope: ExecutionGapScope;
  readonly issues: readonly PlanningIssue[];
  readonly sourceBarrier: ExecutionSourceBarrier | undefined;
  readonly candidate: ExecutionReusePlanSource | undefined;
  readonly regrade: RegradeBasis | undefined;
}

export type ExecutionReusePlanSlot = ReusePlanSlot | ExecutionGapSlot;

export interface ExecutionReusePlan {
  readonly target: ExecutionTarget;
  readonly policy: ExecutionPolicyIdentity;
  readonly effectiveOptions: ExecutionReuseEffectiveOptions;
  readonly slots: readonly ExecutionReusePlanSlot[];
  readonly reuse: readonly ReusePlanSlot[];
  readonly gaps: readonly ExecutionGapSlot[];
}

export interface ProjectTargetReusePlanInput {
  readonly reader: RecordReadSession;
  readonly target: ExecutionTarget;
  readonly policy: ProjectTargetPolicy;
}

export type ProjectTargetReusePlanInvalidReason =
  | "invocation-id-invalid"
  | "target-run-invalid"
  | "target-run-duplicate"
  | "target-slot-invalid"
  | "target-slot-duplicate"
  | "target-slot-run-mismatch"
  | "target-slot-experiment-mismatch"
  | "target-slot-ordinal-duplicate"
  | "policy-unsupported"
  | "policy-input-invalid";

export interface ProjectTargetReusePlanInvalid {
  readonly code: "project-target-reuse-plan-invalid";
  readonly reason: ProjectTargetReusePlanInvalidReason;
}

/**
 * Fold the terminal Verdict from the source Attempt's immutable Core outcome
 * and its fixed Assertions facts. This is a projection, not a second durable
 * Verdict family.
 */
export function recordedAttemptVerdict(input: RecordedAttemptFoldInput): AssertionsVerdict {
  return foldRecordedAttemptVerdict(input);
}

/** Input validation is pure; it never invents a target Slot or repairs an identity. */
export function validateProjectTargetReusePlanInput(input: {
  readonly target: ExecutionTarget;
  readonly policy: ProjectTargetPolicy;
}): ProjectTargetReusePlanInvalid | undefined {
  const unknownInput: unknown = input;
  if (typeof unknownInput !== "object" || unknownInput === null) {
    return invalidPlan("target-run-invalid");
  }
  const envelope = unknownInput as { readonly target?: unknown; readonly policy?: unknown };
  if (typeof envelope.target !== "object" || envelope.target === null) {
    return invalidPlan("target-run-invalid");
  }
  const target = envelope.target as { readonly invocationId?: unknown; readonly runs?: unknown };
  if (
    typeof target.invocationId !== "string" ||
    !isBoundedNonEmptyText(target.invocationId, PROJECT_TARGET_INVOCATION_ID_MAXIMUM_LENGTH) ||
    !Array.isArray(target.runs)
  ) {
    return invalidPlan("invocation-id-invalid");
  }
  if (typeof envelope.policy !== "object" || envelope.policy === null) {
    return invalidPlan("policy-input-invalid");
  }
  const policy = envelope.policy as {
    readonly identity?: unknown;
    readonly reuseContract?: unknown;
    readonly rerun?: unknown;
    readonly regrade?: unknown;
    readonly keepSandbox?: unknown;
  };
  if (
    typeof policy.identity !== "object" ||
    policy.identity === null ||
    (policy.identity as { readonly name?: unknown }).name !== PROJECT_TARGET_POLICY_NAME ||
    (policy.identity as { readonly version?: unknown }).version !== PROJECT_TARGET_POLICY_VERSION
  ) {
    return invalidPlan("policy-unsupported");
  }
  if (
    !isExecutionIdentity(policy.reuseContract) ||
    !isRerunOption(policy.rerun) ||
    !["auto", "only", "all"].includes(policy.regrade as string) ||
    typeof policy.keepSandbox !== "boolean"
  ) {
    return invalidPlan("policy-input-invalid");
  }

  const runIds = new Set<string>();
  const slotIds = new Set<string>();
  const ordinals = new Set<string>();
  for (const run of target.runs) {
    if (!isTargetRun(run)) return invalidPlan("target-run-invalid");
    if (runIds.has(run.runId)) return invalidPlan("target-run-duplicate");
    runIds.add(run.runId);
    for (const slot of run.slots) {
      if (!isTargetSlot(slot)) return invalidPlan("target-slot-invalid");
      if (slot.runId !== run.runId) return invalidPlan("target-slot-run-mismatch");
      if (slot.experimentId !== run.experimentId) {
        return invalidPlan("target-slot-experiment-mismatch");
      }
      if (slotIds.has(slot.slotId)) return invalidPlan("target-slot-duplicate");
      slotIds.add(slot.slotId);
      const ordinal = sourceKey(slot.experimentId, slot.evalId, String(slot.attempt));
      if (ordinals.has(ordinal)) return invalidPlan("target-slot-ordinal-duplicate");
      ordinals.add(ordinal);
    }
  }
  return undefined;
}

/**
 * Plans only from Record Host selection references. It neither reconstructs
 * attempt handles from strings nor reads private Record paths.
 */
// @concord-code
// @concord-implements docs/feature/experiments/architecture/cache.md
export function planProjectTargetReuse(
  input: ProjectTargetReusePlanInput,
): Effect.Effect<ExecutionReusePlan, ProjectTargetReusePlanInvalid | RecordReaderReadError> {
  return Effect.suspend<ExecutionReusePlan, ProjectTargetReusePlanInvalid | RecordReaderReadError, never>(() => {
    const invalid = validateProjectTargetReusePlanInput(input);
    if (invalid !== undefined) return Effect.fail(invalid);

    return Effect.gen(function* () {
      const selected = yield* selectPlanningSources(
        input.reader,
        flattenTargetSlots(input.target).map((slot) => ({
          experimentId: slot.experimentId,
          evalId: slot.evalId,
          attemptOrdinal: slot.attempt,
          excludeRunId: slot.runId,
        })),
      );
      const { selection } = selected;
      const readable = yield* Effect.forEach(selection.runRefs, (ref) => input.reader.readRun(ref), { concurrency: 1 });
      const publishedRuns: ReadableRun[] = [];
      const coreIssues: RecordIssue[] = [];
      for (const read of readable) {
        if (read.state === "available") publishedRuns.push(read.value);
        else if (read.state === "core-invalid") coreIssues.push(...read.issues);
      }
      const merged = yield* mergeCurrentAssessmentRuns(
        publishedRuns.map((run) => ({ ...run, lifecycle: undefined })),
        selected.resources,
      );
      const runs = merged.map((run) =>
        selected.members.has(run.document.runId) ? { ...run, members: selected.members.get(run.document.runId)! } : run,
      );
      const byRunId = new Map(publishedRuns.map((run) => [run.document.runId, run] as const));
      const slots: ExecutionReusePlanSlot[] = [];
      for (const target of flattenTargetSlots(input.target)) {
        const sourceProblems = selection.problems.filter(
          (problem) => selected.experimentByRun.get(problem.runId) === target.experimentId,
        );
        const scopedIssues = [
          ...(selected.issuesByExperiment.get(target.experimentId) ?? []),
          ...sourceProblems.map((problem) =>
            recordIssue("record-schema-invalid", ["run", problem.runId, problem.code]),
          ),
        ];
        slots.push(
          yield* planTargetSlot({
            reader: input.reader,
            target,
            policy: input.policy,
            runs,
            byRunId,
            selectionHasProblem: scopedIssues.length > 0 || coreIssues.length > 0,
            selectionProblemScope: coreIssues.length > 0 ? "target" : "experiment",
            coreIssues: [...coreIssues, ...scopedIssues],
          }),
        );
      }
      const reuse = slots.filter((slot): slot is ReusePlanSlot => slot.state === "reuse");
      const gaps = slots.filter((slot): slot is ExecutionGapSlot => slot.state === "gap");
      return {
        target: input.target,
        policy: projectTargetPolicyIdentity,
        effectiveOptions: effectiveOptions(input.policy),
        slots,
        reuse,
        gaps,
      };
    });
  });
}

/** Empty or not-yet-created Record roots produce no source capability. */
export function planProjectTargetReuseWithoutSources(input: {
  readonly target: ExecutionTarget;
  readonly policy: ProjectTargetPolicy;
}): Effect.Effect<ExecutionReusePlan, ProjectTargetReusePlanInvalid> {
  return Effect.suspend(() => {
    const invalid = validateProjectTargetReusePlanInput(input);
    if (invalid !== undefined) return Effect.fail(invalid);
    const gaps = flattenTargetSlots(input.target).map((target) =>
      gapSlot(target, {
        reason: target.reuseEligibility.kind === "eligible" ? "no-source-run" : target.reuseEligibility.kind,
        scope: "slot",
        issues: [],
        comparisons: [],

        sourceBarrier: undefined,
        candidate: undefined,
      }),
    );
    return Effect.succeed({
      target: input.target,
      policy: projectTargetPolicyIdentity,
      effectiveOptions: effectiveOptions(input.policy),
      slots: gaps,
      reuse: [],
      gaps,
    });
  });
}

export const ProjectTargetReusePlanner = Object.freeze({ plan: planProjectTargetReuse });

function planTargetSlot(input: {
  readonly reader: RecordReadSession;
  readonly target: TargetSlot;
  readonly policy: ProjectTargetPolicy;
  readonly runs: readonly CurrentAssessmentRun<SelectedAttemptRef>[];
  readonly byRunId: ReadonlyMap<RunId, ReadableRun>;
  readonly selectionHasProblem: boolean;
  readonly selectionProblemScope: ExecutionGapScope | undefined;
  readonly coreIssues: readonly RecordIssue[];
}): Effect.Effect<ExecutionReusePlanSlot, RecordReaderReadError> {
  return assessCurrentTargetSlot({
    ...input,
    byRunId: new Map(input.runs.map((run) => [run.document.runId, run])),
    readAttempt: (ref) =>
      input.reader.readAttempt(ref).pipe(
        Effect.catch((error) =>
          error instanceof RecordIntegrityFailure ||
          (error instanceof SqliteRecordError &&
            ["record-database-invalid", "record-content-invalid", "record-seal-incomplete"].includes(error.code))
            ? Effect.succeed({
                state: "core-invalid" as const,
                issues: nonEmptyRecordIssues([
                  recordIssue("record-schema-invalid", [
                    "attempt",
                    String(ref.attemptId),
                    error.code,
                    ...(error instanceof RecordIntegrityFailure ? [error.reason] : []),
                  ]),
                ])!,
              })
            : Effect.fail(error),
        ),
      ),
    readArchivedResult: (attempt) => readArchivedResult(input.reader, attempt),
    readAssertions: (attempt) =>
      planningAttachment(input.reader.read(attempt.grading.owner, NiceEvalRecordAttachments.assertions), "assertions"),
    readActivities: (attempt) =>
      planningAttachment(
        input.reader.read(attempt.owner, NiceEvalRecordAttachments.runnerActivities.attempt),
        "runner-activities",
      ),
    readIdentityInputs: (runId) => {
      const run = input.byRunId.get(runId);
      // A Run without a sealed Core has no attachment owner to read from.
      return run === undefined
        ? Effect.succeed({ manifest: undefined, context: undefined, sourceHashes: undefined })
        : readRecordedIdentityInputs({ reader: input.reader, run, evalId: input.target.evalId });
    },
    sourceFor: (attempt, sourceBarrier) => {
      return candidateFor({
        reader: input.reader,
        target: input.target,
        sourceBarrier,
        attempt,
        byRunId: input.byRunId,
      })!.source;
    },
  });
}

function planningAttachment<Value>(
  read: Effect.Effect<RecordAttachmentRead<Value>, RecordReaderReadError>,
  family: string,
): Effect.Effect<RecordAttachmentRead<Value>, RecordReaderReadError> {
  return read.pipe(
    Effect.catch((error) =>
      error instanceof SqliteRecordError &&
      ["record-database-invalid", "record-content-invalid", "record-seal-incomplete"].includes(error.code)
        ? Effect.succeed({
            state: "invalid" as const,
            issues: nonEmptyRecordIssues([recordIssue("record-schema-invalid", [family, error.code])])!,
          })
        : Effect.fail(error),
    ),
  );
}

/** Both read-only current results and execution planning use this assessment. */
export interface CurrentAssessmentInput<
  Ref,
  Attempt extends CurrentAssessmentAttempt,
  Source extends CurrentAssessmentSource,
  Target extends CurrentTargetSlot,
  Error,
> {
  readonly target: Target;
  readonly policy: ProjectTargetPolicy;
  readonly runs: readonly CurrentAssessmentRun<Ref>[];
  readonly byRunId: ReadonlyMap<RunId, CurrentAssessmentRun<Ref>>;
  readonly selectionHasProblem: boolean;
  readonly selectionProblemScope: ExecutionGapScope | undefined;
  readonly coreIssues: readonly RecordIssue[];
  readonly readIdentityInputs: (runId: RunId, evalId: string) => Effect.Effect<RecordedIdentityInputs, Error>;
  readonly readAttempt: (ref: Ref) => Effect.Effect<RecordCoreRead<Attempt>, Error>;
  /** The sealed conclusion of an Attempt that was loaded from an archive, which has no Assertions or Activities. */
  readonly readArchivedResult: (attempt: Attempt) => Effect.Effect<ArchivedResult | undefined, Error>;
  readonly readAssertions: (attempt: Attempt) => Effect.Effect<RecordAttachmentRead<AssertionsAttachment>, Error>;
  readonly readActivities: (
    attempt: Attempt,
  ) => Effect.Effect<RecordAttachmentRead<AttemptExecutionTimingFacts>, Error>;
  readonly sourceFor: (attempt: Attempt, barrier: ExecutionSourceBarrier) => Source;
}

export function assessCurrentTargetSlot<
  Ref,
  Attempt extends CurrentAssessmentAttempt,
  Source extends CurrentAssessmentSource,
  Target extends CurrentTargetSlot,
  Error,
>(
  input: CurrentAssessmentInput<Ref, Attempt, Source, Target, Error>,
): Effect.Effect<CurrentSlotAssessment<Target, Source>, Error> {
  return Effect.gen(function* () {
    if (input.target.reuseEligibility.kind !== "eligible") {
      return gapSlot(input.target, {
        reason: input.target.reuseEligibility.kind,
        scope: "slot",
        issues: [],
        comparisons: [],

        sourceBarrier: undefined,
        candidate: undefined,
      });
    }
    if (input.selectionHasProblem) {
      return gapSlot(input.target, {
        reason: "source-core-invalid",
        scope: input.selectionProblemScope ?? "target",
        issues: input.coreIssues,
        comparisons: [],

        sourceBarrier: undefined,
        candidate: undefined,
      });
    }
    const sourceRun = latestSourceRun(input.runs, input.target);
    if (sourceRun === undefined) {
      return gapSlot(input.target, {
        reason: "no-source-run",
        scope: "slot",
        issues: [],
        comparisons: [],

        sourceBarrier: undefined,
        candidate: undefined,
      });
    }
    const sourceBarrier = {
      runId: sourceRun.document.runId,
      startedAt: sourceRun.document.startedAt,
    };
    const expected = sourceRun.document.expectedSlots.find(
      (slot) => slot.evalId === input.target.evalId && slot.attemptOrdinal === input.target.attempt,
    );
    if (expected === undefined) {
      return gapSlot(input.target, {
        reason: "source-slot-missing",
        scope: "slot",
        issues: [],
        sourceBarrier,
        comparisons: [],

        candidate: undefined,
      });
    }
    const member = sourceRun.members.find((candidate) => candidate.document.slotId === expected.slotId);
    if (member === undefined || member.attempt === undefined) {
      const publication = sourceRun.lifecycle?.slots.find((slot) => slot.slotId === expected.slotId)?.publication;
      return gapSlot(input.target, {
        reason: "source-member-missing",
        scope: "slot",
        issues: [],
        sourceBarrier,
        comparisons:
          publication?.state === "pending" || publication?.state === "absent"
            ? [
                comparison(
                  "core",
                  "attempt-outcome",
                  "unavailable",
                  "not-comparable",
                  publication.state === "pending" ? "pending" : publication.reason,
                ),
              ]
            : [],

        candidate: undefined,
      });
    }
    const readAttempt = yield* input.readAttempt(member.attempt);
    if (readAttempt.state !== "available") {
      return gapSlot(input.target, {
        reason: "source-core-invalid",
        scope: "slot",
        issues: issuesOf(readAttempt),
        sourceBarrier,
        comparisons: [],

        candidate: undefined,
      });
    }
    const document = readAttempt.value.document;
    const originRun = input.byRunId.get(document.originRunId);
    const originExpected = originRun?.document.expectedSlots.find((slot) => slot.slotId === document.slotId);
    if (
      originExpected === undefined ||
      document.evalId !== originExpected.evalId ||
      document.executionIdentityDigest !== originExpected.executionIdentityDigest
    ) {
      return gapSlot(input.target, {
        reason: "source-core-invalid",
        scope: "slot",
        issues: [],
        sourceBarrier,
        comparisons: [],

        candidate: undefined,
      });
    }
    const candidate = input.sourceFor(readAttempt.value, sourceBarrier);
    const grading = readAttempt.value.grading.document;
    const compareWith = (run: CurrentAssessmentRun<Ref>, slot: RecordSlotIdentity) =>
      compareRecordedIdentity({
        current: input.target,
        currentContext: sourceRun.document.context,
        recorded: {
          runId: run.document.runId,
          experimentId: run.document.experimentId,
          evalId: slot.evalId,
          attempt: slot.attemptOrdinal,
          context: run.document.context,
          executionIdentityDigest: slot.executionIdentityDigest,
          grading,
        },
        readInputs: (runId) => input.readIdentityInputs(runId, input.target.evalId),
      });
    const identityGap = (
      reason: ExecutionGapReason,
      compared: IdentityComparison,
      regrade: RegradeBasis | undefined = undefined,
    ) =>
      gapSlot(input.target, {
        reason,
        scope: "slot",
        issues: [],
        sourceBarrier,
        candidate,
        regrade,
        comparisons: identityComparisons(compared, reason === "grading-identity-mismatch" ? ["execution"] : []),
      });
    if (input.target.executionIdentityDigest !== expected.executionIdentityDigest)
      return identityGap("identity-mismatch", yield* compareWith(sourceRun, expected));
    const compared = yield* compareWith(originRun!, originExpected);
    /** An earlier `exp accept` or `exp rename` of this Attempt into the current target. */
    const accepted = (sameGrading: boolean): boolean =>
      member.bindingRevision !== undefined &&
      input.runs.some((run) => {
        if (run.document.experimentId !== input.target.experimentId) return false;
        const slot = run.document.expectedSlots.find(
          (slot) => slot.evalId === input.target.evalId && slot.attemptOrdinal === input.target.attempt,
        );
        if (slot === undefined || slot.executionIdentityDigest !== input.target.executionIdentityDigest) return false;
        const planned = run.lifecycle?.slots.find(({ slotId }) => slotId === slot.slotId)?.gradingIdentityDigest;
        if (sameGrading && planned !== input.target.identity.grading) return false;
        return run.members.some(
          ({ document: entry, bindingRevision }) =>
            entry.slotId === slot.slotId &&
            entry.action === "accepted" &&
            entry.attempt?.originRunId === candidate.origin.runId &&
            entry.attempt.attemptId === candidate.attemptId &&
            (!sameGrading || entry.grading?.gradingId === grading.gradingId) &&
            bindingRevision !== undefined &&
            bindingRevision <= member.bindingRevision!,
        );
      });
    if (compared.execution.kind !== "same") {
      const { explanation } = compared.execution;
      if (compared.execution.kind === "different" || !accepted(false))
        return identityGap(
          compared.execution.kind === "different" &&
            explanation.kind === "unexplained" &&
            explanation.diagnostic.code === "niceeval-identity-changed"
            ? "identity-mismatch"
            : "adoption-unproven",
          compared,
        );
    }
    const gradingApplies =
      compared.grading.kind === "same" || (compared.grading.kind === "source-only" && accepted(true));
    const identities = identityComparisons(compared, ["execution", "grading"]);
    const explainedIdentity = identities.filter(({ explanation }) => explanation !== undefined);
    const archived = yield* input.readArchivedResult(readAttempt.value);
    const assertions = archived === undefined ? yield* input.readAssertions(readAttempt.value) : undefined;
    if (assertions !== undefined && assertions.state !== "available") {
      const problem = attachmentProblem(assertions);
      return gapSlot(input.target, {
        reason: problem.reason,
        scope: "slot",
        issues: problem.issues,
        sourceBarrier,
        candidate,
        comparisons: [
          ...explainedIdentity,
          comparison("niceeval.assertions", "assertion-verdict", problem.state, "not-comparable", problem.reason),
        ],
      });
    }
    const skip = readAttempt.value.grading.document.skip;
    const recorded =
      assertions === undefined
        ? undefined
        : {
            outcome: document.outcome,
            skip,
            assertions: assertions.value,
            evaluationKind: input.target.evaluationKind,
          };
    const verdict = recorded === undefined ? archived!.grading.verdict : recordedAttemptVerdict(recorded);
    if (readAttempt.value.document.outcome !== "completed") {
      return gapSlot(input.target, {
        reason: "attempt-outcome-ineligible",
        scope: "slot",
        issues: [],
        sourceBarrier,
        candidate,
        comparisons: [
          ...explainedIdentity,
          comparison(
            "core",
            "attempt-outcome",
            "available",
            "ineligible",
            `attempt-${readAttempt.value.document.outcome}`,
          ),
          verdictComparison(verdict, "ineligible"),
        ],
      });
    }
    const readDuration = executionDuration(input, readAttempt.value, archived);
    const rerun = input.policy.rerun === "all" || (input.policy.rerun === "failed" && verdict === "failed");
    /** An execution that would be reused with another grading. The Attempt of an archive has nothing to grade again. */
    const regradeBasis = Effect.gen(function* () {
      if (archived !== undefined || input.policy.rerun === "all" || input.policy.keepSandbox) return undefined;
      if ((yield* readDuration).failure !== undefined) return undefined;
      const { grading: relation } = compared;
      return {
        explanation: gradingApplies || relation.kind === "same" ? undefined : relation.explanation,
        verdict,
      } satisfies RegradeBasis;
    });
    if (!gradingApplies) return identityGap("grading-identity-mismatch", compared, yield* regradeBasis);
    if (input.target.evaluationKind === "score" && verdict !== "skipped") {
      const score = recorded === undefined ? undefined : foldRecordedAttemptScore(recorded);
      const complete =
        score === undefined
          ? archived!.grading.score !== undefined
          : Result.isSuccess(score) && score.success.state === "complete";
      if (!complete)
        return gapSlot(input.target, {
          reason: "score-incomplete",
          scope: "slot",
          issues: [],
          sourceBarrier,
          candidate,
          regrade: yield* regradeBasis,
          comparisons: [
            ...explainedIdentity,
            comparison("niceeval.assertions", "assertion-verdict", "available", "ineligible", "score-incomplete"),
          ],
        });
    }
    if (verdict !== "passed" && verdict !== "failed" && verdict !== "scored") {
      return gapSlot(input.target, {
        reason: "verdict-ineligible",
        scope: "slot",
        issues: [],
        sourceBarrier,
        candidate,
        regrade: verdict === "skipped" ? undefined : yield* regradeBasis,
        comparisons: [...explainedIdentity, verdictComparison(verdict, "ineligible")],
      });
    }
    const duration = yield* readDuration;
    if (duration.failure !== undefined) {
      const { reason, issues, comparison: compared } = duration.failure;
      return gapSlot(input.target, {
        reason,
        scope: "slot",
        issues,
        sourceBarrier,
        candidate,
        comparisons: [...explainedIdentity, compared],
      });
    }
    if (rerun) {
      return gapSlot(input.target, {
        reason: "rerun-requested",
        scope: "slot",
        issues: [],
        sourceBarrier,
        candidate,
        comparisons: [...explainedIdentity, verdictComparison(verdict, "match"), duration.comparison],
      });
    }
    if (input.policy.keepSandbox) {
      return gapSlot(input.target, {
        reason: "sandbox-retention-requested",
        scope: "slot",
        issues: [],
        sourceBarrier,
        candidate,
        comparisons: [...explainedIdentity, verdictComparison(verdict, "match"), duration.comparison],
      });
    }
    if (input.policy.regrade === "all" && assertions?.value.entries.some(isJudgeEntry))
      return gapSlot(input.target, {
        reason: "regrade-requested",
        scope: "slot",
        issues: [],
        sourceBarrier,
        candidate,
        regrade: yield* regradeBasis,
        comparisons: [...explainedIdentity, verdictComparison(verdict, "match"), duration.comparison],
      });
    return {
      ...input.target,
      state: "reuse" as const,
      adoption: "carried" as const,
      source: candidate,
      comparisons: [
        ...identities,
        comparison("core", "attempt-outcome", "available", "match", "attempt-completed"),
        verdictComparison(verdict, "match"),
        duration.comparison,
      ],
    };
  });
}

/** Whether the recorded execution fits the current timeout. */
function executionDuration<Attempt extends CurrentAssessmentAttempt, Error>(
  input: {
    readonly target: CurrentTargetSlot;
    readonly readActivities: (
      attempt: Attempt,
    ) => Effect.Effect<RecordAttachmentRead<AttemptExecutionTimingFacts>, Error>;
  },
  attempt: Attempt,
  archived: ArchivedResult | undefined,
) {
  return Effect.gen(function* () {
    const activities = archived === undefined ? yield* input.readActivities(attempt) : undefined;
    const unavailable = (
      reason: ExecutionGapReason,
      issues: readonly RecordIssue[],
      state: ExecutionComparisonSourceState,
      detail: string,
    ) => ({
      comparison: undefined,
      failure: {
        reason,
        issues,
        comparison: comparison("niceeval.runner-activities", "execution-duration", state, "not-comparable", detail),
      },
    });
    if (activities !== undefined && activities.state !== "available") {
      const problem = attachmentProblem(activities);
      return unavailable(problem.reason, problem.issues, problem.state, problem.reason);
    }
    const read =
      activities === undefined ? archivedDuration(archived!) : readAttemptExecutionDuration(activities.value);
    if (read.state !== "available") return unavailable("source-attachment-unavailable", [], "unavailable", read.reason);
    const compared = durationComparison({ source: read.duration, target: input.target.timeout });
    return compared.failure === undefined
      ? { comparison: compared.comparison, failure: undefined }
      : {
          comparison: undefined,
          failure: { reason: compared.failure, issues: [] as readonly RecordIssue[], comparison: compared.comparison },
        };
  });
}

/** Without a result, a position that never started an Agent says nothing about the earlier execution. */
function hidesNothing(run: Pick<CurrentAssessmentRun<unknown>, "lifecycle">, slotId: string): boolean {
  const slot = run.lifecycle?.slots.find((candidate) => candidate.slotId === slotId);
  return slot?.runsAgent === false && slot.publication.state !== "published";
}

function latestSourceRun<Ref>(
  runs: readonly CurrentAssessmentRun<Ref>[],
  target: CurrentTargetSlot,
): CurrentAssessmentRun<Ref> | undefined {
  const candidates = runs.filter(
    (run) =>
      run.document.experimentId === target.experimentId &&
      run.lifecycle?.state !== "deleted" &&
      // Execution refreshes may see their own already-created pending Run.
      // Logical current targets have no Run identity and keep every barrier.
      (!("runId" in target) || run.document.runId !== target.runId) &&
      run.document.expectedSlots.some(
        (slot) =>
          slot.evalId === target.evalId && slot.attemptOrdinal === target.attempt && !hidesNothing(run, slot.slotId),
      ),
  );
  return candidates
    .sort((left, right) => {
      const a = left.createdRevision ?? 0,
        b = right.createdRevision ?? 0;
      return a - b || compareCanonicalIdentity(left.document.runId, right.document.runId);
    })
    .at(-1);
}

interface CandidateResolution {
  readonly source: ExecutionReusePlanSource;
  readonly originExpected: RecordSlotIdentity;
}

function candidateFor(input: {
  readonly reader: RecordReadSession;
  readonly target: TargetSlot;
  readonly sourceBarrier: ExecutionSourceBarrier;
  readonly attempt: ReadableAttempt;
  readonly byRunId: ReadonlyMap<RunId, ReadableRun>;
}): CandidateResolution | undefined {
  const document = input.attempt.document;
  const originRun = input.byRunId.get(document.originRunId);
  if (originRun === undefined) return undefined;
  const originExpected = originRun.document.expectedSlots.find((slot) => slot.slotId === document.slotId);
  if (
    originExpected === undefined ||
    document.evalId !== originExpected.evalId ||
    document.executionIdentityDigest !== originExpected.executionIdentityDigest
  ) {
    return undefined;
  }
  const reference = detachPlanningReference(input.reader, input.attempt.ref);
  if (reference === undefined) return undefined;
  return {
    source: {
      reference,
      attemptId: input.attempt.ref.attemptId,
      attempt: input.attempt.ref,
      origin: { runId: document.originRunId, slotId: document.slotId },
      originRun: originRun.ref,
      sourceBarrier: input.sourceBarrier,
      evaluationKind: input.target.evaluationKind,
    },
    originExpected,
  };
}

function issuesOf(read: RecordCoreRead<unknown>): readonly RecordIssue[] {
  return read.state === "core-invalid" ? read.issues : [];
}

function attachmentProblem(
  input:
    | { readonly state: "not-recorded" }
    | { readonly state: "unsupported"; readonly family: string }
    | { readonly state: "invalid"; readonly issues: readonly RecordIssue[] },
): {
  readonly reason: Extract<
    ExecutionGapReason,
    "source-attachment-unavailable" | "source-attachment-unsupported" | "source-attachment-invalid"
  >;
  readonly state: Exclude<ExecutionComparisonSourceState, "available">;
  readonly issues: readonly RecordIssue[];
} {
  switch (input.state) {
    case "not-recorded":
      return {
        reason: "source-attachment-unavailable" as const,
        state: "unavailable" as const,
        issues: [],
      };
    case "unsupported":
      return {
        reason: "source-attachment-unsupported" as const,
        state: "unsupported" as const,
        issues: [],
      };
    case "invalid":
      return {
        reason: "source-attachment-invalid" as const,
        state: "invalid" as const,
        issues: input.issues,
      };
  }
}

/** `adopted` lists the identities whose source changes an operator accepted as equivalent. */
function identityComparisons(
  compared: IdentityComparison,
  adopted: readonly IdentityOwner[],
): readonly ExecutionComparison[] {
  return (["execution", "grading"] as const).map((owner): ExecutionComparison => {
    const claim = `${owner}-identity` as const;
    const relation = compared[owner];
    if (relation.kind === "same") return comparison("core", claim, "available", "match", `${claim}-match`);
    if (relation.kind === "source-only" && adopted.includes(owner))
      return {
        ...comparison("core", claim, "available", "match", `${claim}-match`),
        explanation: { kind: "match", via: ["source-review/v1"] },
      };
    return {
      ...comparison(
        "core",
        claim,
        "available",
        "mismatch",
        owner === "execution" ? "identity-mismatch" : "grading-identity-mismatch",
      ),
      explanation: relation.explanation,
    };
  });
}

function verdictComparison(
  verdict: AssertionsVerdict,
  result: Extract<ExecutionComparisonResult, "match" | "ineligible">,
): ExecutionComparison {
  return comparison(
    "niceeval.assertions",
    "assertion-verdict",
    "available",
    result,
    verdict === "errored" ? "verdict-ineligible" : `verdict-${verdict}`,
  );
}

function durationComparison(input: {
  readonly source: DurationLimit;
  readonly target: ExecutionDurationLimit | undefined;
}): {
  readonly comparison: ExecutionComparison;
  readonly failure: "duration-domain-mismatch" | "timeout-exceeded" | undefined;
} {
  if (input.target === undefined) {
    return {
      comparison: comparison(
        "niceeval.runner-activities",
        "execution-duration",
        "available",
        "match",
        "timeout-unbounded",
      ),

      failure: undefined,
    };
  }
  if (input.source.domain !== input.target.domain) {
    return {
      comparison: comparison(
        "niceeval.runner-activities",
        "execution-duration",
        "available",
        "mismatch",
        "duration-domain-mismatch",
      ),
      failure: "duration-domain-mismatch",
    };
  }
  if (input.source.milliseconds > input.target.milliseconds) {
    return {
      comparison: comparison(
        "niceeval.runner-activities",
        "execution-duration",
        "available",
        "mismatch",
        "timeout-exceeded",
      ),
      failure: "timeout-exceeded",
    };
  }
  return {
    comparison: comparison(
      "niceeval.runner-activities",
      "execution-duration",
      "available",
      "match",
      "duration-within-timeout",
    ),

    failure: undefined,
  };
}

function comparison(
  attachment: ExecutionComparisonAttachment,
  recordedClaim: ExecutionRecordedClaim,
  sourceState: ExecutionComparisonSourceState,
  result: ExecutionComparisonResult,
  reason: string,
): ExecutionComparison {
  return { attachment, recordedClaim, sourceState, result, reason, explanation: undefined };
}

interface GapSlotInput<Source extends CurrentAssessmentSource> {
  readonly reason: ExecutionGapReason;
  readonly scope: ExecutionGapScope;
  readonly issues: readonly PlanningIssue[];
  readonly comparisons: readonly ExecutionComparison[];
  readonly sourceBarrier: ExecutionSourceBarrier | undefined;
  readonly candidate: Source | undefined;
  readonly regrade?: RegradeBasis | undefined;
}

function gapSlot<Target extends CurrentTargetSlot>(
  target: Target,
  input: GapSlotInput<never>,
): Extract<CurrentSlotAssessment<Target, never>, { readonly state: "gap" }>;
function gapSlot<Target extends CurrentTargetSlot, Source extends CurrentAssessmentSource>(
  target: Target,
  input: GapSlotInput<Source>,
): Extract<CurrentSlotAssessment<Target, Source>, { readonly state: "gap" }>;
function gapSlot<Target extends CurrentTargetSlot, Source extends CurrentAssessmentSource>(
  target: Target,
  input: GapSlotInput<Source>,
): Extract<CurrentSlotAssessment<Target, Source>, { readonly state: "gap" }> {
  const result: Extract<CurrentSlotAssessment<Target, Source>, { readonly state: "gap" }> = {
    ...target,
    state: "gap" as const,
    reason: input.reason,
    scope: input.scope,
    issues: [
      ...input.issues,
      ...(target.reuseEligibility.kind === "dynamic-module-unresolved" ? target.reuseEligibility.facts : []).map(
        (fact) => ({
          code: "dynamic-module-unresolved" as const,
          path: [fact.file, String(fact.line), String(fact.column)],
          ...fact,
        }),
      ),
    ],
    sourceBarrier: input.sourceBarrier,
    candidate: input.candidate,
    regrade: input.regrade,
    comparisons: input.comparisons,
  };
  return result;
}

function effectiveOptions(policy: ProjectTargetPolicy): ExecutionReuseEffectiveOptions {
  return {
    rerun: policy.rerun,
    regrade: policy.regrade,
    keepSandbox: policy.keepSandbox,
    reuseContract: {
      domain: policy.reuseContract.domain,
      value: policy.reuseContract.value,
    },
  };
}

function flattenTargetSlots(target: ExecutionTarget): readonly TargetSlot[] {
  return target.runs.flatMap((run) => run.slots);
}

function sourceKey(experimentId: string, evalId: string, ordinal?: string): string {
  return ordinal === undefined ? `${experimentId}\u0000${evalId}` : `${experimentId}\u0000${evalId}\u0000${ordinal}`;
}

function invalidPlan(reason: ProjectTargetReusePlanInvalidReason): ProjectTargetReusePlanInvalid {
  return { code: "project-target-reuse-plan-invalid", reason };
}

function isTargetRun(value: unknown): value is TargetRun {
  if (typeof value !== "object" || value === null) return false;
  const run = value as Partial<TargetRun>;
  return (
    typeof run.runId === "string" &&
    isPortableSegment(run.runId) &&
    typeof run.experimentId === "string" &&
    isBoundedRecordIdentity(run.experimentId) &&
    typeof run.startedAt === "number" &&
    isUtcMillis(run.startedAt) &&
    Array.isArray(run.slots)
  );
}

function isTargetSlot(value: unknown): value is TargetSlot {
  if (typeof value !== "object" || value === null) return false;
  const slot = value as Partial<TargetSlot>;
  return (
    typeof slot.runId === "string" &&
    isPortableSegment(slot.runId) &&
    typeof slot.slotId === "string" &&
    isPortableSegment(slot.slotId) &&
    typeof slot.experimentId === "string" &&
    isBoundedRecordIdentity(slot.experimentId) &&
    typeof slot.evalId === "string" &&
    isBoundedRecordIdentity(slot.evalId) &&
    typeof slot.attempt === "number" &&
    Number.isSafeInteger(slot.attempt) &&
    slot.attempt >= 0 &&
    (slot.evaluationKind === "pass" || slot.evaluationKind === "score") &&
    (slot.reuseEligibility?.kind === "eligible" ||
      slot.reuseEligibility?.kind === "stateful-input" ||
      slot.reuseEligibility?.kind === "adapter-behavior-revision-required" ||
      (slot.reuseEligibility?.kind === "dynamic-module-unresolved" && Array.isArray(slot.reuseEligibility.facts))) &&
    typeof slot.executionIdentityDigest === "string" &&
    isSha256Digest(slot.executionIdentityDigest) &&
    typeof slot.identity === "object" &&
    isSha256Digest(slot.identity.execution) &&
    isSha256Digest(slot.identity.grading) &&
    (slot.timeout === undefined || isExecutionDurationLimit(slot.timeout))
  );
}

function isBoundedNonEmptyText(value: string, maximumLength: number): boolean {
  return value.length > 0 && value.length <= maximumLength;
}

function isBoundedRecordIdentity(value: string): boolean {
  return isBoundedNonEmptyText(value, PROJECT_TARGET_RECORD_IDENTITY_MAXIMUM_LENGTH) && !value.includes("\u0000");
}

function isRerunOption(value: unknown): value is ProjectTargetPolicy["rerun"] {
  return value === "none" || value === "failed" || value === "all";
}

function isExecutionIdentity(value: unknown): value is ExecutionIdentity {
  if (typeof value !== "object" || value === null) return false;
  const identity = value as { readonly domain?: unknown; readonly value?: unknown };
  return (
    typeof identity.domain === "string" &&
    isBoundedRecordIdentity(identity.domain) &&
    typeof identity.value === "string" &&
    isBoundedRecordIdentity(identity.value)
  );
}

function isExecutionDurationLimit(value: unknown): value is ExecutionDurationLimit {
  if (typeof value !== "object" || value === null) return false;
  const duration = value as { readonly domain?: unknown; readonly milliseconds?: unknown };
  return (
    typeof duration.domain === "string" &&
    isBoundedRecordIdentity(duration.domain) &&
    typeof duration.milliseconds === "number" &&
    Number.isFinite(duration.milliseconds) &&
    duration.milliseconds >= 0
  );
}
