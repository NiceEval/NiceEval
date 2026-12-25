// `niceeval exp <experiment> <eval> --dry=steps` 的纯计划装配器。
//
// 它只消费 discovery/link/physical/carry 已经完成的不可变结果，不执行作者回调，也不从
// Function#toString 或公开 command identity 猜命令。生命周期拓扑在这里组装；human/JSON
// renderer 只做投影，避免两种输出各维护一套“看起来像执行顺序”的第二真相。

import type { AgentIdentity, AgentInstaller } from "../agents/types.ts";
import { agentLifecycleHookCommandsOf } from "../agents/post-setup.ts";
import {
  sandboxCommandPlanOf,
  sandboxShellScriptSourceOf,
  type SandboxCommand,
  type SandboxCommandPlanCommand,
  type SandboxCommandPlanCondition,
  type SandboxCommandPlanNode,
  type SandboxCommandPlanRedaction,
} from "../sandbox/commands.ts";
import { sandboxTemplateCommandPlanLocator, type SandboxTemplateCommandPlanLocator } from "../sandbox/layer.ts";
import {
  type LinkedSandboxAfter,
  type LinkedSandboxPluginLifecycle,
  type ScheduledSandboxBefore,
  type SandboxBeforeDependencyProjection,
  type SandboxDeclarationOrder,
} from "../sandbox/link.ts";
import {
  mergeSandboxActionState,
  sandboxActionStateCovers,
  type SandboxActionState,
  type SandboxActionPlan,
} from "../sandbox/action.ts";
import { digestOf } from "../sandbox/identity.ts";
import type { JsonValue } from "../shared/types.ts";
import { runPairKey, type PreparedRunPair } from "./sandbox-selection.ts";
import { sandboxReusePoolDescriptor, type SandboxReusePoolDescriptor } from "./sandbox-reuse.ts";
import { hasDynamicExecCacheBarrier } from "./before-cache-preparation.ts";
import type { LinkedPluginLifecycle } from "../plugin/contracts.ts";
import { beforeCacheActionDeclaration, beforeCacheAttribution } from "./before-cache-plan.ts";
import type { SandboxScriptSource } from "../sandbox/script.ts";

export interface CommandPlanOwner {
  readonly kind: "eval" | "eval-group" | "experiment" | "adapter" | "agent" | "provider";
  readonly id: string;
  readonly index: number | undefined;
}

export interface CommandPlanReason {
  readonly code: string;
  readonly summary: string;
}

export interface CommandPlanSandboxTemplate {
  readonly owner: CommandPlanOwner;
  readonly provider: string;
  readonly kind: string;
  readonly locator: SandboxTemplateCommandPlanLocator;
}

interface CommandPlanStepBase {
  readonly phase: string;
  readonly label: string | undefined;
  readonly owner: CommandPlanOwner | undefined;
  readonly condition: SandboxCommandPlanCondition | undefined;
}

type CommandPlanOperation =
  | {
      readonly truth: "exact";
      readonly command: SandboxCommandPlanCommand;
      readonly redactions: readonly SandboxCommandPlanRedaction[] | undefined;
    }
  | {
      readonly truth: "exact";
      readonly action: CommandPlanSchedule["action"];
      readonly scriptSource: SandboxScriptSource | undefined;
    }
  | { readonly truth: "conditional"; readonly children: readonly CommandPlanStep[] }
  | { readonly truth: "opaque"; readonly reason: CommandPlanReason }
  | { readonly truth: "opaque"; readonly reason: CommandPlanReason; readonly template: CommandPlanSandboxTemplate }
  | { readonly truth: "known-no-command"; readonly reason: CommandPlanReason | undefined };

interface CommandPlanSchedule {
  readonly action:
    | (SandboxActionPlan & { readonly kind: "action" })
    | { readonly id: string; readonly kind: "command" | "callback" };
  readonly declarationOrder: SandboxDeclarationOrder;
  readonly executionOrder: { readonly topologicalOrdinal: number; readonly occurrencePath: readonly string[] };
  readonly changeFrequency: ReturnType<typeof beforeCacheAttribution>["changeFrequency"];
  readonly schedulingReason: string;
  readonly dependencies: readonly SandboxBeforeDependencyProjection[];
  readonly occurrence: { readonly kind: "attempt" };
  readonly cache: CommandPlanCache;
}

export type CommandPlanStep = CommandPlanStepBase &
  (CommandPlanOperation | (CommandPlanOperation & CommandPlanSchedule));

export interface CommandPlanCache {
  readonly lookup: "not-probed";
  readonly capability: CommandPlanCacheCapability;
  /** Linked declaration identity; the runtime-only final cache key remains unprobed. */
  readonly prefixIdentity: string | undefined;
  /** Static provider reason; present only when capability is unsupported. */
  readonly capabilityReason: string | undefined;
  /** Dry planning cannot resolve runtime eligibility or a final cache key. */
  readonly runtime: {
    readonly status: "pending";
    readonly finalKey: "not-probed";
  };
  readonly eligibility:
    | { readonly status: "eligible" }
    | {
        readonly status: "ineligible";
        readonly reason: {
          readonly code:
            | "opaque-action"
            | "opaque-ancestor"
            | "dynamic-input-action"
            | "dynamic-input-ancestor"
            | "provider-unsupported"
            | "unsupported-state"
            | "unsupported-state-ancestor";
        };
      };
  readonly state: {
    readonly declared: SandboxActionState | "opaque";
    readonly cumulative: SandboxActionState | "opaque";
    readonly providerCoverage: SandboxActionState | "unsupported";
    readonly barrier:
      | "none"
      | "opaque-action"
      | "opaque-ancestor"
      | "dynamic-input-action"
      | "dynamic-input-ancestor"
      | "provider-unsupported"
      | "unsupported-state"
      | "unsupported-state-ancestor";
    /** First action/callback that severed this reusable lineage, when action-addressable. */
    readonly barrierActionId: string | undefined;
  };
}

export type CommandPlanCacheCapability = "run-prepared" | "attempt-captured" | "unsupported";

export interface CommandPlanSlot {
  readonly evalId: string;
  readonly attempt: number;
  readonly action: "carried" | "dispatch";
  readonly activation: SandboxCommandPlanCondition | undefined;
  readonly steps: readonly CommandPlanStep[];
}

export interface CommandPlanPhysicalLifecycleTemplate {
  readonly appliesTo: "each-physical-instance";
  readonly enter: readonly CommandPlanStep[];
  readonly exit: readonly CommandPlanStep[];
}

