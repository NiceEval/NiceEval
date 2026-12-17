import { Option } from "effect";
import { mergeSandboxActionState, type SandboxActionState } from "../sandbox/action.ts";
import { digestOf } from "../sandbox/identity.ts";
import { sandboxProviderBindingOf } from "../sandbox/layer.ts";
import { cacheableAgentInstallers } from "../sandbox/remote-snapshot/agent-derived.ts";
import type { JsonValue } from "../shared/types.ts";
import {
  beforeCacheReplacementWarnings,
  declaredBeforeCachePositions,
  type BeforeCachePosition,
} from "./before-cache-collisions.ts";
import { beforeCacheActionDeclaration } from "./before-cache-plan.ts";
import { continuousEligibleActions } from "./before-cache-preparation.ts";
import type { ProjectTargetPlan } from "./fingerprint.ts";
import type { ExecutionReusePlan } from "./reuse-plan.ts";
import { runPairKey } from "./sandbox-selection.ts";

export type BeforeCacheDryWarningCode =
  | "before-cache-frequency-inversion"
  | "before-cache-prefix-split"
  | "before-cache-agent-install-fanout"
  | "before-cache-replacement-conflict";

export interface BeforeCacheDryWarning {
  readonly code: BeforeCacheDryWarningCode;
  readonly message: string;
}

export interface BeforeCacheDrySummary {
  readonly nodes: number;
  readonly publicationPoints: number;
  readonly singlePairLeaves: number;
  readonly agentDerivedPublications: number;
  readonly warnings: readonly BeforeCacheDryWarning[];
}

interface StaticPreparationNode {
  readonly key: string;
  readonly baseKey: string;
  readonly parentKey: string | undefined;
  readonly depth: number;
  readonly actionId: string;
  readonly ownerKind: "eval" | "eval-group" | "experiment" | "agent";
  readonly declaringOwner: string;
  readonly changeFrequency: number;
  readonly continuesStaging: boolean;
  readonly isAgentDerived: boolean;
  readonly agentName: string | undefined;
  readonly pairs: Set<string>;
  readonly experimentIds: Set<string>;
}

/**
 * Pure static analysis of the planned BeforeCache prefix DAG for runnable (`gap`) pairs.
 * Performs zero provider I/O and zero ledger reads, preserving `--dry` purity.
 */
