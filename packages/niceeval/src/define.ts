// @concord-file
// @concord-implements docs/feature/plugins/library.md
import { withLoaderExecutionPhase } from "./loaders/runtime.ts";
import { createDirectAgentContract, type Adapter } from "./adapter.ts";
import { assertRequiredModelRoles, normalizeModelRoles } from "./model-roles.ts";
import { parseAdapterFlags } from "./adapter-flags.ts";
import { decodeExperimentFlags } from "./experiment/flags.ts";
import {
  EXPERIMENT_DISPLAY_NAME_MAX_BYTES,
  experimentDisplayName,
  InvalidExperimentDisplayName,
  type ExperimentDisplayName,
} from "./experiment/presentation.ts";
// 定义入口:把用户对象规格化成核心认得的形状。options 禁止提供 id；
// 发现阶段读取入口的 export const id，未声明时由文件路径推导(见 runner/discover.ts)。

import type {
  DirectAgent,
  DirectAgentAppValidation,
  DirectAgentDef,
  DirectAgentDefWithCreate,
  DirectAgentRuntime,
  Turn,
  TurnInput,
  Config,
  EvalInput,
  EvalGroupDefinition,
  EvalGroupInput,
  EvalDefinition,
  EvalDefinitionFields,
  ExperimentDefinition,
  ExperimentInput,
  SharedStateConfig,
  SandboxCacheConfig,
  SandboxAgent,
  SandboxAgentDef,
  ScoreEvalInput,
  ScoreTestContext,
  TestContext,
  JsonValue,
  DatasetInput,
  DatasetDefinition,
} from "./types.ts";
import { normalizeJudgeSelection } from "./runner/judge-config.ts";
import { assertStableAgentIdentity } from "./agents/provisioner.ts";
import { normalizeWorkspaceAccessRequirement } from "./workspace-access/validation.ts";
import { isJudgeProvider } from "./judge/provider.ts";
import { isTraceSource } from "./o11y/telemetry/source.ts";
import { MigrationRequiredError, captureMigrationSource } from "./error-assistance/index.ts";

import {
  brandDatasetDefinition,
  brandEvalDefinition,
  brandEvalGroupDefinition,
  brandExperimentDefinition,
  isEvalDefinition,
} from "./types.ts";
import {
  customProviderSandbox,
  isSandboxLayer,
  sandboxLayerStateOf,
  type CustomProviderSandboxOptions,
  type SandboxLayer,
} from "./sandbox/layer.ts";
import { Effect, Result, Schema } from "effect";
import { assertEvidenceCoverage } from "./assertions/coverage.ts";
import {
  effectAgentCallback,
  attachAgentEffects,
  authorCallbackEffect,
  type InternalDirectAgentDefinition,
  type InternalSandboxAgentDefinition,
} from "./agents/agent-effects.ts";
import { isPluginInstance, assertPluginOwner, type PluginInstance, type PluginOwner } from "./plugin/contracts.ts";
import { normalizeStateBindings } from "./state/definition.ts";

/** Recognize only the retired flat configuration, without evaluating getters. */
function normalizeDefinitionJudge(value: unknown, label: string) {
  if (!isJudgeProvider(value) && typeof value === "object" && value !== null && !Array.isArray(value)) {
    const prototype = Object.getPrototypeOf(value);
    const legacyKeys = ["model", "baseUrl", "apiKeyEnv", "timeoutMs", "maxOutputTokens"];
    if (
      (prototype === Object.prototype || prototype === null) &&
      Reflect.ownKeys(value).every((key) => {
        const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
        return typeof key === "string" && legacyKeys.includes(key) && descriptor !== undefined && "value" in descriptor;
      })
    ) {
      throw new MigrationRequiredError({
        occurrences: [
          {
            guideId: "judge-provider",
            subject: label.replace("() ", "."),
            source: captureMigrationSource(),
          },
        ],
      });
    }
  }
  return normalizeJudgeSelection(value, label);
}
// 发现期必须区分 defineScoreEval 的真正产物与运行时手写 `{ evaluationKind: "score" }` 的裸对象。
// WeakSet 是模块私有来源证明；Definition 本身另有 types.ts 的私有 symbol 品牌供类型层使用。
const definedScoreEvals = new WeakSet<object>();

