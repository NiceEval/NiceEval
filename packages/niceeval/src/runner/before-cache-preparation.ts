import type { ExpPrepareObservation } from "../experiment/host/cli/output-protocol.ts";
import { beforeCacheReplacementWarnings, type BeforeCachePosition } from "./before-cache-collisions.ts";
import { randomUUID } from "node:crypto";
import { Cause, Clock, Deferred, Effect, Exit, Result, Option, Semaphore, Scope } from "effect";
import type { DiagnosticCause, JsonValue, ScopedFeedback } from "../shared/types.ts";
import {
  mergeSandboxActionState,
  sandboxActionStateCovers,
  sandboxStepExecutionOf,
  type SandboxActionState,
} from "../sandbox/action.ts";
import { beforeCacheReplacementScope } from "../sandbox/before-cache-replacement.ts";
import { sandboxCapabilities, providerBoundaryEffect } from "../sandbox/backend.ts";
import type { MaterializedSandboxCase } from "../sandbox/case-types.ts";
import { createSandboxCommandTarget } from "../sandbox/operations.ts";
import {
  sandboxProviderBindingOf,
  type BeforeCacheArtifact,
  type BeforeCachePreparationContext,
  type BeforeCachePreparer,
} from "../sandbox/layer.ts";
import { liveSandboxRuntimeServices, type SandboxRuntimeMaterializeInput } from "../sandbox/runtime.ts";
import type { ScheduledSandboxBefore } from "../sandbox/link.ts";
import type { LinkedRunPlan } from "../sandbox/plan.ts";
import { plannedAgentDerivedNode, type PlannedAgentDerivedNode } from "../sandbox/remote-snapshot/agent-derived.ts";
import { snapshotRestoreDiagnostic } from "../sandbox/remote-snapshot/failure.ts";
import { ArtifactPrepareCoordinator, runAgentInstall, verifySandboxTargetPlatform } from "../agents/provisioner.ts";
import type { BuildKey } from "../sandbox/identity.ts";
import type { Attempt } from "./types.ts";
import { cacheKey } from "./fingerprint.ts";
import { executeSandboxAction } from "./attempt.ts";
import { plannedBeforeCacheActions, beforeCacheStep, type PlannedBeforeCacheAction } from "./before-cache-plan.ts";

export interface PreparedBeforeCacheUse {
  readonly context: BeforeCachePreparationContext;
  readonly artifact: BeforeCacheArtifact | undefined;
  readonly satisfiedActionCount: number;
  readonly agentDerived: boolean;
  readonly degraded:
    | {
        readonly reason: string;
        readonly detail: string;
        readonly operationId: string;
        readonly diagnosticKey: string | undefined;
        readonly nodes: readonly {
          readonly key: string;
          readonly actionId: string;
          readonly owner: string;
          readonly reason: string;
          readonly detail: string;
          readonly causes?: readonly DiagnosticCause[];
        }[];
      }
    | undefined;
}

export interface BeforeCachePreparationResult {
  readonly preparedByPair: ReadonlyMap<string, PreparedBeforeCacheUse>;
  readonly failuresByPair: ReadonlyMap<string, Error>;
  readonly summary: BeforeCachePreparationSummary;
  readonly diagnostics: readonly BeforeCachePreparationDiagnostic[];
}

export interface BeforeCachePreparationDiagnostic {
  readonly key: string;
  readonly message: string;
  readonly experimentIds: readonly string[];
  readonly causes?: readonly DiagnosticCause[];
}

export interface BeforeCachePreparationSummary {
  readonly total: number;
  readonly hit: number;
  readonly prepared: number;
  readonly degraded: number;
  readonly failed: number;
}

export const SANDBOX_BEFORE_CACHE_ACTIVITY = "sandbox.before-cache.prepare" as const;

interface BeforeCachePreparationActivityBase {
  readonly id: string;
  readonly key: typeof SANDBOX_BEFORE_CACHE_ACTIVITY;
  readonly provider: string;
  readonly experimentId: string;
  readonly evalId: string;
  /** Every Experiment and Eval pair waiting for this node; the named pair is the first of them. */
  readonly pairs: number;
  /** Attempts of those pairs that cannot start before this node settles. */
  readonly attempts: number;
  readonly actionCount: number;
  readonly prepare?: ExpPrepareObservation | undefined;
  readonly sandbox?: { readonly provider: string; readonly nativeInstanceId: string | undefined } | undefined;
}

export type BeforeCachePreparationActivityEvent = PreparationNodeActivityEvent | PreparationBaseActivityEvent;

/** Identifying the Base image, which can mean pulling it. Reported only when it takes long enough to notice. */
type PreparationBaseActivityEvent = BeforeCachePreparationActivityBase &
  (
    | { readonly status: "started"; readonly phase: "base" }
    | { readonly status: "done"; readonly outcome: "base-resolved"; readonly durationMs: number }
  );

type PreparationNodeActivityEvent =
  | (BeforeCachePreparationActivityBase & {
      readonly status: "started";
      readonly phase: "lookup";
    })
  | (BeforeCachePreparationActivityBase & {
      readonly status: "progress";
      readonly phase: "materialize" | "action" | "capture" | "provider" | "waiting";
      readonly actionIndex: number;
      readonly actionId: string;
      readonly detail: string | undefined;
    })
  | (BeforeCachePreparationActivityBase & {
      readonly status: "done";
      readonly outcome: "hit" | "prepared" | "continued" | "degraded";
      readonly durationMs: number;
    })
  | (BeforeCachePreparationActivityBase & {
      readonly status: "failed";
      readonly outcome: "failed";
      readonly durationMs: number;
    });

