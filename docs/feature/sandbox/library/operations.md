# 操作 Sandbox

`t.sandbox`、Adapter 拿到的 `Sandbox` 与 layer callback 拿到的 `SandboxCommandTarget` 共用同一套 SandboxOperations 词汇和退出码语义。不同视图只删能力，不允许同名方法改变行为。

## 一份运行中操作协议

```ts
interface SandboxOperations {
  /** Sandbox 内所有相对路径的解析锚点。 */
  readonly workdir: string;

  runCommand(
    command: string,
    args?: readonly string[],
    options?: CommandOptions & { readonly allowNonZero?: false },
  ): Promise<SuccessfulCommandResult>;
  runCommand(
    command: string,
    args: readonly string[] | undefined,
    options: CommandOptions & { readonly allowNonZero: true },
  ): Promise<CommandResult>;
  runCommand(
    command: string,
    args?: readonly string[],
    options?: CommandOptions,
  ): Promise<CommandResult>;

  runShell(
    script: string,
    options?: CommandOptions & { readonly allowNonZero?: false },
  ): Promise<SuccessfulCommandResult>;
  runShell(
    script: string,
    options: CommandOptions & { readonly allowNonZero: true },
  ): Promise<CommandResult>;
  runShell(script: string, options?: CommandOptions): Promise<CommandResult>;

  readText(path: string): Promise<string>;
  writeText(path: string, content: string): Promise<void>;
  readBytes(path: string): Promise<Uint8Array>;
  writeBytes(path: string, content: Uint8Array): Promise<void>;
  pathExists(path: string): Promise<boolean>;
}

interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  /** 有界、脱敏的命令摘要；provider 原始结果可以省略，最外层调用补齐。 */
  readonly command?: string;
}

interface SuccessfulCommandResult extends CommandResult {
  readonly exitCode: 0;
}

interface CommandOptions {
  /** 已知会出现在本命令/输出里的敏感明文；只供 Attempt 证据脱敏，不改变实际执行。 */
  readonly sensitiveValues?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** 覆盖本条命令的执行身份;省略 = Sandbox 默认身份(见 Library · 执行身份)。 */
  readonly user?: string;
  readonly stream?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onStdout?: (chunk: string) => void | Promise<void>;
  readonly onStderr?: (chunk: string) => void | Promise<void>;
  /** 非零退出码时返回 CommandResult 而不抛错；默认 false（非零直接抛出 SandboxCommandExitError）。 */
  readonly allowNonZero?: boolean;
}
```

`runCommand()` 把 argv 原样交给进程，不经 shell；`runShell()` 才解释管道、重定向与 `&&`。两者默认要求零退出，成功返回 `SuccessfulCommandResult`，非零退出直接抛出携带完整 `CommandResult` 的 `SandboxCommandExitError`。

需要读取非零退出码时显式传入 `{ allowNonZero: true }`，返回任意 `exitCode` 的 `CommandResult`，非零退出不产生 Promise rejection。timeout、取消与 transport failure 在两种模式下都会 reject。

`allowNonZero` 同时是命令证据的解释边界。Record 只保存公开调用事实 `checked` 与退出结果：默认调用的非零退出记为 `checked: true`，由消费层显示为 `failed`；传入 `{ allowNonZero: true }` 的非零退出记为 `checked: false`，由消费层显示为尚未解释的 `observed`。调用方拿到 `CommandResult` 后再决定继续、重试或抛出，不会反向改写已结束的命令节点；Attempt error 与命令退出事实各自保留权威语义。

因此安装、构建与前置校验直接调用 `runCommand()` / `runShell()`。探测、best-effort cleanup、“目标不存在即已收敛”的删除动作，以及交给 `commandSucceeded()` 等断言评估退出码的命令，都显式传 `{ allowNonZero: true }`。不要通过 `|| true` 抹掉原始退出码，也不另设退出码白名单让 Runner 猜调用方业务语义。

