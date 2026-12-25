import { createHash } from "node:crypto";
import { Data, Effect, Result, Schema, type Cause } from "effect";
import { normalizeExperimentHostCause, type ExperimentHostCause } from "./types.ts";
import { prepareRuns } from "./operations.ts";
import { planPreparedProjectTarget, planProjectTarget } from "../../runner/fingerprint.ts";
import { prepareRunnerRecordReuse } from "../../runner/record/planning.ts";
import { cacheKey } from "../../runner/fingerprint.ts";
import { slotExecutionIdentityDigestHex } from "../../runner/execution-identity.ts";
import { ExecutionIdentityDigestSchema } from "../../record/codec/identifiers.ts";
import { adapterIdentity } from "../../adapter.ts";
import { SandboxPhysicalPlanningError } from "../../sandbox/plan.ts";
import type { Config } from "../../runner/types.ts";
import {
  assessCurrentTargetSlot,
  type CurrentAssessmentAttempt,
  type CurrentAssessmentSource,
  type CurrentAssessmentInput,
  type CurrentTargetSlot,
  type ProjectTargetPolicy,
} from "../../runner/reuse-plan.ts";

export class CurrentTargetUnavailable extends Data.TaggedError("CurrentTargetUnavailable")<{
  readonly code: "current-target-unavailable";
  readonly reason: string;
  readonly cause: ExperimentHostCause | Cause.Cause<ExperimentHostCause>;
}> {}

/** A declared position whose Sandbox could not be planned, so it has no execution identity to compare. */
export interface UnplannedPosition {
  readonly experimentId: string;
  readonly evalId: string;
  readonly attempt: number;
  readonly evaluationKind: CurrentTargetSlot["evaluationKind"];
  readonly blocker: { readonly code: string; readonly summary: string; readonly actions: readonly string[] };
}

export interface FrozenCurrentTarget {
  readonly identity: string;
  readonly policy: ProjectTargetPolicy;
  readonly experiments: readonly {
    readonly experimentId: string;
    readonly adapter: ReturnType<typeof adapterIdentity>;
    readonly model: string | undefined;
    readonly labels: Readonly<Record<string, string | number>>;
  }[];
  readonly slots: readonly CurrentTargetSlot[];
  readonly unplanned: readonly UnplannedPosition[];
}

type PreparedRuns = Extract<Effect.Success<ReturnType<typeof prepareRuns>>, { readonly status: "ready" }>;

const planKey = (experimentId: string, evalId: string) => JSON.stringify([experimentId, evalId]);

/** Eval Group members share one physical Sandbox and State order, so one blocked member blocks its group. */
function blockedPairs(prepared: PreparedRuns, error: SandboxPhysicalPlanningError) {
  const blockers = new Map<string, UnplannedPosition["blocker"]>();
  for (const { pair, providerCode, summary, actions } of error.issues) {
    const blocker = { code: providerCode, summary, actions };
    const group = prepared.selected.evals.find((evalDef) => evalDef.id === pair.evalId)?.evalGroup?.id;
    const members =
      group === undefined
        ? [pair.evalId]
        : prepared.selected.evals.filter((evalDef) => evalDef.evalGroup?.id === group).map((evalDef) => evalDef.id);
    for (const evalId of members) {
      const key = planKey(pair.experimentId, evalId);
      if (!blockers.has(key)) blockers.set(key, blocker);
    }
  }
  return blockers;
}

/** Reading results must not depend on an unavailable Provider: only its own positions lose their comparison. */
const planReadableTarget = Effect.fn("ExperimentHost.planReadableTarget")(function* (
  prepared: PreparedRuns,
  input: { readonly cwd: string; readonly config: Config },
) {
  const plan = (runs: PreparedRuns["runs"]) =>
    planProjectTarget(prepared.selected.evals, runs, input.config.timeoutMs, {
      cwd: input.cwd,
      configJudge: input.config.judgeProvider,
      keepSandbox: undefined,
    });
  const first = yield* Effect.result(plan(prepared.runs));
  if (Result.isSuccess(first))
    return { planned: first.success, runs: prepared.runs, blockers: new Map<string, UnplannedPosition["blocker"]>() };
  if (!(first.failure instanceof SandboxPhysicalPlanningError)) return yield* Effect.fail(first.failure);
  const blockers = blockedPairs(prepared, first.failure);
  const runs = prepared.runs.flatMap((run) => {
    const selectedEvalIds = run.selectedEvalIds.filter((evalId) => !blockers.has(planKey(run.experimentId, evalId)));
    return selectedEvalIds.length === 0 ? [] : [{ ...run, selectedEvalIds }];
  });
  return { planned: yield* plan(runs), runs, blockers };
});

/** Which positions the project declares needs no Sandbox plan, so an unavailable Provider cannot block it. */
export const prepareDeclaredPositions = Effect.fn("ExperimentHost.prepareDeclaredPositions")(function* (input: {
  readonly cwd: string;
  readonly config: Config;
  readonly experimentIds: ReadonlySet<string>;
}): Effect.fn.Return<readonly Position[], CurrentTargetUnavailable> {
  const { cwd, config, experimentIds } = input;
  const prepared = yield* prepareRuns(
    { cwd, config },
    { allowEmptySelection: true, freshImport: false, exactCurrentIds: experimentIds },
  ).pipe(
    Effect.filterOrFail(
      (result) => result.status === "ready",
      (result) => new Error(JSON.stringify(result)),
    ),
    Effect.mapError(normalizeExperimentHostCause),
    Effect.catchCause(targetUnavailable),
  );
  return prepared.runs.flatMap((run) =>
    run.selectedEvalIds.flatMap((evalId) =>
      Array.from({ length: run.attempts }, (_, attempt) => ({ experimentId: run.experimentId, evalId, attempt })),
    ),
  );
});