export interface PrepareBeforeCachesOptions {
  readonly runIds: ReadonlyMap<string, string>;
  readonly projectName?: string | undefined;
  readonly onWarning: (warning: ReturnType<typeof beforeCacheReplacementWarnings>[number]) => void;
  readonly signal: AbortSignal | undefined;
  readonly onActivity: (event: BeforeCachePreparationActivityEvent) => void;
  readonly onPairReady?:
    | ((
        pairKey: string,
        prepared: PreparedBeforeCacheUse | undefined,
        failure: Error | undefined,
      ) => Effect.Effect<void>)
    | undefined;
  readonly maxConcurrency: number;
  readonly artifactPrepare: ArtifactPrepareCoordinator;
  /**
   * Waits for the builds one Attempt's plan needs and holds their use in the caller's Scope.
   * `undefined` means a build failed; dispatch reports that failure for every dependent pair.
   */
  readonly awaitBuilds?:
    | ((attempt: Attempt) => Effect.Effect<ReadonlyMap<BuildKey, JsonValue> | undefined, Error, Scope.Scope>)
    | undefined;
}

/** An author action failed once for every pair whose prefix contains it. */
export class BeforeCacheActionFailed extends Error {
  constructor(actionId: string, pairs: number, attempts: number, cause: Error) {
    super(
      `Before action ${JSON.stringify(actionId)} failed, so ${counted(pairs, "Eval pair")} ` +
        `(${counted(attempts, "Attempt")}) did not start: ${cause.message}`,
      { cause },
    );
    this.name = "BeforeCacheActionFailed";
  }
}

/** Identifying a Base is normally instant; a slow one must say what its Attempts are waiting for. */
function reportSlowBase<A, E>(
  resolve: Effect.Effect<A, E>,
  activity: BeforeCachePreparationActivityBase,
  onActivity: PrepareBeforeCachesOptions["onActivity"],
): Effect.Effect<A, E> {
  return Effect.scoped(
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      let reported = false;
      yield* Effect.sleep("1 second").pipe(
        Effect.andThen(
          Effect.sync(() => {
            reported = true;
            onActivity({ ...activity, status: "started", phase: "base" });
          }),
        ),
        Effect.forkScoped,
      );
      const settled = yield* Effect.exit(resolve);
      const durationMs = (yield* Clock.currentTimeMillis) - startedAt;
      if (reported)
        onActivity(
          Exit.isSuccess(settled)
            ? { ...activity, status: "done", outcome: "base-resolved", durationMs }
            : { ...activity, status: "failed", outcome: "failed", durationMs },
        );
      return yield* settled;
    }),
  );
}

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Limits and node numbers span the Invocation even though each build group prepares its own graph. */
interface PreparationInvocation {
  readonly id: string;
  readonly baseGate: Semaphore.Semaphore;
  readonly lookupGate: Semaphore.Semaphore;
  readonly globalGate: Semaphore.Semaphore;
  readonly laneGates: Map<string, Semaphore.Semaphore>;
  readonly outcomes: Map<string, PreparationOutcome>[];
  readonly nodes: Map<string, PreparationNode>[];
  readonly attemptsByPair: ReadonlyMap<string, number>;
  nodeCount: number;
}

type PreparationOutcome = "hit" | "prepared" | "continued" | "degraded" | "failed";

interface PreparationNode {
  readonly number: number;
  readonly key: string;
  readonly parentKey: string | undefined;
  readonly representative: Attempt;
  readonly recordRunId: string;
  readonly plan: Extract<LinkedRunPlan, { readonly _tag: "Sandbox" }>;
  readonly preparer: BeforeCachePreparer<void>;
  readonly context: BeforeCachePreparationContext;
  readonly planned: PlannedBeforeCacheAction | PlannedAgentDerivedNode;
  readonly actionIndex: number;
  readonly executionDomainId: string | undefined;
  readonly laneKey: string;
  readonly laneLimit: number;
}

interface PreparationTarget {
  readonly finalKey: string;
  readonly pairKeys: string[];
}

type PreparationWorkResult =
  | { readonly outcome: "hit" | "prepared"; readonly artifact: BeforeCacheArtifact }
  | { readonly outcome: "continued"; readonly artifact: BeforeCacheArtifact | undefined }
  | {
      readonly outcome: "degraded";
      readonly reason: string;
      readonly detail: string;
      readonly operationId: string;
      readonly causes?: readonly DiagnosticCause[];
      readonly failedRestore?: true;
    };

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

/**
 * Runtime env/stdin on an exec step can carry credentials. Until action
 * declarations carry an explicit non-sensitive proof, such actions sever
 * reusable before-cache lineage (shared by planning and execution).
 */
export function hasDynamicExecCacheBarrier(
  entry: Extract<ScheduledSandboxBefore, { readonly kind: "action" }>,
): boolean {
  return entry.data.steps.some((step) => {
    const execution = sandboxStepExecutionOf(step);
    return execution.kind === "exec" && (execution.input.stdin !== undefined || execution.input.env !== undefined);
  });
}

export function continuousEligibleActions(
  plan: Extract<LinkedRunPlan, { readonly _tag: "Sandbox" }>,
  coverage: SandboxActionState,
): readonly Extract<ScheduledSandboxBefore, { readonly kind: "action" }>[] {
  const pair = plan.pair;
  if (pair.setupHooks.length > 0 || pair.teardownHooks.length > 0 || pair.pluginLifecycles.length > 0) return [];

  const eligible: Extract<ScheduledSandboxBefore, { readonly kind: "action" }>[] = [];
  let cumulative: SandboxActionState | undefined;
  for (const entry of pair.before) {
    if (entry.kind !== "action" || entry.owner.kind === "agent") break;
    if (hasDynamicExecCacheBarrier(entry)) break;
    cumulative = mergeSandboxActionState(cumulative, entry.data.plan.state);
    if (!sandboxActionStateCovers(coverage, cumulative)) break;
    eligible.push(entry);
  }
  return eligible;
}

function preparationActionId(node: PreparationNode): string {
  return "entry" in node.planned ? node.planned.entry.data.plan.id : "niceeval.agent-install";
}

function preparationFeedback(progress: (message: string) => void): ScopedFeedback {
  const feedback: ScopedFeedback = {
    progress: ({ message }) => progress(message),
    diagnostic: () => undefined,
  };
  return feedback;
}

function interruptOnAbort(signal: AbortSignal): Effect.Effect<never> {
  return Effect.callback<never>((resume) => {
    const onAbort = () => resume(Effect.interrupt);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });
}

