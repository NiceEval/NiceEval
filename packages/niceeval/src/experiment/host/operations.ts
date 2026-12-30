import type { ExperimentHostRequirements } from "./requirements.ts";
import { getExperimentExecutionSource } from "../../runner/experiment-modules.ts";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { decodeJsonValue } from "../../shared/json-value.ts";

import { Clock, Effect, Exit, Result } from "effect";

import { makeRecordRoot, recordRootPaths, type RecordRoot } from "../../record/platform/root.ts";
import { SqliteRecordError } from "../../record/sqlite/errors.ts";
import { RunStorageError } from "../../run/storage/errors.ts";
import { closeRecordDatabase, openRecordReader, validateExactSchema } from "../../record/sqlite/database.ts";
import { readStateOrigins } from "../../record/sqlite/state-repository.ts";
import type { StateLineage } from "../../state/protocol.ts";
import { ProjectStateDatabase } from "../../record/sqlite/project-state-database.ts";
import { acceptLocators, acceptRun, planAcceptRun, planAcceptLocators } from "../../runner/accept.ts";
import { activateFeedbackSink, type DiagnosticInput, type FeedbackSink } from "../../runner/feedback/sink.ts";
import { computeExitCode } from "../../runner/feedback/json.ts";
import { DiscoveryError, discoverEvals, discoverExperimentSelection } from "../../runner/discover.ts";
import { acquireFreshImportGeneration, type FreshImportGeneration } from "../../fresh-import.ts";
import { resolveExperimentEvals, splitByEvaluationKind } from "../../runner/eval-selection.ts";
import { planProjectTarget, type ProjectTargetPlan } from "../../runner/fingerprint.ts";
import { prepareRunnerRecordReuse, withRunnerCurrentReusePreview } from "../../runner/record.ts";
import { projectCurrentReuseReadback } from "../../runner/reuse-readback.ts";
import { projectTargetPolicyIdentity, type ExecutionReusePlanSlot } from "../../runner/reuse-plan.ts";
import { runEvals } from "../../runner/run.ts";
import { checkBeforeCacheUserDatabase } from "../../runner/before-cache-preflight.ts";
import { analyzeBeforeCacheDryPlan } from "../../runner/before-cache-dry-analysis.ts";
import { previewRegrades, regradePositionsOf } from "../../runner/regrade/before-dispatch.ts";
import type { RegradePreview, UnboundedAssertion } from "../../runner/regrade/position.ts";
import { UserDatabaseUnsupported } from "../../user-database/errors.ts";
import { readCaseLockEffect } from "../../runner/lock.ts";
import { exactProcessState } from "../../runner/node-process-identity.ts";
import { JUnit } from "../../runner/reporters/json.ts";
import { Remote, isRemoteReporter } from "../../runner/reporters/remote.ts";
import { listSessions, showSession, SessionTracker } from "../../runner/session.ts";
import {
  linkRunSandboxes,
  prepareRunSandboxes,
  recommendedConcurrencyForPreparedPairs,
} from "../../runner/sandbox-selection.ts";
import { resolveRunTimeout } from "../../runner/timeout.ts";
import { resolveJudge } from "../../runner/judge-config.ts";
import type { JudgeProvider } from "../../judge/provider.ts";
import { ExperimentRenameError, planExperimentRename, renameExperiment } from "../../runner/rename-experiment.ts";
import {
  resolveSandboxBeforeCache,
  type AgentRun,
  type DiscoveredEval,
  type DiscoveredExperiment,
  type InvocationSummary,
  type SandboxBeforeCache,
} from "../../runner/types.ts";
import { evalPrefixPredicate, experimentOptionValues, matchExperimentSelector } from "../../shared/aggregate.ts";
import { ExperimentEvaluationKindAdmissionError, ExperimentHostError, normalizeExperimentHostCause } from "./types.ts";
import { assembleInvocationCompletion, foldInvocationEvalStats } from "./presentation.ts";
import { firstLine, formatThrown } from "../../util.ts";

import type {
  ExperimentHostCause,
  ExperimentHostAcceptRequest,
  ExperimentHostAcceptRunPlan,
  ExperimentHostAcceptRunRequest,
  ExperimentHostAcceptedAttempt,
  ExperimentHostCatalog,
  ExperimentHostCheckRequest,
  ExperimentHostCheckResult,
  ExperimentHostDryComparison,
  ExperimentHostDryPlan,
  ExperimentHostDrySlot,
  ExpPlanWarning,
  RegradeJudgeCalls,
  ExperimentHostOperation,
  ExperimentHostExperimentSummary,
  ExperimentHostInvocationPlan,
  ExperimentHostInvocationPlanRequest,
  ExperimentHostInvocationPlanResult,
  ExperimentHostInvocationResult,
  ExperimentHostInvocationRunRequest,
  ExperimentHostInvocationShape,
  ExperimentHostInvocationSummary,
  ExperimentHostJsonValue,
  ExperimentHostInvocationStatusList,
  ExperimentHostInvocationStatusListRequest,
  ExperimentHostInvocationStatusShow,
  ExperimentHostInvocationStatusShowRequest,
  ExperimentHostRenamePlan,
  ExperimentHostRenameRequest,
  ExperimentHostRenameResult,
  ExperimentHostRunOverrides,
  ExperimentHostSelectionInput,
  ExperimentHostSelectionProblem,
} from "./types.ts";
import { preflightEvals } from "./preflight.ts";
import { recordSqlitePath } from "../../record/sqlite/project-store.ts";

export function operationError(operation: ExperimentHostOperation, cause: unknown): ExperimentHostError {
  if (cause instanceof ExperimentHostError) return cause;
  const typedCause = normalizeExperimentHostCause(cause);
  return new ExperimentHostError({
    operation,
    code: closedFailureCode(typedCause),
    message: closedFailureMessage(typedCause),
    cause: typedCause,
    comparisons: "comparisons" in typedCause ? typedCause.comparisons : undefined,
  });
}

function closedFailureCode(cause: ExperimentHostCause): string {
  if (cause instanceof DiscoveryError && cause.issues.some(({ code }) => code === "experiment-display-name-invalid"))
    return "experiment-display-name-invalid";
  if ("code" in cause && cause.code === "runner-session-open-failed")
    return closedFailureCode(normalizeExperimentHostCause(cause.cause));
  if ("code" in cause) {
    if (typeof cause.code === "string") return cause.code;
    if (cause.code._tag === "Present" && typeof cause.code.value === "string") return cause.code.value;
  }
  return "experiment-host-operation-failed";
}

/** Preserve one actionable message from the classified Runner failure. */
function closedFailureMessage(cause: ExperimentHostCause): string {
  if ("code" in cause && cause.code === "runner-session-open-failed")
    return closedFailureMessage(normalizeExperimentHostCause(cause.cause));
  const diagnostic = closedRecordDiagnostic(cause);
  if (diagnostic !== undefined) return JSON.stringify(diagnostic);
  if ("message" in cause && cause.message.length > 0) return cause.message;
  if ("issue" in cause && "message" in cause.issue && cause.issue.message.length > 0) return cause.issue.message;
  return firstLine(formatThrown(cause));
}