/** Define a closed set of real Eval definitions sharing one physical Sandbox. */
export function defineEvalGroup<const Sandbox extends SandboxLayer | undefined>(
  input: EvalGroupInput<Sandbox>,
): EvalGroupDefinition {
  if (!Array.isArray(input.evals) || input.evals.length === 0) {
    throw new TypeError(
      "defineEvalGroup evals must be a non-empty array of defineEval()/defineScoreEval() definitions.",
    );
  }
  input.evals.forEach((member, index) => {
    if (!isEvalDefinition(member)) {
      throw new TypeError(
        `defineEvalGroup evals[${index}] must be the object returned by defineEval() or defineScoreEval().`,
      );
    }
  });
  assertSandboxLayer(input.sandbox, "defineEvalGroup");
  if (input.onUnavailable !== "stop-group" && input.onUnavailable !== "replace-sandbox") {
    throw new TypeError('defineEvalGroup onUnavailable must be "stop-group" or "replace-sandbox".');
  }
  const [first, ...rest] = input.evals;
  return brandEvalGroupDefinition({
    evals: Object.freeze([first, ...rest]),
    onUnavailable: input.onUnavailable,
    ...(input.sandbox ? { sandbox: input.sandbox } : {}),
    ...(input.plugins === undefined
      ? {}
      : { plugins: normalizePlugins(input.plugins, "defineEvalGroup plugins", "group") }),
  });
}

/** @internal 仅供 discoverEvals 验证 score 题型来源。 */
export function isDefinedScoreEval(value: object): boolean {
  return definedScoreEvals.has(value);
}

function assertAuthorLifecycleNames(def: object, owner: string): void {
  for (const [previous, current] of [
    ["setup", "before"],
    ["teardown", "after"],
  ] as const) {
    if (Object.hasOwn(def, previous))
      throw new TypeError(`${owner}.${previous} is no longer supported; use ${current}.`);
  }
}

/** 沙箱型 agent:在沙箱里 spawn 一个 coding agent 的 CLI,跑完读回 transcript。 */
export function defineSandboxAgent(def: SandboxAgentDef): SandboxAgent {
  const before = def.before;
  const after = def.after;
  assertAuthorLifecycleNames(def, "Agent");
  if (!def.name) throw new Error(`defineSandboxAgent requires name.`);
  assertEvidenceCoverage(def.evidenceCoverage, "defineSandboxAgent");
  if (Object.hasOwn(def, "install") && Object.hasOwn(def, "ensure")) {
    throw new TypeError("defineSandboxAgent cannot declare both install and ensure; use install only.");
  }
  const declaration = def.install ?? def.ensure;
  if (declaration === undefined) throw new Error("defineSandboxAgent requires an install declaration.");
  const install = Array.isArray(declaration) ? declaration : [declaration];
  if (install.length === 0) throw new Error("defineSandboxAgent requires an install declaration.");
  for (const entry of install) assertStableAgentIdentity(entry.identity);
  if (def.ensure !== undefined) {
    const source = captureMigrationSource();
    const file = source.state === "located" ? `${source.file}:${source.line}` : "source unavailable";
    console.warn(
      `${file}: defineSandboxAgent({ ensure }) is deprecated; replace ensure with install: defineSandboxAgent({ install }).`,
    );
  }
  if (def.sandbox !== undefined) {
    if (!isSandboxLayer(def.sandbox)) {
      throw new TypeError("defineSandboxAgent sandbox must be a SandboxLayer created by sandboxLayer().");
    }
    if (sandboxLayerStateOf(def.sandbox).kind !== "command-only") {
      throw new TypeError(
        "defineSandboxAgent sandbox must be command-only; an Agent cannot provide a Sandbox template.",
      );
    }
  }
  const agent: SandboxAgent = {
    name: def.name,
    kind: "sandbox",
    defineEval,
    defineScoreEval,
    evidenceCoverage: def.evidenceCoverage,
    sandbox: def.sandbox,
    install,
    installers: def.installers ?? [],
    before: def.before,
    tracing: def.tracing,
    spanMapper: def.spanMapper,
    send: def.send,
    classifySendFailure: def.classifySendFailure,
    after: def.after,
  };
  return attachAgentEffects(agent, {
    send: (input, context) =>
      authorCallbackEffect(() => withLoaderExecutionPhase("Adapter send", () => def.send(input, context))),
    before:
      before === undefined
        ? () => Effect.void
        : (sandbox, context) => authorCallbackEffect(() => before(sandbox, context)),
    after:
      after === undefined
        ? () => Effect.void
        : (sandbox, context) => authorCallbackEffect(() => after(sandbox, { ...context, sandbox })),
  });
}

