// sandbox 域类型:运行中 Sandbox、生命周期 hook、命令与文件 IO 的形状。
// 作者声明使用 layer.ts 的闭合 SandboxLayer；本文件不再保留旧 provider spec。

import type { ScopedFeedback } from "../shared/types.ts";
import type { SandboxContent } from "./content.ts";

/** Returns captured stdout, stderr and exit code; nonzero exit is a command outcome rather than necessarily a rejected Promise. */
export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** Process launch failed; exitCode is -1 because no process exit was observed. */
  startError?: string | undefined;
  /**
   * 这次执行的命令摘要(有界、已脱敏,与时间树 command 节点同一份文案)。由执行面在最外层
   * 公开调用处附加;直接从 provider 拿到的裸结果可能没有。断言失败时用作 evidence
   * (`commandSucceeded()` 的「命令行本身」),消费方按可选字段读。
   */
  command?: string | undefined;
}

/** 内置 provider 名；ProviderModule 的完成态计划使用普通 string 兼容自定义 provider。 */
export type SandboxProvider = "docker" | "e2b" | "opensandbox" | "instabox";

/** 镜像/模板里的 Node 运行时版本。 */
export type SandboxRuntime = "node20" | "node24";

/**
 * Sandbox hook 的窄上下文:只有 `experimentId`、`signal` 与作用域绑定的 `progress/diagnostic`,
 * 不借用包含 session / model / telemetry 的完整 `AgentContext`
 * (见 docs/feature/sandbox/library/README.md「环境层生命周期钩子」)。
 */
export interface SandboxHookContext extends ScopedFeedback {
  /** 运行计划中已解析的实验 id；生命周期 hook 不在脱离 Experiment 的上下文执行。 */
  readonly experimentId: string;
  /** 当前物理 Sandbox 归属的 Eval Group；未分组 Sandbox 省略。 */
  readonly evalGroup:
    | {
        readonly id: string;
        readonly definitionHash: string;
      }
    | undefined;
  /** 当前 Invocation 的中止信号；物理 Sandbox 生命周期不从某条 Attempt 借用信号。 */
  readonly signal: AbortSignal;
}

/** @internal 旧物理生命周期执行面；公开 SandboxLayer callback 使用 SandboxCommand。 */
export type SandboxHook = (sandbox: Sandbox, ctx: SandboxHookContext) => void | Promise<void>;

/** Controls one running Sandbox command; timeoutMs uses milliseconds, relative cwd uses workdir, and cancellation must terminate the command tree. */
export interface CommandOptions {
  /**
   * 这条命令已知会处理的敏感明文（例如 API key、token、HTTP header value）。Runner 仍把
   * 原值交给 provider 执行，但在任何 timing / commands / execution / error 证据落盘前按
   * 这些值做精确替换；本数组本身不落盘、不进指纹。空字符串被忽略。
   *
   * 这是显式 provenance，不是 secret 扫描器：没有登记的自由文本无法被可靠识别；值若先被
   * 调用方编码或拆分，应把实际会出现在命令/输出里的编码形态一并登记。
   */
  readonly sensitiveValues?: readonly string[] | undefined;
  /**
   * 追加/覆盖本命令的环境变量(与 Sandbox 默认环境叠加,不清空默认值)。`PATH` 是 Sandbox
   * 受管变量,各 provider 保留自己算出的 `PATH`,不保证能被这里覆盖;需要扩展 PATH 用
   * Sandbox factory 的 `pathPrepend`(见 docs/feature/sandbox/library/README.md「PATH:受管变量与
   * pathPrepend」)。
   */
  readonly env?: Readonly<globalThis.Record<string, string>> | undefined;
  /** 本命令的工作目录;省略时落到 `Sandbox.workdir`。相对路径按 workdir 解析,绝对路径原样使用。 */
  readonly cwd?: string | undefined;
  /**
   * 把本命令的输出也送进 Sandbox 的「原生日志流」(于是 `docker logs` / Docker UI 的 Logs
   * 标签页能实时看到它)。给 agent 命令(codex exec / bub run / claude)开它,就能在容器
   * 日志里看到 agent 的【原始输出】。provider 各自实现(docker:tee 到 PID1 tail 的文件;
   * 不支持的 provider 忽略)—— 日志怎么浮现是 provider 的事,adapter 只声明意图。
   */
  readonly stream?: boolean | undefined;
  /**
   * 命令 stdout 每到一块就调用一次。回调只用于运行中的短命反馈；完整 stdout 仍会原样
   * 出现在返回的 `CommandResult` 里。provider 不支持真流时，至少会在命令结束后按完整
   * stdout 调用一次，不能静默丢掉。
   */
  readonly onStdout?: ((chunk: string) => void | Promise<void>) | undefined;
  /** `onStdout` 的 stderr 对应物；完整 stderr 仍保留在 `CommandResult`。 */
  readonly onStderr?: ((chunk: string) => void | Promise<void>) | undefined;
  /**
   * 覆盖本条命令的执行身份;省略 = Sandbox 默认身份(沿用环境自己声明的身份——Docker 镜像 `USER`、
   * Compose service `user:`、E2B template 默认用户,见
   * docs/feature/sandbox/library/README.md「执行身份」)。
   *
   * 语义跨 provider 一致,各 provider 映射到自己的原生机制(docker:`exec --user`;E2B:
   * `{ user }`)。
   * 本就全程 root 的 provider 视作 no-op；完全无法换身份的 provider 可不支持（抛错）——但**省略与
   * 显式值的语义保持一致**,不因 provider 而变。
   */
  readonly user?: string | undefined;
  /**
   * 这条命令自己的上限(毫秒)。**省略才是常态**:省略时上限 = attempt deadline 的剩余量
   * (见 docs/feature/sandbox/architecture/README.md「时限归属」),provider 层没有独立默认。
   * 显式传一个更短的值是有意声明,照常生效;撞线时归属记成「命令显式 timeout」。
   */
  readonly timeoutMs?: number | undefined;
  /**
   * 取消本次受管命令树。Provider 必须在 Promise settle 前确认命令树已经终止；无法精确
   * 终止时应退休整个 Sandbox，不能只关闭 transport 后把进程留在后台。
   */
  readonly signal?: AbortSignal | undefined;
  /**
   * 非零退出码时是否返回 `CommandResult` 而不抛错；默认 `false`（非零退出直接抛出 `SandboxCommandExitError`）。
   * 仅在主动探测、best-effort 清理或明确断言失败退出码时设为 `true`。
   */
  readonly allowNonZero?: boolean | undefined;
}

