// @concord-file
// @concord-implements docs/feature/experiments/architecture/cache.md
// @concord-implements docs/feature/experiments/library/README.md

import { getExperimentExecutionSource } from "./experiment-modules.ts";
import { archivedDuration, readArchivedResult } from "./archived-result.ts";
import { readIdentityExplanation, readIdentityManifests } from "./identity-explanation-read.ts";
import { formatIdentityExplanation } from "./feedback/identity-explanation.ts";
import { moduleReuseEligibility } from "./module-graph.ts";
import { executionDigestForManifestOrigin, isSourceOnlyChange, type IdentityExplanation } from "./manifest.ts";
import type { ExecutionComparison } from "./reuse-plan.ts";
import { identityManifestEntry } from "./identity-manifests.ts";
import type { IdentityManifestEntry, IdentityManifestsAttachment } from "../record/family/identity-manifests/schema.ts";
import { foldRecordedAttemptScore } from "../eval/record/score.ts";
import { hasProvenNoExperimentHooks } from "./rename-identity.ts";
import { experimentHooksForRun } from "./record/context.ts";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Data, Effect, Result, Schema } from "effect";
import { normalizeExternalCause, type ExternalCause } from "../shared/external-cause.ts";
import { adapterIdentity } from "../adapter.ts";
import { modelRolesToWire } from "../model-roles.ts";

import { encodeAttemptLocator, parseAttemptLocator, type AttemptLocator } from "../attempt-locator.ts";
import { resolveAttemptLocator } from "../attempt-locator-resolution.ts";
import {
  EXECUTION_DURATION_DOMAIN,
  readAttemptExecutionDuration,
  type DurationLimit,
  type EqualityToken,
} from "../eval/record/eligibility.ts";
import { foldRecordedAttemptVerdict, type VerdictState } from "../eval/record/verdict.ts";
import { recordHost } from "../record/host/runtime.ts";
import {
  bindPlanningReference,
  detachPlanningReference,
  selectPlanningLocator,
  type PlanningExactReference,
} from "../record/host/sqlite-host.ts";
import { NiceEvalRecordAttachments } from "../record/family/catalog.ts";
import type { RecordReadSession, SelectedAttemptRef } from "../record/host/types.ts";
import {
  EvalIdSchema,
  ExecutionIdentityDigestSchema,
  ExperimentIdSchema,
  RunIdSchema,
  SlotIdSchema,
  UtcMillisSchema,
} from "../record/codec/identifiers.ts";
import type { EvalPresentationAttachment } from "../record/family/eval-presentation/schema.ts";
import type { AttemptOutcome, RecordSlotIdentity } from "../record/model/core.ts";
import type { PlannedSlotIdentity } from "./record/planning.ts";
import { canonicalizeRunContext, type RunContext } from "../record/model/run-context.ts";
import type {
  EvalId,
  ExperimentId,
  ExecutionIdentityDigest,
  RunId,
  SlotId,
  UtcMillis,
} from "../record/model/identifiers.ts";
import {
  makeRecordRoot,
  recordRootPaths,
  type RecordRoot,
  type RecordRootConstructionError,
} from "../record/platform/root.ts";
import { RecordEntropy } from "../record/platform/services.ts";
import type { RecordReaderOpenError, RecordReaderReadError } from "../record/reader/errors.ts";
import type { RecordWriteError } from "../record/writer/types.ts";
import { archiveRuns, convergeRunArchives } from "../run/archive/converge.ts";
import {
  asRunStorageError,
  closeRun,
  createRun,
  createRunWriterGeneration,
  RunStorageError,
} from "../run/storage/index.ts";
import type { SandboxPlanningServices } from "../sandbox/plan.ts";
import { discoverEvals, discoverExperiments } from "./discover.ts";
import { resolveExperimentEvals } from "./eval-selection.ts";
import { slotExecutionIdentityDigestHex } from "./execution-identity.ts";
import { planPreparedProjectTarget } from "./fingerprint.ts";
import { prepareRunSandboxes, type PreparedRunPair } from "./sandbox-selection.ts";
import { resolveAttemptTimeout, resolveRunTimeout } from "./timeout.ts";
import { resolveSandboxBeforeCache } from "./types.ts";
import type { AgentRun, Config, DiscoveredEval, DiscoveredExperiment } from "./types.ts";

/** Shared domains emitted by the current ProjectTarget producer. */
export const ADOPTION_INPUT_IDENTITY_DOMAIN = "niceeval.input/fingerprint";
export const ADOPTION_CONFIG_IDENTITY_DOMAIN = "niceeval.config/identity";
const ADOPTION_TARGET_SLOT_SEPARATOR = "\u0000";

export type ExplicitAdoptionIntent = "accept" | "rename";

export type ExplicitAdoptionFailureCode =
  | "accept-ineligible"
  | "rename-run-not-closed"
  | "rename-identity-mismatch"
  | "rename-behavior-unproven"
  | "adoption-locator-malformed"
  | "adoption-locator-not-found"
  | "adoption-locator-ambiguous"
  | "adoption-batch-locator-duplicate"
  | "adoption-source-core-invalid"
  | "adoption-source-verdict-unavailable"
  | "adoption-source-observability-unavailable"
  | "adoption-source-verdict-ineligible"
  | "adoption-target-experiment-not-found"
  | "adoption-target-eval-not-selected"
  | "adoption-target-attempt-not-selected"
  | "adoption-target-planning-failed"
  | "adoption-target-invalid"
  | "adoption-target-slot-duplicate"
  | "adoption-target-member-duplicate"
  | "adoption-duration-domain-mismatch"
  | "adoption-timeout-exceeded"
  | "adoption-source-run-required"
  | "adoption-source-run-not-found"
  | "adoption-source-run-mismatch"
  | "accept-run-not-closed"
  | "state-adoption-unsupported"
  | "run-not-found"
  | "adoption-provenance-invalid"
  | "adoption-evaluation-plan-invalid";

/** Expected product failures retain a stable code without collapsing Effect causes. */
export class ExplicitAdoptionError extends Error {
  readonly name = "ExplicitAdoptionError";

  readonly code: ExplicitAdoptionFailureCode;
  readonly comparisons: readonly ExecutionComparison[] | undefined;
  constructor(code: ExplicitAdoptionFailureCode, message: string, comparisons?: readonly ExecutionComparison[]) {
    super(message);
    this.code = code;
    this.comparisons = comparisons;
  }
}

export type ExplicitAdoptionReadError = ExplicitAdoptionError | RecordReaderReadError;

export type ExplicitAdoptionOpenError =
  | ExplicitAdoptionError
  | RecordRootConstructionError
  | RecordReaderOpenError
  | RecordReaderReadError
  | RecordWriteError;

export interface AdoptionProjectInput {
  readonly cwd: string;
  readonly config: Config | undefined;
  readonly evals: readonly DiscoveredEval[] | undefined;
  readonly experiments: readonly DiscoveredExperiment[] | undefined;
  readonly planningServices: SandboxPlanningServices | undefined;
}

export interface AdoptionProject {
  readonly cwd: string;
  readonly config: Config;
  readonly evals: readonly DiscoveredEval[];
  readonly experiments: readonly DiscoveredExperiment[];
  readonly planningServices: SandboxPlanningServices | undefined;
}

export interface ExplicitAttemptLocator {
  readonly text: string;
  readonly locator: AttemptLocator;
  readonly attemptId: SelectedAttemptRef["attemptId"];
}

interface ParsedExplicitAttemptLocator {
  readonly text: string;
  readonly locator: AttemptLocator;
}

