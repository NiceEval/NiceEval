// Which identity each planned input belongs to.
// Contract: docs/feature/replayable-grading/architecture.md, "两种身份".
import type { DiscoveredEval } from "../types.ts";
import type { LinkedSandboxAfter, LinkedSandboxBefore, SandboxScheduleOwnerRef } from "../sandbox/link.ts";
import { sandboxLayerStateOf } from "../sandbox/layer.ts";
import { sandboxCommandPlanOf, type SandboxCommandPlanNode } from "../sandbox/commands.ts";
import type { ConfigIdentity } from "./config-identity.ts";
import type { BehaviorIdentity } from "./judge-identity.ts";
import type { PreparedRunPair } from "./sandbox-selection.ts";

/** Execution inputs decide what the Agent does and what is recorded. Grading inputs only decide how it is judged. */
export type IdentityOwner = "execution" | "grading";

/** The two digests of one planned position. Neither contains credentials. */
export interface AttemptIdentity {
  readonly execution: string;
  readonly grading: string;
}

// `satisfies` makes a new field fail to compile until it has an owner. Reads default to
// execution, so a field that reaches run time without one costs a rerun, never a wrong score.
const CONFIG_OWNERS = {
  adapter: "execution",
  models: "execution",
  model: "execution",
  reasoningEffort: "execution",
  flags: "execution",
  plugins: "execution",
  sandboxReuse: "execution",
  diff: "execution",
  sharedState: "execution",
  state: "execution",
  sandboxLayer: "execution",
  agentInstalls: "execution",
  judgeRuntime: "grading",
} satisfies Record<keyof ConfigIdentity, IdentityOwner>;

const BEHAVIOR_OWNERS = {
  simulatedUser: "execution",
  evaluationAlgorithm: "grading",
  // The failed-Turn rule runs again during replay, which also compares every message.
  failedDrive: "grading",
  agentJudge: "grading",
  ordinaryJudge: "grading",
  judgeDefinition: "grading",
  attemptJudge: "grading",
  judgeEvidence: "grading",
  faithfulness: "grading",
} satisfies Record<keyof BehaviorIdentity, IdentityOwner>;

/** Grading behavior of the Judge itself. Together with `judgeRuntime` it says how a Judge is asked, not about what. */
export const JUDGE_BEHAVIORS: ReadonlySet<string> = new Set([
  "agentJudge",
  "ordinaryJudge",
  "judgeDefinition",
  "judgeEvidence",
] satisfies (keyof BehaviorIdentity)[]);

/** "elsewhere": another identity input already holds the value, or it never decides reuse. */
const EVAL_OWNERS = {
  id: "execution",
  diff: "execution",
  workspaceAccess: "execution",
  requiredModelRoles: "execution",
  evalGroup: "execution",
  evaluationKind: "grading",
  // Only an Experiment's `evals` predicate reads these; hooks, Plugins, Adapters and `t` never receive them.
  // They stay an identity input by value because they may come from outside the source graph.
  tags: "grading",
  metadata: "grading",
  // Source graph
  test: "elsewhere",
  description: "elsewhere",
  title: "elsewhere",
  domain: "elsewhere",
  source: "elsewhere",
  definition: "elsewhere",
  // Managed data
  loaderDataPaths: "elsewhere",
  criteriaPaths: "elsewhere",
  privatePaths: "elsewhere",
  // Physical plan, Plugin projection and Judge config
  sandbox: "elsewhere",
  plugins: "elsewhere",
  judge: "elsewhere",
  // Compared as a duration limit, or a host location
  timeoutMs: "elsewhere",
  baseDir: "elsewhere",
  sourcePath: "elsewhere",
} satisfies Record<Exclude<keyof DiscoveredEval, symbol>, IdentityOwner | "elsewhere">;

const ownerIn = <Owner extends string>(owners: Readonly<Record<string, Owner>>, key: string): Owner | "execution" =>
  Object.hasOwn(owners, key) ? owners[key]! : "execution";

