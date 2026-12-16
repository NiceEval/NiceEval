// discovery + selector 后的 pair-owned Sandbox 规划。
// 本模块不修改 AgentRun；check 消费 link 结果，dry/run 消费同一批 immutable prepared pairs。

import { Data, Effect } from "effect";
import { adapterAcceptsEval, adapterContractRequiredByEval } from "../adapter.ts";
import { digestOf } from "../sandbox/identity.ts";
import {
  linkSandboxLayers,
  attachSandboxPluginLifecycles,
  sandboxLayerFileSite,
  type LinkedSandboxLayerPair,
  type SandboxBeforePlanningError,
  type SandboxLayerLinkError,
  type SandboxLayerPairInput,
} from "../sandbox/link.ts";
import {
  linkedRunRecordIdentity,
  liveSandboxPlanningServices,
  planLinkedRuns,
  providerPlanRecordIdentity,
  type LinkedRunPlan,
  type SandboxPhysicalCapabilityRequirement,
  type SandboxPlanningServices,
  type SandboxPhysicalPlanningError,
} from "../sandbox/plan.ts";
import { selectedEvalsForRun } from "./eval-selection.ts";
import { stateBindingsFor } from "../state/planning.ts";
import type { AgentRun, DiscoveredEval, SandboxRunInfo } from "./types.ts";
import {
  linkPluginPair,
  pluginLinkErrorFromIssues,
  preparePluginRun,
  PluginLinkError,
  type PluginPairLink,
} from "../plugin/link.ts";
import {
  sandboxReusePoolDescriptor,
  sandboxReusePoolIdentityDifferences,
  type SandboxReusePoolDescriptor,
} from "./sandbox-reuse.ts";

export interface LinkedRunPair {
  readonly key: string;
  /** Original caller run; effective Plugin composition is held in `run`. */
  readonly sourceRun: AgentRun;
  readonly run: AgentRun;
  readonly evalDef: DiscoveredEval;
  readonly pair: LinkedSandboxLayerPair;
  readonly plugin: PluginPairLink;
  readonly authorBaseDirs: {
    readonly eval: string;
    readonly experiment: string;
  };
}

export interface PreparedRunPair {
  readonly key: string;
  readonly sourceRun: AgentRun;
  readonly run: AgentRun;
  readonly evalDef: DiscoveredEval;
  readonly plan: LinkedRunPlan;
  readonly identity: ReturnType<typeof linkedRunRecordIdentity>;
  readonly plugin: PluginPairLink;
}

export class SandboxRunPlanningInvariantError extends Data.TaggedError("SandboxRunPlanningInvariantError")<{
  readonly code:
    | "sandbox.run-planning-invariant"
    | "eval-group-sandbox-reuse-conflict"
    | "eval-group-incompatible"
    | "state-requires-eval-group"
    | "state-provider-unsupported";
  readonly message: string;
}> {}

export interface DuplicateSandboxRunPair {
  readonly key: string;
  readonly experimentId: string;
  readonly evalId: string;
  readonly occurrences: number;
}

export class SandboxRunPairDuplicateError extends Data.TaggedError("SandboxRunPairDuplicateError")<{
  readonly code: "sandbox.duplicate-run-pair";
  readonly duplicates: readonly DuplicateSandboxRunPair[];
  readonly message: string;
}> {}

export type SandboxRunPlanningError =
  | SandboxLayerLinkError
  | SandboxBeforePlanningError
  | SandboxPhysicalPlanningError
  | SandboxRunPlanningInvariantError
  | SandboxRunPairDuplicateError
  | PluginLinkError;

export interface SandboxRunPlanningOptions {
  readonly cwd?: string;
  readonly keepSandbox: "failed" | "all" | undefined;
  readonly configTimeoutMs: number | undefined;
}