function lookupPreparationNode(
  node: PreparationNode,
  reserve: boolean,
): Effect.Effect<PreparationWorkResult | undefined, Error, Scope.Scope> {
  return Effect.gen(function* () {
    const preparation = node.preparer;
    const lookup = yield* preparation
      .lookup(undefined, node.context, [beforeCacheStep(node.planned)], { reserve })
      .pipe(Effect.mapError(asError));
    if (lookup._tag === "Miss") return undefined;
    if (lookup._tag === "Degraded")
      return {
        outcome: "degraded" as const,
        reason: lookup.reason,
        detail: lookup.detail,
        operationId: `before-cache-${randomUUID()}`,
      };
    const artifact = lookup.artifact;
    if (
      artifact.beforeCacheKey !== node.key ||
      artifact.declarationDigest !== node.planned.declaration.declarationDigest
    ) {
      return yield* Effect.fail(new Error("Provider returned a before-cache artifact outside the requested lineage."));
    }
    return {
      artifact,
      outcome: "hit" as const,
    };
  });
}

function materializePreparationNode(
  node: PreparationNode,
  parent: BeforeCacheArtifact | undefined,
  onProgress: (
    phase: "materialize" | "action" | "capture" | "provider",
    actionIndex: number,
    actionId: string,
    detail?: string,
  ) => void,
  inherited: MaterializedSandboxCase | undefined,
  onPrepared: (result: PreparationWorkResult, staging: MaterializedSandboxCase) => Effect.Effect<void>,
  artifactPrepare: ArtifactPrepareCoordinator,
  publish: boolean,
  onSandbox: (staging: MaterializedSandboxCase) => void,
  invocationSignal: AbortSignal | undefined,
  waiting: { readonly pairs: number; readonly attempts: number },
): Effect.Effect<PreparationWorkResult, Error, Scope.Scope> {
  return Effect.gen(function* () {
    const preparation = node.preparer;
    const runScope = yield* Effect.scope;
    if (node.parentKey !== undefined && parent === undefined && inherited === undefined) {
      return yield* Effect.fail(new Error(`Before cache node ${node.key} became ready without its parent artifact.`));
    }
    {
      const candidate = node.planned;
      const actionIndex = node.actionIndex;
      const actionId = preparationActionId(node);
      const feedback = preparationFeedback((message) => onProgress("provider", actionIndex, actionId, message));
      onProgress("materialize", actionIndex, actionId);
      const captured = yield* Effect.scoped(
        Effect.gen(function* () {
          const signal = yield* Effect.abortSignal;
          const runtimeInput: SandboxRuntimeMaterializeInput = {
            preparesPrefix: true,
            runId: node.recordRunId,
            attemptId: undefined,
            creationEvalId: undefined,
            sandboxLabels: node.representative.run.sandboxLabels,
            projectName: node.context.projectName,
            plan: node.plan,
            evalId: node.representative.evalDef.id,
            deadline: { _tag: "Unlimited" },
            feedback,
            signal,
            hookContext: {
              experimentId: node.plan.pair.experimentId,
              evalGroup:
                node.representative.evalDef.evalGroup === undefined
                  ? undefined
                  : {
                      id: node.representative.evalDef.evalGroup.id,
                      definitionHash: node.representative.evalDef.evalGroup.definitionHash,
                    },
              signal,
              progress: feedback.progress,
              diagnostic: feedback.diagnostic,
            },
            buildLocators: node.context.buildLocators,
            beforeCachePreparationContext: node.context,
            beforeCacheArtifact: parent,
            agent: node.representative.run.agent?.kind === "sandbox" ? node.representative.run.agent : undefined,
            runTiming: undefined,
            provisionSlot: { _tag: "Detached" },
            admission: { _tag: "Detached" },
            services: liveSandboxRuntimeServices,
            release: { _tag: "Stop" },
          };
          const created =
            inherited === undefined
              ? yield* preparation
                  .materializeFrom(
                    undefined,
                    node.context,
                    "staging",
                    parent === undefined ? { _tag: "Base" } : { _tag: "Artifact", artifact: parent },
                    runtimeInput,
                  )
                  .pipe(Effect.mapError(asError))
              : { _tag: "Materialized" as const, sandbox: inherited, start: { _tag: "Restored" as const } };
          if (created._tag === "Degraded")
            return {
              outcome: "degraded" as const,
              reason: created.reason,
              detail: created.detail,
              operationId: `before-cache-${randomUUID()}`,
              ...(created.causes === undefined ? {} : { causes: created.causes, failedRestore: true as const }),
            };
          const owned = created.sandbox;
          onSandbox(owned);
          if (inherited === undefined)
            yield* Effect.addFinalizer(() => providerBoundaryEffect(() => owned.group.stop()).pipe(Effect.orDie));
          if (parent !== undefined && created.start._tag === "FellBackToBase") {
            const { artifactId, stage } = snapshotRestoreDiagnostic(parent, created.start.reason);
            return {
              outcome: "degraded" as const,
              reason: "parent-unavailable",
              detail:
                `Staging fell back to Base without its parent prefix; restore stage ${stage}; ${created.start.reason}` +
                (artifactId === undefined ? "" : `; selected artifact ${artifactId}`),
              operationId: `before-cache-${randomUUID()}`,
              failedRestore: true as const,
              ...(created.start.causes === undefined ? {} : { causes: created.start.causes }),
            };
          }
          const commandTarget = createSandboxCommandTarget(owned.sandbox);
          const managed = sandboxCapabilities(owned.sandbox).managedProcess;
          const managedProcess = managed._tag === "Supported" ? managed.value : undefined;
          onProgress("action", actionIndex, actionId);
          if ("entry" in candidate) {
            yield* Effect.tryPromise({
              try: () =>
                executeSandboxAction(candidate.entry.data, commandTarget, managedProcess, signal, feedback.progress),
              catch: (cause) => new BeforeCacheActionFailed(actionId, waiting.pairs, waiting.attempts, asError(cause)),
            });
          } else {
            const installed = yield* Effect.result(
              Effect.gen(function* () {
                yield* verifySandboxTargetPlatform(owned.sandbox, node.plan.providerPlan.target.platform);
                yield* runAgentInstall(candidate.installs, candidate.installers, owned.sandbox, {
                  coordinator: Option.some(artifactPrepare),
                  targetPlatform: node.plan.providerPlan.target.platform,
                  signal,
                  progress: feedback.progress,
                });
              }),
            );
            if (Result.isFailure(installed))
              return {
                outcome: "degraded" as const,
                reason: "agent-install-failed",
                detail: "Agent installation or verification failed",
                operationId: `before-cache-${randomUUID()}`,
              };
          }
          if (invocationSignal?.aborted) return yield* Effect.interrupt;
          if (!publish) {
            const result = { outcome: "continued" as const, artifact: parent };
            yield* onPrepared(result, owned);
            return result;
          }
          onProgress("capture", actionIndex, actionId);
          const step = beforeCacheStep(candidate);
          const capture = yield* preparation
            .capture(undefined, node.context, owned, step)
            .pipe(Scope.provide(runScope), Effect.mapError(asError));
          if (capture._tag === "Degraded")
            return {
              outcome: "degraded" as const,
              reason: capture.reason,
              detail: capture.detail,
              operationId: step.operationId,
              ...(capture.causes === undefined ? {} : { causes: capture.causes }),
            };
          const result = { outcome: "prepared" as const, artifact: capture.artifact };
          if (
            result.artifact.beforeCacheKey !== node.key ||
            result.artifact.declarationDigest !== candidate.declaration.declarationDigest
          ) {
            return yield* Effect.fail(new Error("Provider captured an artifact with the wrong before-cache identity."));
          }
          yield* onPrepared(result, owned);
          return result;
        }),
      );
      return captured;
    }
  });
}
/**
 * Compile shared provider-native prefixes and release each pairing independently. Nodes are single-flight by complete BeforeCacheKey. A child becomes
 * ready after its parent's publication completes. A continuing child borrows
 * the parent's live staging while the parent retains its Scope and permits.
 */