const targetUnavailable = (cause: Cause.Cause<ExperimentHostCause>) =>
  Effect.fail(new CurrentTargetUnavailable({ code: "current-target-unavailable", reason: String(cause), cause }));

/** No Run/Slot allocation, Record access, occupancy or lifecycle dispatch. */
export const prepareCurrentTarget = Effect.fn("ExperimentHost.prepareCurrentTarget")(function* (input: {
  readonly cwd: string;
  readonly config: Config;
  readonly freshImport: boolean | undefined;
  readonly exactExperimentIds?: ReadonlySet<string> | undefined;
}): Effect.fn.Return<FrozenCurrentTarget, CurrentTargetUnavailable> {
  const candidate = yield* Effect.gen(function* () {
    const prepared = yield* prepareRuns(input, {
      allowEmptySelection: true,
      freshImport: input.freshImport ?? false,
      exactCurrentIds: input.exactExperimentIds,
    });
    if (prepared.status !== "ready") return yield* Effect.fail(new Error(JSON.stringify(prepared.problem)));
    const { planned, runs, blockers } = yield* planReadableTarget(prepared, input);
    const reuse = yield* prepareRunnerRecordReuse({
      manifestsByKey: planned.manifestsByKey,
      preparedPairsByKey: planned.preparedPairsByKey,
      evals: prepared.selected.evals,
      runs,
      config: input.config,
      plannedFingerprints: planned.plannedFingerprints,
      plannedConfigHashes: planned.plannedConfigHashes,
      attemptIdentitiesByKey: planned.attemptIdentitiesByKey,
      renameFingerprintsByKey: planned.renameFingerprintsByKey,

      rerun: undefined,
      keepSandbox: undefined,
    });
    const slots: CurrentTargetSlot[] = [];
    for (const run of runs) {
      for (const definition of prepared.selected.evals.filter((evalDef) => run.selectedEvalIds.includes(evalDef.id))) {
        const slotInput = reuse.slotsByKey.get(cacheKey(run, definition.id))!;
        for (let attempt = 0; attempt < run.attempts; attempt++) {
          const digest = yield* Schema.decodeUnknownEffect(ExecutionIdentityDigestSchema)(
            slotExecutionIdentityDigestHex({
              experimentId: run.experimentId,
              evalId: definition.id,
              attempt,
              input: slotInput.inputIdentity,
              config: slotInput.configIdentity,
              timeout: slotInput.timeout ?? null,
            }),
          );
          slots.push({
            ...slotInput,
            experimentId: run.experimentId,
            evalId: definition.id,
            attempt,
            evaluationKind: definition.evaluationKind,
            executionIdentityDigest: digest,
            reuseEligibility:
              run.adapter?.kind === "custom" && run.adapter.behaviorRevision === undefined
                ? { kind: "adapter-behavior-revision-required" }
                : slotInput.reuseEligibility,
          });
        }
      }
    }
    const unplanned: UnplannedPosition[] = [];
    for (const run of prepared.runs)
      for (const definition of prepared.selected.evals) {
        const blocker = blockers.get(planKey(run.experimentId, definition.id));
        if (blocker === undefined || !run.selectedEvalIds.includes(definition.id)) continue;
        for (let attempt = 0; attempt < run.attempts; attempt++)
          unplanned.push({
            experimentId: run.experimentId,
            evalId: definition.id,
            attempt,
            evaluationKind: definition.evaluationKind,
            blocker,
          });
      }
    // Re-read identity inputs without re-evaluating declarations or resources.
    const verified = yield* planPreparedProjectTarget([...planned.preparedPairsByKey.values()], {
      cwd: input.cwd,
      configJudge: input.config.judgeProvider,
      keepSandbox: undefined,
      configTimeoutMs: input.config.timeoutMs,
    });
    if ([...planned.plannedFingerprints].some(([key, value]) => verified.plannedFingerprints.get(key) !== value)) {
      return yield* Effect.fail(new Error("Current project inputs changed during evaluation; retry the request."));
    }
    slots.sort(comparePositions);
    unplanned.sort(comparePositions);
    const experiments = prepared.runs
      .map((run) => ({
        experimentId: run.experimentId,
        adapter: adapterIdentity(run.adapter),
        model: run.model,
        labels: { ...(run.labels ?? {}) },
      }))
      .sort((left, right) => compare(left.experimentId, right.experimentId));
    const identity = createHash("sha256")
      .update(
        JSON.stringify({
          experiments,
          slots: slots.map(({ renameFingerprint: _rename, ...slot }) => slot),
          ...(unplanned.length === 0 ? {} : { unplanned }),
        }),
      )
      .digest("hex");
    return { identity, policy: reuse.policy, experiments, slots, unplanned };
  }).pipe(Effect.mapError(normalizeExperimentHostCause), Effect.catchCause(targetUnavailable));
  return candidate;
});

export type Position = Pick<UnplannedPosition, "experimentId" | "evalId" | "attempt">;
function comparePositions(left: Position, right: Position): number {
  return (
    compare(left.experimentId, right.experimentId) || compare(left.evalId, right.evalId) || left.attempt - right.attempt
  );
}

function compare(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** The Host assesses its frozen logical target using the caller's pinned facts. */
export const assessCurrentTarget = <
  Ref,
  Attempt extends CurrentAssessmentAttempt,
  Source extends CurrentAssessmentSource,
  Error,
>(
  target: FrozenCurrentTarget,
  facts: Omit<CurrentAssessmentInput<Ref, Attempt, Source, CurrentTargetSlot, Error>, "target" | "policy">,
) =>
  Effect.forEach(target.slots, (slot) => assessCurrentTargetSlot({ ...facts, target: slot, policy: target.policy }), {
    concurrency: 1,
  });