/** @internal Creates a Promise facade while retaining a built-in Effect runtime. */
export function makeSandboxAgent(
  def: Omit<SandboxAgentDef, "send" | "before" | "after" | "install" | "ensure"> & {
    readonly install: NonNullable<SandboxAgentDef["install"]>;
  } & InternalSandboxAgentDefinition,
): SandboxAgent {
  const { send, before, after, ...publicDefinition } = def;
  const agent = defineSandboxAgent({
    ...publicDefinition,
    send: effectAgentCallback(send, (_input, context) => context.signal),
    before: effectAgentCallback(before, (_sandbox, context) => context.signal),
    after: effectAgentCallback(after, (_sandbox, context) => context.signal),
  });
  return attachAgentEffects(agent, {
    send,
    before,
    after,
  });
}

/** Direct Agent:在 send 里直接驱动函数、SDK 或服务端点；可选 `create(ctx)` 按 Attempt 提供业务对象。 */
export function defineAgent<App extends object>(
  def: DirectAgentDefWithCreate<App> & DirectAgentAppValidation<NoInfer<App>>,
): DirectAgent<App>;
export function defineAgent(def: DirectAgentDef): DirectAgent;
export function defineAgent(
  def: Omit<DirectAgentDef, "create" | "send" | "after"> & {
    readonly create?:
      | ((ctx: import("./agents/types.ts").DirectAgentCreateContext) => object | Promise<object>)
      | undefined;
    readonly send: (input: TurnInput, ctx: never) => Promise<Turn>;
    readonly after?: ((ctx: never) => void | Promise<void>) | undefined;
  },
): DirectAgentRuntime {
  const before = def.before;
  const after = def.after;
  const create = def.create;
  assertAuthorLifecycleNames(def, "Agent");
  if (!def.name) throw new Error(`defineAgent requires name.`);
  if (create !== undefined && typeof create !== "function") {
    throw new TypeError("defineAgent create must be a function.");
  }
  assertEvidenceCoverage(def.evidenceCoverage, "defineAgent");
  const contract = create === undefined ? undefined : createDirectAgentContract<object>(def.name);
  const agent: DirectAgentRuntime = {
    name: def.name,
    kind: "direct",
    defineEval:
      contract === undefined
        ? (defineEval as DirectAgentRuntime["defineEval"])
        : (contract.defineEval as DirectAgentRuntime["defineEval"]),
    defineScoreEval:
      contract === undefined
        ? (defineScoreEval as DirectAgentRuntime["defineScoreEval"])
        : (contract.defineScoreEval as DirectAgentRuntime["defineScoreEval"]),
    evidenceCoverage: def.evidenceCoverage,
    before: def.before,
    ...(create === undefined ? {} : { create }),
    tracing: def.tracing,
    spanMapper: def.spanMapper,
    send: def.send as DirectAgentRuntime["send"],
    classifySendFailure: def.classifySendFailure,
    ...(after === undefined ? {} : { after: after as NonNullable<DirectAgentRuntime["after"]> }),
  };
  if (contract !== undefined) contract.attach(agent);
  return attachAgentEffects(agent, {
    send: (input, context) =>
      authorCallbackEffect(() => withLoaderExecutionPhase("Adapter send", () => def.send(input, context as never))),
    before:
      before === undefined ? () => Effect.void : (_sandbox, context) => authorCallbackEffect(() => before(context)),
    after:
      after === undefined
        ? () => Effect.void
        : (_sandbox, context) => authorCallbackEffect(() => after(context as never)),
  });
}