export interface ResolvedAdoptionAttempt {
  readonly reference: PlanningExactReference;
  readonly originContext: RunContext;
  readonly locator: ExplicitAttemptLocator;
  readonly attempt: SelectedAttemptRef;
  readonly origin: {
    readonly runId: RunId;
    readonly slotId: SlotId;
    readonly startedAt: UtcMillis;
  };
  readonly originExperimentId: string;
  readonly originEvalId: string;
  readonly originAttempt: number;
  readonly executionIdentityDigest: ExecutionIdentityDigest;
}

export interface CurrentAdoptionSlot {
  readonly stateful?: boolean;
  readonly sourceReviewable: boolean;
  readonly identityManifest: IdentityManifestEntry | undefined;
  readonly evaluationKind: "pass" | "score";
  readonly renameFingerprint: (experimentId: string) => string | undefined;
  readonly slotId: SlotId;
  readonly experimentId: string;
  readonly evalId: string;
  /** Durable Slot identity; `attempt` remains the caller-facing selector. */
  readonly attemptOrdinal: number;
  readonly attempt: number;
  readonly inputIdentity: EqualityToken;
  readonly configIdentity: EqualityToken;
  readonly executionIdentityDigest: ExecutionIdentityDigest;
  readonly gradingIdentityDigest: string;
  readonly timeout: DurationLimit | undefined;
}

export interface CurrentAdoptionTarget {
  readonly identityManifests: IdentityManifestsAttachment | undefined;
  readonly evalPresentation?: EvalPresentationAttachment | undefined;
  readonly experimentId: string;
  /** Current discovery display value; written as the new Run's presentation snapshot. */
  readonly displayName: string;
  readonly startedAt: UtcMillis;
  readonly expectedSlots: readonly PlannedSlotIdentity[];
  readonly context: RunContext;
  readonly slots: readonly CurrentAdoptionSlot[];
  readonly slotFor: (evalId: string, attempt: number) => CurrentAdoptionSlot | undefined;
}

export interface ExplicitAdoptionMember {
  readonly target: CurrentAdoptionSlot;
  readonly source: ResolvedAdoptionAttempt;
  readonly locator: string;
  readonly verdict: "passed" | "failed" | "scored";
  readonly comparisons: readonly ExecutionComparison[];
  readonly operatorReason: string | undefined;
}

export interface ExplicitAdoptionRunPlan {
  readonly intent: ExplicitAdoptionIntent;
  readonly target: CurrentAdoptionTarget;
  readonly members: readonly ExplicitAdoptionMember[];
}

export interface ExplicitAdoptionMemberReceipt {
  readonly slotId: SlotId;
  readonly locator: string;
  readonly sourceRunId: RunId;
  readonly attemptId: SelectedAttemptRef["attemptId"];
}

export interface ExplicitAdoptionRunReceipt {
  /** Explicit target identity; receipt ordering is never provenance. */
  readonly experimentId: string;
  readonly runId: RunId;
  readonly members: readonly ExplicitAdoptionMemberReceipt[];
}

/** Real Host write/open failures after all domain preflight has already passed. */
export class ExplicitAdoptionCommitError extends Data.TaggedError("ExplicitAdoptionCommitError")<{
  readonly code: "run-storage-invalid";
  readonly message: string;
  readonly cause: RecordWriteError | RecordReaderOpenError | ExternalCause;
}> {}

function adoptionError(code: ExplicitAdoptionFailureCode, message: string): ExplicitAdoptionError {
  return new ExplicitAdoptionError(code, message);
}

function safeMessage(cause: unknown): string {
  if (typeof cause === "object" && cause !== null) {
    const message = Reflect.get(cause, "message");
    if (typeof message === "string") return message;
    const code = Reflect.get(cause, "code");
    if (typeof code === "string") return code;
    const tag = Reflect.get(cause, "_tag");
    if (typeof tag === "string") return tag;
  }
  return String(cause);
}

function decodeBrandedId<Id>(
  schema: Schema.Codec<Id, string>,
  value: string,
  code: ExplicitAdoptionFailureCode,
  label: string,
): Effect.Effect<Id, ExplicitAdoptionError> {
  const decoded = Schema.decodeUnknownResult(schema)(value);
  return Result.isFailure(decoded)
    ? Effect.fail(adoptionError(code, `${label} is not a current Record identity.`))
    : Effect.succeed(decoded.success);
}

function utcMillis(value: number): Effect.Effect<UtcMillis, ExplicitAdoptionError> {
  const decoded = Schema.decodeUnknownResult(UtcMillisSchema)(value);
  return Result.isFailure(decoded)
    ? Effect.fail(adoptionError("adoption-target-invalid", "Adoption timestamp is invalid."))
    : Effect.succeed(decoded.success);
}

function slotKey(evalId: string, attempt: number): string {
  return `${evalId}${ADOPTION_TARGET_SLOT_SEPARATOR}${String(attempt)}`;
}

function attemptLocatorFor(attemptId: SelectedAttemptRef["attemptId"]): ExplicitAttemptLocator {
  const locator = encodeAttemptLocator(attemptId);
  return { text: locator, locator, attemptId };
}

/** Strict v1 parser accepts only the current canonical short locator. */
export function parseExplicitAttemptLocator(
  value: string,
): Effect.Effect<ParsedExplicitAttemptLocator, ExplicitAdoptionError> {
  const parsed = parseAttemptLocator(value);
  if (!parsed.valid) {
    return Effect.fail(
      adoptionError(
        "adoption-locator-malformed",
        "An explicit adoption locator must match @1 followed by 12 canonical uppercase Crockford characters.",
      ),
    );
  }
  return Effect.succeed({ text: value, locator: parsed.locator });
}

/** Adoption writes only to the discovered project's canonical Record. */
export function adoptionRecordRoot(input: {
  readonly cwd: string;
}): Effect.Effect<RecordRoot, RecordRootConstructionError> {
  const root = makeRecordRoot(resolve(input.cwd, ".niceeval"));
  return Result.isFailure(root) ? Effect.fail(root.failure) : Effect.succeed(root.success);
}

/** Discovery is rerun for both read preflight and the write-session frozen view. */
export function loadAdoptionProject(
  input: AdoptionProjectInput,
): Effect.Effect<AdoptionProject, ExplicitAdoptionError> {
  return Effect.gen(function* () {
    const cwd = resolve(input.cwd);
    const config =
      input.config ??
      (yield* Effect.fail(
        adoptionError("adoption-target-invalid", "An adapter host must supply the resolved project configuration."),
      ));
    const evals =
      input.evals ??
      (yield* discoverEvals(cwd).pipe(
        Effect.mapError((error) =>
          adoptionError("adoption-target-invalid", `Current Eval discovery failed: ${error.message}`),
        ),
      ));
    const experiments =
      input.experiments ??
      (yield* discoverExperiments(cwd).pipe(
        Effect.mapError((error) =>
          adoptionError("adoption-target-invalid", `Current Experiment discovery failed: ${error.message}`),
        ),
      ));
    return {
      cwd,
      config,
      evals,
      experiments,
      planningServices: input.planningServices,
    };
  });
}

