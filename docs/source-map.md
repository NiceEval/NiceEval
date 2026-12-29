# Source Map —— 文档行为与源码边界

本页帮助实现工作从已定稿的文档定位到当前源码区域。Feature 文档定义目标契约；源码文件名
不证明某个目标模块已经具备该契约。

Run 保存已发布 Attempt 与运行生命周期事实，固定 Inspection Operations 在同一 PublicationCutoff 上关闭运行后语义。Delivery 分为 `show` / `compare` 与 runtime View；CLI
经由各 Feature 的 Host 或 source adapter 进入领域边界，Runner、reader、SQLite 与 browser transport 不会泄漏给 consumer。

## 命令与领域边界

| 目标行为 | 当前源码区域 |
|---|---|
| argv 读取、根路由、全局 help/version、退出状态与信号 | `packages/niceeval/src/cli/{application,contribution,program,node-application,bootstrap}.ts`；`bootstrap.ts` 是唯一 Node Live Layer 与 runtime edge，以 `Effect.runFork` 启动 `Effect.scoped` application、转交首个 OS signal，并在 Scope finalizer 完成后观察根 fiber 的 `Exit`；`program.ts` 不拥有领域命令 |
| Feature command 挂载 | 各 Feature 的 `cli/` 导出冻结 command 与完整 option/help schema；`packages/niceeval/src/cli/contribution.ts` 只验证、聚合和路由，`bootstrap.ts` 显式挂载 contribution 并提供所需 Layer |
| Docker profile、image cache 与 BuildKit 管理 CLI | `packages/niceeval/src/docker/cli/contribution.ts` 拥有 `niceeval docker` 命令树；Docker-owned cache/profile 操作不进入通用 Sandbox contract |
| Sandbox 留存与 orphan 管理 CLI | `packages/niceeval/src/sandbox/cli/contribution.ts` 拥有 `niceeval sandbox`，调用 Sandbox 自己的 detached/registry 操作；不加载 Eval 配置 |
| Eval catalog | `packages/niceeval/src/eval/host/` 拥有 Eval 发现投影；`niceeval exp list --evals` 由 `packages/niceeval/src/experiment/host/cli/` 呈现 |
| 静态品味检查 CLI 与编程入口 | `packages/niceeval/src/lint/{catalog,suppressions,ast-rules,duplicates}.ts`、`lint/{host,cli}/` 拥有 `niceeval lint` 静态检查；`lint/public.ts` 提供 `niceeval/lint` 编程入口 |
| Experiment 命令与 Invocation status | `packages/niceeval/src/experiment/host/` 的内部 typed operations 与 `cli/` contributions；公开 decoder 由 `packages/niceeval/src/experiment/index.ts` 导出；Runner 与 session 存储保持 Host 私有 |
| 项目初始化 | `packages/niceeval/src/project/` 的 Host operation、平台 capability 与 `init` contribution |
| Run 发现、读取、删除、导出与 recovery | `packages/niceeval/src/run/host/index.ts` 是内部 Node Host，`run/host/export.ts` 提供由 `niceeval/inspection/host` 导出的便携 Record 编程导出；`packages/niceeval/src/run/index.ts` 是公开 decoder；`runtime.ts` 保留真实 Service requirement，供 CLI bootstrap 组合；`packages/niceeval/src/record/` 是内部 SQLite adapter，不是公开边界 |
| 固定运行后 discovery、detail、comparison、分析与交换包 | `packages/niceeval/src/inspection/{protocol,public,select,facts,source,sources,timing-breakdown,analysis,bundle,redaction}.ts`：`protocol.ts` 拥有固定操作全集，`timing-breakdown.ts`、`analysis.ts` 与 `bundle.ts` 提供纯跨运行时耗时拆解、可比性/稳定性分析与 `niceeval.inspection-bundle/v1` 交换包，统一经 `niceeval/inspection` 导出。Node 侧 `inspection/host.ts` 提供 `withInspectionQuery`、`withInspectionReader` 与编程导出。 |
| `show` / `compare` 与 runtime View | `packages/niceeval/src/show/`、`packages/niceeval/src/inspection/cli/` 与 `packages/niceeval/src/view/`；Delivery 不重新解释 Run facts |

`packages/niceeval/src/cli/bootstrap.ts` 只能组合这些 Host、source adapter 与 Feature contribution。它不直接调用 `packages/niceeval/src/runner/`、内部 SQLite reader、family decoder 或
Inspection selector。相应边界内部才取得 Scope、Layer、lease、reader、writer 或 browser session。

## 仓库维护 CLI