/** @internal Creates a Promise facade while retaining a built-in Effect runtime. */
export function makeDirectAgent(
  def: Omit<DirectAgentDef, "send" | "before" | "after"> & InternalDirectAgentDefinition,
): DirectAgent {
  const { send, before, after, ...publicDefinition } = def;
  const agent = defineAgent({
    ...publicDefinition,
    send: effectAgentCallback(send, (_input, context) => context.signal),
    before: effectAgentCallback(before, (context) => context.signal),
    after: effectAgentCallback(after, (context) => context.signal),
  });
  return attachAgentEffects(agent, {
    send,
    before: (_sandbox, context) => before(context),
    after: (_sandbox, context) => after(context),
  });
}

/** 会话型 eval(通过制:一个 eval 折叠成一分)。options 不接受 id；入口可用 export const id 固定 ID，缺省从路径推导。 */
export function defineEval<const Sandbox extends SandboxLayer | undefined = undefined>(
  def: EvalInput<Sandbox>,
): EvalDefinition<"pass", TestContext, Sandbox> {
  return defineEvalForContext("pass", def);
}

/**
 * 计分制 eval:Fact verdict uses 与 Fact score uses 可以读取同一份证据；正常返回由 Runner
 * 自动关闭计分收集器。字段与 `defineEval` 同形，禁止提供 id，由发现期推导。
 */
export function defineScoreEval<const Sandbox extends SandboxLayer | undefined = undefined>(
  def: ScoreEvalInput<Sandbox>,
): EvalDefinition<"score", ScoreTestContext, Sandbox> {
  return defineEvalForContext("score", def);
}

/** 数据集评测(通过制:按数据行展开一批 eval)。options 不接受 id；入口可用 export const id 固定 ID，缺省从路径推导。 */
export function defineDataset<TRow>(
  def: Omit<DatasetInput<TRow, "pass">, "evaluationKind">,
): DatasetDefinition<TRow, "pass"> {
  if (typeof def.test !== "function") {
    throw new TypeError("defineDataset requires an async test(t, row) function.");
  }
  if (!Array.isArray(def.data) && typeof def.data !== "function") {
    throw new TypeError("defineDataset data must be an array or a function returning an array.");
  }
  return brandDatasetDefinition({
    ...def,
    ...(def.workspaceAccess === undefined
      ? {}
      : {
          workspaceAccess: normalizeWorkspaceAccessRequirement(def.workspaceAccess, "defineDataset() workspaceAccess"),
        }),
    evaluationKind: "pass",
  });
}

/** 计分制数据集评测(按数据行展开一批 score eval)。options 不接受 id；入口可用 export const id 固定 ID，缺省从路径推导。 */
export function defineScoreDataset<TRow>(
  def: Omit<DatasetInput<TRow, "score">, "evaluationKind">,
): DatasetDefinition<TRow, "score"> {
  if (typeof def.test !== "function") {
    throw new TypeError("defineScoreDataset requires an async test(t, row) function.");
  }
  if (!Array.isArray(def.data) && typeof def.data !== "function") {
    throw new TypeError("defineScoreDataset data must be an array or a function returning an array.");
  }
  return brandDatasetDefinition({
    ...def,
    ...(def.workspaceAccess === undefined
      ? {}
      : {
          workspaceAccess: normalizeWorkspaceAccessRequirement(
            def.workspaceAccess,
            "defineScoreDataset() workspaceAccess",
          ),
        }),
    evaluationKind: "score",
  });
}

type EvalFactoryInput<Sandbox extends SandboxLayer | undefined> = Omit<
  EvalInput<Sandbox> | ScoreEvalInput<Sandbox>,
  "test"
> & {
  readonly test: (...args: never[]) => ReturnType<EvalDefinition<"pass", unknown, Sandbox>["test"]>;
};

/** @internal Shared normalization and provenance path for root and Adapter-bound Eval factories. */
export function defineEvalForContext<
  Kind extends "pass" | "score",
  Context,
  const Sandbox extends SandboxLayer | undefined = undefined,
>(kind: Kind, def: EvalFactoryInput<Sandbox>): EvalDefinition<Kind, Context, Sandbox>;
export function defineEvalForContext<
  Kind extends "pass" | "score",
  Context,
  const Sandbox extends SandboxLayer | undefined,
  Fields extends Readonly<Record<PropertyKey, unknown>>,