function runForExperiment(
  experiment: DiscoveredExperiment,
  selectedEvalIds: readonly string[],
  config: Config,
): AgentRun {
  return {
    adapter: experiment.adapter,
    agent: experiment.adapter?.kind === "custom" ? undefined : experiment.adapter,
    models: experiment.models,
    model: experiment.model,
    reasoningEffort: experiment.reasoningEffort,
    flags: experiment.flags,
    plugins: experiment.plugins,
    pluginBehavior: undefined,
    attempts: experiment.attempts,
    earlyExit: experiment.earlyExit,
    sandboxBeforeCache: resolveSandboxBeforeCache(undefined, experiment.sandboxCache, config.sandboxCache),
    sandbox: experiment.sandbox,
    sandboxReuse: experiment.sandboxReuse,
    ...(experiment.diff === undefined ? {} : { diff: experiment.diff }),
    sandboxLabels: experiment.sandboxLabels,
    sharedState: experiment.sharedState,
    state: experiment.state,
    judge: experiment.judge,
    ...resolveRunTimeout(undefined, experiment.timeoutMs),
    budget: experiment.budget,
    experimentId: experiment.id,
    displayName: experiment.displayName,
    experimentBaseDir: experiment.baseDir,
    experimentSourcePath: experiment.sourcePath,
    experimentExecutionSource: getExperimentExecutionSource(experiment, config),
    description: experiment.description,
    labels: experiment.labels,
    selectedEvalIds,
    maxConcurrency: experiment.maxConcurrency,
    setup: experiment.before,
    teardown: experiment.after,
  };
}

function adoptionRunContext(run: AgentRun): Result.Result<RunContext, ExplicitAdoptionError> {
  const context = canonicalizeRunContext({
    experimentId: run.experimentId,
    execution: {
      adapter: adapterIdentity(run.adapter),
      ...(run.adapter?.kind === "custom" ? { models: modelRolesToWire(run.models ?? {}) } : {}),
      model: run.model ?? null,
      reasoningEffort: run.reasoningEffort ?? null,
      flags: run.flags,
      experimentHooks: experimentHooksForRun(run),
    },
    labels: run.labels ?? {},
  });
  return Result.isFailure(context)
    ? Result.fail(adoptionError("adoption-target-invalid", `Run Context for "${run.experimentId}" is invalid.`))
    : Result.succeed(context.success);
}

function currentTargetSlotIdentity(input: {
  readonly experimentId: string;
  readonly evalId: string;
  readonly attempt: number;
  readonly inputIdentity: EqualityToken;
  readonly configIdentity: EqualityToken;
  readonly timeout: DurationLimit | undefined;
}): Effect.Effect<
  {
    readonly slotId: SlotId;
    readonly evalId: EvalId;
    readonly attemptOrdinal: number;
    readonly executionIdentityDigest: ExecutionIdentityDigest;
  },
  ExplicitAdoptionError
> {
  return Effect.gen(function* () {
    const digestValue = slotExecutionIdentityDigestHex({
      experimentId: input.experimentId,
      evalId: input.evalId,
      attempt: input.attempt,
      input: input.inputIdentity,
      config: input.configIdentity,
      timeout:
        input.timeout === undefined ? null : { domain: input.timeout.domain, milliseconds: input.timeout.milliseconds },
    });
    const digest = yield* decodeBrandedId(
      ExecutionIdentityDigestSchema,
      digestValue,
      "adoption-target-invalid",
      "Adoption target execution identity",
    );
    const evalId = yield* decodeBrandedId(
      EvalIdSchema,
      input.evalId,
      "adoption-target-invalid",
      "Adoption target Eval",
    );
    const slotId = yield* decodeBrandedId(
      SlotIdSchema,
      `slot-${digest}`,
      "adoption-target-invalid",
      "Adoption target Slot",
    );
    return {
      slotId,
      evalId,
      attemptOrdinal: input.attempt,
      executionIdentityDigest: digest,
    };
  });
}

interface CurrentTargetPair {
  readonly gradingIdentityDigest: string;
  readonly identityManifest: IdentityManifestEntry;
  readonly renameFingerprint: (experimentId: string) => string | undefined;
  readonly pair: PreparedRunPair;
  readonly inputIdentity: EqualityToken;
  readonly configIdentity: EqualityToken;
  readonly timeout: DurationLimit | undefined;
}

/**
 * Rebuilds current discovery, physical planning, config identity and timeout
 * before any adoption decision. It intentionally plans every selected Eval so
 * a produced Run has the complete current denominator rather than only the
 * manually adopted Members.
 */