function physicalCapabilityRequirements(
  run: AgentRun,
  evalDef: DiscoveredEval,
  options: SandboxRunPlanningOptions,
): readonly SandboxPhysicalCapabilityRequirement[] {
  const requirements: SandboxPhysicalCapabilityRequirement[] = [];
  if (stateBindingsFor(run, evalDef).length > 0) requirements.push({ _tag: "State" });
  if (run.sandboxReuse === true || evalDef.evalGroup !== undefined) {
    requirements.push({ _tag: "Reuse" });
  }
  if (options.keepSandbox !== undefined) requirements.push({ _tag: "Retention" });
  if (evalDef.workspaceAccess?.collection === "required") requirements.push({ _tag: "WorkspaceAccess" });
  const timeoutMs = run.timeoutMs ?? evalDef.timeoutMs ?? options.configTimeoutMs;
  if (timeoutMs !== undefined) {
    requirements.push({ _tag: "SessionDuration", milliseconds: timeoutMs });
  }
  return requirements;
}

/** Injective tuple encoding keeps `(a|b,c)` distinct from `(a,b|c)` without forbidding characters in either id. */
export function runPairKey(experimentId: string, evalId: string): string {
  return experimentId.includes("|") || evalId.includes("|")
    ? JSON.stringify([experimentId, evalId])
    : `${experimentId}|${evalId}`;
}

function linkedOwnerKey(pair: LinkedSandboxLayerPair): string {
  return JSON.stringify([pair.experimentId, pair.evalId, pair.agentName]);
}

/**
 * A cohort names the actual physical lifecycle, never an author declaration
 * position. Group members share one; ordinary fresh pairs intentionally do
 * not, even when their provider template happens to be identical.
 */
/** 纯 link：全矩阵聚合错误，不读 provider 文件，不做网络或资源操作。 */
export function linkRunSandboxes(
  evals: readonly DiscoveredEval[],
  runs: readonly AgentRun[],
  cwd = process.cwd(),
): Effect.Effect<
  readonly LinkedRunPair[],
  | SandboxLayerLinkError
  | SandboxBeforePlanningError
  | SandboxRunPlanningInvariantError
  | SandboxRunPairDuplicateError
  | PluginLinkError
