import { modelRolesToWire, type ModelRolesWire } from "../model-roles.ts";
// 配置身份的字段级投影:`configHash` 的哈希输入本身,加上「同一份输入怎样按字段路径比对」。
//
// 哈希只回答「等不等」,回答不了「哪里变了」。`--accept config:<字段路径>` 与 `--dry` 的逐条
// 作废原因都要后一个答案,而两侧必须来自同一份字段集合——configHash 里有的字段,这里就能按
// 点路径指名;这里指不出来的路径,`--accept` 也就没有对应的差异可授权。
//
// 历史侧的同名投影从落盘重建(`ExperimentRunInfo` + 结果顶层的 adapter/model),这正是
// 「进 configHash 的字段必须落进 run.json」那条规则存在的理由。

import type { LinkedRunPlan } from "../sandbox/plan.ts";
import { sandboxLayerIdentityFor } from "../sandbox/link.ts";
import type { AgentIdentity, AgentInstaller } from "../agents/types.ts";
import type { EvalResult, JsonValue, ResolvedJudgeConfig } from "../types.ts";
import type { AgentRun } from "./types.ts";
import { adapterIdentity } from "../adapter.ts";
import type { AdapterIdentity } from "../record/model/run-context.ts";

/**
 * 一次运行的**配置身份**:`computeConfigHash` 的哈希输入,字段集合与
 * docs/feature/experiments/architecture/cache.md「指纹:两个哈希嵌套」逐字对应。
 *
 * 可选配置必须真的省略键，而不是写入 `undefined` 或一个 Omitted 哨兵；否则未声明配置会
 * 无端改变基础 configHash。新增公开配置字段时只在这里裁决一次「进不进 configHash」。
 */
export interface ConfigIdentity {
  readonly models?: { readonly slots: ModelRolesWire };
  readonly adapter: AdapterIdentity;
  readonly model: DeclaredConfigValue<string>;
  readonly reasoningEffort: DeclaredConfigValue<string>;
  readonly flags: Readonly<globalThis.Record<string, JsonValue>>;
  /** Credential-free Experiment Plugin and receiver behavior. */
  readonly plugins: JsonValue;
  readonly sandboxReuse: boolean;
  /** 实验级默认 agent diff 过滤清单；未声明或全空时省略键，不改变既有 configHash。 */
  readonly diff?: { readonly include: readonly string[]; readonly ignore: readonly string[] };
  /** Stable public key for the shared-state mutex, never a secret or stored state. */
  readonly sharedState?: string;
  readonly state?: JsonValue;
  /** Experiment 作者 layer 身份；物理 provider plan 属于逐 Eval fingerprint，不进入 Run 级身份。 */
  readonly sandboxLayer: JsonValue;
  readonly judgeRuntime: JudgeConfigIdentity;
  /** 声明顺序、精确 installer 配对、安装模式与计划目标平台的完整静态身份。 */
  readonly agentInstalls: readonly JsonValue[];
}

export type DeclaredConfigValue<Value> =
  | { readonly _tag: "Omitted" }
  | { readonly _tag: "Configured"; readonly value: Value };

export type JudgeConfigIdentity =
  | { readonly _tag: "Unconfigured" }
  | {
      readonly _tag: "Configured";
      readonly provider: ResolvedJudgeConfig["provider"];
      readonly model: string;
      readonly baseUrl: string;
      readonly credential: ResolvedJudgeConfig["credential"];
      readonly timeoutMs: number;
      readonly maxResponseBytes: number;
      readonly supportsImages?: boolean;
      readonly reasoningEffort?: ResolvedJudgeConfig["reasoningEffort"];
      /** Present only when the author sets it; a catalog value is audit data. */
      readonly contextWindow?: number;
      /** Names only. A value may be a credential, and a digest of a short secret can be guessed. */
      readonly headers?: readonly string[];
      /** Header name to environment variable name. */
      readonly headersEnv?: Readonly<globalThis.Record<string, string>>;
      readonly protocol: ResolvedJudgeConfig["protocol"];
    };

/** manifest 相减得出的一条具名差异;`selector` 原样可复制进 `--accept`。 */
export type ConfigFieldDelta =
  | {
      readonly _tag: "Added";
      readonly selector: string;
      readonly from?: never;
      readonly to: string;
    }
  | {
      readonly _tag: "Removed";
      readonly selector: string;
      readonly from: string;
      readonly to?: never;
    }
  | {
      readonly _tag: "Changed";
      readonly selector: string;
      readonly from: string;
      readonly to: string;
    };