`SandboxCommandExitError` 的默认 message 除 exit code 外，还附带经过控制字符清洗与长度收口的 stderr 尾部；stderr 为空时才回落 stdout。Fixture 或构建的直接死因因此无需展开 execution 就可见。完整、未截断的 stdout 与 stderr 仍保存在 error 携带的 `CommandResult` 与命令证据中。

探测与自定义失败检查显式传 `{ allowNonZero: true }`：

```ts
const probe = await sandbox.runCommand("git", ["--version"], { allowNonZero: true });
if (probe.exitCode !== 0) {
  throw new EvalFatalError(`git probe failed: ${probe.stderr}`);
}
```

命令不会自动重试。命令可能已产生副作用，只有调用者能证明幂等时，才在自己的 layer 或 eval 逻辑里写显式重试。

### 已知敏感值与落盘边界

命令把 API key、token、HTTP header value 或其它凭据拼进 argv / shell heredoc 时，调用者必须在同一次调用的 `sensitiveValues` 中登记**实际会出现在文本里的值**：

```ts
const authorization = `Bearer ${connection.apiKey}`;
await sandbox.runShell(
  `cat > ~/.tool/config.json <<'EOF'\n${JSON.stringify({ authorization })}\nEOF`,
  { sensitiveValues: [authorization] },
);
```

Provider 仍收到原始 script、argv 与 env，运行时 stdout/stderr 也原样交还调用方。
变化只发生在 Runner 的落盘边界：命令摘要先精确替换再截断，失败输出与最终执行证据中的同一已知值也替换成 `<redacted>`。
敏感值集合只活在当前 Attempt 内存里，不进入 Observability 的 command / timing、Artifacts、指纹或 `kept` 反馈。

这不是按字段名猜测的 secret scanner。NiceEval 不会因为文本出现 `token=`、`api_key` 或 `Authorization` 就擅自隐藏后面的任意内容。未登记的自由文本、调用方先行编码或拆分后未一并登记的形态、Provider 原生日志，以及已有旧 Artifacts，都无法由读取端可靠恢复 provenance。Report 的 Observability、Assertions 与 JSON 页面只展开已经脱敏的落盘值，不会还原原文。

### 命令 timeout 与取消

`timeoutMs` 是单条命令的显式上限；省略时只受 Attempt deadline。`signal` 与外层 signal 合并，任一取消都进入同一命令树终止协议。

Promise 因 timeout、取消、Attempt interruption 或 Agent runtime cancellation settle 前，Provider 必须确认本次受管命令树已终止；若不能精确终止，就退休并停止整个 Sandbox。只关 stdout/stderr 流、PTY 或 transport 不算终止。

正常命令成功结束后，关闭 transport / session 不得顺带杀死命令有意启动的独立任务服务。保留哪些任务服务由 Case 与 reuse/keep 契约决定，不由命令客户端连接寿命猜测。

E2B 的 command RPC 会把直接 shell 的完成与 stdout/stderr event stream EOF 绑在一起；后台服务继承输出管道时，后者可以继续打开。E2B provider 因此以直接 shell 的退出码和前台输出作为命令完成信号，随后只断开 event transport，既不等待后台服务关闭管道，也不把它的输出重定向到 `/dev/null`。这条放行只适用于正常完成；timeout、取消和 interruption 仍按上面的命令树终止协议退休整台 VM。

这个完成信号是 Provider 私有 framing，不是普通输出里的字符串搜索：wrapper 自身被 shell、SDK 或子进程按源码/转义文本回显时，不得把其中的 marker 字面量和 `$exit` 变量误认成完成帧。只有 wrapper 的直接 supervisor 在 shell 已取得子进程状态后写出的、payload 严格为十进制数字且 stdout/stderr 两路一致的帧才可结束命令；协议完整性失败时退出状态必须标为未知，不能用 SDK 默认值或拆帧失败文本伪造。wrapper 的生成与拆帧必须同时经过真实 bash 执行测试，不能由测试替 shell 人工拼出合法 marker。

## 后台命令

Eval 有时要在 Sandbox 里跑几十分钟的命令，同时继续取证或执行别的命令，例如外层隐藏集验证与可见集验收重叠进行。`t.sandbox` 与完整的 `Sandbox` 为此提供先启动、后等待的入口：