interface CommandPlanLaneBase {
  readonly id: string;
  readonly slots: readonly CommandPlanSlot[];
}

export type CommandPlanLane =
  | (CommandPlanLaneBase & {
      readonly kind: "eval";
      readonly ordering: "independent";
      readonly scope?: never;
      readonly physicalLifecycleTemplate?: never;
    })
  | (CommandPlanLaneBase & {
      readonly kind: "sandbox-reuse";
      readonly ordering: "independent";
      readonly scope: { readonly kind: "shared" } | { readonly kind: "eval"; readonly evalId: string };
      /** Applied independently to every physical instance; it creates no lane-wide before/after edge. */
      readonly physicalLifecycleTemplate: CommandPlanPhysicalLifecycleTemplate | undefined;
    })
  | (CommandPlanLaneBase & {
      readonly kind: "eval-group";
      readonly ordering: "serial-normalized-eval-id";
      readonly scope?: never;
      readonly beforeSlots: readonly CommandPlanStep[];
      readonly afterSlots: readonly CommandPlanStep[];
      /** Applied independently to every replacement instance used by this capacity-one lane. */
      readonly physicalLifecycleTemplate: CommandPlanPhysicalLifecycleTemplate | undefined;
    });

export interface CommandPlanExperiment {
  readonly experimentId: string;
  /** 计划中的 dispatch 仍可能被 late carry、预算、early-exit 或 fail-fast 阻止。 */
  readonly activation: "conditional" | "inactive";
  readonly beforeLanes: readonly CommandPlanStep[];
  readonly lanes: readonly CommandPlanLane[];
  readonly afterLanes: readonly CommandPlanStep[];
}

export interface CommandPlan {
  readonly completeness: "complete" | "partial";
  readonly opaqueCount: number;
  readonly redactedCount: number;
  readonly experiments: readonly CommandPlanExperiment[];
}

export interface BeforeCachePlanNode {
  readonly prefixIdentity: string;
  readonly lookup: "not-probed";
  readonly capability: CommandPlanCacheCapability;
  readonly eligibility: CommandPlanCache["eligibility"];
  readonly consumers: readonly { readonly experimentId: string; readonly evalId: string }[];
}

export interface BeforeCachePlan {
  readonly lookup: "not-probed";
  readonly nodes: readonly BeforeCachePlanNode[];
}

/** Deduplicate the selected command plan by the before-cache declaration identity. */
export function beforeCachePlanOf(commandPlan: CommandPlan): BeforeCachePlan {
  const nodes = new Map<
    string,
    {
      cache: CommandPlanCache;
      consumers: Map<string, { readonly experimentId: string; readonly evalId: string }>;
    }
  >();
  const visit = (step: CommandPlanStep, experimentId: string, evalId: string): void => {
    const cache = "cache" in step ? step.cache : undefined;
    if (cache?.prefixIdentity !== undefined) {
      const existing = nodes.get(cache.prefixIdentity) ?? { cache, consumers: new Map() };
      existing.consumers.set(`${experimentId}\0${evalId}`, { experimentId, evalId });
      nodes.set(cache.prefixIdentity, existing);
    }
    if (step.truth === "conditional") for (const child of step.children) visit(child, experimentId, evalId);
  };
  const visitForConsumers = (step: CommandPlanStep, experimentId: string, evalIds: readonly string[]): void => {
    for (const evalId of evalIds) visit(step, experimentId, evalId);
  };
  for (const experiment of commandPlan.experiments) {
    const experimentEvalIds = [...new Set(experiment.lanes.flatMap((lane) => lane.slots.map((slot) => slot.evalId)))];
    for (const step of experiment.beforeLanes) {
      visitForConsumers(step, experiment.experimentId, experimentEvalIds);
    }
    for (const lane of experiment.lanes) {
      const laneEvalIds = [...new Set(lane.slots.map((slot) => slot.evalId))];
      for (const step of "beforeSlots" in lane ? lane.beforeSlots : []) {
        visitForConsumers(step, experiment.experimentId, laneEvalIds);
      }
      for (const step of lane.physicalLifecycleTemplate?.enter ?? []) {
        visitForConsumers(step, experiment.experimentId, laneEvalIds);
      }
      for (const slot of lane.slots) for (const step of slot.steps) visit(step, experiment.experimentId, slot.evalId);
    }
  }
  return {
    lookup: "not-probed" as const,
    nodes: [...nodes.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([prefixIdentity, node]) => ({
        prefixIdentity,
        lookup: "not-probed" as const,
        capability: node.cache.capability,
        eligibility: node.cache.eligibility,
        consumers: [...node.consumers.values()].sort(
          (left, right) =>
            left.experimentId.localeCompare(right.experimentId) || left.evalId.localeCompare(right.evalId),
        ),
      })),
  };
}

export interface CommandPlanRowInput {
  readonly experimentId: string;
  readonly evalId: string;
  readonly evalGroupId: string | undefined;
  readonly attempts: number;
  /** 不在任何 dispatch group 的坐标就是 carry；这与 dry matrix 的唯一 carry 计划同源。 */
  readonly dispatch: readonly { readonly attempts: readonly number[] }[];
}

export interface AssembleCommandPlanInput {
  readonly rows: readonly CommandPlanRowInput[];
  readonly preparedPairsByKey: ReadonlyMap<string, PreparedRunPair>;
  /** Backend wiring may replace the static provider declaration; debug still never performs lookup. */
  readonly beforeCacheCapability?: ((pair: PreparedRunPair) => CommandPlanCacheCapability) | undefined;
}

const DISPATCH_MAY_NOT_RUN: SandboxCommandPlanCondition = Object.freeze({
  code: "dispatch-admitted",
  summary: "runs only if late carry, budget, early-exit, fail-fast, and cancellation still admit this slot",
});

const PROBE_MISS: SandboxCommandPlanCondition = Object.freeze({
  code: "probe-miss",
  summary: "the preceding probe exits non-zero",
});

const SHARED_INSTANCE_AVAILABLE: SandboxCommandPlanCondition = Object.freeze({
  code: "shared-instance-lifetime",
  summary: "may repeat after provider retirement, reset failure, or lifetime replacement",
});

const AGENT_POST_SETUP_REACHED: SandboxCommandPlanCondition = Object.freeze({
  code: "agent-post-setup-reached",
  summary: "runs only if Adapter setup reached its declared postSetup point",
});

