import { modelRolesToWire } from "../../model-roles.ts";
import { identityManifestEntry } from "../identity-manifests.ts";
import type { EvalManifest } from "../../record/manifest.ts";
import type { IdentityManifestEntry } from "../../record/family/identity-manifests/schema.ts";
import { createHash } from "node:crypto";

import { Effect, Result, Schema } from "effect";

import { pluginInstanceDataOf } from "../../plugin/contracts.ts";
import { adapterIdentity } from "../../adapter.ts";
import { slotExecutionIdentityDigestHex } from "../execution-identity.ts";
import { moduleReuseEligibility, type ModuleReuseEligibility } from "../module-graph.ts";
import { cacheKey } from "../fingerprint.ts";
import { selectedEvalsForRun } from "../eval-selection.ts";
import { resolveAttemptTimeout } from "../timeout.ts";
import { EXECUTION_DURATION_DOMAIN } from "../../eval/record/eligibility.ts";
import {
  projectTargetPolicyIdentity,
  type ExecutionDurationLimit,
  type ExecutionIdentity,
  type ProjectTargetPolicy,
  type TargetRun,
  type TargetSlot,
} from "../reuse-plan.ts";
import type { AttemptIdentity } from "../identity-ownership.ts";
import type { AgentRun, Config, DiscoveredEval } from "../types.ts";
import { stateBindingsFor } from "../../state/planning.ts";
import {
  EvalIdSchema,
  ExecutionIdentityDigestSchema,
  ExperimentIdSchema,
  RunIdSchema,
  SlotIdSchema,
  UtcMillisSchema,
} from "../../record/codec/identifiers.ts";
import type { RecordSlotIdentity } from "../../record/model/core.ts";
import { canonicalizeRunContext, type RunContext } from "../../record/model/run-context.ts";
import { experimentHooksForRun } from "./context.ts";
import type { ExecutionIdentityDigest, ExperimentId, RunId, UtcMillis } from "../../record/model/identifiers.ts";

/** Current facts supplied by physical planning; Record never reconstructs them from history. */
export interface RunnerRecordReuseSlotInput {
  readonly reuseEligibility: ModuleReuseEligibility | { readonly kind: "stateful-input" };
  readonly identityManifest: IdentityManifestEntry | undefined;
  /** The Record stores the grading digest; reuse still compares the combined digest. */
  readonly identity: AttemptIdentity;
  readonly renameFingerprint: (experimentId: string) => string | undefined;
  readonly inputIdentity: ExecutionIdentity;
  readonly configIdentity: ExecutionIdentity;
  readonly timeout: ExecutionDurationLimit | undefined;
}

export interface RunnerRecordReuseInput {
  readonly policy: ProjectTargetPolicy;
  readonly slotsByKey: ReadonlyMap<string, RunnerRecordReuseSlotInput>;
}

export interface RunnerRecordReusePreparationInput {
  readonly evals: readonly DiscoveredEval[];
  readonly runs: readonly AgentRun[];
  readonly config: Pick<Config, "timeoutMs">;
  readonly plannedFingerprints: ReadonlyMap<string, string>;
  readonly manifestsByKey: ReadonlyMap<string, EvalManifest> | undefined;
  readonly preparedPairsByKey: ReadonlyMap<string, import("../sandbox-selection.ts").PreparedRunPair> | undefined;
  readonly renameFingerprintsByKey: ReadonlyMap<string, (experimentId: string) => string | undefined> | undefined;
  readonly plannedConfigHashes: ReadonlyMap<string, string>;
  readonly attemptIdentitiesByKey: ReadonlyMap<string, AttemptIdentity>;
  readonly rerun: "failed" | "all" | undefined;
  readonly keepSandbox: "failed" | "all" | undefined;
}

export interface RunnerRecordTargetInputMissing {
  readonly code: "runner-record-target-input-missing";
  readonly key: string;
}

export interface RunnerRecordTargetIdentityInvalid {
  readonly code: "runner-record-target-identity-invalid";
  readonly kind: "invocation" | "slot" | "experiment" | "eval" | "digest" | "context";
  readonly value: string;
}

/** One planned position with both digests that its Run freezes. */
export interface PlannedSlotIdentity extends RecordSlotIdentity {
  readonly gradingIdentityDigest: string;
}

export interface PlannedRunnerRecordSlot {
  readonly evalDef: DiscoveredEval;
  readonly attempt: number;
  readonly slot: PlannedSlotIdentity;
  readonly reuse: RunnerRecordReuseSlotInput;
}

export interface PlannedRunnerRecordRun {
  readonly run: AgentRun;
  readonly experimentId: ExperimentId;
  readonly context: RunContext;
  readonly expectedSlots: readonly PlannedSlotIdentity[];
  readonly slots: ReadonlyMap<string, PlannedRunnerRecordSlot>;
  readonly slotEntries: readonly PlannedRunnerRecordSlot[];
}

const runnerReuseContract = Object.freeze({
  domain: "niceeval.reuse/base-v1",
  value: "project-target/v1",
});