>(kind: Kind, def: EvalFactoryInput<Sandbox>, internalFields: Fields): EvalDefinition<Kind, Context, Sandbox> & Fields;
// @concord-code
// @concord-implements docs/feature/compile-time-contracts/use-case/three-levels.md
export function defineEvalForContext<
  Kind extends "pass" | "score",
  Context,
  const Sandbox extends SandboxLayer | undefined = undefined,
>(
  kind: Kind,
  def: EvalFactoryInput<Sandbox>,
  internalFields: Readonly<Record<PropertyKey, unknown>> = {},
): EvalDefinition<Kind, Context, Sandbox> {
  const factory = kind === "pass" ? "defineEval" : "defineScoreEval";
  if (Object.hasOwn(def, "id")) {
    throw new Error(
      `${factory} does not accept id; declare export const id = "…" in the entry module, or omit it to use the file path.`,
    );
  }
  if (Object.hasOwn(def, "evaluationKind")) {
    throw new Error(`${factory} does not accept evaluationKind; it is always set to ${JSON.stringify(kind)}.`);
  }
  if (Object.hasOwn(def, "configHash")) {
    throw new Error(`${factory} does not accept configHash; configHash is computed during run planning.`);
  }
  if (typeof def.test !== "function") {
    throw new Error(`${factory} requires an async test(t) function.`);
  }
  assertSandboxLayer(def.sandbox, factory);
  const result = brandEvalDefinition({
    ...normalizeEvalFields(def),
    ...internalFields,
    evaluationKind: kind,
    test: def.test,
  });
  if (kind === "score") definedScoreEvals.add(result);
  return result as EvalDefinition<Kind, Context, Sandbox>;
}