// @concord-code
// @concord-implements docs/feature/experiments/architecture/cache.md
export function prepareCurrentAdoptionTarget(input: {
  readonly project: AdoptionProject;
  readonly experimentId: string;
  readonly startedAt: UtcMillis;
  readonly hintRenamedTarget?: boolean | undefined;
}): Effect.Effect<CurrentAdoptionTarget, ExplicitAdoptionError> {
  return Effect.gen(function* () {
    const experiment = input.project.experiments.find((candidate) => candidate.id === input.experimentId);
    if (experiment === undefined) {
      const base = `Current discovery does not contain Experiment "${input.experimentId}".`;
      const detail =
        input.hintRenamedTarget === true
          ? `${base} If this Experiment was renamed, pass --to <target-experiment-id> to adopt unchanged locators into the renamed Experiment, or use niceeval exp accept --run <source-run-id> --to <target-experiment-id> for a whole Run.`
          : base;
      return yield* Effect.fail(adoptionError("adoption-target-experiment-not-found", detail));
    }
    const selection = yield* Effect.try({
      try: () =>
        resolveExperimentEvals({
          experimentId: experiment.id,
          models: experiment.models,
          selector: experiment.evals,
          cliPatterns: [],
          evals: input.project.evals,

          tag: undefined,
          validateModelRequirements: undefined,
        }),
      catch: (cause) =>
        adoptionError(
          "adoption-target-invalid",
          `Current Eval selection for "${experiment.id}" failed: ${safeMessage(cause)}`,
        ),
    });
    if (selection.selectedEvals.length === 0 || experiment.attempts < 1) {
      return yield* Effect.fail(
        adoptionError(
          "adoption-target-invalid",
          `Current Experiment "${experiment.id}" has no selectable target Slots.`,
        ),
      );
    }

    const run = runForExperiment(experiment, selection.selectedEvalIds, input.project.config);
    const pairs = yield* prepareRunSandboxes(selection.selectedEvals, [run], input.project.planningServices, {
      cwd: input.project.cwd,
      configTimeoutMs: input.project.config.timeoutMs,

      keepSandbox: undefined,
    }).pipe(
      Effect.mapError((error) =>
        adoptionError(
          "adoption-target-planning-failed",
          `Current planning for "${experiment.id}" failed: ${safeMessage(error)}`,
        ),
      ),
    );
    if (pairs.length !== selection.selectedEvals.length) {
      return yield* Effect.fail(
        adoptionError(
          "adoption-target-planning-failed",
          `Current planning for "${experiment.id}" did not return every selected Eval.`,
        ),
      );
    }

    const contextResult = adoptionRunContext(pairs[0]!.run);
    const context = Result.isFailure(contextResult) ? yield* Effect.fail(contextResult.failure) : contextResult.success;

    const projectPlan = yield* planPreparedProjectTarget(pairs, {
      cwd: input.project.cwd,
      configJudge: input.project.config.judgeProvider,

      keepSandbox: undefined,
      configTimeoutMs: undefined,
    }).pipe(
      Effect.mapError((cause) =>
        adoptionError(
          "adoption-target-planning-failed",
          `Current identity planning for "${experiment.id}" failed: ${safeMessage(cause)}`,
        ),
      ),
    );
    const plannedPairs: CurrentTargetPair[] = [];
    for (const pair of pairs) {
      const fingerprint = projectPlan.plannedFingerprints.get(pair.key);
      const configHash = projectPlan.plannedConfigHashes.get(pair.key);
      const identity = projectPlan.attemptIdentitiesByKey.get(pair.key);
      if (fingerprint === undefined || configHash === undefined || identity === undefined) {
        return yield* Effect.fail(
          adoptionError(
            "adoption-target-planning-failed",
            `Current identity planning omitted Eval "${pair.evalDef.id}".`,
          ),
        );
      }
      const timeout = resolveAttemptTimeout(run, pair.evalDef, input.project.config);
      if (timeout !== undefined && !Number.isFinite(timeout.timeoutMs)) {
        return yield* Effect.fail(
          adoptionError("adoption-target-invalid", `Current timeout for "${pair.evalDef.id}" is invalid.`),
        );
      }
      const renameFingerprint = projectPlan.renameFingerprintsByKey.get(pair.key) ?? (() => undefined);
      plannedPairs.push({
        identityManifest: identityManifestEntry(pair.evalDef.id, projectPlan.manifestsByKey.get(pair.key)!),
        renameFingerprint,
        gradingIdentityDigest: identity.grading,
        pair,
        inputIdentity: {
          domain: ADOPTION_INPUT_IDENTITY_DOMAIN,
          value: fingerprint,
        },
        configIdentity: {
          domain: ADOPTION_CONFIG_IDENTITY_DOMAIN,
          value: configHash,
        },
        timeout:
          timeout === undefined
            ? undefined
            : {
                domain: EXECUTION_DURATION_DOMAIN,
                milliseconds: timeout.timeoutMs,
              },
      });
    }

    const pairByEval = new Map<string, CurrentTargetPair>();
    for (const planned of plannedPairs) {
      if (pairByEval.has(planned.pair.evalDef.id)) {
        return yield* Effect.fail(
          adoptionError(
            "adoption-target-slot-duplicate",
            `Current planning produced duplicate Eval "${planned.pair.evalDef.id}".`,
          ),
        );
      }
      pairByEval.set(planned.pair.evalDef.id, planned);
    }

    const slots: CurrentAdoptionSlot[] = [];
    const seenSlots = new Set<string>();
    for (const evalDef of selection.selectedEvals) {
      const planned = pairByEval.get(evalDef.id);
      if (planned === undefined) {
        return yield* Effect.fail(
          adoptionError("adoption-target-planning-failed", `Current planning omitted selected Eval "${evalDef.id}".`),
        );
      }
      for (let attempt = 0; attempt < run.attempts; attempt += 1) {
        const identity = yield* currentTargetSlotIdentity({
          experimentId: experiment.id,
          evalId: evalDef.id,
          attempt,
          inputIdentity: planned.inputIdentity,
          configIdentity: planned.configIdentity,
          timeout: planned.timeout,
        });
        if (seenSlots.has(identity.slotId)) {
          return yield* Effect.fail(
            adoptionError(
              "adoption-target-slot-duplicate",
              `Current target produced duplicate Slot "${identity.slotId}".`,
            ),
          );
        }
        seenSlots.add(identity.slotId);
        const targetSlot = {
          stateful: projectPlan.stateByPair.has(planned.pair.key),
          sourceReviewable:
            moduleReuseEligibility(evalDef, run.experimentExecutionSource?.unresolved).kind === "eligible" &&
            (run.adapter?.kind !== "custom" || run.adapter.behaviorRevision !== undefined),
          evaluationKind: planned.pair.evalDef.evaluationKind,
          identityManifest: planned.identityManifest,
          renameFingerprint: planned.renameFingerprint,
          slotId: identity.slotId,
          experimentId: experiment.id,
          evalId: evalDef.id,
          attemptOrdinal: identity.attemptOrdinal,
          attempt,
          inputIdentity: planned.inputIdentity,
          configIdentity: planned.configIdentity,
          executionIdentityDigest: identity.executionIdentityDigest,
          gradingIdentityDigest: planned.gradingIdentityDigest,
          timeout: planned.timeout,
        };
        slots.push(targetSlot);
      }
    }
    const byKey = new Map<string, CurrentAdoptionSlot>();
    for (const slot of slots) byKey.set(slotKey(slot.evalId, slot.attemptOrdinal), slot);
    const expectedSlots = slots
      .map((slot) => ({
        slotId: slot.slotId,
        evalId: Schema.decodeUnknownSync(EvalIdSchema)(slot.evalId),
        attemptOrdinal: slot.attemptOrdinal,
        executionIdentityDigest: slot.executionIdentityDigest,
        gradingIdentityDigest: slot.gradingIdentityDigest,
      }))
      .sort(function compareSlots(left, right) {
        if (left.slotId < right.slotId) return -1;
        return left.slotId > right.slotId ? 1 : 0;
      });
    return {
      identityManifests: {
        entries: plannedPairs
          .map((pair) => pair.identityManifest)
          .sort(function compareEvalIds(a, b) {
            if (a.evalId < b.evalId) return -1;
            return a.evalId > b.evalId ? 1 : 0;
          }),
      },
      evalPresentation: {
        entries: [
          ...new Map(
            plannedPairs.map((pair) => [
              pair.pair.evalDef.id,
              {
                evalId: Schema.decodeUnknownSync(EvalIdSchema)(pair.pair.evalDef.id),
                ...(pair.pair.evalDef.description === undefined ? {} : { description: pair.pair.evalDef.description }),
                tags: [...pair.pair.evalDef.tags],
              },
            ]),
          ).values(),
        ].sort(function compareEvalPresentationIds(a, b) {
          if (a.evalId < b.evalId) return -1;
          return a.evalId > b.evalId ? 1 : 0;
        }),
      },
      experimentId: experiment.id,
      displayName: experiment.displayName,
      startedAt: input.startedAt,
      context,
      expectedSlots,
      slots,
      slotFor: (evalId: string, attempt: number) => byKey.get(slotKey(evalId, attempt)),
    };
  });
}

function sourceCoreInvalid(message: string): ExplicitAdoptionError {
  return adoptionError("adoption-source-core-invalid", message);
}

/** Locates one canonical short locator through the live Record Host session. */
export function resolveExplicitAttemptLocator(
  reader: RecordReadSession,
  text: string,
): Effect.Effect<ResolvedAdoptionAttempt, ExplicitAdoptionReadError> {
  return Effect.gen(function* () {
    const parsed = yield* parseExplicitAttemptLocator(text);
    const selected = yield* selectPlanningLocator(reader, parsed.locator);
    const resolved = yield* resolveAttemptLocator({
      reader,
      selection: selected,
      locator: parsed.locator,
    });
    if (resolved.kind === "not-found") {
      return yield* Effect.fail(
        adoptionError(
          "adoption-locator-not-found",
          `No published current-Record Attempt matches locator "${parsed.text}".`,
        ),
      );
    }
    if (resolved.kind === "ambiguous") {
      return yield* Effect.fail(
        adoptionError(
          "adoption-locator-ambiguous",
          `Locator "${parsed.text}" resolves to more than one immutable Attempt.`,
        ),
      );
    }
    return yield* resolveAdoptionAttempt(reader, resolved.attempt, {
      text: parsed.text,
      locator: parsed.locator,
      attemptId: resolved.attempt.attemptId,
    });
  });
}