export function runnerRecordSlotKey(evalId: string, attempt: number): string {
  return `${evalId}\u0000${attempt}`;
}

function decodeId<Id>(input: {
  readonly schema: Schema.Codec<Id, string>;
  readonly value: string;
  readonly kind: RunnerRecordTargetIdentityInvalid["kind"];
}): Result.Result<Id, RunnerRecordTargetIdentityInvalid> {
  const decoded = Schema.decodeUnknownResult(input.schema)(input.value);
  return Result.isFailure(decoded)
    ? Result.fail({
        code: "runner-record-target-identity-invalid" as const,
        kind: input.kind,
        value: input.value,
      })
    : Result.succeed(decoded.success);
}

export function runnerRecordUtcMillis(value: number): Result.Result<UtcMillis, RunnerRecordTargetIdentityInvalid> {
  const decoded = Schema.decodeUnknownResult(UtcMillisSchema)(value);
  return Result.isFailure(decoded)
    ? Result.fail({
        code: "runner-record-target-identity-invalid" as const,
        kind: "invocation" as const,
        value: String(value),
      })
    : Result.succeed(decoded.success);
}

function runContextFor(
  run: AgentRun,
  experimentId: ExperimentId,
  evals: readonly DiscoveredEval[],
): Result.Result<RunContext, RunnerRecordTargetIdentityInvalid> {
  const plugins = [
    ...(run.plugins ?? []),
    ...selectedEvalsForRun(evals, run).flatMap((evalDef) => [
      ...(evalDef.evalGroup?.plugins ?? []),
      ...evalDef.plugins,
    ]),
  ]
    .map(pluginInstanceDataOf)
    .map(({ name, key, identity }) => ({ name, key, identity }));
  const uniquePlugins = [...new Map(plugins.map((plugin) => [JSON.stringify(plugin), plugin])).values()];
  const context = canonicalizeRunContext({
    experimentId,
    execution: {
      adapter: adapterIdentity(run.adapter),
      ...(uniquePlugins.length === 0 ? {} : { plugins: uniquePlugins }),
      ...(run.adapter?.kind === "custom" ? { models: modelRolesToWire(run.models ?? {}) } : {}),
      model: run.model ?? null,
      reasoningEffort: run.reasoningEffort ?? null,
      flags: run.flags,
      experimentHooks: experimentHooksForRun(run),
    },
    labels: run.labels ?? {},
  });
  return Result.isFailure(context)
    ? Result.fail({
        code: "runner-record-target-identity-invalid" as const,
        kind: "context" as const,
        value: `invalid Run context for ${run.experimentId}`,
      })
    : Result.succeed(context.success);
}

function executionIdentityDigest(input: {
  readonly run: AgentRun;
  readonly eval: DiscoveredEval;
  readonly attempt: number;
  readonly reuse: RunnerRecordReuseSlotInput;
}): Result.Result<ExecutionIdentityDigest, RunnerRecordTargetIdentityInvalid> {
  const value = slotExecutionIdentityDigestHex({
    experimentId: input.run.experimentId,
    evalId: input.eval.id,
    attempt: input.attempt,
    input: { domain: input.reuse.inputIdentity.domain, value: input.reuse.inputIdentity.value },
    config: { domain: input.reuse.configIdentity.domain, value: input.reuse.configIdentity.value },
    timeout:
      input.reuse.timeout === undefined
        ? null
        : { domain: input.reuse.timeout.domain, milliseconds: input.reuse.timeout.milliseconds },
  });
  return decodeId({ schema: ExecutionIdentityDigestSchema, value, kind: "digest" });
}