/** 实验:可签入的运行配置(怎么跑这批 eval)。 */
export function defineExperiment<const A extends Adapter>(def: ExperimentInput<A>): ExperimentDefinition<A>;
// @concord-code
// @concord-implements docs/feature/compile-time-contracts/use-case/three-levels.md
export function defineExperiment(
  def: Omit<ExperimentInput, "flags"> & { readonly flags?: unknown },
): ExperimentDefinition {
  rejectRemovedField(def, "judgeRuntime", "Use judge.");
  rejectRemovedField(
    def,
    "classifyFailure",
    "Use built-in failure classification or ExperimentFatalError / EvalFatalError.",
  );
  rejectRemovedField(def, "agent", "Use adapter to select the tested Agent or Adapter.");
  if (Object.hasOwn(def, "id")) {
    throw new Error(
      `defineExperiment does not accept id; declare export const id = "…" in the entry module, or omit it to use the file path.`,
    );
  }
  const adapter = def.adapter;
  if (adapter?.kind !== "custom" && def.models !== undefined) {
    throw new TypeError("Experiment models is only supported by custom Adapters.");
  }
  const models = adapter?.kind === "custom" ? normalizeModelRoles(def) : undefined;
  if (adapter?.kind === "custom")
    assertRequiredModelRoles(adapter.requiredModelRoles, models, `Adapter "${adapter.name}"`);
  const judge = def.judge === undefined ? undefined : normalizeDefinitionJudge(def.judge, "defineExperiment() judge");
  assertSandboxLayer(def.sandbox, "defineExperiment");
  if (adapter === undefined || adapter.kind === "custom") {
    if (
      def.sandbox !== undefined ||
      def.sandboxReuse === true ||
      def.sandboxCache !== undefined ||
      def.diff !== undefined
    ) {
      throw new Error(
        `${adapter === undefined ? "Experiments without an Adapter" : "Custom Adapter experiments"} do not support sandbox, sandboxReuse, sandboxCache, or diff.`,
      );
    }
    if (def.budget !== undefined) {
      throw new Error(
        `${adapter === undefined ? "Experiments without an Adapter" : "Custom Adapter experiments"} do not support budget because complete application usage is not collected.`,
      );
    }
  }
  assertAuthorLifecycleNames(def, "Experiment");
  // before 是实验级生命周期钩子(整场一次,宿主机侧,见 runner/types.ts 的 ExperimentDef.before);
  // 传成非函数(如误把 sandbox 钩子对象塞进来)在解析时就报,不等到调度才炸。
  if (def.before !== undefined && typeof def.before !== "function") {
    throw new Error(
      `experiment.before must be a function ((ctx) => void); use experiment.after for cleanup; to prepare the in-sandbox environment per experiment, chain .before() hooks on the sandbox spec instead.`,
    );
  }
  // teardown 与 setup 是同一个 Experiment lifecycle 边界。非函数值绝不能
  // 伪装成已声明的 cleanup，否则 explicit sharedState recovery 可能在没有
  // 执行补偿的情况下释放 immutable owner generation。
  if (def.after !== undefined && typeof def.after !== "function") {
    throw new Error(
      `Experiment after must be a function ((ctx) => void); use a function-valued paired lifecycle hook so normal cleanup and explicit sharedState recovery can both execute it.`,
    );
  }
  // labels 是报告归类坐标(进 ExperimentRunInfo.labels,不透传 ctx/t):值域 string | number,
  // 解析时即校验,布尔 / 对象 / NaN 直接报错,不等到落盘或报告分组才炸。
  if (def.labels !== undefined) {
    for (const [key, value] of Object.entries(def.labels)) {
      const ok = typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
      if (!ok)
        throw new Error(
          `experiment.labels.${key} must be a string or a finite number; labels are report-side grouping coordinates persisted verbatim into result runs.`,
        );
    }
  }
  const displayName = normalizeExperimentDisplayName(def.displayName);
  const sharedState = normalizeSharedState(def.sharedState);
  const sandboxCache = normalizeSandboxCache(def.sandboxCache, "defineExperiment");
  const diff = normalizeExperimentDiff(def.diff);
  const {
    id: _derivedId,
    adapter: _adapter,
    sharedState: _sharedState,
    sandboxCache: _sandboxCache,
    diff: _diff,
    models: _models,
    ...author
  } = def;
  const flags = decodeExperimentFlags(def.flags === undefined ? {} : def.flags);
  return brandExperimentDefinition({
    ...author,
    models,
    model: models?.default?.model ?? def.model,
    reasoningEffort: models?.default?.reasoningEffort ?? def.reasoningEffort,
    description: def.description,
    displayName,
    adapter,
    flags:
      adapter?.kind === "custom" && adapter.parseFlags !== undefined
        ? parseAdapterFlags(adapter.parseFlags, flags)
        : flags,
    labels: Object.freeze({ ...(def.labels ?? {}) }),
    attempts: def.attempts ?? 1,
    earlyExit: def.earlyExit ?? false,
    evals: Array.isArray(def.evals) ? Object.freeze([...def.evals]) : (def.evals ?? "*"),
    sandboxReuse: def.sandboxReuse === true,
    ...(diff === undefined ? {} : { diff }),
    judge,
    sharedState,
    sandboxCache,
    timeoutMs: def.timeoutMs,
    sandbox: def.sandbox,
    sandboxLabels: def.sandboxLabels,
    budget: def.budget,
    maxConcurrency: def.maxConcurrency,
    before: def.before,
    after: def.after,
    plugins: normalizePlugins(def.plugins ?? [], "defineExperiment plugins", "experiment"),
    state: normalizeStateBindings(def.state),
  });
}

function normalizeExperimentDiff(
  value: unknown,
): { readonly include: readonly string[]; readonly ignore: readonly string[] } | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("defineExperiment diff must be an object with optional include and ignore string arrays.");
  }
  const candidate = value as { include?: unknown; ignore?: unknown };
  for (const key of Object.keys(value)) {
    if (key !== "include" && key !== "ignore") {
      throw new TypeError(
        `defineExperiment diff does not support field ${JSON.stringify(key)}; use include or ignore.`,
      );
    }
  }
  const readList = (field: "include" | "ignore", raw: unknown): readonly string[] => {
    if (raw === undefined) return Object.freeze([]);
    if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
      throw new TypeError(`defineExperiment diff.${field} must be an array of strings.`);
    }
    return Object.freeze([...raw]);
  };
  const include = readList("include", candidate.include);
  const ignore = readList("ignore", candidate.ignore);
  if (include.length === 0 && ignore.length === 0) return undefined;
  return Object.freeze({ include, ignore });
}

