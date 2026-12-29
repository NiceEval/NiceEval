# Experiments —— 库用法

Experiment 声明运行配置、选择 Eval，并把值交给 Adapter。Runner 为每个选中的 Experiment 创建 [Run](../../run/README.md)，并独立发布 Attempt：
Core 表达身份、引用与 action。

运行事实只能进入 NiceEval Record catalog 中具名、owner 固定的 family。

本页定义 `defineExperiment` 作者 API，以及读取 `exp` JSON 输出的 `niceeval/experiment`。
发现、计划、运行与采用只经 CLI。CLI 内部使用 `experimentHost` 的 `catalog()`、`invocation.plan()`、`invocation.run()` 与 `accept()`；
它不是公开导出，Runner、selector、Record family 与 migration registration 也不公开。运行后的 `show` 与 View 由 Inspection 和 Delivery 组合。

`experimentHost` 的每个 operation 返回 requirement 为 `never` 的惰性 Effect，每次执行独立拥有资源 Scope；
调用函数本身不打开数据库。调用者可省略 `signal`，直接中断 invocation fiber；中断仍关闭 authoring、
通知 Adapter 正式取消原因，并等待独立有界 cleanup，原 interruption Cause 保留。
CLI 使用相同领域操作，由 bootstrap 统一提供平台资源，不嵌套运行另一套 Effect runtime。

Host 的发现、检查与 Invocation planning 共用以下选择输入：

```ts
interface ExperimentHostSelectionInput {
  readonly cwd: string;
  readonly experimentSelector?: string;
  readonly experimentIds?: readonly string[];
  readonly evalSelectors?: readonly string[];
  readonly tag?: string;
}
```

`experimentSelector` 按单个 ID 或路径前缀选择；`experimentIds` 是非空的精确 ID 或尾斜杠物理目录前缀集合，两者互斥。目录按当前入口位置展开，任一值零命中则整次选择失败。
精确集合去重后参与同一次 Invocation planning；缺少任一 ID 就拒绝运行。省略两者选择全部 Experiment。

默认当前结果使用固定 `project.get`。Experiment Host 只提供一次求值后冻结的当前目标与适用性输入，
Inspection 关闭分母与指标；固定 `overview.get`、`experiment.get`、Run 与 Attempt 读取不依赖当前项目定义。

## 选择 Adapter

`defineExperiment` 通过可选字段 `adapter?: Adapter` 选择被测系统。`defineAgent` 与 `defineSandboxAgent` 的返回值可以直接传入；直接调用业务函数、无状态应用或纯数据集评测时可省略 `adapter`。Definition 保持统一的被测接入声明。

```ts
export default defineExperiment({
  adapter: socialApp,
  flags: { imageModel: "configured-image-model" },
  attempts: 2,
});
```

省略 `adapter` 时，评测直接运行 Eval 的测试主体，不分配 Agent 会话或 Sandbox 实例。在持久化 Record 架构、公开查询结果与展示中，缺席的 Adapter 身份统一表达为 `adapter: null`，不生成伪装的占位 Adapter 空壳。若 Eval 显式声明了依赖的自定义 Adapter 契约而 Experiment 未提供 `adapter`，运行预检在分配资源前明确拒绝。