export function addedConfigField(selector: string, to: string): ConfigFieldDelta {
  return { _tag: "Added", selector, to };
}

export function removedConfigField(selector: string, from: string): ConfigFieldDelta {
  return { _tag: "Removed", selector, from };
}

export function changedConfigField(selector: string, from: string, to: string): ConfigFieldDelta {
  return { _tag: "Changed", selector, from, to };
}

// Identity outlives author callbacks; retain its input snapshot without freezing internal values.
function copyJson<Value extends JsonValue>(value: Value): Value {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((entry) => copyJson(entry)) as Value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, copyJson(entry)])) as Value;
}

function orderedConfigIdentity(identity: ConfigIdentity): ConfigIdentity {
  const { sharedState, diff, ...withoutOptional } = identity;
  return {
    ...withoutOptional,
    adapter: identity.adapter === null ? null : { ...identity.adapter },
    ...(identity.models === undefined
      ? {}
      : {
          models: {
            slots: Object.fromEntries(Object.entries(identity.models.slots).map(([key, value]) => [key, { ...value }])),
          },
        }),
    model: identity.model,
    reasoningEffort: identity.reasoningEffort,
    flags: copyJson(identity.flags),
    plugins: copyJson(identity.plugins),
    ...(diff === undefined ? {} : { diff: { include: [...diff.include], ignore: [...diff.ignore] } }),
    ...(sharedState === undefined ? {} : { sharedState }),
    sandboxLayer: copyJson(identity.sandboxLayer),
    judgeRuntime:
      identity.judgeRuntime._tag === "Unconfigured"
        ? { _tag: "Unconfigured" as const }
        : {
            _tag: "Configured" as const,
            provider: identity.judgeRuntime.provider,
            model: identity.judgeRuntime.model,
            baseUrl: identity.judgeRuntime.baseUrl,
            credential: { ...identity.judgeRuntime.credential },
            timeoutMs: identity.judgeRuntime.timeoutMs,
            maxResponseBytes: identity.judgeRuntime.maxResponseBytes,
            ...(identity.judgeRuntime.supportsImages === true ? { supportsImages: true } : {}),
            ...(identity.judgeRuntime.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: identity.judgeRuntime.reasoningEffort }),
            ...(identity.judgeRuntime.contextWindow === undefined
              ? {}
              : { contextWindow: identity.judgeRuntime.contextWindow }),
            ...(identity.judgeRuntime.headers === undefined ? {} : { headers: [...identity.judgeRuntime.headers] }),
            ...(identity.judgeRuntime.headersEnv === undefined
              ? {}
              : { headersEnv: { ...identity.judgeRuntime.headersEnv } }),
            protocol: { ...identity.judgeRuntime.protocol },
          },
    agentInstalls: identity.agentInstalls.map((entry) => copyJson(entry)),
  };
}

function sameAgentIdentity(left: AgentIdentity, right: AgentIdentity): boolean {
  return left.agent === right.agent && left.version === right.version && left.revision === right.revision;
}

function installerIdentity(installer: AgentInstaller | undefined): JsonValue {
  if (installer === undefined) return { _tag: "Missing" };
  return {
    _tag: "Matched",
    identity: {
      agent: installer.identity.agent,
      version: installer.identity.version,
      revision: installer.identity.revision,
    },
    installMode: installer.installMode,
    platforms:
      installer.platforms === undefined ? { _tag: "All" } : { _tag: "Listed", values: [...installer.platforms] },
  };
}

/** 计划期一次性冻结全部 install/installer 配对；运行事实与 staged digest 不反写配置身份。 */
export function agentInstallPlansForRun(run: AgentRun): readonly JsonValue[] {
  if (run.adapter === undefined || run.adapter.kind === "custom") return [];
  const agent = run.agent;
  if (agent === undefined) throw new Error("Agent AdapterRun requires its Agent execution implementation.");
  if (agent.kind === "direct") return [];
  return agent.install.map((declaration, index) => ({
    order: index,
    // Frozen identity encoding; author spelling is normalized before this boundary.
    ensure: {
      agent: declaration.identity.agent,
      version: declaration.identity.version,
      revision: declaration.identity.revision,
    },
    installer: installerIdentity(
      agent.installers.find((candidate) => sameAgentIdentity(candidate.identity, declaration.identity)),
    ),
  }));
}

function declaredString(value: string | undefined): DeclaredConfigValue<string> {
  return value === undefined ? { _tag: "Omitted" } : { _tag: "Configured", value };
}