function opaque(
  phase: string,
  code: string,
  summary: string,
  options:
    | {
        owner: CommandPlanOwner | undefined;
        label: string | undefined;
        condition: SandboxCommandPlanCondition | undefined;
      }
    | {
        owner: CommandPlanOwner | undefined;
        label: string | undefined;
        condition: SandboxCommandPlanCondition | undefined;
        template: CommandPlanSandboxTemplate;
      } = {
    owner: undefined,
    label: undefined,
    condition: undefined,
  },
): CommandPlanStep {
  return {
    phase,
    truth: "opaque",
    reason: { code, summary },
    owner: options.owner,
    label: options.label,
    condition: options.condition,
    ...("template" in options ? { template: options.template } : {}),
  };
}

function knownNoCommand(
  phase: string,
  code: string,
  summary: string,
  options: {
    owner: CommandPlanOwner | undefined;
    label: string | undefined;
    condition: SandboxCommandPlanCondition | undefined;
  } = {
    owner: undefined,
    label: undefined,
    condition: undefined,
  },
): CommandPlanStep {
  return {
    phase,
    truth: "known-no-command",
    reason: { code, summary },
    owner: options.owner,
    label: options.label,
    condition: options.condition,
  };
}

function stepFromDeclaration(
  node: SandboxCommandPlanNode,
  phase: string,
  owner: CommandPlanOwner,
  inheritedCondition?: SandboxCommandPlanCondition,
): CommandPlanStep {
  const condition = inheritedCondition ?? node.condition;
  if (node.truth === "exact") {
    return {
      phase,
      truth: "exact",
      owner,
      label: node.label,
      condition,
      command: node.command,
      redactions: node.redactions,
    };
  }
  if (node.truth === "conditional") {
    return {
      phase,
      truth: "conditional",
      owner,
      label: node.label,
      condition,
      children: node.children.map((child) => stepFromDeclaration(child, phase, owner)),
    };
  }
  if (node.truth === "opaque") {
    return {
      phase,
      truth: "opaque",
      owner,
      label: node.label,
      condition,
      reason: node.reason,
    };
  }
  return {
    phase,
    truth: "known-no-command",
    owner,
    label: node.label,
    condition,
    reason: node.reason,
  };
}

function sameIdentity(left: AgentIdentity, right: AgentIdentity): boolean {
  return left.agent === right.agent && left.version === right.version && left.revision === right.revision;
}

function matchingInstaller(installers: readonly AgentInstaller[], identity: AgentIdentity): AgentInstaller | undefined {
  return installers.find((candidate) => sameIdentity(candidate.identity, identity));
}

function installStep(pair: PreparedRunPair, index: number): CommandPlanStep {
  const agent = pair.run.agent;
  if (agent === undefined || agent.kind !== "sandbox") {
    throw new Error("Command plan invariant failed: Direct Agent has no Sandbox install step.");
  }
  const owner: CommandPlanOwner = {
    kind: "agent",
    id: agent.name,

    index: undefined,
  };
  const install = agent.install[index];
  if (install === undefined) throw new Error(`Command plan invariant failed: missing Agent install #${index}.`);
  const probe = sandboxCommandPlanOf(install.probe);
  const probeStep =
    probe === undefined
      ? opaque(
          "agent.install",
          "agent-probe-callback",
          "custom Agent install probe; commands are only known when it runs",
          { owner, label: `probe #${index}`, condition: undefined },
        )
      : stepFromDeclaration({ ...probe, label: `probe #${index}` }, "agent.install", owner);
  const installer = matchingInstaller(agent.installers, install.identity);
  const children: CommandPlanStep[] = [probeStep];
  if (installer === undefined) {
    children.push(
      knownNoCommand("agent.install", "installer-missing", "probe miss stops with a missing-installer error", {
        owner,
        label: `install #${index}`,
        condition: PROBE_MISS,
      }),
    );
  } else if (installer.installMode === "verify-only") {
    children.push(
      knownNoCommand("agent.install", "verify-only", "probe miss stops because this installer is verify-only", {
        owner,
        label: `install #${index}`,
        condition: PROBE_MISS,
      }),
    );
  } else {
    children.push(
      opaque(
        "agent.install",
        "agent-installer-callback",
        `${installer.installMode} installer callback; commands are only known when it runs`,
        { owner, label: `install #${index}`, condition: PROBE_MISS },
      ),
    );
    children.push(
      probe === undefined
        ? opaque(
            "agent.install",
            "agent-probe-callback",
            "custom Agent install recheck; commands are only known when it runs",
            { owner, label: `recheck #${index}`, condition: PROBE_MISS },
          )
        : stepFromDeclaration({ ...probe, label: `recheck #${index}` }, "agent.install", owner, PROBE_MISS),
    );
  }
  return {
    phase: "agent.install",
    truth: "conditional",
    owner,
    label: `${install.identity.agent}@${install.identity.version}`,
    condition: undefined,
    children,
  };
}

function containsOpaque(step: CommandPlanStep): boolean {
  return step.truth === "opaque" || (step.truth === "conditional" && step.children.some(containsOpaque));
}

function stepForLinkedBefore(_pair: PreparedRunPair, entry: ScheduledSandboxBefore): CommandPlanStep {
  const owner: CommandPlanOwner = {
    kind: entry.owner.kind,
    id: entry.owner.id,

    index: undefined,
  };
  if (entry.kind === "action") {
    const scriptSource = sandboxShellScriptSourceOf(entry.data);
    return {
      phase: "sandbox.before",
      truth: "exact",
      owner,
      label: entry.metadata.label ?? entry.id,
      condition: undefined,
      scriptSource,
      action: { ...entry.data.plan, kind: "action" as const },
    };
  }
  if (entry.kind === "hook") {
    return opaque(
      "sandbox.before",
      "sandbox-hook-callback",
      "callback-backed SandboxHook receives the public Sandbox only when it runs",
      { owner, label: undefined, condition: undefined },
    );
  }
  const declaration = sandboxCommandPlanOf(entry.declaration.command);
  return declaration === undefined
    ? opaque(
        "sandbox.before",
        "sandbox-command-callback",
        "callback-backed SandboxCommand; commands are only known when it runs",
        { owner, label: undefined, condition: undefined },
      )
    : stepFromDeclaration(declaration, "sandbox.before", owner);
}