export function prepareRunnerRecordReuse(
  input: RunnerRecordReusePreparationInput,
): Effect.Effect<RunnerRecordReuseInput, RunnerRecordTargetInputMissing> {
  return Effect.suspend(() => {
    const slotsByKey = new Map<string, RunnerRecordReuseSlotInput>();
    for (const run of input.runs) {
      for (const evalDef of selectedEvalsForRun(input.evals, run)) {
        const key = cacheKey(run, evalDef.id);
        const fingerprint = input.plannedFingerprints.get(key);
        const configHash = input.plannedConfigHashes.get(key);
        const identity = input.attemptIdentitiesByKey.get(key);
        if (fingerprint === undefined || configHash === undefined || identity === undefined) {
          return Effect.fail({ code: "runner-record-target-input-missing" as const, key });
        }
        const timeout = resolveAttemptTimeout(run, evalDef, input.config);
        const renameFingerprint = input.renameFingerprintsByKey?.get(key) ?? (() => undefined);
        const manifest = input.manifestsByKey?.get(key);
        slotsByKey.set(key, {
          reuseEligibility:
            stateBindingsFor(run, evalDef).length > 0
              ? { kind: "stateful-input" }
              : moduleReuseEligibility(evalDef, run.experimentExecutionSource?.unresolved),
          identityManifest: manifest === undefined ? undefined : identityManifestEntry(evalDef.id, manifest),
          identity,
          renameFingerprint,
          inputIdentity: {
            domain: "niceeval.input/fingerprint",
            value: fingerprint,
          },
          configIdentity: {
            domain: "niceeval.config/identity",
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
    }
    return Effect.succeed({
      policy: {
        identity: projectTargetPolicyIdentity,
        reuseContract: runnerReuseContract,
        rerun: input.rerun ?? "none",
        keepSandbox: input.keepSandbox !== undefined,
      },
      slotsByKey: new Map(slotsByKey),
    });
  });
}

export function planRunnerRecordRun(input: {
  readonly run: AgentRun;
  readonly evals: readonly DiscoveredEval[];
  readonly reuse: RunnerRecordReuseInput;
}): Effect.Effect<PlannedRunnerRecordRun, RunnerRecordTargetInputMissing | RunnerRecordTargetIdentityInvalid> {
  return Effect.suspend<
    PlannedRunnerRecordRun,
    RunnerRecordTargetInputMissing | RunnerRecordTargetIdentityInvalid,
    never
  >(() => {
    const experimentId = decodeId({
      schema: ExperimentIdSchema,
      value: input.run.experimentId,
      kind: "experiment",
    });
    if (Result.isFailure(experimentId)) return Effect.fail(experimentId.failure);
    const context = runContextFor(input.run, experimentId.success, input.evals);
    if (Result.isFailure(context)) return Effect.fail(context.failure);
    const slots = new Map<string, PlannedRunnerRecordSlot>();
    const entries: PlannedRunnerRecordSlot[] = [];
    for (const evalDef of selectedEvalsForRun(input.evals, input.run)) {
      const reuse = input.reuse.slotsByKey.get(cacheKey(input.run, evalDef.id));
      if (reuse === undefined) {
        return Effect.fail({
          code: "runner-record-target-input-missing" as const,
          key: cacheKey(input.run, evalDef.id),
        });
      }
      const evalId = decodeId({ schema: EvalIdSchema, value: evalDef.id, kind: "eval" });
      if (Result.isFailure(evalId)) return Effect.fail(evalId.failure);
      for (let attempt = 0; attempt < input.run.attempts; attempt += 1) {
        const digest = executionIdentityDigest({ run: input.run, eval: evalDef, attempt, reuse });
        if (Result.isFailure(digest)) return Effect.fail(digest.failure);
        const slotId = decodeId({
          schema: SlotIdSchema,
          value: `slot-${digest.success}`,
          kind: "slot",
        });
        if (Result.isFailure(slotId)) return Effect.fail(slotId.failure);
        const key = runnerRecordSlotKey(evalDef.id, attempt);
        if (slots.has(key)) {
          return Effect.fail({
            code: "runner-record-target-identity-invalid" as const,
            kind: "slot" as const,
            value: key,
          });
        }
        const entry = {
          evalDef,
          attempt,
          slot: {
            slotId: slotId.success,
            evalId: evalId.success,
            attemptOrdinal: attempt,
            executionIdentityDigest: digest.success,
            gradingIdentityDigest: reuse.identity.grading,
          },
          reuse,
        };
        slots.set(key, entry);
        entries.push(entry);
      }
    }
    return Effect.succeed({
      run: input.run,
      experimentId: experimentId.success,
      context: context.success,
      expectedSlots: entries
        .map((entry) => entry.slot)
        .sort((left, right) => (left.slotId < right.slotId ? -1 : left.slotId > right.slotId ? 1 : 0)),
      slots,
      slotEntries: entries,
    });
  });
}

export function previewRunnerRunId(run: AgentRun): Result.Result<RunId, RunnerRecordTargetIdentityInvalid> {
  const hash = createHash("sha256").update(run.experimentId, "utf8").digest("hex");
  return decodeId({ schema: RunIdSchema, value: `preview-${hash}`, kind: "invocation" });
}

export function targetForRunnerRecordRun(input: {
  readonly planned: PlannedRunnerRecordRun;
  readonly runId: RunId;
  readonly startedAt: UtcMillis;
}): TargetRun {
  return {
    runId: input.runId,
    experimentId: input.planned.run.experimentId,
    startedAt: input.startedAt,
    slots: input.planned.slotEntries.map(
      (entry) =>
        ({
          runId: input.runId,
          slotId: entry.slot.slotId,
          experimentId: input.planned.run.experimentId,
          evalId: entry.evalDef.id,
          attempt: entry.attempt,
          evaluationKind: entry.evalDef.evaluationKind,
          executionIdentityDigest: entry.slot.executionIdentityDigest,
          identityManifest: entry.reuse.identityManifest,
          identity: entry.reuse.identity,
          inputIdentity: entry.reuse.inputIdentity,
          configIdentity: entry.reuse.configIdentity,
          renameFingerprint: entry.reuse.renameFingerprint,
          timeout: entry.reuse.timeout,
          reuseEligibility:
            entry.reuse.reuseEligibility.kind !== "stateful-input" &&
            input.planned.run.adapter?.kind === "custom" &&
            input.planned.run.adapter.behaviorRevision === undefined
              ? { kind: "adapter-behavior-revision-required" }
              : entry.reuse.reuseEligibility,
        }) satisfies TargetSlot,
    ),
  };
}