下表的 `packages/repo-tools/src/` 路径是锁定包导出入口，实际实现位于锁定的 `concord-sdlc/repository/` 同名模块。`concord.repository.json` 与 `packages/e2e-runner/src/concord-host.ts` 连接 NiceEval 自己的正式测试执行与证据；详见 [Repository Tools](engineering/repository-tools/README.md)。

| 目标行为 | 当前源码区域 |
|---|---|
| Repository root 的 argv、`effect/unstable/cli` command tree、Layer、进程交付与唯一 `@effect/platform-node` `NodeRuntime.runMain` | `packages/repo-tools/src/cli.ts` |
| `docs` contribution 的装配与显式 domain contribution protocol | `packages/repo-tools/src/docs/{command,contribution}.ts` |
| Feature、Use Case、测试标记与关系追踪 | 全局 `concord`：`list`、`show`、`test`、`trace` |
| 本地 Issue、Memory 关系与外部反馈源 | 全局 `concord`：`issue`、`memory`、`feedback` |

这些命令属于仓库自身，不进入发布的 `niceeval` 产品 CLI。中立治理直接从全局 `concord` 进入，NiceEval 自有文档生成从 `pnpm run repo docs` 进入。
领域 handler 返回结构化 receipt，只有根 `cli.ts` 读取 argv、写 stdout/stderr 和设置退出码。

## 运行与持久事实

| 目标行为 | 当前源码区域 |
|---|---|
| Experiment 发现、调度、Invocation-local 并发、共享状态租约、Sandbox 生命周期、reuse 与 receipt | `packages/niceeval/src/runner/{run,lock,shared-state-lease}.ts` 及同目录协作者；由 `experimentHost` 调用 |
| [Before cache](feature/sandbox/architecture/before-cache.md) 的 Action state、准备图、Attempt 内 capture 与 private clone | `packages/niceeval/src/sandbox/{action,backend,docker,docker-before-cache}.ts` 与 `packages/niceeval/src/runner/{before-cache-plan,before-cache-preparation,attempt}.ts` |
| [远端 snapshot Before cache](feature/sandbox/architecture/remote-snapshot-cache.md) 的协议与[账本](feature/sandbox/data-model.md) | `packages/niceeval/src/sandbox/remote-snapshot/{preparer,ledger,driver}.ts`；各 Provider 的 driver 在 `sandbox/e2b-snapshot-driver.ts`、`sandbox/opensandbox/snapshot-driver.ts` 与 `sandbox/instabox/snapshot-driver.ts` |
| execution claim 与共享资源协调 | `packages/niceeval/src/coordination/`；不形成公开持久 writer 或 maintenance lease |
| Run Core、expected slots、Attempt publication、reference binding、state 与 tombstone | 目标 owner 为 `packages/niceeval/src/run/`；当前 `packages/niceeval/src/record/{model,sqlite,host}/` 是需要向该边界收敛的内部实现 |
| SQLite schema、migration、generation retention、checkpoint 与 GC | `packages/niceeval/src/record/sqlite/` 等内部 adapter 区域；不形成 package export、CLI 或可搬运输入 |
| producer-owned typed facts 与 content closure | Assertions、Sandbox、Sources 与 Runner 各自拥有 typed collector；内部 adapter 只保存已关闭值，不提供通用 durable definition 或 writer |
| Runner source-receipt capture authority 与 normalization | `packages/niceeval/src/runner/source-receipts/` 与 `packages/niceeval/src/runner/source-producer.ts` |
| Observability source family | Adapter terminal Turn 进入 `niceeval.agent-turns`；SessionManager context 进入 `niceeval.turn-contexts`；Sandbox wrapper 进入 `niceeval.sandbox-commands`；Runner clock / diagnostic sink 分别进入 `niceeval.runner-activities` 与 `niceeval.runner-diagnostics`。通用领域事件进入 `niceeval.execution-traces` collection。实现落点以 `packages/niceeval/src/{agents,sandbox,runner,record}/` 的 capture boundary 与 family declaration 为准。 |
| Adapter 通用轨迹接纳与原始证据闭合 | `packages/niceeval/src/adapter-execution-trace.ts` 拥有公开输入与 receipt；`runner/adapter-execution-trace.ts` 接纳快照；`record/family/execution-traces/` 拥有原生 collection。Inspection 固定 operation 统一提供摘要与精确 Evidence 读取，不执行领域作者展示代码。 |
| 模型用途 role 的声明与冻结选择 | `packages/niceeval/src/model-roles.ts`；`runner/adapter-usage.ts` 将公开 `modelRole` 映射至历史持久字段；`o11y/adapter-usage-projection.ts` 映射回公开输出。 |
| Adapter 调用用量与单一 effective cost | `packages/niceeval/src/adapter-usage.ts` 拥有公开输入；`runner/adapter-usage.ts` 接纳快照并封存 configured price proof；`record/family/adapter-usage/` 拥有 revision、校验与 V1 只读投影；`inspection/{trace,overview}.ts` 拥有 call-level selector 与父级聚合。 |
| Observability reader-side fixed projection 与 source navigation | `packages/niceeval/src/inspection/{protocol,facts,select,sources}.ts` 与内部 source relation adapter：facts reader 与 pure selector 形成 closed source result；不形成用户可注册的统计层 |
| Assertions current semantic entry 与有界 collection receipt | `packages/niceeval/src/assertions/{api,runtime,match}.ts`、`packages/niceeval/src/assertions/record/` 与 `packages/niceeval/src/record/family/assertions/{definition,persistence,schema,validate}.ts`；持久格式升级随全库版本进入 `packages/niceeval/src/record/sqlite/migration.ts`，不保留 family 级迁移链 |
| PublicationCutoff 下的 Scope-bound reader | Inspection source adapter 内部取得；调用方只能消费关闭后的 operation result |