Adapter 可以是 Agent 会话接入，也可以是 `defineAdapter` 创建的自定义适配器。
Eval 绑定品牌接口契约，Experiment 选择该接口的具体实现；同名但独立定义的契约不相容，配对在创建资源前检查。
接口相容只允许执行相同任务，不允许不同实现自动携带结果。
实例生命周期与作者类型见 [Eval Library](../../eval/library/README.md#自定义应用)。

自定义应用没有隐式 Sandbox、Agent Session 或完整费用采集。
为其声明 Sandbox、Eval Group、Sandbox reuse 或要求完整应用费用的 budget 时，预检明确拒绝。
多个文本或图像模型的行为参数由应用通过 `flags` 声明；凭据不进入身份或公开结果。

## 读取 `exp` 的 JSON 输出

`niceeval/experiment` 只导出类型与严格解码器，不能计划或运行 Experiment。
命令决定文档形状。调用方应使用生成该输出的同一 NiceEval 候选来解码；解码器拒绝额外字段。

| 命令 | 解码器 |
|---|---|
| `exp --json` 的各行 | `decodeExpStartEvent`、`decodeExpPrepareEvent`、`decodeExpActivityEvent`、`decodeExpProgressEvent`、`decodeExpKeptEvent`、`decodeExpTerminalEvent`；诊断行用 `ExpDiagnosticEventSchema` |
| `exp --dry --json` | `decodeExpPlanDocument`；其中的比较结果可单独用 `decodeExecutionComparisons` |
| `exp --dry=steps --json` | `decodeDebugPlanDocument` |
| `exp status --json` | `decodeSessionListDocument` |
| `exp status <invocation-id> --json` | `decodeSessionShowDocument` |

## 读取 Debug 计划

用 `decodeDebugPlanDocument(input: unknown)` 读取 `niceeval exp --dry=steps --json` 的输出，返回 `DebugPlanDocument`：

```ts
import { decodeDebugPlanDocument } from "niceeval/experiment";

const plan = decodeDebugPlanDocument(JSON.parse(stdout));
console.log(plan.experimentId, plan.evalIds);
```

解码器检查计划的具名字段及嵌套 action、lane 和 before cache 结构，拒绝额外字段。
输入是 [CLI 即时 Debug 文档](../cli/README.md)，不带版本 envelope。

## 读取 Invocation Session

`decodeSessionListDocument()` 与 `decodeSessionShowDocument()` 分别读取 `niceeval exp status --json` 与 `exp status <invocation-id> --json`。
输出不带 `format` 或 `schemaVersion`。

调用方沿 `session.experiments` 的 `experimentId` 定位 Experiment，再沿 `attempts` 的
`evalId` 与 `attempt` 定位排队事实；过期 Session 只含身份与时间，不假装拥有活跃 Attempt 状态。

## Agent 留空，Experiment 决定变量

Agent 定义不写死模型、推理努力程度或实验参数。Experiment 给出它们，Runner 再经 `ctx` 和 `t` 透传给执行者。

```ts
export default defineExperiment({
  adapter: codexAgent(),
  model: "gpt-5.6",
  reasoningEffort: "high",
  flags: { webResearch: true, skill: "memory-v2" },
  attempts: 3,
});
```

- `model` 与 `reasoningEffort` 省略时使用 Agent 原生默认；跨模型比较应建立多个 Experiment。
- `flags` 是扁平参数对象，值只能是 `string | number | boolean`，其中数字必须有限。会改变执行的开关必须在这里声明，不能藏在不可描述的闭包里。
- 已求值配置形成带 `{ domain, value }` 的不透明 identity。只有相同 domain 的值才可比较；identity 只是 reuse planning 的输入，不认证或锁定 Record。

`maxConcurrency`、同一 Experiment 的 dispatch claim（派发占用）与 execution deduplication（执行去重）由
Coordination（协调）处理。它们与 case lock、Invocation Session 一同使用唯一 `.niceeval/record-4.sqlite` 内的 rows；
长期 authority 不持有长 SQLite transaction，每次短事务都重验精确 process identity 与 generation。

## Adapter 参数校验与规范化

普通 Adapter 声明 `parseFlags(input: unknown): TFlags` 后，Experiment 显式填写的 `flags` 必须满足完整 `TFlags`。
类型只从已选择的 Adapter 推导；参数中的错误策略名或缺失字段不能把 Adapter 类型反向拓宽。
这不是 `Partial<TFlags>`，也没有独立的编码输入类型。

```ts
export default defineExperiment({
  adapter: game,
  flags: { strategy: "safe", maxTurns: 20 },
});
```

整体省略 `flags` 时，`defineExperiment()` 向 parser 传入 `{}`，由 parser 决定默认值或拒绝。
JavaScript 与动态输入同样经过这次同步校验，不以 TypeScript 类型代替运行校验。
所有 Agent 与普通 Adapter 使用同一结构约束：拒绝嵌套对象、数组、`null`、显式 `undefined` 和非普通对象。
输入先经过结构检查与复制冻结，再交给 parser；parser 不能将非法结构转换为合法结果来绕过检查。
规范化结果再次按相同规则校验、复制并冻结，成为执行与缓存身份共同使用的实验值。
失败发生在任何 Experiment before 或 Adapter create 之前。

实验模块必须导出 `defineExperiment()` 返回的原始定义值，不能通过继承或复制内部标记替换参数。
已有 Record 中的复杂 JSON flags 仍按历史事实读取，不转换、不重写，也不更改身份算法或 generation。
迁移作者配置时，应改成具名的标量条件，例如用 `webSearch: false` 选择工具集合，不用 JSON 字符串包装旧对象。

parser 的同步、未知键与版本责任见 [Adapter flags 契约](../../adapters/library/writing-an-adapter.md#校验与推导-flags)。

## 选择 Eval

```ts
export default defineExperiment({
  adapter: codexAgent(),
  evals: (e) =>
    e.id.startsWith("coding/") &&
    e.tags.includes("coding") &&
    !e.tags.includes("gpu"),
});
```

谓词对已发现的 `EvalDescriptor` 求值。`e.id` 是项目内逻辑 ID；简单前缀可写成 `evals: ["memory/"]`，全部运行可以省略或写成 `"*"`。

外部根挂载后沿用同一选择规则，例如 `evals: ["terminal-bench/"]`。
谓词也可读取 `e.origin?.package.name`；安装身份的完整形状见 [Eval](../../eval/library/sharing.md#安装身份)。
挂载不会自动运行全部外部题，也不会装载上游 Experiment 或配置。

一次实际选择只能包含一种 `evaluationKind`。同时命中 `defineEval()` 与 `defineScoreEval()` 时，`niceeval exp --dry=check`、
`niceeval exp --dry` 与普通运行在 Agent、Sandbox、fingerprint 和 Record 写入前拒绝，并分别列出 Pass/Score Eval ID。
两种题型需要复用同一 Agent 配置时仍写两个 Experiment 文件；CLI 前缀可以继续收窄一个本来更宽的选择，只要本次实际集合保持同型。

Invocation builder 先把求值结果形成 `ExecutionTarget` 的 expected Planned attempts。reuse planning 完成后，writer 才原样写入 Run；固定 Inspection 只读取这份已落盘分母，不重新执行谓词，也不从当前源码猜历史范围。

## labels 与运行时观测

`labels` 是报告归类坐标，不改变执行行为：

```ts
export default defineExperiment({
  adapter: codexAgent(),
  model: "gpt-5.6",
  labels: { line: "codex", memory: "mempal" },
});
```

求值后的 labels、配置 manifest 和 identity 属于这次 Run 的不可变配置上下文。历史 Run 不随源码改变；再次运行会保存当前值。
labels 按原值类型保存字符串或有限数值；数值 `0` 与字符串 `"0"` 是不同坐标，JSON 读取保留各自类型。

`defineExperiment()` 同时提供两个常用分组坐标简写：`suite?: string` 与 `track?: string`。
两者在定义期校验为去首尾空白后的非空字符串，规范化并入 `labels.suite` 与 `labels.track`；省略且未声明 `labels` 时保持原有空映射不变。
若与 `labels.suite` 或 `labels.track` 同时声明且值不一致，定义期直接抛出 `TypeError`。
与 `labels` 一样，两者仅用于报告分组，不透传给 Agent 或 Eval，也不参与执行身份或判分身份。

隧道 URL、临时服务地址和实际服务版本在运行时才知道，因此不写进 `flags` 或 `labels`。Hook 可以通过闭包把它交给后续的 Agent factory 或 Sandbox command；这不授予 Hook 通用 Record writer。

运行时观测只有语义正好落入 NiceEval 已发布 typed collector 或 Adapter 能力时，才会进入九个固定 family 中对应的 Assertions、source receipt、File Changes、Sources 或 Artifacts。每个 collector 的 owner、payload 与 blob closure 都由 NiceEval 定义。
第三方任意 JSON、URL 或版本值没有已发布 collector 时，不会自动持久化，也不能由 Record、`show` 或 View 读取；需要成为产品事实时，先明确领域设计与 Record 格式约束。

| 值 | 何时决定 | 入口 | 结果 |
|---|---|---|---|
| 改变执行的条件 | 调用前 | `flags` | Run 的不可变配置上下文 |
| 报告归类坐标 | 调用前 | `labels` | Run 的不可变配置上下文；不透传给 Agent 或 Eval |
| 有已发布 collector 的运行时观测 | 调用中或调用后 | 对应 NiceEval typed collector 或 Adapter 能力 | Record catalog 中与 owner 匹配的 fixed family |
| 未发布 collector 的第三方运行时值 | 调用中或调用后 | 无通用持久化 API | 不自动持久化或查询 |

carry、accept 与 rename 引用历史 Attempt 时，不复制其事实。之后读取仍沿引用取得 origin Run 中已经封存的同一份 Attempt。
`planAccept` 和 `acceptRun.plan` 对仅源码变化的批次返回 `sourceConfirmation`。审阅原始来源与目标后，
向 `acceptRun.apply` 或 `accept` 传入对应批次的 `confirmSource`。预览和写入之间的输入变化会令确认失效。

`accept` 的有限资格与相同目标后续沿用由[采用规则](../architecture/cache.md#显式采用的资格)定义。
操作者采用不是对未来任意输入变化的许可，也不能把旧分数重新解释为新判据的分数。

## 不同 Eval 自带预制起点

同一 Experiment 可以选择不同起点的 Eval。每个实际 Eval × Experiment 配对恰好一方声明带 template 的 Sandbox factory；双方都有或都没有时，在创建外部资源前报错。

```ts
export const py39Astropy = () =>
  e2bSandbox({ template: "niceeval-py39-astropy42" });

export default defineEval({
  sandbox: py39Astropy(),
  async test(t) {
    // 上传任务、驱动 Agent、执行隐藏检查。
  },
});
```

逐 Eval 的起点进入 input identity 和可读 manifest，不由路径或读取时的宿主条件推断。

## before 与 after

`before` 和 `after` 管理每个 Run 一份的宿主资源，例如临时数据库、mock 服务或隧道。

```ts
let tunnel: { url: string; stop(): Promise<void> } | undefined;

export default defineExperiment({
  adapter: nowledgeAgent(() => ({ url: tunnel!.url })),
  evals: ["memory/"],
  async before(ctx) {
    tunnel = await nowledgeTunnel({ signal: ctx.signal });
    ctx.progress({ message: "tunnel ready" });
  },
  async after() {
    await tunnel?.stop();
  },
});
```

`before` 在第一个真正需要执行的 Attempt 前运行；全部成员都由历史 Attempt carry 时不启动服务。一旦调用过 `before`，即使它失败也必须尝试 `after`。

需要跨进程恢复的资源由外部编排或 Hook 自己的持久坐标管理，不能把模块闭包当成 Record 事实。共享外部可变状态使用 Coordination 的 `sharedState.key` 协调；它不把同一 Record root 的多个 Invocation 变成一条队列。

## 生命周期代码怎样向这次运行反馈

```ts
interface ScopedFeedback {
  progress(update: {
    message: string;
    current?: number;
    total?: number;
  }): void;

  diagnostic(input: {
    code: string;
    level: "warning" | "error";
    message: string;
    data?: Readonly<Record<string, JsonValue>>;
  }): void;
}
```

`progress()` 是有界临时反馈，不进入 Record。`diagnostic()` 是作用域绑定的结构化反馈，不改变 Verdict。两者都不是通用持久化 writer，也不能定义 Attachment、family、schema、blob 或 migration。

运行已登记的收尾时，Runner 在当前 Attempt 的 `sandbox.cleanup` 阶段更新进度。进度文案和 `teardown-failed` 诊断摘要都标明登记方：before 的 owner 与 declaration key，或 Eval 的 `test(t)`。

Agent 的 `ctx.log(message)` 另行表示 timeout breadcrumb。它也更新 Human active 行，但最近若干条可能进入 timeout error。
只应在运行中显示的 user message 与 tool input 必须使用 `progress()`，不能使用 `log()`。

需要持久化的运行时事实只能调用 NiceEval 已发布的 typed collector 或 Adapter 能力；它们只写入 Record catalog 中与其 owner 匹配的 fixed family。没有匹配 collector 的第三方值保留在本进程或外部系统，不自动进入 Record。
新增不可恢复事实须由 NiceEval 定义 payload、读面与格式准入，不能由 Experiment callback 扩展。

要让运行失败，应抛出 typed error。要改变 Verdict，应形成 assertion 或 Judge 结果；error diagnostic 本身不改变 Verdict。

## 实验 ID 与目录选择

下列文件使用默认 ID。

```text
experiments/agents/codex/coding.ts   -> agents/codex/coding
experiments/agents/claude/coding.ts  -> agents/claude/coding
```

按[入口 ID 契约](../../eval/library/README.md#定义入口的-id)固定 ID 后，物理目录仍可用于 CLI 选择。实验组取最终 `experimentId` 的第一段，单段 ID 形成单成员组。
例如将 ID 为 `compare/base` 的入口移入 `archive/`，精确 ID 与实验组仍为 `compare/base` 和 `named/compare`，目录选择器变为 `--experiment archive/`。

```ts
type ExperimentGroupIdentity =
  | { readonly kind: "named"; readonly groupId: ExperimentGroupId }
  | { readonly kind: "singleton"; readonly experimentId: ExperimentId };
```

实验组不决定 Record 物理布局，也不改变 Inspection selection。它只能在已固定 selection 内形成单调收窄的实验比较范围。

## 远程上报：`Remote` Reporter 与生命周期事件

`Config.reporters` 接收项目级报告器。Runner 在执行期间发出 `attempt:phase`，并在本地 Record 封口落盘后发出 `invocation:saved`（携带 `receipt`、`projectRoot` 与 `exportRecord(outPath, options?)` 回调），供自定义或内建报告器推送实时进度并获取便携 Record。

内建 `Remote(config?)`（导出自 `niceeval/reporters`）实现中立的 HTTP 上报协议，上报失败只作降级记录，不中断本地运行：

- 通过 `config.url` 或 `NICEEVAL_REPORT_URL` 指定接收端地址，`config.project` 或 `NICEEVAL_REPORT_PROJECT` 指定项目标识（省略时取项目目录名），设 `NICEEVAL_REPORT_DISABLE=1` 关闭。配置了 `NICEEVAL_REPORT_URL` 且未显式声明 `Remote()` 时，CLI 自动挂载默认 `Remote()`。
- 通过 `config.token` 或 `NICEEVAL_REPORT_TOKEN` 配置 Bearer 鉴权；当 `config.headers` 未显式设置 `Authorization` 时，实时与上传请求都会附带 `Authorization: Bearer <token>`，并统一发送协议版本头 `X-NiceEval-Remote-Protocol: niceeval.remote/v1`。
- 实时事件以 JSON `POST` 至 `${baseUrl}/api/projects/${slug}/live`，`eval:complete` 事件在可用时携带 `score` 与 `tokens` 指标；`invocation:saved` 时默认按 `--public` 脱敏导出便携 `.niceeval` 文件，并以二进制 `POST` 至 `${baseUrl}/api/projects/${slug}/upload`（可选显示名经 `X-NiceEval-Project-Name` 传递）。
- 接收端返回 JSON 中的 `url` 字段非空时，终端输出该地址作为报告入口；核心不硬编码特定平台域名或前端路由。
- `niceeval/reporters` 同时导出完整远端协议常量、Effect Schema 与解码器（`REMOTE_PROTOCOL_VERSION`、`REMOTE_PROJECT_NAME_HEADER`、`REMOTE_PROTOCOL_VERSION_HEADER`、`RemoteLiveEventSchema`、`RemoteLiveBatchPayloadSchema`、`RemoteLivePayloadSchema`、`RemoteUploadResponseSchema`、`decodeRemoteLiveEvent`、`decodeRemoteLivePayload` 与 `decodeRemoteUploadResponse`），供接收端服务复用同一协议契约。

## 相关阅读

- [README](../README.md) —— `defineExperiment` 的公开配置。
- [Architecture](../architecture/README.md) —— Invocation、Run、Member 与共享状态。
- [CLI](../cli/README.md) —— 选择、临时反馈、receipt 与 accept。
- [Run Library](../../run/library.md) —— 高层 Run 读取、恢复与删除边界。

## 内部 Host 的实验改名采用

`experimentHost.rename.plan(request)` 与 `experimentHost.rename.apply(request)` 使用同一请求。
旧 Experiment ID 从 exact source Run 派生；行为、整批资格与发布边界见[实验改名](../cli/rename.md)。

```ts
interface ExperimentHostRenameRequest {
  readonly cwd: string;
  readonly sourceRunId: string;
  readonly newId: string;
  readonly config?: Config;
  readonly operatorReason?: string;
}
```

`plan` 返回 source Run、派生旧名、目标名、逐成员映射或具名阻断原因；不写业务事实。
`apply` 返回发布的 Invocation、Run 和 source locator，或预检拒绝。source Run 不可读时派生旧名为 `null`，不从用户输入推断旧名。

## 普通 Adapter 的命名模型用途

`models?: Readonly<Record<string, { model: string; reasoningEffort?: string }>>` 为普通 Adapter 声明模型用途。
例如 `models: { planner: { model: "provider/model-a" }, responder: { model: "provider/model-b" } }`。
它与顶层 model、reasoningEffort 互斥，Agent Experiment 不接受 models。
用途键匹配 `[A-Za-z][A-Za-z0-9_-]{0,63}`，这是标识符文法；非空映射的项数不设上限，每项 model 非空。路由仍属于应用 flags。

框架将单模型简写归一到固定 default 用途；仅 effort 时 default.model 为 `undefined`，完全省略时为空映射。
配置身份与 Run Context 把未配置的值编码为 `null`，所以这一内部表示不改变任何已有配置身份。
具名 default 与相同单模型简写具有相同配置身份；普通 Adapter 的配置身份包含 `models: { slots }`，完全省略时为空映射。
映射按键排序并深度冻结。Adapter 的 ctx.model、ctx.reasoningEffort 只派生自 default，缺席时为 undefined。
Adapter 使用 ctx.models 执行选择，不支持的 effort 在应用启动前拒绝，实际模型回退仍可按真实调用上报。