export function judgeConfigIdentity(judge: ResolvedJudgeConfig | undefined): JudgeConfigIdentity {
  return judge === undefined
    ? { _tag: "Unconfigured" }
    : {
        _tag: "Configured",
        provider: judge.provider,
        model: judge.model,
        baseUrl: judge.baseUrl,
        credential: judge.credential,
        timeoutMs: judge.timeoutMs,
        maxResponseBytes: judge.maxResponseBytes,
        ...(judge.supportsImages === true ? { supportsImages: true } : {}),
        ...(judge.reasoningEffort === undefined ? {} : { reasoningEffort: judge.reasoningEffort }),
        ...(judge.contextWindow === undefined ? {} : { contextWindow: judge.contextWindow }),
        ...(judge.headers === undefined ? {} : { headers: Object.keys(judge.headers).sort() }),
        ...(judge.headersEnv === undefined ? {} : { headersEnv: judge.headersEnv }),
        protocol: judge.protocol,
      };
}

/** The Judge configuration that `configIdentityPaths` wrote into a manifest. */
export function judgeConfigFromPaths(config: Readonly<globalThis.Record<string, JsonValue>>): JudgeConfigIdentity {
  const judge: globalThis.Record<string, unknown> = {};
  for (const [path, value] of Object.entries(config)) {
    const [group, field, nested] = path.split(".");
    if (group !== "judgeRuntime" || field === undefined) continue;
    judge[field] = nested === undefined ? value : { ...(judge[field] as object | undefined), [nested]: value };
  }
  if (Object.keys(judge).length === 0) return { _tag: "Unconfigured" };
  return { _tag: "Configured", ...judge } as unknown as JudgeConfigIdentity;
}

/** Judge settings that never reach the text a simulated user writes. */
const NOT_IN_REPLIES = ["credential", "timeoutMs"] as const;

/** The model configuration that writes simulated user replies. */
export function replyModelIdentity(judge: JudgeConfigIdentity) {
  if (judge._tag === "Unconfigured") return judge;
  return Object.fromEntries(Object.entries(judge).filter(([key]) => !NOT_IN_REPLIES.some((name) => name === key)));
}

/** True for a `judgeRuntime.*` path that `replyModelIdentity` keeps. */
export const isReplyModelPath = (path: string): boolean => {
  const [group, field] = path.split(".", 2);
  return group === "judgeRuntime" && !NOT_IN_REPLIES.some((name) => name === field);
};

/** 本次解析后配置的身份投影。 */
export function configIdentityForRun(
  run: AgentRun,
  plan: LinkedRunPlan,
  judge: ResolvedJudgeConfig | undefined = undefined,
): ConfigIdentity {
  return orderedConfigIdentity({
    adapter: adapterIdentity(run.adapter),
    ...(run.adapter?.kind === "custom" ? { models: { slots: modelRolesToWire(run.models ?? {}) } } : {}),
    model: declaredString(run.model),
    reasoningEffort: declaredString(run.reasoningEffort),
    flags: run.flags,
    plugins: run.pluginBehavior ?? [],
    sandboxReuse: run.sandboxReuse ?? false,
    ...(run.diff === undefined ? {} : { diff: { include: [...run.diff.include], ignore: [...run.diff.ignore] } }),
    ...(run.sharedState === undefined ? {} : { sharedState: run.sharedState.key }),
    sandboxLayer: sandboxLayerIdentityFor(plan.pair, "experiment"),
    judgeRuntime: judgeConfigIdentity(judge),
    agentInstalls: agentInstallPlansForRun(run),
  });
}

/**
 * 历史条目的同一份投影,从落盘重建。缺 `ExperimentRunInfo`(第三方 harness 写的结果)时
 * 配置面无从重算,返回 `undefined`——差异算不出就如实算不出,不猜。
 */
export function configIdentityFromResult(result: EvalResult): ConfigIdentity | undefined {
  const exp = result.experiment;
  if (exp === undefined) return undefined;
  return orderedConfigIdentity({
    adapter: result.adapter,
    ...(exp.models === undefined ? {} : { models: { slots: exp.models } }),
    model: declaredString(result.model),
    reasoningEffort: declaredString(exp.reasoningEffort),
    flags: exp.flags ?? {},
    plugins: exp.plugins ?? [],
    sandboxReuse: exp.sandboxReuse ?? false,
    ...(exp.diff === undefined ? {} : { diff: { include: [...exp.diff.include], ignore: [...exp.diff.ignore] } }),
    ...(exp.sharedState === undefined ? {} : { sharedState: exp.sharedState.key }),
    sandboxLayer: exp.sandboxLayer,
    judgeRuntime: judgeConfigIdentity(exp.judgeRuntime),
    agentInstalls: exp.agentInstalls,
  });
}