const prepareGraph = Effect.fnUntraced(function* (
  attempts: readonly Attempt[],
  buildLocators: ReadonlyMap<BuildKey, JsonValue>,
  invocation: PreparationInvocation,
  options: PrepareBeforeCachesOptions,
): Effect.fn.Return<Omit<BeforeCachePreparationResult, "summary">, Error, Scope.Scope> {
  const nodes = new Map<string, PreparationNode>();
  const outcomes = new Map<string, PreparationOutcome>();
  invocation.nodes.push(nodes);
  invocation.outcomes.push(outcomes);
  const artifactPrepare = options.artifactPrepare;
  const replacementPositions: BeforeCachePosition[] = [];
  const targets = new Map<string, PreparationTarget>();
  const contextsByPair = new Map<string, BeforeCachePreparationContext>();
  const dependents = new Map<string, Map<string, { readonly experimentId: string; readonly evalId: string }>>();
  const preparedByPair = new Map<string, PreparedBeforeCacheUse>();
  const failuresByPair = new Map<string, Error>();
  const groupPairs = new Set(
    attempts.filter(preparesBeforeDispatch).map((attempt) => cacheKey(attempt.run, attempt.evalDef.id)),
  );
  const waitingAttempts = [...groupPairs].reduce(
    (total, pairKey) => total + (invocation.attemptsByPair.get(pairKey) ?? 0),
    0,
  );
  for (const attempt of attempts) {
    const pairKey = cacheKey(attempt.run, attempt.evalDef.id);
    if (!preparesBeforeDispatch(attempt)) continue;
    if (contextsByPair.has(pairKey)) continue;
    const binding = Option.getOrUndefined(sandboxProviderBindingOf(attempt.plan.providerPlan));
    if (binding === undefined || binding.beforeCache._tag !== "RunPrepared") {
      return yield* Effect.fail(new Error("RunPrepared plan has no matching provider binding."));
    }
    const preparation = binding.beforeCache.preparer;
    const runId = options.runIds.get(attempt.run.experimentId);
    if (runId === undefined)
      return yield* Effect.fail(new Error("Before cache preparation has no Record Run identity."));
    const context = Object.freeze({
      providerId: binding.moduleId,
      runId: invocation.id,
      buildLocators,
      ...(options.projectName === undefined ? {} : { projectName: options.projectName }),
      materializeBase: binding.materialize,
    });
    contextsByPair.set(pairKey, context);
    const eligible = yield* Effect.result(
      invocation.baseGate.withPermits(1)(
        reportSlowBase(
          preparation.eligibility(undefined, context),
          {
            id: `before-cache-base-${randomUUID()}`,
            key: SANDBOX_BEFORE_CACHE_ACTIVITY,
            provider: attempt.plan.providerPlan.provider,
            experimentId: attempt.run.experimentId,
            evalId: attempt.evalDef.id,
            pairs: groupPairs.size,
            attempts: waitingAttempts,
            actionCount: 0,
          },
          options.onActivity,
        ),
      ),
    );
    if (Result.isFailure(eligible)) {
      failuresByPair.set(pairKey, asError(eligible.failure));
      continue;
    }
    const eligibility = eligible.success;
    if (eligibility._tag === "Degraded") {
      preparedByPair.set(pairKey, {
        context,
        satisfiedActionCount: 0,
        artifact: undefined,
        agentDerived: false,
        degraded: {
          reason: eligibility.reason,
          detail: eligibility.detail,
          operationId: `before-cache-${randomUUID()}`,
          diagnosticKey: undefined,
          nodes: [],
        },
      });
      continue;
    }
    if (eligibility._tag !== "Eligible") continue;
    const entries = continuousEligibleActions(attempt.plan, eligibility.coverage);
    const planned = plannedBeforeCacheActions(attempt.plan, entries, eligibility);
    if (eligibility.replacementScope !== undefined) {
      for (const action of planned) {
        replacementPositions.push({
          scope: beforeCacheReplacementScope(eligibility.replacementScope, action),
          content: action.key,
          owner: action.declaringOwner,
          experimentId: attempt.run.experimentId,
          actionId: action.entry.id,
        });
      }
    }
    const agent = attempt.run.agent;
    const derived =
      preparation.supportsAgentDerived === true && agent?.kind === "sandbox"
        ? plannedAgentDerivedNode(attempt.plan, eligibility, agent.install, agent.installers, planned.at(-1))
        : undefined;
    const candidates = derived === undefined ? planned : [...planned, derived];
    if (candidates.length === 0) continue;
    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index]!;
      const existing = nodes.get(candidate.key);
      const incoming: PreparationNode = {
        number: existing?.number ?? ++invocation.nodeCount,
        key: candidate.key,
        parentKey: index === 0 ? undefined : candidates[index - 1]!.key,
        representative: attempt,
        recordRunId: runId,
        plan: attempt.plan,
        preparer: preparation,
        context,
        planned: candidate,
        actionIndex: Math.min(index + 1, planned.length),
        executionDomainId: eligibility.replacementScope?.executionDomainId,
        laneKey: attempt.plan.providerPlan.scheduling.lane.key,
        laneLimit: attempt.plan.providerPlan.scheduling.lane.limit,
      };
      let consumers = dependents.get(candidate.key);
      if (consumers === undefined) {
        consumers = new Map();
        dependents.set(candidate.key, consumers);
      }
      consumers.set(pairKey, { experimentId: attempt.run.experimentId, evalId: attempt.evalDef.id });
      if (existing === undefined) {
        nodes.set(candidate.key, incoming);
      } else if (
        existing.parentKey !== incoming.parentKey ||
        existing.planned.declaration.declarationDigest !== incoming.planned.declaration.declarationDigest ||
        existing.plan.providerPlan.provider !== incoming.plan.providerPlan.provider ||
        existing.laneKey !== incoming.laneKey ||
        existing.laneLimit !== incoming.laneLimit
      ) {
        return yield* Effect.fail(
          new Error(
            `Conflicting before-cache node identity for ${candidate.key}; preparation was rejected before I/O.`,
          ),
        );
      }
    }
    const finalKey = candidates.at(-1)!.key;
    const existingTarget = targets.get(finalKey);
    if (existingTarget === undefined) {
      targets.set(finalKey, { finalKey, pairKeys: [pairKey] });
    } else {
      if (!existingTarget.pairKeys.includes(pairKey)) existingTarget.pairKeys.push(pairKey);
    }
  }

  for (const warning of beforeCacheReplacementWarnings(replacementPositions)) options.onWarning(warning);

  // Validate the complete graph before the first provider lookup or materialization.
  for (const node of nodes.values()) {
    const seen = new Set<string>();
    let cursor: PreparationNode | undefined = node;
    while (cursor !== undefined) {
      if (seen.has(cursor.key)) {
        return yield* Effect.fail(
          new Error(`Before cache DAG cycle at ${cursor.key}; preparation was rejected before I/O.`),
        );
      }
      seen.add(cursor.key);
      cursor = cursor.parentKey === undefined ? undefined : nodes.get(cursor.parentKey);
      if (cursor === undefined && node.parentKey !== undefined && !seen.has(node.parentKey)) {
        return yield* Effect.fail(new Error(`Before cache DAG node ${node.key} is not reachable from Base.`));
      }
    }
  }

  const { lookupGate, globalGate, laneGates } = invocation;
  for (const node of nodes.values()) {
    if (!laneGates.has(node.laneKey)) laneGates.set(node.laneKey, Semaphore.makeUnsafe(node.laneLimit));
  }
  type NodeResult = Result.Result<PreparationWorkResult, Error>;
  const completions = new Map<string, Deferred.Deferred<NodeResult>>();
  const retirements = new Map<string, Deferred.Deferred<void>>();
  for (const node of nodes.values()) {
    completions.set(node.key, yield* Deferred.make<NodeResult>());
    retirements.set(node.key, yield* Deferred.make<void>());
  }
  const children = new Map<string, PreparationNode[]>();
  for (const node of nodes.values()) {
    if (node.parentKey === undefined) continue;
    const siblings = children.get(node.parentKey) ?? [];
    siblings.push(node);
    children.set(node.parentKey, siblings);
  }
  for (const siblings of children.values()) siblings.sort((a, b) => a.key.localeCompare(b.key));
  const publicationPoint = (node: PreparationNode): boolean => {
    const next = children.get(node.key) ?? [];
    return (
      !node.preparer.continuesStaging ||
      targets.has(node.key) ||
      next.length !== 1 ||
      next[0]!.planned.declaration.changeFrequency !== node.planned.declaration.changeFrequency
    );
  };
  const terminal = new Map<string, NodeResult>();
  const claimed = new Set<string>();
  const stagingOffers = new Map<string, MaterializedSandboxCase>();
  const coveredPairs = new Set<string>();
  const actionTotal = (node: PreparationNode): number =>
    Math.max(
      ...[...nodes.values()]
        .filter((candidate) =>
          [...dependents.get(candidate.key)!.keys()].some((pair) => dependents.get(node.key)!.has(pair)),
        )
        .map((candidate) => candidate.actionIndex),
    );
  const waitingOn = (node: PreparationNode) => {
    const pairs = dependents.get(node.key)!;
    const attempts = [...pairs.keys()].reduce((total, pair) => total + invocation.attemptsByPair.get(pair)!, 0);
    return { ...pairs.values().next().value!, pairs: pairs.size, attempts };
  };
  const settleCoveredAncestors = (node: PreparationNode): void => {
    for (const pair of dependents.get(node.key)!.keys()) coveredPairs.add(pair);
    let key = node.parentKey;
    while (key !== undefined) {
      const ancestor = nodes.get(key)!;
      if (
        !claimed.has(key) &&
        !outcomes.has(key) &&
        [...dependents.get(key)!.keys()].every((pair) => coveredPairs.has(pair))
      ) {
        outcomes.set(key, "hit");
        const waiting = waitingOn(ancestor);
        const prepare = {
          event: "prepare" as const,
          node: ancestor.number,
          pairings: [...dependents.get(key)!.values()],
          pairingsOmitted: 0,
          attempts: waiting.attempts,
          action: { index: ancestor.actionIndex, total: actionTotal(ancestor), id: preparationActionId(ancestor) },
          elapsedMs: 0,
        };
        const activity = {
          id: randomUUID(),
          key: SANDBOX_BEFORE_CACHE_ACTIVITY,
          provider: ancestor.plan.providerPlan.provider,
          ...waiting,
          actionCount: actionTotal(ancestor),
        };
        options.onActivity({
          ...activity,
          status: "started",
          phase: "lookup",
          prepare: { ...prepare, phase: "lookup" },
        });
        options.onActivity({
          ...activity,
          status: "done",
          outcome: "hit",
          durationMs: 0,
          prepare: { ...prepare, phase: "settled", outcome: "hit" },
        });
      }
      key = ancestor.parentKey;
    }
  };

  const resolveNode = (key: string): Effect.Effect<NodeResult, never, Scope.Scope> =>
    Effect.suspend(() => {
      const completion = completions.get(key)!;
      if (claimed.has(key)) return Deferred.await(completion);
      claimed.add(key);
      const node = nodes.get(key)!;
      const work = Effect.gen(function* () {
        const activity = {
          id: randomUUID(),
          key: SANDBOX_BEFORE_CACHE_ACTIVITY,
          provider: node.plan.providerPlan.provider,
          ...waitingOn(node),
          actionCount: actionTotal(node),
        } as const;
        const actionId = preparationActionId(node);
        const startedAt = Date.now();
        let settlementReason: string | undefined;
        let currentPhase: ExpPrepareObservation["phase"] = "lookup";
        let observedSandbox: BeforeCachePreparationActivityBase["sandbox"];
        const pairings = [...dependents.get(node.key)!.values()];
        const total = actionTotal(node);
        const emit = (event: PreparationNodeActivityEvent) => {
          const nextPhase: ExpPrepareObservation["phase"] =
            event.status === "started"
              ? "lookup"
              : event.status === "done" || event.status === "failed"
                ? "settled"
                : event.phase === "materialize"
                  ? "staging"
                  : event.phase === "capture"
                    ? "publish"
                    : event.phase === "provider"
                      ? currentPhase
                      : event.phase;
          const changed = nextPhase !== currentPhase || event.status !== "progress";
          currentPhase = nextPhase;
          const prepare: ExpPrepareObservation | undefined = changed
            ? {
                event: "prepare",
                node: node.number,
                pairings,
                pairingsOmitted: 0,
                attempts: activity.attempts,
                action: {
                  index: node.actionIndex,
                  total,
                  id: actionId,
                },
                phase: currentPhase,
                elapsedMs: Math.max(0, Date.now() - startedAt),
                ...(event.status === "done" || event.status === "failed"
                  ? {
                      outcome: event.outcome === "prepared" ? "published" : event.outcome,
                      ...(event.outcome === "degraded" || event.outcome === "failed"
                        ? {
                            reason:
                              event.outcome === "failed" ? "action-failed" : (settlementReason ?? "cache-unavailable"),
                          }
                        : {}),
                    }
                  : {}),
              }
            : undefined;
          options.onActivity({ ...event, prepare, sandbox: observedSandbox });
        };
        let finished = false;
        emit({ ...activity, status: "started", phase: "lookup" });
        const finish = (result: NodeResult): Effect.Effect<NodeResult> =>
          Effect.gen(function* () {
            if (options.signal?.aborted) return yield* Effect.interrupt;
            if (finished) return result;
            finished = true;
            terminal.set(node.key, result);
            if (Result.isSuccess(result) && result.success.outcome === "degraded")
              settlementReason = result.success.reason;
            outcomes.set(node.key, Result.isFailure(result) ? "failed" : result.success.outcome);
            const durationMs = Math.max(0, Date.now() - startedAt);
            emit(
              Result.isFailure(result)
                ? { ...activity, status: "failed", outcome: "failed", durationMs }
                : { ...activity, status: "done", outcome: result.success.outcome, durationMs },
            );
            yield* Deferred.succeed(completion, result);
            return result;
          });
        // Every key remains eligible for lookup, including keys which are no
        // longer publication points. A deep hit avoids all ancestor execution.
        const lookup = yield* Effect.result(
          lookupGate.withPermits(1)(lookupPreparationNode(node, publicationPoint(node))),
        );
        if (Result.isFailure(lookup)) return yield* finish(Result.fail(lookup.failure));
        if (lookup.success?.outcome === "hit") {
          settleCoveredAncestors(node);
          return yield* finish(Result.succeed(lookup.success));
        }
        emit({
          ...activity,
          status: "progress",
          phase: "waiting",
          actionIndex: node.actionIndex,
          actionId,
          detail: node.parentKey === undefined ? undefined : preparationActionId(nodes.get(node.parentKey)!),
        });
        const parentResult = node.parentKey === undefined ? undefined : yield* resolveNode(node.parentKey);
        if (parentResult !== undefined && Result.isFailure(parentResult))
          return yield* finish(Result.fail(parentResult.failure));
        if (
          parentResult !== undefined &&
          Result.isSuccess(parentResult) &&
          parentResult.success.outcome === "degraded"
        ) {
          return yield* finish(
            Result.succeed({
              outcome: "degraded",
              reason: "parent-unavailable",
              detail: "Parent before-cache node is unavailable",
              operationId: parentResult.success.operationId,
              ...(parentResult.success.causes === undefined ? {} : { causes: parentResult.success.causes }),
            }),
          );
        }
        if (lookup.success !== undefined) return yield* finish(Result.succeed(lookup.success));
        const parent =
          parentResult !== undefined && Result.isSuccess(parentResult) && parentResult.success.outcome !== "degraded"
            ? parentResult.success.artifact
            : undefined;
        const laneGate = laneGates.get(node.laneKey)!;
        const inherited = stagingOffers.get(node.key);
        stagingOffers.delete(node.key);
        const withGate = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          inherited === undefined ? globalGate.withPermits(1)(laneGate.withPermits(1)(effect)) : effect;
        const result = yield* Effect.result(
          withGate(
            materializePreparationNode(
              node,
              parent,
              (phase, actionIndex, actionId, detail) =>
                emit({
                  ...activity,
                  status: "progress",
                  phase,
                  actionIndex,
                  actionId,
                  detail,
                }),
              inherited,
              (prepared, staging) =>
                Effect.gen(function* () {
                  if (!node.preparer.continuesStaging) return;
                  // A deeper cache hit can skip an entire child branch. Only a
                  // started child has a worker that will signal its retirement.
                  const child = children
                    .get(node.key)
                    ?.find((next) => claimed.has(next.key) && !terminal.has(next.key));
                  if (child === undefined) return;
                  stagingOffers.set(child.key, staging);
                  // Publish the parent before waking the child, while its staging Scope
                  // and both concurrency permits remain owned by this chain.
                  yield* finish(Result.succeed(prepared));
                  // Publication wakes descendants, but does not retire their borrowed
                  // staging. Keep the ancestor Scope open through the entire continuation.
                  yield* Deferred.await(retirements.get(child.key)!);
                }),
              artifactPrepare,
              publicationPoint(node),
              (staging) => {
                observedSandbox = {
                  provider: node.plan.providerPlan.provider,
                  nativeInstanceId: staging.sandbox.nativeInstanceId ?? staging.sandbox.sandboxId,
                };
              },
              options.signal,
              activity,
            ),
          ),
        );
        return yield* finish(result);
      }).pipe(Effect.ensuring(Deferred.succeed(retirements.get(node.key)!, undefined)));
      return Effect.forkScoped(work).pipe(Effect.andThen(Deferred.await(completion)));
    });

  const diagnostics = new Map<string, BeforeCachePreparationDiagnostic & { experimentIds: string[] }>();
  const settleTarget = Effect.fnUntraced(function* (target: PreparationTarget) {
    const result = terminal.get(target.finalKey)!;
    if (Result.isFailure(result)) {
      for (const pairKey of target.pairKeys) failuresByPair.set(pairKey, result.failure);
      for (const pairKey of target.pairKeys)
        yield* options.onPairReady?.(pairKey, undefined, result.failure) ?? Effect.void;
      return;
    }
    let cursor: PreparationNode | undefined = nodes.get(target.finalKey);
    let use: Omit<PreparedBeforeCacheUse, "context"> = {
      satisfiedActionCount: 0,

      artifact: undefined,
      degraded: undefined,
      agentDerived: false,
    };
    let diagnosticKey: string | undefined;
    const degradedNodes: NonNullable<NonNullable<PreparedBeforeCacheUse["degraded"]>["nodes"]>[number][] = [];
    while (cursor !== undefined) {
      const ancestor = terminal.get(cursor.key)!;
      if (
        Result.isSuccess(ancestor) &&
        ancestor.success.outcome !== "degraded" &&
        ancestor.success.outcome !== "continued"
      ) {
        use = {
          artifact: ancestor.success.artifact,
          satisfiedActionCount: cursor.actionIndex,
          agentDerived: "installs" in cursor.planned,
          degraded: undefined,
        };
        break;
      }
      if (Result.isSuccess(ancestor) && ancestor.success.outcome === "degraded") {
        const planned = cursor.planned;
        if (ancestor.success.reason === "ledger-unavailable")
          diagnosticKey = `before-cache-ledger:${JSON.stringify([cursor.context.providerId, cursor.executionDomainId ?? cursor.key])}`;
        else if (ancestor.success.failedRestore) diagnosticKey = ancestor.success.operationId;
        degradedNodes.push({
          key: cursor.key,
          actionId: "entry" in planned ? planned.entry.id : "niceeval.agent-install",
          owner: "entry" in planned ? `${planned.entry.owner.kind}:${planned.entry.owner.id}` : "agent",
          reason: ancestor.success.reason,
          detail: ancestor.success.detail,
          ...(ancestor.success.causes === undefined ? {} : { causes: ancestor.success.causes }),
        });
      }
      cursor = cursor.parentKey === undefined ? undefined : nodes.get(cursor.parentKey);
    }
    if (result.success.outcome === "degraded")
      use = {
        ...use,
        degraded: {
          reason: result.success.reason,
          detail: result.success.detail,
          operationId: result.success.operationId,
          diagnosticKey,
          nodes: degradedNodes.reverse(),
        },
      };
    for (const pairKey of target.pairKeys)
      preparedByPair.set(pairKey, { ...use, context: contextsByPair.get(pairKey)! });
    for (const pairKey of target.pairKeys)
      yield* options.onPairReady?.(pairKey, preparedByPair.get(pairKey), undefined) ?? Effect.void;
  });
  for (const attempt of attempts) {
    const pairKey = cacheKey(attempt.run, attempt.evalDef.id);
    if (![...targets.values()].some((target) => target.pairKeys.includes(pairKey)))
      yield* options.onPairReady?.(pairKey, preparedByPair.get(pairKey), failuresByPair.get(pairKey)) ?? Effect.void;
  }
  yield* Effect.forEach(
    [...targets.values()],
    (target) => resolveNode(target.finalKey).pipe(Effect.andThen(settleTarget(target))),
    { concurrency: "unbounded", discard: true },
  );

  for (const node of nodes.values()) {
    const result = terminal.get(node.key)!;
    if (result === undefined) continue;
    if (
      Result.isFailure(result) ||
      result.success.outcome !== "degraded" ||
      (result.success.reason !== "ledger-unavailable" && !result.success.failedRestore)
    )
      continue;
    const key =
      result.success.reason === "ledger-unavailable"
        ? `before-cache-ledger:${JSON.stringify([node.context.providerId, node.executionDomainId ?? node.key])}`
        : result.success.operationId;
    let diagnostic = diagnostics.get(key);
    if (diagnostic === undefined) {
      diagnostic = {
        key,
        message: `Before cache degraded: ${result.success.reason}; ${result.success.detail}`,
        ...(result.success.causes === undefined ? {} : { causes: result.success.causes }),
        experimentIds: [],
      };
      diagnostics.set(key, diagnostic);
    }
    for (const consumer of dependents.get(node.key)!.values()) {
      if (!diagnostic.experimentIds.includes(consumer.experimentId))
        diagnostic.experimentIds.push(consumer.experimentId);
    }
  }
  return { preparedByPair, failuresByPair, diagnostics: [...diagnostics.values()] };
});