```ts
interface BackgroundCommandOperations {
  startCommand(
    command: string,
    args?: readonly string[],
    options?: CommandOptions,
  ): Promise<BackgroundCommand>;
  startShell(script: string, options?: CommandOptions): Promise<BackgroundCommand>;
}

interface BackgroundCommand {
  /** 有界、脱敏的命令摘要，与前台命令一致。 */
  readonly command: string;
  /** 命令已结束（正常退出、timeout、取消或终止）时为 true。 */
  readonly settled: boolean;
  wait(options?: {
    readonly signal?: AbortSignal;
    readonly allowNonZero?: false;
  }): Promise<SuccessfulCommandResult>;
  wait(options: {
    readonly signal?: AbortSignal;
    readonly allowNonZero: true;
  }): Promise<CommandResult>;
  wait(options?: {
    readonly signal?: AbortSignal;
    readonly allowNonZero?: boolean;
  }): Promise<CommandResult>;
  kill(): Promise<void>;
}
```

`startCommand()` 与 `startShell()` 和对应的前台方法执行同一条受管命令：argv 与 shell 的区分、`cwd`、`env`、`user`、敏感值脱敏、流式回调、`timeoutMs` 与命令树终止协议都相同，Provider 不需要另一套后台机制。命令交给受管命令路径后即返回句柄，不等待 Provider 确认进程已启动；启动失败（例如 transport 不可用）与其它失败一样在 `wait()` 上 reject。Provider 的命令接口只给出最终结果，没有可信的启动确认，所以契约不承诺“返回时已在运行”。

- `timeoutMs` 从启动时开始计时；启动时传入的 `signal` 与外层 signal 合并，触发时按命令树终止协议结束这条命令。
- `wait()` 默认把非零退出转成 `SandboxCommandExitError` 并返回 `SuccessfulCommandResult`；传 `{ allowNonZero: true }` 时返回任意退出码的 `CommandResult`。timeout、取消、终止与 transport failure 在两种模式下都 reject。`wait()` 可以重复调用，结果相同；`signal` 只放弃这一次等待，不结束命令。
- `kill()` 按命令树终止协议结束命令，确认终止后才返回；对已结束的命令立即返回。被 `kill()` 结束的命令，`wait()` 以取消 reject。
- 从未被等待的句柄失败时不产生未处理的 Promise rejection；命令事实照常进入 Attempt 证据。
- Record 中后台命令与前台命令记为同一种命令节点，区间从启动到结束。`checked` 语义取决于调用方是否以默认模式调用 `wait()`：只传 `{ allowNonZero: true }` 等待或从未等待时记为 `checked: false`。

同一 Sandbox 允许多条命令同时在途，包括多条后台命令与前台命令；它们共享文件系统与进程空间，NiceEval 不提供相互隔离。

有命令在途时，Provider 不得替换、快照停止或重建承载它们的实例。会话寿命有限的 Provider派发新命令时，如果新命令所需时长超出当前会话剩余寿命而又有命令在途，就以明确的寿命不足错误拒绝新命令，不轮换会话；没有命令在途时才按原规则轮换。

Attempt 结束（正常完成、失败、超时或取消）时，NiceEval 在采集证据与停止或保留 Sandbox 之前终止所有尚未结束的后台命令，并确认命令树已退出；不能确认时按命令树终止协议退休整台 Sandbox。后台命令不跨 Attempt 存活，也不随 Sandbox 复用或保留继续运行。

`SandboxCommandTarget`（layer callback）不提供后台命令：准备步骤必须在返回前确定地完成，缓存才能复用它的结果。

## 文件：文本、字节与传输分词

Sandbox 内部读写只用五个名字：`readText`、`writeText`、`readBytes`、`writeBytes`、`pathExists`。二进制类型固定为 `Uint8Array`；Node `Buffer` 结构上可直接传入，但公共契约不绑定 Node。

`upload*` / `download*` 只表示**宿主机与 Sandbox 之间真实传输**，不再兼任内存字节读写：

