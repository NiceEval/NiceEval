# Experiments —— 怎么跑这批 eval

一个 eval 描述**测什么**(这轮对话该发生什么、怎么算对)。
一个 **experiment** 描述**怎么跑这批 eval**:用哪些 agent、跑几次、过滤哪些、预算多少。
两者刻意分开。

```
evals/        # 测什么 —— agent 无关,评分逻辑都在各自的 test() 里
experiments/  # 怎么跑 —— 运行矩阵:agent × model × attempts over 选定 evals
```

> 外部方案的参考与取舍单独收在[设计参照](../../research/experiments/README.md)，不作为目标契约的一部分。

## 为什么要分开

- **eval 不该知道被测的是谁。**
  同一条 memory eval,既要测 claude-code 也要测 codex/bub。
  把 agent 写死进 eval 就废了复用。
- **experiment 是可签入的运行配置。**
  比一串临时 CLI flag 可复现:`niceeval exp compare` 永远跑同一组对照。
- **跨 agent / 跨配置对比是一等公民。**
  每个实验文件声明一个配置；固定 Inspection 在一个 `PublicationCutoff` 下比较同一实验组的已发布 Attempt，不在 View 打开时另选结果。

移动实验文件时，固定原 `experimentId` 即可保留其采样历史。改变 ID 会开启另一个实验身份；需要明确采用旧 Run 时使用[实验改名](cli/rename.md)。
用 [Experiment 展示名](../experiment-authoring-display-names/README.md) 为列表与 Run 指定便于浏览的名称。

## 实验组与可比边界

实验组是 Experiment 的比较准入边界，不是 [Eval Group](../eval-groups/README.md) 的 Sandbox 复用 lane，也不是具名 Experiment 族的作者语法。

```text
experiments/compare/baseline.ts      -> Experiment compare/baseline  -> named/compare
experiments/compare/nested/model.ts  -> Experiment compare/nested/model -> named/compare
experiments/smoke.ts                 -> Experiment smoke             -> singleton/smoke
```

`named/<segment>` 取 `experimentId` 的第一段；更深的 ID 分段只组织成员。单段 ID 的 Experiment 没有作者声明的同组成员，因此以 `singleton/<experimentId>` 形成自己的单成员组。两种 identity 是 Inspection 与机器输出中的判别联合，不成为另一套 CLI 参数；`niceeval exp foo` 的选择语义不扩张为运行后命令的 `--experiment` flag。

Experiment ID 的首段划定比较范围。同一组中的成员可以比较，Eval population 不同只表示命中范围不同，不能否决比较。每个成员的指标使用自己实际运行的 Eval 和自己的分母；未运行的 Eval 没有数据，不补零、不计为失败，也不自动收缩成共同交集。Inspection 保留 evaluation kind、population 与 basis，不把 Pass 和 raw Score 混成同一种排名。

实验组由 Run 创建时冻结的 `experimentId` 派生。跨第一段改名后，目标 Run 属于新组，origin Attempt 仍保留自己的历史身份。

## 与 Run publication 的边界

Experiment 只提供运行配置；Runner 在一次 Invocation 中为每个选中的 Experiment 建立一个 Run。Run create transaction 冻结全部 expected Planned attempts，提交后立即可见。

每个 Attempt 在独立 publication transaction 中原子发布 immutable closure、publication identity 与 origin Planned attempt binding。Run 是 `active` 时已发布 Attempt 已经可查询，也可经当次 policy 复核后 carry 或 accept；Run close 只冻结终态与剩余 Planned attempt 的 absence reason，不决定 Attempt 可见性。

Coordination（协调）拥有执行去重、`maxConcurrency`、同一 Experiment 的 dispatch claim（派发占用）以及 build / lease
（构建 / 租约）。case lock、Invocation Session 与其 recovery 都是唯一 ProjectDatabase `.niceeval/record-4.sqlite` 的 rows；
它们不另建本地文件、sidecar 或逐文件锁。Run 与 Session 都可查询，但 live feedback 仍只属于当前进程。

当前 Project Target 与本次 policy 先进入 [reuse planning](architecture/cache.md)。当前可用性为 `reuse | gap`，本次执行计划为 `reuse | execute`。
planner/scheduler 只接收 `execute` 集合；`--rerun all` 可以让可沿用的位置进入执行计划，不改变读取时的结果可用性。
已发布只表示事实可读，不等于 reuse eligible；资格始终由当次 policy 从已发布事实重新判定。