/**
 * Prepares every pair's before prefix ahead of dispatch. A pair whose Base is built waits only for
 * its own builds and image: cache keys contain the Base identity, so different Bases never share a node.
 */
export const prepareBeforeCaches = Effect.fnUntraced(function* (
  attempts: readonly Attempt[],
  options: PrepareBeforeCachesOptions,
): Effect.fn.Return<BeforeCachePreparationResult, Error, Scope.Scope> {
  const attemptsByPair = new Map<string, number>();
  const groups = new Map<string, Attempt[]>();
  for (const attempt of attempts) {
    const pairKey = cacheKey(attempt.run, attempt.evalDef.id);
    attemptsByPair.set(pairKey, (attemptsByPair.get(pairKey) ?? 0) + 1);
    // Pairs without preparation keep an empty group key, so no build or image pull ever delays them here.
    const group = preparesBeforeDispatch(attempt)
      ? JSON.stringify([[...attempt.plan.providerPlan.build.buildKeys].sort(), baseGroupOf(attempt.plan)])
      : "";
    const members = groups.get(group);
    if (members === undefined) groups.set(group, [attempt]);
    else members.push(attempt);
  }
  const permits = Math.max(1, options.maxConcurrency);
  const invocation: PreparationInvocation = {
    // The graphs are shared by every Record Run in this Invocation. Their holds,
    // reservations and disabled-domain state must use that same ownership.
    id: randomUUID(),
    baseGate: yield* Semaphore.make(permits),
    lookupGate: yield* Semaphore.make(permits),
    globalGate: yield* Semaphore.make(permits),
    laneGates: new Map(),
    outcomes: [],
    nodes: [],
    attemptsByPair,
    nodeCount: 0,
  };
  const summary = (): BeforeCachePreparationSummary => {
    const settled = invocation.outcomes.flatMap((outcomes) => [...outcomes.values()]);
    return {
      total: invocation.nodes.reduce((total, nodes) => total + nodes.size, 0),
      hit: settled.filter((outcome) => outcome === "hit").length,
      prepared: settled.filter((outcome) => outcome === "prepared" || outcome === "continued").length,
      degraded: settled.filter((outcome) => outcome === "degraded").length,
      failed: settled.filter((outcome) => outcome === "failed").length,
    };
  };
  // Successful preparation holds remain owned by the Run through dispatch.
  // On cancellation, close that child Scope before reading the settled facts.
  const preparationScope = yield* Scope.fork(yield* Effect.scope);
  const prepareGroup = Effect.fnUntraced(function* (members: readonly Attempt[]) {
    const first = members[0]!;
    let buildLocators: ReadonlyMap<BuildKey, JsonValue> | undefined = new Map<BuildKey, JsonValue>();
    if (preparesBeforeDispatch(first) && first.plan.providerPlan.build.buildKeys.length > 0)
      buildLocators = options.awaitBuilds === undefined ? undefined : yield* options.awaitBuilds(first);
    if (buildLocators !== undefined)
      return yield* prepareGraph(members, buildLocators, invocation, options).pipe(Scope.provide(preparationScope));
    for (const pairKey of new Set(members.map((attempt) => cacheKey(attempt.run, attempt.evalDef.id))))
      yield* options.onPairReady?.(pairKey, undefined, undefined) ?? Effect.void;
    return undefined;
  });
  const program = Effect.gen(function* () {
    // Each group releases its use of the built Base as soon as its graph has settled.
    const graphs = yield* Effect.forEach(groups.values(), (members) => Effect.scoped(prepareGroup(members)), {
      concurrency: "unbounded",
    });
    const settled = graphs.filter((graph) => graph !== undefined);
    return {
      preparedByPair: new Map(settled.flatMap((graph) => [...graph.preparedByPair])),
      failuresByPair: new Map(settled.flatMap((graph) => [...graph.failuresByPair])),
      summary: summary(),
      diagnostics: mergeDiagnostics(settled.flatMap((graph) => graph.diagnostics)),
    };
  });
  const execution =
    options.signal === undefined ? program : Effect.raceFirst(program, interruptOnAbort(options.signal));
  return yield* execution.pipe(
    Effect.awaitAllChildren,
    Effect.catchCause(
      (cause): Effect.Effect<BeforeCachePreparationResult, Error> =>
        Effect.gen(function* () {
          yield* Scope.close(preparationScope, Exit.failCause(cause));
          if (options.signal?.aborted === true && Cause.hasInterruptsOnly(cause)) {
            return { preparedByPair: new Map(), failuresByPair: new Map(), summary: summary(), diagnostics: [] };
          }
          return yield* Effect.failCause(cause);
        }),
    ),
  );
});