/**
 * 身份 → 字段路径表。真正未声明的配置不会生成对象键或字段路径。
 */
function flatten(identity: ConfigIdentity): Map<string, JsonValue> {
  const out = new Map<string, JsonValue>();
  const put = (path: string, value: JsonValue): void => {
    out.set(path, value);
  };
  const putDeclared = <Value extends JsonValue>(path: string, value: DeclaredConfigValue<Value>): void => {
    if (value._tag === "Configured") put(path, value.value);
  };
  if (identity.adapter === null) {
    put("adapter", null);
  } else {
    put("adapter.name", identity.adapter.name);
    put("adapter.contract", identity.adapter.contract);
    put("adapter.behaviorRevision", identity.adapter.behaviorRevision ?? null);
    if (identity.adapter.cleanupTimeoutMs !== undefined)
      put("adapter.cleanupTimeoutMs", identity.adapter.cleanupTimeoutMs);
  }
  if (identity.models !== undefined) {
    for (const [slot, selection] of Object.entries(identity.models.slots)) {
      put(`models.${slot}.model`, selection.model);
      put(`models.${slot}.reasoningEffort`, selection.reasoningEffort);
    }
  }
  putDeclared("model", identity.model);
  putDeclared("reasoningEffort", identity.reasoningEffort);
  put("sandboxReuse", identity.sandboxReuse);
  if (identity.diff !== undefined) {
    put("diff.include", [...identity.diff.include]);
    put("diff.ignore", [...identity.diff.ignore]);
  }
  if (identity.sharedState !== undefined) put("sharedState.key", identity.sharedState);
  if (identity.state !== undefined) put("state", identity.state);
  for (const [key, value] of Object.entries(identity.flags)) put(`flags.${key}`, value);
  put("plugins", identity.plugins);
  put("sandboxLayer", identity.sandboxLayer);
  if (identity.judgeRuntime._tag === "Configured") {
    put("judgeRuntime.provider", identity.judgeRuntime.provider);
    put("judgeRuntime.model", identity.judgeRuntime.model);
    put("judgeRuntime.baseUrl", identity.judgeRuntime.baseUrl);
    put("judgeRuntime.credential.kind", identity.judgeRuntime.credential.kind);
    if (identity.judgeRuntime.credential.kind === "environment")
      put("judgeRuntime.credential.name", identity.judgeRuntime.credential.name);
    put("judgeRuntime.timeoutMs", identity.judgeRuntime.timeoutMs);
    put("judgeRuntime.maxResponseBytes", identity.judgeRuntime.maxResponseBytes);
    if (identity.judgeRuntime.supportsImages === true) put("judgeRuntime.supportsImages", true);
    if (identity.judgeRuntime.reasoningEffort !== undefined)
      put("judgeRuntime.reasoningEffort", identity.judgeRuntime.reasoningEffort);
    if (identity.judgeRuntime.contextWindow !== undefined)
      put("judgeRuntime.contextWindow", identity.judgeRuntime.contextWindow);
    if (identity.judgeRuntime.headers !== undefined) put("judgeRuntime.headers", [...identity.judgeRuntime.headers]);
    if (identity.judgeRuntime.headersEnv !== undefined)
      put("judgeRuntime.headersEnv", { ...identity.judgeRuntime.headersEnv });
    put("judgeRuntime.protocol.kind", identity.judgeRuntime.protocol.kind);
    if (identity.judgeRuntime.protocol.kind === "chat-completions")
      put("judgeRuntime.protocol.maxOutputTokens", identity.judgeRuntime.protocol.maxOutputTokens);
  }
  put("agentInstalls", [...identity.agentInstalls]);
  return out;
}

/**
 * 身份的字段路径投影,供 manifest 的配置面落盘(见 `runner/manifest.ts`)。与差异比对读的是
 * 同一个 `flatten`:清单里指得出的路径,`--accept config:<路径>` 就授权得了,两侧不可能分叉。
 */
export function configIdentityPaths(identity: ConfigIdentity): Array<[string, JsonValue]> {
  return [...flatten(identity)];
}

/** 值的字符串投影:差异明细与 `carriedAccepting` 留痕共用完整值,有界呈现是人读 renderer(`feedback/human.ts`)的职责,不在构造点做。 */
function serializeValue(value: JsonValue): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * 历史侧与本次侧的字段级差异,按 selector 字典序。键的增删同样是一条差异。
 */