Run 的 expected membership 定义本次分母。Member 把每个 Planned attempt 连接到一个精确 Attempt；`origin | reference` 由关系派生，executed/carried/accepted 等原因属于 actions provenance。Attempt 永远保留实际执行它的 origin Run。
因此 locator 始终由同一个完整 `attemptId` 表达，不会因采用动作而改变。

Invocation 有 `invocationId`，用于关联瞬时进度与最终 receipt。receipt 的 `createdRunIds` 穷尽列出本次已提交 create transaction 的 Run，并与 opaque `publicationCutoff` 一起构造固定 Inspection request；Run 不必已收口。
一次 Invocation 可以产生零到多个 Run，每个 Run 恰好属于一个 Experiment。

## Host composition boundary

`experimentHost` 是 CLI 使用的内部 Host，不是公开导出。`exp` 经 `catalog()`、`invocation.plan()` 与 `invocation.run()` 组合，
`exp accept` 经 `accept()` 组合。外部程序调用 `niceeval exp --json`，再用
[`niceeval/experiment`](library/README.md#读取-exp-的-json-输出) 解码输出。

dispatch claim 由 Runner 直接取得。Run create、Attempt publication、reference binding 与 Run close 是 Runner 持有的 owner-scoped 内部能力。`defineExperiment` 作者不能取得 Runner、selector 或 adoption 内部状态。

## `defineExperiment` 的形状

```typescript
import { defineExperiment, type JsonValue } from "niceeval";
import type { Agent } from "niceeval/adapter";

interface EvalDescriptor {
  id: string;
  description?: string;
  tags: readonly string[];
  evaluationKind: "pass" | "score";   // 题型:defineEval → "pass",defineScoreEval → "score"
  metadata?: Readonly<Record<string, JsonValue>>;
  readonly origin?: ExternalEvalOrigin; // 外部 package 的只读安装身份，本地 Eval 省略
}

export default defineExperiment({
  displayName?: string;                       // 一行展示名；省略时展示完整 Experiment ID
  description?: string;                       // 人读
  agent?: Agent;                             // 对话 Adapter 的简写;与 adapter 互斥，直接调用函数时两者皆可省略
  adapter?: Adapter;                         // 本实验使用的 Adapter 实现(直接调用函数时可省略)
  maxConcurrency?: number;                   // 单一并发限制：本实验同时运行的最大并发 Attempt 数
  model?: string;                            // 单个模型(agent 留空);省略=原生默认。跨模型对比写多个实验文件
  models?: Readonly<Record<string, { model: string; reasoningEffort?: string }>>; // 普通 Adapter 的命名模型用途;与 model、reasoningEffort 互斥
  reasoningEffort?: string;                  // 推理努力程度(agent 留空);省略=原生默认。经 ctx.reasoningEffort / t.reasoningEffort 透传
  judge?: JudgeSelection;                    // 本实验的裁判模型或完整 Provider；用于可签入的 Judge A/B
  flags?: Record<string, string | number | boolean>; // 扁平实验条件，经 ctx.flags / t.flags 传递（见 Library）
                                            // number 必须有限；输入和 parseFlags 输出均在启动前校验、复制并冻结
  labels?: Record<string, string | number>; // 报告归类标注:实验在各对比轴上的坐标(如 { line: "codex", memory: "mempal" })。
                                            // 不透传 ctx / t;报告用 label() / numericLabel() 按它归类(见 Library)
  attempts?: number;                         // 每个 (agent × model × eval) 跑几次(默认 1)
  earlyExit?: boolean;                       // 先过一次即停其余(默认 false,attempts 默认跑满测完整通过率)
  evals?: "*" | readonly string[] | ((e: EvalDescriptor) => boolean); // 跑哪些 eval(默认 "*")
  timeoutMs?: number;                        // 单次运行超时
  sandbox?: SandboxLayer;                    // 本实验向主 Sandbox 贡献的一层:template-bearing factory 产物,
                                            // 或 sandboxLayer() 的命令链;省略等价于空的 command-only layer
  sandboxCache?: SandboxCacheConfig;         // Host 的执行缓存策略(sandboxCache.before: "use" | "bypass");不参与身份计算
  sandboxReuse?: true;                       // 多条 Attempt 可以共用 Sandbox；省略时每 Attempt 全新
  plugins?: PluginStack<"experiment">;       // 本实验挂载的 Plugin(见 Plugins Library)
  state?: readonly StateBinding[];           // Group Sandbox 的持久状态，见 State Library
  sharedState?: { readonly key: string };    // 共享 checkpoint / 数据库的跨 Invocation 独占身份
  budget?: number;                           // 整个实验估算成本上限($),超了停止派发
  maxConcurrency?: number;                   // 只限制本 Invocation 内该实验的 attempt
  before?: (ctx: ExperimentHookContext) => void | Promise<void>;     // 实验级生命周期:整场一次、宿主机侧(见下)
  after?: (ctx: ExperimentHookContext) => void | Promise<void>;  // 全部 attempt 收尾后执行;before 时点走到过才触发
});
```

`evals` 的一次实际选择必须全是通过制或全是计分制 eval；混型在启动前拒绝并列出两类 ID。
`ExternalEvalOrigin` 的完整形状由 [Eval 的安装身份](../eval/library/sharing.md#安装身份) 定义。
挂载后的 id 仍是项目内选择身份，package name 与版本不替代它。
题型由 `EvalDescriptor.evaluationKind` 给报告：通过制读 Verdict 的通过率，计分制读 sealed Assertions 的
earned score。两种 Eval 的每个 Attempt 都有四态 Verdict，Score Eval
另有 complete、partial 或 unavailable 的 score state。`points` 只是 Assertion 分值，不是第三种题型。
计分语义见[计分粒度](../assertions/library/score-points.md)。

`judge` 属于运行配置：同一批 eval 可以在两个 Experiment 中只改变裁判模型或端点，得到可签入、可复现、会进入指纹的 judge A/B。它只规定**怎样执行裁判**（model / baseUrl / apiKeyEnv / timeoutMs），不允许 Experiment 定义题目的 rubric、评分材料或 gate／score／stop policy；这些仍只写在 Eval 定义与登记后的 Assertion handle 上。求值链见 [Architecture · 配置求值](architecture/README.md#配置求值链一次求值处处同源)，完整场景见 [Judge A/B 用例](../judge/use-case/experiment-ab.md)。

`flags` 与 `labels` 的分界是**这个值会不会改变 attempt 里发生的事**。
会改变行为的值，例如联网开关或注入的 skill，写入 `flags`，并由 `ctx.flags` / `t.flags` 使用。

只给报告归类的值，例如「这格用的记忆机制是 mempal」，写入 `labels`。
Agent 与 Eval 看不见它，改它不让已有 Attempt 失去采用资格。
再次运行会以当前 labels 建立新 Run，并通过 reference Member 连接已有 Attempt；Core relation、action 与精确 origin 共同说明该成员怎样进入目标 Run。

两者都是实验作者写下的**声明**。
运行后才存在的值，例如 `before` 起出的隧道 URL 或服务端报回的版本，两个袋子都不进。只有 NiceEval 已发布的 typed collector 或 Adapter 能力，才能把语义匹配的运行时观测写入 Record catalog 中与 owner 匹配的 fixed family。
没有已发布 collector 的第三方值不自动持久化，也不能查询。

三个家的判据按场景查[用例手册 · 实验值归属](use-case/README.md#实验值归属)。声明与消费见 [Library · labels 与运行时观测](library/README.md#labels-与运行时观测)。

`maxConcurrency` 是本 Invocation 内的**实验并发限制**:只让该实验的 Attempt 排队,同批其它实验照常按全局并发跑。
它可以表达一次运行内严格串行、严格重试或只维护 N 个可复用 Sandbox，但不会因为另一个终端也选了同一 Experiment 而共享名额。
什么场景配什么值(跨 eval 累积记忆、给撞限额的实验降速、`attempts` + `earlyExit` 的严格重试等),逐例见[用例手册 · 并发怎么配](use-case/README.md#并发);限制的持有期语义单点在 [Runner · 调度](../../runner.md#调度有界并发)。

`sharedState: { key }` 声明该 Experiment 会恢复、修改并回存一份跨 Invocation 共享的可变状态。
Runner 通过同一 ProjectDatabase 内的 `key` case-lock row 独占整个状态区间。同一 Record root 的多个
Invocation 也使用这条规则；它以精确 process identity 与 generation fencing 保证旧 owner 不能影响新 generation。

区间从 Experiment `before` 与任何 Sandbox lifecycle `before()` 之前开始。最后一个 Attempt settle 后，Runner
先冻结该 Experiment 的 reusable Sandbox pool registry。随后它只停止一次全部 pool，包括 Sandbox after 与
Provider finalizer，最后执行 Experiment `after`。

只有整条 cleanup 链全部成功才释放租约。before 失败仍要等待停稳并继续 cleanup；它本身不会把成功的 cleanup
变成遗留 lease。任何实际 cleanup、finalizer 或 after 的失败、超时或中断都会保留 lease，CLI exit sweep 不会删除它。

sharedState 没有 heartbeat 过期接管或 PID 自动接管。owner token、exact process identity 与 generation 都不可变。
heartbeat 是同一 ProjectDatabase 中 exact token/generation 专属的观察值，只作诊断。它不能改变 authority，也不会让旧 owner 影响新 generation。
确认原 owner 已终止且远端状态已静默后，操作员才可用公开的 `niceeval exp recover <experiment>` recovery flow 运行
一次补偿 after；详见 [CLI · 协调等待与恢复](cli/README.md#协调等待与恢复)。这个字段只提供互斥，不代替 checkpoint
存储、原子提交或强杀恢复。

#### Linux zombie owner recovery

同机 Linux owner 的 `/proc/<pid>/stat` 为 `Z`、`X` 或 `x` 时已终止；状态证据无法读取或解码时，显式恢复仍 fail closed。

同一 Experiment 的独立 Sandbox 不共享可变状态时省略它；两个 Experiment 确实指向同一 checkpoint 时使用同一 `key`。
key 是会进入 Run 条目的稳定非密字符串，必须匹配 `[a-z0-9][a-z0-9._/-]{0,127}`。这是进入 locator 与 CLI 的标识符文法，不是数据规模上限；不把 token、账号或其它凭据编进 key。
未声明时，配置身份对象和 manifest 都不写 `sharedState` 键，保持既有 base config hash；声明、删除或改 key 分别在
`--dry` 的具名差异中显示为 `config:sharedState.key` 的 added、removed 或 changed。

失败分类保留内建语义。明确影响范围的调用点使用 `ExperimentFatalError` 或 `EvalFatalError`；Experiment 不接受分类回调。

`before` / `after` 是**实验级生命周期 Hook 对**:整场至多一次、跑在宿主机上。
`before` 在本实验第一个真正要派发的 attempt 之前执行;`after` 在本实验全部 attempt 收尾后执行(失败、中断也执行),当且仅当 `before` 的时点走到过——`before` 抛错不豁免,半路失败的现场同样要扫尾;一个 attempt 都不派发时两者都不跑。
它们管「每个实验一份、所有 attempt 共享」的宿主机侧资源:起一条到内网服务的隧道、拉起本实验专用的 mock server、租一个 license。

`before` 的定义值写模块级变量,`after` 与同文件的 agent 工厂 / prepare command 从闭包读——runner 不做值的中介。
成对 `before` / `after` 只属于 Experiment 与 Agent 两层;Sandbox 与 Eval 的准备走 layer 的 `before()`,闭包传状态对两类入口同样适用(统一语义见 [Runner · 预置顺序](../../runner.md))。
用法与失败语义见 [Library · 实验级共享服务](library/README.md#实验级共享服务setup-与-teardown)、执行语义见 [Architecture · 实验级生命周期](architecture/README.md#实验级生命周期setup-与-teardown)。

生命周期各层各归各位,`before` 不替代其它层:

- 按实验变化的**沙箱内**准备(装二进制、预热、写实验配置)写 Experiment `sandbox` layer 的 `before()` 命令,每条 Attempt 在变更分类账标记前执行。
- 这条 eval 自己的题目准备写 Eval layer 的 `before()` 或 `test(t)` 普通代码。
- 装 Agent CLI 归 Agent layer(Adapter 的 install 声明 + 配对安装层),连 agent 归 `SandboxAgent.before`。
- 跨 Attempt 保留的 Sandbox 文件目录使用 [State](../state/README.md)，由 Runner 在物理实例建成与退役时恢复和保存。作者 callback before 与其 `onCleanup()` 始终逐 Attempt，不自动提升到物理阶段。
- 外部服务的状态由 Experiment Hook 或作者协调服务拥有；State 不为后台数据库提供快照。
- 跨实验、这次 run 之前就该存在的资源仍用外部编排。

哪层放什么按场景查[用例手册 · 预置与收尾怎么放](use-case/README.md#生命周期代码放哪);完整分工表见 [Sandbox 预置分工](../sandbox/library/README.md)、准备命令的声明见 [Sandbox Layer](../sandbox/library/layers.md)。

`sandbox` 字段声明本实验的 `SandboxLayer`。
具体 Provider factory(如 `e2bSandbox({ template })`)产出携带完整起点的 template-bearing layer;`sandboxLayer()` 产出只执行准备命令的 command-only layer。

每个实际选中的 Eval × Experiment 配对恰好一方带 template。
双方都带报 `sandbox.template-conflict`,双方都不带报 `sandbox.template-missing`;link 全矩阵聚合,在创建任何资源前报错。
配对规则见 [Sandbox Layer](../sandbox/library/layers.md#每个配对的-link-约束)。
一批 eval 起点不同时,各条 Eval 自带 template-bearing factory,experiment 侧保持 command-only;写法见 [Library · 不同 Eval 自带预制起点](library/README.md#不同-eval-自带预制起点)。

`sandboxReuse: true` 是实验作者对 Sandbox 生命周期的声明，不是一次运行的提速开关。
它表示选中的 Eval 可以在题间 reset 后共用 Sandbox。
复用只改变 Case 创建次数:reset 到 Case 就绪点后,每条 Attempt 仍重新执行两层 layer 的 prepare 命令。
省略时，每个 Attempt 使用全新 Sandbox。

同时活跃的 Sandbox 数由现有并发限制决定：同一个 Sandbox 一次只执行一条 Attempt；Experiment 的 `maxConcurrency` 与全局并发名额共同限制同时运行数。
需要严格串行时声明 `maxConcurrency: 1`。
完整顺序、Provider 能力与 Attempt 采用边界见 [Sandbox 复用](../sandbox/library/reuse.md)。

新的 run 需要从 checkpoint 起步时，同样在实际 Sandbox 创建后的 `before()` 恢复，并在该实例退休前的 `after()` 回存。
需要同一条连续实例时声明 `sandboxReuse: true`；本 Invocation 需要固定顺序时另行声明 `maxConcurrency: 1`；多个 Invocation 指向同一 checkpoint 时再声明 `sharedState`。
完整的物理 Sandbox 生命周期与复用次数见 [Sandbox 生命周期](../sandbox/architecture/lifecycle.md) 与 [Sandbox 复用](../sandbox/library/reuse.md)。

`timeoutMs` 始终是单条 Attempt 的 deadline，不能为了延长 Sandbox 存活而提高。
需要更长 Sandbox 复用寿命时，在 template-bearing factory 的 options 里声明 `lifetimeMs`。
两个时间的关系见 [Sandbox 复用 · 两种时间](../sandbox/library/reuse.md#两种时间不能混用)。
未传 `--timeout` 且 Experiment `timeoutMs` 小于所选 Eval 的 `timeoutMs` 时，规划阶段会发出截断告警，见[计划配置告警](cli/README.md#plan-warnings)。

选定 ID 后，CLI、Adapter 与 Run 都使用同一个 `experimentId`。默认值和目录选择见 [Library](library/README.md#实验-id-与目录选择)。

## 相关阅读

- [用例手册](use-case/README.md) —— 规则难懂先查这里:并发怎么配、预置放哪层、flags 还是 labels、选哪些 eval,以及各 CLI 输入面的全流程用例。
- [Library](library/README.md) —— model/flags 怎么透传、怎样选择 eval、路径怎样形成 id、与 config 的关系。
- [缓存与携带](architecture/cache.md) —— 上一轮的结果哪些还算数:指纹算什么、携带要过哪几道门、`--rerun` 三档。
- [Sandbox 生命周期](../sandbox/architecture/lifecycle.md) —— 记忆库与 checkpoint 怎样在物理 Sandbox 边界恢复与回存。
- [计分粒度](../assertions/library/score-points.md) —— 对比里一个 eval 记几分:通过制(`defineEval`,一题一分,读通过率)与计分制(`defineScoreEval`,题内叠加挣分,读 earned score)；混合时两种读数各算各的。
- [计分粒度的 Experiments 边界](library/score-points.md) —— Experiment 不复制评分语义，只保留选择与运行边界。
- [Architecture](architecture/README.md) —— 实体、配置求值、生命周期、跨 Invocation 协调与完成状态。
- [设计参照](../../research/experiments/README.md) —— agent-eval 等外部方案带来了什么、哪些边界没有跟随。
- [CLI](cli/README.md) —— `niceeval exp` 命令。
- [Authoring](../eval/README.md) —— eval 怎么写(experiment 跑的就是它们)。
- [Observability](../../observability.md) —— 跨 agent 的质量×成本对比与 `niceeval view`。
- [Runner](../../runner.md) —— 矩阵展开、并发、首过即停、预算的调度。

## State 协调实体

自动 State keys 与作者 sharedState.key 的持久归属、完整集合与恢复顺序见 [Data Model](data-model.md)。

## 性质

### 配置层级 {#configuration-precedence}

观察公开计划、诊断与实际调度。总是按声明层级求配置与超时，发现刷新载入项目源码变更且依赖仍可用。动作包括改变 CLI 参数、Experiment、Eval 与项目配置，重复发现。

### 部分沿用 {#partial-reuse}

观察计划逐位置动作、原因、差异与来源。只沿用合格终态，执行输入变化只影响依赖项，调低超时按执行时间判资格。动作包括修改源码、flags、模型、超时与重跑参数，比较计划并运行。

### 精确采用 {#exact-adoption}

观察采用结果、目标引用与原 Attempt locator。合格采用只发布目标引用，整批有不合格项时零写入。动作包括改名、删除旧实验、指定来源、审阅并确认等价源码重构、变更目标后重放确认并混入不合格位置。

### 并发与排队 {#concurrency-and-queues}

观察启动顺序、队列与峰值。总是遵守 Invocation、各实验与 Provider 容量，拥有独立余量的就绪工作仍可推进。动作包括阻塞资源、并发 Invocation、调整上限与取消等待。

### 派发终止 {#dispatch-stop}

观察启动记录、终态、未派发原因及诊断。首过即停只作用于对应 Eval，预算按已结算花费判断，停发后已运行的条目照常结算。动作包括改变完成顺序、花费、失败类型与停止策略。

### 共享准备 {#shared-preparation}

观察准备活动、时序和派发结果。父层发布后独立后缀可以并行准备，共享准备不占 Attempt 位。动作包括生成共享准备图，阻塞分支，使 owner 中断并重启。

### 生命周期 {#lifecycle}

观察公开事件、清理副作用、附件与分数。实验 setup 至多一次，teardown 后发布一次完成事件，取消后停止派发、有界清理并保留已接纳事实。动作包括组合多实验、零派发、取消及清理超时。

### Before 缓存预览 {#readonly-cache-preview}

观察 `exp --dry=steps` 的 before 缓存前缀与消费者清单。同一前缀只列一次，每个所选 Eval 也只列一次。库存查询状态始终为 `not-probed`。动作包括选择不同数量的 Eval、声明共享准备与重复 Attempt。

### 发布失败 {#publication-failure}

观察退出码、诊断和可读 Attempt。发布失败不破坏已发布事实，未成功的条目仍有可行动诊断。动作包括在派发和发布中变换失败与取消时点，再回读和重跑。

### 进度与计数 {#progress-counts}

观察终端、管道及机器输出中的进度和计数。各状态计数之和始终为计划总数，沿用和未派发各自归类，机器诊断保留阶段与作者的 code。动作包括交错执行、复用、预算耗尽、终端 resize 与管道输出。

### Invocation 状态 {#invocation-session}

观察项目中的 Session 清单和单条状态。运行中可查到 active，完成后同一 ID 可查到终态，默认清单仅列活动项。动作包括保持 Attempt 运行、读状态、释放 Attempt，并切换清单范围。

Remote 收到保存回执后，向接收端报告回执中的 `completed`、`interrupted` 或 `failed`。关闭 Record 上传、没有新增 Run 或上传失败时，终态仍以回执为准。

### Invocation 用量 {#invocation-usage}

观察 Invocation 的输入和输出 token 总数。完整的 Adapter 调用按 Attempt 相加，缓存读取量不重复计入输入。若任一 Attempt 的调用记录不完整，则总数未知。动作包括改变 Attempt 的调用数、缓存读取量和记录完整性。

### CLI 失败 {#cli-failures}

观察退出码、stderr、JUnit 和人读摘要。子命令拼写错误与 `--dry` 的非法级别不启动执行。失败明确给出类别、原因与必要路径，首行有界，计划期拒绝不启动执行。动作包括生成空选择、错误声明、Provider 故障、执行错误或超时。

### 收尾截止与已采集事实 {#cleanup-deadline}

观察公开超时归属、诊断、外部调用用量和附件。清理截止后拒绝新采集，已得分数和已接纳附件仍可读。动作包括阻塞 Adapter 收尾、在各阶段取消及在截止前后提交证据。

### 终端、管道与引导 {#terminal-and-initialization}

观察真实终端网格、非交互输出和生成的项目指引。resize 后进度行仍适合终端，管道进度有归属且节流去重，初始化提供与安装版本一致的读取命令。动作包括中途 resize、关闭输出管道和运行 `init`。