/** Static projection from the module-owned declaration; debug never probes cache. */
export function providerDeclaredBeforeCacheCapability(pair: PreparedRunPair): CommandPlanCacheCapability {
  if (pair.plan._tag !== "Sandbox") return "unsupported";
  switch (pair.plan.providerPlan.capabilities.beforeCache._tag) {
    case "RunPrepared":
      return "run-prepared";
    case "AttemptCaptured":
      return "attempt-captured";
    case "Unsupported":
      return "unsupported";
  }
}

function providerDeclaredBeforeCacheCoverage(pair: PreparedRunPair): SandboxActionState | "unsupported" {
  if (pair.plan._tag !== "Sandbox") return "unsupported";
  const declaration = pair.plan.providerPlan.capabilities.beforeCache;
  return declaration._tag === "AttemptCaptured" || declaration._tag === "RunPrepared"
    ? declaration.coverage
    : "unsupported";
}

function providerDeclaredBeforeCacheReason(pair: PreparedRunPair): string | undefined {
  if (pair.plan._tag !== "Sandbox") return undefined;
  const declaration = pair.plan.providerPlan.capabilities.beforeCache;
  return declaration._tag === "Unsupported" ? declaration.reason : undefined;
}

function hasOpaqueSetupAncestor(pair: PreparedRunPair): boolean {
  if (pair.plan._tag !== "Sandbox") return false;
  const authorSetup = pair.plan.pair.fingerprint.lifecycle?.some((entry) => entry.phase === "setup") ?? false;
  const pluginSetup = pair.plan.pair.pluginLifecycles.some((entry) => entry.lifecycle.hasSetup);
  return authorSetup || pluginSetup;
}

function linkedBeforeCacheBaseIdentity(pair: PreparedRunPair): string {
  if (pair.plan._tag !== "Sandbox") return "linked-base:unsupported";
  const provider = pair.plan.providerPlan;
  const identity = {
    provider: {
      id: provider.provider,
      plannerRevision: provider.plannerRevision,
      caseKind: provider.caseKind,
      caseKey: provider.build.caseKey,
      buildKeys: [...provider.build.buildKeys],
      identity: provider.identity,
    },
    target: {
      source: provider.target.source,
      platform: { ...provider.target.platform },
    },
  } as unknown as JsonValue;
  return `linked-base:${digestOf(identity)}`;
}

function linkedBeforeCacheActionIdentity(
  parentIdentity: string,
  entry: Extract<ScheduledSandboxBefore, { readonly kind: "action" }>,
  cumulativeState: SandboxActionState,
): string {
  const identity: JsonValue = {
    parentIdentity,
    ...beforeCacheActionDeclaration(entry, cumulativeState),
  };
  return `linked-prefix:${digestOf(identity)}`;
}

function scheduledBeforeSteps(
  pair: PreparedRunPair,
  capabilityOf: (pair: PreparedRunPair) => CommandPlanCacheCapability,
): readonly CommandPlanStep[] {
  if (pair.plan._tag !== "Sandbox") return [];
  const scheduled = pair.plan.pair.before;
  let opaqueAncestor = hasOpaqueSetupAncestor(pair);
  let opaqueBarrierActionId: string | undefined;
  let dynamicInputAncestor = false;
  let dynamicInputBarrierActionId: string | undefined;
  let unsupportedStateAncestor = false;
  let unsupportedStateBarrierActionId: string | undefined;
  let cumulativeState: SandboxActionState | undefined;
  let parentPrefixIdentity = linkedBeforeCacheBaseIdentity(pair);
  const capability = capabilityOf(pair);
  const providerCoverage = capability !== "unsupported" ? providerDeclaredBeforeCacheCoverage(pair) : "unsupported";
  const capabilityReason = capability === "unsupported" ? providerDeclaredBeforeCacheReason(pair) : undefined;
  return scheduled.map((entry): CommandPlanStep => {
    const projected = {
      ...stepForLinkedBefore(pair, entry),
      ...(entry.pluginSource === undefined ? {} : { label: entry.pluginSource }),
    };
    const currentOpaque = containsOpaque(projected);
    const currentDynamicInput = entry.kind === "action" && hasDynamicExecCacheBarrier(entry);
    const declaredState = entry.kind === "action" ? entry.data.plan.state : "opaque";
    if (entry.kind === "action" && !opaqueAncestor) {
      cumulativeState = mergeSandboxActionState(cumulativeState, entry.data.plan.state);
    }
    const projectedCumulativeState = opaqueAncestor || currentOpaque ? ("opaque" as const) : cumulativeState!;
    const prefixIdentity =
      entry.kind === "action" && !opaqueAncestor && !currentOpaque && !dynamicInputAncestor && !currentDynamicInput
        ? linkedBeforeCacheActionIdentity(parentPrefixIdentity, entry, cumulativeState!)
        : undefined;
    // Provider capability and linked lineage are independent facts. Preserve the
    // earliest structural barrier even when this provider cannot cache any prefix;
    // capability/capabilityReason still report that provider-wide limitation.
    function cacheBarrier() {
      if (opaqueAncestor) return "opaque-ancestor" as const;
      if (currentOpaque) return "opaque-action" as const;
      if (dynamicInputAncestor) return "dynamic-input-ancestor" as const;
      if (currentDynamicInput) return "dynamic-input-action" as const;
      if (capability === "unsupported" || providerCoverage === "unsupported") return "provider-unsupported" as const;
      if (unsupportedStateAncestor) return "unsupported-state-ancestor" as const;
      return sandboxActionStateCovers(providerCoverage, projectedCumulativeState as SandboxActionState)
        ? ("none" as const)
        : ("unsupported-state" as const);
    }
    const barrier = cacheBarrier();
    function barrierOwner() {
      if (barrier === "opaque-action" || barrier === "dynamic-input-action" || barrier === "unsupported-state")
        return entry.id;
      if (barrier === "opaque-ancestor") return opaqueBarrierActionId;
      if (barrier === "dynamic-input-ancestor") return dynamicInputBarrierActionId;
      if (barrier === "unsupported-state-ancestor") return unsupportedStateBarrierActionId;
      return undefined;
    }
    const barrierActionId = barrierOwner();
    const action =
      entry.kind === "action"
        ? { ...entry.data.plan, kind: "action" as const }
        : {
            id: entry.id,
            kind: entry.kind === "hook" ? ("callback" as const) : ("command" as const),
          };
    const step: CommandPlanStep = {
      ...projected,
      ...beforeCacheAttribution(entry),
      owner: { ...entry.owner, index: undefined },
      action,
      occurrence: { kind: "attempt" as const },
      cache: {
        lookup: "not-probed" as const,
        capability,
        prefixIdentity,
        capabilityReason,
        runtime: {
          status: "pending" as const,
          finalKey: "not-probed" as const,
        },
        eligibility:
          barrier === "none"
            ? { status: "eligible" as const }
            : {
                status: "ineligible" as const,
                reason: { code: barrier },
              },
        state: {
          declared: declaredState,
          cumulative: projectedCumulativeState,
          providerCoverage,
          barrier,
          barrierActionId,
        },
      },
    };
    if (currentOpaque) {
      opaqueAncestor = true;
      opaqueBarrierActionId ??= entry.id;
    }
    if (currentDynamicInput) {
      dynamicInputAncestor = true;
      dynamicInputBarrierActionId ??= entry.id;
    }
    if (prefixIdentity !== undefined) parentPrefixIdentity = prefixIdentity;
    if (barrier === "unsupported-state") {
      unsupportedStateAncestor = true;
      unsupportedStateBarrierActionId = entry.id;
    }
    return step;
  });
}