export function configDeltas(historical: ConfigIdentity, current: ConfigIdentity): ConfigFieldDelta[] {
  const from = flatten(historical);
  const to = flatten(current);
  const paths = [...new Set([...from.keys(), ...to.keys()])].sort();
  const out: ConfigFieldDelta[] = [];
  for (const path of paths) {
    const hasFrom = from.has(path);
    const hasTo = to.has(path);
    if (hasFrom && hasTo && JSON.stringify(from.get(path)) === JSON.stringify(to.get(path))) continue;
    const fromValue = from.get(path);
    const toValue = to.get(path);
    if (hasFrom && fromValue === undefined) throw new Error(`Missing historical config value for ${path}.`);
    if (hasTo && toValue === undefined) throw new Error(`Missing current config value for ${path}.`);
    const selector = `config:${path}`;
    if (!hasFrom) out.push(addedConfigField(selector, serializeValue(toValue!)));
    else if (!hasTo) out.push(removedConfigField(selector, serializeValue(fromValue!)));
    else out.push(changedConfigField(selector, serializeValue(fromValue!), serializeValue(toValue!)));
  }
  return out;
}

/**
 * 反事实身份:把本次身份里**被授权的那些字段**换回历史值,其余原样。
 *
 * 换出来的身份再算一次指纹,与历史条目落盘的那个相等,才证明「两侧只差这些被授权的字段」——
 * 授权因此不是绕开判据,而是把判据挪到一个明确写下来的口径上重算一次。
 *
 * `sandbox` / `judge` 是整对象进哈希的分组:键在不在本身改变字节,逐字段拼回去会造出两侧都
 * 不存在的形状。分组内**每一条**差异都被授权才整体换回历史对象,否则保持本次值——那样指纹
 * 自然对不上,条目照常重跑,不会静默跨过没被授权的那半。
 */
export function counterfactualConfigIdentity(
  current: ConfigIdentity,
  historical: ConfigIdentity,
  accepted: ReadonlySet<string>,
): ConfigIdentity {
  const differing = new Set(configDeltas(historical, current).map((d) => d.selector));
  const flags: globalThis.Record<string, JsonValue> = { ...current.flags };
  for (const selector of accepted) {
    if (!selector.startsWith("config:flags.")) continue;
    const key = selector.slice("config:flags.".length);
    if (Object.hasOwn(historical.flags, key)) {
      const value = historical.flags[key];
      if (value === undefined) throw new Error(`Missing historical flag value for ${key}.`);
      flags[key] = value;
    } else delete flags[key];
  }
  let sandboxLayer = current.sandboxLayer;
  let plugins = current.plugins;
  let judgeRuntime = current.judgeRuntime;
  let agentInstalls = current.agentInstalls;
  let adapter = current.adapter;
  let models = current.models;
  const rollbackGroups: readonly (
    | "adapter"
    | "sandboxLayer"
    | "plugins"
    | "judgeRuntime"
    | "agentInstalls"
    | "models"
  )[] = ["adapter", "sandboxLayer", "plugins", "judgeRuntime", "agentInstalls", "models"];
  for (const group of rollbackGroups) {
    const paths = [...differing].filter(
      (selector) => selector === `config:${group}` || selector.startsWith(`config:${group}.`),
    );
    if (paths.length === 0 || !paths.every((selector) => accepted.has(selector))) continue;
    if (group === "adapter") adapter = historical.adapter;
    else if (group === "sandboxLayer") sandboxLayer = historical.sandboxLayer;
    else if (group === "plugins") plugins = historical.plugins;
    else if (group === "judgeRuntime") judgeRuntime = historical.judgeRuntime;
    else if (group === "models") models = historical.models;
    else agentInstalls = historical.agentInstalls;
  }
  const sharedState = accepted.has("config:sharedState.key") ? historical.sharedState : current.sharedState;
  const diffPaths = [...differing].filter(
    (selector) => selector === "config:diff" || selector.startsWith("config:diff."),
  );
  const diff =
    diffPaths.length > 0 && diffPaths.every((selector) => accepted.has(selector)) ? historical.diff : current.diff;
  return orderedConfigIdentity({
    adapter,
    ...(models === undefined ? {} : { models }),
    model: accepted.has("config:model") ? historical.model : current.model,
    reasoningEffort: accepted.has("config:reasoningEffort") ? historical.reasoningEffort : current.reasoningEffort,
    flags,
    plugins,
    sandboxReuse: accepted.has("config:sandboxReuse") ? historical.sandboxReuse : current.sandboxReuse,
    ...(diff === undefined ? {} : { diff }),
    ...(sharedState === undefined ? {} : { sharedState }),
    sandboxLayer,
    judgeRuntime,
    agentInstalls,
  });
}
