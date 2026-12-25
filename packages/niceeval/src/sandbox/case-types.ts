// Sandbox case 的共享类型面:种类、source、能力、物化结果与注册表条目。
// provider 完成态与 materializer 见 layer.ts / runtime.ts；身份算法见 identity.ts。
// 契约单源:docs/feature/sandbox/architecture/case.md。

import type { JsonValue } from "../shared/types.ts";
import type { CommandResult, Sandbox } from "./types.ts";
import type { AttemptBeforeCache, SandboxProviderBackend } from "./backend.ts";
import type { BeforeCacheStart } from "./layer.ts";
import type { BuildKey, CaseKey, SandboxCaseKind } from "./identity.ts";

export type { SandboxCaseKind };

/** 逐服务采证与控制;不进 Sandbox 接口。 */
export interface ServiceController {
  exec(service: string, command: string[]): Promise<CommandResult>;
  collectLogs(service: string): Promise<Buffer>;
  stop(service: string): Promise<void>;
}

/** provider 可序列化、可 detached stop 的资源定位。 */
export type ProviderLocator = JsonValue;

export interface SandboxLocator {
  readonly sandboxId: string;
  readonly provider?: string | undefined;
}

/** case 返回的资源组:清理与留存对着它,不是对着主 Sandbox 单独 stop。 */
export interface SandboxResourceGroup {
  readonly primary: SandboxLocator;
  readonly resources: ProviderLocator;
  stop(): Promise<void>;
}

/** The group NiceEval owns: releasing an Attempt can leave its scene to the user instead of deleting it. */
export interface OwnedSandboxResourceGroup extends SandboxResourceGroup {
  readonly retained: boolean;
  /** Hands the scene to the user. Later `stop()` calls, including those of outer Scopes, leave it alone. */
  retain(): void;
}

/** materialize 成功后的完整产物:永远只有一个主 Sandbox。 */
export interface MaterializedSandboxCase {
  readonly beforeCache:
    | { readonly _tag: "None" }
    | { readonly _tag: "AttemptCaptured"; readonly capability: AttemptBeforeCache }
    | { readonly _tag: "RunPrepared"; readonly start: BeforeCacheStart };
  /** 唯一主 Sandbox:Agent / Eval / 文件 API / workdir / 分类账 / diff 都观察它。 */
  readonly sandbox: Sandbox;
  /**
   * provider 原始 backend:author facade 的唯一构建输入。只服务 runner 的 attempt-scope
   * 请求执行,不进公共 Sandbox API,也不进 registry / stop / suspend / ledger 等资源流程。
   */
  readonly authorBackend: SandboxProviderBackend;
  readonly services: { readonly _tag: "None" } | { readonly _tag: "Available"; readonly value: ServiceController };
  readonly group: OwnedSandboxResourceGroup;
  readonly caseKind: SandboxCaseKind;
  readonly caseKey: CaseKey;
  readonly buildKeys: readonly BuildKey[];
  /** 纯数据身份;进指纹与运行记录。 */
  readonly identity: JsonValue;
  /** 物化事实(locator、实际 digest、project name 等),不进 CaseKey。 */
  readonly facts: JsonValue;
}

/** A Provider product before the runtime takes ownership of its resource group. */
export type UnownedSandboxCase = Omit<MaterializedSandboxCase, "group"> & { readonly group: SandboxResourceGroup };

export type AttemptCapturedSandboxCase = MaterializedSandboxCase & {
  readonly beforeCache: { readonly _tag: "AttemptCaptured"; readonly capability: AttemptBeforeCache };
};

/** Provides case identity, cancellation and prepared build locators to materialization; consume supplied locators rather than independently rebuilding the same keys. */
export interface SandboxMaterializeContext {
  readonly evalId: string;
  readonly profile: string;
  readonly signal: AbortSignal;
  /** 构建协调器放行后写入的 BuildKey → locator;无构建的 case 可为空。 */
  readonly buildLocators: ReadonlyMap<BuildKey, JsonValue>;
}