> {
  const records: Array<
    Readonly<{
      input: SandboxLayerPairInput;
      ownerKey: string;
      key: string;
      sourceRun: AgentRun;
      run: AgentRun;
      evalDef: DiscoveredEval;
      plugin: PluginPairLink;
      authorBaseDirs: {
        readonly eval: string;
        readonly "eval-group"?: string;
        readonly experiment: string;
      };
    }>
  > = [];

  const pluginRuns = new Map<AgentRun, ReturnType<typeof preparePluginRun>>();
  const pluginIssues: import("../plugin/link.ts").PluginLinkIssue[] = [];
  for (const sourceRun of runs) {
    try {
      pluginRuns.set(sourceRun, preparePluginRun(sourceRun, cwd));
    } catch (error) {
      if (error instanceof PluginLinkError) pluginIssues.push(...error.issues);
      else throw error;
    }
  }
  if (pluginIssues.length > 0) return Effect.fail(pluginLinkErrorFromIssues(pluginIssues));

  for (const sourceRun of runs) {
    const pluginRun = pluginRuns.get(sourceRun);
    if (pluginRun === undefined) {
      return Effect.fail(
        new SandboxRunPlanningInvariantError({
          code: "sandbox.run-planning-invariant",
          message: "Plugin run preparation omitted a discovered AgentRun.",
        }),
      );
    }
    const run = pluginRun.run;
    const { experimentId, experimentBaseDir, experimentSourcePath } = run;
    if (experimentId === undefined || experimentBaseDir === undefined || experimentSourcePath === undefined) {
      return Effect.fail(
        new SandboxRunPlanningInvariantError({
          code: "sandbox.run-planning-invariant",
          message: "Sandbox planning requires completed Experiment discovery facts: id, baseDir, and sourcePath.",
        }),
      );
    }
    for (const evalDef of selectedEvalsForRun(evals, sourceRun)) {
      const hasState = stateBindingsFor(run, evalDef).length > 0;
      if (hasState && evalDef.evalGroup === undefined) {
        return Effect.fail(
          new SandboxRunPlanningInvariantError({
            code: "state-requires-eval-group",
            message: `State on ${JSON.stringify(experimentId)} requires ${JSON.stringify(evalDef.id)} to belong to an Eval Group.`,
          }),
        );
      }
      const requiredContract = adapterContractRequiredByEval(evalDef);
      if (!adapterAcceptsEval(run.adapter, evalDef)) {
        return Effect.fail(
          new SandboxRunPlanningInvariantError({
            code: "sandbox.run-planning-invariant",
            message:
              run.adapter === undefined
                ? `Eval ${JSON.stringify(evalDef.id)} requires Adapter contract ${JSON.stringify(requiredContract)}; select an Adapter.`
                : run.adapter.kind === "custom"
                  ? `Adapter ${JSON.stringify(run.adapter.name)} does not implement the runtime contract required by Eval ${JSON.stringify(evalDef.id)} (${JSON.stringify(requiredContract)}).`
                  : `Agent adapter ${JSON.stringify(run.adapter.name)} cannot execute Adapter Eval ${JSON.stringify(evalDef.id)}.`,
          }),
        );
      }
      if (evalDef.evalGroup !== undefined && run.sandboxReuse === true) {
        if (hasState) {
          return Effect.fail(
            new SandboxRunPlanningInvariantError({
              code: "state-provider-unsupported",
              message: `State for ${JSON.stringify(experimentId)} / ${JSON.stringify(evalDef.evalGroup.id)} requires a fresh Sandbox. Remove sandboxReuse.`,
            }),
          );
        }
        return Effect.fail(
          new SandboxRunPlanningInvariantError({
            code: "eval-group-sandbox-reuse-conflict",
            message: `Experiment ${JSON.stringify(experimentId)} selects Eval Group ${JSON.stringify(evalDef.evalGroup.id)} while declaring sandboxReuse: true. Eval Groups own reuse; remove sandboxReuse.`,
          }),
        );
      }
      let plugin: PluginPairLink;
      try {
        plugin = linkPluginPair(evalDef, pluginRun, cwd);
      } catch (error) {
        if (error instanceof PluginLinkError) {
          pluginIssues.push(...error.issues);
          continue;
        }
        throw error;
      }
      let linkedAdapter: SandboxLayerPairInput["agent"];
      if (run.adapter === undefined) {
        linkedAdapter = undefined;
      } else if (run.adapter.kind === "custom") {
        linkedAdapter = { kind: "custom", name: run.adapter.name };
      } else {
        const agent = run.agent;
        if (agent === undefined) {
          return Effect.fail(
            new SandboxRunPlanningInvariantError({
              code: "sandbox.run-planning-invariant",
              message: `Agent AdapterRun ${JSON.stringify(run.adapter.name)} omitted its execution implementation.`,
            }),
          );
        }
        linkedAdapter =
          agent.kind === "sandbox"
            ? { kind: agent.kind, name: agent.name, sandbox: agent.sandbox }
            : { kind: agent.kind, name: agent.name };
      }
      const input: SandboxLayerPairInput = {
        eval: {
          id: evalDef.id,
          layer: plugin.evalLayer,
          declaredAt: sandboxLayerFileSite(evalDef.sourcePath),
          ...(evalDef.workspaceAccess === undefined ? {} : { workspaceAccess: evalDef.workspaceAccess }),
        },
        group:
          evalDef.evalGroup === undefined
            ? undefined
            : {
                id: evalDef.evalGroup.id,
                layer: plugin.groupLayer,
                declaredAt: sandboxLayerFileSite(evalDef.evalGroup.sourcePath),
              },
        experiment: {
          id: experimentId,
          layer: plugin.experimentLayer,
          declaredAt: sandboxLayerFileSite(experimentSourcePath),
        },
        agent: linkedAdapter,
      };
      records.push({
        input,
        ownerKey: JSON.stringify([experimentId, evalDef.id, input.agent?.name ?? ""]),
        key: runPairKey(experimentId, evalDef.id),
        sourceRun,
        run,
        evalDef,
        plugin,
        authorBaseDirs: {
          eval: evalDef.baseDir,
          ...(evalDef.evalGroup === undefined ? {} : { "eval-group": evalDef.evalGroup.baseDir }),
          experiment: experimentBaseDir,
        },
      });
    }
  }

  if (pluginIssues.length > 0) return Effect.fail(pluginLinkErrorFromIssues(pluginIssues));

  const occurrences = new Map<string, { experimentId: string; evalId: string; count: number }>();
  for (const { key, input } of records) {
    const previous = occurrences.get(key);
    occurrences.set(key, {
      experimentId: input.experiment.id,
      evalId: input.eval.id,
      count: (previous?.count ?? 0) + 1,
    });
  }
  const duplicates = [...occurrences.entries()]
    .filter(([, entry]) => entry.count > 1)
    .map(([key, entry]) => ({
      key,
      experimentId: entry.experimentId,
      evalId: entry.evalId,
      occurrences: entry.count,
    }));
  if (duplicates.length > 0) {
    return Effect.fail(
      new SandboxRunPairDuplicateError({
        code: "sandbox.duplicate-run-pair",
        duplicates,
        message: `Sandbox planning received ${duplicates.length} duplicate (Experiment, Eval) pairs. Every discovered pair must have one owner.`,
      }),
    );
  }

  return Effect.flatMap(linkSandboxLayers(records.map(({ input }) => input)), (pairs) => {
    const ownersByKey = new Map<string, typeof records>();
    for (const record of records) {
      const queue = ownersByKey.get(record.ownerKey) ?? [];
      ownersByKey.set(record.ownerKey, [...queue, record]);
    }
    const linked: LinkedRunPair[] = [];
    for (const pair of pairs) {
      const ownerKey = linkedOwnerKey(pair);
      const queue = ownersByKey.get(ownerKey);
      if (queue === undefined || queue.length === 0) {
        return Effect.fail(
          new SandboxRunPlanningInvariantError({
            code: "sandbox.run-planning-invariant",
            message: `Sandbox linker returned an unowned pair ${ownerKey}.`,
          }),
        );
      }
      const [owner, ...remaining] = queue;
      if (owner === undefined) {
        return Effect.fail(
          new SandboxRunPlanningInvariantError({
            code: "sandbox.run-planning-invariant",
            message: `Sandbox owner queue was empty for ${ownerKey}.`,
          }),
        );
      }
      ownersByKey.set(ownerKey, remaining);
      const pairWithPlugins = attachSandboxPluginLifecycles(pair, {
        experiment: owner.plugin.sandboxLifecycles.experiment,
        "eval-group": owner.plugin.sandboxLifecycles.group,
        eval: owner.plugin.sandboxLifecycles.eval,
      });
      linked.push({
        key: owner.key,
        sourceRun: owner.sourceRun,
        run: owner.run,
        evalDef: owner.evalDef,
        pair: pairWithPlugins,
        plugin: owner.plugin,
        authorBaseDirs: owner.authorBaseDirs,
      });
    }
    const remaining = [...ownersByKey.values()].reduce((count, queue) => count + queue.length, 0);
    if (remaining !== 0) {
      return Effect.fail(
        new SandboxRunPlanningInvariantError({
          code: "sandbox.run-planning-invariant",
          message: `Sandbox linker omitted ${remaining} owned pairs.`,
        }),
      );
    }
    return Effect.succeed(linked);
  });
}