function baseGroupOf(plan: Extract<LinkedRunPlan, { readonly _tag: "Sandbox" }>): string | null {
  const support = Option.getOrUndefined(sandboxProviderBindingOf(plan.providerPlan))?.beforeCache;
  return support?._tag === "RunPrepared" ? (support.preparer.baseGroup?.(undefined) ?? null) : null;
}

type SandboxAttempt = Attempt & { readonly plan: Extract<LinkedRunPlan, { readonly _tag: "Sandbox" }> };

function preparesBeforeDispatch(attempt: Attempt): attempt is SandboxAttempt {
  return (
    attempt.run.sandboxBeforeCache !== "bypass" &&
    attempt.plan._tag === "Sandbox" &&
    attempt.plan.providerPlan.capabilities.beforeCache._tag === "RunPrepared"
  );
}

/** One ledger failure can reach several build groups; it stays one diagnostic. */
function mergeDiagnostics(
  diagnostics: readonly BeforeCachePreparationDiagnostic[],
): readonly BeforeCachePreparationDiagnostic[] {
  const merged = new Map<string, BeforeCachePreparationDiagnostic>();
  for (const diagnostic of diagnostics) {
    const previous = merged.get(diagnostic.key);
    merged.set(
      diagnostic.key,
      previous === undefined
        ? diagnostic
        : { ...previous, experimentIds: [...new Set([...previous.experimentIds, ...diagnostic.experimentIds])] },
    );
  }
  return [...merged.values()];
}
