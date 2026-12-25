# Architecture

NiceEval 把一个评测过程拆成四段职责:**发现**要跑什么、**驱动**被测对象产生结果、**评分**得出判定、**发布与检查**事实并按需交付。
核心拥有这四段里对所有被测对象都一样的部分。普通应用可直接在 `test(t)` 调用；Adapter 定义怎样连接复杂外部系统；Agent 是提供会话协议的适配器特例。
自定义适配器直接提供系统的原生操作，隔离运行资源属于 Sandbox。作者入口见 [Eval Library](feature/eval/library/README.md#自定义应用)。

本篇给出这条边界的模块分层、数据流,以及一次运行的端到端时序。

## 系统总览

![NiceEval 产品架构总览](assets/architecture-overview.svg)

四段职责是**单向数据流**。
发现产出一批 `Eval`，Experiment 为其选择接口相容的 Adapter。每个 Attempt 独立执行作者任务，Assertion collector 形成检查结果。
Agent 通过 `send` 得到 `Turn`；自定义应用通过自己的方法返回值，不产生隐式会话。
判定规则把执行错误与全部断言折叠成一个互斥 Verdict。Experiment Host 通过 Run Host
创建 Run，每个 Attempt 完成后独立发布不可恢复事实。Run 中断或失败不撤销已发布 Attempt。

## 模块分层

模块按职责分层,`agents/` 与 `sandbox/` 是两个「特殊性收容所」:

```
src/
├─ index.ts                 # 公开导出:defineEval / defineConfig / defineExperiment
├─ define.ts                # define 一族的家(eval / config / experiment / agent / sandbox)
├─ types.ts                 # 核心类型的汇聚出口(各域类型的家在各自目录)
│
├─ context/                 # 公共评估能力与应用上下文的组合
├─ expect/                  # 值断言库(includes / equals / matches / every …)
├─ assertions/              # 通用 Match 求值、Assertion collector 与证据完整性
├─ judge/                   # 受管裁判模型配置、调用、响应解析与审计
├─ verdict/                 # Assertion 结果到 Attempt 四态的折叠
│
├─ agents/                  # —— 连到哪个被测对象、协议怎么说,全部特殊性在这里 ——
│                           #   Agent 接口、内置 adapter、官方转换器、拼装件
├─ sandbox/                 # —— 在哪里跑、如何隔离,全部特殊性在这里 ——
│                           #   Sandbox 接口、resolve、各 provider
│
├─ o11y/                    # transcript 归一化 → 标准事件流;OTLP 接收与归一;派生事实与成本
├─ eval/{host,cli}/         # Eval catalog Host 与 list contribution
├─ experiment/host/         # experimentHost 与 Experiment CLI contributions；同级 index.ts 是公开的 `niceeval/experiment`
├─ runner/                  # experimentHost 后的调度、生命周期、缓存与 receipt 实现
├─ coordination/            # execution claim 与共享资源协调
├─ run/                     # runHost；Run lifecycle、Attempt publication 与领域读写
├─ record/                  # 内部 SQLite adapter；不是公开 package 或 CLI
├─ inspection/              # 固定第一方 operations；`show` 与 Insight 的唯一业务语义 owner
├─ view/                    # 第一方 Insight SPA 与 loopback Host；不提供作者组件层
├─ project/                 # projectHost + init contribution
├─ docker/cli/              # Docker 专属 profile/cache/BuildKit 命令树
│
└─ cli/                     # 中立 router、应用 capability、bootstrap 与唯一 runtime
```

逐个能力落到哪个文件,查 [Source Map](source-map.md) ——那份表是源码定位的单一出处,本图只表达分层。

边界规则一句话:**具名收容区之外的任何文件,都不应出现 agent 名字或 sandbox 名字的行为分支。**
核心拿到的是接口,不是名字。

具名收容区是一份闭集，新增一处必须先改这张表：

| 收容区 | 允许出现的名字 | 理由 |
|---|---|---|
| `agents/` | 各 Agent 与 Adapter | 连接被测对象与协议的全部特殊性 |
| `sandbox/` | 各 Sandbox provider | 隔离与运行位置的全部特殊性 |
| `o11y/otlp/mappers/` | 发出 OTLP 的具体 Agent | 每家 telemetry 的属性名与语义不同；mapper 只把它们归一成标准事件流，不做行为决策 |
| `o11y/telemetry/` | 外部 TraceSource 提供者（如 Langfuse） | 外部遥测平台的拉取协议与观测字段不同；source 只把它们归一成标准 TraceSpan，不侵入核心调度 |
| `docker/` | Docker | Docker 专属 profile、image cache 与 BuildKit 命令树，见下文 [CLI feature composition](#cli-feature-composition) |

收容区之间也不交叉引用名字：`o11y/otlp/mappers/` 不读 Sandbox 名字，`docker/` 不读 Agent 名字。

## 持久化与 Repository 边界

NiceEval 的 live application SQLite 分为项目级 ProjectDatabase 与 OS-user 级 UserDatabase。
项目唯一的 `<project>/.niceeval/record-4.sqlite` 保存 Run 与项目协调事实；其 publication、portable gate 和格式检查由 [Run 架构](feature/run/architecture/README.md) 拥有。
`${NICEEVAL_HOME:-~/.niceeval}/niceeval.sqlite` 是跨项目 UserDatabase 的唯一权威，不进入项目 Record 的 publication closure 或 portable artifact。
它不保存 secret，也不提供 raw portable backup。

UserDatabase 静态组合有限的第一方 Repository。
它们保存 durable user state、Provider cache registry 与远端 snapshot 账本。
user-level lease/coordination 与 credential reference 也由具名 Repository 拥有。

central owner 独占路径、连接、短事务、busy deadline、maintenance lease 与原子初始化。
Repository 就近拥有 schema、固定 operations 与 typed row decoder；领域与 Service 不取得 raw connection、SQL 或自选 table/namespace 的能力。

UserDatabase 的 application schema 只保留一个存储格式标记，所有 Repository 使用同一当前格式。
打开旧格式时保留原文件并明确拒绝，不建立 reader / writer，也不自动迁移或清空。
初始化与拒绝行为见 [Sandbox 的 UserDatabase 格式性质](feature/sandbox/README.md#性质)。

不建立全局 State module/SPI、lifecycle DSL、通用 SQL executor、extension、`ATTACH` 或第三方动态注册。
cache Repository 的 cleanup 或业务错误只使其所属操作失败，不成为其它 durable Repository 的逻辑前置。
共享文件的 corruption、disk-full、WAL recovery 与 lock 影响范围则由同一 UserDatabase 承担。

内部 SQLite adapter 使用 Node 24.15.0+ 的 `node:sqlite`、仓库内 SQL、固定 prepared statements 与 typed row decoder。
它不引入 Drizzle 或自定义 rolling pack。SQL result 经过 Schema 或具名 decoder 后才越过 Host 边界。
单 writer、WAL/checkpoint、二进制 Git diff 与数据库级格式不兼容的影响范围是接受的代价；不据此另设领域容量上限或性能 SLO。
增量写入与读取的内部约束见 [SQLite 存储与资源生命周期](feature/run/architecture/storage.md)。

## 数据规模：完整保存，有界呈现

NiceEval 不为用户数据设领域容量上限。
一个值有多大、一组事实有多少条，不决定它是否被保存、计入身份或可被读取。

- **采集与保存完整**。超过行内阈值的值改存分块内容，由摘要引用。行内阈值只决定物理表示。条目数、总字节与嵌套深度都不触发截断、采样、丢弃或部分保存。
- **身份按完整内容计算**。摘要以流式方式读取全部内容，不因规模跳过或改判为无法确定。
- **读取有界但无损**。响应、预览与 outline 使用固定页大小。超出时返回精确的省略数量和续读游标或 locator，调用者能逐页读到全部。预览文本只在全文仍可经 locator 读取时截断。人读输出可以折叠，machine 输出与 Record 保留全文。
- **用流式与分页控制资源**。内存与计算不靠拒绝输入来约束。二次方算法在规模过大时换用结果等价的算法，不退化为近似结果。
- **外部生产者用背压**。接收端不主动丢弃外部上报的数据。外部生产者自行放弃或断开造成的缺失，记录为带数量与原因的 limitation，不当作完整。
- **资源耗尽显式失败**。磁盘写满、内存耗尽等情况让所属操作失败，不发布部分结果冒充完整结果。

保留的数值限制只有四类：

- 外部系统的硬限制，例如 Provider 的请求大小、图片尺寸与能力约束。超出时在调用前显式报错，并指出限制属于哪个外部系统。
- 防止无限等待的期限。
- 物理分块大小与分页大小。
- 有界队列的容量。它只产生背压，不丢弃数据。

此外的数值上限必须在所属 feature 契约中写明理由。
理由不能只是防范极端情况。

去掉这些上限不提升 Record 存储格式。
reader 继续接受已存在的旧值，例如旧记录里的 `oversized-text` elision 与 `collection-cap` 标记；writer 不再产生这些值。

## 程序设计边界：纯函数、完整 ADT 与 Effect

NiceEval 的内部实现只有两类计算。
不读取外部世界的身份、选择、链接、规划、指纹和结果折叠保持为纯函数；文件、网络、进程、动态 import、并发、取消与资源生命周期进入 `Effect`。
公共作者 callback 与 Provider SDK 按 ABI 返回的 `Promise`，只在最外层以 `Effect.tryPromise` 或 `Effect.promise` 适配一次。
内部调用链不再传递 `Promise`、`try/catch` 或 `Effect.runPromise`。

数据从作者输入依次流经 Definition、Discovered、Linked、Planned、Attempt publication 与 Run。
每个阶段只接收上一个阶段的完整输出，并用判别联合表示互斥状态；可选字段只表示该业务事实确实可以缺席，不能同时承担“尚未计算”“不适用”“失败”或旧版本占位。
阶段推进只创建新值，不回写前一阶段，也不在下游重新选择、重新链接或猜默认值。

`unknown` 只允许出现在 JavaScript、动态 import、JSON、文件格式、SDK 返回和第三方 throw 这些真实的不可信边界。
边界用 Effect Schema 或等价的品牌守卫立即解码成领域类型；解码失败进入具名的 tagged error，解码成功后的内部函数不再接收 `unknown`、手写字段探测或双重类型断言。

资源由 `Scope.Scope` 持有，并以 `Effect.acquireRelease` 或 `Effect.addFinalizer` 登记在 `Effect.scoped` 所关闭的生命周期中。
成功、typed failure、defect 与 interruption 都会关闭同一作用域，但在单个 Attempt 封口前保持分离。

Sandbox acquire、Sandbox lifecycle、Agent ensure、作者执行和逆序 finalizer 都在这条结构化生命周期里组合。
Effect-native Library API 继续返回 Effect；只有 CLI / application 入口可以启动 runtime。
作者与 Provider 的公开 callback 若按其 ABI 返回 Promise，只能在 callback 最外层适配一次；内部模块不得保留 Promise facade 或自行启动第二套 runtime。

## 哪些层稳定，哪些层允许变化

稳定不是靠“业务最近没变”，而是靠每层只承诺自己的最小 identity，并让变化停在真正的 owner：

| 层 | 长期承诺 | 允许怎样变化 | Effect 的角色 |
|---|---|---|---|
| 内部 Host | `evalHost`、`experimentHost`、`runHost` 与 `projectHost` 各拥有窄操作面，不是公开导出 | CLI 只组合这些操作，不穿透到 Runner、reader、SQLite schema 或 browser transport | 在 Host 边界组合 Layer、`Scope.Scope`、typed error 与 interruption |
| Run Core | Run identity/state、expected Planned attempts、Attempt origin/reference、Member action、publication revision 与 absence | 领域语义只在 Run Feature 演进；physical SQLite schema 独立演进 | 精确解码、publication transaction、writer fencing 与 Scope-bound I/O |
| Producer / behavior | 产生所属固定事实，并维护 input/config/reuse identity | Assert-first evaluator、Plugin、matcher 与 Sandbox chain 可以独立变化 | 承接执行、并发与 interruption |
| Inspection | 固定 typed registry、穷尽 request、四态 document、分母、limits、issues、Evidence 与三种 comparison | 当前 `project.get` 消费 Experiment Host 冻结的目标输入；历史 operation 只读已发布事实；用户不能注册公式或 SQL | `niceeval/inspection` 只导出 Schema、类型与 decoder；内部 selector 关闭 document |
| Insight | `show --json` document codec 与 runtime SPA delivery | 第一方 UI 可以变化，不形成 Page、component、theme、route 或 renderer ABI | Node `show` 与 View Host 执行同一 registry operation；当前 generation 同时固定目标输入与 cutoff |

## 程序入口与内部 Host

应用运行评估用 CLI，读取结果用下表的公开入口。发起 Run、删除、恢复与采用没有公开的程序接口。

| 公开入口 | 提供 | 不提供 |
|---|---|---|
| `niceeval/inspection/host` | 在 Node.js 回调作用域内读取固定 operation，见 [Inspection Library](feature/inspection/library.md) | 写入、SQLite 或自定义查询 |
| `niceeval/inspection` | 固定 typed registry 派生的 request/document Schema、类型、decoder 与按 operation 窄化 | facts、source lifecycle、Run 读取或 selection 执行 |
| `niceeval/experiment` | `exp` 各 JSON 输出的类型与严格 decoder，见 [Experiments Library](feature/experiments/library/README.md#读取-exp-的-json-输出) | 计划或运行 Experiment |
| `niceeval/run` | `run list --json` 与 `show run:<run-id> --json` 的类型与严格 decoder，见 [Run Library](feature/run/library.md) | Run 生命周期操作 |

CLI 组合下面的内部 Host。安装后的包不能导入它们，形状可以随实现改变。

| 内部 Host | 操作 | CLI 映射 | 不授予的能力 |
|---|---|---|---|
| `evalHost` | `catalog` | `exp list --evals` | Eval definition、discovery loader 或 Runner 类型 |
| `experimentHost` | `catalog`、`check`、`invocation.plan/run`、`debug`、`rename`、`after`、`accept` 与 Invocation status 操作 | `exp` | 重新拼装 selector、Runner、lease 或 adoption 内部状态 |
| `runHost` | `list/get/delete/recover` | `run list/delete/recover` | SQLite schema、raw connection、generic writer、migration 或 generation |
| `projectHost` | `initialize` | `init` | Node filesystem、manifest loader 或模板写入细节 |

仓库自己的测试在 `niceeval-source` 条件下仍可经包名导入 `experimentHost` 与 `runHost`；发布的包在这个条件外没有对应入口。
NiceEval 不公开通用持久 definition、writer、snapshot 或 maintenance SPI。

## CLI feature composition

CLI 是命令的中立 host，不是所有命令背后领域能力的 owner。根程序只拥有 argv 的根命令切分、稳定 help 顺序、
重复命令拒绝、统一输出端口和唯一 Effect runtime。Core 与每个具体 feature 各自导出不可变的 command
contribution；Node composition edge 显式组合这些值，并提供 handler 所要求的 Layer。

```ts
interface CliCommandContribution<R, E> {
  readonly name: string;
  readonly summary: string;
  readonly options: Readonly<Record<string, CliOptionDefinition>>;
  readonly run: (argv: readonly string[]) => Effect.Effect<number, E, R>;
}
```

Contribution 是纯值，不是 `Context.Service`、全局 registry 或模块加载副作用。
它也不携带或私自提供 Layer。

内部 Host 同样是普通冻结对象：operation 是返回 `Effect` 的函数，不因为“属于一个领域”就变成 Service。
只有需要由应用替换或注入的外部 I/O、平台能力和有状态资源才使用 `Context.Service`，例如文件系统、终端、Docker
client 或持久 adapter coordination。`Layer` 只负责在 bootstrap 组合这些 service；真正持有连接、lease 或 finalizer
的实现才使用 scoped Layer。一个 Feature 可以依赖另一个 Host 或 Service，但不能在 handler 内自行 `provide`
一套 Live Layer，也不能启动内层 runtime。

`run/host/index.ts` 是 Node composition edge：冻结对象把领域操作包在惰性 Effect 中，
每次执行以独立的本地 Layer 组合并关闭 ProjectStateDatabase，requirement 为 `never`。
`runtime.ts` 保留真实的 Service requirement。CLI contribution 直接使用 runtime，
继续由 CLI bootstrap 提供资源，不经过这层包装；其它 Host 也不得在领域 handler 内选择 Live Layer。

`experiment/host/index.ts` 同样是 Node composition edge。operation 惰性提供完整的本地
`NodeRecordLive`，requirement 为 `never`；`runtime.ts` 保留 Record 与 coordination 的真实 requirement，
CLI contribution 继续消费 bootstrap 的资源。每次执行拥有独立 Scope，退出和中断都释放其连接与 worker，
包括初始化尚未完成的 worker。包装不创建嵌套 runtime，不转换 interruption Cause，也不泄露内部 Service tag。

ProjectStateDatabase 的 opening 状态持有自己的初始化 AbortController。
关闭先冻结 closed 状态并中止初始化，再等待 worker 终止，不能先等待 ready。
worker 在发送 initialize 前接入该信号；取消时拒绝 pending request，并复用同一个 termination Promise。
初始化成功后移除监听，已就绪 worker 继续使用正常 close 协议。
初始化失败也等待终止，晚到 ready 不能把 closed 提升为 open；重复 close 等待同一个关闭 Promise。
finalizer 不依赖调用者 signal 再次触发，外层 interruption 保持原 Cause，不增加公开取消类型。

每个 contribution 连同 parser shape、help metadata 和 handler 一起冻结。根 router 聚合这些 schema，只为让
`parseArgs` 在不知道命令位置时取得 indexed tokens；第一个 positional token 是 root，投影时只删除这一个
token，root 前后的 option 与 `--` 都保持原顺序。聚合 parse 不是 option 的语义验收：命令取得投影后的 argv
后必须用自己的 schema 再做语法检查。因此其它命令也拥有的 `--json` 不会让 `check --json` 合法，它会在
check 读取凭据、配置或 Provider 之前以 unknown option 失败。

Feature 自己拥有子命令、有效 option、command help、human/JSON presentation 与 typed failure。应用级
`--help` / `--version`、最终 failure/exit、OS signal 和唯一 Effect runtime 仍由 CLI core/bootstrap 拥有。
因此中央 CLI 不知道 `docker profile`、`docker cache inventory` 或 `docker cache gc` 的参数。

Docker CLI contribution 和 Docker Sandbox adapter 可以依赖同一个 Docker-owned client capability；
这不把 Docker image、BuildKit、profile 或 GC 提升为通用 Sandbox 能力。E2B、Instabox 与未来 provider 可以
贡献完全不同的命令树，也可以不贡献命令。命令描述和路由保持纯函数；无状态 client 使用普通 Layer，
真正持有连接、builder 或 finalizer 的实现才使用 scoped Layer。提供 Layer 不得使 `niceeval --help`
或普通 core command 在启动时探测 Docker。

`niceeval exp --dry=steps` 有独立的只读命令数据流：

```text
argv
  ↓
experimentHost.debug()
  ↓
Host 内部：唯一选择 → link → physical planning
  ↓
commandPlan
  ↓
terminal / JSON
```

CLI 只调用 `experimentHost.debug()` 并呈现闭合 commandPlan，不构造或直连 Runner。该 Host 操作不创建
Invocation、Run、lease、Sandbox 或 build。

Run Core 只证明身份、publication、引用和 Member action 成立，不证明 Attempt 适合当前算法。
reuse policy 必须从已发布事实重新验证资格。SQLite migration 与物理回收由内部 adapter 管理，
不引导用户运行 maintenance 命令。

## 一个评估模型，按应用组合上下文

普通应用函数可直接在 `test(t)` 导入调用；Adapter 定义复杂被测系统操作，Eval 与 Dataset 声明任务和判定。
每次实际执行由同一个 Attempt owner 管理期限、取消、Assertion、资源释放与结果发布。
Agent 是提供会话操作与观测的 Adapter 特例，不是普通应用必须实现的基础协议。

| 接入形态 | 应用提供的操作 | 专属观测 |
|---|---|---|
| 直接函数 / LLM App | 业务代码导出的 async 函数或 fetch | 原生返回值与 `t.trace` 链路事实 |
| 自定义 Adapter | `post`、`reply`、`generateImage` 等自选方法 | 应用返回值与业务 ctx 的只读事实 |
| Direct Agent | `send`、`sendFile`、`newSession` 等会话操作 | Session、Turn 与实际采集的工具和用量 |
| Sandbox Agent | 会话操作与 Sandbox 操作 | 上述观测，加文件、命令与变更归因 |

`defineAdapter({ name, create(ctx) })` 从返回对象推导应用上下文。
Adapter 的 bound Eval factory 将它与公共评估能力组合为单一强类型 `t`。
普通应用不因此获得 `send`；Agent 也不因为另一个应用提供生图方法而获得该方法。
根 `defineEval` 是 Agent 会话契约的便捷入口，仍执行相同的 Eval 和 Attempt 模型。
共享接口与实现选择、保留成员、绑定和资源规则由 [Eval Library](feature/eval/library/README.md) 与 [Eval 架构](feature/eval/architecture.md) 拥有。

评估能力与应用能力按职责分层：

| 层 | 拥有的职责 |
|---|---|
| 通用评估 | Match、`check`、`judge`、`grade`、Assertion handle、受管 Judge 与审计。 |
| 应用 | 游戏的 `systemTwo`、`said`、`operations`，Agent 的会话操作、`usedNoTools`、`calledTool`，以及各自的事实 reader。 |
| 具体接入 | Agent 应用适配各具体 Agent；游戏应用连接自己的运行系统。 |

领域断言封装事实读取与既定判据，通过同一 Match 和 `check` 登记。
通用层支持显式 `check(value, match)` 和单参 `check(contextualMatch)`，不因应用不同建立另一套 evaluator。
接收者在断言调用时提供当前只读 ctx；业务 reader 只读取判定所需的事实，不把整份应用状态当成审计材料。

带 `evidence` 的 `judge` 是通用层的受管评分组合。它把材料选择与问题编译为评分 Match，再交给同一接收者的 `check`。
集合选择对全部候选求值，全部命中项保序进入同一次 Judge，不逐项评分或抽样。
材料不完整、无法穷尽或存在不可判定 predicate 时保留 unavailable；完整空集为零分且零模型调用。
调用预算、取消、用量与审计继续由同一受管 Judge 路径拥有。

游戏的 `t.judge(question, { evidence: saidMatch(...) })` 使用业务 ctx reader。
Agent 用 `evidence: "history"` 表示当前 scope 的完整材料，也允许显式领域 Match 筛选全部命中项。
默认材料由 Agent 应用读取当前 scope 的正式完整历史，不只取最终回答。
通用核心不探测应用 ctx，也不建立全局 reader 注册表。

`usedNoTools()` 同样属于 Agent 应用，零参数且不接额外 Match；判据是 exact zero，未知工具集合不能证明没有发生。
材料、Match 与评分的完整契约见 [Assertions](feature/assertions/README.md) 和 [Judge Library](feature/judge/library.md)。

## Agent 上下文与构造证据

Agent 的 `test(t)` 暴露会话 `TestContext`，其中方法能否读到完整数据由实际采集证据决定。
`check`、日志、skip、signal 与 Attempt 生命周期属于公共评估能力。
下面的会话与观测能力属于 Agent 应用，不约束其它应用的方法名或数据模型：

- 任何 Agent → scope Assertion，以及 `t.send` / `t.main` / `t.newSession`。多轮取决于 `send` 是否接上 `ctx.session` 的续接存取器，不取决于声明。
- `send` 吐出 `action.*` 事件 → `turn.calledTool` / `turn.toolOrder` / `turn.usedNoTools` 有数据可断；跨 Turn 的顺序断言放在 `session`，`t` 只保留全 Attempt 的出现与计数聚合。没吐事件时，正断言自然不命中，负断言按事件出处的完整性证明判断可信度（见[断言证据与完整性](feature/adapters/architecture/evidence.md)）。
- `defineSandboxAgent` 构造(`kind: "sandbox"`)→ `t.sandbox`:文件 IO、宿主传输与归因断言。
  `writeText` / `readText` / `writeBytes` / `readBytes`、`upload*` / `download*`、`runCommand` / `runShell`,以及 `fileChanged` / `notInDiff` 等归因断言都收在这一个命名空间下。
  评文件内容先 `readText` 读成字符串，再在根级 `t.check({ task, content }, definition)` 传入命名材料；是否改过该文件由 `fileChanged` 判定。

  非沙箱型 agent 调用这组方法会立即报错(`capabilityGuard`)——这是唯一仍需要运行时拦截的能力。

## 一次 Invocation,端到端

以 Sandbox Agent 的 Eval 为例。
Direct Agent 跳过 Sandbox 创建、变更分类账与 diff 采集：

1. **加载配置。**
   对支持 Eval 替换的字段按 CLI → experiment → eval → `niceeval.config.ts` → 默认值求值。
   不支持 Eval 替换的字段按各自专题声明的层级求值；见[配置与凭据的边界](#配置从代码来凭据从进程变量来)。
2. **发现。**
   收集 Eval 入口，按[入口 ID 规则](feature/eval/library/README.md#定义入口的-id)展开并检查唯一性，再按 ID 前缀与 `--tag` 筛选。
3. **由 Experiment Host 建立运行。**
   CLI 调用 `experimentHost.invocation.plan()` 或 `experimentHost.invocation.run()`。Host 计算带 domain 的
   input/config identity，并在其实现内通过内部 Run capability 提交 Invocation start transaction。
   该事务同时创建 Invocation Session 与带 `startedAt`、完整 Planned attempt 身份 的 `active` Run；Run 提交后立即可被发现。
   Run 可见不等于任何 Attempt 已发布，Attempt 逐个经第 13 步发布；完整生命周期见 [Run](feature/run/architecture/README.md)。
4. **reuse planning。**
   `experimentHost` 在内部把当前 ProjectTarget、ExecutionTarget 和 Run capability 交给 Runner。
   具名 policy 把每个 Planned attempt 穷尽判为 reuse 或 gap。source barrier、禁止回扫、`reuseContract`、
   Verdict、fingerprint、timeout、`--rerun` 与 `--keep-sandbox` 都属于该 policy，不属于 Run Core。
   完整契约见 [Execution reuse planning](feature/experiments/architecture/cache.md)。

   planner/scheduler 只接收 gaps；Host 保留完整 Planned attempt decision。
5. **派发前准备共享起点。**
   gaps 需要的 BuildKey 各构建一次（见 [Run 级构建协调](feature/sandbox/architecture/case.md#run-级构建协调共享准备的预算与调度)）。
   Provider 声明 `RunPrepared` 时，Run 按 BeforeCacheKey 把 before action 合并成[准备图](concepts.md#before-cache-preparation-graph)，每个节点只准备一次（见 [Before cache](feature/sandbox/architecture/before-cache.md)）。
   全部节点结算后才派发 Attempt。缓存故障只让节点降级，配对改从更浅的前缀开始；只有 author action 失败时，依赖它的 Planned attempt 不派发，记一条关联这些 slot 的 Run 级诊断。
6. **有界并发调度。**
   全局至多 `maxConcurrency` 个 gap execution 在飞(全局信号量);设了 `maxConcurrency` 的实验另有一道实验级信号量,自己排队、不影响同批其它实验(见 [Runner](runner.md#调度有界并发))。
   重试不是 attempt 级耗时启发式：turn 重试只包 `agent.send` 且受受理证据门约束，Sandbox provisioning 与幂等文件 IO 各守自己的执行体；完整边界见[执行失败分类](feature/error-classification/architecture.md)与[Sandbox](feature/sandbox/architecture/README.md#provisioning-失败与重试)。
7. **准备 Sandbox,交给 `test(t)`。**
   沙箱型按固定顺序完成下面几步:
   - Provider 按配对唯一的 template 启动 Sandbox 实例；有准备好的 Before cache artifact 时从它创建。
   - 满足各 owner 的 before action(装二进制、预热、题目准备)：命中缓存的恢复状态、不再执行，其余真实执行。顺序只由 [Sandbox Layer · 顺序与依赖方向](feature/sandbox/library/layers.md#顺序与依赖方向) 定义;这一步在变更分类账参照点之前,准备输出不进入任何归因视图。
   - `agent.ensure` 循环安装 Agent CLI:探测、缺失时配对安装层 install、复检。
   - 打变更分类账参照点(runner 私有 git ledger,见 [Sandbox · 变更归因](feature/sandbox/architecture/README.md))。
   - 跑 agent 的 runtime `SandboxAgent.setup`(写鉴权与运行时配置)。
   之后全部交给这条 eval 自己的 `test(t)`。
   作者按自己的顺序调 `t.sandbox.writeText` / `writeBytes` / `uploadDirectory`(准备起始文件)与 `t.sandbox.runCommand(..., { cwd })`(手工跑校验命令)。
   `t.send()` 驱动 agent——adapter 在沙箱里跑 CLI、抓 transcript、归一化成标准事件流。
   顺序、次数、要不要对 agent 隐藏某些文件,全部是 `test(t)` 里的普通代码决定;核心不插手,也不预设"先上传什么、后上传什么"这种固定编排。
8. **封口 agent 归因轨迹。**
   `test(t)` 跑完后从分类账取得每个 send 区间自己的 before/after 端点，按 send 顺序形成完整轨迹，供
   `fileChanged` / `notInDiff` 等归因断言的 finalize 与固定 file-changes family 使用。它不把跨 send 区间的
   路径合成并集、`net` 或 hunk。fixture 写入和 agent 跑完后手工写入的校验材料都不在其中。
9. **断言求值。**
   `test(t)` 里写入的作用域断言、值断言与 Judge，连同手工校验命令的结果断言，全部形成结构化 assertion 结果。
10. **判定。**
   assertion 结果、执行错误与跳过原因共同形成一个互斥 Verdict（`passed` / `failed` /
   `errored` / `skipped`，没有中间态）。它由 Assertions 与 Attempt outcome 解释，不另建持久
   family；未来 reuse planning 按自己的 policy 决定是否采用。
11. **首过即停。**
   若该 Attempt 形成 `passed` Verdict 且开了 `earlyExit`,`abort()` 掉同一 eval 的其余 Attempt。
12. **收尾与留存。**
    finally 里按 `SandboxAgent.teardown` → 各 owner 已登记的 after action(按实际登记栈逆序,见 [Cleanup](feature/sandbox/library/layers.md#cleanup))→ Provider finalizer 的顺序收尾。
    收尾只能追加 diagnostic event，不改已经形成的 Verdict；随后按留存决策销毁或留存沙箱(`--keep-sandbox`,见 [Sandbox · 留存](feature/sandbox/architecture/README.md#留存keep))。
13. **经 Run Host 发布 Attempt、收口 Run，并返回 receipt。**
    `experimentHost` 把 ExecutionTarget、reuse intents 与 executed outcomes 交给内部 Runner。
    reuse 与 explicit adoption 形成 reference Member，实际执行形成新 Attempt 及唯一 origin
    anchor；采用动作是 Member Core 事实，不另设 provenance family。

    每个 Attempt 的固定 collector 先关闭所属事实，再由内部 publication transaction 同时提交
    Attempt closure、publication identity 与 origin binding。Run close 只冻结终态与 absence，最后返回
    `InvocationReceipt`。普通 `TestContext` 没有持久写入方法。

    Inspection 不参与采集或落盘。`show` / `compare` 与 runtime `view` 的 Host
    把 pinned facts 传给同一内部 selector；当前 `project.get` 另消费 Experiment Host 冻结的目标输入。selector 关闭 selection、分母、missing、
    Evidence 与 comparison；CLI、Web 与 Testkit 使用 `niceeval/inspection` 的同一 Schema、类型与 decoder。
    Delivery 不重新读取 Run facts 或执行统计。
14. **退出码。**
    有 `failed` Verdict 或 `errored` Verdict → 非零退出；报告里两者分开列，供 CI 判红和诊断。

## 配置从代码来,凭据从进程变量来

进程变量在 NiceEval 里只有两个合法用途,两个之外的一切都从代码读:

| 类别 | 从哪来 | 说明 |
|---|---|---|
| **Attempt 配置**(`timeoutMs`、Judge) | CLI flag → experiment → eval → `niceeval.config.ts` → 内置默认 | eval 可以声明自己的完成条件；config 只是默认出处 |
| **其它运行配置**(attempts、并发、预算、报告、Adapter 与 Sandbox 参数) | 按所属专题声明的层级求值 | 没有进程变量层；`--dry` 打印的求值结果就是真正生效的值 |
| **凭据**(API key、provider token) | 进程变量,变量名由代码声明 | adapter / sandbox 工厂各自声明它的官方变量名(`ANTHROPIC_API_KEY`、`CODEX_API_KEY`、`BUB_API_KEY` + `BUB_API_BASE`、`E2B_API_KEY`、`INSTABOX_API_KEY`)；Judge Runtime 用 `apiKeyEnv` 指定变量名。**只读自己家族那一个名字**,不跨家族回落,不做"进程变量里有哪个 key 就用哪个"的探测 |
| **终端输出事实**(`NO_COLOR`、TTY) | 进程变量 | 这些描述的是"输出到哪个终端",不是 niceeval 的配置 |

CLI 与 Node runtime 的人读文案是英语。浏览器 view 自己提供中英切换，不读 `niceeval.config.ts`，也不读系统 locale。

CLI 启动时仍加载项目根的 `.env`(不改写已有进程变量)——那是凭据的投递方式,不是配置层。

CLI application 通过窄的 `ProjectConfiguration` facade 固定执行 `prepare → load`。

- `ProjectCredentials` 只投递缺失的 `.env` 凭据，并按规范 cwd 缓存。
- `ConfigModuleLoader` 只提供串行的 `loadOnce` 与 `rebuild`。
- application 与平台中立的内部 Host 不隐式选择 Node Layer，也不以 `.env` 作为 Config layer；`run/host/index.ts` 与 `experiment/host/index.ts` 的显式 Node composition 职责见上文。

命令的 argv parse、选择、render 与 Effect 编排留在 platform-neutral command program。
它只读取不可变的 `InvocationFacts`，并依赖 `CliOutput`、`ProjectInitializer`、
`PackageMetadata`、`BrowserLauncher`、`CliArguments` 与 `CliPath` 等具名 capability。
Node adapter 不拥有命令选择；CLI 的 Live Layer 只在 bootstrap runtime edge 组合，Library 的具名 Node edge 不启动 runtime。

**配置是代码,所以"从进程变量注入某个配置值"这条路一直开着**:私有网关地址这类不便签入的值,在自己的 `niceeval.config.ts` 里写 `process.env.MY_GATEWAY` 即可(`.env` 已经加载完)。
区别在于变量名由项目自己起、自己读,NiceEval 不内置任何配置类变量名、也不去进程变量里猜——这正是这条边界要保住的东西。

这条边界的理由:配置有三条来路时,「为什么本地和 CI 跑出不同结果」要靠翻进程变量才能回答,而进程变量不进 Run、不进指纹、复现时也不在手边。
凭据反过来——它不能进签入 git 的代码,所以只能来自进程变量;NiceEval 能做的是不去猜它叫什么名字。

## 错误隔离

三类错误被分开处理,避免一个 case 拖垮整批:

- **断言失败** ——正常路径，形成 `failed` Verdict，不抛。
- **执行器异常**(超时、网络、沙箱起不来)——在单 eval 边界被捕获，写结构化执行错误并形成 `errored` Verdict；其余 eval 照跑。
- **作者错误**(`test` 里抛了非断言异常)——同样写执行错误与 `errored` Verdict，不污染别人。

## 相关阅读

- [Run](feature/run/README.md) ——第 12 步持续发布的 durable immutable facts 与生命周期。
- [Runner](runner.md) ——调度、并发、重试、首过即停、缓存的细节。
- [Agents 与 Adapters](feature/adapters/README.md)、[Sandbox](feature/sandbox/README.md) ——三层的契约。
- [Assertions](./feature/assertions/README.md) ——检查、作用域与证据。
- [Judge](./feature/judge/README.md) ——裁判模型调用。
- [Verdict](./feature/verdict/README.md) ——Assertion 结果与四态折叠。