function stepForAfter(entry: LinkedSandboxAfter): CommandPlanStep {
  const owner: CommandPlanOwner = {
    kind: entry.owner.kind,
    id: entry.owner.id,

    index: undefined,
  };
  if (entry.kind === "action") {
    return {
      phase: "sandbox.after",
      truth: "exact",
      owner,
      label: entry.pluginSource,
      condition: undefined,
      scriptSource: undefined,
      action: { ...entry.data.plan, kind: "action" as const },
    };
  }
  return opaque(
    "sandbox.after",
    "sandbox-cleanup-command",
    "cleanup command is registered for LIFO execution and is only known when it runs",
    {
      owner,
      label: entry.pluginSource,
      condition: undefined,
    },
  );
}

function afterSteps(pair: PreparedRunPair): readonly CommandPlanStep[] {
  if (pair.plan._tag !== "Sandbox") return [];
  return [...pair.plan.pair.after].reverse().map(stepForAfter);
}

function declaredAgentHookStep(
  command: SandboxCommand,
  index: number,
  phase: "agent.before" | "agent.after",
  owner: CommandPlanOwner,
  condition?: SandboxCommandPlanCondition,
): CommandPlanStep {
  const declaration = sandboxCommandPlanOf(command);
  const label = `${phase === "agent.before" ? "before" : "after"} #${index}`;
  return declaration === undefined
    ? opaque(
        phase,
        "agent-lifecycle-hook-callback",
        "callback-backed Agent lifecycle hook; commands are only known when it runs",
        { owner, label, condition },
      )
    : stepFromDeclaration({ ...declaration, label }, phase, owner, condition);
}

function agentSetupSteps(pair: PreparedRunPair, owner: CommandPlanOwner): readonly CommandPlanStep[] {
  const agent = pair.run.agent;
  if (agent === undefined) {
    return [
      opaque(
        "adapter.create",
        "adapter-create-callback",
        "Adapter context creation is a runtime callback and may acquire cleanup-bound resources",
        { owner, label: undefined, condition: undefined },
      ),
    ];
  }
  if (agent.before === undefined) {
    return [
      knownNoCommand("agent.setup", "hook-omitted", "Agent has no before callback", {
        owner,
        label: undefined,
        condition: undefined,
      }),
    ];
  }
  const hooks = agentLifecycleHookCommandsOf(agent);
  if (hooks === undefined) {
    return [
      opaque(
        "agent.setup",
        "agent-setup-callback",
        "Agent before callback may execute commands; its body is not inspected",
        { owner, label: undefined, condition: undefined },
      ),
    ];
  }
  return [
    opaque(
      "agent.setup",
      "adapter-setup-internals",
      "Adapter setup before declared before hooks may execute commands",
      { owner, label: "adapter setup", condition: undefined },
    ),
    ...hooks.postSetup.map((hook, index) => declaredAgentHookStep(hook, index, "agent.before", owner)),
  ];
}

function agentTeardownSteps(pair: PreparedRunPair, owner: CommandPlanOwner): readonly CommandPlanStep[] {
  const agent = pair.run.agent;
  if (agent === undefined) {
    return [
      opaque(
        "adapter.cleanup",
        "adapter-cleanup-callbacks",
        "Adapter cleanup callbacks are registered dynamically and run in LIFO order",
        { owner, label: undefined, condition: undefined },
      ),
    ];
  }
  if (agent.after === undefined) {
    return [
      knownNoCommand("agent.teardown", "hook-omitted", "Agent has no after callback", {
        owner,
        label: undefined,
        condition: undefined,
      }),
    ];
  }
  const hooks = agentLifecycleHookCommandsOf(agent);
  if (hooks === undefined) {
    return [
      opaque(
        "agent.teardown",
        "agent-teardown-callback",
        "Agent after callback may execute commands; its body is not inspected",
        { owner, label: undefined, condition: undefined },
      ),
    ];
  }

  const preTeardown = hooks.preTeardown
    .map((hook, index) => ({ hook, index }))
    .reverse()
    .map(({ hook, index }) => declaredAgentHookStep(hook, index, "agent.after", owner, AGENT_POST_SETUP_REACHED));
  const mayRegisterCleanup = [...hooks.postSetup, ...hooks.preTeardown].some(
    (hook) => sandboxCommandPlanOf(hook) === undefined,
  );
  return [
    ...preTeardown,
    ...(mayRegisterCleanup
      ? [
          opaque(
            "agent.after.cleanup",
            "registered-agent-cleanup-callbacks",
            "callback-backed Agent hooks may register LIFO cleanup commands",
            { owner, condition: AGENT_POST_SETUP_REACHED, label: undefined },
          ),
        ]
      : []),
    opaque(
      "agent.teardown",
      "adapter-teardown-remainder",
      "Adapter teardown after declared after hooks may execute commands",
      { owner, label: "adapter teardown", condition: undefined },
    ),
  ];
}

function sandboxLifecycleHooks(
  pair: PreparedRunPair,
  phase: "setup" | "teardown",
  condition?: SandboxCommandPlanCondition,
): readonly CommandPlanStep[] {
  if (pair.plan._tag !== "Sandbox") return [];
  const markers = pair.plan.pair.fingerprint.lifecycle?.filter((entry) => entry.phase === phase) ?? [];
  const ordered = phase === "teardown" ? [...markers].reverse() : markers;
  return ordered.map((entry) =>
    opaque(
      `sandbox.${phase}`,
      "sandbox-lifecycle-callback",
      `${phase} hook callback; commands are only known when it runs`,
      {
        owner: { ...entry.owner, index: entry.index },
        condition,
        label: undefined,
      },
    ),
  );
}