```ts
interface SandboxTransferOperations {
  uploadFile(source: string | URL, targetPath: string): Promise<void>;
  uploadDirectory(
    sourceDir: string | URL,
    targetDir?: string,
    options?: { readonly ignore?: readonly string[] },
  ): Promise<void>;
  upload(content: SandboxContent, targetPath: string): Promise<void>;
  downloadFile(sourcePath: string, target: string | URL): Promise<void>;
  downloadDirectory(
    sourceDir: string,
    targetDir: string | URL,
    options?: { readonly ignore?: readonly string[] },
  ): Promise<void>;
}
```

两侧相对路径的定位基准不同：

- Sandbox 路径按 `workdir` 定位；
- 宿主 `source` / `target` 的相对字符串按 eval 定义文件所在目录定位，`URL` 原样使用；
- 不使用进程 `cwd`，也不硬编码 provider 的绝对 workdir。

例子：

```ts
await t.sandbox.writeText("src/index.ts", "export const x = 1;\n");
await t.sandbox.writeBytes("assets/logo.png", logoBuffer);
await t.sandbox.uploadDirectory(new URL("tests/", import.meta.url), "/tests");
await t.sandbox.uploadFile(new URL("run-tests.sh", import.meta.url), "/tests/run-tests.sh");
await t.sandbox.downloadDirectory("src", new URL("out/attempt-final/", import.meta.url));
```

固定路径的幂等文件 IO 可以对 429、5xx、连接重置等瞬时传输失败做有限重试。不存在、权限、路径、取消与 Sandbox terminated 第一次即抛；重试不得改变目标路径或把部分结果伪装成完整结果。

批量聚合与过滤不是 Sandbox API：需要明确规则时用一条命令。评 Agent 改动时用 `fileChanged` / `notInDiff` 等归因断言（见[断言 Sandbox 结果](asserting-results.md)），读文件当前内容用 `readText`。

## 三个公开视图

```ts
interface Sandbox extends SandboxOperations, SandboxTransferOperations, BackgroundCommandOperations {
  readonly sandboxId: string;
  readonly otlpHost: string | null;
  stop(): Promise<void>;
  appendLog?(line: string): Promise<void>;
}

interface EvalSandbox extends SandboxOperations, SandboxTransferOperations, BackgroundCommandOperations {
  // 归因断言声明:changedPaths / noChanges / changedOnlyWithin / unchangedWithin / fileChanged / fileDeleted / inDiff / notInDiff。
  // 完整契约见「断言 Sandbox 结果」;不存在通用或延迟的 diff subject。
}

interface SandboxCommandTarget extends SandboxOperations {
  readonly sandboxId: string;
  copyPath(sourcePath: string, targetPath: string): Promise<void>;
  putContent(content: SandboxContent, targetPath: string): Promise<void>;
}
```

- `Sandbox` 是 Provider / Runner / Sandbox Agent 的完整运行句柄，含生命周期；
- `EvalSandbox` 是 `t.sandbox`，含宿主传输与归因断言声明（见[断言 Sandbox 结果](asserting-results.md)），但不含 `stop()` 与 provider 元数据；
- `SandboxCommandTarget` 是 layer callback 的窄视图，不能访问宿主文件系统或停止 Case；`putContent()` 只消费 `sandboxContent.*()` 登记的 digest-backed 内容。它实时暴露当前物理实例的 `sandboxId`，让已经确定 Provider 的可信 opaque callback 关联自行取得并登记 cleanup 的宿主辅助资源，但不让声明式 layer 改变 NiceEval 管理的 Case 拓扑。
- `putContent()` 会把大文件拆成有界写入并在 Sandbox 内原子合并；单次 provider 请求不承载整个大文件，失败也不暴露部分目标文件。

能力差异用不同成员表达；同名成员的参数、返回值、退出码与取消语义在三个视图中完全一致。

Direct Agent 没有运行中 Sandbox。第一次调用 `t.sandbox.*` 时，错误必须点名具体 API 与 Agent，并提示改用 Sandbox Agent 或移除调用；不另设一份可能漂移的 `requires` 声明。