export function analyzeBeforeCacheDryPlan(
  target: Pick<ProjectTargetPlan, "preparedPairsByKey" | "stateByPair">,
  reusePlan: Pick<ExecutionReusePlan, "gaps">,
): BeforeCacheDrySummary | undefined {
  const runnablePairKeys = new Set<string>();
  for (const slot of reusePlan.gaps) {
    runnablePairKeys.add(runPairKey(slot.experimentId, slot.evalId));
  }
  if (runnablePairKeys.size === 0) return undefined;

  const nodes = new Map<string, StaticPreparationNode>();
  const targets = new Set<string>();
  const runPreparedPositions: BeforeCachePosition[] = [];
  const attemptCapturedPlans = [];

  for (const pairKey of runnablePairKeys) {
    const pair = target.preparedPairsByKey.get(pairKey);
    if (pair === undefined) continue;
    if (pair.run.sandboxBeforeCache === "bypass" || pair.plan._tag !== "Sandbox") continue;
    const support = pair.plan.providerPlan.capabilities.beforeCache;
    if (support._tag === "AttemptCaptured") {
      attemptCapturedPlans.push(pair.plan);
      continue;
    }
    if (
      support._tag !== "RunPrepared" ||
      target.stateByPair.has(pairKey) ||
      pair.plan.providerPlan.build.buildKeys.length > 0
    ) {
      continue;
    }
    const binding = Option.getOrUndefined(sandboxProviderBindingOf(pair.plan.providerPlan));
    if (binding === undefined || binding.beforeCache._tag !== "RunPrepared") continue;

    const preparer = binding.beforeCache.preparer;
    const entries = continuousEligibleActions(pair.plan, binding.beforeCache.coverage);
    const baseKey = `base:${digestOf({
      domain: "niceeval.before-cache-dry-base",
      provider: pair.plan.providerPlan.provider,
      plannerRevision: pair.plan.providerPlan.plannerRevision,
      identity: pair.plan.providerPlan.identity,
      target: {
        source: pair.plan.providerPlan.target.source,
        platform: { ...pair.plan.providerPlan.target.platform },
      },
    })}`;

    let parentKey: string | undefined;
    let parentChangeFrequency = 100;
    let cumulative: SandboxActionState | undefined;
    const declarations: JsonValue[] = [];
    const positions: string[] = [];

    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      cumulative = mergeSandboxActionState(cumulative, entry.data.plan.state);
      const actionDecl = beforeCacheActionDeclaration(entry, cumulative);
      declarations.push(actionDecl);
      positions.push(entry.data.plan.id);
      const key = `prefix:${digestOf({ baseKey, parentKey: parentKey ?? null, actionDecl })}`;
      const declaringOwner = `${entry.owner.kind}:${entry.owner.id}`;
      const changeFrequency = entry.metadata.changeFrequency.value;

      runPreparedPositions.push({
        scope: digestOf({
          provider: pair.plan.providerPlan.provider,
          base: baseKey,
          positions: [...positions],
          declaringOwner,
        }),
        content: digestOf(declarations),
        owner: declaringOwner,
        experimentId: pair.run.experimentId ?? pair.plan.pair.experimentId,
        actionId: entry.data.plan.id,
      });

      const existing = nodes.get(key);
      if (existing === undefined) {
        nodes.set(key, {
          key,
          baseKey,
          parentKey,
          depth: index,
          actionId: entry.data.plan.id,
          ownerKind: entry.owner.kind,
          declaringOwner,
          changeFrequency,
          continuesStaging: preparer.continuesStaging,
          isAgentDerived: false,
          agentName: undefined,
          pairs: new Set([pairKey]),
          experimentIds: new Set([pair.run.experimentId ?? pair.plan.pair.experimentId]),
        });
      } else {
        existing.pairs.add(pairKey);
        existing.experimentIds.add(pair.run.experimentId ?? pair.plan.pair.experimentId);
      }
      parentKey = key;
      parentChangeFrequency = changeFrequency;
    }

    const agent = pair.run.agent;
    const matched =
      preparer.supportsAgentDerived === true && agent?.kind === "sandbox"
        ? cacheableAgentInstallers(agent.install, agent.installers)
        : undefined;
    if (matched !== undefined && agent?.kind === "sandbox") {
      const derivedKey = `agent-derived:${digestOf({
        domain: "niceeval.remote-snapshot-agent-derived",
        parent: parentKey ?? baseKey,
        target: pair.plan.providerPlan.target.platform,
        installs: agent.install.map((install, index) => ({
          install: { ...install.identity },
          installer: { ...matched[index]!.identity },
          installMode: matched[index]!.installMode,
        })),
      })}`;
      const existing = nodes.get(derivedKey);
      if (existing === undefined) {
        nodes.set(derivedKey, {
          key: derivedKey,
          baseKey,
          parentKey,
          depth: entries.length,
          actionId: "niceeval.agent-install",
          ownerKind: "agent",
          declaringOwner: `agent:${pair.plan.pair.agentName}`,
          changeFrequency: parentChangeFrequency,
          continuesStaging: preparer.continuesStaging,
          isAgentDerived: true,
          agentName: pair.plan.pair.agentName,
          pairs: new Set([pairKey]),
          experimentIds: new Set([pair.run.experimentId ?? pair.plan.pair.experimentId]),
        });
      } else {
        existing.pairs.add(pairKey);
        existing.experimentIds.add(pair.run.experimentId ?? pair.plan.pair.experimentId);
      }
      parentKey = derivedKey;
    }

    if (parentKey !== undefined) targets.add(parentKey);
  }

  const warnings: BeforeCacheDryWarning[] = [];

  // 1. Replacement conflicts across both AttemptCaptured and RunPrepared runnable pairs.
  const replacementWarnings = beforeCacheReplacementWarnings([
    ...declaredBeforeCachePositions(attemptCapturedPlans),
    ...runPreparedPositions,
  ]);
  for (const warning of replacementWarnings) {
    warnings.push({
      code: "before-cache-replacement-conflict",
      message: warning.message,
    });
  }

  if (nodes.size === 0) {
    if (warnings.length === 0) return undefined;
    return {
      nodes: 0,
      publicationPoints: 0,
      singlePairLeaves: 0,
      agentDerivedPublications: 0,
      warnings,
    };
  }

  const children = new Map<string, StaticPreparationNode[]>();
  for (const node of nodes.values()) {
    if (node.parentKey === undefined) continue;
    const siblings = children.get(node.parentKey) ?? [];
    siblings.push(node);
    children.set(node.parentKey, siblings);
  }

  const isPublicationPoint = (node: StaticPreparationNode): boolean => {
    const next = children.get(node.key) ?? [];
    return (
      !node.continuesStaging ||
      targets.has(node.key) ||
      next.length !== 1 ||
      next[0]!.changeFrequency !== node.changeFrequency
    );
  };

  let publicationPoints = 0;
  let singlePairLeaves = 0;
  let agentDerivedPublications = 0;
  const agentFanout = new Map<string, { snapshots: number; pairs: Set<string> }>();

  for (const node of nodes.values()) {
    const publishes = isPublicationPoint(node);
    if (publishes) publicationPoints += 1;
    if (targets.has(node.key) && node.pairs.size === 1) singlePairLeaves += 1;
    if (publishes && node.isAgentDerived && node.agentName !== undefined) {
      agentDerivedPublications += 1;
      const entry = agentFanout.get(node.agentName) ?? { snapshots: 0, pairs: new Set<string>() };
      entry.snapshots += 1;
      for (const pairKey of node.pairs) entry.pairs.add(pairKey);
      agentFanout.set(node.agentName, entry);
    }
  }

  // 2. Shared experiment prefix split by earlier non-experiment actions on the same base template.
  const experimentNodesByBase = new Map<string, Map<string, StaticPreparationNode[]>>();
  for (const node of nodes.values()) {
    if (node.ownerKind !== "experiment") continue;
    for (const experimentId of node.experimentIds) {
      const groupKey = JSON.stringify([experimentId, node.baseKey]);
      let byAction = experimentNodesByBase.get(groupKey);
      if (byAction === undefined) {
        byAction = new Map();
        experimentNodesByBase.set(groupKey, byAction);
      }
      const list = byAction.get(node.actionId) ?? [];
      list.push(node);
      byAction.set(node.actionId, list);
    }
  }
  const splitEntries = [...experimentNodesByBase.entries()].sort(([left], [right]) => left.localeCompare(right));
  for (const [groupKey, byAction] of splitEntries) {
    const [experimentId] = JSON.parse(groupKey) as [string, string];
    const splitActions = [...byAction.entries()]
      .filter(([, variants]) => variants.length > 1)
      .sort(([, left], [, right]) => Math.min(...left.map((n) => n.depth)) - Math.min(...right.map((n) => n.depth)));
    if (splitActions.length === 0) continue;

    const maxBranches = Math.max(...splitActions.map(([, variants]) => variants.length));
    const firstSplitVariants = splitActions[0]![1];
    const divergingAncestors = new Set<string>();
    const ancestorCounts = new Map<string, number>();
    for (const variant of firstSplitVariants) {
      const seenInBranch = new Set<string>();
      let cursor = variant.parentKey === undefined ? undefined : nodes.get(variant.parentKey);
      while (cursor !== undefined) {
        if (cursor.ownerKind !== "experiment") {
          seenInBranch.add(cursor.actionId);
        }
        cursor = cursor.parentKey === undefined ? undefined : nodes.get(cursor.parentKey);
      }
      for (const actionId of seenInBranch) {
        ancestorCounts.set(actionId, (ancestorCounts.get(actionId) ?? 0) + 1);
      }
    }
    for (const [actionId, count] of ancestorCounts) {
      if (count < firstSplitVariants.length) divergingAncestors.add(actionId);
    }
    if (divergingAncestors.size === 0) {
      for (const actionId of ancestorCounts.keys()) divergingAncestors.add(actionId);
    }

    const firstId = splitActions[0]![0];
    const lastId = splitActions.at(-1)![0];
    const spanLabel =
      splitActions.length === 1
        ? JSON.stringify(firstId)
        : `${JSON.stringify(firstId)} -> ${splitActions.length > 2 ? "... -> " : ""}${JSON.stringify(lastId)} (${splitActions.length} actions)`;
    const causeLabel =
      divergingAncestors.size === 0
        ? "earlier eval-specific layers"
        : `eval actions (${[...divergingAncestors]
            .sort()
            .map((id) => JSON.stringify(id))
            .join(", ")})`;
    warnings.push({
      code: "before-cache-prefix-split",
      message: `Experiment ${JSON.stringify(experimentId)} shared prefix (${spanLabel}) splits into ${maxBranches} branches because ${causeLabel} schedule ahead of it.`,
    });
  }

  // 3. changeFrequency inversions on linear chains (rare/lower-frequency action forced after a higher-frequency action).
  const seenInversions = new Set<string>();
  for (const node of nodes.values()) {
    if (node.isAgentDerived || node.parentKey === undefined) continue;
    const parent = nodes.get(node.parentKey);
    if (parent === undefined || parent.changeFrequency <= node.changeFrequency) continue;
    const dedupeKey = JSON.stringify([parent.actionId, parent.changeFrequency, node.actionId, node.changeFrequency]);
    if (seenInversions.has(dedupeKey)) continue;
    seenInversions.add(dedupeKey);
    warnings.push({
      code: "before-cache-frequency-inversion",
      message: `Before action ${JSON.stringify(node.actionId)} (changeFrequency ${node.changeFrequency}) runs after ${JSON.stringify(parent.actionId)} (changeFrequency ${parent.changeFrequency}), forcing extra snapshot splits and invalidating the lower-frequency layer when the earlier layer changes.`,
    });
  }

  // 4. Agent-derived install leaf fan-out.
  for (const [agentName, info] of [...agentFanout.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (info.snapshots <= 1) continue;
    warnings.push({
      code: "before-cache-agent-install-fanout",
      message: `Agent derived install for ${JSON.stringify(agentName)} fans out into ${info.snapshots} terminal snapshots across ${info.pairs.size} pairs; pre-installing the locked agent CLI in a shared lower-frequency layer avoids repeated installs.`,
    });
  }

  return {
    nodes: nodes.size,
    publicationPoints,
    singlePairLeaves,
    agentDerivedPublications,
    warnings,
  };
}