function pluginLifecycleSteps(
  lifecycles: readonly LinkedPluginLifecycle[],
  phase: "setup" | "teardown",
  owner: CommandPlanOwner,
  condition?: SandboxCommandPlanCondition,
): readonly CommandPlanStep[] {
  const ordered = phase === "teardown" ? [...lifecycles].reverse() : lifecycles;
  return ordered
    .filter((entry) => (phase === "setup" ? entry.hasSetup : entry.hasTeardown))
    .flatMap((entry) =>
      Array.from({ length: phase === "setup" ? entry.beforeCount : entry.afterCount }, (_, index) =>
        opaque(
          `plugin.lifecycle.${phase}`,
          `plugin-lifecycle-${phase}-callback`,
          `Plugin ${entry.name} (${entry.key}) ${phase === "setup" ? "before" : "after"}[${phase === "setup" ? index : entry.afterCount - index - 1}] callback is opaque`,
          {
            owner,
            label: `${entry.name}:${entry.key}`,
            condition,
          },
        ),
      ),
    );
}

function sandboxPluginLifecycleSteps(
  lifecycles: readonly LinkedSandboxPluginLifecycle[],
  phase: "setup" | "teardown",
  condition?: SandboxCommandPlanCondition,
): readonly CommandPlanStep[] {
  const ordered = phase === "teardown" ? [...lifecycles].reverse() : lifecycles;
  return ordered
    .filter((entry) => (phase === "setup" ? entry.lifecycle.hasSetup : entry.lifecycle.hasTeardown))
    .flatMap(({ lifecycle, owner }) =>
      Array.from({ length: phase === "setup" ? lifecycle.beforeCount : lifecycle.afterCount }, (_, index) =>
        opaque(
          `plugin.lifecycle.${phase}`,
          `plugin-lifecycle-${phase}-callback`,
          `Plugin ${lifecycle.name} (${lifecycle.key}) ${phase === "setup" ? "before" : "after"}[${phase === "setup" ? index : lifecycle.afterCount - index - 1}] callback is opaque`,
          {
            owner: { ...owner, index: undefined },
            label: `${lifecycle.name}:${lifecycle.key}`,
            condition,
          },
        ),
      ),
    );
}

function physicalBefore(pair: PreparedRunPair, shared: boolean): readonly CommandPlanStep[] {
  if (pair.plan._tag !== "Sandbox") return [];
  const provider: CommandPlanOwner = {
    kind: "provider",
    id: pair.plan.providerPlan.provider,

    index: undefined,
  };
  const template = pair.plan.pair.template;
  return [
    opaque("sandbox.create", "provider-provisioning", "provider provisioning is an internal runtime boundary", {
      owner: provider,
      template: {
        owner: { ...pair.plan.pair.templateOwner, index: undefined },
        provider: template.provider,
        kind: template.kind,
        locator: sandboxTemplateCommandPlanLocator(template),
      },
      condition: shared ? SHARED_INSTANCE_AVAILABLE : undefined,
      label: undefined,
    }),
    ...sandboxLifecycleHooks(pair, "setup", shared ? SHARED_INSTANCE_AVAILABLE : undefined),
    ...sandboxPluginLifecycleSteps(
      pair.plan.pair.pluginLifecycles,
      "setup",
      shared ? SHARED_INSTANCE_AVAILABLE : undefined,
    ),
    opaque(
      "sandbox.baseline-anchor",
      "provider-baseline-anchor",
      "provider baseline/reset anchor is resolved against the live Sandbox",
      {
        owner: provider,
        condition: shared ? SHARED_INSTANCE_AVAILABLE : undefined,
        label: undefined,
      },
    ),
  ];
}

function physicalAfter(pair: PreparedRunPair, shared: boolean): readonly CommandPlanStep[] {
  if (pair.plan._tag !== "Sandbox") return [];
  const provider: CommandPlanOwner = {
    kind: "provider",
    id: pair.plan.providerPlan.provider,

    index: undefined,
  };
  return [
    ...sandboxPluginLifecycleSteps(
      pair.plan.pair.pluginLifecycles,
      "teardown",
      shared ? SHARED_INSTANCE_AVAILABLE : undefined,
    ),
    ...sandboxLifecycleHooks(pair, "teardown", shared ? SHARED_INSTANCE_AVAILABLE : undefined),
    opaque(
      "sandbox.finalize",
      "provider-finalizer",
      "provider release, stop, or retained-instance finalization is resolved at runtime",
      {
        owner: provider,
        condition: shared ? SHARED_INSTANCE_AVAILABLE : undefined,
        label: undefined,
      },
    ),
  ];
}