Verdict、Score 和采用理由由 Assertions、Attempt outcome 与 Member Core 解释，不另建 durable family。
source receipt 的 `partial` 属于对应 payload；未声明 source 是 `not-recorded`，已声明但 payload、segment 或 blob
closure 不合法是 `invalid`。这些状态保持 source-local。未知 root format 是 open error；未贡献 family 只在
direct read、reference closure 或完整性检查需要它时返回 `family-definition-required`。

## Inspection 与 Delivery

| 目标契约 owner | 源码边界 |
|---|---|
| [Inspection](feature/inspection/README.md) | `packages/niceeval/src/inspection/{protocol,public}.ts` 拥有 typed registry，以及由它派生的 request/success/explanation/failure Schema、类型、descriptor 与完整 document decoder。内部 `select.ts`、`facts.ts`、`source.ts` 和 `sources.ts` 负责固定语义与读取，不形成第二个公开入口。 |
| Read CLI | `packages/niceeval/src/show/contribution.ts` 把 `show` 的对象、方面与 ID 按 Inspection 的 ID 前缀表映射到固定 operation，并生成文本 `Next` 与 document `links`；Node adapter 打开 facts 后只输出 selector 的 canonical codec。 |
| [Insight](feature/insight/README.md) | `packages/niceeval/src/view/` 与 `view/cli/contribution.ts` 拥有 loopback server、session/Origin、PublicationCutoff refresh、last-good 与 SPA；View Host 在 Node 进程内打开 facts 并执行同一 Inspection selector，浏览器只用 `niceeval/inspection` 的协议类型与 decoder 解码 HTTP 返回的 document。 |

实现时以对应 Feature 文档的 owner、输入和不变量为准。

## 其他核心区域

| 目标行为 | 当前源码区域 |
|---|---|
| Eval 与公开定义类型 | `packages/niceeval/src/{index,types}.ts`、`packages/niceeval/src/eval/` |
| Adapter 接口、单一强类型 `t` 与共享契约 | `packages/niceeval/src/adapter.ts`；`define.ts` 共享评估定义，`context/assert-first.ts` 共享值断言与分组，`runner/attempt.ts` 拥有共同 Attempt 生命周期，`record/model/run-context.ts` 拥有持久身份 |
| Agent 与 Adapter public API | `packages/niceeval/src/agents/`（`niceeval/adapter` 导出入口）与 `packages/niceeval/src/adapter.ts` |
| Sandbox provider、声明式预设与生命周期 | `packages/niceeval/src/sandbox/`（含 `presets.ts` 声明式准备预设与宿主机端点预检） |
| 内置 Reporter 与远端上报协议 | `packages/niceeval/src/runner/reporters/`（含 `remote-protocol.ts` 协议 Schema/解码器与 `remote.ts` 上报器，经 `niceeval/reporters` 导出） |
| 用户 State、service module 与 SQLite worker | `packages/niceeval/src/user-database/{client,path,protocol,repository,storage-worker}.ts` 与 `user-database/repositories/` 拥有单一存储格式、原子初始化与具名 Repository。 |
| 第一方 Insight SPA、loopback session 与运行时资源 | `packages/niceeval/src/view/`；读取同一 PublicationCutoff 上的固定 Inspection query，不能成为作者 renderer 管线。 |

修改任一公共行为前，先回到对应 Feature 入口确认契约，再用本页定位影响面。