/**
 * 唯一 physical planning 入口。每条输出直接持有自己的 LinkedRunPlan；后续 fingerprint、
 * Attempt 与 reuse 传递这份值，不再回到 AgentRun 查可变 Map。
 */
export function prepareRunSandboxes(
  evals: readonly DiscoveredEval[],
  runs: readonly AgentRun[],
  services: SandboxPlanningServices = liveSandboxPlanningServices(),
  options: SandboxRunPlanningOptions = {
    keepSandbox: undefined,
    configTimeoutMs: undefined,
  },
): Effect.Effect<readonly PreparedRunPair[], SandboxRunPlanningError> {
  if (options.keepSandbox !== undefined) {
    const conflicts = runs.flatMap((run) =>
      selectedEvalsForRun(evals, run)
        .filter((evalDef) => evalDef.evalGroup !== undefined)
        .map((evalDef) => ({
          experimentId: run.experimentId,
          evalGroupId: evalDef.evalGroup!.id,
        })),
    );
    const unique = [
      ...new Map(conflicts.map((entry) => [JSON.stringify([entry.experimentId, entry.evalGroupId]), entry])).values(),
    ];
    if (unique.length > 0) {
      return Effect.fail(
        new SandboxRunPlanningInvariantError({
          code: "sandbox.run-planning-invariant",
          message:
            `--keep-sandbox cannot be combined with Eval Group reuse ` +
            `(${unique
              .map(
                ({ experimentId, evalGroupId }) => `${JSON.stringify(experimentId)} / ${JSON.stringify(evalGroupId)}`,
              )
              .join(", ")}). ` +
            "Drop --keep-sandbox or select only ungrouped Evals.",
        }),
      );
    }
  }
  return Effect.flatMap(linkRunSandboxes(evals, runs, options.cwd), (linkedPairs) =>
    Effect.flatMap(
      planLinkedRuns(
        linkedPairs.map(({ pair, authorBaseDirs, run, evalDef }) => ({
          pair,
          authorBaseDirs,
          requirements: [
            ...physicalCapabilityRequirements(run, evalDef, options),
            ...(pair.kind === "sandbox" ? pair.requirements.map(({ requirement }) => requirement) : []),
          ],
        })),
        services,
      ),
      (planned): Effect.Effect<readonly PreparedRunPair[], SandboxRunPlanningError> => {
        const linkedByPair = new Map(linkedPairs.map((linked) => [linkedOwnerKey(linked.pair), linked]));
        const prepared: PreparedRunPair[] = [];
        for (const { pair, plan } of planned) {
          const linked = linkedByPair.get(linkedOwnerKey(pair));
          if (linked === undefined) {
            return Effect.fail(
              new SandboxRunPlanningInvariantError({
                code: "sandbox.run-planning-invariant",
                message: `Physical planner returned an unowned pair ${linkedOwnerKey(pair)}.`,
              }),
            );
          }
          prepared.push({
            key: linked.key,
            sourceRun: linked.sourceRun,
            run: linked.run,
            evalDef: linked.evalDef,
            plan,
            identity: linkedRunRecordIdentity(plan),
            plugin: linked.plugin,
          });
        }
        if (prepared.length !== linkedPairs.length) {
          return Effect.fail(
            new SandboxRunPlanningInvariantError({
              code: "sandbox.run-planning-invariant",
              message: `Physical planner returned ${prepared.length} of ${linkedPairs.length} linked pairs.`,
            }),
          );
        }
        const groupPlans = new Map<
          string,
          { readonly evalId: string; readonly descriptor: SandboxReusePoolDescriptor }
        >();
        for (const entry of prepared) {
          const group = entry.evalDef.evalGroup;
          if (group === undefined || entry.plan._tag !== "Sandbox") continue;
          const key = JSON.stringify([entry.run.experimentId, group.id]);
          const descriptor = sandboxReusePoolDescriptor({
            run: entry.run,
            evalId: entry.evalDef.id,
            evalGroupId: group.id,
            plan: entry.plan,
          });
          if (descriptor === undefined) {
            return Effect.fail(
              new SandboxRunPlanningInvariantError({
                code: "sandbox.run-planning-invariant",
                message: `Eval Group ${JSON.stringify(group.id)} has no physical Sandbox cohort descriptor.`,
              }),
            );
          }
          const previous = groupPlans.get(key);
          if (previous !== undefined && previous.descriptor.key !== descriptor.key) {
            const differences = sandboxReusePoolIdentityDifferences(previous.descriptor.identity, descriptor.identity);
            return Effect.fail(
              new SandboxRunPlanningInvariantError({
                code: "eval-group-incompatible",
                message:
                  `Eval Group ${JSON.stringify(group.id)} has incompatible physical Sandbox cohorts between ` +
                  `Eval ${JSON.stringify(previous.evalId)} and Eval ${JSON.stringify(entry.evalDef.id)} in Experiment ` +
                  `${JSON.stringify(entry.run.experimentId)} (different ${differences.join(", ") || "pool identity"}). ` +
                  "Split the group by compatible provider, Agent install, and physical lifecycle identity. No Sandbox was created.",
              }),
            );
          }
          groupPlans.set(key, { evalId: entry.evalDef.id, descriptor });
        }
        return Effect.succeed(prepared);
      },
    ),
  );
}