export const configOwner = (key: string): IdentityOwner => ownerIn(CONFIG_OWNERS, key);
export const behaviorOwner = (key: string): IdentityOwner => ownerIn(BEHAVIOR_OWNERS, key);

export function ownedBy(
  value: object,
  ownerOf: (key: string) => IdentityOwner,
  owner: IdentityOwner,
): Readonly<Record<string, unknown>> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => ownerOf(key) === owner));
}

/** Eval fields that enter an identity by value. The rest of the definition is covered elsewhere. */
export function evalFields(evalDef: DiscoveredEval, owner: IdentityOwner): Readonly<Record<string, unknown>> {
  const group = evalDef.evalGroup;
  return Object.fromEntries(
    Object.entries({
      ...evalDef,
      evalGroup: group && {
        id: group.id,
        evalIds: [...group.evalIds],
        definitionHash: group.definitionHash,
        onUnavailable: group.onUnavailable,
      },
    }).filter(([key, value]) => value !== undefined && ownerIn(EVAL_OWNERS, key) === owner),
  );
}

export const evalFieldOwner = (key: string): IdentityOwner =>
  ownerIn(EVAL_OWNERS, key) === "grading" ? "grading" : "execution";

const ownedByEval = (owner: SandboxScheduleOwnerRef): boolean => owner.kind === "eval" || owner.kind === "eval-group";

function hidesBehavior(plan: SandboxCommandPlanNode | undefined): boolean {
  if (plan === undefined || plan.truth === "opaque") return true;
  return plan.truth === "conditional" && plan.children.some(hidesBehavior);
}

function isOpaque(entry: LinkedSandboxBefore | LinkedSandboxAfter): boolean {
  if (entry.kind === "action") return false;
  if (entry.kind === "hook" || entry.fingerprint.kind === "opaque") return true;
  // A callback with a declared identity can change without a new revision.
  const { declaration } = entry;
  return !("command" in declaration) || hidesBehavior(sandboxCommandPlanOf(declaration.command));
}

/**
 * True when the Sandbox layer of an Eval holds a function that runs later. What such a function reads is in no
 * identity, unlike the values of the layer itself.
 */
export function hasOpaqueSandboxLayer({ sandbox }: Pick<DiscoveredEval, "sandbox">): boolean {
  if (sandbox === undefined) return false;
  const { before, after, setupHooks, teardownHooks } = sandboxLayerStateOf(sandbox);
  return (
    setupHooks.length > 0 ||
    teardownHooks.length > 0 ||
    after.some((entry) => entry.kind !== "action") ||
    before.some(
      (entry) =>
        entry.kind === "hook" ||
        (entry.kind === "command" &&
          (entry.declaration.kind === "opaque" || hidesBehavior(sandboxCommandPlanOf(entry.declaration.command)))),
    )
  );
}

/**
 * True when an Eval or its Group runs a function whose effect replay cannot see.
 * `t.onCleanup` is not one of them: it runs after the last interaction.
 */
export function hasOpaqueEvalLifecycle(pair: PreparedRunPair): boolean {
  const plugins = [...pair.plugin.evalLifecycles, ...pair.plugin.groupLifecycles];
  if (plugins.some((plugin) => plugin.scope !== "experiment" && (plugin.hasSetup || plugin.hasTeardown))) return true;
  if (pair.plan._tag !== "Sandbox") return false;
  const { pair: linked, providerPlan } = pair.plan;
  return (
    [...linked.before, ...linked.after].some((entry) => ownedByEval(entry.owner) && isOpaque(entry)) ||
    (linked.fingerprint.lifecycle ?? []).some((entry) => ownedByEval(entry.owner)) ||
    linked.pluginLifecycles.some((entry) => ownedByEval(entry.owner)) ||
    (ownedByEval(linked.templateOwner) && providerPlan.caseKind === "custom")
  );
}