/** A command result known to have exit code zero; this does not establish the semantic correctness of its output. */
export interface SuccessfulCommandResult extends CommandResult {
  readonly exitCode: 0;
}

export interface ManagedProcessStart {
  readonly argv: readonly [string, ...string[]];
  readonly cwd?: string | undefined;
  readonly env?: Readonly<globalThis.Record<string, string>> | undefined;
}

export type ManagedProcessChunk =
  | { readonly _tag: "Stdout"; readonly bytes: Uint8Array }
  | { readonly _tag: "Stderr"; readonly bytes: Uint8Array };

export interface ManagedProcessExit {
  readonly exitCode: number | null;
  readonly signal: string | undefined;
}

/** Attempt-owned bidirectional process. `output` has exactly one consumer. */
export interface ManagedProcess {
  readonly output: AsyncIterable<ManagedProcessChunk>;
  writeStdin(bytes: Uint8Array): Promise<void>;
  closeStdin(): Promise<void>;
  wait(): Promise<ManagedProcessExit>;
  terminate(): Promise<void>;
}

/** 三个运行中 Sandbox 视图共用的操作词汇；同名成员在不同视图中不得改变语义。 */
export interface SandboxOperations {
  /** Sandbox 内项目/工作区根目录的绝对路径(agent 命令的默认 cwd,也是 git baseline 提交的位置)。各方法的相对路径都以此为基准解析,省略 `cwd`/`targetDir` 时也落到这里。 */
  readonly workdir: string;
  /**
   * 执行单个命令,`args` 作为独立 argv 传递、不经 shell 解释(无 `&&`、管道、通配符展开)。
   * 默认非零退出抛出 `SandboxCommandExitError`（错误消息附带有界、清理并脱敏的 stderr/stdout 尾部，完整输出保留在 `result` 中），成功结果类型固定 `exitCode: 0`。
   * 需要自行检查非零退出码（探测、清理或断言失败）时显式传 `{ allowNonZero: true }`。
   */
  runCommand(
    cmd: string,
    args?: readonly string[],
    opts?: CommandOptions & { readonly allowNonZero?: false | undefined },
  ): Promise<SuccessfulCommandResult>;
  runCommand(
    cmd: string,
    args: readonly string[] | undefined,
    opts: CommandOptions & { readonly allowNonZero: true },
  ): Promise<CommandResult>;
  runCommand(cmd: string, args?: readonly string[], opts?: CommandOptions): Promise<CommandResult>;
  /**
   * 执行一整段脚本,经 shell(bash)解释,支持 `&&`、管道、`$()`、重定向等。
   * 默认非零退出抛出 `SandboxCommandExitError`，成功结果类型固定 `exitCode: 0`；
   * 需要自行检查非零退出码时显式传 `{ allowNonZero: true }`。
   */
  runShell(
    script: string,
    opts?: CommandOptions & { readonly allowNonZero?: false | undefined },
  ): Promise<SuccessfulCommandResult>;
  runShell(script: string, opts: CommandOptions & { readonly allowNonZero: true }): Promise<CommandResult>;
  runShell(script: string, opts?: CommandOptions): Promise<CommandResult>;
  /** 读取 Sandbox 内文件的文本内容(UTF-8)。文件不存在时抛错。 */
  readText(path: string): Promise<string>;
  /** 写入 Sandbox 内一个 UTF-8 文本文件；父目录不存在时自动创建。 */
  writeText(path: string, content: string): Promise<void>;
  /** 精确读取 Sandbox 内文件字节；公共契约不绑定 Node Buffer。 */
  readBytes(path: string): Promise<Uint8Array>;
  /** 精确写入 Sandbox 内文件字节；父目录不存在时自动创建。 */
  writeBytes(path: string, content: Uint8Array): Promise<void>;
  /** 检查 Sandbox 内文件或目录路径是否存在。 */
  pathExists(path: string): Promise<boolean>;
}