/** Validates the origin anchor and evaluates its source Run/Slot metadata. */
export function resolveAdoptionAttempt(
  reader: RecordReadSession,
  attempt: SelectedAttemptRef,
  locator?: ExplicitAttemptLocator,
): Effect.Effect<ResolvedAdoptionAttempt, ExplicitAdoptionReadError> {
  return Effect.gen(function* () {
    const sourceLocator = locator ?? attemptLocatorFor(attempt.attemptId);
    const selected = yield* reader.selectRuns({ runIds: [attempt.originRunId] });
    if (selected.runRefs.length !== 1) {
      return yield* Effect.fail(
        sourceCoreInvalid(`Source locator "${sourceLocator.text}" has no readable origin Run.`),
      );
    }
    const originRun = yield* reader.readRun(selected.runRefs[0]!);
    if (originRun.state !== "available") {
      return yield* Effect.fail(
        sourceCoreInvalid(`Source locator "${sourceLocator.text}" has no readable origin Run.`),
      );
    }
    const attemptRead = yield* reader.readAttempt(attempt);
    if (attemptRead.state !== "available") {
      return yield* Effect.fail(
        sourceCoreInvalid(`Locator "${sourceLocator.text}" points at a missing or invalid source Attempt.`),
      );
    }
    const originSlot = originRun.value.document.expectedSlots.find(
      (slot) => slot.slotId === attemptRead.value.document.slotId,
    );
    if (originSlot === undefined) {
      return yield* Effect.fail(sourceCoreInvalid(`Source locator "${sourceLocator.text}" has no origin Member.`));
    }
    const manifests = yield* readIdentityManifests(reader, originRun.value);
    if (manifests.some((entry) => entry.evalId === originSlot.evalId && entry.config.state !== undefined)) {
      return yield* Effect.fail(
        adoptionError("state-adoption-unsupported", `Source locator "${sourceLocator.text}" used Sandbox State.`),
      );
    }
    const matchingMembers = originRun.value.members.filter(
      (member) =>
        member.attempt !== undefined &&
        member.attempt.originRunId === attempt.originRunId &&
        member.attempt.attemptId === attempt.attemptId,
    );
    if (matchingMembers.length !== 1) {
      return yield* Effect.fail(
        sourceCoreInvalid(
          matchingMembers.length === 0
            ? `Source locator "${sourceLocator.text}" has no origin Member.`
            : `Source origin Run for "${sourceLocator.text}" has duplicate origin Members.`,
        ),
      );
    }
    const reference = detachPlanningReference(reader, attempt);
    if (reference === undefined)
      return yield* Effect.fail(
        sourceCoreInvalid(`Source locator "${sourceLocator.text}" has no exact publication identity.`),
      );
    return {
      reference,
      locator: sourceLocator,
      attempt,
      origin: {
        runId: originRun.value.document.runId,
        slotId: originSlot.slotId,
        startedAt: originRun.value.document.startedAt,
      },
      originExperimentId: originRun.value.document.experimentId,
      originContext: originRun.value.document.context,
      originEvalId: originSlot.evalId,
      originAttempt: originSlot.attemptOrdinal,
      executionIdentityDigest: originSlot.executionIdentityDigest,
    };
  });
}

export interface AdoptionAttemptFacts {
  readonly scoreComplete: boolean;
  readonly outcome: AttemptOutcome;
  readonly verdict: VerdictState;
}

/** Reads the exact Core outcome and its Assertion-derived terminal Verdict together. */
export function readAdoptionAttemptFacts(
  reader: RecordReadSession,
  source: ResolvedAdoptionAttempt,
): Effect.Effect<AdoptionAttemptFacts, ExplicitAdoptionReadError> {
  return Effect.gen(function* () {
    const attempt = yield* reader.readAttempt(source.attempt);
    if (attempt.state !== "available") {
      return yield* Effect.fail(
        adoptionError("adoption-source-verdict-unavailable", "Source Attempt/Core is unavailable."),
      );
    }
    const archived = yield* readArchivedResult(reader, attempt.value);
    if (archived !== undefined)
      return {
        outcome: attempt.value.document.outcome,
        verdict: archived.grading.verdict,
        scoreComplete: archived.grading.score !== undefined,
      };
    const assertions = yield* reader.read(attempt.value.grading.owner, NiceEvalRecordAttachments.assertions);
    if (assertions.state !== "available") {
      const detail = assertions.state === "invalid" ? "invalid" : assertions.state;
      return yield* Effect.fail(
        adoptionError("adoption-source-verdict-unavailable", `Source Assertions is ${detail}.`),
      );
    }
    const outcome = attempt.value.document.outcome;
    const recorded = { outcome, skip: attempt.value.grading.document.skip, assertions: assertions.value };
    const verdict = foldRecordedAttemptVerdict(recorded);
    const score = foldRecordedAttemptScore(recorded);
    return {
      outcome,
      verdict,
      scoreComplete: Result.isSuccess(score) && score.success.state === "complete",
    };
  });
}

export function readAdoptionVerdict(
  reader: RecordReadSession,
  source: ResolvedAdoptionAttempt,
): Effect.Effect<VerdictState, ExplicitAdoptionReadError> {
  return readAdoptionAttemptFacts(reader, source).pipe(Effect.map((facts) => facts.verdict));
}

/**
 * Timing is a fixed Runner Activity receipt. No missing, partial, or invalid
 * timing collection is eligible for adoption, including an unbounded target.
 */
export function readAdoptionExecutionDuration(
  reader: RecordReadSession,
  source: ResolvedAdoptionAttempt,
): Effect.Effect<DurationLimit, ExplicitAdoptionReadError> {
  return Effect.gen(function* () {
    const attempt = yield* reader.readAttempt(source.attempt);
    if (attempt.state !== "available") {
      return yield* Effect.fail(
        adoptionError(
          "adoption-source-observability-unavailable",
          `Source timing for locator "${source.locator.text}" has no readable Attempt.`,
        ),
      );
    }
    const archived = yield* readArchivedResult(reader, attempt.value);
    const activities =
      archived === undefined
        ? yield* reader.read(attempt.value.owner, NiceEvalRecordAttachments.runnerActivities.attempt)
        : undefined;
    if (activities !== undefined && activities.state !== "available") {
      const detail = activities.state === "invalid" ? "invalid" : activities.state;
      return yield* Effect.fail(
        adoptionError(
          "adoption-source-observability-unavailable",
          `Source timing for locator "${source.locator.text}" is ${detail}.`,
        ),
      );
    }
    const duration =
      activities === undefined ? archivedDuration(archived!) : readAttemptExecutionDuration(activities.value);
    if (duration.state !== "available") {
      return yield* Effect.fail(
        adoptionError(
          "adoption-source-observability-unavailable",
          `Source timing for locator "${source.locator.text}" is ${duration.reason}.`,
        ),
      );
    }
    return duration.duration;
  });
}

function executionIdentityComparison(input: {
  readonly source: ExecutionIdentityDigest;
  readonly target: ExecutionIdentityDigest;
  readonly explanation: IdentityExplanation | undefined;
}): ExecutionComparison {
  const reason = input.source === input.target ? "execution-identity-match" : "execution-identity-mismatch";
  return {
    attachment: "core" as const,
    recordedClaim: "execution-identity" as const,
    sourceState: "available" as const,
    result:
      input.explanation?.kind === "match" || reason.endsWith("-match") ? ("match" as const) : ("mismatch" as const),
    reason,
    explanation: input.explanation,
  };
}

function durationComparison(input: { readonly source: DurationLimit; readonly target: DurationLimit | undefined }): {
  readonly comparison: ExecutionComparison;
  readonly failure: "adoption-duration-domain-mismatch" | "adoption-timeout-exceeded" | undefined;
} {
  if (input.target === undefined) {
    return {
      comparison: {
        attachment: "niceeval.runner-activities" as const,
        recordedClaim: "execution-duration" as const,
        sourceState: "available" as const,
        result: "match" as const,
        reason: "timeout-unbounded",
        explanation: undefined,
      },
      failure: undefined,
    };
  }
  if (input.source.domain !== input.target.domain) {
    return {
      comparison: {
        attachment: "niceeval.runner-activities" as const,
        recordedClaim: "execution-duration" as const,
        sourceState: "available" as const,
        result: "mismatch" as const,
        reason: "duration-domain-mismatch",
        explanation: undefined,
      },
      failure: "adoption-duration-domain-mismatch",
    };
  }
  if (input.source.milliseconds > input.target.milliseconds) {
    return {
      comparison: {
        attachment: "niceeval.runner-activities" as const,
        recordedClaim: "execution-duration" as const,
        sourceState: "available" as const,
        result: "mismatch" as const,
        reason: "timeout-exceeded",
        explanation: undefined,
      },
      failure: "adoption-timeout-exceeded",
    };
  }
  return {
    comparison: {
      attachment: "niceeval.runner-activities" as const,
      recordedClaim: "execution-duration" as const,
      sourceState: "available" as const,
      result: "match" as const,
      reason: "duration-within-timeout",
      explanation: undefined,
    },
    failure: undefined,
  };
}