export function preparedPairsByKey(pairs: readonly PreparedRunPair[]): ReadonlyMap<string, PreparedRunPair> {
  const snapshot = new Map(pairs.map((pair) => [pair.key, pair]));
  let view: ReadonlyMap<string, PreparedRunPair>;
  view = {
    get size() {
      return snapshot.size;
    },
    get: (key: string) => snapshot.get(key),
    has: (key: string) => snapshot.has(key),
    forEach: (
      callback: (value: PreparedRunPair, key: string, map: ReadonlyMap<string, PreparedRunPair>) => void,
      thisArg?: unknown,
    ) => snapshot.forEach((value, key) => callback.call(thisArg, value, key, view)),
    entries: () => snapshot.entries(),
    keys: () => snapshot.keys(),
    values: () => snapshot.values(),
    [Symbol.iterator]: () => snapshot[Symbol.iterator](),
  };
  return view;
}

/** 结果记录只投影当前 pair 的实际计划，不虚构 Experiment 级默认 Sandbox。 */
export function sandboxRunInfoForPlan(plan: Extract<LinkedRunPlan, { readonly _tag: "Sandbox" }>): SandboxRunInfo {
  const identity = providerPlanRecordIdentity(plan.providerPlan);
  return {
    provider: plan.providerPlan.provider,
    params: { plan: identity },
    fingerprint: digestOf(identity),
  };
}