function normalizeSandboxCache(
  value: unknown,
  factory: "defineConfig" | "defineExperiment",
): SandboxCacheConfig | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${factory} sandboxCache must be an object with optional before "use" or "bypass".`);
  }
  if (Object.hasOwn(value, "setup"))
    throw new TypeError(`${factory} sandboxCache.setup is no longer supported. Use sandboxCache.before.`);
  const keys = Object.keys(value);
  const before = Reflect.get(value, "before");
  if (keys.some((key) => key !== "before") || (before !== undefined && before !== "use" && before !== "bypass")) {
    throw new TypeError(`${factory} sandboxCache must be an object with optional before "use" or "bypass".`);
  }
  return Object.freeze(before === undefined ? {} : { before });
}

const SharedStateKeyPattern = /^[a-z0-9][a-z0-9._/-]{0,127}$/u;

function normalizeSharedState(value: unknown): SharedStateConfig | undefined {
  if (value === undefined) return undefined;
  const candidate = value as { key?: unknown };
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !Object.hasOwn(value, "key") ||
    Object.keys(value).length !== 1 ||
    typeof candidate.key !== "string" ||
    !SharedStateKeyPattern.test(candidate.key) ||
    candidate.key.startsWith("state/")
  ) {
    throw new TypeError(
      `experiment.sharedState must be exactly { key }, where key is a stable, non-secret string matching [a-z0-9][a-z0-9._/-]{0,127}. The state/ prefix is reserved.`,
    );
  }
  return Object.freeze({ key: candidate.key });
}

function normalizeEvalFields<const Sandbox extends SandboxLayer | undefined>(
  def: EvalInput<Sandbox> | ScoreEvalInput<Sandbox>,
): EvalDefinitionFields<Sandbox> {
  rejectRemovedField(def, "reporters", "Use Config.reporters for project-level reporting.");
  const judge = def.judge === undefined ? undefined : normalizeDefinitionJudge(def.judge, "defineEval() judge");
  return {
    requiredModelRoles: Object.freeze([]),
    description: def.description,
    tags: Object.freeze([...(def.tags ?? [])]),
    sandbox: def.sandbox,
    plugins: normalizePlugins(def.plugins ?? [], "defineEval plugins", "eval"),
    judge,
    timeoutMs: def.timeoutMs,
    metadata: decodeJsonRecord(def.metadata ?? {}, "Eval metadata"),
    diff: Object.freeze({
      include: Object.freeze([...(def.diff?.include ?? [])]),
      ignore: Object.freeze([...(def.diff?.ignore ?? [])]),
    }),
    workspaceAccess:
      def.workspaceAccess === undefined
        ? undefined
        : normalizeWorkspaceAccessRequirement(def.workspaceAccess, "defineEval() workspaceAccess"),
  };
}

// @concord-code
// @concord-implements docs/feature/plugins/library.md
function normalizePlugins<Owner extends PluginOwner>(
  value: readonly PluginInstance<Owner>[],
  label: string,
  owner: Owner,
): readonly PluginInstance<Owner>[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array.`);
  return Object.freeze(
    value.map((plugin, index) => {
      if (!isPluginInstance(plugin)) throw new TypeError(`${label}[${index}] must be created by definePlugin().`);
      assertPluginOwner(plugin, owner, `${label}[${index}]`);
      return plugin;
    }),
  );
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value !== "object") return false;
  return Object.values(value).every(isJsonValue);
}

const JsonValueSchema = Schema.declare<JsonValue>(isJsonValue);
const JsonRecordSchema = Schema.Record(Schema.String, JsonValueSchema);

function deepFreezeJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    const items: JsonValue[] = value.map(deepFreezeJson);
    Object.freeze(items);
    return items;
  }
  if (value !== null && typeof value === "object") {
    const record: globalThis.Record<string, JsonValue> = Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, deepFreezeJson(child)]),
    );
    Object.freeze(record);
    return record;
  }
  return value;
}

function decodeJsonRecord(value: unknown, label: string): Readonly<globalThis.Record<string, JsonValue>> {
  const decoded = Schema.decodeUnknownResult(JsonRecordSchema, { errors: "all" })(value);
  if (Result.isFailure(decoded)) throw new TypeError(`${label} must be JSON-compatible: ${String(decoded.failure)}`);
  return Object.freeze(
    Object.fromEntries(Object.entries(decoded.success).map(([key, child]) => [key, deepFreezeJson(child)])),
  );
}