/**
 * Build a candidate. A source-only difference remains a mismatch until the
 * operator confirms the complete preflight, before the writer is opened.
 */
// @concord-code
// @concord-implements docs/feature/experiments/architecture/cache.md
export function prepareExplicitAdoptionMember(input: {
  readonly reader: RecordReadSession;
  readonly target: CurrentAdoptionTarget;
  readonly source: ResolvedAdoptionAttempt;
  readonly intent: ExplicitAdoptionIntent;
  readonly evalId: string;
  readonly attempt: number;
  readonly operatorReason: string | undefined;
}): Effect.Effect<ExplicitAdoptionMember, ExplicitAdoptionReadError> {
  return Effect.gen(function* () {
    const target = input.target.slotFor(input.evalId, input.attempt);
    if (target === undefined) {
      const code = input.target.slots.some((slot) => slot.evalId === input.evalId)
        ? "adoption-target-attempt-not-selected"
        : "adoption-target-eval-not-selected";
      return yield* Effect.fail(
        adoptionError(
          code,
          `Current target ${input.target.experimentId}/${input.evalId} does not contain ordinal ${String(input.attempt)}.`,
        ),
      );
    }
    if (target.stateful === true) {
      return yield* Effect.fail(
        adoptionError(
          "state-adoption-unsupported",
          `Target ${target.experimentId}/${target.evalId} requires Sandbox State.`,
        ),
      );
    }
    const samePosition = input.source.originEvalId === target.evalId && input.source.originAttempt === target.attempt;
    const sameIdentity = input.source.executionIdentityDigest === target.executionIdentityDigest;
    let explanation: IdentityExplanation | undefined;
    let historicalManifest: IdentityManifestEntry | undefined;
    if (!sameIdentity) {
      const selected = yield* input.reader.selectRuns({ runIds: [input.source.origin.runId] });
      const origin = selected.runRefs[0] === undefined ? undefined : yield* input.reader.readRun(selected.runRefs[0]);
      if (origin?.state !== "available")
        return yield* Effect.fail(sourceCoreInvalid("The exact origin Run is unavailable."));
      const compared = yield* readIdentityExplanation({
        reader: input.reader,
        historical: origin.value,
        evalId: target.evalId,
        current: target.identityManifest,
      });
      historicalManifest = compared.historical;
      explanation = compared.explanation;
    }
    const pureRename =
      input.source.originExperimentId !== target.experimentId &&
      hasProvenNoExperimentHooks(input.target.context) &&
      hasProvenNoExperimentHooks(input.source.originContext) &&
      executionDigestForManifestOrigin(target, input.source.originExperimentId, historicalManifest) ===
        input.source.executionIdentityDigest;
    if (pureRename) {
      explanation = { kind: "match", via: ["experiment-rename/v1"] };
    }
    const sourceReview =
      input.intent === "accept" &&
      input.source.originExperimentId === target.experimentId &&
      target.sourceReviewable &&
      isSourceOnlyChange(explanation);
    if (!samePosition || (!sameIdentity && !pureRename && !sourceReview)) {
      return yield* Effect.fail(
        new ExplicitAdoptionError(
          "accept-ineligible",
          `Source locator "${input.source.locator.text}" has changed or unproven execution identity. Run the current target instead.`,
          [
            executionIdentityComparison({
              source: input.source.executionIdentityDigest,
              target: target.executionIdentityDigest,
              explanation,
            }),
          ],
        ),
      );
    }
    const facts = yield* readAdoptionAttemptFacts(input.reader, input.source);
    const verdict = facts.verdict;
    if (facts.outcome !== "completed") {
      return yield* Effect.fail(
        adoptionError(
          "adoption-source-verdict-ineligible",
          `Source locator "${input.source.locator.text}" has Attempt outcome "${facts.outcome}" and cannot be explicitly adopted.`,
        ),
      );
    }
    if (verdict !== "passed" && verdict !== "failed" && verdict !== "scored") {
      return yield* Effect.fail(
        adoptionError(
          "adoption-source-verdict-ineligible",
          `Source locator "${input.source.locator.text}" has Verdict "${verdict}" and cannot be explicitly adopted.`,
        ),
      );
    }
    if (target.evaluationKind === "score" && !facts.scoreComplete) {
      return yield* Effect.fail(
        adoptionError(
          "adoption-source-verdict-ineligible",
          `Source locator "${input.source.locator.text}" has incomplete score.`,
        ),
      );
    }
    const executionDuration = yield* readAdoptionExecutionDuration(input.reader, input.source);
    const duration = durationComparison({
      source: executionDuration,
      target: target.timeout,
    });
    if (duration.failure !== undefined) {
      return yield* Effect.fail(
        adoptionError(
          duration.failure,
          duration.failure === "adoption-timeout-exceeded"
            ? `Source locator "${input.source.locator.text}" exceeds the current timeout.`
            : `Source locator "${input.source.locator.text}" uses an incomparable execution-duration domain.`,
        ),
      );
    }
    const comparisons = [
      {
        attachment: "core" as const,
        recordedClaim: "attempt-outcome" as const,
        sourceState: "available" as const,
        result: "match" as const,
        reason: "attempt-completed",
        explanation: undefined,
      },
      executionIdentityComparison({
        source: input.source.executionIdentityDigest,
        target: target.executionIdentityDigest,
        explanation,
      }),
      {
        attachment: "niceeval.assertions" as const,
        recordedClaim: "assertion-verdict" as const,
        sourceState: "available" as const,
        result: "match" as const,
        reason: "verdict-eligible",
        explanation: undefined,
      },
      duration.comparison,
    ];
    return {
      target,
      source: input.source,
      locator: input.source.locator.text,
      verdict,
      comparisons,
      operatorReason: input.operatorReason,
    };
  });
}

/** Validates the exact Core Run denominator before the writer records Members. */
function validateExplicitAdoptionMembers(input: {
  readonly target: CurrentAdoptionTarget;
  readonly members: readonly ExplicitAdoptionMember[];
}): Effect.Effect<void, ExplicitAdoptionError> {
  return Effect.gen(function* () {
    const expected = new Set<string>();
    for (const slot of input.target.expectedSlots) {
      if (expected.has(slot.slotId)) {
        return yield* Effect.fail(
          adoptionError("adoption-target-slot-duplicate", `Current target lists Slot "${slot.slotId}" more than once.`),
        );
      }
      expected.add(slot.slotId);
    }
    const targetSlots = new Set(input.target.slots.map((slot) => String(slot.slotId)));
    if (targetSlots.size !== expected.size || [...expected].some((slotId) => !targetSlots.has(slotId))) {
      return yield* Effect.fail(
        adoptionError(
          "adoption-target-invalid",
          "Current target Slot definitions do not exactly match its expected Slot denominator.",
        ),
      );
    }

    const memberBySlot = new Set<string>();
    for (const member of input.members) {
      const slotId = String(member.target.slotId);
      if (!expected.has(slotId)) {
        return yield* Effect.fail(
          adoptionError(
            "adoption-target-eval-not-selected",
            `Explicit adoption selected Slot "${slotId}" outside the current target denominator.`,
          ),
        );
      }
      if (memberBySlot.has(slotId)) {
        return yield* Effect.fail(
          adoptionError(
            "adoption-target-member-duplicate",
            `More than one source attempts to occupy target Slot "${slotId}".`,
          ),
        );
      }
      memberBySlot.add(slotId);
    }
    return undefined;
  });
}