function closedRecordDiagnostic(cause: ExperimentHostCause): ExperimentHostJsonValue | undefined {
  if (!("code" in cause)) return undefined;
  switch (cause.code) {
    case "runner-record-target-identity-invalid":
      return { code: cause.code, kind: cause.kind, value: cause.value };
    case "runner-record-attempt-publication-failed": {
      const nested = closedRecordDiagnostic(cause.cause) ?? closedDiagnosticMessage(cause.cause);
      return {
        code: cause.code,
        locator: cause.locator,
        ...(nested === undefined ? {} : { cause: nested }),
      };
    }
    case "record-attachment-encode-error":
      return {
        code: cause.code,
        family: cause.family,
        issues: cause.issues.map(({ code, path }) => ({ code, path })),
        schemaIssues: cause.schemaIssues.map(({ path, message }) => ({ path, message })),
      };
    default:
      return undefined;
  }
}

function closedDiagnosticMessage(cause: ExperimentHostCause): Readonly<{ message: string }> | undefined {
  if (!("message" in cause) || cause.message.length === 0) return undefined;
  return { message: cause.message };
}

function closeOperation<A, E, R>(
  operation: ExperimentHostOperation,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, ExperimentHostError, R> {
  return effect.pipe(Effect.mapError((cause) => operationError(operation, cause)));
}

interface ClosedSelection {
  readonly evals: readonly DiscoveredEval[];
  readonly experimentIds: readonly string[];
  readonly experimentEntries: readonly { readonly id: string; readonly path: string }[];
  readonly selections: readonly {
    readonly experiment: DiscoveredExperiment;
    readonly selectedEvalIds: readonly string[];
    readonly selectorEvalIds: readonly string[];
  }[];
}

interface PreparedInvocationState {
  readonly cwd: string;
  readonly evals: readonly DiscoveredEval[];
  readonly runs: readonly AgentRun[];
  readonly config: ExperimentHostInvocationPlanRequest["config"];
  readonly recordRoot: RecordRoot;
  readonly coordinationRoot: string;
  readonly overrides: ExperimentHostRunOverrides;
  readonly shape: ExperimentHostInvocationShape;
  readonly warnings: readonly ExpPlanWarning[];
  consumed: boolean;
}

function stripProviderPrefix(model: string): string | undefined {
  const slash = model.indexOf("/");
  if (slash <= 0) return undefined;
  const bare = model.slice(slash + 1);
  return bare.length > 0 ? bare : undefined;
}

/** Compare an Agent model and effective Judge model for self-preference bias. */
export function isSelfJudgeModelMatch(agentModel: string, judgeModel: string): boolean {
  const left = agentModel.trim().toLowerCase();
  const right = judgeModel.trim().toLowerCase();
  if (left.length === 0 || right.length === 0) return false;
  if (left === right) return true;
  const leftBare = stripProviderPrefix(left);
  if (leftBare !== undefined && leftBare === right) return true;
  const rightBare = stripProviderPrefix(right);
  if (rightBare !== undefined && rightBare === left) return true;
  return false;
}

function declaredExperimentModels(run: Pick<AgentRun, "model" | "models">): readonly string[] {
  const collected: string[] = [];
  if (run.model !== undefined && run.model.trim().length > 0) {
    collected.push(run.model);
  }
  if (run.models !== undefined) {
    for (const role of Object.values(run.models)) {
      if (role.model !== undefined && role.model.trim().length > 0) {
        collected.push(role.model);
      }
    }
  }
  return collected;
}

/** Detect pre-execution configuration risks across planned Experiment × Eval pairs. */
export function collectExpPlanWarnings(input: {
  readonly runs: readonly Pick<
    AgentRun,
    "experimentId" | "model" | "models" | "judge" | "timeoutMs" | "timeoutSource" | "selectedEvalIds"
  >[];
  readonly evals: readonly Pick<DiscoveredEval, "id" | "judge" | "timeoutMs">[];
  readonly configJudge: JudgeProvider | undefined;
  readonly timeoutOverrideMs: number | undefined;
}): readonly ExpPlanWarning[] {
  const evalsById = new Map(input.evals.map((definition) => [definition.id, definition]));
  const warnings: ExpPlanWarning[] = [];
  const seenSelfJudge = new Set<string>();
  const seenTimeout = new Set<string>();

  for (const run of input.runs) {
    const experimentId = run.experimentId;
    if (experimentId === undefined) continue;
    const agentModels = declaredExperimentModels(run);
    const experimentTimeoutMs =
      input.timeoutOverrideMs === undefined && run.timeoutSource !== "flag" ? run.timeoutMs : undefined;

    for (const evalId of run.selectedEvalIds) {
      const evalDef = evalsById.get(evalId);
      if (evalDef === undefined) continue;

      if (agentModels.length > 0) {
        const judgeModel = resolveJudge(run.judge, evalDef.judge, input.configJudge)?.model;
        if (judgeModel !== undefined) {
          const normalizedJudge = judgeModel.trim().toLowerCase();
          const displayJudge = judgeModel.trim();
          for (const agentModel of agentModels) {
            if (!isSelfJudgeModelMatch(agentModel, judgeModel)) continue;
            const normalizedAgent = agentModel.trim().toLowerCase();
            const dedupeKey = JSON.stringify([experimentId, normalizedAgent, normalizedJudge]);
            if (seenSelfJudge.has(dedupeKey)) continue;
            seenSelfJudge.add(dedupeKey);
            warnings.push({
              code: "self-judge",
              experimentId,
              message: `Experiment "${experimentId}" uses model "${agentModel.trim()}" while its effective Judge model is "${displayJudge}"; Judge assertions will suffer self-preference bias.`,
            });
          }
        }
      }

      if (
        experimentTimeoutMs !== undefined &&
        evalDef.timeoutMs !== undefined &&
        experimentTimeoutMs < evalDef.timeoutMs
      ) {
        const dedupeKey = JSON.stringify([experimentId, evalDef.id]);
        if (!seenTimeout.has(dedupeKey)) {
          seenTimeout.add(dedupeKey);
          warnings.push({
            code: "experiment-timeout-shorter-than-eval",
            experimentId,
            evalId: evalDef.id,
            message: `Experiment "${experimentId}" timeoutMs (${experimentTimeoutMs}ms) is shorter than Eval "${evalDef.id}" timeoutMs (${evalDef.timeoutMs}ms) and will truncate it.`,
          });
        }
      }
    }
  }

  return warnings;
}

type PreparedRuns =
  | {
      readonly status: "problem";
      readonly selected: ClosedSelection;
      readonly problem: ExperimentHostSelectionProblem;
    }
  | {
      readonly status: "ready";
      readonly selected: ClosedSelection;
      readonly runs: readonly AgentRun[];
    };

const invocationPlans = new WeakMap<object, PreparedInvocationState>();

function selectionProblem(
  input: ExperimentHostSelectionInput,
  selected: ClosedSelection,
): ExperimentHostSelectionProblem | undefined {
  if (input.experimentIds !== undefined) {
    const missing = input.experimentIds.find(
      (value) =>
        !selected.experimentEntries.some(({ id, path }) =>
          value.endsWith("/") ? path.startsWith(value) : id === value,
        ),
    );
    if (missing !== undefined) {
      return {
        status: "experiment-no-match" as const,
        selector: missing,
        candidates: experimentOptionValues(selected.experimentEntries),
      };
    }
  }
  if (input.experimentSelector !== undefined && selected.selections.length === 0) {
    return {
      status: "experiment-no-match" as const,
      selector: input.experimentSelector,
      candidates: experimentOptionValues(selected.experimentEntries),
    };
  }
  const selectorEvalIds = [...new Set(selected.selections.flatMap((entry) => entry.selectorEvalIds))];
  for (const selector of input.evalSelectors ?? []) {
    if (selectorEvalIds.some((id) => evalPrefixPredicate([selector])(id))) continue;
    return {
      status: "eval-no-match" as const,
      selector,
      experimentIds: selected.selections.map(({ experiment }) => experiment.id),
      candidates: [...selectorEvalIds].sort(),
    };
  }
  if (selected.selections.every((entry) => entry.selectedEvalIds.length === 0)) {
    return {
      status: "empty-selection" as const,
      experimentIds: selected.selections.map(({ experiment }) => experiment.id),
      candidates: [...selected.experimentIds].sort(),
    };
  }
  return undefined;
}

function closeSelection(
  input: ExperimentHostSelectionInput,
  exactCurrentIds?: ReadonlySet<string>,
): Effect.Effect<ClosedSelection, unknown> {
  const selectWith = (generation?: FreshImportGeneration) =>
    Effect.gen(function* () {
      if (
        input.experimentIds !== undefined &&
        (input.experimentIds.length === 0 || input.experimentSelector !== undefined)
      ) {
        return yield* Effect.fail(
          new TypeError("experimentIds must be non-empty and cannot be combined with experimentSelector"),
        );
      }
      const discovered = yield* discoverEvals(input.cwd, { freshImport: undefined, generation });
      const evals =
        input.tag === undefined ? discovered : discovered.filter((definition) => definition.tags?.includes(input.tag!));
      const selectedIdsInput = input.experimentIds;
      const selectorInput = input.experimentSelector;
      function select(
        ids: readonly string[],
        entries: readonly { readonly id: string; readonly path: string }[],
      ): readonly string[] {
        if (exactCurrentIds !== undefined) return ids.filter((id) => exactCurrentIds.has(id));
        if (selectedIdsInput !== undefined) {
          const matches = selectedIdsInput.map((value) =>
            entries.filter(({ id, path }) => (value.endsWith("/") ? path.startsWith(value) : id === value)),
          );
          // A missing option rejects the entire selection before any Experiment import.
          if (matches.some((group) => group.length === 0)) return [];
          return [...new Set(matches.flat().map(({ id }) => id))];
        }
        if (selectorInput === undefined) return ids;
        return matchExperimentSelector(ids, selectorInput, entries);
      }
      const { experiments, experimentIds, entries } = yield* discoverExperimentSelection(input.cwd, {
        freshImport: undefined,
        generation,
        select,
      });
      const selections = experiments.map((experiment) => {
        const selection = resolveExperimentEvals({
          experimentId: experiment.id,
          models: experiment.models,
          tag: input.tag,
          selector: experiment.evals,
          cliPatterns: input.evalSelectors ?? [],
          evals: discovered,

          validateModelRequirements: undefined,
        });
        return {
          experiment,
          selectedEvalIds: selection.selectedEvalIds,
          selectorEvalIds: selection.selectorEvals.map((definition) => definition.id),
        };
      });
      return {
        evals,
        experimentIds,
        experimentEntries: entries,
        selections,
      };
    });
  return Effect.scoped(acquireFreshImportGeneration(input.cwd).pipe(Effect.flatMap(selectWith)));
}

function summaryOfExperiment(
  experiment: DiscoveredExperiment,
  evalIds: readonly string[],
): ExperimentHostExperimentSummary {
  return {
    id: experiment.id,
    displayName: experiment.displayName,
    description: experiment.description,
    adapter: experiment.adapter?.name ?? null,
    models: experiment.models,
    model: experiment.model,
    attempts: experiment.attempts ?? 1,
    evalIds,
    labels: { ...(experiment.labels ?? {}) },
    hasBefore: typeof experiment.before === "function",
    hasAfter: typeof experiment.after === "function",
    sharedStateKey: experiment.sharedState?.key,
  };
}

export function catalog(
  input: ExperimentHostSelectionInput,
): Effect.Effect<ExperimentHostCatalog, ExperimentHostError> {
  return closeOperation(
    "catalog",
    closeSelection(input).pipe(
      Effect.map((selected) => ({
        status: "listed" as const,
        evals: selected.evals.map((definition) => ({
          id: definition.id,
          description: definition.description,
          tags: definition.tags ?? [],
          evaluationKind: definition.evaluationKind,
        })),
        experimentIds: selected.experimentIds,
        experiments: selected.selections.map(({ experiment, selectedEvalIds }) =>
          summaryOfExperiment(experiment, selectedEvalIds),
        ),
      })),
    ),
  );
}

function agentRunFromExperiment(
  experiment: DiscoveredExperiment,
  selectedEvalIds: readonly string[],
  config: ExperimentHostInvocationPlanRequest["config"],
  overrides: ExperimentHostRunOverrides,
  sandboxBeforeCacheOverride: SandboxBeforeCache | undefined,
): AgentRun {
  return {
    adapter: experiment.adapter,
    agent: experiment.adapter?.kind === "custom" ? undefined : experiment.adapter,
    models: experiment.models,
    model: experiment.model,
    reasoningEffort: experiment.reasoningEffort,
    flags: experiment.flags ?? {},
    plugins: experiment.plugins,
    pluginBehavior: undefined,
    attempts: overrides.attempts ?? experiment.attempts ?? 1,
    earlyExit: overrides.earlyExit ?? experiment.earlyExit ?? false,
    sandboxBeforeCache: resolveSandboxBeforeCache(
      sandboxBeforeCacheOverride,
      experiment.sandboxCache,
      config.sandboxCache,
    ),
    sandbox: experiment.sandbox,
    sandboxReuse: experiment.sandboxReuse,
    ...(experiment.diff === undefined ? {} : { diff: experiment.diff }),
    sandboxLabels: experiment.sandboxLabels,
    sharedState: experiment.sharedState,
    state: experiment.state,
    judge: experiment.judge,
    ...resolveRunTimeout(overrides.timeoutMs, experiment.timeoutMs),
    budget: overrides.budget ?? experiment.budget,
    selectedEvalIds,
    experimentId: experiment.id,
    displayName: experiment.displayName,
    experimentBaseDir: experiment.baseDir,
    experimentSourcePath: experiment.sourcePath,
    experimentExecutionSource: getExperimentExecutionSource(experiment, config),
    description: experiment.description,
    labels: experiment.labels,
    maxConcurrency: experiment.maxConcurrency,
    setup: experiment.before,
    teardown: experiment.after,
  };
}

function sandboxBeforeCacheOverrideOf(overrides: ExperimentHostRunOverrides): SandboxBeforeCache | undefined {
  const value: unknown = Reflect.get(overrides, "sandboxBeforeCache");
  if (value === undefined || value === "use" || value === "bypass") return value;
  throw new TypeError('sandboxBeforeCache override must be "use" or "bypass".');
}

export function prepareRuns(
  input: ExperimentHostSelectionInput & {
    readonly config: ExperimentHostInvocationPlanRequest["config"];
    readonly overrides?: ExperimentHostRunOverrides | undefined;
  },
  options: {
    readonly allowEmptySelection: boolean;
    readonly freshImport: boolean;
    readonly exactCurrentIds?: ReadonlySet<string> | undefined;
  } = {
    allowEmptySelection: false,
    freshImport: false,
  },
): Effect.Effect<PreparedRuns, unknown> {
  return closeSelection(input, options.exactCurrentIds).pipe(
    Effect.flatMap((selected): Effect.Effect<PreparedRuns, ExperimentEvaluationKindAdmissionError> => {
      const problem = selectionProblem(input, selected);
      if (problem !== undefined && !(options.allowEmptySelection === true && problem.status === "empty-selection")) {
        return Effect.succeed({ status: "problem", selected, problem } as const);
      }
      const evalsById = new Map(selected.evals.map((definition) => [definition.id, definition]));
      const issues = selected.selections.flatMap(({ experiment, selectedEvalIds }) => {
        const evaluationKinds = splitByEvaluationKind(
          selectedEvalIds.flatMap((id) => {
            const definition = evalsById.get(id);
            return definition === undefined ? [] : [definition];
          }),
        );
        return evaluationKinds.pass.length === 0 || evaluationKinds.score.length === 0
          ? []
          : [
              {
                experimentId: experiment.id,
                passEvalIds: evaluationKinds.pass,
                scoreEvalIds: evaluationKinds.score,
              },
            ];
      });
      if (issues.length > 0) {
        return Effect.fail(
          new ExperimentEvaluationKindAdmissionError({
            code: "experiment-evaluation-kind-mixed",
            message: issues
              .map(
                (issue) =>
                  `Experiment ${JSON.stringify(issue.experimentId)} selects both pass and score Evals. ` +
                  `pass (${issue.passEvalIds.length}): ${issue.passEvalIds.join(", ")}; ` +
                  `score (${issue.scoreEvalIds.length}): ${issue.scoreEvalIds.join(", ")}. ` +
                  "Split the Experiment into one pass Experiment and one score Experiment, or narrow its Eval selection.",
              )
              .join("\n"),
            issues,
          }),
        );
      }
      const overrides = input.overrides ?? {};
      const sandboxBeforeCacheOverride = sandboxBeforeCacheOverrideOf(overrides);
      return Effect.succeed({
        status: "ready",
        selected,
        runs: selected.selections.map(({ experiment, selectedEvalIds }) =>
          agentRunFromExperiment(experiment, selectedEvalIds, input.config, overrides, sandboxBeforeCacheOverride),
        ),
      } as const);
    }),
  );
}

export function check(
  input: ExperimentHostCheckRequest,
): Effect.Effect<ExperimentHostCheckResult, ExperimentHostError> {
  return closeOperation(
    "check",
    Effect.gen(function* () {
      const prepared = yield* prepareRuns(input);
      if (prepared.status === "problem") return prepared.problem;
      yield* preflightEvals(
        input.cwd,
        prepared.selected.evals,
        new Set(prepared.runs.flatMap((run) => run.selectedEvalIds)),
      );
      const pairs = yield* linkRunSandboxes(prepared.selected.evals, prepared.runs, input.cwd);
      if (pairs.some((pair) => pair.evalDef.workspaceAccess?.collection === "required")) {
        yield* prepareRunSandboxes(prepared.selected.evals, prepared.runs, undefined, {
          cwd: input.cwd,
          keepSandbox: undefined,
          configTimeoutMs: input.config.timeoutMs,
        });
      }
      return {
        status: "linked" as const,
        experimentIds: prepared.runs.map((run) => run.experimentId!),
        evalIds: [...new Set(prepared.runs.flatMap((run) => run.selectedEvalIds))],
        pairCount: pairs.length,
      };
    }),
  );
}

/** Session data is intentionally presented as a closed, transient document. */
export function listInvocationStatus(
  input: ExperimentHostInvocationStatusListRequest,
): Effect.Effect<ExperimentHostInvocationStatusList, ExperimentHostError, ProjectStateDatabase> {
  return closeOperation(
    "invocation-status-list",
    listSessions(resolve(input.cwd, ".niceeval"), {
      all: input.all ?? false,
      selector: input.experimentSelector,
      nowMs: undefined,
    }),
  );
}

export function showInvocationStatus(
  input: ExperimentHostInvocationStatusShowRequest,
): Effect.Effect<ExperimentHostInvocationStatusShow, ExperimentHostError, ProjectStateDatabase> {
  return closeOperation(
    "invocation-status-show",
    showSession(resolve(input.cwd, ".niceeval"), input.invocationSelector),
  );
}

function recordRoot(input: ExperimentHostInvocationPlanRequest) {
  // An ordinary Invocation is always anchored to its discovered project. A
  // Query/view source selection belongs to Inspection and can never be
  // promoted to the live writer through this request.
  return makeRecordRoot(resolve(input.cwd, ".niceeval"));
}

function comparisonOf(slot: ExecutionReusePlanSlot): readonly ExperimentHostDryComparison[] {
  return slot.comparisons;
}

function jsonSnapshot(value: unknown): ExperimentHostJsonValue | undefined {
  try {
    return decodeJsonValue(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

function dryPlan(
  displayNames: ExperimentHostDryPlan["displayNames"],
  slots: readonly ExecutionReusePlanSlot[],
  readbacks: readonly ReturnType<typeof projectCurrentReuseReadback>[],
  lockedPairs: readonly string[],
  recoverablePairs: readonly string[],
  evalGroups: ReadonlyMap<string, { readonly id: string; readonly index: number }>,
  stateGroups: ExperimentHostDryPlan["groups"],
  workspaceAccess: ExperimentHostDryPlan["workspaceAccess"],
  beforeCache: ExperimentHostDryPlan["beforeCache"],
  regrade: Pick<ExperimentHostDryPlan, "regradePolicy" | "judgeHeadersNotCompared"> & {
    readonly previews: ReadonlyMap<ExecutionReusePlanSlot, RegradePreview>;
  },
  warnings: readonly ExpPlanWarning[],
): ExperimentHostDryPlan {
  const projected: ExperimentHostDrySlot[] = slots.map((slot) => {
    const evalGroup = evalGroups.get(slot.evalId);
    const target = {
      runId: slot.runId,
      slotId: slot.slotId,
      experimentId: slot.experimentId,
      evalId: slot.evalId,
      executionIdentityDigest: slot.executionIdentityDigest,
      identity: slot.identity,
      evalGroup,
      attempt: slot.attempt,
    };
    if (slot.state === "reuse") {
      return {
        state: "reuse" as const,
        target,
        source: {
          attemptId: slot.source.attemptId,
          originRunId: slot.source.origin.runId,
          originSlotId: slot.source.origin.slotId,
          sourceRunId: slot.source.sourceBarrier.runId,
        },
        comparisons: comparisonOf(slot),
        action: { state: "reuse" as const },
      };
    }
    const preview = regrade.previews.get(slot);
    return {
      state: "gap" as const,
      target,
      reason: slot.reason,
      scope: slot.scope,
      issues: slot.issues.map((issue) => jsonSnapshot(issue) ?? {}),
      comparisons: comparisonOf(slot),
      action:
        preview === undefined || preview.action.state === "reuse" ? { state: "execute" as const } : preview.action,
      regradeBlocks: preview?.blocks ?? [],
    };
  });
  return {
    displayNames,
    regradePolicy: regrade.regradePolicy,
    regradeJudgeCalls: regradeJudgeCallsOf(regrade.previews),
    judgeHeadersNotCompared: regrade.judgeHeadersNotCompared,
    ...(workspaceAccess === undefined || workspaceAccess.size === 0 ? {} : { workspaceAccess }),
    groups: stateGroups,
    policy: projectTargetPolicyIdentity,
    slots: projected,
    readbacks,
    lockedPairs,
    recoverablePairs,
    ...(beforeCache === undefined ? {} : { beforeCache }),
    warnings,
  };
}

function regradeJudgeCallsOf(previews: ReadonlyMap<ExecutionReusePlanSlot, RegradePreview>): RegradeJudgeCalls {
  let atMost: number | null = 0;
  const unbounded = new Map<string, Map<number, UnboundedAssertion>>();
  for (const [{ evalId }, { action, unbounded: assertions }] of previews) {
    if (action.state !== "regrade") continue;
    const count = action.judgeCalls.atMost;
    atMost = atMost === null || count === null ? null : atMost + count;
    for (const assertion of assertions) {
      const known = unbounded.get(evalId) ?? new Map<number, UnboundedAssertion>();
      known.set(assertion.ordinal, assertion);
      unbounded.set(evalId, known);
    }
  }
  return {
    atMost,
    unbounded: [...unbounded].map(([evalId, known]) => ({
      evalId,
      assertions: [...known.values()].sort((left, right) => left.ordinal - right.ordinal),
    })),
  };
}

function dryStateGroups(root: string, target: ProjectTargetPlan) {
  const groups = new Map<string, { experimentId: string; evalGroupId: string; lineages: readonly StateLineage[] }>();
  for (const [key, pair] of target.preparedPairsByKey) {
    const evalGroupId = pair.evalDef.evalGroup?.id;
    if (evalGroupId === undefined) continue;
    const experimentId = pair.run.experimentId;
    groups.set(JSON.stringify([experimentId, evalGroupId]), {
      experimentId,
      evalGroupId,
      lineages: target.stateByPair.get(key)?.bindings.map(({ lineage }) => lineage) ?? [],
    });
  }
  return Effect.try({
    try: (): ExperimentHostDryPlan["groups"] => {
      const path = recordSqlitePath(root);
      if (![...groups.values()].some(({ lineages }) => lineages.length > 0) || !existsSync(path)) {
        return [...groups.values()].map(({ experimentId, evalGroupId, lineages }) => ({
          experimentId,
          evalGroupId,
          state: lineages.map((lineage) => ({ lineage, origin: { kind: "fresh" } })),
        }));
      }
      const reader = openRecordReader(path);
      try {
        reader.db.exec("BEGIN");
        validateExactSchema(reader);
        return [...groups.values()].map(({ experimentId, evalGroupId, lineages }) => ({
          experimentId,
          evalGroupId,
          state: readStateOrigins(reader, lineages),
        }));
      } finally {
        closeRecordDatabase(reader);
      }
    },
    catch: (cause) => cause,
  });
}

export function planInvocation(
  input: ExperimentHostInvocationPlanRequest,
): Effect.Effect<ExperimentHostInvocationPlanResult, ExperimentHostError, ExperimentHostRequirements> {
  return closeOperation(
    "invocation-plan",
    Effect.gen(function* () {
      const prepared = yield* prepareRuns(input);
      if (prepared.status === "problem") {
        return prepared.problem;
      }
      yield* preflightEvals(
        input.cwd,
        prepared.selected.evals,
        new Set(prepared.runs.flatMap((run) => run.selectedEvalIds)),
      );
      const root = recordRoot(input);
      if (Result.isFailure(root)) return yield* Effect.fail(root.failure);
      const config = {
        ...input.config,
        ...(input.config.reporters === undefined ? {} : { reporters: [...input.config.reporters] }),
      };
      const overrides = { ...(input.overrides ?? {}) };
      const target = yield* planProjectTarget(prepared.selected.evals, prepared.runs, config.timeoutMs, {
        cwd: input.cwd,
        configJudge: config.judgeProvider,
        keepSandbox: overrides.keepSandbox,
      });
      const maxConcurrency =
        overrides.maxConcurrency ??
        config.maxConcurrency ??
        recommendedConcurrencyForPreparedPairs([...target.preparedPairsByKey.values()]);
      const maxBuildConcurrency = overrides.maxBuildConcurrency ?? config.maxBuildConcurrency ?? 2;
      const maxBeforeCacheConcurrency =
        overrides.maxBeforeCacheConcurrency ?? config.maxBeforeCacheConcurrency ?? maxConcurrency;
      if (!Number.isInteger(maxConcurrency) || maxConcurrency <= 0) {
        return yield* Effect.fail(new Error(`maxConcurrency must be a positive integer, got ${maxConcurrency}.`));
      }
      if (!Number.isInteger(maxBuildConcurrency) || maxBuildConcurrency <= 0) {
        return yield* Effect.fail(
          new Error(`maxBuildConcurrency must be a positive integer, got ${maxBuildConcurrency}.`),
        );
      }
      if (!Number.isInteger(maxBeforeCacheConcurrency) || maxBeforeCacheConcurrency <= 0) {
        return yield* Effect.fail(
          new Error(`maxBeforeCacheConcurrency must be a positive integer, got ${maxBeforeCacheConcurrency}.`),
        );
      }
      const uniqueEvalIds = new Set(prepared.runs.flatMap((run) => run.selectedEvalIds));
      const totalAttempts = prepared.runs.reduce((sum, run) => sum + run.selectedEvalIds.length * run.attempts, 0);
      const experimentConcurrency = Object.fromEntries(
        prepared.runs.flatMap((run) =>
          run.experimentId !== undefined && run.maxConcurrency !== undefined
            ? [[run.experimentId, run.maxConcurrency] as const]
            : [],
        ),
      );
      const shape: ExperimentHostInvocationShape = {
        experiments: prepared.runs.length,
        evals: uniqueEvalIds.size,
        configurations: prepared.runs.length,
        totalAttempts,
        attempts: Math.max(1, ...prepared.runs.map((run) => run.attempts)),
        maxConcurrency,
        maxBuildConcurrency,
        maxBeforeCacheConcurrency,
        experimentConcurrency,
      };
      const reuse = yield* prepareRunnerRecordReuse({
        manifestsByKey: target.manifestsByKey,
        preparedPairsByKey: target.preparedPairsByKey,
        evals: prepared.selected.evals,
        runs: prepared.runs,
        config: { timeoutMs: config.timeoutMs },
        renamedExecutionsByKey: target.renamedExecutionsByKey,
        attemptIdentitiesByKey: target.attemptIdentitiesByKey,
        rerun: overrides.rerun,
        regrade: overrides.regrade,
        keepSandbox: overrides.keepSandbox,
      });
      const warnings = collectExpPlanWarnings({
        runs: prepared.runs,
        evals: prepared.selected.evals,
        configJudge: config.judgeProvider,
        timeoutOverrideMs: overrides.timeoutMs,
      });
      const previewStartedAt = input.preview === true ? yield* Clock.currentTimeMillis : undefined;
      const preview =
        previewStartedAt !== undefined
          ? yield* Effect.scoped(
              withRunnerCurrentReusePreview({
                recordRoot: root.success,
                startedAt: previewStartedAt,
                evals: prepared.selected.evals,
                runs: prepared.runs,
                reuse,
                use: ({ reusePlan, readReadbacks }) =>
                  Effect.gen(function* () {
                    yield* checkBeforeCacheUserDatabase(target, reusePlan);
                    const readbacks = yield* readReadbacks();
                    const pairs = new Map(
                      reusePlan.slots.map((slot) => [
                        JSON.stringify([slot.experimentId, slot.evalId]),
                        [slot.experimentId, slot.evalId] as const,
                      ]),
                    );
                    const projectDatabaseRoot = recordRootPaths(root.success)?.portableRoot;
                    if (projectDatabaseRoot === undefined)
                      return yield* Effect.fail(new Error("Record root is unavailable."));
                    const caseOwners = yield* Effect.all(
                      [...pairs].map(([key, [experimentId, evalId]]) =>
                        readCaseLockEffect(projectDatabaseRoot, experimentId, evalId).pipe(
                          Effect.catch(() => Effect.succeed(undefined)),
                          Effect.map((record) => {
                            if (record === undefined) return undefined;
                            return { key, state: exactProcessState(record) === "dead" ? "recoverable" : "locked" };
                          }),
                        ),
                      ),
                      { concurrency: "unbounded" },
                    );
                    return dryPlan(
                      new Map(prepared.runs.map(({ experimentId, displayName }) => [experimentId, displayName])),
                      reusePlan.slots,
                      readbacks.map(projectCurrentReuseReadback),
                      caseOwners.flatMap((owner) => (owner?.state === "locked" ? [owner.key] : [])),
                      caseOwners.flatMap((owner) => (owner?.state === "recoverable" ? [owner.key] : [])),
                      new Map(
                        prepared.selected.evals.flatMap((definition) =>
                          definition.evalGroup === undefined
                            ? []
                            : [
                                [
                                  definition.id,
                                  {
                                    id: definition.evalGroup.id,
                                    index: definition.evalGroup.evalIds.indexOf(definition.id),
                                  },
                                ] as const,
                              ],
                        ),
                      ),
                      yield* dryStateGroups(projectDatabaseRoot, target),
                      new Map(
                        prepared.selected.evals.flatMap((definition) =>
                          definition.workspaceAccess === undefined
                            ? []
                            : [
                                [
                                  definition.id,
                                  {
                                    collection: definition.workspaceAccess.collection,
                                    scope: "agent-workspace" as const,
                                    phase: "post-run" as const,
                                  },
                                ] as const,
                              ],
                        ),
                      ),
                      analyzeBeforeCacheDryPlan(target, reusePlan),
                      {
                        regradePolicy: overrides.regrade ?? "auto",
                        judgeHeadersNotCompared: [...target.resolvedJudgesByKey.values()].some(
                          (judge) =>
                            Object.keys(judge?.headers ?? {}).length + Object.keys(judge?.headersEnv ?? {}).length > 0,
                        ),
                        previews: yield* previewRegrades({
                          recordRoot: root.success,
                          positions: regradePositionsOf({
                            slots: reusePlan.gaps,
                            runs: prepared.runs,
                            evals: prepared.selected.evals,
                            judges: target.resolvedJudgesByKey,
                            manifests: target.manifestsByKey,
                          }),
                          settings: {
                            projectRoot: input.cwd,
                            policy: overrides.regrade ?? "auto",
                            pricing: config.pricing,
                            signal: new AbortController().signal,
                          },
                          concurrency: maxConcurrency,
                        }),
                      },
                      warnings,
                    );
                  }),
              }),
            )
          : undefined;

      const plan = Object.freeze({}) as ExperimentHostInvocationPlan;
      invocationPlans.set(plan, {
        cwd: resolve(input.cwd),
        evals: prepared.selected.evals,
        runs: prepared.runs,
        config,
        recordRoot: root.success,
        coordinationRoot: resolve(input.cwd, input.coordinationRoot ?? ".niceeval"),
        overrides,
        shape,
        warnings,
        consumed: false,
      });
      const occurrenceAudits = new Map<string, ExperimentHostJsonValue>();
      for (const pair of target.preparedPairsByKey.values()) {
        for (const occurrence of pair.plugin.occurrences) {
          const audit = jsonSnapshot(occurrence.audit);
          if (audit !== undefined) occurrenceAudits.set(JSON.stringify(audit), audit);
        }
      }
      return {
        status: "ready" as const,
        plan,
        shape,
        experimentIds: prepared.runs.map((run) => run.experimentId!),
        evalIds: [...uniqueEvalIds],
        pluginAudit: { occurrences: [...occurrenceAudits.values()] },
        warnings,
        dry: preview,
      };
    }),
  );
}

function multiplexFeedbackSink(
  feedback: FeedbackSink | undefined,
  session: SessionTracker | undefined,
  isFeedbackStarted: () => boolean,
): FeedbackSink & { readonly takeEarlyDiagnostics: () => readonly DiagnosticInput[] } {
  /** Problems found while the plan is made, such as an archive that cannot be written. */
  let early: DiagnosticInput[] = [];
  const forward = <A extends unknown[]>(method: (sink: FeedbackSink, ...args: A) => void, ...args: A): void => {
    if (!isFeedbackStarted() || feedback === undefined) return;
    method(feedback, ...args);
  };
  return {
    activity: (detail) => forward((sink, value) => sink.activity(value), detail),
    pausePrompt: (text) => {
      if (isFeedbackStarted() && feedback?.pausePrompt) feedback.pausePrompt(text);
      else process.stderr.write(`${text}\n`);
    },
    diagnostic: (input) => {
      if (isFeedbackStarted()) feedback?.diagnostic(input);
      else early.push(input);
    },
    takeEarlyDiagnostics: () => {
      const taken = early;
      early = [];
      return taken;
    },
    interrupted: () => forward((sink) => sink.interrupted()),
    reporterError: (input) => forward((sink, value) => sink.reporterError(value), input),
    failure: (input) => forward((sink, value) => sink.failure(value), input),
    budgetExhausted: (input) => forward((sink, value) => sink.budgetExhausted(value), input),
    kept: (input) => forward((sink, value) => sink.kept(value), input),
    experimentHook: (input) => {
      session?.onInvocationEvent({ type: "experiment-hook", ...input });
      forward((sink, value) => sink.experimentHook(value), input);
    },
    lockWait: (input) => {
      session?.onInvocationEvent({ type: "lock-wait", ...input });
      forward((sink, value) => sink.lockWait(value), input);
    },
    runActivity: (input) => {
      session?.onInvocationEvent({ type: "run-activity", at: Date.now(), ...input });
      forward((sink, value) => sink.runActivity(value), input);
    },
    experimentProgress: (input) => forward((sink, value) => sink.experimentProgress(value), input),
    lifecycle: (event) => {
      if (
        event.type === "attempt:queued" ||
        event.type === "attempt:start" ||
        event.type === "attempt:phase" ||
        event.type === "attempt:progress" ||
        event.type === "attempt:sandbox" ||
        event.type === "attempt:complete" ||
        event.type === "attempt:early-exit"
      ) {
        session?.onInvocationEvent(event);
      }
      forward((sink, value) => sink.lifecycle(value), event);
    },
  };
}

function summaryOf(summary: InvocationSummary): ExperimentHostInvocationSummary {
  const scored = summary.scored ?? 0;
  return {
    total: summary.passed + scored + summary.failed + summary.skipped + summary.errored,
    passed: summary.passed,
    failed: summary.failed,
    scored,
    skipped: summary.skipped,
    errored: summary.errored,
    durationMs: summary.durationMs,
    inputTokens: summary.usage?.inputTokens,
    outputTokens: summary.usage?.outputTokens,
    estimatedCostUSD: summary.estimatedCostUSD,
    beforeCaches: summary.beforeCaches,
  };
}

const recoveryAdvice = (runIds: readonly string[]): string =>
  `After the owner exits, inspect saved coverage and recover unfinished Runs: ${runIds.map((runId) => `niceeval run recover ${runId} --yes`).join("; ")}`;

/** The storage failure that a Runner failure carries, if there is one. */
function storageFailureOf(cause: unknown): SqliteRecordError | RunStorageError | undefined {
  const seen = new Set<unknown>();
  for (
    let link = cause;
    typeof link === "object" && link !== null && !seen.has(link);
    link = Reflect.get(link, "cause")
  ) {
    if (link instanceof SqliteRecordError || link instanceof RunStorageError) return link;
    seen.add(link);
  }
  return undefined;
}

function operationOf(cause: unknown): string {
  const operation = storageFailureOf(cause)?.operation;
  return operation === undefined ? "" : ` (operation: ${operation})`;
}

/**
 * The only place that adds the Runs to a failure, whatever failed after they were created. What the user has to do
 * follows from the Runs that are still open, not from the kind of failure, so the Session is closed first.
 */
function failWithRunRecovery(session: SessionTracker, cause: unknown): Effect.Effect<never, unknown> {
  return session.close({ status: "incomplete" }).pipe(
    Effect.ignore,
    Effect.andThen(
      Effect.suspend(() => {
        const unfinished = session.runsToRecover.map(({ runId }) => runId);
        if (session.runIds.length === 0 || (unfinished.length === 0 && storageFailureOf(cause) === undefined))
          return Effect.fail(cause);
        const { operation, code, message, cause: typed, comparisons } = operationError("invocation-run", cause);
        const advice =
          unfinished.length === 0 ? "All of them are closed and keep their results" : recoveryAdvice(unfinished);
        return Effect.fail(
          new ExperimentHostError({
            operation,
            code,
            message: `${message}${operationOf(cause)}. Invocation Runs: ${session.runIds.join(", ")}. ${advice}`,
            cause: typed,
            comparisons,
          }),
        );
      }),
    ),
  );
}

export function runInvocation(
  input: ExperimentHostInvocationRunRequest,
): Effect.Effect<ExperimentHostInvocationResult, ExperimentHostError, ExperimentHostRequirements> {
  let session: SessionTracker | undefined;
  return Effect.scoped(
    closeOperation(
      "invocation-run",
      Effect.gen(function* () {
        const state = invocationPlans.get(input.plan as object);
        if (state === undefined || state.consumed) {
          return yield* Effect.fail(
            new Error("Experiment Host invocation plan is forged, copied, or already consumed."),
          );
        }
        state.consumed = true;
        let completedSummary: InvocationSummary | undefined;
        const reporters = [
          ...(input.junitPath === undefined
            ? []
            : [
                {
                  reporter: JUnit(input.junitPath),
                  name: "junit",
                  required: true,
                  target: input.junitPath,
                },
              ]),
          ...(state.config.reporters ?? []).map((reporter, index) => ({
            reporter,
            name: `config-reporter-${index}`,
            required: false,
            target: undefined,
          })),
          ...(process.env.NICEEVAL_REPORT_URL?.trim() && !(state.config.reporters ?? []).some(isRemoteReporter)
            ? [
                {
                  reporter: Remote(),
                  name: "env-remote-reporter",
                  required: false,
                  target: undefined,
                },
              ]
            : []),
          {
            name: "experiment-host-summary",
            required: false,
            target: undefined,
            reporter: {
              onInvocationComplete(summary: InvocationSummary) {
                completedSummary = summary;
              },
            },
          },
        ];
        // Session indexing is a Host-owned, project-local observation.  Runner only
        // receives the private tracker mechanism; this enclosing Scope closes its
        // heartbeat worker on success, typed failure, or interruption.
        const projectDatabaseRoot = recordRootPaths(state.recordRoot)?.portableRoot;
        if (projectDatabaseRoot === undefined) return yield* Effect.fail(new Error("Record root is unavailable."));
        const projectStateDatabase = yield* ProjectStateDatabase;
        const tracker = new SessionTracker(projectDatabaseRoot, projectStateDatabase);
        session = tracker;
        const closePortable = projectStateDatabase.closeInvocationPortable(projectDatabaseRoot);
        let sessionClosed = false;
        let userDatabaseRejected = false;
        let feedbackStarted = false;
        let feedbackFinished = false;
        // During failure cleanup, close the worker after the fallback Session close
        // and preserve the original failure.
        yield* Effect.addFinalizer(() =>
          sessionClosed || userDatabaseRejected ? Effect.void : closePortable.pipe(Effect.ignore),
        );
        yield* Effect.addFinalizer(() =>
          sessionClosed ? Effect.void : tracker.close({ status: "incomplete" }).pipe(Effect.ignore),
        );
        yield* Effect.addFinalizer(() =>
          !feedbackStarted || feedbackFinished || input.feedback === undefined
            ? Effect.void
            : Effect.tryPromise({
                try: () => input.feedback!.coordinator.stopDynamic(),
                catch: () => undefined,
              }).pipe(Effect.ignore),
        );
        const feedback = input.feedback?.coordinator;
        const sink = multiplexFeedbackSink(feedback, tracker, () => feedbackStarted);
        const receipt = yield* Effect.acquireUseRelease(
          Effect.sync(() => activateFeedbackSink(sink)),
          () =>
            runEvals({
              projectRoot: state.cwd,
              config: state.config,
              evals: state.evals,
              agentRuns: state.runs,
              reporters,
              maxConcurrency: state.shape.maxConcurrency,
              maxBuildConcurrency: state.shape.maxBuildConcurrency,
              maxBeforeCacheConcurrency: state.shape.maxBeforeCacheConcurrency,
              coordinationRoot: state.coordinationRoot,
              recordRoot: state.recordRoot,
              keepSandbox: state.overrides.keepSandbox,
              observeState: input.feedback?.observeState,
              onRegrade: input.feedback?.onRegrade,
              pauseOnFailure: state.overrides.pauseOnFailure,
              rerun: state.overrides.rerun,
              regrade: state.overrides.regrade,
              session: tracker,
              signal: input.signal,
              onCurrentRecordReusePlan: (current) =>
                Effect.sync(() => {
                  if (feedback === undefined) return;
                  feedback.start({
                    shape: {
                      evals: state.shape.evals,
                      configs: state.shape.configurations,
                      totalAttempts: state.shape.totalAttempts,
                      maxConcurrency: state.shape.maxConcurrency,
                      runIds: current.runIds,
                    },
                    experimentConcurrency: state.shape.experimentConcurrency,
                    experiments: state.runs.map(({ experimentId, displayName }) => ({ experimentId, displayName })),
                    reused: current.reused,
                    regraded: current.regraded,
                    reusedFailures: current.reusedFailures,
                  });
                  feedbackStarted = true;
                  if (feedback.profile === "json") {
                    for (const warning of state.warnings) {
                      feedback.diagnostic({
                        key: `plan-warning:${warning.code}:${warning.experimentId}:${warning.evalId ?? ""}:${warning.message}`,
                        code: warning.code,
                        severity: "warning",
                        message: warning.message,
                        identity: undefined,
                        data: {
                          experimentId: warning.experimentId,
                          ...(warning.evalId === undefined ? {} : { evalId: warning.evalId }),
                        },
                      });
                    }
                  }
                  for (const diagnostic of sink.takeEarlyDiagnostics()) feedback.diagnostic(diagnostic);
                }),
            }).pipe(
              Effect.tapError((cause) =>
                Effect.sync(() => {
                  userDatabaseRejected = cause instanceof UserDatabaseUnsupported;
                }),
              ),
            ),
          (deactivate) => Effect.sync(deactivate),
        ).pipe(
          Effect.onError(() =>
            feedback === undefined || feedbackStarted
              ? Effect.void
              : Effect.promise(() => feedback.finishUnstarted(sink.takeEarlyDiagnostics())),
          ),
        );
        const summary = completedSummary;
        if (summary === undefined) {
          return yield* Effect.fail(new Error("Runner completed without an invocation summary."));
        }
        if (feedback !== undefined && !feedbackStarted) {
          return yield* Effect.fail(new Error("Runner completed without starting Experiment feedback."));
        }
        // An interrupted Invocation closes each Run on its own and finishes even when one of them fails.
        for (const { runId, failure } of tracker.runsToRecover) {
          if (failure === undefined) continue;
          feedback?.diagnostic({
            key: `run-unfinished:${runId}`,
            code: "run-unfinished",
            severity: "error",
            message: `${closedFailureMessage(normalizeExperimentHostCause(failure))}${operationOf(failure)}. ${recoveryAdvice([runId])}`,
            identity: undefined,
            data: { runId },
          });
        }
        const completion = feedback === undefined ? undefined : assembleInvocationCompletion(feedback.state);
        function sessionCompletionStatus() {
          if (completion !== undefined) return completion.status;
          switch (receipt.completion) {
            case "completed":
              return "complete" as const;
            case "interrupted":
              return "interrupted" as const;
            default:
              return "incomplete" as const;
          }
        }
        yield* tracker
          .close({
            status: sessionCompletionStatus(),
            completion,
            receipt,
            completedAt: receipt.completedAt,
          })
          .pipe(
            Effect.onExit((exit) => {
              if (Exit.isFailure(exit)) return Effect.void;
              sessionClosed = true;
              // The Session is already terminal. Report the gate error directly.
              return closePortable.pipe(Effect.mapError((cause) => operationError("invocation-run", cause)));
            }),
          );
        if (feedback !== undefined && completion !== undefined) {
          yield* Effect.tryPromise({
            try: () => feedback.finish({ summary, completion, receipt }),
            catch: (cause) => cause,
          });
          feedbackFinished = true;
        }
        const foldedStats = foldInvocationEvalStats(summary);
        return {
          status: "finished" as const,
          receipt: {
            invocationId: receipt.invocationId,
            createdRunIds: receipt.createdRunIds,
            publicationCutoff: receipt.publicationCutoff,
            startedAt: receipt.startedAt,
            completedAt: receipt.completedAt,
            completion: receipt.completion,
          },
          summary: summaryOf(summary),
          feedback:
            completion === undefined
              ? { kind: "not-requested" as const }
              : {
                  kind: "completed" as const,
                  completion,
                  exitCode: computeExitCode(
                    {
                      ...summary,
                      failed: foldedStats.failed,
                      errored: foldedStats.errored,
                    },
                    completion,
                  ),
                },
        };
      }).pipe(
        Effect.catch((cause) => (session === undefined ? Effect.fail(cause) : failWithRunRecovery(session, cause))),
      ),
    ),
  );
}

export function planRename(
  input: ExperimentHostRenameRequest,
): Effect.Effect<ExperimentHostRenamePlan, ExperimentHostError, ExperimentHostRequirements> {
  return closeOperation(
    "rename-plan",
    planExperimentRename(input).pipe(Effect.map((plan) => ({ ...plan, oldId: plan.oldId ?? null }))),
  );
}

export function applyRename(
  input: ExperimentHostRenameRequest,
): Effect.Effect<ExperimentHostRenameResult, ExperimentHostError, ExperimentHostRequirements> {
  return closeOperation(
    "rename-apply",
    Effect.gen(function* () {
      const outcome = yield* Effect.result(renameExperiment(input));
      if (Result.isFailure(outcome)) {
        if (!(outcome.failure instanceof ExperimentRenameError)) return yield* Effect.fail(outcome.failure);
        const plan = outcome.failure.plan;
        return {
          status: "rejected" as const,
          sourceRunId: plan.sourceRunId,
          oldId: plan.oldId ?? null,
          newId: plan.newId,
          reason: plan.blocked!.reason,
          detail: plan.blocked!.detail,
        };
      }
      const done = outcome.success;
      return {
        status: "done" as const,
        invocationId: done.invocationId,
        runId: done.runId,
        sourceRunId: done.sourceRunId,
        oldId: done.oldId,
        newId: done.newId,
        migrated: done.migrated.map(({ renamedFrom: _, ...entry }) => entry),
      };
    }),
  );
}

export function accept(
  input: ExperimentHostAcceptRequest,
): Effect.Effect<readonly ExperimentHostAcceptedAttempt[], ExperimentHostError, ExperimentHostRequirements> {
  return closeOperation(
    "accept",
    acceptLocators(input).pipe(
      Effect.map((receipts) =>
        receipts.map((receipt) => ({
          invocationId: receipt.invocationId,
          runId: receipt.runId,
          slotId: receipt.slotId,
          locator: receipt.locator,
          sourceLocator: receipt.sourceLocator,
          fingerprint: receipt.fingerprint,
        })),
      ),
    ),
  );
}

export function planRunAccept(
  input: ExperimentHostAcceptRunRequest,
): Effect.Effect<ExperimentHostAcceptRunPlan, ExperimentHostError, ExperimentHostRequirements> {
  return closeOperation(
    "accept",
    planAcceptRun(input).pipe(
      Effect.map((plan) => ({
        sourceRunId: plan.sourceRunId,
        sourceConfirmation: plan.sourceConfirmation,
        members: plan.members.map((member) => ({
          locator: member.locator,
          experimentId: member.experimentId,
          evalId: member.evalId,
          attempt: member.attempt,
          fingerprint: member.fingerprint,
          comparisons: member.comparisons,
        })),
      })),
    ),
  );
}

export function applyRunAccept(
  input: ExperimentHostAcceptRunRequest,
): Effect.Effect<readonly ExperimentHostAcceptedAttempt[], ExperimentHostError, ExperimentHostRequirements> {
  return closeOperation(
    "accept",
    acceptRun(input).pipe(
      Effect.map((receipts) =>
        receipts.map((receipt) => ({
          invocationId: receipt.invocationId,
          runId: receipt.runId,
          slotId: receipt.slotId,
          locator: receipt.locator,
          sourceLocator: receipt.sourceLocator,
          fingerprint: receipt.fingerprint,
        })),
      ),
    ),
  );
}

/** Locator preview shares the exact frozen-reader preflight with formal acceptance. */
export function planLocatorAccept(input: ExperimentHostAcceptRequest) {
  return closeOperation("accept", planAcceptLocators(input));
}