function attemptBody(
  pair: PreparedRunPair,
  shared: boolean,
  capabilityOf: (pair: PreparedRunPair) => CommandPlanCacheCapability,
): readonly CommandPlanStep[] {
  const evalOwner: CommandPlanOwner = {
    kind: "eval",
    id: pair.evalDef.id,

    index: undefined,
  };
  const adapterOwner: CommandPlanOwner =
    pair.run.adapter === undefined
      ? evalOwner
      : {
          kind: pair.run.adapter.kind === "custom" ? "adapter" : "agent",
          id: pair.run.adapter.name,
          index: undefined,
        };
  const provider =
    pair.plan._tag === "Sandbox"
      ? ({ kind: "provider", id: pair.plan.providerPlan.provider, index: undefined } satisfies CommandPlanOwner)
      : undefined;
  return [
    ...(shared && provider !== undefined
      ? [
          opaque(
            "sandbox.reuse-ready",
            "provider-reuse-readiness",
            "the shared instance may be reset, retired, or replaced before this slot",
            { owner: provider, condition: SHARED_INSTANCE_AVAILABLE, label: undefined },
          ),
        ]
      : []),
    ...scheduledBeforeSteps(pair, capabilityOf),
    ...pluginLifecycleSteps(pair.plugin.evalLifecycles, "setup", evalOwner),
    ...(pair.run.agent?.kind === "sandbox" ? pair.run.agent.install.map((_, index) => installStep(pair, index)) : []),
    ...(pair.plan._tag === "Sandbox"
      ? [
          opaque(
            "sandbox.baseline",
            "sandbox-baseline-capture",
            "the diff baseline is captured from the live Sandbox after preparation",
            { owner: provider!, label: undefined, condition: undefined },
          ),
        ]
      : []),
    ...(pair.run.adapter === undefined ? [] : agentSetupSteps(pair, adapterOwner)),
    opaque(
      "eval.test",
      "eval-test-callback",
      "Eval test and any Agent.send calls are runtime callbacks; their commands and branches are not inspected",
      { owner: evalOwner, label: undefined, condition: undefined },
    ),
    ...(pair.run.adapter === undefined ? [] : agentTeardownSteps(pair, adapterOwner)),
    ...pluginLifecycleSteps(pair.plugin.evalLifecycles, "teardown", evalOwner),
    ...afterSteps(pair),
    ...(pair.plan._tag === "Sandbox"
      ? [
          opaque(
            "sandbox.cleanup",
            "registered-cleanup-callbacks",
            "Sandbox command callbacks may register LIFO cleanup commands while running",
            { owner: evalOwner, label: undefined, condition: undefined },
          ),
        ]
      : [
          knownNoCommand(
            "sandbox.cleanup",
            "direct-agent",
            "Direct Agent attempts have no Sandbox command cleanup registry",
            { owner: evalOwner, label: undefined, condition: undefined },
          ),
        ]),
    ...(shared && provider !== undefined
      ? [
          opaque(
            "sandbox.reset-or-retire",
            "provider-reset-or-retire",
            "the provider resets the shared instance or retires it after this slot",
            { owner: provider, condition: SHARED_INSTANCE_AVAILABLE, label: undefined },
          ),
        ]
      : []),
  ];
}

function stepsForDispatch(
  pair: PreparedRunPair,
  shared: boolean,
  capabilityOf: (pair: PreparedRunPair) => CommandPlanCacheCapability,
): readonly CommandPlanStep[] {
  if (pair.plan._tag === "Direct") {
    if (pair.run.adapter === undefined) return attemptBody(pair, false, capabilityOf);
    const adapterOwner: CommandPlanOwner = {
      kind: pair.run.adapter.kind === "custom" ? "adapter" : "agent",
      id: pair.run.adapter.name,

      index: undefined,
    };
    return [
      knownNoCommand(
        "sandbox.create",
        pair.run.adapter.kind === "custom" ? "adapter-no-sandbox" : "direct-agent",
        pair.run.adapter.kind === "custom"
          ? "Adapter has no Sandbox capability"
          : "Direct Agent has no Sandbox or configured Sandbox template",
        { owner: adapterOwner, label: undefined, condition: undefined },
      ),
      ...attemptBody(pair, false, capabilityOf),
    ];
  }
  return shared
    ? attemptBody(pair, true, capabilityOf)
    : [...physicalBefore(pair, false), ...attemptBody(pair, false, capabilityOf), ...physicalAfter(pair, false)];
}

interface RowWithPair extends CommandPlanRowInput {
  readonly pair: PreparedRunPair;
}

type CommandPlanLaneSpec =
  | { readonly kind: "eval"; readonly key: string; readonly id: string }
  | { readonly kind: "eval-group"; readonly key: string; readonly id: string }
  | {
      readonly kind: "sandbox-reuse";
      readonly key: string;
      readonly id: string;
      readonly scope: { readonly kind: "shared" } | { readonly kind: "eval"; readonly evalId: string };
    };

function dispatchAttempts(row: CommandPlanRowInput): ReadonlySet<number> {
  return new Set(row.dispatch.flatMap((group) => group.attempts));
}

function reuseDescriptorFor(row: RowWithPair): SandboxReusePoolDescriptor | undefined {
  return sandboxReusePoolDescriptor({
    run: row.pair.run,
    evalId: row.evalId,
    evalGroupId: row.evalGroupId,
    plan: row.pair.plan,
  });
}

function laneSpecFor(row: RowWithPair): CommandPlanLaneSpec {
  const descriptor = reuseDescriptorFor(row);
  if (row.evalGroupId !== undefined) {
    if (descriptor?.scope.kind !== "eval-group" || descriptor.scope.evalGroupId !== row.evalGroupId) {
      throw new Error(
        `Command plan invariant failed: Eval Group ${row.evalGroupId} has no matching reuse-pool descriptor.`,
      );
    }
    return { kind: "eval-group", key: descriptor.key, id: row.evalGroupId };
  }
  if (descriptor !== undefined) {
    if (descriptor.scope.kind === "eval-group") {
      throw new Error(`Command plan invariant failed: ungrouped Eval ${row.evalId} received a Group pool scope.`);
    }
    return {
      kind: "sandbox-reuse",
      key: descriptor.key,
      id: descriptor.key,
      scope: descriptor.scope,
    };
  }
  return { kind: "eval", key: `eval:${row.evalId}`, id: row.evalId };
}

function physicalLifecycleTemplate(pair: PreparedRunPair): CommandPlanPhysicalLifecycleTemplate {
  return {
    appliesTo: "each-physical-instance" as const,
    enter: physicalBefore(pair, true),
    exit: physicalAfter(pair, true),
  };
}

function laneFor(
  rows: readonly RowWithPair[],
  spec: CommandPlanLaneSpec,
  capabilityOf: (pair: PreparedRunPair) => CommandPlanCacheCapability,
): CommandPlanLane {
  const first = rows[0]!;
  const shared = spec.kind !== "eval";
  const sortedRows = spec.kind === "eval-group" ? [...rows].sort((a, b) => a.evalId.localeCompare(b.evalId)) : rows;
  const slots: CommandPlanSlot[] = [];
  for (const row of sortedRows) {
    const dispatch = dispatchAttempts(row);
    for (let attempt = 0; attempt < row.attempts; attempt++) {
      const action = dispatch.has(attempt) ? "dispatch" : "carried";
      slots.push({
        evalId: row.evalId,
        attempt,
        action,
        activation: action === "dispatch" ? DISPATCH_MAY_NOT_RUN : undefined,
        steps: action === "dispatch" ? stepsForDispatch(row.pair, shared, capabilityOf) : [],
      });
    }
  }
  const hasDispatch = slots.some((slot) => slot.action === "dispatch");
  if (spec.kind === "eval") {
    return { kind: "eval", id: spec.id, ordering: "independent", slots };
  }
  if (spec.kind === "sandbox-reuse") {
    return {
      kind: "sandbox-reuse",
      id: spec.id,
      ordering: "independent",
      scope: spec.scope,
      ...(hasDispatch ? { physicalLifecycleTemplate: physicalLifecycleTemplate(first.pair) } : {}),
      slots,
    };
  }
  return {
    kind: "eval-group",
    id: spec.id,
    ordering: "serial-normalized-eval-id",
    beforeSlots: hasDispatch
      ? pluginLifecycleSteps(
          first.pair.plugin.groupLifecycles,
          "setup",
          {
            kind: "eval-group",
            id: spec.id,

            index: undefined,
          },
          DISPATCH_MAY_NOT_RUN,
        )
      : [],
    afterSlots: hasDispatch
      ? pluginLifecycleSteps(
          first.pair.plugin.groupLifecycles,
          "teardown",
          {
            kind: "eval-group",
            id: spec.id,

            index: undefined,
          },
          DISPATCH_MAY_NOT_RUN,
        )
      : [],
    ...(hasDispatch ? { physicalLifecycleTemplate: physicalLifecycleTemplate(first.pair) } : {}),
    slots,
  };
}