/** 只用于宿主机与 Sandbox 之间真实传输；内存内容读写使用 read/writeText/Bytes。 */
export interface SandboxTransferOperations {
  /** 传输已登记的不可变内容，不暴露其宿主路径。 */
  upload(content: SandboxContent, targetPath: string): Promise<void>;
  uploadFile(source: string | URL, targetPath: string): Promise<void>;
  uploadDirectory(
    sourceDir: string | URL,
    targetDir?: string,
    options?: { readonly ignore?: readonly string[] },
  ): Promise<void>;
  downloadFile(sourcePath: string, target: string | URL): Promise<void>;
  downloadDirectory(
    sourceDir: string,
    targetDir: string | URL,
    options?: { readonly ignore?: readonly string[] },
  ): Promise<void>;
}

/** 受管后台命令的句柄。重复等待读取同一个终态。 */
export interface BackgroundCommand {
  /** 有界、脱敏的命令摘要。 */
  readonly command: string;
  /** 命令已退出，或已因超时、取消、启动或传输失败结算。 */
  readonly settled: boolean;
  /** 等待命令成功退出，默认非零退出抛出 SandboxCommandExitError；传 `{ allowNonZero: true }` 返回任意退出码。signal 只取消本次等待。 */
  wait(options?: {
    readonly signal?: AbortSignal | undefined;
    readonly allowNonZero?: false | undefined;
  }): Promise<SuccessfulCommandResult>;
  wait(options: { readonly signal?: AbortSignal | undefined; readonly allowNonZero: true }): Promise<CommandResult>;
  wait(options?: {
    readonly signal?: AbortSignal | undefined;
    readonly allowNonZero?: boolean | undefined;
  }): Promise<CommandResult>;
  /** 取消正在运行的命令，确认终止后返回。 */
  kill(): Promise<void>;
}

/** 与前台命令使用相同执行选项的后台操作。 */
export interface BackgroundCommandOperations {
  /** 派发 argv 命令后返回句柄。启动失败由句柄的 wait 报告。 */
  startCommand(command: string, args?: readonly string[], options?: CommandOptions): Promise<BackgroundCommand>;
  /** 派发 shell 脚本后返回句柄。启动失败由句柄的 wait 报告。 */
  startShell(script: string, options?: CommandOptions): Promise<BackgroundCommand>;
}

/** Owns a live provider instance and its operations; the Runner manages its lifecycle, and stop makes the handle unusable. */
export interface Sandbox extends SandboxOperations, SandboxTransferOperations, BackgroundCommandOperations {
  /** 销毁 Sandbox 占用的计算资源(容器/microVM)。调用后 Sandbox 不可再用;是否可安全重复调用因 provider 而异,不要依赖这一点。 */
  stop(): Promise<void>;
  /** 本 Sandbox 的稳定标识(各 provider 原生 ID,如 Docker 容器 ID 前缀);用于跨调用关联同一 Sandbox 的会话状态,也用于日志展示。 */
  readonly sandboxId: string;
  /** Provider-native instance selector for read-only diagnostics; absent when unavailable. */
  readonly nativeInstanceId?: string | undefined;
  /**
   * OTLP receiver 的放置能力。
   * - `string`:Sandbox 内可通过该 hostname 访问宿主 receiver。
   * - `null`:provider 不承诺宿主回连；runner 尝试在 Sandbox 内启动 attempt-scope receiver。
   *   这不保证 tracing 成功；镜像缺少 receiver 所需运行时时只记录 supplemental diagnostic。
   * `defineConfig({ telemetry: { host } })` 可在作者已经提供受控 tunnel 时显式覆盖。
   */
  readonly otlpHost: string | null;

  /**
   * 可选:把一行写进容器的「主日志」(PID1 在 tail 它)——于是 `docker logs` /
   * Docker UI 的 Logs 标签页能实时看到 agent 逐轮活动。docker provider 实现,其它可省略。
   */
  appendLog?(line: string): Promise<void>;
}

/** Primitive provider I/O; NiceEval adds the derived author-facing operations and default non-zero exit enforcement. */
export type CustomProviderSandbox = Omit<
  Sandbox,
  "upload" | "runCommand" | "runShell" | keyof BackgroundCommandOperations
> & {
  runCommand(cmd: string, args?: readonly string[], opts?: CommandOptions): Promise<CommandResult>;
  runShell(script: string, opts?: CommandOptions): Promise<CommandResult>;
};

/** 复用调度需要的中立寿命确认能力。 */
export interface SandboxReuseCapability {
  ensureLifetime(
    minRemainingMs: number,
  ): Promise<{ ready: true; expiresAt?: string | undefined } | { ready: false; reason: string }>;
}