/**
 * Performs Core denominator and Member validation before a writer creates a
 * reference Run. This is the batch's no-business-write boundary.
 */
export function buildExplicitAdoptionRunPlan(input: {
  readonly intent: ExplicitAdoptionIntent;
  readonly target: CurrentAdoptionTarget;
  readonly members: readonly ExplicitAdoptionMember[];
}): Effect.Effect<ExplicitAdoptionRunPlan, ExplicitAdoptionError> {
  return Effect.gen(function* () {
    if (input.members.length === 0) {
      return yield* Effect.fail(
        adoptionError("adoption-target-invalid", "Explicit adoption requires at least one reference Member."),
      );
    }
    yield* validateExplicitAdoptionMembers(input);
    return {
      intent: input.intent,
      target: input.target,
      members: input.members,
    };
  });
}

/** Writes detached plans; publication identity is rechecked by the binding transaction. */
export function commitExplicitAdoptionRunPlans(
  root: RecordRoot,
  invocationId: string,
  plans: readonly ExplicitAdoptionRunPlan[],
) {
  const storageRoot = recordRootPaths(root)?.portableRoot;
  if (storageRoot === undefined) {
    return Effect.fail(asRunStorageError(new Error("Adoption Record root is unavailable to Run storage.")));
  }
  const commitPlans = Effect.forEach(
    plans,
    (plan) =>
      Effect.gen(function* () {
        const experimentId = yield* decodeBrandedId(
          ExperimentIdSchema,
          plan.target.experimentId,
          "adoption-target-invalid",
          "Adoption target Experiment",
        );
        const accepted = new Set(plan.members.map((member) => String(member.target.slotId)));
        const runId = yield* (yield* RecordEntropy).uuid.pipe(
          Effect.flatMap((raw) => decodeBrandedId(RunIdSchema, raw, "adoption-target-invalid", "Adoption target Run")),
        );
        const writerGeneration = createRunWriterGeneration(`${invocationId}:${plan.target.experimentId}`);
        yield* createRun(storageRoot, {
          runId: String(runId),
          invocationId,
          experimentId: String(experimentId),
          context: plan.target.context,
          writerGeneration,
          startedAt: new Date(Number(plan.target.startedAt)).toISOString(),
          plannedAttempts: plan.target.expectedSlots.map((slot) => ({
            slotId: String(slot.slotId),
            evalId: String(slot.evalId),
            attemptOrdinal: slot.attemptOrdinal,
            executionIdentityDigest: String(slot.executionIdentityDigest),
            gradingIdentityDigest: slot.gradingIdentityDigest,
          })),
          deadlineEpochMs: Date.now() + 30_000,
        });
        const writer = yield* recordHost.openRunWriter({ root, runId, writerGeneration });
        yield* writer.attach(NiceEvalRecordAttachments.experimentPresentation, {
          experimentId,
          displayName: plan.target.displayName,
        });
        if (plan.target.evalPresentation !== undefined)
          yield* writer.attach(NiceEvalRecordAttachments.evalPresentation, plan.target.evalPresentation);
        if (plan.target.identityManifests !== undefined)
          yield* writer.attach(NiceEvalRecordAttachments.identityManifests, plan.target.identityManifests);
        for (const member of plan.members) {
          yield* bindPlanningReference(root, {
            runId: String(runId),
            writerGeneration,
            slotId: String(member.target.slotId),
            action: "accepted",
            reference: member.source.reference,
          });
        }
        yield* closeRun(storageRoot, {
          runId: String(runId),
          writerGeneration,
          state: "completed",
          completedAt: new Date(Number(plan.target.startedAt)).toISOString(),
          absences: plan.target.expectedSlots
            .filter((slot) => !accepted.has(String(slot.slotId)))
            .map((slot) => ({
              slotId: String(slot.slotId),
              reason: "early-exit-satisfied" as const,
            })),
          deadlineEpochMs: Date.now() + 30_000,
        });
        yield* archiveRuns(storageRoot, [String(runId)]);
        return receiptForPlan(plan, runId);
      }),
    { concurrency: 1 },
  );
  return convergeRunArchives(storageRoot).pipe(
    Effect.andThen(commitPlans),
    Effect.scoped,
    Effect.mapError((cause) =>
      cause instanceof RunStorageError
        ? cause
        : new ExplicitAdoptionCommitError({
            code: "run-storage-invalid",
            message: safeMessage(cause),
            cause: cause instanceof ExplicitAdoptionError ? normalizeExternalCause(cause) : cause,
          }),
    ),
  );
}

function receiptForPlan(plan: ExplicitAdoptionRunPlan, runId: RunId): ExplicitAdoptionRunReceipt {
  return {
    experimentId: plan.target.experimentId,
    runId,
    members: plan.members.map((member) => ({
      slotId: member.target.slotId,
      locator: member.locator,
      sourceRunId: member.source.origin.runId,
      attemptId: member.source.attempt.attemptId,
    })),
  };
}

/** A fresh in-memory invocation identity never enters Record Core. */
export function createExplicitAdoptionInvocationId(mint: () => string = randomUUID): Effect.Effect<string> {
  return Effect.sync(() => `adoption-${mint()}`);
}

export function adoptionStartedAt(input?: () => string | number): Effect.Effect<UtcMillis, ExplicitAdoptionError> {
  return Effect.sync(() => input?.() ?? Date.now()).pipe(
    Effect.flatMap((value) => {
      const millis = typeof value === "number" ? value : Date.parse(value);
      return utcMillis(millis);
    }),
  );
}

/** Opens a Host read session only; dry callers must use this rather than a writer. */
export function withAdoptionReader<A, E, R>(input: {
  readonly root: RecordRoot;
  readonly use: (reader: RecordReadSession) => Effect.Effect<A, E, R>;
}) {
  return Effect.scoped(
    Effect.gen(function* () {
      const reader = yield* recordHost.openRead({ root: input.root });
      return yield* input.use(reader);
    }),
  );
}

export interface RenameSourceRun {
  readonly runId: RunId;
  readonly experimentId: ExperimentId;
  readonly startedAt: UtcMillis;
  readonly expectedSlots: readonly RecordSlotIdentity[];
}

export function resolveExactAdoptionSourceRun(input: {
  readonly reader: RecordReadSession;
  readonly sourceRunId: string;
}): Effect.Effect<RenameSourceRun, ExplicitAdoptionReadError> {
  return Effect.gen(function* () {
    const runId = yield* decodeBrandedId(
      RunIdSchema,
      input.sourceRunId,
      "adoption-source-run-not-found",
      "Adoption source Run",
    );
    const selected = yield* input.reader.selectRuns({ runIds: [runId], includePublishedActive: true });
    if (selected.runRefs.length !== 1) {
      return yield* Effect.fail(
        adoptionError(
          "adoption-source-run-not-found",
          `Adoption source Run "${input.sourceRunId}" is not a published readable Run.`,
        ),
      );
    }
    const run = yield* input.reader.readRun(selected.runRefs[0]!);
    if (run.state !== "available") {
      return yield* Effect.fail(
        adoptionError(
          "adoption-source-run-not-found",
          `Adoption source Run "${input.sourceRunId}" is not a published readable Run.`,
        ),
      );
    }
    return {
      runId: run.value.document.runId,
      experimentId: run.value.document.experimentId,
      startedAt: run.value.document.startedAt,
      expectedSlots: run.value.document.expectedSlots,
    };
  });
}