export interface PreparedSandboxScheduling {
  readonly recommendedConcurrency: number;
  readonly exclusive: boolean;
  readonly lanes: readonly {
    readonly key: string;
    readonly limit: number;
    readonly admission: "Shared" | "Exclusive";
  }[];
}

/** 调度器只消费 provider planner 给出的中性 lane/admission 元数据。 */
export function schedulingForPreparedPairs(pairs: readonly PreparedRunPair[]): PreparedSandboxScheduling {
  const lanes = new Map<string, { key: string; limit: number; admission: "Shared" | "Exclusive" }>();
  for (const { plan } of pairs) {
    if (plan._tag === "Direct") continue;
    const scheduling = plan.providerPlan.scheduling;
    const admission = scheduling.admission._tag;
    const current = lanes.get(scheduling.lane.key);
    if (current === undefined) {
      lanes.set(scheduling.lane.key, {
        key: scheduling.lane.key,
        limit: scheduling.lane.limit,
        admission,
      });
      continue;
    }
    lanes.set(scheduling.lane.key, {
      key: current.key,
      limit: Math.min(current.limit, scheduling.lane.limit),
      admission: current.admission === "Exclusive" || admission === "Exclusive" ? "Exclusive" : "Shared",
    });
  }
  const values = [...lanes.values()];
  return {
    recommendedConcurrency: values.length === 0 ? 10 : Math.min(...values.map(({ limit }) => limit)),
    exclusive: values.some(({ admission }) => admission === "Exclusive"),
    lanes: values,
  };
}

export function recommendedConcurrencyForPreparedPairs(pairs: readonly PreparedRunPair[]): number {
  return schedulingForPreparedPairs(pairs).recommendedConcurrency;
}