function experimentLifecycle(pair: PreparedRunPair, side: "setup" | "teardown", hasDispatch: boolean): CommandPlanStep {
  const owner: CommandPlanOwner = {
    kind: "experiment",
    id: pair.run.experimentId,

    index: undefined,
  };
  if (!hasDispatch) {
    return knownNoCommand(
      `experiment.${side}`,
      "all-slots-carried",
      "all selected slots are carried, so experiment lifecycle does not run",
      { owner, label: undefined, condition: undefined },
    );
  }
  const callback = side === "setup" ? pair.sourceRun.setup : pair.sourceRun.teardown;
  return callback === undefined
    ? knownNoCommand(`experiment.${side}`, "hook-omitted", `Experiment has no ${side} callback`, {
        owner,
        label: undefined,
        condition: undefined,
      })
    : opaque(
        `experiment.${side}`,
        `experiment-${side}-callback`,
        `Experiment ${side} callback may execute host or Sandbox commands; its body is not inspected`,
        { owner, condition: DISPATCH_MAY_NOT_RUN, label: undefined },
      );
}

function countEvidence(steps: readonly CommandPlanStep[]): { opaque: number; redacted: number } {
  let opaqueCount = 0;
  let redactedCount = 0;
  const visit = (step: CommandPlanStep): void => {
    if (step.truth === "opaque") opaqueCount++;
    if ("redactions" in step && (step.redactions?.length ?? 0) > 0) redactedCount++;
    if ("template" in step && step.template.locator._tag === "Redacted") {
      redactedCount += step.template.locator.redactions.length;
    }
    if (step.truth === "conditional") for (const child of step.children) visit(child);
  };
  for (const step of steps) visit(step);
  return { opaque: opaqueCount, redacted: redactedCount };
}

/**
 * 组装按 Experiment → lane → slot 的保证顺序。不同 lane 可能并发，因此这里有意不产生一条
 * 虚假的全局序号；Group lane 只按规范化 Eval ID、再 attempt index 稳定串行。
 */
export function assembleCommandPlan(input: AssembleCommandPlanInput): CommandPlan {
  const beforeCacheCapability = input.beforeCacheCapability ?? providerDeclaredBeforeCacheCapability;
  const rows: RowWithPair[] = input.rows.map((row) => {
    const pair = input.preparedPairsByKey.get(runPairKey(row.experimentId, row.evalId));
    if (pair === undefined) {
      throw new Error(`Command plan invariant failed: missing prepared pair for ${row.experimentId}/${row.evalId}.`);
    }
    return { ...row, pair };
  });
  const byExperiment = new Map<string, RowWithPair[]>();
  for (const row of rows) {
    const current = byExperiment.get(row.experimentId) ?? [];
    current.push(row);
    byExperiment.set(row.experimentId, current);
  }

  const experiments: CommandPlanExperiment[] = [];
  for (const [experimentId, experimentRows] of byExperiment) {
    const byLane = new Map<string, { readonly spec: CommandPlanLaneSpec; readonly rows: RowWithPair[] }>();
    for (const row of experimentRows) {
      const spec = laneSpecFor(row);
      const current = byLane.get(spec.key);
      if (current === undefined) {
        byLane.set(spec.key, { spec, rows: [row] });
      } else {
        current.rows.push(row);
      }
    }
    const lanes = [...byLane.values()].map(({ rows: laneRows, spec }) =>
      laneFor(laneRows, spec, beforeCacheCapability),
    );
    const hasDispatch = lanes.some((lane) => lane.slots.some((slot) => slot.action === "dispatch"));
    const representative = experimentRows[0]!.pair;
    experiments.push({
      experimentId,
      activation: hasDispatch ? "conditional" : "inactive",
      beforeLanes: [
        experimentLifecycle(representative, "setup", hasDispatch),
        ...(hasDispatch
          ? pluginLifecycleSteps(
              representative.plugin.experimentLifecycles,
              "setup",
              {
                kind: "experiment",
                id: experimentId,

                index: undefined,
              },
              DISPATCH_MAY_NOT_RUN,
            )
          : []),
      ],
      lanes,
      afterLanes: [
        ...(hasDispatch
          ? pluginLifecycleSteps(
              representative.plugin.experimentLifecycles,
              "teardown",
              {
                kind: "experiment",
                id: experimentId,

                index: undefined,
              },
              DISPATCH_MAY_NOT_RUN,
            )
          : []),
        experimentLifecycle(representative, "teardown", hasDispatch),
      ],
    });
  }

  let opaqueCount = 0;
  let redactedCount = 0;
  for (const experiment of experiments) {
    const groups = [
      experiment.beforeLanes,
      ...experiment.lanes.flatMap((lane) => [
        ...(lane.kind === "eval-group" ? [lane.beforeSlots] : []),
        lane.physicalLifecycleTemplate?.enter ?? [],
        ...lane.slots.map((slot) => slot.steps),
        lane.physicalLifecycleTemplate?.exit ?? [],
        ...(lane.kind === "eval-group" ? [lane.afterSlots] : []),
      ]),
      experiment.afterLanes,
    ];
    for (const steps of groups) {
      const count = countEvidence(steps);
      opaqueCount += count.opaque;
      redactedCount += count.redacted;
    }
  }
  return {
    completeness: opaqueCount > 0 || redactedCount > 0 ? "partial" : "complete",
    opaqueCount,
    redactedCount,
    experiments,
  };
}