/**
 * `SandboxLayer` 的品牌只由 `niceeval/sandbox` 工厂写入。动态 TSX/JS 调用绕过静态类型时，
 * 不接受看似相同的裸对象，以免在 linker 阶段才得到难以定位的错误。
 */
function assertSandboxLayer(value: unknown, factory: string): void {
  if (value !== undefined && !isSandboxLayer(value)) {
    throw new TypeError(
      `${factory} sandbox must be a SandboxLayer created by a niceeval/sandbox factory (for example dockerSandbox(), dockerComposeSandbox(), e2bSandbox(), or vercelSandbox()).`,
    );
  }
}

function normalizeTelemetryConfig(value: unknown): Config["telemetry"] {
  if (value === undefined) return undefined;
  if (isTraceSource(value)) return value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(
      "defineConfig() telemetry must be a { host?, port? } receiver config or a TraceSource created by niceeval/telemetry",
    );
  }
  const keys = Object.keys(value);
  for (const key of keys) {
    if (key !== "host" && key !== "port") {
      throw new TypeError(
        `defineConfig() telemetry has unknown option ${JSON.stringify(key)}; use { host?, port? } or a TraceSource created by niceeval/telemetry`,
      );
    }
  }
  const host = Reflect.get(value, "host");
  if (host !== undefined && (typeof host !== "string" || host.trim().length === 0)) {
    throw new TypeError("defineConfig() telemetry.host must be a non-empty string");
  }
  const port = Reflect.get(value, "port");
  if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535)) {
    throw new TypeError("defineConfig() telemetry.port must be an integer between 1 and 65535");
  }
  return Object.freeze({
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
  });
}

/** 项目级配置。 */
export function defineConfig(config: Config): Config {
  rejectRemovedField(config, "judgeRuntime", "Use judgeProvider.");
  rejectRemovedField(config, "workspace", "Use the project directory as the working directory.");
  const sandboxCache = normalizeSandboxCache(config.sandboxCache, "defineConfig");
  const telemetry = normalizeTelemetryConfig(config.telemetry);
  const judgeProvider =
    config.judgeProvider === undefined
      ? undefined
      : normalizeDefinitionJudge(config.judgeProvider, "defineConfig() judgeProvider");
  if (judgeProvider !== undefined && !isJudgeProvider(judgeProvider)) {
    throw new TypeError("defineConfig() judgeProvider must be a Judge Provider created by niceeval/judge");
  }
  return Object.freeze({
    ...config,
    ...(sandboxCache === undefined ? {} : { sandboxCache }),
    ...(telemetry === undefined ? {} : { telemetry }),
    ...(judgeProvider === undefined ? {} : { judgeProvider }),
  });
}

/**
 * 自定义沙箱 provider:`create` 直接返回一个实现 `Sandbox` 接口的实例,不需要 niceeval 内置支持
 * 这个 provider 名字。用于接入 docker/vercel/e2b 之外的运行环境(自建 VM、Modal、Fly 等)。
 */
export function defineSandbox(def: CustomProviderSandboxOptions): SandboxLayer<"template-bearing"> {
  return customProviderSandbox(def);
}

function rejectRemovedField(value: object, field: string, replacement: string): void {
  if (Object.hasOwn(value, field)) throw new TypeError(`${field} is no longer supported. ${replacement}`);
}

/** Explicit displayName is validated at definition time so discovery fails before any Invocation exists. */
function normalizeExperimentDisplayName(value: unknown): ExperimentDisplayName | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new InvalidExperimentDisplayName(
      "Experiment displayName must be a string. Omit it to display the full Experiment ID.",
    );
  }
  const decoded = experimentDisplayName(value);
  if (Result.isFailure(decoded)) {
    throw new InvalidExperimentDisplayName(
      `Invalid Experiment displayName (${decoded.failure.reason}). Use one line of 1-${EXPERIMENT_DISPLAY_NAME_MAX_BYTES} UTF-8 bytes without leading or trailing whitespace or control characters.`,
    );
  }
  return decoded.success;
}