export interface RenameAdoptionMember {
  readonly evalId: string;
  readonly attempt: number;
  readonly member: ExplicitAdoptionMember;
}

export interface RenameAdoptionPreflight {
  readonly sourceRun: RenameSourceRun;
  readonly members: readonly RenameAdoptionMember[];
}

/** Restricts an adoption target to the exact Slots present in the adopted batch. */
export function selectAdoptionTargetSlots(
  target: CurrentAdoptionTarget,
  members: readonly ExplicitAdoptionMember[],
): CurrentAdoptionTarget {
  const selectedSlotIds = new Set(members.map(({ target: slot }) => String(slot.slotId)));
  const selectedEvalIds = new Set(members.map(({ target: slot }) => slot.evalId));
  const slots = target.slots.filter(({ slotId }) => selectedSlotIds.has(String(slotId)));
  const expectedSlots = target.expectedSlots.filter(({ slotId }) => selectedSlotIds.has(String(slotId)));
  const byKey = new Map(slots.map((slot) => [slotKey(slot.evalId, slot.attemptOrdinal), slot] as const));
  return {
    ...target,
    identityManifests:
      target.identityManifests === undefined
        ? undefined
        : { entries: target.identityManifests.entries.filter((entry) => selectedEvalIds.has(entry.evalId)) },
    evalPresentation:
      target.evalPresentation === undefined
        ? undefined
        : { entries: target.evalPresentation.entries.filter((entry) => selectedEvalIds.has(entry.evalId)) },
    slots,
    expectedSlots,
    slotFor: (evalId: string, attempt: number) => byKey.get(slotKey(evalId, attempt)),
  };
}

/**
 * Validates that every planned slot in one exact source Run maps cleanly into
 * the current target (full Run or subset slice). Every source member must
 * qualify before the caller may publish a target Run; unadopted sibling slots
 * in the current target are left untouched.
 */
export function prepareWholeRunAdoptionMembers(input: {
  readonly intent: ExplicitAdoptionIntent;
  readonly reader: RecordReadSession;
  readonly sourceRun: RenameSourceRun;
  readonly target: CurrentAdoptionTarget;
  readonly operatorReason: string;
}): Effect.Effect<RenameAdoptionPreflight, ExplicitAdoptionReadError> {
  return Effect.gen(function* () {
    const selected = yield* input.reader.selectRuns({ runIds: [input.sourceRun.runId], includePublishedActive: true });
    const ref = selected.runRefs[0];
    if (ref === undefined || selected.runRefs.length !== 1)
      return yield* Effect.fail(sourceCoreInvalid("The exact rename source Run is unavailable."));
    const run = yield* input.reader.readRun(ref);
    if (run.state !== "available")
      return yield* Effect.fail(sourceCoreInvalid("The exact rename source Run is unreadable."));
    const sourceSlots = input.sourceRun.expectedSlots;
    const seen = new Set<string>();
    if (sourceSlots.length === 0)
      return yield* Effect.fail(
        adoptionError(
          input.intent === "rename" ? "rename-run-not-closed" : "accept-run-not-closed",
          "Source Run must contain at least one planned Eval/ordinal position.",
        ),
      );
    const members: RenameAdoptionMember[] = [];
    for (const sourceSlot of sourceSlots) {
      const key = slotKey(sourceSlot.evalId, sourceSlot.attemptOrdinal);
      const targetSlot = input.target.slotFor(sourceSlot.evalId, sourceSlot.attemptOrdinal);
      if (targetSlot === undefined || seen.has(key))
        return yield* Effect.fail(
          adoptionError(
            input.intent === "rename" ? "rename-run-not-closed" : "accept-run-not-closed",
            `Source position ${sourceSlot.evalId} #${sourceSlot.attemptOrdinal + 1} does not have one exact target.`,
          ),
        );
      if (targetSlot.stateful === true) {
        return yield* Effect.fail(
          adoptionError(
            "state-adoption-unsupported",
            `Target ${targetSlot.experimentId}/${targetSlot.evalId} requires Sandbox State.`,
          ),
        );
      }
      seen.add(key);
      const sourceMembers = run.value.members.filter((member) => member.document.slotId === sourceSlot.slotId);
      const sourceMember = sourceMembers[0];
      if (sourceMembers.length !== 1 || sourceMember?.attempt === undefined)
        return yield* Effect.fail(
          adoptionError(
            input.intent === "rename" ? "rename-run-not-closed" : "accept-run-not-closed",
            `Source position ${sourceSlot.evalId} #${sourceSlot.attemptOrdinal + 1} has no unique published Attempt.`,
          ),
        );
      const source = yield* resolveAdoptionAttempt(input.reader, sourceMember.attempt);
      if (
        input.intent === "rename" &&
        (!hasProvenNoExperimentHooks(run.value.document.context) || !hasProvenNoExperimentHooks(source.originContext))
      )
        return yield* Effect.fail(
          adoptionError(
            "rename-behavior-unproven",
            `Source locator ${source.locator.text} has opaque or unknown Experiment hook declarations; pure rename cannot be proven.`,
          ),
        );
      if (source.originEvalId !== sourceSlot.evalId || source.originAttempt !== sourceSlot.attemptOrdinal)
        return yield* Effect.fail(sourceCoreInvalid("Source Member does not retain its exact origin position."));
      if (input.intent === "rename" && targetSlot.executionIdentityDigest !== sourceSlot.executionIdentityDigest) {
        const identity = yield* readIdentityExplanation({
          reader: input.reader,
          historical: run.value,
          evalId: targetSlot.evalId,
          current: targetSlot.identityManifest,
        });
        if (
          executionDigestForManifestOrigin(targetSlot, input.sourceRun.experimentId, identity.historical) !==
          sourceSlot.executionIdentityDigest
        ) {
          const explanation = identity.explanation;
          const summary =
            explanation?.kind === "changed"
              ? formatIdentityExplanation(explanation)[0]
              : explanation?.kind === "unexplained"
                ? explanation.diagnostic.summary
                : undefined;
          const guidance = `To adopt only the unchanged Attempts into "${input.target.experimentId}", pass their locators to niceeval exp accept @<locator>... --to ${input.target.experimentId}.`;
          const detail =
            summary !== undefined
              ? `Source locator ${source.locator.text} has changed or unprovable execution identity (${summary}); rename cannot adopt it. ${guidance}`
              : `Source locator ${source.locator.text} has changed or unprovable execution identity; rename cannot adopt it. ${guidance}`;
          return yield* Effect.fail(
            new ExplicitAdoptionError("rename-identity-mismatch", detail, [
              executionIdentityComparison({
                source: sourceSlot.executionIdentityDigest,
                target: targetSlot.executionIdentityDigest,
                explanation,
              }),
            ]),
          );
        }
      }
      if (input.intent === "rename" && targetSlot.evaluationKind === "score") {
        const facts = yield* readAdoptionAttemptFacts(input.reader, source);
        if (!facts.scoreComplete)
          return yield* Effect.fail(
            adoptionError(
              "adoption-source-verdict-ineligible",
              `Source locator ${source.locator.text} has incomplete score.`,
            ),
          );
      }
      const member = yield* prepareExplicitAdoptionMember({
        intent: input.intent,
        reader: input.reader,
        target: input.target,
        source,
        evalId: sourceSlot.evalId,
        attempt: sourceSlot.attemptOrdinal,
        operatorReason: input.operatorReason,
      });
      members.push({ evalId: sourceSlot.evalId, attempt: sourceSlot.attemptOrdinal, member });
    }
    return { sourceRun: input.sourceRun, members };
  });
}
